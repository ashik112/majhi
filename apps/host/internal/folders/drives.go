package folders

import (
	"strings"

	"majhi/host/internal/protocol"
)

// On Windows there is no one root: the folder picker climbs from a drive's root (`C:\`) to a list of
// the drives, which has the path `/`.

// DrivesPath is the path of the list of drives.
const DrivesPath = "/"

// IsDrivesPath is true for a request for the list of drives: `/`, `\` or nothing.
func IsDrivesPath(path string) bool {
	trimmed := strings.TrimSpace(path)
	return trimmed == "" || trimmed == "/" || trimmed == `\`
}

// listDrives is the listing of the drives, each as its root (`C:\`). It has no parent.
func listDrives(home string, drives []string) protocol.DirListing {
	entries := make([]protocol.DirEntry, 0, len(drives))
	for _, root := range drives {
		entries = append(entries, protocol.DirEntry{Name: root, Path: root, IsRepo: hasGitDir(root)})
	}
	return protocol.DirListing{Path: DrivesPath, Home: home, Entries: entries}
}

// DriveRoots are the roots of the drive letters exists says are there, in order.
func DriveRoots(exists func(root string) bool) []string {
	var roots []string
	for letter := 'A'; letter <= 'Z'; letter++ {
		root := string(letter) + `:\`
		if exists(root) {
			roots = append(roots, root)
		}
	}
	return roots
}
