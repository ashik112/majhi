//go:build !windows

package codexlaunch

import "os/exec"

// startTied starts cmd. Outside Windows the launcher is docker/codex/launcher.sh, which execs Codex in its place.
func startTied(cmd *exec.Cmd) (func(), error) {
	return func() {}, cmd.Start()
}
