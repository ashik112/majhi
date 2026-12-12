//go:build windows

package protect

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

// runNoTraverse runs argv with a copy of this process's token without bypass traverse checking.
func runNoTraverse(t *testing.T, cwd string, argv ...string) (int, string) {
	t.Helper()
	var own windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_ALL_ACCESS, &own); err != nil {
		t.Fatal(err)
	}
	defer own.Close()
	tok, err := noTraverseToken(own)
	if err != nil {
		t.Fatal(err)
	}
	defer tok.Close()
	env := map[string]string{}
	for _, kv := range os.Environ() {
		if k, v, ok := strings.Cut(kv, "="); ok && k != "" {
			env[k] = v
		}
	}
	p, err := startProcess(tok, argv, env, cwd, "")
	if err != nil {
		return -1, err.Error()
	}
	_ = p.Stdin().Close()
	var out bytes.Buffer
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, r := range []io.Reader{p.Stdout(), p.Stderr()} {
		wg.Add(1)
		go func(r io.Reader) {
			defer wg.Done()
			data, _ := io.ReadAll(r)
			mu.Lock()
			out.Write(data)
			mu.Unlock()
		}(r)
	}
	done := make(chan int, 1)
	go func() { done <- p.Wait() }()
	select {
	case code := <-done:
		wg.Wait()
		return code, out.String()
	case <-time.After(4 * time.Minute):
		p.Kill()
		return -1, "timed out"
	}
}

func look(t *testing.T, name string) string {
	p, err := exec.LookPath(name)
	if err != nil {
		t.Logf("SKIP %s: not installed", name)
		return ""
	}
	return p
}

const nodeProbe = `
const fs=require('fs'),cp=require('child_process');
const out=[];const ok=(n,f)=>{try{f();out.push('PASS node '+n)}catch(e){out.push('FAIL node '+n+': '+e.message)}};
ok('write',()=>fs.writeFileSync('a.txt','x'));
ok('read',()=>fs.readFileSync('a.txt'));
ok('rename',()=>fs.renameSync('a.txt','b.txt'));
ok('mkdir',()=>fs.mkdirSync('d/e',{recursive:true}));
ok('realpath',()=>fs.realpathSync('d/e'));
ok('realpath.native',()=>fs.realpathSync.native('d/e'));
ok('readdir',()=>fs.readdirSync('.'));
ok('stat parent folders',()=>fs.statSync('..'));
ok('child with pipes',()=>{const r=cp.execFileSync(process.env.ComSpec,['/c','echo hi']).toString();if(!r.includes('hi'))throw Error(r)});
ok('child node',()=>{const r=cp.execFileSync(process.execPath,['-e','process.stdout.write("x")']).toString();if(r!=='x')throw Error(r)});
ok('rm',()=>fs.rmSync('d',{recursive:true}));
const denied=process.argv[2];
ok('deep file under the denied folder is closed',()=>{let t=false;try{fs.readFileSync(denied+'\\deep\\secret.txt')}catch{t=true}if(!t)throw Error('read it')});
ok('denied folder cannot be listed',()=>{let t=false;try{fs.readdirSync(denied)}catch{t=true}if(!t)throw Error('listed it')});
fs.mkdirSync('sub/inner',{recursive:true});
let fin=false;const w=fs.watch('.',{recursive:true},(ev,f)=>{if(f&&f.includes('w.txt')){out.push('PASS node fs.watch recursive');done()}});
const w2=fs.watch('sub/inner',()=>{});w2.close();
setTimeout(()=>fs.writeFileSync('sub/inner/w.txt','x'),300);
const tm=setTimeout(()=>{out.push('FAIL node fs.watch recursive: no event');done()},5000);
function done(){if(fin)return;fin=true;clearTimeout(tm);w.close();console.log(out.join('\n'));process.exit(out.some(l=>l.startsWith('FAIL'))?1:0)}
`

