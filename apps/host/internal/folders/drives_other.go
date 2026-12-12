//go:build !windows

package folders

import "io/fs"

// hasDrives is false where `/` is the one root.
const hasDrives = false

func availableDrives() []string { return nil }

// hiddenByOS is false: elsewhere a name with a leading dot is what hides a folder.
func hiddenByOS(fs.DirEntry) bool { return false }
