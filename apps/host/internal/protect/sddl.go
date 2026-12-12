package protect

import (
	"fmt"
	"regexp"
	"strings"
)

// Access masks for folders (winnt.h).
const (
	// MaskModify is read, write, run and delete: what Explorer calls Modify.
	MaskModify = 0x1301BF
	// MaskRead is read and run (Explorer's Read & execute).
	MaskRead = 0x1200A9
	// MaskTraverse lets a user pass through a folder and read its attributes, without listing it.
	MaskTraverse = 0x100000 | 0x80 | 0x20 // SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_TRAVERSE
)

const (
	sidSystem = "S-1-5-18"
	sidAdmins = "S-1-5-32-544"
)

var sidPattern = regexp.MustCompile(`^S-1-[0-9]+(-[0-9]+)+$`)

// ValidSID reports whether s is a SID in text form, like S-1-5-21-1-2-3-1001.
func ValidSID(s string) bool { return sidPattern.MatchString(s) }

func ace(sid string, mask uint32, inherit bool) string {
	flags := ""
	if inherit {
		flags = "OICI"
	}
	return fmt.Sprintf("(A;%s;0x%x;;;%s)", flags, mask, sid)
}

// PrivateFolderSDDL is the DACL a client folder gets: protected, so nothing it inherited (a drive's
// "Authenticated Users: Modify", for one) lets another workspace's user in. SYSTEM, the Administrators and
// the owner keep full control; the workspace's user gets Modify, or Read for a folder it only reads.
func PrivateFolderSDDL(owner, user string, write bool) (string, error) {
	if !ValidSID(owner) || !ValidSID(user) {
		return "", fmt.Errorf("bad SID")
	}
	mask := uint32(MaskRead)
	if write {
		mask = MaskModify
	}
	return "D:PAI" + ace(sidSystem, 0x1F01FF, true) + ace(sidAdmins, 0x1F01FF, true) + ace(owner, 0x1F01FF, true) +
		ace(user, mask, true), nil
}

// PipeSDDL is the service pipe's DACL: SYSTEM and the owner only. No workspace user may open it, so no run
// can ask for a run as another workspace's user.
func PipeSDDL(owner string) (string, error) {
	if !ValidSID(owner) {
		return "", fmt.Errorf("bad SID")
	}
	return "D:P" + ace(sidSystem, 0x1F01FF, false) + ace(owner, 0x12019F, false), nil
}

// StateDirSDDL is the DACL of the service's own folder, where it keeps its state: SYSTEM and the
// Administrators only.
const StateDirSDDL = "D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"

// ACE is one explicit entry of a folder's DACL, as far as locking needs to know it.
type ACE struct {
	SID   string
	Mask  uint32
	Allow bool
	// Inherit: the entry passes to everything inside (OICI); false: this folder only.
	Inherit bool
}

// RootACEs are the entries of a locked root: SYSTEM, the Administrators and the owner with full control, and
// the root's own client workspace user with Modify (none for a root that is the owner's only).
func RootACEs(owner, user string) []ACE {
	aces := []ACE{
		{SID: sidSystem, Mask: 0x1F01FF, Allow: true, Inherit: true},
		{SID: sidAdmins, Mask: 0x1F01FF, Allow: true, Inherit: true},
		{SID: owner, Mask: 0x1F01FF, Allow: true, Inherit: true},
	}
	if user != "" {
		aces = append(aces, ACE{SID: user, Mask: MaskModify, Allow: true, Inherit: true})
	}
	return aces
}

// RootSDDL is a locked root's protected DACL.
func RootSDDL(owner, user string) (string, error) {
	if !ValidSID(owner) || (user != "" && !ValidSID(user)) {
		return "", fmt.Errorf("bad SID")
	}
	text := "D:PAI"
	for _, a := range RootACEs(owner, user) {
		text += ace(a.SID, a.Mask, a.Inherit)
	}
	return text, nil
}

// LockedAsWanted reports whether a folder is locked as wanted: its DACL protected, every wanted entry in it,
// and nothing else but this-folder-only traverse entries of workspace users, which runs add on the way to
// their own folders. Anything more (an entry of another workspace's user, "Authenticated Users", a deny) means
// the folder is locked again.
func LockedAsWanted(protected bool, current, want []ACE, isWorkspaceUser func(sid string) bool) bool {
	if !protected {
		return false
	}
	found := make([]bool, len(want))
	for _, c := range current {
		matched := false
		for i, w := range want {
			if strings.EqualFold(c.SID, w.SID) && c.Mask == w.Mask && c.Allow == w.Allow && c.Inherit == w.Inherit {
				found[i], matched = true, true
			}
		}
		if matched {
			continue
		}
		if c.Allow && !c.Inherit && c.Mask == MaskTraverse && isWorkspaceUser(c.SID) {
			continue
		}
		return false
	}
	for _, f := range found {
		if !f {
			return false
		}
	}
	return true
}
