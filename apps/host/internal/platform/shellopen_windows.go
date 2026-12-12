//go:build windows

package platform

import (
	"syscall"
	"unsafe"
)

var (
	shell32       = syscall.NewLazyDLL("shell32.dll")
	shellExecuteW = shell32.NewProc("ShellExecuteW")
)

// swShowNormal is SW_SHOWNORMAL: the browser comes up as a normal window.
const swShowNormal = 1

// shellOpen opens a URL the way Windows apps do (ShellExecuteW, verb "open"): the default browser
// gets it. Unlike explorer.exe, it says whether it worked (a result above 32).
func shellOpen(url string) bool {
	if shellExecuteW.Find() != nil {
		return false
	}
	verb, err := syscall.UTF16PtrFromString("open")
	if err != nil {
		return false
	}
	file, err := syscall.UTF16PtrFromString(url)
	if err != nil {
		return false
	}
	r, _, _ := shellExecuteW.Call(0, uintptr(unsafe.Pointer(verb)), uintptr(unsafe.Pointer(file)), 0, 0, swShowNormal)
	return r > 32
}
