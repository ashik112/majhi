//go:build windows

package protect

import (
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// The calls golang.org/x/sys/windows does not wrap.
var (
	advapi32 = windows.NewLazySystemDLL("advapi32.dll")
	netapi32 = windows.NewLazySystemDLL("netapi32.dll")
	userenv  = windows.NewLazySystemDLL("userenv.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")
	shell32  = windows.NewLazySystemDLL("shell32.dll")

	procLogonUserW                 = advapi32.NewProc("LogonUserW")
	procImpersonateNamedPipeClient = advapi32.NewProc("ImpersonateNamedPipeClient")
	procLsaOpenPolicy              = advapi32.NewProc("LsaOpenPolicy")
	procLsaAddAccountRights        = advapi32.NewProc("LsaAddAccountRights")
	procLsaRemoveAccountRights     = advapi32.NewProc("LsaRemoveAccountRights")
	procLsaClose                   = advapi32.NewProc("LsaClose")
	procLsaNtStatusToWinError      = advapi32.NewProc("LsaNtStatusToWinError")
	procNetUserAdd                 = netapi32.NewProc("NetUserAdd")
	procNetUserDel                 = netapi32.NewProc("NetUserDel")
	procNetUserSetInfo             = netapi32.NewProc("NetUserSetInfo")
	procNetLocalGroupAdd           = netapi32.NewProc("NetLocalGroupAdd")
	procNetLocalGroupDel           = netapi32.NewProc("NetLocalGroupDel")
	procNetLocalGroupAddMembers    = netapi32.NewProc("NetLocalGroupAddMembers")
	procLoadUserProfileW           = userenv.NewProc("LoadUserProfileW")
	procUnloadUserProfile          = userenv.NewProc("UnloadUserProfile")
	procDeleteProfileW             = userenv.NewProc("DeleteProfileW")
	procGetNamedPipeServerPID      = kernel32.NewProc("GetNamedPipeServerProcessId")
	procShellExecuteExW            = shell32.NewProc("ShellExecuteExW")
)

const (
	logon32LogonBatch      = 4
	logon32ProviderDefault = 0

	ufScript            = 0x0001
	ufPasswdCantChange  = 0x0040
	ufDontExpirePasswd  = 0x10000
	userPrivUser        = 1
	nerrUserExists      = 2224
	nerrGroupExists     = 2223
	nerrUserNotFound    = 2221
	errorAliasExists    = 1379
	errorMemberInAlias  = 1378
	errorNoSuchAlias    = 1376
	piNoUI              = 1
	policyCreateAccount = 0x00000010
	policyLookupNames   = 0x00000800
)

func utf16(s string) *uint16 {
	p, _ := windows.UTF16PtrFromString(s)
	return p
}

func netErr(r uintptr) error {
	if r == 0 {
		return nil
	}
	return syscall.Errno(r)
}

func logonUser(user, password string) (windows.Token, error) {
	var token windows.Token
	r, _, err := procLogonUserW.Call(uintptr(unsafe.Pointer(utf16(user))), uintptr(unsafe.Pointer(utf16("."))),
		uintptr(unsafe.Pointer(utf16(password))), logon32LogonBatch, logon32ProviderDefault, uintptr(unsafe.Pointer(&token)))
	if r == 0 {
		return 0, err
	}
	return token, nil
}

func impersonatePipeClient(h windows.Handle) error {
	r, _, err := procImpersonateNamedPipeClient.Call(uintptr(h))
	if r == 0 {
		return err
	}
	return nil
}

type userInfo1 struct {
	Name        *uint16
	Password    *uint16
	PasswordAge uint32
	Priv        uint32
	HomeDir     *uint16
	Comment     *uint16
	Flags       uint32
	ScriptPath  *uint16
}

func netUserAdd(name, password, comment string) error {
	info := userInfo1{Name: utf16(name), Password: utf16(password), Priv: userPrivUser, Comment: utf16(comment),
		Flags: ufScript | ufPasswdCantChange | ufDontExpirePasswd}
	var parm uint32
	r, _, _ := procNetUserAdd.Call(0, 1, uintptr(unsafe.Pointer(&info)), uintptr(unsafe.Pointer(&parm)))
	return netErr(r)
}

func netUserSetPassword(name, password string) error {
	info := struct{ Password *uint16 }{utf16(password)}
	r, _, _ := procNetUserSetInfo.Call(0, uintptr(unsafe.Pointer(utf16(name))), 1003, uintptr(unsafe.Pointer(&info)), 0)
	return netErr(r)
}

func netUserDel(name string) error {
	r, _, _ := procNetUserDel.Call(0, uintptr(unsafe.Pointer(utf16(name))))
	return netErr(r)
}

func netLocalGroupAdd(name, comment string) error {
	info := struct{ Name, Comment *uint16 }{utf16(name), utf16(comment)}
	r, _, _ := procNetLocalGroupAdd.Call(0, 1, uintptr(unsafe.Pointer(&info)), 0)
	return netErr(r)
}

func netLocalGroupDel(name string) error {
	r, _, _ := procNetLocalGroupDel.Call(0, uintptr(unsafe.Pointer(utf16(name))))
	return netErr(r)
}

func netLocalGroupAddMember(group, user string) error {
	info := struct{ DomainAndName *uint16 }{utf16(user)}
	r, _, _ := procNetLocalGroupAddMembers.Call(0, uintptr(unsafe.Pointer(utf16(group))), 3, uintptr(unsafe.Pointer(&info)), 1)
	return netErr(r)
}

type profileInfo struct {
	Size        uint32
	Flags       uint32
	UserName    *uint16
	ProfilePath *uint16
	DefaultPath *uint16
	ServerName  *uint16
	PolicyPath  *uint16
	Profile     windows.Handle
}

func loadUserProfile(token windows.Token, user string) (windows.Handle, error) {
	info := profileInfo{Flags: piNoUI, UserName: utf16(user)}
	info.Size = uint32(unsafe.Sizeof(info))
	r, _, err := procLoadUserProfileW.Call(uintptr(token), uintptr(unsafe.Pointer(&info)))
	if r == 0 {
		return 0, err
	}
	return info.Profile, nil
}

func unloadUserProfile(token windows.Token, profile windows.Handle) {
	_, _, _ = procUnloadUserProfile.Call(uintptr(token), uintptr(profile))
}

func deleteProfile(sid string) {
	_, _, _ = procDeleteProfileW.Call(uintptr(unsafe.Pointer(utf16(sid))), 0, 0)
}

func pipeServerPID(h windows.Handle) (uint32, error) {
	var pid uint32
	r, _, err := procGetNamedPipeServerPID.Call(uintptr(h), uintptr(unsafe.Pointer(&pid)))
	if r == 0 {
		return 0, err
	}
	return pid, nil
}

type lsaUnicodeString struct {
	Length        uint16
	MaximumLength uint16
	Buffer        *uint16
}

type lsaObjectAttributes struct {
	Length                   uint32
	RootDirectory            windows.Handle
	ObjectName               *lsaUnicodeString
	Attributes               uint32
	SecurityDescriptor       uintptr
	SecurityQualityOfService uintptr
}

func lsaStatus(r uintptr) error {
	if r == 0 {
		return nil
	}
	code, _, _ := procLsaNtStatusToWinError.Call(r)
	return syscall.Errno(code)
}

// addAccountRights gives a user or group logon rights, like SeBatchLogonRight.
func addAccountRights(sid *windows.SID, rights []string) error {
	attrs := lsaObjectAttributes{}
	attrs.Length = uint32(unsafe.Sizeof(attrs))
	var policy uintptr
	if err := lsaStatus(callLsaOpen(&attrs, &policy)); err != nil {
		return err
	}
	defer procLsaClose.Call(policy)
	list := make([]lsaUnicodeString, len(rights))
	for i, r := range rights {
		u, _ := windows.UTF16FromString(r)
		list[i] = lsaUnicodeString{Length: uint16((len(u) - 1) * 2), MaximumLength: uint16(len(u) * 2), Buffer: &u[0]}
	}
	r, _, _ := procLsaAddAccountRights.Call(policy, uintptr(unsafe.Pointer(sid)), uintptr(unsafe.Pointer(&list[0])), uintptr(len(list)))
	return lsaStatus(r)
}

// removeAllAccountRights takes every right a user or group was given, so no entry for a deleted SID is left in
// the security policy.
func removeAllAccountRights(sid *windows.SID) error {
	attrs := lsaObjectAttributes{}
	attrs.Length = uint32(unsafe.Sizeof(attrs))
	var policy uintptr
	if err := lsaStatus(callLsaOpen(&attrs, &policy)); err != nil {
		return err
	}
	defer procLsaClose.Call(policy)
	// AllRights TRUE: the list is ignored and the account object is deleted.
	r, _, _ := procLsaRemoveAccountRights.Call(policy, uintptr(unsafe.Pointer(sid)), 1, 0, 0)
	return lsaStatus(r)
}

func callLsaOpen(attrs *lsaObjectAttributes, policy *uintptr) uintptr {
	r, _, _ := procLsaOpenPolicy.Call(0, uintptr(unsafe.Pointer(attrs)), policyCreateAccount|policyLookupNames, uintptr(unsafe.Pointer(policy)))
	return r
}

type shellExecuteInfo struct {
	Size          uint32
	Mask          uint32
	Hwnd          windows.Handle
	Verb          *uint16
	File          *uint16
	Parameters    *uint16
	Directory     *uint16
	Show          int32
	InstApp       windows.Handle
	IDList        uintptr
	Class         *uint16
	KeyClass      windows.Handle
	HotKey        uint32
	IconOrMonitor windows.Handle
	Process       windows.Handle
}

const (
	seeMaskNoCloseProcess = 0x00000040
	seeMaskNoAsync        = 0x00000100
	seeMaskFlagNoUI       = 0x00000400
	swHide                = 0
)

// runElevated starts file with Windows' own elevation prompt and returns the process to wait on.
func runElevated(file, params string) (windows.Handle, error) {
	info := shellExecuteInfo{Mask: seeMaskNoCloseProcess | seeMaskNoAsync, Verb: utf16("runas"), File: utf16(file),
		Parameters: utf16(params), Show: swHide}
	info.Size = uint32(unsafe.Sizeof(info))
	r, _, err := procShellExecuteExW.Call(uintptr(unsafe.Pointer(&info)))
	if r == 0 {
		return 0, err
	}
	return info.Process, nil
}

// netUserComment is a local user's comment.
func netUserComment(name string) (string, error) {
	var buf *byte
	if err := windows.NetUserGetInfo(nil, utf16(name), 10, &buf); err != nil {
		return "", err
	}
	defer windows.NetApiBufferFree(buf)
	info := (*windows.UserInfo10)(unsafe.Pointer(buf))
	return windows.UTF16PtrToString(info.Comment), nil
}
