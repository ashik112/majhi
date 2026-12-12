//go:build windows

package protect

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// state is what the service keeps in its own folder, which only SYSTEM and the Administrators may read.
type state struct {
	// Owner is the SID of the Windows user who turned protection on: the only one who may use the service.
	Owner string `json:"owner"`
	// Group is the SID of majhi's group, so uninstall can check that no entry of it is left.
	Group      string                `json:"group,omitempty"`
	Port       int                   `json:"port,omitempty"`
	Workspaces map[string]*workspace `json:"workspaces"`
	// Roots are majhi's roots as last sent (Request.Roots): the tops a user gets traverse entries up to.
	Roots []string `json:"roots,omitempty"`
	// Denied are the folders that have the group's deny entries; GroupFolders those with the group's allow
	// entries (tool folders). Uninstall removes the group's entries from both, then the group.
	Denied       []string `json:"denied,omitempty"`
	GroupFolders []string `json:"groupFolders,omitempty"`
	// Walks are the passes over roots not done yet, and the last one of each root (walker_windows.go).
	Walks []Walk `json:"walks,omitempty"`
	// MadeUserList: majhi made the registry key that hides users, so uninstall removes it once it is empty.
	MadeUserList bool `json:"madeUserList,omitempty"`
	// SSHAgent is how Windows' SSH agent was before majhi changed it, so uninstall puts it back.
	SSHAgent *sshAgentBefore `json:"sshAgent,omitempty"`
}

type sshAgentBefore struct {
	StartType uint32 `json:"startType"`
	Running   bool   `json:"running"`
}

type workspace struct {
	User string `json:"user"`
	SID  string `json:"sid"`
	// Secret is the user's password, sealed with DPAPI for SYSTEM: no other account can open it.
	Secret string `json:"secret"`
	// Folders are the folders this user was given, so removing the workspace takes its rights back.
	Folders []string `json:"folders,omitempty"`
}

const (
	userListKey = `SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList`
	profileList = `SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList`
	maxFolders1 = 4096
)

// StateDir is the service's own folder.
func StateDir() string {
	dir, err := windows.KnownFolderPath(windows.FOLDERID_ProgramData, 0)
	if err != nil {
		dir = `C:\ProgramData`
	}
	return filepath.Join(dir, "majhi", "protect")
}

// InstallDir is where the service's copy of the helper lives, which only administrators may change.
func InstallDir() string {
	dir, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0)
	if err != nil {
		dir = `C:\Program Files`
	}
	return filepath.Join(dir, "majhi")
}

func readState(dir string) (*state, error) {
	data, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil {
		return nil, err
	}
	var st state
	if err := json.Unmarshal(data, &st); err != nil {
		return nil, err
	}
	if st.Workspaces == nil {
		st.Workspaces = map[string]*workspace{}
	}
	return &st, nil
}

func writeState(dir string, st *state) error {
	data, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp := filepath.Join(dir, "state.json.tmp")
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(dir, "state.json"))
}

// makeStateDir makes the service's folder private to SYSTEM and the Administrators.
func makeStateDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	sd, err := windows.SecurityDescriptorFromString(StateDirSDDL)
	if err != nil {
		return err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil)
}

func seal(secret string) (string, error) {
	in := []byte(secret)
	blob := windows.DataBlob{Size: uint32(len(in)), Data: &in[0]}
	var out windows.DataBlob
	if err := windows.CryptProtectData(&blob, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out); err != nil {
		return "", err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data)))
	return base64.StdEncoding.EncodeToString(unsafe.Slice(out.Data, out.Size)), nil
}

func unseal(sealed string) (string, error) {
	in, err := base64.StdEncoding.DecodeString(sealed)
	if err != nil || len(in) == 0 {
		return "", errors.New("a sealed password is damaged")
	}
	blob := windows.DataBlob{Size: uint32(len(in)), Data: &in[0]}
	var out windows.DataBlob
	if err := windows.CryptUnprotectData(&blob, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &out); err != nil {
		return "", err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(out.Data)))
	return string(unsafe.Slice(out.Data, out.Size)), nil
}

// newPassword is long and random, with every kind of character a password policy may ask for.
func newPassword() string {
	b := make([]byte, 30)
	_, _ = rand.Read(b)
	return "Mj7!" + base64.RawURLEncoding.EncodeToString(b)
}

