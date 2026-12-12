//go:build windows

package folders

import (
	"io/fs"
	"os"
	"syscall"
)

const hasDrives = true

// availableDrives are the drives that answer now. An empty card reader or DVD drive does not.
func availableDrives() []string {
	return DriveRoots(func(root string) bool {
		info, err := os.Stat(root)
		return err == nil && info.IsDir()
	})
}

// hiddenByOS is true for a folder Windows hides (AppData, $Recycle.Bin, System Volume Information).
func hiddenByOS(entry fs.DirEntry) bool {
	info, err := entry.Info()
	if err != nil {
		return false
	}
	data, ok := info.Sys().(*syscall.Win32FileAttributeData)
	return ok && data.FileAttributes&(syscall.FILE_ATTRIBUTE_HIDDEN|syscall.FILE_ATTRIBUTE_SYSTEM) != 0
}
