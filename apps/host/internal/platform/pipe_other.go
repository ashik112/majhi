//go:build !windows

package platform

import "os"

// pipeExists is true when something is at path. Named pipes are Windows only.
func pipeExists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}
