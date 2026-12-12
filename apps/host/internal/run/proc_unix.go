//go:build !windows

package run

import (
	"os/exec"
	"syscall"
)

const defaultPath = "/usr/bin:/bin"

// systemEnv is env as it is: a program gets exactly the environment its job built.
func systemEnv(env map[string]string) map[string]string { return env }

// configure gives the program a session of its own: no controlling terminal, and a process group
// that can be ended as a whole.
func configure(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}

func killGroup(cmd *exec.Cmd, hard bool) {
	sig := syscall.SIGTERM
	if hard {
		sig = syscall.SIGKILL
	}
	if err := syscall.Kill(-cmd.Process.Pid, sig); err != nil {
		_ = cmd.Process.Signal(sig)
	}
}
