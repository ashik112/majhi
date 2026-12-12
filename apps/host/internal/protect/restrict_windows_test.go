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

// The restricted-token model, probed as the current user without an administrator. Stand-ins: a made-up SID
// for the workspace user and one for majhi's group; no folder outside the scratch folder grants them, as no
// folder of the owner grants a real workspace user. Tools are copies under <scratch>/tools, so their grants
// stay in the scratch folder too (the times measured are those of the copies).

var (
	standInUser  = "S-1-5-21-1000-2000-3000-4001"
	standInGroup = "S-1-5-21-1000-2000-3000-4002"
)

func mustSIDs(t *testing.T, list ...string) []*windows.SID {
	var out []*windows.SID
	for _, s := range list {
		sid, err := windows.StringToSid(s)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, sid)
	}
	return out
}

func runToken(tok windows.Token, env map[string]string, cwd string, timeout time.Duration, argv ...string) (int, string) {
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
	case <-time.After(timeout):
		p.Kill()
		<-done
		return -2, "still running after " + timeout.String() + ": " + out.String()
	}
}

// grantTimed adds an inheritable allow entry for sid on path and everything inside, as majhi would once.
func grantTimed(t *testing.T, path, sid string, mask uint32) time.Duration {
	t.Helper()
	files := 0
	_ = filepath.WalkDir(path, func(string, os.DirEntry, error) error { files++; return nil })
	start := time.Now()
	sddl, _ := GrantSDDL(sid, mask, true)
	if err := addEntries(path, sddl); err != nil {
		t.Fatal(err)
	}
	d := time.Since(start)
	t.Logf("TIME grant %s: %v for %d files and folders", path, d.Round(time.Millisecond), files)
	return d
}

const restrictedNodeProbe = `
const fs=require('fs'),cp=require('child_process');
const out=[];const ok=(n,f)=>{try{f();out.push('PASS node '+n)}catch(e){out.push('FAIL node '+n+': '+e.message)}};
ok('write',()=>fs.writeFileSync('a.txt','x'));
ok('read',()=>fs.readFileSync('a.txt'));
ok('rename',()=>fs.renameSync('a.txt','b.txt'));
ok('mkdir',()=>fs.mkdirSync('d/e',{recursive:true}));
ok('realpathSync',()=>fs.realpathSync('d/e'));
ok('realpathSync.native',()=>fs.realpathSync.native('d/e'));
ok('readdir',()=>fs.readdirSync('.'));
ok('child with pipes',()=>{const r=cp.execFileSync(process.env.ComSpec,['/d','/c','echo hi']).toString();if(!r.includes('hi'))throw Error(r)});
ok('child node with pipes',()=>{const r=cp.execFileSync(process.execPath,['-e','process.stdin.pipe(process.stdout)'],{input:'x'}).toString();if(r!=='x')throw Error(r)});
ok('rm',()=>fs.rmSync('d',{recursive:true}));
const other=process.argv[2];
ok('a deep file in an ungranted tree is closed',()=>{let t=false;try{fs.readFileSync(other+'\\deep\\secret.txt')}catch{t=true}if(!t)throw Error('read it')});
ok('an ungranted tree cannot be listed',()=>{let t=false;try{fs.readdirSync(other)}catch{t=true}if(!t)throw Error('listed it')});
ok('an ungranted tree cannot be written',()=>{let t=false;try{fs.writeFileSync(other+'\\deep\\new.txt','x')}catch{t=true}if(!t)throw Error('wrote it')});
fs.mkdirSync('sub/inner',{recursive:true});
let fin=false;const w=fs.watch('.',{recursive:true},(ev,f)=>{if(f&&f.includes('w.txt')){out.push('PASS node fs.watch recursive');finish()}});
setTimeout(()=>fs.writeFileSync('sub/inner/w.txt','x'),300);
const tm=setTimeout(()=>{out.push('FAIL node fs.watch recursive: no event');finish()},5000);
function finish(){if(fin)return;fin=true;clearTimeout(tm);w.close();
fs.promises.realpath('.').then(()=>out.push('PASS node fs.promises.realpath'),e=>out.push('FAIL node fs.promises.realpath: '+e.message)).finally(()=>{
console.log(out.join('\n'));process.exit(out.some(l=>l.startsWith('FAIL'))?1:0)})}
`

