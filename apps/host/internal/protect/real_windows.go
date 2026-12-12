//go:build windows

package protect

import (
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
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// state is what the service keeps in its own folder, which only SYSTEM and the Administrators may read.
type state struct {
	// Owner is the SID of the Windows user who turned protection on: the only one who may use the service.
	Owner      string                `json:"owner"`
	Port       int                   `json:"port,omitempty"`
	Workspaces map[string]*workspace `json:"workspaces"`
	// Roots are majhi's roots as last sent (Request.Roots): locked, and the tops a user gets traverse up to.
	Roots []Root `json:"roots,omitempty"`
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

	mu      sync.Mutex
	st      *state
	machine Machine
	group   *windows.SID
	// wfp is the service's session with the filter engine, whose filters last as long as it (wfp_windows.go).
	wfp      *wfpEngine
	netPort  int // the port the filters were set for; -1 before they are
	netErr   error
	unlocked []Unlocked
}

func newRealBackend(dir string, log func(string)) (*realBackend, error) {
	st, err := readState(dir)
	if err != nil {
		return nil, fmt.Errorf("the service has no owner yet (%v): run `majhi-host service install`", err)
	}
	if !ValidSID(st.Owner) {
		return nil, errors.New("the service's owner is not a SID")
	}
	b := &realBackend{dir: dir, log: log, st: st, machine: machineOf(profileOf(st.Owner)), netPort: -1}
	if err := b.setUpGroup(); err != nil {
		return nil, err
	}
	return b, nil
}

// serve opens the filter session and sets the filters, for the running service (not for uninstall).
func (b *realBackend) serve() {
	removeOldFirewallRules()
	b.mu.Lock()
	defer b.mu.Unlock()
	if err := b.setNetwork(b.st.Port); err != nil {
		b.log("network: " + err.Error())
	}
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

func (b *realBackend) Status() Status {
	b.mu.Lock()
	defer b.mu.Unlock()
	ids := make([]string, 0, len(b.st.Workspaces))
	for id := range b.st.Workspaces {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	st := Status{Installed: true, Running: true, Version: Version, Workspaces: ids, Port: b.st.Port, Unlocked: b.unlocked}
	if b.netErr != nil {
		st.Network = b.netErr.Error()
	}
	return st
}

// user makes the workspace's user when it has none: hidden from the sign-in screen, in the group, with a
// password only the service knows.
func (b *realBackend) user(id string) (*workspace, error) {
	if ws := b.st.Workspaces[id]; ws != nil {
		return ws, nil
	}
	name := UserName(id)
	password := newPassword()
	err := netUserAdd(name, password, "majhi: runs the agents of one client workspace")
	if err == windowsErrno(nerrUserExists) {
		// Left by an earlier install: the service no longer knows its password, so it sets a new one.
		err = netUserSetPassword(name, password)
	}
	if err != nil {
		return nil, fmt.Errorf("cannot make the Windows user %s: %w", name, err)
	}
	if err := netLocalGroupAddMember(GroupName, name); err != nil && err != windowsErrno(errorMemberInAlias) {
		return nil, fmt.Errorf("cannot add %s to %s: %w", name, GroupName, err)
	}
	if k, _, err := registry.CreateKey(registry.LOCAL_MACHINE, userListKey, registry.SET_VALUE); err == nil {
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

// remember notes a folder a workspace's user was given rights on, so removing the workspace takes them back.
func (ws *workspace) remember(p string) bool {
	for _, f := range ws.Folders {
		if strings.EqualFold(f, p) {
			return false
		}
	}
	if len(ws.Folders) >= maxFolders1 {
		return false
	}
	ws.Folders = append(ws.Folders, p)
	return true
}

// tops are the private folders a user gets traverse rights up to: the owner's profile and majhi's roots.
func (b *realBackend) tops() []string {
	tops := []string{b.machine.Profile}
	for _, r := range b.st.Roots {
		tops = append(tops, r.Path)
	}
	return tops
}

func (b *realBackend) Lock(c Conn, roots []Root) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.lock(c, roots)
}

// lock gives each root its protected DACL (RootSDDL): the owner's only, or with its own client workspace's
// user. Done as the owner, who may change the rights of folders they own. Missing roots are skipped: they
// are locked the next time.
func (b *realBackend) lock(c Conn, roots []Root) error {
	clean := make([]Root, 0, len(roots))
	users := map[string]*workspace{}
	for _, r := range roots {
		r.Path = CleanPath(r.Path)
		clean = append(clean, r)
		if r.Workspace != "" && users[r.Workspace] == nil {
			ws, err := b.user(r.Workspace)
			if err != nil {
				return err
			}
			users[r.Workspace] = ws
		}
	}
	b.st.Roots = clean
	sids := map[string]bool{}
	for _, ws := range b.st.Workspaces {
		sids[strings.ToUpper(ws.SID)] = true
	}
	isWorkspaceUser := func(sid string) bool { return sids[strings.ToUpper(sid)] }
	var unlocked []Unlocked
	err := c.AsCaller(func() error {
		for _, r := range clean {
			if _, err := os.Stat(r.Path); err != nil {
				continue
			}
			if err := b.machine.CheckFolder(r.Path); err != nil {
				unlocked = append(unlocked, Unlocked{Path: r.Path, Reason: err.Error()})
				continue
			}
			user := ""
			if ws := users[r.Workspace]; ws != nil {
				user = ws.SID
			}
			if err := lockRoot(r.Path, b.st.Owner, user, isWorkspaceUser); err != nil {
				unlocked = append(unlocked, Unlocked{Path: r.Path, Reason: err.Error()})
				continue
			}
			if ws := users[r.Workspace]; ws != nil {
				ws.remember(r.Path)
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

func (b *realBackend) Ensure(c Conn, r *Request) error {
	b.mu.Lock()
	defer b.mu.Unlock()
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
	if len(r.Roots) > 0 {
		if err := b.lock(c, r.Roots); err != nil {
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
	changed := false
	remember := func(p string) {
		if ws.remember(p) {
			changed = true
		}
	}
	tops := b.tops()
	err = c.AsCaller(func() error {
		for i, list := range [][]string{r.Write, r.Read} {
			for _, p := range list {
				p = CleanPath(p)
				if err := makePrivate(p, b.st.Owner, userSID, i == 0); err != nil {
					return err
				}
				remember(p)
				for _, dir := range TraverseChain(p, tops...) {
					if err := grant(dir, userSID, MaskTraverse, false); err != nil {
						return err
					}
					remember(dir)
				}
			}
		}
		// Tool folders are shared by every workspace and often belong to Windows (Program Files), where the
		// Users group already reads them: a folder the owner cannot change is left as it is.
		for _, p := range r.Tools {
			p = CleanPath(p)
			if b.machine.CheckFolder(p) != nil {
				continue
			}
			if err := grant(p, b.group, MaskRead, true); err != nil {
				b.log("tools: " + err.Error())
				continue
			}
			for _, dir := range TraverseChain(p, tops...) {
				_ = grant(dir, b.group, MaskTraverse, false)
			}
		}
		return nil
	})
	if changed {
		_ = writeState(b.dir, b.st)
	}
	return err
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
	b.mu.Lock()
	ws := b.st.Workspaces[r.Workspace]
	b.mu.Unlock()
	if ws == nil {
		return nil, errors.New("the workspace has no user yet")
	}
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

// Remove deletes the workspace's user and takes back the rights it was given.
func (b *realBackend) Remove(id string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	ws := b.st.Workspaces[id]
	if ws == nil {
		return nil
	}
	if sid, err := windows.StringToSid(ws.SID); err == nil {
		for _, f := range ws.Folders {
			_ = revoke(f, sid)
		}
	}
	if err := netUserDel(ws.User); err != nil && err != windowsErrno(nerrUserNotFound) {
		return fmt.Errorf("cannot delete the Windows user %s: %w", ws.User, err)
	}
	deleteProfile(ws.SID)
	if k, err := registry.OpenKey(registry.LOCAL_MACHINE, userListKey, registry.SET_VALUE); err == nil {
		_ = k.DeleteValue(ws.User)
		k.Close()
	}
	delete(b.st.Workspaces, id)
	return writeState(b.dir, b.st)
}

// removeAll undoes everything the service set up, when it is uninstalled.
func (b *realBackend) removeAll() {
	b.mu.Lock()
	ids := make([]string, 0, len(b.st.Workspaces))
	for id := range b.st.Workspaces {
		ids = append(ids, id)
	}
	b.mu.Unlock()
	for _, id := range ids {
		if err := b.Remove(id); err != nil {
			b.log(err.Error())
		}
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
		if err := removeAllAccountRights(sid); err != nil {
			b.log("cannot take the logon rights of " + GroupName + ": " + err.Error())
		}
	}
	_ = netLocalGroupDel(GroupName)
}
