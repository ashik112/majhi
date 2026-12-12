//go:build windows

package protect

import (
	"errors"
	"fmt"
	"runtime"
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

// One folder's own access list, read and written without touching anything inside it. SetFileSecurity stores
// the list as given: no inherited entry is recomputed and nothing is passed down to children, so the cost is
// one write whatever the folder holds.

var (
	procSetFileSecurityW      = advapi32.NewProc("SetFileSecurityW")
	procCreateRestrictedToken = advapi32.NewProc("CreateRestrictedToken")
)

const controlKept = windows.SE_DACL_PROTECTED | windows.SE_DACL_AUTO_INHERITED

// readFolder reads path's DACL control flags and every entry, inherited ones included.
func readFolder(path string) (windows.SECURITY_DESCRIPTOR_CONTROL, []ACE, error) {
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return 0, nil, fmt.Errorf("cannot read the rights of %s: %w", path, err)
	}
	control, _, _ := sd.Control()
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		return 0, nil, fmt.Errorf("%s has no access list", path)
	}
	return control & controlKept, aclEntries(dacl), nil
}

func buildACL(list []ACE) (*windows.ACL, []uint32, error) {
	size := 8
	for _, a := range list {
		size += len(a.Raw)
	}
	buf := make([]uint32, (size+3)/4)
	acl := (*windows.ACL)(unsafe.Pointer(&buf[0]))
	if r, _, err := procInitializeAcl.Call(uintptr(unsafe.Pointer(acl)), uintptr(len(buf)*4), aclRevision); r == 0 {
		return nil, nil, err
	}
	for _, a := range list {
		if r, _, err := procAddAce.Call(uintptr(unsafe.Pointer(acl)), aclRevision, 0xFFFFFFFF,
			uintptr(unsafe.Pointer(&a.Raw[0])), uintptr(len(a.Raw))); r == 0 {
			return nil, nil, err
		}
	}
	return acl, buf, nil
}

// writeFolder writes path's DACL as given, with the control flags it had, and nothing else.
func writeFolder(path string, control windows.SECURITY_DESCRIPTOR_CONTROL, list []ACE) error {
	acl, buf, err := buildACL(list)
	if err != nil {
		return err
	}
	sd, err := windows.NewSecurityDescriptor()
	if err != nil {
		return err
	}
	if err := sd.SetDACL(acl, true, false); err != nil {
		return err
	}
	// SetFileSecurity keeps the auto-inherited flag only when it is asked to (AUTO_INHERIT_REQ), which for a
	// file object changes nothing else: the list is stored as given.
	set := control & controlKept
	if set&windows.SE_DACL_AUTO_INHERITED != 0 {
		set |= windows.SE_DACL_AUTO_INHERIT_REQ
	}
	if err := sd.SetControl(controlKept|windows.SE_DACL_AUTO_INHERIT_REQ, set); err != nil {
		return err
	}
	r, _, err := procSetFileSecurityW.Call(uintptr(unsafe.Pointer(utf16(path))), windows.DACL_SECURITY_INFORMATION,
		uintptr(unsafe.Pointer(sd)))
	runtime.KeepAlive(buf)
	if r == 0 {
		return fmt.Errorf("cannot change the rights of %s: %w", path, err)
	}
	return nil
}

// addToFolder adds entries to one folder only, unless they are there already.
func addToFolder(path, sddl string) error {
	add, err := sddlACEs(sddl)
	if err != nil {
		return err
	}
	control, current, err := readFolder(path)
	if err != nil {
		return err
	}
	list, changed := AddACEs(current, add)
	if !changed {
		return nil
	}
	return writeFolder(path, control, WithInherited(list, current))
}

// removeFromFolder removes sid's explicit entries from one folder only.
func removeFromFolder(path string, sid *windows.SID) error {
	control, current, err := readFolder(path)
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
	return writeFolder(path, control, WithInherited(list, current))
}

// noTraverseToken is a primary token like from, without SeChangeNotifyPrivilege (bypass traverse checking): a
// process with it is checked for traverse on every folder of every path, so a deny on one folder closes
// everything below it. No SID is disabled or restricting, so it opens what the user opens otherwise.
func noTraverseToken(from windows.Token) (windows.Token, error) {
	var luid windows.LUID
	if err := windows.LookupPrivilegeValue(nil, utf16("SeChangeNotifyPrivilege"), &luid); err != nil {
		return 0, err
	}
	del := windows.LUIDAndAttributes{Luid: luid}
	var out windows.Token
	r, _, err := procCreateRestrictedToken.Call(uintptr(from), 0, 0, 0, 1, uintptr(unsafe.Pointer(&del)), 0, 0,
		uintptr(unsafe.Pointer(&out)))
	if r == 0 {
		return 0, err
	}
	return out, nil
}

const tokenDefaultDacl = 6

// restrictedToken is a primary token like from with restricting SIDs: an access passes only if it passes for
// the token's own groups and again for these SIDs alone (Chromium's sandbox model). Bypass traverse is kept.
// Objects the process makes without an inherited access list (pipes, sections) get owners as their DACL.
func restrictedToken(from windows.Token, restrict, owners []*windows.SID) (windows.Token, error) {
	attrs := make([]windows.SIDAndAttributes, len(restrict))
	for i, s := range restrict {
		attrs[i] = windows.SIDAndAttributes{Sid: s}
	}
	var out windows.Token
	r, _, err := procCreateRestrictedToken.Call(uintptr(from), 0, 0, 0, 0, 0, uintptr(len(attrs)),
		uintptr(unsafe.Pointer(&attrs[0])), uintptr(unsafe.Pointer(&out)))
	if r == 0 {
		return 0, fmt.Errorf("CreateRestrictedToken: %w", err)
	}
	sddl := "D:"
	for _, s := range owners {
		sddl += "(A;;GA;;;" + s.String() + ")"
	}
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		out.Close()
		return 0, err
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		out.Close()
		return 0, err
	}
	info := struct{ DefaultDacl *windows.ACL }{dacl}
	if err := windows.SetTokenInformation(out, tokenDefaultDacl, (*byte)(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
		out.Close()
		return 0, fmt.Errorf("default DACL: %w", err)
	}
	runtime.KeepAlive(sd)
	return out, nil
}

// logonSID is the token's logon session SID, which the window station and desktop grant.
func logonSID(t windows.Token) *windows.SID {
	groups, err := t.GetTokenGroups()
	if err != nil {
		return nil
	}
	for _, g := range groups.AllGroups() {
		if g.Attributes&windows.SE_GROUP_LOGON_ID == windows.SE_GROUP_LOGON_ID {
			return g.Sid
		}
	}
	return nil
}
