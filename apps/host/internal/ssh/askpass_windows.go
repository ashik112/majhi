//go:build windows

package ssh

import (
	"path/filepath"
	"strings"
)

// windowsAgent is true on Windows, where ssh-add finds the OpenSSH agent's pipe without SSH_AUTH_SOCK.
const windowsAgent = true

const askpassFile = "askpass.cmd"

// askpassScript is the Windows askpass: a cmd script that prints `<dir>\p` once, and marks a second
// question in `<dir>\again`, as the POSIX one does. The folder is the helper's own temp folder,
// whose path holds no quotes.
func askpassScript(dir string) string {
	quote := func(name string) string { return `"` + filepath.Join(dir, name) + `"` }
	return strings.Join([]string{
		"@echo off",
		"if exist " + quote("asked") + " (",
		"  type nul > " + quote("again"),
		"  exit /b 1",
		")",
		"type nul > " + quote("asked"),
		"type " + quote("p"),
		"",
	}, "\r\n")
}
