//go:build windows

package platform

import (
	"os"
	"testing"

	"majhi/host/internal/protocol"
)

// Writes, reads back and removes one item in the real Credential Manager, so it runs only when
// MAJHI_CREDMAN_TEST=1.
func TestCredentialManagerKeepsASecretExactly(t *testing.T) {
	if os.Getenv("MAJHI_CREDMAN_TEST") != "1" {
		t.Skip("set MAJHI_CREDMAN_TEST=1 to use the real Credential Manager")
	}
	k := newCredentialManager()
	if got := k.Check().Kind; got != protocol.KeyringCredentialManager {
		t.Fatalf("check = %q", got)
	}
	item := KeyringItem{Label: "majhi test item", Service: "majhi test", Account: "acme-key"}
	secret := "AGE-SECRET-KEY-1ACME ü 日本"
	if err := k.Write(item, secret); err != nil {
		t.Fatal(err)
	}
	defer k.Remove(item)
	got, found, err := k.Read(item)
	if err != nil || !found || got != secret {
		t.Fatalf("read %q %v %v", got, found, err)
	}
	if err := k.Write(item, "replaced"); err != nil {
		t.Fatal(err)
	}
	if got, _, _ := k.Read(item); got != "replaced" {
		t.Fatalf("after a second write: %q", got)
	}
	if err := k.Remove(item); err != nil {
		t.Fatal(err)
	}
	if _, found, err := k.Read(item); found || err != nil {
		t.Fatalf("after remove: found=%v err=%v", found, err)
	}
	if err := k.Remove(item); err != nil {
		t.Fatalf("removing a missing item: %v", err)
	}
}