// Step 5 of the folder design: a process without bypass traverse checking still runs every tool in a tree it
// may use, and cannot reach anything under a folder with a deny entry, which is the only folder changed. Opt in
// with MAJHI_TRAVERSE_TEST=1, run from a scratch folder; npm and pnpm need the internet.
func TestNoBypassTraverse(t *testing.T) {
	if os.Getenv("MAJHI_TRAVERSE_TEST") == "" {
		t.Skip("set MAJHI_TRAVERSE_TEST=1 and run from a scratch folder")
	}
	wd, _ := os.Getwd()
	base := filepath.Join(wd, fmt.Sprintf("tt-%d", time.Now().UnixNano()))
	allowed, denied := filepath.Join(base, "allowed"), filepath.Join(base, "denied")
	deep := filepath.Join(denied, "deep")
	for _, d := range []string{allowed, deep} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	secret := filepath.Join(deep, "secret.txt")
	_ = os.WriteFile(secret, []byte("s"), 0o644)
	before := map[string]string{}
	for _, p := range []string{denied, deep, secret} {
		before[p] = sddlOf(t, p)
	}
	me, _ := windows.GetCurrentProcessToken().GetTokenUser()
	user := me.User.Sid
	deny := "D:(D;;0x1f01ff;;;" + user.String() + ")"
	start := time.Now()
	if err := addToFolder(denied, deny); err != nil {
		t.Fatal(err)
	}
	t.Logf("deny added in %v", time.Since(start))
	defer func() {
		if err := removeFromFolder(denied, user); err != nil {
			t.Error(err)
		}
		for p, s := range before {
			if got := sddlOf(t, p); got != s {
				t.Errorf("%s: %s, was %s", p, got, s)
			}
		}
		_ = os.RemoveAll(base)
	}()
	for _, p := range []string{deep, secret} {
		if got := sddlOf(t, p); got != before[p] {
			t.Errorf("%s changed: %s, was %s", p, got, before[p])
		}
	}
	// This process has bypass traverse: it still reads the file by path, which shows what the token changes.
	if _, err := os.ReadFile(secret); err != nil {
		t.Logf("note: this process cannot read the file either: %v", err)
	}
	check := func(name string, wantOK bool, cwd string, argv ...string) {
		if argv[0] == "" {
			return
		}
		code, out := runNoTraverse(t, cwd, argv...)
		if (code == 0) != wantOK {
			t.Errorf("FAIL %s (exit %d): %s", name, code, strings.TrimSpace(out))
		} else {
			t.Logf("PASS %s", name)
		}
	}
	cmd := os.Getenv("ComSpec")
	ps := filepath.Join(os.Getenv("SystemRoot"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	check("cmd cannot list the denied folder", false, allowed, cmd, "/d", "/c", "dir "+denied)
	check("cmd cannot read a deep file by path", false, allowed, cmd, "/d", "/c", "type "+secret)
	check("powershell cannot read a deep file by path", false, allowed, ps, "-NoProfile", "-Command", "Get-Content -LiteralPath '"+secret+"' -ErrorAction Stop")
	check("cmd works in the allowed tree", true, allowed, cmd, "/d", "/c", "echo x> c.txt && type c.txt && dir >nul && del c.txt")
	check("powershell works in the allowed tree", true, allowed, ps, "-NoProfile", "-Command",
		"$ErrorActionPreference='Stop'; Set-Content p.txt y; Get-Content p.txt | Out-Null; Get-ChildItem | Out-Null; Remove-Item p.txt")
	if node := look(t, "node"); node != "" {
		probe := filepath.Join(allowed, "probe.js")
		_ = os.WriteFile(probe, []byte(nodeProbe), 0o644)
		code, out := runNoTraverse(t, allowed, node, probe, denied)
		for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
			if strings.HasPrefix(line, "FAIL") {
				t.Error(line)
			} else {
				t.Log(line)
			}
		}
		if code != 0 && !strings.Contains(out, "FAIL") {
			t.Errorf("FAIL node exit %d: %s", code, out)
		}
	}
	if git := look(t, "git"); git != "" {
		repo := filepath.Join(allowed, "repo")
		_ = os.MkdirAll(repo, 0o755)
		g := func(name string, args ...string) {
			check("git "+name, true, repo, append([]string{git, "-c", "core.fsmonitor=false", "-c", "user.name=Acme", "-c", "user.email=dev@acme.test"}, args...)...)
		}
		g("init", "init", "-q")
		_ = os.WriteFile(filepath.Join(repo, "f.txt"), []byte("1"), 0o644)
		g("add", "add", "f.txt")
		g("commit", "commit", "-q", "-m", "first")
		g("status", "status", "--porcelain")
		g("log", "log", "--oneline")
	}
	if py := look(t, "python"); py != "" {
		check("python venv", true, allowed, py, "-m", "venv", "venv")
		check("python in the venv", true, allowed, filepath.Join(allowed, "venv", "Scripts", "python.exe"), "-c", "import sys, os; print(sys.prefix); os.listdir('.')")
	}
	for _, pm := range []string{"npm", "pnpm"} {
		if look(t, pm) == "" {
			continue
		}
		dir := filepath.Join(allowed, pm+"-proj")
		_ = os.MkdirAll(dir, 0o755)
		_ = os.WriteFile(filepath.Join(dir, "package.json"), []byte(`{"name":"acme-probe","version":"1.0.0","private":true}`), 0o644)
		install := "install --no-audit --no-fund is-number@7"
		if pm == "pnpm" {
			install = "add is-number@7"
		}
		check(pm+" install", true, dir, cmd, "/d", "/c", pm+" "+install)
	}
	if claude := look(t, "claude"); claude != "" {
		check("claude --version", true, allowed, claude, "--version")
	}
	if look(t, "codex") != "" {
		check("codex --version", true, allowed, cmd, "/d", "/c", "codex --version")
	}
}

// Which paths GetFinalPathNameByHandle (node's realpath.native, Rust's canonicalize) resolves without bypass
// traverse checking.
func TestFinalPathProbe(t *testing.T) {
	if os.Getenv("MAJHI_TRAVERSE_TEST") == "" {
		t.Skip("set MAJHI_TRAVERSE_TEST=1")
	}
	node := look(t, "node")
	if node == "" {
		t.Skip("no node")
	}
	wd, _ := os.Getwd()
	for _, p := range []string{`C:\`, `C:\Windows`, `C:\Windows\System32`, `C:\Users`, os.Getenv("USERPROFILE"), wd, `D:\`, `D:\Work`} {
		code, out := runNoTraverse(t, wd, node, "-e", "try{console.log(require('fs').realpathSync.native(process.argv[1]))}catch(e){console.log('ERR '+e.code);process.exit(1)}", p)
		t.Logf("%s -> exit %d %s", p, code, strings.TrimSpace(out))
	}
}

const finalPathPy = `
import ctypes, ctypes.wintypes as w, sys
k = ctypes.WinDLL('kernel32', use_last_error=True)
k.CreateFileW.restype = w.HANDLE
for p in sys.argv[1:]:
    h = k.CreateFileW(p, 0x80, 7, None, 3, 0x02000000, None)
    if h in (None, w.HANDLE(-1).value):
        print(p, 'open failed', ctypes.get_last_error()); continue
    for name, flags in (('normalized+dos', 0), ('opened+dos', 8), ('normalized+guid', 1), ('normalized+nt', 2), ('normalized+none', 4)):
        buf = ctypes.create_unicode_buffer(1024)
        n = k.GetFinalPathNameByHandleW(h, buf, 1024, flags)
        print(p, name, buf.value if n else 'ERR %d' % ctypes.get_last_error())
    k.CloseHandle(h)
`

func TestFinalPathFlags(t *testing.T) {
	if os.Getenv("MAJHI_TRAVERSE_TEST") == "" {
		t.Skip("set MAJHI_TRAVERSE_TEST=1")
	}
	py := look(t, "python")
	if py == "" {
		t.Skip("no python")
	}
	wd, _ := os.Getwd()
	_, out := runNoTraverse(t, wd, py, "-c", finalPathPy, `C:\`, `D:\Work`, wd)
	t.Log("\n" + out)
}
