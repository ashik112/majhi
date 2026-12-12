//go:build windows

package protect

import (
	"encoding/binary"
	"fmt"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
)

// The Windows Filtering Platform part of the service: filters in a dynamic session the service holds, so they
// exist exactly while the service runs, and so do the runs they cover (the service's jobs end with it). They sit
// in majhi's own sublayer, weighted above everything, so no permit of Windows Firewall (it lets all loopback
// through) overrides their block.

var (
	fwpuclnt                     = windows.NewLazySystemDLL("fwpuclnt.dll")
	procFwpmEngineOpen0          = fwpuclnt.NewProc("FwpmEngineOpen0")
	procFwpmEngineClose0         = fwpuclnt.NewProc("FwpmEngineClose0")
	procFwpmTransactionBegin0    = fwpuclnt.NewProc("FwpmTransactionBegin0")
	procFwpmTransactionCommit0   = fwpuclnt.NewProc("FwpmTransactionCommit0")
	procFwpmTransactionAbort0    = fwpuclnt.NewProc("FwpmTransactionAbort0")
	procFwpmProviderAdd0         = fwpuclnt.NewProc("FwpmProviderAdd0")
	procFwpmProviderDeleteByKey0 = fwpuclnt.NewProc("FwpmProviderDeleteByKey0")
	procFwpmSubLayerAdd0         = fwpuclnt.NewProc("FwpmSubLayerAdd0")
	procFwpmSubLayerDeleteByKey0 = fwpuclnt.NewProc("FwpmSubLayerDeleteByKey0")
	procFwpmFilterAdd0           = fwpuclnt.NewProc("FwpmFilterAdd0")
	procFwpmFilterDeleteByKey0   = fwpuclnt.NewProc("FwpmFilterDeleteByKey0")
	procFwpmLayerGetByKey0       = fwpuclnt.NewProc("FwpmLayerGetByKey0")
	procFwpmFreeMemory0          = fwpuclnt.NewProc("FwpmFreeMemory0")
	procFwpmProviderGetByKey0    = fwpuclnt.NewProc("FwpmProviderGetByKey0")
	procFwpmSubLayerGetByKey0    = fwpuclnt.NewProc("FwpmSubLayerGetByKey0")
)

func guid(d1 uint32, d2, d3 uint16, d4 ...byte) windows.GUID {
	g := windows.GUID{Data1: d1, Data2: d2, Data3: d3}
	copy(g.Data4[:], d4)
	return g
}

// Windows' own keys (fwpmu.h).
var (
	layerConnectV4      = guid(0xc38d57d1, 0x05a7, 0x4c33, 0x90, 0x4f, 0x7f, 0xbc, 0xee, 0xe6, 0x0e, 0x82)
	layerConnectV6      = guid(0x4a72393b, 0x319f, 0x44bc, 0x84, 0xc3, 0xba, 0x54, 0xdc, 0xb3, 0xb6, 0xb4)
	conditionUserID     = guid(0xaf043a0a, 0xb34d, 0x4f86, 0x97, 0x9c, 0xc9, 0x03, 0x71, 0xaf, 0x6e, 0x66)
	conditionRemoteAddr = guid(0xb235ae9a, 0x1d64, 0x49b8, 0xa4, 0x4c, 0x5f, 0xf3, 0xd9, 0x09, 0x50, 0x45)
	conditionRemotePort = guid(0xc35a604d, 0xd22b, 0x4e1a, 0x91, 0xb4, 0x68, 0xf6, 0x74, 0xee, 0x67, 0x4b)
	conditionProtocol   = guid(0x3971ef2b, 0x623e, 0x4f9a, 0x8c, 0xb1, 0x6e, 0x79, 0xb8, 0x06, 0xb9, 0xa7)
)

