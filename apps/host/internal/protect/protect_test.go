package protect

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestValidate(t *testing.T) {
	ok := []Request{
		{Op: "status"},
		{Op: "ensure", Workspace: "acme", Write: []string{`D:\clients\acme`}, Port: 7070},
		{Op: "run", Workspace: "acme", Argv: []string{"node", "a b"}, Env: map[string]string{"PATH": `C:\x`}, Cwd: `C:\t`},
		{Op: "kill", RunID: "abc"},
		{Op: "remove", Workspace: "globex"},
	}
	for _, r := range ok {
		if err := r.Validate(); err != nil {
			t.Errorf("%+v: %v", r, err)
		}
	}
	bad := []Request{
		{Op: "format-disk"},
		{Op: "ensure", Workspace: "Acme"},
		{Op: "ensure", Workspace: "../acme"},
		{Op: "ensure", Workspace: "acme", Write: []string{`relative\path`}},
		{Op: "ensure", Workspace: "acme", Read: []string{`\\server\share\x`}},
		{Op: "ensure", Workspace: "acme", Write: []string{`\\?\C:\x`}},
		{Op: "ensure", Workspace: "acme", Port: 70000},
		{Op: "run", Workspace: "acme"},
		{Op: "run", Workspace: "acme", Argv: []string{"a\x00b"}},
		{Op: "run", Workspace: "acme", Argv: []string{"node"}, Env: map[string]string{"A=B": "c"}},
		{Op: "run", Workspace: "acme", Argv: []string{"node"}, Cwd: "tmp"},
		{Op: "kill"},
	}
	for _, r := range bad {
		if err := r.Validate(); err == nil {
			t.Errorf("%+v: want an error", r)
		}
	}
}

func TestUserName(t *testing.T) {
	if got := UserName("acme"); got != "majhi-acme" {
		t.Fatal(got)
	}
	long := UserName("northwind-traders-europe")
	if len(long) > 20 || !strings.HasPrefix(long, "majhi-northwin-") {
		t.Fatal(long)
	}
	if UserName("northwind-traders-europe") == UserName("northwind-traders-asia") {
		t.Fatal("two long ids share a user")
	}
	if got := UserName("a-------b"); len(got) > 20 {
		t.Fatal(got)
	}
}

