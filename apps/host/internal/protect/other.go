//go:build !windows

package protect

import (
	"fmt"
	"io"
	"os"
)

// Client protection is Windows' own: macOS and Linux runs are sandboxed by sandbox-runtime instead.

func dial(string, bool) (io.ReadWriteCloser, error) { return nil, ErrOff }

func serviceCommand([]string) int {
	fmt.Fprintln(os.Stderr, "Client protection is for Windows.")
	return 1
}

func protectionCommand(args []string) int {
	if len(args) > 0 && args[0] == "status" {
		printJSON(Status{Workspaces: []string{}})
		return 0
	}
	fmt.Fprintln(os.Stderr, "Client protection is for Windows.")
	return 1
}
