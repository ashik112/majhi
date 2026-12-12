//go:build windows

package protect

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

func serviceCommand(args []string) int {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "service needs install, uninstall or run")
		return 2
	}
	opts := flags(args[1:])
	switch args[0] {
	case "install":
		_, sshAgent := opts["--ssh-agent"]
		err := install(opts["--owner"], sshAgent)
		if path := opts["--result"]; path != "" {
			res := TurnOnResult{State: "on"}
			if err != nil {
				res = TurnOnResult{State: "failed", Detail: err.Error()}
			}
			data, _ := json.Marshal(res)
			_ = os.WriteFile(path, data, 0o600)
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		return 0
	case "uninstall":
		err := uninstall()
		if path := opts["--result"]; path != "" {
			// One line for the app's uninstaller to show.
			line := "ok"
			if err != nil {
				line = err.Error()
			}
			_ = os.WriteFile(path, []byte(line+"\r\n"), 0o600)
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		return 0
	case "run":
		if _, dry := opts["--dry"]; dry {
			return runDry(opts["--pipe"])
		}
		if err := svc.Run(ServiceName, &service{}); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		return 0
	}
	fmt.Fprintf(os.Stderr, "service does not take %s\n", args[0])
	return 2
}

// flags reads --name value pairs; a flag with no value maps to "".
func flags(args []string) map[string]string {
	out := map[string]string{}
	for i := 0; i < len(args); i++ {
		if !strings.HasPrefix(args[i], "--") {
			continue
		}
		if i+1 < len(args) && !strings.HasPrefix(args[i+1], "--") {
			out[args[i]] = args[i+1]
			i++
		} else {
			out[args[i]] = ""
		}
	}
	return out
}

func currentSID() (string, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", err
	}
	return user.User.Sid.String(), nil
}

// fileLog appends to the service's log, which it starts again past 1 MB.
func fileLog(path string) func(string) {
	var mu sync.Mutex
	return func(line string) {
		mu.Lock()
		defer mu.Unlock()
		if info, err := os.Stat(path); err == nil && info.Size() > 1<<20 {
			_ = os.Remove(path)
		}
		f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			return
		}
		defer f.Close()
		fmt.Fprintf(f, "%s %s\n", time.Now().UTC().Format(time.RFC3339), line)
	}
}

// runDry serves the dry backend on pipe as the current user, until the process is stopped.
func runDry(pipe string) int {
	if pipe == "" || pipe == DefaultPipe {
		fmt.Fprintln(os.Stderr, "a dry service needs a pipe of its own (--pipe)")
		return 2
	}
	owner, err := currentSID()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	sddl, _ := PipeSDDL(owner)
	l, err := listen(pipe, sddl)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	home, _ := os.UserHomeDir()
	log := func(line string) { fmt.Fprintln(os.Stderr, line) }
	windir, _ := windows.GetWindowsDirectory()
	backend := &dryBackend{machine: Machine{Profile: home, Never: []string{windir}}, log: log}
	server := &Server{Backend: backend, Log: log}
	fmt.Println("ready")
	if err := server.Serve(l); err != nil {
		return 0
	}
	return 0
}

// service is the Windows service: the real backend behind the owner's pipe.
type service struct{}

func (s *service) Execute(_ []string, requests <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	changes <- svc.Status{State: svc.StartPending, WaitHint: 30000}
	dir := StateDir()
	log := fileLog(filepath.Join(dir, "service.log"))
	defer recoverLog(log, "service")
	log(fmt.Sprintf("starting, version %d, pid %d", Version, os.Getpid()))
	backend, err := newRealBackend(dir, log)
	if err != nil {
		log("cannot start: " + err.Error())
		return true, 1
	}
	sddl, err := PipeSDDL(backend.st.Owner)
	if err != nil {
		log("cannot start: " + err.Error())
		return true, 1
	}
	l, err := listen(DefaultPipe, sddl)
	if err != nil {
		log("cannot start: " + err.Error())
		return true, 1
	}
	backend.serve()
	server := &Server{Backend: backend, Log: log}
	go func() {
		defer recoverLog(log, "serve")
		_ = server.Serve(l)
	}()
	log("started")
	changes <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	for req := range requests {
		switch req.Cmd {
		case svc.Interrogate:
			changes <- req.CurrentStatus
		case svc.Stop, svc.Shutdown:
			// Nothing here waits for a request in progress: it is cancelled, its runs killed, and the process
			// ends, which also ends the filter session.
			changes <- svc.Status{State: svc.StopPending, WaitHint: 5000}
			start := time.Now()
			backend.stop()
			_ = l.Close()
			server.KillAll()
			log(fmt.Sprintf("stopped in %v", time.Since(start).Round(time.Millisecond)))
			return false, 0
		}
	}
	return false, 0
}