// majhi's own keys. The filters' keys are the first of the range plus their index.
var (
	wfpProvider = guid(0x6d616a68, 0x6970, 0x4e01, 0x80, 0x00, 0x6d, 0x61, 0x6a, 0x68, 0x69, 0x00)
	wfpSublayer = guid(0x6d616a68, 0x6970, 0x4e02, 0x80, 0x00, 0x6d, 0x61, 0x6a, 0x68, 0x69, 0x00)
)

const maxWFPFilters = 8

func filterKey(i int) windows.GUID {
	return guid(0x6d616a68, 0x6970, 0x4e10+uint16(i), 0x80, 0x00, 0x6d, 0x61, 0x6a, 0x68, 0x69, 0x00)
}

const (
	rpcAuthnWinNT         = 10
	sessionFlagDynamic    = 0x1
	fwpUint8              = 1
	fwpUint16             = 2
	fwpSecurityDescriptor = 14
	fwpV4AddrMask         = 0x100
	fwpV6AddrMask         = 0x101
	fwpMatchEqual         = 0
	fwpActionBlock        = 0x1001
	fwpActionPermit       = 0x1002
	fwpErrAlreadyExists   = 0x80320009
)

// The structures, laid out as on 64-bit Windows (fwptypes.h, fwpmtypes.h). wfp_windows_test.go checks sizes.

type fwpByteBlob struct {
	Size uint32
	Data *byte
}

type fwpValue struct {
	Type  uint32
	Value uintptr // the union: a small number in place, or a pointer
}

type fwpDisplayData struct {
	Name        *uint16
	Description *uint16
}

type fwpFilterCondition struct {
	FieldKey  windows.GUID
	MatchType uint32
	Value     fwpValue
}

type fwpAction struct {
	Type       uint32
	FilterType windows.GUID
}

type fwpFilter struct {
	FilterKey           windows.GUID
	DisplayData         fwpDisplayData
	Flags               uint32
	ProviderKey         *windows.GUID
	ProviderData        fwpByteBlob
	LayerKey            windows.GUID
	SubLayerKey         windows.GUID
	Weight              fwpValue
	NumFilterConditions uint32
	FilterCondition     *fwpFilterCondition
	Action              fwpAction
	ProviderContext     [2]uint64
	Reserved            *windows.GUID
	FilterID            uint64
	EffectiveWeight     fwpValue
}

type fwpSublayer struct {
	SubLayerKey  windows.GUID
	DisplayData  fwpDisplayData
	Flags        uint32
	ProviderKey  *windows.GUID
	ProviderData fwpByteBlob
	Weight       uint16
}

type fwpProvider struct {
	ProviderKey  windows.GUID
	DisplayData  fwpDisplayData
	Flags        uint32
	ProviderData fwpByteBlob
	ServiceName  *uint16
}

type fwpSession struct {
	SessionKey           windows.GUID
	DisplayData          fwpDisplayData
	Flags                uint32
	TxnWaitTimeoutInMSec uint32
	ProcessID            uint32
	SID                  *windows.SID
	Username             *uint16
	KernelMode           int32
}

type fwpV4AddrAndMask struct {
	Addr uint32
	Mask uint32
}

type fwpV6AddrAndMask struct {
	Addr         [16]byte
	PrefixLength uint8
}

func wfpErr(what string, r uintptr) error {
	if r == 0 {
		return nil
	}
	return fmt.Errorf("%s: WFP error 0x%08X", what, uint32(r))
}

// wfpEngine is an open session with the filter engine.
type wfpEngine struct{ h uintptr }

func openWFP(dynamic bool) (*wfpEngine, error) {
	session := fwpSession{}
	if dynamic {
		session.Flags = sessionFlagDynamic
	}
	var h uintptr
	r, _, _ := procFwpmEngineOpen0.Call(0, rpcAuthnWinNT, 0, uintptr(unsafe.Pointer(&session)), uintptr(unsafe.Pointer(&h)))
	if err := wfpErr("cannot open the filter engine", r); err != nil {
		return nil, err
	}
	return &wfpEngine{h: h}, nil
}

