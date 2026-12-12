//go:build windows

package protect

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

// Stand-ins for a workspace user and majhi's group: SIDs no account has, so the scratch trees stay open to
// this process while they carry entries for them.
const (
	standInUser  = "S-1-5-21-1000-2000-3000-4001"
	standInGroup = "S-1-5-21-1000-2000-3000-4002"
)

func lockTest(t *testing.T) string {
	t.Helper()
	if os.Getenv("MAJHI_LOCK_TEST") == "" {
		t.Skip("set MAJHI_LOCK_TEST=1 and run from a scratch folder")
	}
	wd, _ := os.Getwd()
	base := filepath.Join(wd, fmt.Sprintf("walk-%d", time.Now().UnixNano()))
	if err := os.MkdirAll(base, 0o755); err != nil {
		t.Fatal(err)
	}
	return base
}

// tree makes folders and files under root, and returns them relative to root.
func tree(t *testing.T, root string, dirs, files int) []string {
	t.Helper()
	rel := []string{"."}
	for i := 0; i < dirs; i++ {
		d := filepath.Join("node_modules", "p"+strconv.Itoa(i), "lib")
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			t.Fatal(err)
		}
		rel = append(rel, filepath.Dir(d), d)
		for j := 0; j < files; j++ {
			f := filepath.Join(d, strconv.Itoa(j)+".js")
			_ = os.WriteFile(filepath.Join(root, f), nil, 0o644)
			rel = append(rel, f)
		}
	}
	return append(rel, "node_modules")
}

// addLikeWindows adds entries to path and has Windows pass them down (SetNamedSecurityInfo), for a test
// whose process is in the group the entries deny, and so cannot walk the folder after.
func addLikeWindows(t *testing.T, path, sddl string) {
	t.Helper()
	_, current, err := readFolder(path)
	if err != nil {
		t.Fatal(err)
	}
	add, _ := sddlACEs(sddl)
	list, _ := AddACEs(current, add)
	setLikeWindows(t, path, list)
}

// removeLikeWindows takes sid's entries off path and has Windows pass the change down.
func removeLikeWindows(t *testing.T, path string, sid *windows.SID) {
	t.Helper()
	_, current, err := readFolder(path)
	if err != nil {
		t.Fatal(err)
	}
	list, _ := RemoveSID(current, sid.String())
	setLikeWindows(t, path, list)
}

func setLikeWindows(t *testing.T, path string, list []ACE) {
	t.Helper()
	acl, buf, err := buildACL(list)
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.UNPROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil); err != nil {
		t.Fatal(err)
	}
	runtime.KeepAlive(buf)
}

func snapshot(t *testing.T, root string, rel []string) map[string]string {
	t.Helper()
	out := map[string]string{}
	for _, r := range rel {
		out[r] = sddlOf(t, filepath.Join(root, r))
	}
	return out
}