func elevated() bool { return windows.GetCurrentProcessToken().IsElevated() }

func copyFile(from, to string) error {
	in, err := os.Open(from)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp := to + ".new"
	out, err := os.Create(tmp)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, to)
}

// install sets the service up for owner, from an elevated process: the helper is copied where only
// administrators can change it, the service's folder is made, and the service registered and started.
func install(owner string, sshAgent bool) error {
	if !ValidSID(owner) {
		return errors.New("install needs --owner with the owner's SID")
	}
	if !elevated() {
		return errors.New("install must run as an administrator")
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	m, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer m.Disconnect()
	existing, err := m.OpenService(ServiceName)
	if err == nil {
		if err := stopHard(existing, 15*time.Second); err != nil {
			existing.Close()
			return fmt.Errorf("the old service did not stop: %w", err)
		}
		// A service marked for delete (an uninstall that did not finish) cannot be changed: it goes once its
		// process has ended and no handle is open, and is then made again.
		if cfg, err := existing.Config(); err == nil {
			if uerr := existing.UpdateConfig(cfg); errors.Is(uerr, windows.ERROR_SERVICE_MARKED_FOR_DELETE) {
				existing.Close()
				existing = nil
				if !waitDeleted(m, 30*time.Second) {
					return errors.New("an old majhi service is being removed by Windows: restart the computer, then turn protection on again")
				}
			}
		}
	}
	target := filepath.Join(InstallDir(), "majhi-host.exe")
	if err := os.MkdirAll(InstallDir(), 0o755); err != nil {
		return err
	}
	if !strings.EqualFold(filepath.Clean(self), filepath.Clean(target)) {
		if err := copyFile(self, target); err != nil {
			return fmt.Errorf("cannot copy the helper to %s: %w", target, err)
		}
	}
	dir := StateDir()
	if err := makeStateDir(dir); err != nil {
		return fmt.Errorf("cannot make %s: %w", dir, err)
	}
	st, err := readState(dir)
	if err != nil {
		st = &state{Workspaces: map[string]*workspace{}}
	}
	st.Owner = owner
	// Windows' SSH agent changes only when a key with a passphrase needs it, and how it was is kept first.
	if sshAgent {
		if err := enableSSHAgent(m, dir, st); err != nil {
			return err
		}
	}
	if err := writeState(dir, st); err != nil {
		return err
	}
	config := mgr.Config{
		DisplayName:  "majhi client protection",
		Description:  "Runs the agents of each client workspace as a Windows user of its own.",
		StartType:    mgr.StartAutomatic,
		ErrorControl: mgr.ErrorNormal,
	}
	s := existing
	if s == nil {
		s, err = m.CreateService(ServiceName, target, config, "service", "run")
		if errors.Is(err, windows.ERROR_SERVICE_MARKED_FOR_DELETE) && waitDeleted(m, 30*time.Second) {
			s, err = m.CreateService(ServiceName, target, config, "service", "run")
		}
		if err != nil {
			return fmt.Errorf("cannot register the service: %w", err)
		}
	} else {
		current, err := s.Config()
		if err == nil {
			current.BinaryPathName = `"` + target + `" service run`
			current.StartType = config.StartType
			current.DisplayName = config.DisplayName
			current.Description = config.Description
			_ = s.UpdateConfig(current)
		}
	}
	defer s.Close()
	_ = s.SetRecoveryActions([]mgr.RecoveryAction{{Type: mgr.ServiceRestart, Delay: 5 * time.Second}}, 24*60*60)
	if err := s.Start(); err != nil && !errors.Is(err, windows.ERROR_SERVICE_ALREADY_RUNNING) {
		return fmt.Errorf("cannot start the service: %w", err)
	}
	for i := 0; i < 80; i++ {
		status, err := s.Query()
		if err == nil && status.State == svc.Running {
			return nil
		}
		if err == nil && status.State == svc.Stopped && i > 4 {
			break
		}
		time.Sleep(250 * time.Millisecond)
	}
	return fmt.Errorf("the service did not start: %s says why", filepath.Join(dir, "service.log"))
}

// uninstall removes the service and everything it set up, then checks: it fails, naming each, when anything of
// majhi's is still there.
func uninstall() error {
	if !elevated() {
		return errors.New("uninstall must run as an administrator")
	}
	m, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer m.Disconnect()
	var problems []string
	if s, err := m.OpenService(ServiceName); err == nil {
		if err := stopHard(s, 15*time.Second); err != nil {
			problems = append(problems, err.Error())
		}
		if err := s.Delete(); err != nil && !errors.Is(err, windows.ERROR_SERVICE_MARKED_FOR_DELETE) {
			problems = append(problems, "cannot delete the service: "+err.Error())
		}
		s.Close()
		waitDeleted(m, 15*time.Second)
	}
	dir := StateDir()
	before, _ := readState(dir)
	if b, err := openBackend(dir, func(line string) { fmt.Fprintln(os.Stderr, line) }); err == nil {
		b.removeAll()
	}
	if before != nil && before.SSHAgent != nil {
		restoreSSHAgent(m, before.SSHAgent)
	}
	_ = os.RemoveAll(dir)
	_ = os.Remove(filepath.Dir(dir)) // ProgramData\majhi, once empty
	// Program Files\majhi is majhi's service folder only (the app installs per user): all of it goes.
	_ = os.RemoveAll(InstallDir())
	problems = append(problems, leftovers(m, before)...)
	if len(problems) > 0 {
		return fmt.Errorf("these are still there: %s", strings.Join(problems, "; "))
	}
	return nil
}

// serviceInstalled reports whether a service is registered, which any user may ask.
func serviceInstalled(name string) bool {
	m, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		return false
	}
	defer windows.CloseServiceHandle(m)
	s, err := windows.OpenService(m, utf16(name), windows.SERVICE_QUERY_STATUS)
	if err != nil {
		return false
	}
	windows.CloseServiceHandle(s)
	return true
}

