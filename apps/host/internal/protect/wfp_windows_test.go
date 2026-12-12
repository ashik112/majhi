//go:build windows

package protect

import (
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
