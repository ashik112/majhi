package protect

import (
	"errors"
	"fmt"
	"strings"
)

// Windows paths are handled as text here, so the rules are the same (and tested) on every OS.

// CleanPath makes a full Windows path canonical: backslashes, no `.` or `..`, no doubled or trailing
// separator but the drive root's, and an upper-case drive letter. Case is otherwise kept.
func CleanPath(p string) string {
	p = strings.ReplaceAll(p, "/", `\`)
	if !IsAbsWindows(p) {
		return p
	}
	drive := strings.ToUpper(p[:2])
	var parts []string
	for _, part := range strings.Split(p[3:], `\`) {
		switch part {
		case "", ".":
		case "..":
			if len(parts) > 0 {
				parts = parts[:len(parts)-1]
			}
		default:
			parts = append(parts, part)
		}
	}
	return drive + `\` + strings.Join(parts, `\`)
}

// isRoot reports whether a clean path is a drive root, like C:\.
func isRoot(clean string) bool { return len(clean) == 3 }

// parent is the folder that holds a clean path. A drive root is its own parent.
func parent(clean string) string {
	if isRoot(clean) {
		return clean
	}
	i := strings.LastIndex(clean, `\`)
	if i <= 2 {
		return clean[:3]
	}
	return clean[:i]
}

// Inside reports whether child is parent or inside it. Windows paths compare without case.
func Inside(child, parentPath string) bool {
	c, p := strings.ToLower(CleanPath(child)), strings.ToLower(CleanPath(parentPath))
	if c == p {
		return true
	}
	if !strings.HasSuffix(p, `\`) {
		p += `\`
	}
	return strings.HasPrefix(c, p)
}

// Machine is what checkFolder needs to know of this computer.
type Machine struct {
	// Profile is the owner's profile folder, like C:\Users\owner.
	Profile string
	// Never are folders no workspace user may be given, nor anything inside them: Windows itself and
	// majhi's own service folders.
	Never []string
	// Shared are folders that hold everyone's files (C:\Users, C:\Program Files, C:\ProgramData): never given
	// as a whole, though a folder inside may be.
	Shared []string
}

// CheckFolder says why a folder may not be given to a workspace user, or nil when it may. A drive root, the
// owner's profile, a folder that holds it, a shared system folder, Windows and majhi's own folders are refused.
func (m Machine) CheckFolder(p string) error {
	if !IsAbsWindows(p) {
		return fmt.Errorf("%s is not a full local path", p)
	}
	clean := CleanPath(p)
	if isRoot(clean) {
		return errors.New("an agent cannot be given a whole drive (" + clean + ")")
	}
	if m.Profile != "" && Inside(m.Profile, clean) {
		return errors.New("an agent cannot be given " + clean + ": it holds your whole user folder")
	}
	for _, s := range m.Shared {
		if strings.EqualFold(CleanPath(s), clean) {
			return errors.New("an agent cannot be given " + clean + ": it holds other people's or Windows' files")
		}
	}
	for _, n := range m.Never {
		if Inside(clean, n) {
			return errors.New("an agent cannot be given " + clean + ": it is part of Windows or of majhi's service")
		}
	}
	return nil
}

// TraverseChain is the folders above p that a user must be able to pass through to reach p: each parent that is
// inside one of the private tops (the owner's profile, a locked root, the tasks folder), up to the outermost such
// top. Node and git read each folder on the way. Parents outside every top are not private and get nothing.
func TraverseChain(p string, tops ...string) []string {
	inside := func(dir string) bool {
		for _, t := range tops {
			if t != "" && Inside(dir, t) {
				return true
			}
		}
		return false
	}
	var chain []string
	for dir := parent(CleanPath(p)); inside(dir); dir = parent(dir) {
		chain = append(chain, dir)
		if isRoot(dir) {
			break
		}
	}
	return chain
}