func status(pipe string, verify bool) Status {
	st := Status{Installed: serviceInstalled(ServiceName), Running: false, Workspaces: []string{}}
	if conn, err := dial(pipe, verify); err == nil {
		if res, err := Ask(conn, Request{Op: "status"}); err == nil && res.Status != nil {
			st = *res.Status
		}
	}
	st.Current = Version
	st.SSHAgent = sshAgentState()
	if home, err := os.UserHomeDir(); err == nil {
		st.SSHKeyLocked = LockedKey(home)
	}
	return st
}

// sshAgentPipe is the pipe of Windows' own OpenSSH agent (the ssh-agent service).
const sshAgentPipe = `\\.\pipe\openssh-ssh-agent`

// sshAgentState is running when the agent's pipe is there, stopped when its service is not running, absent when
// Windows has no OpenSSH agent. The pipe is looked up by name, never opened: that would take a connection.
func sshAgentState() string {
	var data windows.Win32finddata
	if h, err := windows.FindFirstFile(utf16(sshAgentPipe), &data); err == nil {
		_ = windows.FindClose(h)
		return "running"
	}
	if serviceInstalled("ssh-agent") {
		return "stopped"
	}
	return "absent"
}

// needsSSHAgent: a key with a passphrase and Windows' agent there but stopped. Keys without one need no agent.
func (s Status) needsSSHAgent() bool { return s.SSHAgent == "stopped" && s.SSHKeyLocked }

// enableSSHAgent starts Windows' OpenSSH agent and sets it to start with Windows, for a key with a
// passphrase. How it was before is written to the state first (once), so uninstall puts it back.
func enableSSHAgent(m *mgr.Mgr, dir string, st *state) error {
	s, err := m.OpenService("ssh-agent")
	if err != nil {
		return nil
	}
	defer s.Close()
	config, err := s.Config()
	if err != nil {
		return nil
	}
	status, err := s.Query()
	if err != nil {
		return nil
	}
	if config.StartType == mgr.StartAutomatic && status.State == svc.Running {
		return nil
	}
	if st.SSHAgent == nil {
		st.SSHAgent = &sshAgentBefore{StartType: config.StartType, Running: status.State == svc.Running}
		if err := writeState(dir, st); err != nil {
			return err
		}
	}
	if config.StartType != mgr.StartAutomatic {
		config.StartType = mgr.StartAutomatic
		_ = s.UpdateConfig(config)
	}
	if status.State != svc.Running {
		_ = s.Start()
	}
	return nil
}