// The walk gives every object the access list Windows' own propagation (SetNamedSecurityInfo) gives it, and
// taking the entry back leaves every object as it was, byte for byte. A folder with a protected list keeps
// it, and what is under it is not touched; a junction is not followed.
func TestWalkMatchesWindows(t *testing.T) {
	base := lockTest(t)
	defer os.RemoveAll(base)
	a, b, outside := filepath.Join(base, "a"), filepath.Join(base, "b"), filepath.Join(base, "outside")
	var rel []string
	for _, root := range []string{a, b} {
		rel = tree(t, root, 20, 10)
		kept := filepath.Join(root, "kept")
		_ = os.MkdirAll(filepath.Join(kept, "in"), 0o755)
		me, _ := currentSID()
		sd, _ := windows.SecurityDescriptorFromString("D:P(A;OICI;FA;;;" + me + ")(A;OICI;FA;;;SY)")
		dacl, _, _ := sd.DACL()
		if err := windows.SetNamedSecurityInfo(kept, windows.SE_FILE_OBJECT,
			windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil); err != nil {
			t.Fatal(err)
		}
	}
	rel = append(rel, "kept", filepath.Join("kept", "in"))
	_ = os.MkdirAll(outside, 0o755)
	_ = os.WriteFile(filepath.Join(outside, "x.txt"), nil, 0o644)
	if out, err := exec.Command("cmd", "/c", "mklink", "/J", filepath.Join(a, "link"), outside).CombinedOutput(); err != nil {
		t.Fatalf("mklink: %v %s", err, out)
	}
	outsideBefore := sddlOf(t, filepath.Join(outside, "x.txt"))
	before := snapshot(t, a, rel)

	deny, _ := RootDenySDDL(standInGroup)
	if err := addToFolder(a, deny); err != nil {
		t.Fatal(err)
	}
	var p walkProgress
	start := time.Now()
	if err := propagate(context.Background(), a, &p); err != nil {
		t.Fatal(err)
	}
	t.Logf("walked %d objects (%d changed, %d errors) in %v", p.Done.Load(), p.Changed.Load(), p.Errors.Load(), time.Since(start))
	if p.Errors.Load() > 0 {
		t.Errorf("errors: %s", p.FirstError())
	}
	// Windows' own way, on the twin tree.
	_, list, _ := readFolder(a)
	acl, buf, err := buildACL(list)
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(b, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.UNPROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil); err != nil {
		t.Fatal(err)
	}
	_ = buf
	walked, windowsWay := snapshot(t, a, rel), snapshot(t, b, rel)
	for _, r := range rel {
		if walked[r] != windowsWay[r] {
			t.Errorf("%s: walked %s, Windows %s", r, walked[r], windowsWay[r])
		}
	}
	if !strings.Contains(walked[filepath.Join("node_modules", "p3", "lib", "4.js")], standInGroup) {
		t.Error("a file deep inside has no deny entry")
	}
	if walked["kept"] != before["kept"] || walked[filepath.Join("kept", "in")] != before[filepath.Join("kept", "in")] {
		t.Error("a protected folder changed")
	}
	if got := sddlOf(t, filepath.Join(outside, "x.txt")); got != outsideBefore {
		t.Error("the walk followed a junction")
	}
	// A second pass only reads.
	var again walkProgress
	_ = propagate(context.Background(), a, &again)
	if again.Changed.Load() != 0 {
		t.Errorf("a second pass changed %d objects", again.Changed.Load())
	}
	// Taken back.
	group, _ := windows.StringToSid(standInGroup)
	if err := removeFromFolder(a, group); err != nil {
		t.Fatal(err)
	}
	var back walkProgress
	if err := propagate(context.Background(), a, &back); err != nil {
		t.Fatal(err)
	}
	after := snapshot(t, a, rel)
	for _, r := range rel {
		if after[r] != before[r] {
			t.Errorf("%s: %s, was %s", r, after[r], before[r])
		}
	}
}

