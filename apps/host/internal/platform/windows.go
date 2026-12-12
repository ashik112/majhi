package platform

import (
	"path/filepath"
	"strings"
	"sync"

	"majhi/host/internal/notify"
	"majhi/host/internal/protocol"
	"majhi/host/internal/sys"
)

// Windows itself: Windows Credential Manager, the OpenSSH agent's named pipe, toasts and the
// clipboard through `powershell.exe`, the browser through `explorer.exe`, and Docker Desktop. The
// programs are the ones WSL2 reaches through interop (wsl.go), run here directly.

// WindowsAgentPipe is the named pipe of Windows' own OpenSSH agent (the `ssh-agent` service).
const WindowsAgentPipe = `\\.\pipe\openssh-ssh-agent`

// WindowsDesktopVars are what a desktop program may need from the helper's environment, besides PATH and HOME.
var WindowsDesktopVars = []string{
	"USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT",
	"TEMP", "TMP", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "USERNAME", "HOMEDRIVE", "HOMEPATH",
}

var windowsSkippedAtHome = map[string]bool{
	"AppData": true, "OneDrive": true, "Music": true, "Pictures": true, "Videos": true, "Saved Games": true,
	"Contacts": true, "Favorites": true, "Links": true, "Searches": true, "3D Objects": true,
	// Junctions older programs still use. They point into AppData or the folders above.
	"Application Data": true, "Local Settings": true, "My Documents": true, "Cookies": true, "NetHood": true,
	"PrintHood": true, "Recent": true, "SendTo": true, "Start Menu": true, "Templates": true,
	"NTUSER.DAT": true, "ntuser.dat.LOG1": true, "ntuser.dat.LOG2": true, "ntuser.ini": true,
}

var windowsDockerHelp = map[DockerHelpReason]string{
	NotStarted: "Docker is not running. Install Docker Desktop or open it, and majhi starts by itself.",
	Slow:       "Docker Desktop did not start in 2 minutes. Open it from the Start menu, and majhi starts by itself.",
}

// EnvValue is env's value for name, matched without regard to case, as Windows matches names.
func EnvValue(env map[string]string, name string) string {
	if value, ok := env[name]; ok {
		return value
	}
	for k, v := range env {
		if strings.EqualFold(k, name) {
			return v
		}
	}
	return ""
}

// WindowsEnv is `DesktopEnv()` on Windows: PATH and HOME, plus the profile and system variables
// from the helper's own environment.
func WindowsEnv(deps sys.Deps) map[string]string {
	env := map[string]string{"PATH": deps.Path, "HOME": deps.Home}
	for _, name := range WindowsDesktopVars {
		if value := EnvValue(deps.Env, name); value != "" {
			env[name] = value
		}
	}
	if env["USERPROFILE"] == "" {
		env["USERPROFILE"] = deps.Home
	}
	return env
}

// localAppData is %LOCALAPPDATA%, else `<home>\AppData\Local`.
func localAppData(deps sys.Deps) string {
	if dir := EnvValue(deps.Env, "LOCALAPPDATA"); dir != "" {
		return dir
	}
	return filepath.Join(deps.Home, "AppData", "Local")
}

// WindowsEditorCandidates is where `app`'s command may be when it is not on PATH: an install for
// this user, then one for all users. The commands are `.cmd` scripts.
func WindowsEditorCandidates(app, localAppData, programFiles string) []string {
	programs := filepath.Join(localAppData, "Programs")
	if app == "cursor" {
		return []string{filepath.Join(programs, "cursor", "resources", "app", "bin", "cursor.cmd")}
	}
	return []string{
		filepath.Join(programs, "Microsoft VS Code", "bin", "code.cmd"),
		filepath.Join(programFiles, "Microsoft VS Code", "bin", "code.cmd"),
	}
}

type windowsPlatform struct {
	deps     sys.Deps
	keyring  Keyring
	agent    *windowsAgent
	notifier notify.Notifier

	mu         sync.Mutex
	powershell string
}

// NewWindows builds the Windows platform.
func NewWindows(deps sys.Deps) Platform {
	p := &windowsPlatform{deps: deps, keyring: newCredentialManager()}
	p.agent = &windowsAgent{deps: deps, keyring: p.keyring}
	p.notifier = toastNotifier{run: deps.Run, powershell: p.findPowershell, env: p.DesktopEnv}
	return p
}

// program is a Windows program on PATH, else at its usual place, else "".
func (p *windowsPlatform) program(name, usual string) string {
	if found := p.deps.Find(name); found != "" {
		return found
	}
	if p.deps.Exists(usual) {
		return usual
	}
	return ""
}

func (p *windowsPlatform) findPowershell() string {
	p.mu.Lock()
	known := p.powershell
	p.mu.Unlock()
	if known != "" {
		return known
	}
	found := p.program("powershell.exe", powershellExe)
	p.mu.Lock()
	p.powershell = found
	p.mu.Unlock()
	return found
}

