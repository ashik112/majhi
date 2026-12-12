//go:build !windows

package platform

import (
	"errors"

	"majhi/host/internal/protocol"
)

// Windows Credential Manager exists only on Windows. Elsewhere the Windows platform builds (for
// tests) with a keyring that never answers.

const noCredentialManager = "Windows Credential Manager is only on Windows."

type credentialManager struct{}

func newCredentialManager() Keyring { return credentialManager{} }

func (credentialManager) Check() protocol.KeyringState {
	return protocol.KeyringState{Kind: protocol.KeyringNone, Reason: noCredentialManager}
}

func (credentialManager) Read(KeyringItem) (string, bool, error) {
	return "", false, errors.New(noCredentialManager)
}

func (credentialManager) Write(KeyringItem, string) error { return errors.New(noCredentialManager) }
func (credentialManager) Remove(KeyringItem) error        { return errors.New(noCredentialManager) }
