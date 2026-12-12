//go:build windows

package platform

import (
	"os"
	"syscall"
)

// pipeExists is true when a named pipe a server listens on, or a file, is at path. A pipe is looked
// up by name (FindFirstFile), never opened: opening one would take a connection from the agent.
func pipeExists(path string) bool {
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return false
	}
	var data syscall.Win32finddata
	handle, err := syscall.FindFirstFile(name, &data)
	if err == nil {
		_ = syscall.FindClose(handle)
		return true
	}
	_, err = os.Lstat(path)
	return err == nil
}
