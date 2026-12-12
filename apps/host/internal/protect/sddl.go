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

// MaskRootSelf is what the group may not do on a root itself: everything but traverse, reading attributes
// and waiting on it. Runs pass through a root to their own folders and Node reads each folder on the way.
const MaskRootSelf = 0x1F01FF &^ (0x20 | 0x80 | 0x100000)

// RootDenySDDL are the two entries majhi adds to a root for its group: nothing at all inside the root
// (inherit only), and no listing, reading or change of the root itself. Nothing else on the root changes.
func RootDenySDDL(group string) (string, error) {
	if !ValidSID(group) {
		return "", fmt.Errorf("bad SID")
	}
	return fmt.Sprintf("D:(D;OICIIO;0x1f01ff;;;%s)(D;;0x%x;;;%s)", group, MaskRootSelf, group), nil
}

// GrantSDDL is one allow entry for sid: inherited by everything inside, or for the folder only.
func GrantSDDL(sid string, mask uint32, inherit bool) (string, error) {
	if !ValidSID(sid) {
		return "", fmt.Errorf("bad SID")
	}
	return "D:" + ace(sid, mask, inherit), nil
}

// ACE is one entry of an access list, as far as editing it needs to know.
type ACE struct {
	Deny      bool
	Inherited bool
	// SID is empty for entry types other than plain allow and deny.
	SID string
	// Raw is the whole entry: two entries are the same when their bytes are.
	Raw []byte
}

func explicit(list []ACE) []ACE {
	out := make([]ACE, 0, len(list))
	for _, a := range list {
		if !a.Inherited {
			out = append(out, a)
		}
	}
	return out
}

func hasRaw(list []ACE, a ACE) bool {
	for _, b := range list {
		if !b.Inherited && string(b.Raw) == string(a.Raw) {
			return true
		}
	}
	return false
}

// AddACEs is a folder's explicit entries with majhi's added, in Windows' order: a deny goes first, an allow
// after the last explicit deny. Every other entry stays, in its place. Inherited entries are left out: Windows
// computes them again from the parent. changed is false when every entry is there already.
func AddACEs(current, add []ACE) (out []ACE, changed bool) {
	missing := false
	for _, a := range add {
		if !hasRaw(current, a) {
			missing = true
		}
	}
	if !missing {
		return explicit(current), false
	}
	var kept []ACE
	for _, c := range explicit(current) {
		if !hasRaw(add, c) {
			kept = append(kept, c)
		}
	}
	var denies, allows []ACE
	for _, a := range add {
		if a.Deny {
			denies = append(denies, a)
		} else {
			allows = append(allows, a)
		}
	}
	lastDeny := 0
	for i, c := range kept {
		if c.Deny {
			lastDeny = i + 1
		}
	}
	out = append(out, denies...)
	out = append(out, kept[:lastDeny]...)
	out = append(out, allows...)
	out = append(out, kept[lastDeny:]...)
	return out, true
}

// RemoveSID is a folder's explicit entries without any of sid's, which is majhi's own user or group: what
// majhi added goes, nothing else moves.
func RemoveSID(current []ACE, sid string) (out []ACE, changed bool) {
	for _, c := range explicit(current) {
		if c.SID != "" && strings.EqualFold(c.SID, sid) {
			changed = true
			continue
		}
		out = append(out, c)
	}
	return out, changed
}

// broadSIDs are the accounts every workspace user belongs to: Everyone, Authenticated Users, Users, INTERACTIVE.
var broadSIDs = []string{"S-1-1-0", "S-1-5-11", "S-1-5-32-545", "S-1-5-4"}

// OpensToAll reports whether entries hold an explicit allow for every account: such a folder inside a root is
// read before the root's inherited deny, so the lock does not reach it.
func OpensToAll(list []ACE) bool {
	for _, a := range list {
		if a.Inherited || a.Deny {
			continue
		}
		for _, s := range broadSIDs {
			if strings.EqualFold(a.SID, s) {
				return true
			}
		}
	}
	return false
}

// WithInherited is an explicit list followed by the inherited entries of current, in their order: the whole
// list of one folder written on its own (no propagation), where Windows does not recompute inherited entries.
func WithInherited(explicitList, current []ACE) []ACE {
	out := append([]ACE(nil), explicitList...)
	for _, a := range current {
		if a.Inherited {
			out = append(out, a)
		}
	}
	return out
}
