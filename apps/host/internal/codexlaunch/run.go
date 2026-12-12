package codexlaunch

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
)

// Main runs the launcher with the helper's own arguments and environment, and returns the exit code: Codex's own,
// or 1 when it refused or could not start Codex.
func Main(args []string) int {
	argv, err := Command(os.Getenv("MAJHI_CODEX_CMD"), os.Getenv("MAJHI_CODEX_ARGS"), args)
	if err != nil {
		fmt.Fprintln(os.Stderr, err.Error()+".")
		return 1
	}
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	cmd.Env = withoutLaunch(os.Environ())
	// Codex and everything it starts end with the launcher, as they do after launcher.sh's exec.
	release, err := startTied(cmd)
	if err != nil {
		fmt.Fprintf(os.Stderr, "majhi: Codex did not start: %v.\n", err)
		return 1
	}
	defer release()
	if err := cmd.Wait(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return exit.ExitCode()
		}
		return 1
	}
	return 0
}

// withoutLaunch drops the switch, so a helper Codex starts in turn is a helper again, not a second launcher.
func withoutLaunch(env []string) []string {
	out := make([]string, 0, len(env))
	for _, e := range env {
		name, _, _ := strings.Cut(e, "=")
		if strings.EqualFold(name, Enabled) {
			continue
		}
		out = append(out, e)
	}
	return out
}