func (p *windowsPlatform) runner() programRunner {
	return programRunner{
		run: p.deps.Run,
		find: func(name string) string {
			switch name {
			case "explorer.exe":
				return p.program(name, explorerExe)
			case "clip.exe":
				return p.program(name, clipExe)
			case "powershell.exe":
				return p.findPowershell()
			}
			return p.deps.Find(name)
		},
		env: p.DesktopEnv,
	}
}

// ClipboardScript reads stdin as UTF-8 and puts it on the clipboard as it is.
const ClipboardScript = "$ErrorActionPreference = 'Stop'\n" +
	"$in = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), (New-Object System.Text.UTF8Encoding $false))\n" +
	"Set-Clipboard -Value $in.ReadToEnd()"

func (p *windowsPlatform) OS() string                     { return protocol.OSWindows }
func (p *windowsPlatform) Keyring() Keyring               { return p.keyring }
func (p *windowsPlatform) SSHAgent() SSHAgent             { return p.agent }
func (p *windowsPlatform) Notifier() notify.Notifier      { return p.notifier }
func (p *windowsPlatform) Editor() EditorPlatform         { return windowsEditor{p.deps} }
func (p *windowsPlatform) Docker() DockerPlatform         { return windowsDocker{p} }
func (p *windowsPlatform) SkippedAtHome() map[string]bool { return windowsSkippedAtHome }
func (p *windowsPlatform) DesktopEnv() map[string]string  { return WindowsEnv(p.deps) }
// OpenURL opens the page with ShellExecute, the way Windows apps do; explorer.exe is the fallback.
// explorer.exe alone answered "opened" for long sign-in pages it never showed.
func (p *windowsPlatform) OpenURL(url string) bool {
	if page, ok := webURL(url); ok && shellOpen(page) {
		return true
	}
	return p.runner().openURL([]string{"explorer.exe"}, url)
}

// ClipboardCopy uses PowerShell, which keeps every character. clip.exe is the fallback: it reads
// text in the console's code page, so it may change characters outside ASCII.
func (p *windowsPlatform) ClipboardCopy(text string) bool {
	return p.runner().copyText([]ClipboardProgram{
		{Name: "powershell.exe", Args: PowerShellArgs(ClipboardScript)},
		{Name: "clip.exe"},
	}, text)
}

type windowsEditor struct{ deps sys.Deps }

func (e windowsEditor) CLICandidates(app string) []string {
	programFiles := EnvValue(e.deps.Env, "ProgramFiles")
	if programFiles == "" {
		programFiles = `C:\Program Files`
	}
	return WindowsEditorCandidates(app, localAppData(e.deps), programFiles)
}

func (windowsEditor) OpenApp(string, string) (bool, bool) { return false, false }

type windowsDocker struct{ p *windowsPlatform }

// Start opens Docker Desktop through `Start-Process`, which returns at once: run waits for the program it starts.
func (d windowsDocker) Start() bool {
	p := d.p
	shell := ""
	if p.deps.Exists(dockerDesktop) {
		shell = p.findPowershell()
	}
	if shell == "" {
		p.deps.Log("startup: Docker Desktop or powershell.exe was not found")
		return false
	}
	started := p.deps.Run(shell, PowerShellArgs("Start-Process -FilePath '"+dockerDesktop+"'"),
		runOptions(p.DesktopEnv(), startTimeout))
	if started.Code != 0 {
		p.deps.Log("startup: could not start Docker Desktop")
		return false
	}
	p.deps.Log("startup: started Docker Desktop")
	return true
}

func (windowsDocker) Help(reason DockerHelpReason) string { return windowsDockerHelp[reason] }

// windowsAgent is Windows' own OpenSSH agent, reached through its named pipe. The helper never
// starts or enables the service: that needs an administrator. There is no container socket to serve.
type windowsAgent struct {
	deps    sys.Deps
	keyring Keyring
	mu      sync.Mutex
	noted   string
}

func (a *windowsAgent) Socket() string {
	found, source := "", ""
	if sock := trimmed(EnvValue(a.deps.Env, "SSH_AUTH_SOCK")); sock != "" && pipeExists(sock) {
		found, source = sock, "the helper's environment"
	} else if pipeExists(WindowsAgentPipe) {
		found, source = WindowsAgentPipe, "Windows' OpenSSH agent"
	}
	note := found + "|" + source
	a.mu.Lock()
	changed := note != a.noted
	a.noted = note
	a.mu.Unlock()
	if changed {
		if found == "" {
			a.deps.Log("no SSH agent: the OpenSSH Authentication Agent service is not running")
		} else {
			a.deps.Log("SSH agent " + found + " (from " + source + ")")
		}
	}
	return found
}

func (a *windowsAgent) Passphrases() Keeping {
	if a.keyring.Check().Kind == protocol.KeyringNone {
		return KeepNone
	}
	return KeepKeyring
}

func (a *windowsAgent) ComposeSocket() string { return "" }
func (a *windowsAgent) Serve() func()         { return func() {} }