func (e *wfpEngine) Close() {
	if e != nil && e.h != 0 {
		_, _, _ = procFwpmEngineClose0.Call(e.h)
		e.h = 0
	}
}

func ignoreExists(r uintptr) uintptr {
	if uint32(r) == fwpErrAlreadyExists {
		return 0
	}
	return r
}

func ignoreMissing(r uintptr) uintptr {
	// FWP_E_*_NOT_FOUND are 0x80320001 to 0x80320008.
	if uint32(r) >= 0x80320001 && uint32(r) <= 0x80320008 {
		return 0
	}
	return r
}

// setFilters replaces the service's filters for the group with NetFilters(port), all or nothing.
func (e *wfpEngine) setFilters(groupSID string, port int) error {
	sddl, err := GroupMatchSDDL(groupSID)
	if err != nil {
		return err
	}
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return err
	}
	sdBlob := fwpByteBlob{Size: sd.Length(), Data: (*byte)(unsafe.Pointer(sd))}
	if r, _, _ := procFwpmTransactionBegin0.Call(e.h, 0); r != 0 {
		return wfpErr("cannot start a filter change", r)
	}
	committed := false
	defer func() {
		if !committed {
			_, _, _ = procFwpmTransactionAbort0.Call(e.h)
		}
	}()
	provider := fwpProvider{ProviderKey: wfpProvider, DisplayData: fwpDisplayData{Name: utf16("majhi client protection")}}
	r, _, _ := procFwpmProviderAdd0.Call(e.h, uintptr(unsafe.Pointer(&provider)), 0)
	if err := wfpErr("cannot add majhi's filter provider", ignoreExists(r)); err != nil {
		return err
	}
	providerKey := wfpProvider
	sublayer := fwpSublayer{SubLayerKey: wfpSublayer, DisplayData: fwpDisplayData{Name: utf16("majhi client workspaces")},
		ProviderKey: &providerKey, Weight: 0xFFFF}
	r, _, _ = procFwpmSubLayerAdd0.Call(e.h, uintptr(unsafe.Pointer(&sublayer)), 0)
	if err := wfpErr("cannot add majhi's filter sublayer", ignoreExists(r)); err != nil {
		return err
	}
	for i := 0; i < maxWFPFilters; i++ {
		key := filterKey(i)
		r, _, _ := procFwpmFilterDeleteByKey0.Call(e.h, uintptr(unsafe.Pointer(&key)))
		if err := wfpErr("cannot remove an old filter", ignoreMissing(r)); err != nil {
			return err
		}
	}
	// Everything a filter points to stays alive until the transaction is committed.
	var keep []any
	for i, f := range NetFilters(port) {
		conditions := []fwpFilterCondition{{FieldKey: conditionUserID, MatchType: fwpMatchEqual,
			Value: fwpValue{Type: fwpSecurityDescriptor, Value: uintptr(unsafe.Pointer(&sdBlob))}}}
		for _, n := range f.Nets {
			if f.V6 {
				m := &fwpV6AddrAndMask{Addr: n.Addr().As16(), PrefixLength: uint8(n.Bits())}
				keep = append(keep, m)
				conditions = append(conditions, fwpFilterCondition{FieldKey: conditionRemoteAddr, MatchType: fwpMatchEqual,
					Value: fwpValue{Type: fwpV6AddrMask, Value: uintptr(unsafe.Pointer(m))}})
			} else {
				a := n.Addr().As4()
				m := &fwpV4AddrAndMask{Addr: binary.BigEndian.Uint32(a[:]), Mask: ^uint32(0) << (32 - n.Bits())}
				if n.Bits() == 0 {
					m.Mask = 0
				}
				keep = append(keep, m)
				conditions = append(conditions, fwpFilterCondition{FieldKey: conditionRemoteAddr, MatchType: fwpMatchEqual,
					Value: fwpValue{Type: fwpV4AddrMask, Value: uintptr(unsafe.Pointer(m))}})
			}
		}
		if f.TCPPort != 0 {
			conditions = append(conditions,
				fwpFilterCondition{FieldKey: conditionProtocol, MatchType: fwpMatchEqual, Value: fwpValue{Type: fwpUint8, Value: 6}},
				fwpFilterCondition{FieldKey: conditionRemotePort, MatchType: fwpMatchEqual, Value: fwpValue{Type: fwpUint16, Value: uintptr(f.TCPPort)}})
		}
		keep = append(keep, conditions)
		layer := layerConnectV4
		if f.V6 {
			layer = layerConnectV6
		}
		action := uint32(fwpActionBlock)
		if f.Permit {
			action = fwpActionPermit
		}
		filter := fwpFilter{
			FilterKey:           filterKey(i),
			DisplayData:         fwpDisplayData{Name: utf16(f.Name)},
			ProviderKey:         &providerKey,
			LayerKey:            layer,
			SubLayerKey:         wfpSublayer,
			Weight:              fwpValue{Type: fwpUint8, Value: uintptr(f.Weight)},
			NumFilterConditions: uint32(len(conditions)),
			FilterCondition:     &conditions[0],
			Action:              fwpAction{Type: action},
		}
		var id uint64
		r, _, _ := procFwpmFilterAdd0.Call(e.h, uintptr(unsafe.Pointer(&filter)), 0, uintptr(unsafe.Pointer(&id)))
		if err := wfpErr("cannot add the filter \""+f.Name+"\"", r); err != nil {
			return err
		}
	}
	if r, _, _ := procFwpmTransactionCommit0.Call(e.h); r != 0 {
		return wfpErr("cannot save the filters", r)
	}
	committed = true
	runtime.KeepAlive(keep)
	runtime.KeepAlive(sd)
	return nil
}

