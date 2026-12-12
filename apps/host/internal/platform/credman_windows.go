//go:build windows

package platform

import (
	"errors"
	"syscall"
	"unsafe"

	"majhi/host/internal/protocol"
)

// Windows Credential Manager through advapi32: each item is a generic credential for this user,
// named `<service>/<account>`, that stays across sign-ins. The secret is the credential's blob, as
// UTF-8. Nothing is put in an error or the log.

var (
	advapi32   = syscall.NewLazyDLL("advapi32.dll")
	credWriteW = advapi32.NewProc("CredWriteW")
	credReadW  = advapi32.NewProc("CredReadW")
	credDelete = advapi32.NewProc("CredDeleteW")
	credFree   = advapi32.NewProc("CredFree")
)

const (
	credTypeGeneric         = 1
	credPersistLocalMachine = 2
	errorNotFound           = syscall.Errno(1168)
	// credBlobMax is the largest blob a generic credential holds.
	credBlobMax = 5 * 512
)

// credential is CREDENTIALW.
type credential struct {
	Flags              uint32
	Type               uint32
	TargetName         *uint16
	Comment            *uint16
	LastWritten        syscall.Filetime
	CredentialBlobSize uint32
	CredentialBlob     *byte
	Persist            uint32
	AttributeCount     uint32
	Attributes         uintptr
	TargetAlias        *uint16
	UserName           *uint16
}

type credentialManager struct{}

func newCredentialManager() Keyring { return credentialManager{} }

// CredentialTarget is the item's name in Credential Manager.
func CredentialTarget(item KeyringItem) string { return item.Service + "/" + item.Account }

func (credentialManager) Check() protocol.KeyringState {
	for _, proc := range []*syscall.LazyProc{credWriteW, credReadW, credDelete, credFree} {
		if proc.Find() != nil {
			return protocol.KeyringState{Kind: protocol.KeyringNone, Reason: "Windows Credential Manager did not answer."}
		}
	}
	return protocol.KeyringState{Kind: protocol.KeyringCredentialManager}
}

func (credentialManager) Read(item KeyringItem) (string, bool, error) {
	target, err := syscall.UTF16PtrFromString(CredentialTarget(item))
	if err != nil {
		return "", false, errors.New("The keyring item's name is not valid.")
	}
	var found *credential
	ok, _, callErr := credReadW.Call(uintptr(unsafe.Pointer(target)), credTypeGeneric, 0, uintptr(unsafe.Pointer(&found)))
	if ok == 0 {
		if errors.Is(callErr, errorNotFound) {
			return "", false, nil
		}
		return "", false, errors.New("Windows Credential Manager did not answer.")
	}
	defer credFree.Call(uintptr(unsafe.Pointer(found)))
	if found.CredentialBlobSize == 0 || found.CredentialBlob == nil {
		return "", true, nil
	}
	blob := unsafe.Slice(found.CredentialBlob, found.CredentialBlobSize)
	return string(blob), true, nil
}

func (k credentialManager) Write(item KeyringItem, secret string) error {
	if len(secret) > credBlobMax {
		return errors.New("The secret is too long for Windows Credential Manager.")
	}
	target, err := syscall.UTF16PtrFromString(CredentialTarget(item))
	if err != nil {
		return errors.New("The keyring item's name is not valid.")
	}
	comment := item.Comment
	if comment == "" {
		comment = item.Label
	}
	commentPtr, _ := syscall.UTF16PtrFromString(comment)
	user, _ := syscall.UTF16PtrFromString(item.Account)
	blob := []byte(secret)
	cred := credential{
		Type:               credTypeGeneric,
		TargetName:         target,
		Comment:            commentPtr,
		CredentialBlobSize: uint32(len(blob)),
		Persist:            credPersistLocalMachine,
		UserName:           user,
	}
	if len(blob) > 0 {
		cred.CredentialBlob = &blob[0]
	}
	ok, _, _ := credWriteW.Call(uintptr(unsafe.Pointer(&cred)), 0)
	clear(blob)
	if ok == 0 {
		return errors.New("Windows Credential Manager did not save the secret.")
	}
	back, found, err := k.Read(item)
	if err != nil || !found || back != secret {
		return errors.New("Windows Credential Manager did not keep the secret.")
	}
	return nil
}

func (credentialManager) Remove(item KeyringItem) error {
	target, err := syscall.UTF16PtrFromString(CredentialTarget(item))
	if err != nil {
		return errors.New("The keyring item's name is not valid.")
	}
	ok, _, callErr := credDelete.Call(uintptr(unsafe.Pointer(target)), credTypeGeneric, 0)
	if ok == 0 && !errors.Is(callErr, errorNotFound) {
		return errors.New("Windows Credential Manager did not remove the secret.")
	}
	return nil
}
