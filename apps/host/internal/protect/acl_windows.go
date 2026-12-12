//go:build windows

package protect

import (
	"errors"
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Folder rights. majhi only adds entries for its own group and users, and removes exactly those: it never
// removes, narrows or reorders anyone else's access, and never turns inheritance off (docs/DECISIONS.md).

var (
	procInitializeAcl = advapi32.NewProc("InitializeAcl")
	procAddAce        = advapi32.NewProc("AddAce")
)

const aclRevision = 2

// readACEs reads a folder's DACL: whether it is protected, and its entries.
func readACEs(path string) (bool, []ACE, error) {
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return false, nil, fmt.Errorf("cannot read the rights of %s: %w", path, err)
	}
	control, _, _ := sd.Control()
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		// No DACL lets everyone in; an entry added would shut everyone else out. Leave it alone.
		return false, nil, fmt.Errorf("%s has no access list", path)
	}
	return control&windows.SE_DACL_PROTECTED != 0, aclEntries(dacl), nil
}

func aclEntries(dacl *windows.ACL) []ACE {
	var out []ACE
	for i := uint32(0); i < uint32(dacl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(dacl, i, &ace) != nil {
			continue
		}
		raw := unsafe.Slice((*byte)(unsafe.Pointer(ace)), ace.Header.AceSize)
		a := ACE{
			Deny:      ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE,
			Inherited: ace.Header.AceFlags&windows.INHERITED_ACE != 0,
			Raw:       append([]byte(nil), raw...),
		}
		if ace.Header.AceType == windows.ACCESS_ALLOWED_ACE_TYPE || ace.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			a.SID = (*windows.SID)(unsafe.Pointer(&ace.SidStart)).String()
		}
		out = append(out, a)
	}
	return out
}

// sddlACEs are the entries of an SDDL access list ("D:(...)").
func sddlACEs(sddl string) ([]ACE, error) {
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return nil, err
	}
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		return nil, errors.New("no access list")
	}
	return aclEntries(dacl), nil
}

// writeACEs sets a folder's explicit entries, keeping whether its DACL is protected. Windows computes the
// inherited entries again, on the folder and on everything inside it.
func writeACEs(path string, protected bool, list []ACE) error {
	size := 8
	for _, a := range list {
		size += len(a.Raw)
	}
	buf := make([]uint32, (size+3)/4)
	acl := (*windows.ACL)(unsafe.Pointer(&buf[0]))
	if r, _, err := procInitializeAcl.Call(uintptr(unsafe.Pointer(acl)), uintptr(len(buf)*4), aclRevision); r == 0 {
		return err
	}
	for _, a := range list {
		if r, _, err := procAddAce.Call(uintptr(unsafe.Pointer(acl)), aclRevision, 0xFFFFFFFF,
			uintptr(unsafe.Pointer(&a.Raw[0])), uintptr(len(a.Raw))); r == 0 {
			return err
		}
	}
	info := windows.SECURITY_INFORMATION(windows.DACL_SECURITY_INFORMATION | windows.UNPROTECTED_DACL_SECURITY_INFORMATION)
	if protected {
		info = windows.DACL_SECURITY_INFORMATION | windows.PROTECTED_DACL_SECURITY_INFORMATION
	}
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, info, nil, nil, acl, nil); err != nil {
		return fmt.Errorf("cannot change the rights of %s: %w", path, err)
	}
	return nil
}

// addEntries adds entries to a folder unless they are there already.
func addEntries(path, sddl string) error {
	add, err := sddlACEs(sddl)
	if err != nil {
		return err
	}
	protected, current, err := readACEs(path)
	if err != nil {
		return err
	}
	list, changed := AddACEs(current, add)
	if !changed {
		return nil
	}
	return writeACEs(path, protected, list)
}

// grant adds an allow entry for sid.
func grant(path string, sid *windows.SID, mask uint32, inherit bool) error {
	sddl, err := GrantSDDL(sid.String(), mask, inherit)
	if err != nil {
		return err
	}
	return addEntries(path, sddl)
}

// denyRoot adds the group's two deny entries to a root (RootDenySDDL).
func denyRoot(path string, group *windows.SID) error {
	sddl, err := RootDenySDDL(group.String())
	if err != nil {
		return err
	}
	return addEntries(path, sddl)
}

// revoke removes every explicit entry of sid, which is majhi's own user or group, from path. A folder that
// is gone has nothing to remove.
func revoke(path string, sid *windows.SID) error {
	protected, current, err := readACEs(path)
	if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) || errors.Is(err, windows.ERROR_PATH_NOT_FOUND) {
		return nil
	}
	if err != nil {
		return err
	}
	list, changed := RemoveSID(current, sid.String())
	if !changed {
		return nil
	}
	return writeACEs(path, protected, list)
}

// enablePrivilege turns on a privilege the process holds, for uninstall: SeRestorePrivilege lets an
// administrator take majhi's entries off a folder whose rights do not let administrators in.
func enablePrivilege(name string) {
	var token windows.Token
	if windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_ADJUST_PRIVILEGES|windows.TOKEN_QUERY, &token) != nil {
		return
	}
	defer token.Close()
	var luid windows.LUID
	if windows.LookupPrivilegeValue(nil, utf16(name), &luid) != nil {
		return
	}
	privs := windows.Tokenprivileges{PrivilegeCount: 1}
	privs.Privileges[0] = windows.LUIDAndAttributes{Luid: luid, Attributes: windows.SE_PRIVILEGE_ENABLED}
	_ = windows.AdjustTokenPrivileges(token, false, &privs, 0, nil, nil)
}