// restoreSSHAgent puts Windows' SSH agent back as it was before majhi changed it.
func restoreSSHAgent(m *mgr.Mgr, before *sshAgentBefore) {
	s, err := m.OpenService("ssh-agent")
	if err != nil {
		return
	}
	defer s.Close()
	if config, err := s.Config(); err == nil && config.StartType != before.StartType {
		config.StartType = before.StartType
		_ = s.UpdateConfig(config)
	}
	if !before.Running {
		stopService(s)
	}
}
func protectionCommand(args []string) int {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, "protection needs status, on, ensure, lock or remove")
		return 2
	}
	opts := flags(args[1:])
	pipe := DefaultPipe
	_, dry := opts["--dry"]
	if p := opts["--pipe"]; p != "" {
		pipe = p
	}
	switch args[0] {
	case "status":
		printJSON(status(pipe, !dry))
		return 0
	case "on":
		res := turnOn(pipe, !dry)
		printJSON(res)
		if res.State != "on" {
			return 1
		}
		return 0
	case "ensure", "remove", "lock":
		port, _ := strconv.Atoi(opts["--port"])
		req := Request{Op: args[0], Workspace: opts["--workspace"], Port: port}
		for i := 1; i+1 < len(args); i++ {
			switch args[i] {
			case "--root":
				req.Roots = append(req.Roots, args[i+1])
			case "--project":
				p, err := ParseProject(args[i+1])
				if err != nil {
					printJSON(map[string]any{"ok": false, "error": err.Error()})
					return 2
				}
				req.Projects = append(req.Projects, p)
			}
		}
		if err := req.Validate(); err != nil {
			printJSON(map[string]any{"ok": false, "error": err.Error()})
			return 2
		}
		conn, err := dial(pipe, !dry)
		if err != nil {
			printJSON(map[string]any{"ok": false, "off": true, "error": err.Error()})
			return ExitOff
		}
		res, err := Ask(conn, req)
		if err != nil {
			printJSON(map[string]any{"ok": false, "error": err.Error()})
			return 1
		}
		out := map[string]any{"ok": true}
		if res.Status != nil {
			out["unlocked"] = res.Status.Unlocked
		}
		printJSON(out)
		return 0
	}
	fmt.Fprintf(os.Stderr, "protection does not take %s\n", args[0])
	return 2
}

// turnOn asks Windows to run the install as an administrator: the owner sees Windows' own prompt once.
func turnOn(pipe string, verify bool) TurnOnResult {
	st := status(pipe, verify)
	// A service older than this helper is installed again, from this helper, with the owner's yes: the service
	// never copies a new version of itself from the app's folder, which the owner's account may change.
	if st.Running && !st.needsSSHAgent() && st.Version >= Version {
		return checkNetwork(st)
	}
	owner, err := currentSID()
	if err != nil {
		return TurnOnResult{State: "failed", Detail: err.Error()}
	}
	self, err := os.Executable()
	if err != nil {
		return TurnOnResult{State: "failed", Detail: err.Error()}
	}
	result, err := os.CreateTemp("", "majhi-protect-*.json")
	if err != nil {
		return TurnOnResult{State: "failed", Detail: err.Error()}
	}
	resultPath := result.Name()
	result.Close()
	defer os.Remove(resultPath)
	argv := []string{"service", "install", "--owner", owner, "--result", resultPath}
	if st.needsSSHAgent() {
		argv = append(argv, "--ssh-agent")
	}
	process, err := runElevated(self, CommandLine(argv))
	if err == windows.ERROR_CANCELLED {
		return TurnOnResult{State: "declined"}
	}
	if err != nil {
		return TurnOnResult{State: "failed", Detail: "Windows could not ask for permission: " + err.Error()}
	}
	defer windows.CloseHandle(process)
	_, _ = windows.WaitForSingleObject(process, 5*60*1000)
	var res TurnOnResult
	data, err := os.ReadFile(resultPath)
	if err != nil || json.Unmarshal(data, &res) != nil {
		return TurnOnResult{State: "failed", Detail: "the setup ended without saying how it went"}
	}
	if res.State != "on" {
		return res
	}
	for i := 0; i < 40; i++ {
		if st := status(pipe, verify); st.Running {
			return checkNetwork(st)
		}
		time.Sleep(250 * time.Millisecond)
	}
	return TurnOnResult{State: "failed", Detail: "the service started but does not answer"}
}

// checkNetwork: protection is on when the service answers and its network filters are in place. The first
// pass over the folders goes on in the background; it does not hold this up.
func checkNetwork(st Status) TurnOnResult {
	if st.Network != "" {
		return TurnOnResult{State: "failed", Detail: st.Network + "."}
	}
	if !st.Filters && !st.Dry {
		return TurnOnResult{State: "failed", Detail: "The service runs, but its network rules are not in place."}
	}
	return TurnOnResult{State: "on"}
}
