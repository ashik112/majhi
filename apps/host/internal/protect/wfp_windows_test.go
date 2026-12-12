//go:build windows

package protect

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

// The structures handed to fwpuclnt.dll must match Windows' own layout (64-bit sizes from the SDK headers).
func TestWFPLayout(t *testing.T) {
	if unsafe.Sizeof(uintptr(0)) != 8 {
		t.Skip("64-bit only")
	}
	sizes := map[string][2]uintptr{
		"FWPM_FILTER0":           {unsafe.Sizeof(fwpFilter{}), 200},
		"FWPM_SUBLAYER0":         {unsafe.Sizeof(fwpSublayer{}), 72},
		"FWPM_PROVIDER0":         {unsafe.Sizeof(fwpProvider{}), 64},
		"FWPM_SESSION0":          {unsafe.Sizeof(fwpSession{}), 72},
		"FWPM_FILTER_CONDITION0": {unsafe.Sizeof(fwpFilterCondition{}), 40},
		"FWP_VALUE0":             {unsafe.Sizeof(fwpValue{}), 16},
		"FWP_V6_ADDR_AND_MASK":   {unsafe.Sizeof(fwpV6AddrAndMask{}), 17},
	}
	for name, s := range sizes {
		if s[0] != s[1] {
			t.Errorf("%s: %d bytes, want %d", name, s[0], s[1])
		}
	}
	if off := unsafe.Offsetof(fwpFilter{}.FilterID); off != 176 {
		t.Errorf("filterId at %d, want 176", off)
	}
}

// The layer and condition keys are typed from the SDK: the engine itself says the connect layers have them.
// Reading layers needs no administrator.
func TestWFPKeys(t *testing.T) {
	e, err := openWFP(true)
	if err != nil {
		t.Skip("no filter engine here: ", err)
	}
	defer e.Close()
	for name, layer := range map[string]windows.GUID{"connect v4": layerConnectV4, "connect v6": layerConnectV6} {
		fields, err := e.layerFields(layer)
		if err != nil && strings.HasSuffix(err.Error(), "0x00000005") {
			t.Skip("reading layers needs an administrator here")
		}
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		for cname, want := range map[string]windows.GUID{"user id": conditionUserID, "remote address": conditionRemoteAddr,
			"remote port": conditionRemotePort, "protocol": conditionProtocol} {
			found := false
			for _, f := range fields {
				if f == want {
					found = true
				}
			}
			if !found {
				t.Errorf("%s has no %s field: the key is wrong", name, cname)
			}
		}
	}
}

// lockRoot on a folder in the working folder (the test is run from a scratch folder): the folder and what is
// inside get only the wanted entries, and a second lock changes nothing.
func TestLockRoot(t *testing.T) {
	if os.Getenv("MAJHI_LOCK_TEST") == "" {
		t.Skip("set MAJHI_LOCK_TEST=1 and run from a scratch folder")
	}
	wd, _ := os.Getwd()
	root := filepath.Join(wd, "locktest")
	_ = os.RemoveAll(root)
	if err := os.MkdirAll(filepath.Join(root, "acme", "api"), 0o755); err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(root)
	if err := os.WriteFile(filepath.Join(root, "acme", "api", "x.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	owner, err := currentSID()
	if err != nil {
		t.Fatal(err)
	}
	user := "S-1-5-32-545" // stands in for a workspace user
	isWS := func(sid string) bool { return sid == user }
	if err := lockRoot(root, owner, user, isWS); err != nil {
		t.Fatal(err)
	}
	protected, current, err := entries(root)
	if err != nil || !LockedAsWanted(protected, current, RootACEs(owner, user), isWS) {
		t.Fatal("not locked", protected, current, err)
	}
	// A file deep inside inherits only the locked root's entries.
	_, inner, err := entries(filepath.Join(root, "acme", "api", "x.txt"))
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range inner {
		if e.SID != "" && e.SID != owner && e.SID != user && e.SID != sidSystem && e.SID != sidAdmins {
			t.Errorf("an entry of %s is left inside", e.SID)
		}
	}
	if err := grant(root, mustSID(t, user), MaskTraverse, false); err != nil {
		t.Fatal(err)
	}
	if err := lockRoot(root, owner, user, isWS); err != nil {
		t.Fatal(err)
	}
	// Owner only now: the user's Modify goes, its traverse entry stays.
	if err := lockRoot(root, owner, "", isWS); err != nil {
		t.Fatal(err)
	}
	_, current, _ = entries(root)
	traverse := false
	for _, e := range current {
		if e.SID == user && e.Mask == MaskModify {
			t.Fatal("the user's Modify is left")
		}
		if e.SID == user && e.Mask == MaskTraverse && !e.Inherit {
			traverse = true
		}
	}
	if !traverse {
		t.Fatal("the traverse entry went")
	}
}

func mustSID(t *testing.T, s string) *windows.SID {
	sid, err := windows.StringToSid(s)
	if err != nil {
		t.Fatal(err)
	}
	return sid
}
