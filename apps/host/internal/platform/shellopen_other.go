//go:build !windows

package platform

// shellOpen is Windows only: elsewhere the openers (`open`, `xdg-open`) are used.
func shellOpen(string) bool { return false }