// The service with its worker, behind a real pipe: a lock answers at once and the passes run in the
// background; status answers within a second throughout and shows progress; a stop ends a pass at once; a new
// service goes on with it; client runs wait until it is done. Then uninstall takes everything back.
func TestWalkerAnswersAndResumes(t *testing.T) {
	base := lockTest(t)
	defer os.RemoveAll(base)
	roots := []string{filepath.Join(base, "globex"), filepath.Join(base, "private")}
	rels := map[string][]string{}
	befores := map[string]map[string]string{}
	for _, root := range roots {
		rels[root] = tree(t, root, 100, 100)
		befores[root] = snapshot(t, root, rels[root][:50])
	}
	stateDir := filepath.Join(base, "state")
	_ = os.MkdirAll(stateDir, 0o755)
	owner, _ := currentSID()
	home, _ := os.UserHomeDir()
	windir, _ := windows.GetWindowsDirectory()
	_ = writeState(stateDir, &state{Owner: owner, Workspaces: map[string]*workspace{"acme": {User: "acme-stand-in", SID: standInUser}}})
	var logMu sync.Mutex
	var lines []string
	log := func(l string) { logMu.Lock(); lines = append(lines, l); logMu.Unlock() }
	defer func() {
		logMu.Lock()
		for _, l := range lines {
			t.Log("service.log: " + l)
		}
		logMu.Unlock()
	}()
	group, _ := windows.StringToSid(standInGroup)
	open := func() *realBackend {
		b, err := openBackend(stateDir, log)
		if err != nil {
			t.Fatal(err)
		}
		b.group = group
		b.machine = Machine{Profile: home, Never: []string{windir}}
		b.publish()
		go b.walker()
		return b
	}
	b := open()
	pipe := `\\.\pipe\majhi-protect-walk-` + strconv.Itoa(os.Getpid())
	sddl, _ := PipeSDDL(owner)
	l, err := listen(pipe, sddl)
	if err != nil {
		t.Fatal(err)
	}
	server := &Server{Backend: b, Log: log}
	go func() { _ = server.Serve(l) }()
	ask := func(r Request) (*Response, time.Duration) {
		start := time.Now()
		conn, err := dial(pipe, false)
		if err != nil {
			t.Fatal(err)
		}
		res, err := Ask(conn, r)
		if err != nil {
			t.Fatalf("%s: %v", r.Op, err)
		}
		return &res, time.Since(start)
	}
	if _, d := ask(Request{Op: "lock", Roots: roots}); d > 2*time.Second {
		t.Errorf("the lock took %v", d)
	}
	var slowest time.Duration
	var st *Status
	for i := 0; i < 600; i++ {
		res, d := ask(Request{Op: "status"})
		slowest = max(slowest, d)
		st = res.Status
		if st.Protecting && st.Percent > 0 {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Logf("first progress: %d%%, eta %ds, walks %+v", st.Percent, st.ETA, st.Walks)
	if !st.Protecting {
		t.Fatal("no pass in progress")
	}
	if _, err := b.Start(nil, &Request{Workspace: "acme"}); err == nil || !strings.Contains(err.Error(), "protecting") {
		t.Errorf("a client run started during the pass: %v", err)
	}
	start := time.Now()
	b.stop()
	_ = l.Close()
	server.KillAll()
	if d := time.Since(start); d > 5*time.Second {
		t.Errorf("stop took %v", d)
	}
	time.Sleep(500 * time.Millisecond)
	saved, _ := readState(stateDir)
	if len(saved.Walks) == 0 || saved.Walks[0].Finished {
		t.Fatalf("the stopped pass is not kept to do: %+v", saved.Walks)
	}

	// A new service goes on.
	b = open()
	deadline := time.Now().Add(5 * time.Minute)
	for b.Status().Protecting && time.Now().Before(deadline) {
		qs := time.Now()
		_ = b.Status()
		slowest = max(slowest, time.Since(qs))
		time.Sleep(100 * time.Millisecond)
	}
	final := b.Status()
	t.Logf("done: %+v, slowest status %v", final.Walks, slowest)
	if final.Protecting {
		t.Fatal("the passes did not end")
	}
	if slowest > time.Second {
		t.Errorf("a status took %v", slowest)
	}
	for _, w := range final.Walks {
		if w.Errors > 0 || w.Total < 10000 {
			t.Errorf("walk %+v", w)
		}
	}
	for _, root := range roots {
		if !strings.Contains(sddlOf(t, filepath.Join(root, "node_modules", "p99", "lib", "99.js")), standInGroup) {
			t.Errorf("%s: the last file has no deny entry", root)
		}
	}
	// A root that is no longer one is taken back in the background.
	if err := b.Lock(selfConn{}, &Request{Op: "lock", Roots: roots[:1]}); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 600 && len(b.Status().Walks) > 1; i++ {
		time.Sleep(100 * time.Millisecond)
	}
	if got := snapshot(t, roots[1], rels[roots[1]][:50]); fmt.Sprint(got) != fmt.Sprint(befores[roots[1]]) {
		t.Error("the removed root did not get its rights back")
	}
	b.stop()
	// Uninstall takes back the rest.
	u, err := openBackend(stateDir, log)
	if err != nil {
		t.Fatal(err)
	}
	u.st.Workspaces = map[string]*workspace{} // the stand-in user is no account to delete
	u.removeAllFolders(group)
	if got := snapshot(t, roots[0], rels[roots[0]][:50]); fmt.Sprint(got) != fmt.Sprint(befores[roots[0]]) {
		t.Error("uninstall did not give the root its rights back")
	}
}

// A task folder with the user's allow, inside a root with the group's deny, next to a main repo whose working
// tree is denied and whose .git is allowed: git makes a worktree there, and status and commit work in it.
// The current user stands in for both the group and the workspace user, so this runs without admin: the
// entries name this user, and the owner of the folders may always change their rights back.
func TestGitWorktreeThroughDeny(t *testing.T) {
	base := lockTest(t)
	git, err := exec.LookPath("git")
	if err != nil {
		t.Skip("no git")
	}
	me, _ := currentSID()
	meSID, _ := windows.StringToSid(me)
	work, tasks := filepath.Join(base, "work"), filepath.Join(base, "tasks")
	repo := filepath.Join(work, "acme")
	task := filepath.Join(tasks, "acme", "t1")
	_ = os.MkdirAll(repo, 0o755)
	_ = os.MkdirAll(task, 0o755)
	run := func(dir string, args ...string) (string, error) {
		cmd := exec.Command(git, args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=Acme", "GIT_AUTHOR_EMAIL=dev@acme.test",
			"GIT_COMMITTER_NAME=Acme", "GIT_COMMITTER_EMAIL=dev@acme.test", "GIT_CONFIG_NOSYSTEM=1")
		out, err := cmd.CombinedOutput()
		return string(out), err
	}
	for _, args := range [][]string{{"init", "-q", "-b", "main"}, {"add", "."}, {"commit", "-q", "-m", "first"}} {
		if args[0] == "add" {
			_ = os.WriteFile(filepath.Join(repo, "README.md"), []byte("acme\n"), 0o644)
		}
		if out, err := run(repo, args...); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	ctx := context.Background()
	defer func() {
		for _, root := range []string{work, tasks} {
			removeLikeWindows(t, root, meSID)
		}
		for _, f := range []string{filepath.Join(repo, ".git"), repo, task, filepath.Join(tasks, "acme")} {
			_ = revoke(ctx, f, meSID)
		}
		_ = os.RemoveAll(base)
	}()
	// What lock and ensure give: the .git and the task folder to change, the folders above them up to a root to
	// pass through. Given before the deny: this process stands in for the group too, so after it the process
	// could not change rights inside the roots (the service is not in the group). The result is the same.
	if err := grant(ctx, filepath.Join(repo, ".git"), meSID, MaskModify, true); err != nil {
		t.Fatal(err)
	}
	if err := grant(ctx, task, meSID, MaskModify, true); err != nil {
		t.Fatal(err)
	}
	for _, d := range append(TraverseChain(filepath.Join(repo, ".git"), work), TraverseChain(task, tasks)...) {
		if err := grant(ctx, d, meSID, MaskTraverse, false); err != nil {
			t.Fatal(err)
		}
	}
	deny, _ := RootDenySDDL(me)
	for _, root := range []string{work, tasks} {
		addLikeWindows(t, root, deny)
	}
	if _, err := os.ReadFile(filepath.Join(repo, "README.md")); err == nil {
		t.Fatal("the working tree can be read: the deny does not hold")
	}
	wt := filepath.Join(task, "wt")
	steps := [][]string{
		{"--git-dir=" + filepath.Join(repo, ".git"), "worktree", "add", "-q", "-b", "task-1", wt},
	}
	for _, args := range steps {
		if out, err := run(task, args...); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	_ = os.WriteFile(filepath.Join(wt, "notes.md"), []byte("hello\n"), 0o644)
	for _, args := range [][]string{{"status", "--short"}, {"add", "notes.md"}, {"commit", "-q", "-m", "notes"}, {"log", "--oneline", "-1"}} {
		out, err := run(wt, args...)
		if err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
		t.Logf("git %s: %s", args[0], strings.TrimSpace(out))
	}
}
