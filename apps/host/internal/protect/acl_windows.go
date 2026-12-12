//go:build windows

package protect

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Folder rights. Each is done as the caller (Conn.AsCaller), so it only changes what the owner may change.

func hasACE(path string, sid *windows.SID, mask uint32, inherit bool) bool {
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return false
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		return false
	}
	want := uint8(0)
	if inherit {
		want = windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE
	}
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(dacl, i, &ace) != nil {
			continue
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE || ace.Header.AceFlags&windows.INHERITED_ACE != 0 {
			continue
		}
		aceSID := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		flags := ace.Header.AceFlags & (windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE)
		if aceSID.Equals(sid) && uint32(ace.Mask)&mask == mask && flags == want {
			return true
		}
	}
	return false
}

// grant adds an allow entry for sid, unless one as wide is there already.
func grant(path string, sid *windows.SID, mask uint32, inherit bool) error {
	if hasACE(path, sid, mask, inherit) {
		return nil
	}
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return fmt.Errorf("cannot read the rights of %s: %w", path, err)
	}
	old, _, _ := sd.DACL()
	inheritance := uint32(windows.NO_INHERITANCE)
	if inherit {
		inheritance = windows.SUB_CONTAINERS_AND_OBJECTS_INHERIT
	}
	acl, err := windows.ACLFromEntries([]windows.EXPLICIT_ACCESS{{
		AccessPermissions: windows.ACCESS_MASK(mask),
		AccessMode:        windows.GRANT_ACCESS,
		Inheritance:       inheritance,
		Trustee: windows.TRUSTEE{
			TrusteeForm:  windows.TRUSTEE_IS_SID,
			TrusteeType:  windows.TRUSTEE_IS_UNKNOWN,
			TrusteeValue: windows.TrusteeValueFromSID(sid),
		},
	}}, old)
	if err != nil {
		return err
	}
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION, nil, nil, acl, nil); err != nil {
		return fmt.Errorf("cannot change the rights of %s: %w", path, err)
	}
	return nil
}

// makePrivate gives a client folder its private DACL (PrivateFolderSDDL), once. A folder that is already
// private (another workspace shares it, or the owner made it so) only gets this workspace's entry added.
func makePrivate(path, owner string, user *windows.SID, write bool) error {
	mask := uint32(MaskRead)
	if write {
		mask = MaskModify
	}
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return fmt.Errorf("cannot read the rights of %s: %w", path, err)
	}
	if control, _, _ := sd.Control(); control&windows.SE_DACL_PROTECTED != 0 {
		return grant(path, user, mask, true)
	}
	sddl, err := PrivateFolderSDDL(owner, user.String(), write)
	if err != nil {
		return err
	}
	private, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return err
	}
	dacl, _, err := private.DACL()
	if err != nil {
		return err
	}
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil); err != nil {
		return fmt.Errorf("cannot make %s private: %w", path, err)
	}
	return nil
}

// revoke removes every entry of sid on path (when a workspace is removed).
func revoke(path string, sid *windows.SID) error {
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return err
	}
	old, _, _ := sd.DACL()
	acl, err := windows.ACLFromEntries([]windows.EXPLICIT_ACCESS{{AccessMode: windows.REVOKE_ACCESS,
		Trustee: windows.TRUSTEE{TrusteeForm: windows.TRUSTEE_IS_SID, TrusteeValue: windows.TrusteeValueFromSID(sid)}}}, old)
	if err != nil {
		return err
	}
	return windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION, nil, nil, acl, nil)
}

// entries reads a folder's DACL as ACEs: whether it is protected, and each entry. An entry with inherit flags
// other than none or OICI gets mask 0, so it never counts as wanted.
func entries(path string) (bool, []ACE, error) {
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return false, nil, fmt.Errorf("cannot read the rights of %s: %w", path, err)
	}
	control, _, _ := sd.Control()
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		return control&windows.SE_DACL_PROTECTED != 0, nil, nil
	}
	var out []ACE
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(dacl, i, &ace) != nil {
			continue
		}
		e := ACE{Mask: uint32(ace.Mask), Allow: ace.Header.AceType == windows.ACCESS_ALLOWED_ACE_TYPE}
		if ace.Header.AceType == windows.ACCESS_ALLOWED_ACE_TYPE || ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			e.SID = (*windows.SID)(unsafe.Pointer(&ace.SidStart)).String()
		}
		switch ace.Header.AceFlags &^ windows.INHERITED_ACE {
		case 0:
		case windows.OBJECT_INHERIT_ACE | windows.CONTAINER_INHERIT_ACE:
			e.Inherit = true
		default:
			e.Mask = 0
		}
		if ace.Header.AceFlags&windows.INHERITED_ACE != 0 {
			e.Mask = 0
		}
		out = append(out, e)
	}
	return control&windows.SE_DACL_PROTECTED != 0, out, nil
}

// lockRoot gives a root its protected DACL (RootSDDL), unless it has it already. The traverse entries of
// workspace users stay: their runs pass through the root to their own folders. Windows passes the new
// inherited entries down to everything inside that does not have a protected DACL of its own.
func lockRoot(path, owner, user string, isWorkspaceUser func(string) bool) error {
	protected, current, err := entries(path)
	if err != nil {
		return err
	}
	if LockedAsWanted(protected, current, RootACEs(owner, user), isWorkspaceUser) {
		return nil
	}
	sddl, err := RootSDDL(owner, user)
	if err != nil {
		return err
	}
	for _, e := range current {
		if e.Allow && !e.Inherit && e.Mask == MaskTraverse && isWorkspaceUser(e.SID) && ValidSID(e.SID) {
			sddl += ace(e.SID, MaskTraverse, false)
		}
	}
	locked, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return err
	}
	dacl, _, err := locked.DACL()
	if err != nil {
		return err
	}
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, dacl, nil); err != nil {
		return fmt.Errorf("cannot lock %s: %w", path, err)
	}
	return nil
}
