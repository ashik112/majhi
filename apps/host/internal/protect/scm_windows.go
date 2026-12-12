//go:build windows

package protect

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

// The service as Windows' service manager sees it: stopping it for certain, and checking what is left.

// installedExe is the service's copy of the helper.
func installedExe() string { return filepath.Join(InstallDir(), "majhi-host.exe") }

// imagePath is the full path of a process's program.
func imagePath(h windows.Handle) (string, error) {
	buf := make([]uint16, 32768)
	n := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(h, 0, &buf[0], &n); err != nil {
		return "", err
	}
	return windows.UTF16ToString(buf[:n]), nil
}

// endServiceProcess ends the process pid when it runs majhi's installed helper, and nothing else.
func endServiceProcess(pid uint32) error {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.PROCESS_TERMINATE|windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return fmt.Errorf("cannot open the service's process %d: %w", pid, err)
	}
	defer windows.CloseHandle(h)
	path, err := imagePath(h)
	if err != nil {
		return err
	}
	if !strings.EqualFold(filepath.Clean(path), filepath.Clean(installedExe())) {
		return fmt.Errorf("process %d is %s, not majhi's service: left alone", pid, path)
	}
	if err := windows.TerminateProcess(h, 1); err != nil {
		return err
	}
	if ev, _ := windows.WaitForSingleObject(h, 10000); ev != windows.WAIT_OBJECT_0 {
		return fmt.Errorf("process %d did not end", pid)
	}
	return nil
}

func waitState(s *mgr.Service, want svc.State, d time.Duration) (svc.Status, bool) {
	deadline := time.Now().Add(d)
	for {
		st, err := s.Query()
		if err != nil || st.State == want {
			return st, true
		}
		if time.Now().After(deadline) {
			return st, false
		}
		time.Sleep(200 * time.Millisecond)
	}
}

// stopHard stops the service: it is asked, and if it has not stopped within timeout, its process is ended
// (only when it is majhi's own helper).
func stopHard(s *mgr.Service, timeout time.Duration) error {
	st, err := s.Query()
	if err != nil || st.State == svc.Stopped {
		return nil
	}
	if st.State != svc.StopPending {
		_, _ = s.Control(svc.Stop)
	}
	if st, ok := waitState(s, svc.Stopped, timeout); ok {
		return nil
	} else if st.ProcessId != 0 {
		if err := endServiceProcess(st.ProcessId); err != nil {
			return err
		}
	}
	if _, ok := waitState(s, svc.Stopped, 10*time.Second); !ok {
		return errors.New("the service did not stop")
	}
	return nil
}

// stopService stops the service, ending it when it does not answer.
func stopService(s *mgr.Service) {
	_ = stopHard(s, 10*time.Second)
}

// waitDeleted waits until the service is gone from the service manager (a service marked for delete goes once
// its process has ended and no handle to it is open).
func waitDeleted(m *mgr.Mgr, d time.Duration) bool {
	deadline := time.Now().Add(d)
	for {
		s, err := m.OpenService(ServiceName)
		if err != nil {
			return errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST)
		}
		s.Close()
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(250 * time.Millisecond)
	}
}

// wfpProviderLeft reports whether majhi's filter provider is still in the filter engine.
func wfpProviderLeft() bool {
	e, err := openWFP(false)
	if err != nil {
		return false
	}
	defer e.Close()
	key := wfpProvider
	var out uintptr
	r, _, _ := procFwpmProviderGetByKey0.Call(e.h, uintptr(unsafe.Pointer(&key)), uintptr(unsafe.Pointer(&out)))
	if r == 0 {
		_, _, _ = procFwpmFreeMemory0.Call(uintptr(unsafe.Pointer(&out)))
		return true
	}
	return false
}

// leftovers lists what is still on the computer of what majhi set up, after an uninstall. before is the
// service's state as it was before the uninstall.
func leftovers(m *mgr.Mgr, before *state) []string {
	var out []string
	if s, err := m.OpenService(ServiceName); err == nil {
		s.Close()
		out = append(out, "the service "+ServiceName)
	}
	for _, p := range []string{InstallDir(), StateDir()} {
		if _, err := os.Stat(p); err == nil {
			out = append(out, p)
		}
	}
	if _, _, _, err := windows.LookupSID("", GroupName); err == nil {
		out = append(out, "the group "+GroupName)
	}
	if wfpProviderLeft() {
		out = append(out, "majhi's network filters")
	}
	if before == nil {
		return out
	}
	sids := map[string]bool{}
	var folders []string
	for _, ws := range before.Workspaces {
		sids[strings.ToUpper(ws.SID)] = true
		folders = append(folders, ws.Folders...)
		if _, _, _, err := windows.LookupSID("", ws.User); err == nil {
			out = append(out, "the Windows user "+ws.User)
		}
	}
	folders = append(append(folders, before.Denied...), before.GroupFolders...)
	// What a root passed down: checked on what is right inside each root, not on every file.
	for _, root := range before.Denied {
		if entries, err := os.ReadDir(root); err == nil {
			for _, e := range entries {
				folders = append(folders, root+`\`+e.Name())
			}
		}
	}
	if before.Group != "" {
		sids[strings.ToUpper(before.Group)] = true
	}
	seen := map[string]bool{}
	for _, f := range folders {
		if seen[strings.ToLower(f)] {
			continue
		}
		seen[strings.ToLower(f)] = true
		_, list, err := readACEs(f)
		if err != nil {
			continue
		}
		for _, a := range list {
			if sids[strings.ToUpper(a.SID)] {
				out = append(out, "an entry of majhi's on "+f)
				break
			}
		}
	}
	return out
}