// profileOf is a user's profile folder, from the registry.
func profileOf(sid string) string {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, profileList+`\`+sid, registry.QUERY_VALUE)
	if err != nil {
		return ""
	}
	defer k.Close()
	v, _, err := k.GetStringValue("ProfileImagePath")
	if err != nil {
		return ""
	}
	if expanded, err := registry.ExpandString(v); err == nil {
		v = expanded
	}
	return v
}

func profilesDir() string {
	k, err := registry.OpenKey(registry.LOCAL_MACHINE, profileList, registry.QUERY_VALUE)
	if err != nil {
		return `C:\Users`
	}
	defer k.Close()
	v, _, err := k.GetStringValue("ProfilesDirectory")
	if err != nil {
		return `C:\Users`
	}
	if expanded, err := registry.ExpandString(v); err == nil {
		v = expanded
	}
	return v
}

// machineOf is what CheckFolder knows of this computer, for the owner with this profile.
func machineOf(profile string) Machine {
	windir, _ := windows.GetWindowsDirectory()
	if windir == "" {
		windir = `C:\Windows`
	}
	m := Machine{Profile: profile, Never: []string{windir, StateDir(), InstallDir()}, Shared: []string{profilesDir()}}
	for _, id := range []*windows.KNOWNFOLDERID{windows.FOLDERID_ProgramFiles, windows.FOLDERID_ProgramFilesX86, windows.FOLDERID_ProgramData} {
		if dir, err := windows.KnownFolderPath(id, 0); err == nil {
			m.Shared = append(m.Shared, dir)
		}
	}
	return m
}

// realBackend makes a Windows user per workspace and starts runs as it.
type realBackend struct {
	dir string
	log func(string)

	// opMu serializes the requests that change things (ensure, lock, remove); they may take long. Nothing
	// that must answer at once (status, stop, a run's start) ever waits for it: those read snap and users.
	opMu    sync.Mutex
	snap    atomic.Pointer[Status]
	users   atomic.Pointer[map[string]workspace]
	ctx     context.Context
	cancel  context.CancelFunc
	st      *state
	machine Machine
	group   *windows.SID
	// wfp is the service's session with the filter engine, whose filters last as long as it (wfp_windows.go).
	wfp      *wfpEngine
	netPort  int // the port the filters were set for; -1 before they are
	netErr   error
	unlocked []Unlocked
	// live is the pass over a root in progress; wake tells the worker there is one to do.
	live atomic.Pointer[liveWalk]
	wake chan struct{}
}

// openBackend is the backend for uninstall: the group is looked up, never made.
func openBackend(dir string, log func(string)) (*realBackend, error) {
	st, err := readState(dir)
	if err != nil {
		return nil, err
	}
	b := &realBackend{dir: dir, log: log, st: st, machine: machineOf(profileOf(st.Owner)), netPort: -1, wake: make(chan struct{}, 1)}
	b.ctx, b.cancel = context.WithCancel(context.Background())
	if sid, _, _, err := windows.LookupSID("", GroupName); err == nil {
		b.group = sid
	}
	return b, nil
}

func newRealBackend(dir string, log func(string)) (*realBackend, error) {
	st, err := readState(dir)
	if err != nil {
		return nil, fmt.Errorf("the service has no owner yet (%v): run `majhi-host service install`", err)
	}
	if !ValidSID(st.Owner) {
		return nil, errors.New("the service's owner is not a SID")
	}
	b := &realBackend{dir: dir, log: log, st: st, machine: machineOf(profileOf(st.Owner)), netPort: -1, wake: make(chan struct{}, 1)}
	b.ctx, b.cancel = context.WithCancel(context.Background())
	if err := b.setUpGroup(); err != nil {
		return nil, err
	}
	b.publish()
	return b, nil
}

// serve opens the filter session and sets the filters, for the running service (not for uninstall).
func (b *realBackend) serve() {
	b.opMu.Lock()
	defer b.opMu.Unlock()
	if err := b.setNetwork(b.st.Port); err != nil {
		b.log("network: " + err.Error())
	}
	b.publish()
	// Passes over roots left from before the service stopped go on.
	go b.walker()
	// Old firewall rules go in the background: PowerShell takes seconds.
	go func() {
		defer recoverLog(b.log, "firewall cleanup")
		removeOldFirewallRules()
	}()
}

// stop cancels the work in progress, at once: folder changes stop between folders.
func (b *realBackend) stop() { b.cancel() }

// publish makes what Status and Start read, from the state. Called with opMu held, after each change.
func (b *realBackend) publish() {
	ids := make([]string, 0, len(b.st.Workspaces))
	users := make(map[string]workspace, len(b.st.Workspaces))
	for id, ws := range b.st.Workspaces {
		ids = append(ids, id)
		users[id] = *ws
	}
	sort.Strings(ids)
	st := Status{Installed: true, Running: true, Version: Version, Workspaces: ids, Port: b.st.Port,
		Unlocked: append([]Unlocked(nil), b.unlocked...), Filters: b.netErr == nil && b.netPort >= 0,
		Walks: append([]Walk(nil), b.st.Walks...)}
	if b.netErr != nil {
		st.Network = b.netErr.Error()
	}
	b.snap.Store(&st)
	b.users.Store(&users)
}

// setUpGroup makes the group every workspace user is in, which may start runs (batch logon) but never sign
// in at the screen, over Remote Desktop or from the network.
func (b *realBackend) setUpGroup() error {
	if err := netLocalGroupAdd(GroupName, "majhi client workspaces"); err != nil && err != windowsErrno(errorAliasExists) && err != windowsErrno(nerrGroupExists) {
		return fmt.Errorf("cannot make the %s group: %w", GroupName, err)
	}
	sid, _, _, err := windows.LookupSID("", GroupName)
	if err != nil {
		return err
	}
	b.group = sid
	b.st.Group = sid.String()
	if err := addAccountRights(sid, []string{"SeBatchLogonRight", "SeDenyInteractiveLogonRight",
		"SeDenyRemoteInteractiveLogonRight", "SeDenyNetworkLogonRight"}); err != nil {
		return fmt.Errorf("cannot set the logon rights of %s: %w", GroupName, err)
	}
	return nil
}

func windowsErrno(code int) error { return windows.Errno(code) }

// setNetwork sets the group's filters for majhi's port. Until it works no run starts: Ensure answers with its
// error, and Status shows it.
func (b *realBackend) setNetwork(port int) error {
	if b.netErr == nil && port == b.netPort {
		return nil
	}
	err := func() error {
		if b.wfp == nil {
			e, err := openWFP(true)
			if err != nil {
				return err
			}
			b.wfp = e
		}
		return b.wfp.setFilters(b.group.String(), port)
	}()
	if err != nil {
		b.netErr = fmt.Errorf("Windows did not take majhi's network rules for client workspaces (%v)", err)
		return b.netErr
	}
	b.netErr, b.netPort = nil, port
	return nil
}

// removeOldFirewallRules removes the Windows Firewall rules an earlier version made: the filters replace them.
func removeOldFirewallRules() {
	system, _ := windows.GetSystemDirectory()
	ps := filepath.Join(system, "WindowsPowerShell", "v1.0", "powershell.exe")
	_ = exec.Command(ps, "-NoProfile", "-NonInteractive", "-Command",
		"Get-NetFirewallRule -Group 'majhi client protection' -ErrorAction SilentlyContinue | Remove-NetFirewallRule").Run()
}

// Status answers from the last published snapshot: it never waits.
func (b *realBackend) Status() Status {
	st := *b.snap.Load()
	st.Workspaces = append([]string(nil), st.Workspaces...)
	b.walkStatus(&st, st.Walks)
	return st
}

// userComment marks the Windows users majhi made: a user of the same name without it is someone else's.
const userComment = "majhi: runs the agents of one client workspace"

// user makes the workspace's user when it has none: hidden from the sign-in screen, in the group, with a
// password only the service knows.
func (b *realBackend) user(id string) (*workspace, error) {
	if ws := b.st.Workspaces[id]; ws != nil {
		return ws, nil
	}
	name := UserName(id)
	password := newPassword()
	err := netUserAdd(name, password, userComment)
	if err == windowsErrno(nerrUserExists) {
		// Left by an earlier install, the service no longer knows its password, so it sets a new one. A user
		// of that name that majhi did not make is never touched.
		if comment, cerr := netUserComment(name); cerr != nil || comment != userComment {
			return nil, fmt.Errorf("a Windows user named %s is there and is not majhi's: remove or rename it", name)
		}
		err = netUserSetPassword(name, password)
	}
	if err != nil {
		return nil, fmt.Errorf("cannot make the Windows user %s: %w", name, err)
	}
	if err := netLocalGroupAddMember(GroupName, name); err != nil && err != windowsErrno(errorMemberInAlias) {
		return nil, fmt.Errorf("cannot add %s to %s: %w", name, GroupName, err)
	}
	if k, existed, err := registry.CreateKey(registry.LOCAL_MACHINE, userListKey, registry.SET_VALUE); err == nil {
		if !existed {
			b.st.MadeUserList = true
		}
		_ = k.SetDWordValue(name, 0)
		k.Close()
	}
	sid, _, _, err := windows.LookupSID("", name)
	if err != nil {
		return nil, err
	}
	sealed, err := seal(password)
	if err != nil {
		return nil, err
	}
	ws := &workspace{User: name, SID: sid.String(), Secret: sealed}
	b.st.Workspaces[id] = ws
	if err := writeState(b.dir, b.st); err != nil {
		return nil, err
	}
	b.log("made the user " + name + " for " + id)
	return ws, nil
}

// addPath adds p to a list of folders majhi changed, so uninstall takes the change back.
func addPath(list *[]string, p string) bool {
	for _, f := range *list {
		if strings.EqualFold(f, p) {
			return false
		}
	}
	if len(*list) >= maxFolders1 {
		return false
	}
	*list = append(*list, p)
	return true
}

// tops are the folders a user gets traverse entries up to: the owner's profile and majhi's roots.
func (b *realBackend) tops() []string {
	return append([]string{b.machine.Profile}, b.st.Roots...)
}

func (b *realBackend) Lock(c Conn, r *Request) error {
	b.opMu.Lock()
	defer b.opMu.Unlock()
	defer b.publish()
	return b.lock(c, r)
}

// lock gives each root the group's deny entry (RootDenySDDL) and takes it off folders that are no longer
// roots, both in the background (walker_windows.go): a new root is walked once, and adding a workspace never
// walks the others again. Each client workspace's user gets its projects' .git folders, not their working
// trees, so its task folders' worktrees work. What the owner may not change is left as it is and reported.
// Every change is written to the state before it is made, so uninstall finds it.
func (b *realBackend) lock(c Conn, r *Request) error {
	roots := make([]string, 0, len(r.Roots))
	for _, p := range r.Roots {
		roots = append(roots, CleanPath(p))
	}
	type project struct {
		path string
		sid  *windows.SID
		ws   *workspace
	}
	var projects []project
	for _, p := range r.Projects {
		ws, err := b.user(p.Workspace)
		if err != nil {
			return err
		}
		sid, err := windows.StringToSid(ws.SID)
		if err != nil {
			return err
		}
		path := CleanPath(p.Path)
		if b.machine.CheckFolder(path) != nil {
			continue
		}
		projects = append(projects, project{path, sid, ws})
	}
	var lockable []string
	var unlocked []Unlocked
	err := c.AsCaller(func() error {
		for _, root := range roots {
			if err := b.machine.CheckFolder(root); err != nil {
				unlocked = append(unlocked, Unlocked{Path: root, Reason: err.Error()})
				continue
			}
			if _, err := os.Stat(root); err != nil {
				continue // locked once it is there
			}
			// The walk runs as the service: it only goes where the owner could make the change too.
			if err := canChangeRights(root); err != nil {
				unlocked = append(unlocked, Unlocked{Path: root, Reason: "you cannot change its rights"})
				continue
			}
			lockable = append(lockable, root)
			unlocked = append(unlocked, openInside(root)...)
		}
		return nil
	})
	if err != nil {
		return err
	}
	for _, root := range lockable {
		if addPath(&b.st.Denied, root) || b.removing(root) {
			b.queueWalk(root, false)
		}
	}
	for _, p := range append([]string(nil), b.st.Denied...) {
		still := false
		for _, root := range roots {
			if strings.EqualFold(p, root) {
				still = true
			}
		}
		if !still && !b.removing(p) {
			b.queueWalk(p, true)
		}
	}
	b.st.Roots = roots
	// A project's .git and the folders above it up to a root: the .git to read and write (worktrees, commits),
	// the others to pass through only.
	type change struct {
		path    string
		sid     *windows.SID
		mask    uint32
		inherit bool
	}
	var changes []change
	tops := b.tops()
	for _, p := range projects {
		git := p.path + `\.git`
		if info, err := os.Stat(git); err != nil || !info.IsDir() {
			continue
		}
		addPath(&p.ws.Folders, git)
		changes = append(changes, change{git, p.sid, MaskModify, true})
		for _, dir := range TraverseChain(git, tops...) {
			addPath(&p.ws.Folders, dir)
			changes = append(changes, change{dir, p.sid, MaskTraverse, false})
		}
	}
	if err := writeState(b.dir, b.st); err != nil {
		return err
	}
	b.wakeWalker()
	err = c.AsCaller(func() error {
		for _, ch := range changes {
			if err := b.ctx.Err(); err != nil {
				return errors.New("the service is stopping")
			}
			if err := grant(b.ctx, ch.path, ch.sid, ch.mask, ch.inherit); err != nil {
				unlocked = append(unlocked, Unlocked{Path: ch.path, Reason: err.Error()})
			}
		}
		return nil
	})
	b.unlocked = unlocked
	for _, u := range unlocked {
		b.log("not locked: " + u.Path + ": " + u.Reason)
	}
	if werr := writeState(b.dir, b.st); err == nil {
		err = werr
	}
	return err
}

// removing: a pass that takes the lock off p is waiting or running.
func (b *realBackend) removing(p string) bool {
	for _, w := range b.st.Walks {
		if w.Remove && !w.Finished && strings.EqualFold(w.Path, p) {
			return true
		}
	}
	return false
}

// canChangeRights checks that the calling thread's user may change path's rights.
func canChangeRights(path string) error {
	h, err := windows.CreateFile(utf16(path), windows.WRITE_DAC|windows.READ_CONTROL,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return err
	}
	return windows.CloseHandle(h)
}
func without(list []string, p string) []string {
	out := list[:0:0]
	for _, f := range list {
		if !strings.EqualFold(f, p) {
			out = append(out, f)
		}
	}
	return out
}

// openInside lists the folders right inside a root whose own entries let every account in: they are read
// before the root's deny, so the lock does not reach them. majhi does not change them; the owner is told.
func openInside(root string) []Unlocked {
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	var out []Unlocked
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		p := root + `\` + e.Name()
		if _, list, err := readACEs(p); err == nil && OpensToAll(list) {
			out = append(out, Unlocked{Path: p, Reason: "its own rights let every account in"})
		}
	}
	return out
}

func (b *realBackend) Ensure(c Conn, r *Request) error {
	b.opMu.Lock()
	defer b.opMu.Unlock()
	defer b.publish()
	ws, err := b.user(r.Workspace)
	if err != nil {
		return err
	}
	if r.Port != 0 && r.Port != b.st.Port {
		b.st.Port = r.Port
		_ = writeState(b.dir, b.st)
	}
	if err := b.setNetwork(b.st.Port); err != nil {
		return err
	}
	if len(r.Roots) > 0 || len(r.Projects) > 0 {
		if err := b.lock(c, r); err != nil {
			return err
		}
	}
	userSID, err := windows.StringToSid(ws.SID)
	if err != nil {
		return err
	}
	for _, list := range [][]string{r.Write, r.Read} {
		for _, p := range list {
			if err := b.machine.CheckFolder(p); err != nil {
				return err
			}
		}
	}
	// What is changed is written down first, so uninstall finds it even if the service stops half way.
	type change struct {
		path    string
		sid     *windows.SID
		mask    uint32
		inherit bool
		soft    bool // a failure is logged, not returned
	}
	var changes []change
	tops := b.tops()
	for i, list := range [][]string{r.Write, r.Read} {
		mask := uint32(MaskModify)
		if i == 1 {
			mask = MaskRead
		}
		for _, p := range list {
			p = CleanPath(p)
			addPath(&ws.Folders, p)
			changes = append(changes, change{p, userSID, mask, true, false})
			for _, dir := range TraverseChain(p, tops...) {
				addPath(&ws.Folders, dir)
				changes = append(changes, change{dir, userSID, MaskTraverse, false, false})
			}
		}
	}
	// Tool folders are shared by every workspace and often belong to Windows (Program Files), where the Users
	// group already reads them: a folder the owner cannot change is left as it is.
	for _, p := range r.Tools {
		p = CleanPath(p)
		if b.machine.CheckFolder(p) != nil {
			continue
		}
		addPath(&b.st.GroupFolders, p)
		changes = append(changes, change{p, b.group, MaskRead, true, true})
		for _, dir := range TraverseChain(p, tops...) {
			addPath(&b.st.GroupFolders, dir)
			changes = append(changes, change{dir, b.group, MaskTraverse, false, true})
		}
	}
	if err := writeState(b.dir, b.st); err != nil {
		return err
	}
	return c.AsCaller(func() error {
		for _, ch := range changes {
			if err := b.ctx.Err(); err != nil {
				return errors.New("the service is stopping")
			}
			if err := grant(b.ctx, ch.path, ch.sid, ch.mask, ch.inherit); err != nil {
				if ch.soft {
					b.log("tools: " + err.Error())
					continue
				}
				return err
			}
		}
		return nil
	})
}

// profileVars are the variables that say whose files are whose: a run gets its user's, not the owner's.
var profileVars = []string{"USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH", "USERNAME", "USERDOMAIN", "PUBLIC", "ALLUSERSPROFILE", "ProgramData", "SystemRoot", "windir", "ComSpec", "SystemDrive"}

func userEnv(token windows.Token, run map[string]string) map[string]string {
	env := map[string]string{}
	for k, v := range run {
		env[k] = v
	}
	var block *uint16
	if windows.CreateEnvironmentBlock(&block, token, false) != nil {
		return env
	}
	defer windows.DestroyEnvironmentBlock(block)
	own := map[string]string{}
	for p := unsafe.Pointer(block); ; {
		entry := windows.UTF16PtrToString((*uint16)(p))
		if entry == "" {
			break
		}
		if k, v, ok := strings.Cut(entry, "="); ok && k != "" {
			own[strings.ToUpper(k)] = v
		}
		p = unsafe.Add(p, (len(windows.StringToUTF16(entry)))*2)
	}
	set := func(name string) {
		v, ok := own[strings.ToUpper(name)]
		if !ok {
			return
		}
		for k := range env {
			if strings.EqualFold(k, name) {
				delete(env, k)
			}
		}
		env[name] = v
	}
	for _, name := range profileVars {
		set(name)
	}
	// The run's own temp folder, when the server gave one; else the user's.
	if lookupEnv(run, "TEMP") == "" {
		set("TEMP")
		set("TMP")
	}
	return env
}

func (b *realBackend) Start(c Conn, r *Request) (Process, error) {
	snap := b.snap.Load()
	if snap.Network != "" {
		return nil, errors.New(snap.Network)
	}
	if msg := b.protecting(); msg != "" {
		return nil, errors.New(msg)
	}
	w, ok := (*b.users.Load())[r.Workspace]
	if !ok {
		return nil, errors.New("the workspace has no user yet")
	}
	ws := &w
	password, err := unseal(ws.Secret)
	if err != nil {
		return nil, err
	}
	token, err := logonUser(ws.User, password)
	if err != nil {
		return nil, fmt.Errorf("cannot sign in as %s: %w", ws.User, err)
	}
	profile, err := loadUserProfile(token, ws.User)
	if err != nil {
		token.Close()
		return nil, fmt.Errorf("cannot load the profile of %s: %w", ws.User, err)
	}
	// An empty desktop name: the run gets the window station of its own logon session, not the service's.
	p, err := startProcess(token, r.Argv, userEnv(token, r.Env), r.Cwd, "")
	if err != nil {
		unloadUserProfile(token, profile)
		token.Close()
		return nil, err
	}
	p.done = func() {
		unloadUserProfile(token, profile)
		token.Close()
	}
	return p, nil
}

// Remove takes back every entry the workspace's user was given, then deletes the user. A folder whose entry
// cannot be taken off keeps the user, so nothing is left naming a deleted account; the error says which.
func (b *realBackend) Remove(id string) error {
	b.opMu.Lock()
	defer b.opMu.Unlock()
	defer b.publish()
	_, err := b.remove(id, false)
	return err
}

// remove returns the folders that kept an entry of the user's.
func (b *realBackend) remove(id string, force bool) (left []string, err error) {
	ws := b.st.Workspaces[id]
	if ws == nil {
		return nil, nil
	}
	if sid, err := windows.StringToSid(ws.SID); err == nil {
		for _, f := range ws.Folders {
			if err := revoke(b.ctx, f, sid); err != nil {
				b.log(err.Error())
				left = append(left, f)
			}
		}
		ws.Folders = left
		if len(left) > 0 && !force {
			_ = writeState(b.dir, b.st)
			return left, fmt.Errorf("cannot take %s's rights off %s", ws.User, strings.Join(left, ", "))
		}
	}
	if err := netUserDel(ws.User); err != nil && err != windowsErrno(nerrUserNotFound) {
		return left, fmt.Errorf("cannot delete the Windows user %s: %w", ws.User, err)
	}
	deleteProfile(ws.SID)
	if k, err := registry.OpenKey(registry.LOCAL_MACHINE, userListKey, registry.SET_VALUE); err == nil {
		_ = k.DeleteValue(ws.User)
		k.Close()
	}
	delete(b.st.Workspaces, id)
	return left, writeState(b.dir, b.st)
}

// removeAll undoes everything the service set up, when it is uninstalled, in an order that leaves no entry
// naming a deleted account: the users' entries, the users, the group's entries, then the group. It returns
// the folders that kept an entry of majhi's.
func (b *realBackend) removeAll() []string {
	enablePrivilege("SeRestorePrivilege")
	enablePrivilege("SeBackupPrivilege")
	b.opMu.Lock()
	defer b.opMu.Unlock()
	var left []string
	ids := make([]string, 0, len(b.st.Workspaces))
	for id := range b.st.Workspaces {
		ids = append(ids, id)
	}
	for _, id := range ids {
		kept, err := b.remove(id, true)
		if err != nil {
			b.log(err.Error())
		}
		left = append(left, kept...)
	}
	removeOldFirewallRules()
	if b.wfp != nil {
		b.wfp.Close()
		b.wfp = nil
	}
	if err := removeWFP(); err != nil {
		b.log("cannot remove the network filters: " + err.Error())
	}
	if sid, _, _, err := windows.LookupSID("", GroupName); err == nil {
		left = append(left, b.removeAllFolders(sid)...)
		if err := removeAllAccountRights(sid); err != nil {
			b.log("cannot take the logon rights of " + GroupName + ": " + err.Error())
		}
	}
	_ = netLocalGroupDel(GroupName)
	if b.st.MadeUserList {
		// Only once empty: another program may have hidden a user there since.
		if k, err := registry.OpenKey(registry.LOCAL_MACHINE, userListKey, registry.QUERY_VALUE); err == nil {
			names, _ := k.ReadValueNames(-1)
			k.Close()
			if len(names) == 0 {
				_ = registry.DeleteKey(registry.LOCAL_MACHINE, userListKey)
			}
		}
	}
	return left
}

// removeAllFolders takes the group's entries off every root, with what each root passed down, and off the tool
// folders. It returns the folders that kept one.
func (b *realBackend) removeAllFolders(sid *windows.SID) []string {
	var left []string
	b.group = sid
	for _, f := range b.st.Denied {
		live := &liveWalk{path: f, remove: true, started: time.Now()}
		b.log("taking the lock off " + f)
		err := b.walkRoot(b.ctx, live)
		if err == nil && live.p.Errors.Load() > 0 {
			err = errors.New(live.p.FirstError())
		}
		if err != nil {
			b.log("cannot take the lock off " + f + ": " + err.Error())
			left = append(left, f)
		}
	}
	for _, f := range b.st.GroupFolders {
		if err := revoke(b.ctx, f, sid); err != nil {
			b.log(err.Error())
			left = append(left, f)
		}
	}
	b.st.Denied, b.st.GroupFolders, b.st.Walks = nil, nil, nil
	_ = writeState(b.dir, b.st)
	return left
}