func TestPaths(t *testing.T) {
	if got := CleanPath(`c:/Users/owner/./src/../work\`); got != `C:\Users\owner\work` {
		t.Fatal(got)
	}
	if !Inside(`C:\users\OWNER\x`, `C:\Users\owner`) || Inside(`C:\Users\owner2`, `C:\Users\owner`) {
		t.Fatal("Inside")
	}
	m := Machine{
		Profile: `C:\Users\owner`,
		Never:   []string{`C:\Windows`, `C:\ProgramData\majhi\protect`},
		Shared:  []string{`C:\Users`, `C:\Program Files`, `C:\ProgramData`},
	}
	for _, p := range []string{`D:\clients\acme`, `C:\Users\owner\src\globex`, `C:\Program Files\nodejs`} {
		if err := m.CheckFolder(p); err != nil {
			t.Errorf("%s: %v", p, err)
		}
	}
	for _, p := range []string{`D:\`, `d:/`, `C:\Users\owner`, `C:\Users\owner\..\owner`, `C:\Users`, `C:\`, `c:\windows\system32`,
		`C:\Program Files`, `C:\ProgramData\majhi\protect\state.json`, `relative`} {
		if err := m.CheckFolder(p); err == nil {
			t.Errorf("%s: want a refusal", p)
		}
	}
	chain := TraverseChain(`C:\Users\owner\AppData\Local\Temp\run-1`, `C:\Users\owner`)
	want := []string{`C:\Users\owner\AppData\Local\Temp`, `C:\Users\owner\AppData\Local`, `C:\Users\owner\AppData`, `C:\Users\owner`}
	if strings.Join(chain, "|") != strings.Join(want, "|") {
		t.Fatal(chain)
	}
	if TraverseChain(`D:\clients\acme`, `C:\Users\owner`) != nil || TraverseChain(`C:\Users\owner`, `C:\Users\owner`) != nil {
		t.Fatal("chain outside the profile")
	}
}

func TestSDDL(t *testing.T) {
	got, err := PrivateFolderSDDL("S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-1002", true)
	if err != nil {
		t.Fatal(err)
	}
	want := "D:PAI(A;OICI;0x1f01ff;;;S-1-5-18)(A;OICI;0x1f01ff;;;S-1-5-32-544)(A;OICI;0x1f01ff;;;S-1-5-21-1-2-3-1001)(A;OICI;0x1301bf;;;S-1-5-21-1-2-3-1002)"
	if got != want {
		t.Fatal(got)
	}
	if read, _ := PrivateFolderSDDL("S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-1002", false); !strings.HasSuffix(read, "(A;OICI;0x1200a9;;;S-1-5-21-1-2-3-1002)") {
		t.Fatal(read)
	}
	// A SID is spliced into SDDL text: anything else is refused, so nothing can add entries of its own.
	if _, err := PrivateFolderSDDL("S-1-5-21-1)(A;;FA;;;WD", "S-1-5-21-1-2-3-1002", true); err == nil {
		t.Fatal("want a refusal")
	}
	if pipe, _ := PipeSDDL("S-1-5-21-1-2-3-1001"); pipe != "D:P(A;;0x1f01ff;;;S-1-5-18)(A;;0x12019f;;;S-1-5-21-1-2-3-1001)" {
		t.Fatal(pipe)
	}
}

// allowed plays the filter engine's choice inside majhi's sublayer: the heaviest matching filter decides, and
// a connection no filter matches goes on (to Windows Firewall, which lets it out).
func allowed(filters []NetFilter, tcp bool, addr string, port uint16) bool {
	a := netip.MustParseAddr(addr)
	best := -1
	permit := true
	for _, f := range filters {
		if f.V6 != a.Is6() {
			continue
		}
		hit := false
		for _, n := range f.Nets {
			if n.Contains(a) {
				hit = true
			}
		}
		if !hit || (f.TCPPort != 0 && (!tcp || f.TCPPort != port)) {
			continue
		}
		if int(f.Weight) > best {
			best, permit = int(f.Weight), f.Permit
		}
	}
	return permit
}

func TestNetFilters(t *testing.T) {
	filters := NetFilters(7070)
	cases := []struct {
		tcp  bool
		addr string
		port uint16
		want bool
	}{
		{true, "127.0.0.1", 7070, true},
		{true, "::1", 7070, true},
		{true, "127.0.0.1", 9999, false},
		{true, "127.0.0.2", 7070, true},
		{false, "127.0.0.1", 7070, false},
		{false, "127.0.0.1", 53, false},
		{true, "::1", 9999, false},
		{true, "192.168.1.10", 7070, false},
		{true, "10.1.2.3", 443, false},
		{true, "169.254.169.254", 80, false},
		{true, "fe80::1", 443, false},
		{true, "93.184.216.34", 443, true},
		{false, "1.1.1.1", 53, true},
		{true, "2606:4700::1111", 443, true},
	}
	for _, c := range cases {
		if got := allowed(filters, c.tcp, c.addr, c.port); got != c.want {
			t.Errorf("tcp=%v %s:%d: got %v", c.tcp, c.addr, c.port, got)
		}
	}
	// No port known yet: loopback is closed entirely.
	if allowed(NetFilters(0), true, "127.0.0.1", 7070) || len(NetFilters(0)) != 2 {
		t.Fatal("port 0 opens loopback")
	}
	if sd, _ := GroupMatchSDDL("S-1-5-21-1-2-3-1100"); sd != "O:SYG:SYD:(A;;CC;;;S-1-5-21-1-2-3-1100)" {
		t.Fatal(sd)
	}
	if _, err := GroupMatchSDDL("S-1-5-21-1)(A;;CC;;;WD"); err == nil {
		t.Fatal("want a refusal")
	}
}

func TestRootLock(t *testing.T) {
	owner, acme, globex := "S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-1101", "S-1-5-21-1-2-3-1102"
	got, _ := RootSDDL(owner, acme)
	if got != "D:PAI(A;OICI;0x1f01ff;;;S-1-5-18)(A;OICI;0x1f01ff;;;S-1-5-32-544)(A;OICI;0x1f01ff;;;"+owner+")(A;OICI;0x1301bf;;;"+acme+")" {
		t.Fatal(got)
	}
	if only, _ := RootSDDL(owner, ""); strings.Contains(only, "0x1301bf") {
		t.Fatal(only)
	}
	if _, err := RootSDDL(owner, "S-1-5-21-1)(A;;FA;;;WD"); err == nil {
		t.Fatal("want a refusal")
	}
	ws := func(sid string) bool { return sid == acme || sid == globex }
	want := RootACEs(owner, acme)
	traverse := ACE{SID: globex, Mask: MaskTraverse, Allow: true}
	if !LockedAsWanted(true, append(append([]ACE{}, want...), traverse), want, ws) {
		t.Fatal("a traverse entry of a workspace user relocks the root")
	}
	// A drive's default entries, another workspace's Modify, a missing entry or an unprotected DACL: lock again.
	authUsers := ACE{SID: "S-1-5-11", Mask: MaskModify, Allow: true, Inherit: true}
	globexModify := ACE{SID: globex, Mask: MaskModify, Allow: true, Inherit: true}
	for name, current := range map[string][]ACE{
		"authenticated users": append(append([]ACE{}, want...), authUsers),
		"another workspace":   append(append([]ACE{}, want...), globexModify),
		"missing entry":       want[:3],
		"traverse of a stranger": append(append([]ACE{}, want...),
			ACE{SID: "S-1-5-11", Mask: MaskTraverse, Allow: true}),
	} {
		if LockedAsWanted(true, current, want, ws) {
			t.Errorf("%s: counted as locked", name)
		}
	}
	if LockedAsWanted(false, want, want, ws) {
		t.Fatal("unprotected counted as locked")
	}
	// A run on a locked root gets traverse on each folder above its own, up to the outermost private top.
	chain := TraverseChain(`D:\Work\acme\api`, `C:\Users\owner`, `D:\Work`, `D:\Work\acme`)
	if strings.Join(chain, "|") != `D:\Work\acme|D:\Work` {
		t.Fatal(chain)
	}
	if r, err := ParseRoot(`acme|D:\Work\acme`); err != nil || r.Workspace != "acme" || r.Path != `D:\Work\acme` {
		t.Fatal(r, err)
	}
	if bad := (&Request{Op: "lock", Roots: []Root{{Path: `D:\Work`, Workspace: "Acme Corp"}}}).Validate(); bad == nil {
		t.Fatal("want a refusal")
	}
}

// parseCommandLine is the C runtime's parser (as in Go's os/exec docs), to check QuoteArg against.
func parseCommandLine(s string) []string {
	var args []string
	var cur strings.Builder
	inQuote, have := false, false
	for i := 0; i < len(s); {
		c := s[i]
		switch {
		case c == '\\':
			n := 0
			for i < len(s) && s[i] == '\\' {
				n++
				i++
			}
			if i < len(s) && s[i] == '"' {
				cur.WriteString(strings.Repeat(`\`, n/2))
				if n%2 == 1 {
					cur.WriteByte('"')
					i++
				}
			} else {
				cur.WriteString(strings.Repeat(`\`, n))
			}
			have = true
			continue
		case c == '"':
			inQuote = !inQuote
			have = true
		case (c == ' ' || c == '\t') && !inQuote:
			if have {
				args = append(args, cur.String())
				cur.Reset()
				have = false
			}
		default:
			cur.WriteByte(c)
			have = true
		}
		i++
	}
	if have {
		args = append(args, cur.String())
	}
	return args
}

func TestQuoteArg(t *testing.T) {
	argv := []string{`C:\Program Files\node.exe`, "", "plain", "two words", `say "hi"`, `C:\dir\`, `C:\dir with space\`, `a\\"b`, "tab\there", `\\`}
	line := CommandLine(argv)
	got := parseCommandLine(line)
	if strings.Join(got, "\x00") != strings.Join(argv, "\x00") {
		t.Fatalf("%s\n%q", line, got)
	}
}

func TestBatchCommandLine(t *testing.T) {
	line, err := BatchCommandLine(`C:\Windows\System32\cmd.exe`, `C:\Users\owner\AppData\Roaming\npm\claude.cmd`, []string{"--flag", "a & b", `C:\dir\`})
	if err != nil {
		t.Fatal(err)
	}
	want := `C:\Windows\System32\cmd.exe /d /s /v:off /c ""C:\Users\owner\AppData\Roaming\npm\claude.cmd" "--flag" "a & b" "C:\dir\\""`
	if line != want {
		t.Fatalf("%s\n%s", line, want)
	}
	for _, arg := range []string{`%PATH%`, `a"b`, "a\nb"} {
		if _, err := BatchCommandLine(`cmd.exe`, `x.cmd`, []string{arg}); err == nil {
			t.Errorf("%q: want a refusal", arg)
		}
	}
}

func TestResolveProgram(t *testing.T) {
	files := map[string]bool{
		`C:\Users\owner\AppData\Roaming\npm\claude.cmd`: true,
		`C:\Program Files\nodejs\node.exe`:              true,
		`C:\tools\git.exe`:                              true,
	}
	has := func(p string) bool { return files[p] }
	path := `relative;C:\Users\owner\AppData\Roaming\npm;"C:\Program Files\nodejs";C:\tools\`
	cases := map[string]string{
		"claude":                       `C:\Users\owner\AppData\Roaming\npm\claude.cmd`,
		"node":                         `C:\Program Files\nodejs\node.exe`,
		"node.exe":                     `C:\Program Files\nodejs\node.exe`,
		"git":                          `C:\tools\git.exe`,
		`C:\Program Files\nodejs\node`: `C:\Program Files\nodejs\node.exe`,
		"missing":                      "",
		`.\node`:                       "",
	}
	for name, want := range cases {
		if got := ResolveProgram(name, path, ".COM;.EXE;.BAT;.CMD", has); got != want {
			t.Errorf("%s: got %q want %q", name, got, want)
		}
	}
}

// fakeProcess answers like a tiny program: it writes "out:" and each stdin line to stdout, "err" to stderr,
// and exits with argv[1] when stdin ends, or with 137 when killed.
type fakeProcess struct {
	stdinR  *io.PipeReader
	stdinW  *io.PipeWriter
	stdoutR *io.PipeReader
	stdoutW *io.PipeWriter
	stderrR *io.PipeReader
	stderrW *io.PipeWriter
	code    int
	killed  chan struct{}
	once    sync.Once
	exited  chan int
}

func newFakeProcess(code int, lines int) *fakeProcess {
	p := &fakeProcess{code: code, killed: make(chan struct{}), exited: make(chan int, 1)}
	p.stdinR, p.stdinW = io.Pipe()
	p.stdoutR, p.stdoutW = io.Pipe()
	p.stderrR, p.stderrW = io.Pipe()
	go func() {
		_, _ = p.stderrW.Write([]byte("err"))
		_ = p.stderrW.Close()
		done := make(chan struct{})
		go func() {
			data, _ := io.ReadAll(p.stdinR)
			_, _ = p.stdoutW.Write(append([]byte("out:"), data...))
			close(done)
		}()
		select {
		case <-done:
			_ = p.stdoutW.Close()
			p.exited <- p.code
		case <-p.killed:
			_ = p.stdoutW.Close()
			p.exited <- 137
		}
	}()
	return p
}

func (p *fakeProcess) Stdin() io.WriteCloser { return p.stdinW }
func (p *fakeProcess) Stdout() io.Reader     { return p.stdoutR }
func (p *fakeProcess) Stderr() io.Reader     { return p.stderrR }
func (p *fakeProcess) Wait() int             { return <-p.exited }
func (p *fakeProcess) Kill()                 { p.once.Do(func() { close(p.killed) }) }

type fakeBackend struct {
	mu      sync.Mutex
	ensured []string
	started []*fakeProcess
	refuse  error
}

func (b *fakeBackend) Status() Status {
	return Status{Installed: true, Running: true, Workspaces: b.ensured}
}
func (b *fakeBackend) Ensure(c Conn, r *Request) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.refuse != nil {
		return b.refuse
	}
	b.ensured = append(b.ensured, r.Workspace)
	return c.AsCaller(func() error { return nil })
}
func (b *fakeBackend) Start(c Conn, r *Request) (Process, error) {
	code, _ := strconv.Atoi(r.Argv[len(r.Argv)-1])
	p := newFakeProcess(code, 0)
	b.mu.Lock()
	b.started = append(b.started, p)
	b.mu.Unlock()
	return p, nil
}
func (b *fakeBackend) Remove(string) error     { return nil }
func (b *fakeBackend) Lock(Conn, []Root) error { return nil }

type testConn struct{ net.Conn }

func (testConn) AsCaller(fn func() error) error { return fn() }

func connect(s *Server) net.Conn {
	client, server := net.Pipe()
	go s.Handle(testConn{server})
	return client
}

func TestRunRelaysStdioAndExitCode(t *testing.T) {
	backend := &fakeBackend{}
	s := &Server{Backend: backend, Drain: time.Second}
	req := Request{Op: "run", Workspace: "acme", Argv: []string{"prog", "3"}, Env: map[string]string{"A": "1"}}
	relay, in, err := StartRelay(connect(s), req)
	if err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	code := relay.Pump(in, strings.NewReader("hello"), &stdout, &stderr)
	if code != 3 || stdout.String() != "out:hello" || stderr.String() != "err" {
		t.Fatalf("code %d, stdout %q, stderr %q", code, stdout.String(), stderr.String())
	}
	if len(backend.ensured) != 1 || backend.ensured[0] != "acme" {
		t.Fatal("a run must set its workspace up first", backend.ensured)
	}
}

func TestClosedConnectionKillsTheRun(t *testing.T) {
	backend := &fakeBackend{}
	s := &Server{Backend: backend, Drain: time.Second}
	conn := connect(s)
	relay, _, err := StartRelay(conn, Request{Op: "run", Workspace: "acme", Argv: []string{"prog", "0"}})
	if err != nil {
		t.Fatal(err)
	}
	_ = relay
	conn.Close()
	backend.mu.Lock()
	p := backend.started[0]
	backend.mu.Unlock()
	select {
	case <-p.killed:
	case <-time.After(2 * time.Second):
		t.Fatal("the run outlived its client")
	}
}

func TestKillFrameStopsTheRun(t *testing.T) {
	backend := &fakeBackend{}
	s := &Server{Backend: backend, Drain: time.Second}
	relay, in, err := StartRelay(connect(s), Request{Op: "run", Workspace: "acme", Argv: []string{"prog", "0"}})
	if err != nil {
		t.Fatal(err)
	}
	pr, pw := io.Pipe()
	defer pw.Close()
	go func() { time.Sleep(50 * time.Millisecond); relay.Kill() }()
	var out bytes.Buffer
	if code := relay.Pump(in, pr, &out, &out); code != 137 {
		t.Fatalf("code %d", code)
	}
}

func TestRefusedRunStartsNothing(t *testing.T) {
	backend := &fakeBackend{refuse: errors.New("an agent cannot be given a whole drive")}
	s := &Server{Backend: backend}
	_, _, err := StartRelay(connect(s), Request{Op: "run", Workspace: "acme", Argv: []string{"prog", "0"}, Write: []string{`D:\`}})
	if err == nil || !strings.Contains(err.Error(), "whole drive") || len(backend.started) != 0 {
		t.Fatal(err)
	}
}

func TestBadRequestsAreRefused(t *testing.T) {
	s := &Server{Backend: &fakeBackend{}}
	res, err := Ask(connect(s), Request{Op: "run", Workspace: "Not An Id", Argv: []string{"x"}})
	if err == nil || res.OK {
		t.Fatal("want a refusal")
	}
	res, err = Ask(connect(s), Request{Op: "status"})
	if err != nil || res.Status == nil || res.Version != Version {
		t.Fatal(err)
	}
}

func TestFrames(t *testing.T) {
	var buf bytes.Buffer
	w := NewFrameWriter(&buf)
	big := bytes.Repeat([]byte("x"), MaxFrame+10)
	if err := w.Write(FrameStdout, big); err != nil {
		t.Fatal(err)
	}
	_ = w.WriteExit(-1)
	total := 0
	for {
		kind, data, err := ReadFrame(&buf)
		if err != nil {
			t.Fatal(err)
		}
		if kind == FrameExit {
			if ExitCode(data) != -1 || total != len(big) {
				t.Fatal(ExitCode(data), total)
			}
			return
		}
		total += len(data)
	}
}

func TestParseRunFlags(t *testing.T) {
	f, err := parseRunFlags([]string{"--workspace", "acme", "--write", `D:\a`, "--tool", `C:\n`, "--port", "7070", "--", "node", "--version"})
	if err != nil || f.req.Workspace != "acme" || f.req.Port != 7070 || len(f.req.Write) != 1 || len(f.req.Tools) != 1 ||
		strings.Join(f.req.Argv, " ") != "node --version" {
		t.Fatalf("%+v %v", f, err)
	}
	if _, err := parseRunFlags([]string{"--workspace", "acme"}); err == nil {
		t.Fatal("want an error without --")
	}
}

func opensshKey(cipher string) string {
	data := []byte("openssh-key-v1\x00")
	var n [4]byte
	binary.BigEndian.PutUint32(n[:], uint32(len(cipher)))
	data = append(append(data, n[:]...), cipher...)
	data = append(data, bytes.Repeat([]byte{7}, 90)...)
	b := base64.StdEncoding.EncodeToString(data)
	return "-----BEGIN OPENSSH PRIVATE KEY-----\n" + b[:70] + "\n" + b[70:] + "\n-----END OPENSSH PRIVATE KEY-----\n"
}

func TestKeyHasPassphrase(t *testing.T) {
	if !KeyHasPassphrase(opensshKey("aes256-ctr")) || KeyHasPassphrase(opensshKey("none")) {
		t.Fatal("openssh format")
	}
	if !KeyHasPassphrase("-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nabc\n-----END RSA PRIVATE KEY-----") {
		t.Fatal("pem")
	}
	if KeyHasPassphrase("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----") || KeyHasPassphrase("garbage") {
		t.Fatal("plain key")
	}
	home := t.TempDir()
	_ = os.MkdirAll(filepath.Join(home, ".ssh"), 0o700)
	_ = os.WriteFile(filepath.Join(home, ".ssh", "id_ed25519"), []byte(opensshKey("none")), 0o600)
	_ = os.WriteFile(filepath.Join(home, ".ssh", "id_ed25519.pub"), []byte("ssh-ed25519 AAAA owner@acme"), 0o600)
	if LockedKey(home) {
		t.Fatal("a key without a passphrase needs no agent")
	}
	_ = os.WriteFile(filepath.Join(home, ".ssh", "globex"), []byte(opensshKey("aes256-ctr")), 0o600)
	_ = os.WriteFile(filepath.Join(home, ".ssh", "globex.pub"), []byte("ssh-ed25519 AAAA owner@globex"), 0o600)
	if !LockedKey(home) {
		t.Fatal("want the locked key found")
	}
}