// removeWFP takes away whatever majhi left in the filter engine (on uninstall: a dynamic session's go anyway).
func removeWFP() error {
	e, err := openWFP(false)
	if err != nil {
		return err
	}
	defer e.Close()
	for i := 0; i < maxWFPFilters; i++ {
		key := filterKey(i)
		_, _, _ = procFwpmFilterDeleteByKey0.Call(e.h, uintptr(unsafe.Pointer(&key)))
	}
	sublayer, provider := wfpSublayer, wfpProvider
	_, _, _ = procFwpmSubLayerDeleteByKey0.Call(e.h, uintptr(unsafe.Pointer(&sublayer)))
	_, _, _ = procFwpmProviderDeleteByKey0.Call(e.h, uintptr(unsafe.Pointer(&provider)))
	return nil
}

// fwpLayer is the start of FWPM_LAYER0, enough to read a layer's fields.
type fwpLayer struct {
	LayerKey    windows.GUID
	DisplayData fwpDisplayData
	Flags       uint32
	NumFields   uint32
	Field       *fwpField
}

type fwpField struct {
	FieldKey *windows.GUID
	Type     uint32
	DataType uint32
}

// layerFields lists the condition fields a layer has (any user may read layers): tests check the keys above.
func (e *wfpEngine) layerFields(layer windows.GUID) ([]windows.GUID, error) {
	var out *fwpLayer
	r, _, _ := procFwpmLayerGetByKey0.Call(e.h, uintptr(unsafe.Pointer(&layer)), uintptr(unsafe.Pointer(&out)))
	if err := wfpErr("cannot read the layer", r); err != nil {
		return nil, err
	}
	defer procFwpmFreeMemory0.Call(uintptr(unsafe.Pointer(&out)))
	fields := unsafe.Slice(out.Field, out.NumFields)
	keys := make([]windows.GUID, len(fields))
	for i, f := range fields {
		keys[i] = *f.FieldKey
	}
	return keys, nil
}
