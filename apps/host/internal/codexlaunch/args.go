// Package codexlaunch is Codex's launcher where docker/codex/launcher.sh cannot run (Windows): the host helper
// started with MAJHI_CODEX_LAUNCH=1 in CODEX_PATH's place. codex-acp starts it with Codex's own arguments; it puts
// majhi's hook overrides right after `app-server` and starts the installed Codex with them. The `-c` overrides
// outrank the agent's own config.toml, and no file the agent can write holds them (packages/acp/src/runner/codex-gate.ts).
//
//	MAJHI_CODEX_CMD   The installed Codex, one argument per line: its executable alone, or Node and codex.js.
//	MAJHI_CODEX_ARGS  The overrides, one argument per line.
//
// It refuses what launcher.sh refuses: no overrides, no Codex, or anything but the app server (`codex exec` or a new
// subcommand would run in full access with nothing to ask).
package codexlaunch

import (
	"errors"
	"strings"
)

// Enabled is the variable that turns the helper into Codex's launcher.
const Enabled = "MAJHI_CODEX_LAUNCH"

// Command is what to start: Codex's own command, then its arguments with the overrides in place.
func Command(cmd, overrides string, args []string) ([]string, error) {
	if overrides == "" {
		return nil, errors.New("majhi: no hook settings for Codex, so it was not started")
	}
	codex := lines(cmd)
	if len(codex) == 0 {
		return nil, errors.New("majhi: no Codex to start")
	}
	at := -1
	for i, a := range args {
		if a == "app-server" {
			at = i
			break
		}
	}
	if at == -1 {
		return nil, errors.New("majhi: Codex runs here only as codex-acp's app server, not as: " + strings.Join(args, " "))
	}
	out := append([]string{}, codex...)
	out = append(out, args[:at+1]...)
	out = append(out, lines(overrides)...)
	return append(out, args[at+1:]...), nil
}

// lines splits on newlines only: each line is one argument, spaces and wildcards kept as they are.
func lines(s string) []string {
	var out []string
	for _, l := range strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n") {
		if l != "" {
			out = append(out, l)
		}
	}
	return out
}
