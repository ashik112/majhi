//go:build windows

package run

import (
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
)

const (
	createNewProcessGroup = 0x00000200
	// createNoWindow keeps a console program (git, ssh, powershell) from opening a window of its own.
	createNoWindow = 0x08000000
	defaultPath    = `C:\Windows\System32;C:\Windows`
)

// systemVars are what Windows programs need to find the owner's profile and the system: without them
// git, gh and ssh cannot find their config, and the network stack may not start. None is a secret.
// A value the job set wins.
var systemVars = []string{
	"SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP",
	"USERPROFILE", "USERNAME", "USERDOMAIN", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
	"ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles",
	"PUBLIC", "ALLUSERSPROFILE", "COMPUTERNAME", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS",
}

// systemEnv is env with the Windows system variables the job did not set, from the helper's own.
// Windows names are not case-sensitive, so `Path` and `PATH` are one name.
func systemEnv(env map[string]string) map[string]string {
	out := make(map[string]string, len(env)+len(systemVars))
	set := map[string]bool{}
	for k, v := range env {
		out[k] = v
		set[strings.ToUpper(k)] = true
	}
	for _, name := range systemVars {
		if set[strings.ToUpper(name)] {
			continue
		}
		if value, ok := os.LookupEnv(name); ok {
			out[name] = value
		}
	}
	return out
}

// configure puts the program in its own process group, with no console window.
func configure(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNewProcessGroup | createNoWindow, HideWindow: true}
}

// killGroup ends the program and everything it started (`taskkill /T`). Console programs have no
// gentle stop that reaches a whole tree, so terminate and kill are the same.
func killGroup(cmd *exec.Cmd, _ bool) {
	taskkill := os.Getenv("SystemRoot")
	if taskkill == "" {
		taskkill = `C:\Windows`
	}
	kill := exec.Command(taskkill+`\System32\taskkill.exe`, "/T", "/F", "/PID", strconv.Itoa(cmd.Process.Pid))
	kill.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow, HideWindow: true}
	if err := kill.Run(); err != nil {
		_ = cmd.Process.Kill()
	}
}