func TestRestrictedRun(t *testing.T) {
	if os.Getenv("MAJHI_RESTRICT_TEST") == "" {
		t.Skip("set MAJHI_RESTRICT_TEST=1, copy the tools to ./tools, and run from a scratch folder")
	}
	wd, _ := os.Getwd()
	tools := filepath.Join(wd, "tools")
	base := filepath.Join(wd, fmt.Sprintf("rt-%d", time.Now().UnixNano()))
	defer os.RemoveAll(base)
	profile, task, other := filepath.Join(base, "profile"), filepath.Join(base, "tasks", "acme"), filepath.Join(base, "other")
	for _, d := range []string{base, filepath.Join(other, "deep")} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.WriteFile(filepath.Join(other, "deep", "secret.txt"), []byte("s"), 0o644)
	// Folders majhi makes for the workspace: granted while empty.
	for _, d := range []string{profile, task} {
		_ = os.MkdirAll(d, 0o755)
		grantTimed(t, d, standInUser, MaskModify)
	}
	for _, d := range []string{"AppData/Roaming", "AppData/Local/Temp", "npm-cache", "pnpm-store"} {
		_ = os.MkdirAll(filepath.Join(profile, d), 0o755)
	}
	// The main repo's .git, copied from a real one with its loose objects, granted once.
	src := os.Getenv("MAJHI_RESTRICT_REPO")
	repo := filepath.Join(base, "repo")
	if src != "" {
		if out, err := exec.Command("robocopy", filepath.Join(src, ".git"), filepath.Join(repo, ".git"), "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/NP").CombinedOutput(); err != nil && !strings.Contains(err.Error(), "exit status 1") {
			t.Logf("robocopy: %v %s", err, out)
		}
		grantTimed(t, filepath.Join(repo, ".git"), standInUser, MaskModify)
	}
	// Tool folders: the group reads them.
	for _, d := range []string{"node", "python", "git", "claude"} {
		if _, err := os.Stat(filepath.Join(tools, d)); err == nil {
			grantTimed(t, filepath.Join(tools, d), standInGroup, MaskRead)
		}
	}
	var own windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_ALL_ACCESS, &own); err != nil {
		t.Fatal(err)
	}
	defer own.Close()
	me, _ := own.GetTokenUser()
	system32 := filepath.Join(os.Getenv("SystemRoot"), "System32")
	env := map[string]string{
		"SystemRoot": os.Getenv("SystemRoot"), "windir": os.Getenv("windir"), "ComSpec": os.Getenv("ComSpec"),
		"PATHEXT": os.Getenv("PATHEXT"), "SystemDrive": os.Getenv("SystemDrive"),
		"PATH": strings.Join([]string{filepath.Join(tools, "node"), filepath.Join(tools, "python"), filepath.Join(tools, "python", "Scripts"),
			filepath.Join(tools, "git", "cmd"), filepath.Join(tools, "claude"), system32, filepath.Join(system32, "WindowsPowerShell", "v1.0")}, ";"),
		"USERPROFILE": profile, "HOME": profile, "APPDATA": filepath.Join(profile, "AppData", "Roaming"),
		"LOCALAPPDATA": filepath.Join(profile, "AppData", "Local"), "TEMP": filepath.Join(profile, "AppData", "Local", "Temp"),
		"TMP": filepath.Join(profile, "AppData", "Local", "Temp"), "npm_config_cache": filepath.Join(profile, "npm-cache"),
		"npm_config_store_dir": filepath.Join(profile, "pnpm-store"), "GIT_CONFIG_NOSYSTEM": "1",
	}
	user, group := mustSIDs(t, standInUser)[0], mustSIDs(t, standInGroup)[0]
	// ALL APPLICATION PACKAGES (S-1-15-2-1) cannot be a restricting SID: CreateRestrictedToken refuses it
	// (TestRestrictedTokenSIDs). TrustedInstaller is tried in its place: it owns Windows' own files.
	everyone := mustSIDs(t, "S-1-1-0")[0]
	installer := mustSIDs(t, "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464")[0]
	system := mustSIDs(t, "S-1-5-18")[0]
	// The process's own SID is added to the default DACL here only because the stand-in is not the token's user.
	owners := []*windows.SID{system, me.User.Sid, user, group}
	variants := map[string][]*windows.SID{
		"user, group, Everyone":                          {user, group, everyone},
		"user, group, Everyone, logon":                   {user, group, everyone, logonSID(own)},
		"user, group, Everyone, TrustedInstaller":        {user, group, everyone, installer},
		"user, group, Everyone, TrustedInstaller, logon": {user, group, everyone, installer, logonSID(own)},
	}
	ps := filepath.Join(system32, "WindowsPowerShell", "v1.0", "powershell.exe")
	tokens := map[string]windows.Token{}
	for name, restrict := range variants {
		tok, err := restrictedToken(own, restrict, owners)
		if err != nil {
			t.Fatal(name, err)
		}
		defer tok.Close()
		tokens[name] = tok
		for _, argv := range [][]string{
			{ps, "-NoProfile", "-Command", "Set-Content p.txt y; Get-Content p.txt; Remove-Item p.txt"},
			{os.Getenv("ComSpec"), "/d", "/c", "echo ok"},
			{filepath.Join(tools, "node", "node.exe"), "-e", "console.log(require('fs').realpathSync.native('.'))"},
			{filepath.Join(tools, "python", "python.exe"), "-c", "print(1)"},
			{filepath.Join(tools, "git", "cmd", "git.exe"), "--version"},
		} {
			code, out := runToken(tok, env, task, time.Minute, argv...)
			t.Logf("VARIANT %s: %s exit %d (0x%x) %s", name, filepath.Base(argv[0]), code, uint32(code), strings.TrimSpace(out))
		}
	}
	tok := tokens["user, group, Everyone, TrustedInstaller, logon"]
	if v := os.Getenv("MAJHI_RESTRICT_VARIANT"); v != "" {
		tok = tokens[v]
	}
	check := func(name string, wantOK bool, cwd string, timeout time.Duration, argv ...string) string {
		code, out := runToken(tok, env, cwd, timeout, argv...)
		if (code == 0) != wantOK {
			t.Errorf("FAIL %s (exit %d): %s", name, code, strings.TrimSpace(out))
		} else {
			t.Logf("PASS %s", name)
		}
		return out
	}
	cmd := os.Getenv("ComSpec")
	check("cmd in the task folder", true, task, time.Minute, cmd, "/d", "/c", "echo x> c.txt && type c.txt && dir >nul && del c.txt")
	check("cmd cannot read a deep file of an ungranted tree", false, task, time.Minute, cmd, "/d", "/c", "type "+filepath.Join(other, "deep", "secret.txt"))
	check("powershell in the task folder", true, task, time.Minute, ps, "-NoProfile", "-Command",
		"$ErrorActionPreference='Stop'; Set-Content p.txt y; Get-Content p.txt | Out-Null; Get-ChildItem | Out-Null; Remove-Item p.txt")
	check("powershell cannot list an ungranted tree", false, task, time.Minute, ps, "-NoProfile", "-Command", "Get-ChildItem -LiteralPath '"+other+"' -ErrorAction Stop")
	// The owner's real folders, untouched: denied too.
	check("cmd cannot list the owner's Documents", false, task, time.Minute, cmd, "/d", "/c", "dir \""+filepath.Join(os.Getenv("USERPROFILE"), "Documents")+"\"")
	node := filepath.Join(tools, "node", "node.exe")
	if _, err := os.Stat(node); err == nil {
		probe := filepath.Join(task, "probe.js")
		_ = os.WriteFile(probe, []byte(restrictedNodeProbe), 0o644)
		code, out := runToken(tok, env, task, 2*time.Minute, node, probe, other)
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
		_ = os.Remove(probe)
	}
	git := filepath.Join(tools, "git", "cmd", "git.exe")
	if _, err := os.Stat(git); err == nil && src != "" {
		wt := filepath.Join(task, "wt")
		gitc := []string{git, "-c", "core.fsmonitor=false", "-c", "user.name=Acme", "-c", "user.email=dev@acme.test", "-c", "safe.directory=*"}
		check("git worktree add from the granted main repo", true, repo, 3*time.Minute, append(gitc, "worktree", "add", "-q", "--detach", wt, "HEAD")...)
		check("git status in the worktree", true, wt, 2*time.Minute, append(gitc, "status", "--porcelain")...)
		_ = os.WriteFile(filepath.Join(wt, "acme-probe.txt"), []byte("1"), 0o644)
		check("git add in the worktree", true, wt, time.Minute, append(gitc, "add", "acme-probe.txt")...)
		check("git commit in the worktree", true, wt, time.Minute, append(gitc, "commit", "-q", "-m", "probe")...)
	}
	if _, err := os.Stat(node); err == nil {
		proj := filepath.Join(task, "npm-proj")
		_ = os.MkdirAll(proj, 0o755)
		_ = os.WriteFile(filepath.Join(proj, "package.json"), []byte(`{"name":"acme-probe","version":"1.0.0","private":true}`), 0o644)
		check("npm install", true, proj, 4*time.Minute, cmd, "/d", "/c", "npm install --no-audit --no-fund is-number@7")
		pproj := filepath.Join(task, "pnpm-proj")
		_ = os.MkdirAll(pproj, 0o755)
		_ = os.WriteFile(filepath.Join(pproj, "package.json"), []byte(`{"name":"acme-probe","version":"1.0.0","private":true}`), 0o644)
		if _, err := os.Stat(filepath.Join(tools, "node", "pnpm.cmd")); err == nil {
			check("pnpm add", true, pproj, 4*time.Minute, cmd, "/d", "/c", "pnpm add is-number@7")
		} else {
			t.Log("SKIP pnpm: not in the node folder")
		}
		codexJS := filepath.Join(tools, "node", "node_modules", "@openai", "codex", "bin", "codex.js")
		if _, err := os.Stat(codexJS); err == nil {
			code, out := runToken(tok, env, task, 5*time.Second, node, codexJS, "app-server")
			if code == -2 {
				t.Log("PASS codex app-server started and kept running")
			} else {
				t.Errorf("FAIL codex app-server ended (exit %d): %s", code, strings.TrimSpace(out))
			}
		} else {
			t.Log("SKIP codex: not in the node folder")
		}
	}
	if py := filepath.Join(tools, "python", "python.exe"); fileExists(py) {
		check("python venv", true, task, 3*time.Minute, py, "-m", "venv", "venv")
		check("python in the venv", true, task, time.Minute, filepath.Join(task, "venv", "Scripts", "python.exe"), "-c", "import os; os.listdir('.'); print(os.path.realpath('.'))")
	}
	if cl := filepath.Join(tools, "claude", "claude.exe"); fileExists(cl) {
		check("claude --version", true, task, 2*time.Minute, cl, "--version")
	}
}

func fileExists(p string) bool { _, err := os.Stat(p); return err == nil }

func TestRestrictedTokenSIDs(t *testing.T) {
	if os.Getenv("MAJHI_RESTRICT_TEST") == "" {
		t.Skip()
	}
	var own windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_ALL_ACCESS, &own); err != nil {
		t.Fatal(err)
	}
	defer own.Close()
	for _, s := range []string{standInUser, "S-1-1-0", "S-1-15-2-1", "S-1-5-18"} {
		_, err := restrictedToken(own, mustSIDs(t, s), mustSIDs(t, "S-1-5-18"))
		t.Logf("%s: %v", s, err)
	}
}
