//go:build !windows

package ssh

import (
	"path/filepath"
	"strings"
)

// windowsAgent is true on Windows, where ssh-add finds the OpenSSH agent's pipe without SSH_AUTH_SOCK.
const windowsAgent = false

const askpassFile = "askpass.sh"

func shellQuote(text string) string { return "'" + strings.ReplaceAll(text, "'", `'\''`) + "'" }

// askpassScript is an askpass that gives the passphrase in `<dir>/p` once. ssh-add asks a second
// time only when the passphrase was wrong; that question gets an empty answer, which ends ssh-add
// at once, and leaves `<dir>/again` behind. Only shell builtins, so it runs where `/bin/cat` is missing.
func askpassScript(dir string) string {
	asked := shellQuote(filepath.Join(dir, "asked"))
	return strings.Join([]string{
		"#!/bin/sh",
		"if [ -e " + asked + " ]; then",
		"  : > " + shellQuote(filepath.Join(dir, "again")),
		"  exit 1",
		"fi",
		": > " + asked,
		"IFS= read -r p < " + shellQuote(filepath.Join(dir, "p")),
		`printf '%s\n' "$p"`,
		"",
	}, "\n")
}
