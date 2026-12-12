//go:build windows

package protect

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Passing a folder's inheritable entries down to what is inside it, one object at a time: each object's
// access list is computed from its parent's as Windows computes it (CreatePrivateObjectSecurityEx with
// auto-inherit: the object's own entries stay, its inherited ones are made again from the parent) and written
// to that object only. Unlike SetNamedSecurityInfo, which does the whole tree in one call, this can stop at any
// object, report progress, skip objects that are already right (so a walk that was stopped resumes quickly),
// and run at background priority.

var (
	procCreatePrivateObjectSecurityEx = advapi32.NewProc("CreatePrivateObjectSecurityEx")
	procDestroyPrivateObjectSecurity  = advapi32.NewProc("DestroyPrivateObjectSecurity")
	procSetKernelObjectSecurity       = advapi32.NewProc("SetKernelObjectSecurity")
	procSetThreadPriority             = kernel32.NewProc("SetThreadPriority")
	procGetCurrentThread              = kernel32.NewProc("GetCurrentThread")
)

const (
	sefDaclAutoInherit      = 0x01
	sefAvoidPrivilegeCheck  = 0x08
	sefAvoidOwnerCheck      = 0x10
	threadModeBackgroundOn  = 0x00010000
	fileFlagOpenReparsePont = 0x00200000
)

// fileMapping is GENERIC_MAPPING for files and folders.
var fileMapping = [4]uint32{0x120089, 0x120116, 0x1200A0, 0x1F01FF}

// longPath lets a path past MAX_PATH through to the Windows calls.
func longPath(p string) string {
	if len(p) < 240 || strings.HasPrefix(p, `\\?\`) {
		return p
	}
	return `\\?\` + p
}

// walkProgress counts a walk's objects; read while it runs.
type walkProgress struct {
	Done    atomic.Int64
	Changed atomic.Int64
	Errors  atomic.Int64
	first   atomic.Value // string: the first error
}

func (p *walkProgress) fail(path string, err error) {
	p.Errors.Add(1)
	p.first.CompareAndSwap(nil, path+": "+err.Error())
}

func (p *walkProgress) FirstError() string {
	if s, ok := p.first.Load().(string); ok {
		return s
	}
	return ""
}

func openForACL(path string) (windows.Handle, error) {
	return windows.CreateFile(utf16(longPath(path)), windows.READ_CONTROL|windows.WRITE_DAC,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|fileFlagOpenReparsePont, 0)
}

// selfRelative copies a security descriptor into Go memory.
func selfRelative(sd *windows.SECURITY_DESCRIPTOR) *windows.SECURITY_DESCRIPTOR {
	n := sd.Length()
	buf := make([]byte, n)
	copy(buf, unsafe.Slice((*byte)(unsafe.Pointer(sd)), n))
	return (*windows.SECURITY_DESCRIPTOR)(unsafe.Pointer(&buf[0]))
}

func daclBytes(sd *windows.SECURITY_DESCRIPTOR) ([]byte, windows.SECURITY_DESCRIPTOR_CONTROL) {
	control, _, _ := sd.Control()
	dacl, _, err := sd.DACL()
	if err != nil || dacl == nil {
		return nil, control
	}
	return append([]byte(nil), unsafe.Slice((*byte)(unsafe.Pointer(dacl)), *(*uint16)(unsafe.Add(unsafe.Pointer(dacl), 2)))...), control
}

// inheritInto makes the object at path inherit from parent. It returns the object's descriptor after the
// change (to pass on to what it holds), whether it was written, and whether its DACL is protected (it then
// inherits nothing, and neither does anything under it).
func inheritInto(parent *windows.SECURITY_DESCRIPTOR, path string, isDir bool, token windows.Token) (*windows.SECURITY_DESCRIPTOR, bool, bool, error) {
	h, err := openForACL(path)
	if err != nil {
		return nil, false, false, err
	}
	defer windows.CloseHandle(h)
	sd, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.GROUP_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return nil, false, false, err
	}
	if control, _, _ := sd.Control(); control&windows.SE_DACL_PROTECTED != 0 {
		return sd, false, true, nil
	}
	var created *windows.SECURITY_DESCRIPTOR
	container := uintptr(0)
	if isDir {
		container = 1
	}
	r, _, cerr := procCreatePrivateObjectSecurityEx.Call(uintptr(unsafe.Pointer(parent)), uintptr(unsafe.Pointer(sd)),
		uintptr(unsafe.Pointer(&created)), 0, container, sefDaclAutoInherit|sefAvoidOwnerCheck|sefAvoidPrivilegeCheck,
		uintptr(token), uintptr(unsafe.Pointer(&fileMapping[0])))
	if r == 0 {
		return nil, false, false, fmt.Errorf("computing the inherited entries: %w", cerr)
	}
	defer procDestroyPrivateObjectSecurity.Call(uintptr(unsafe.Pointer(&created)))
	next := selfRelative(created)
	oldDACL, oldControl := daclBytes(sd)
	newDACL, newControl := daclBytes(next)
	if string(oldDACL) == string(newDACL) && oldControl&controlKept == newControl&controlKept {
		return next, false, false, nil
	}
	// The auto-inherited flag is stored only when it is asked for (as in writeFolder).
	if newControl&windows.SE_DACL_AUTO_INHERITED != 0 {
		if err := next.SetControl(windows.SE_DACL_AUTO_INHERIT_REQ, windows.SE_DACL_AUTO_INHERIT_REQ); err != nil {
			return nil, false, false, err
		}
	}
	if r, _, err := procSetKernelObjectSecurity.Call(uintptr(h), windows.DACL_SECURITY_INFORMATION, uintptr(unsafe.Pointer(next))); r == 0 {
		return nil, false, false, err
	}
	_ = next.SetControl(windows.SE_DACL_AUTO_INHERIT_REQ, 0)
	return next, true, false, nil
}

// processToken is the token CreatePrivateObjectSecurityEx asks for (owner and group come from the object).
func processToken() (windows.Token, error) {
	var t windows.Token
	err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_QUERY, &t)
	return t, err
}

// isReparse: a link or junction. Its own entries are made like any object's, but the walk does not go
// through it: what it points to is not inside the folder.
func isReparse(e os.DirEntry) bool { return e.Type()&(os.ModeSymlink|os.ModeIrregular) != 0 }

// propagate passes root's inheritable entries down to everything inside it. Objects that cannot be changed
// are counted in p and skipped. It stops, returning ctx's error, when ctx ends.
func propagate(ctx context.Context, root string, p *walkProgress) error {
	token, err := processToken()
	if err != nil {
		return err
	}
	defer token.Close()
	h, err := openForACL(root)
	if err != nil {
		return err
	}
	rootSD, err := windows.GetSecurityInfo(h, windows.SE_FILE_OBJECT,
		windows.OWNER_SECURITY_INFORMATION|windows.GROUP_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	windows.CloseHandle(h)
	if err != nil {
		return err
	}
	type dir struct {
		path string
		sd   *windows.SECURITY_DESCRIPTOR
	}
	stack := []dir{{root, selfRelative(rootSD)}}
	for len(stack) > 0 {
		d := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		entries, err := os.ReadDir(longPath(d.path))
		if err != nil {
			p.fail(d.path, err)
			continue
		}
		for _, e := range entries {
			if err := ctx.Err(); err != nil {
				return err
			}
			child := filepath.Join(d.path, e.Name())
			isDir := e.IsDir()
			if isReparse(e) {
				// A link or junction: the file system says whether it is a folder.
				if info, err := e.Info(); err == nil {
					if data, ok := info.Sys().(*syscall.Win32FileAttributeData); ok {
						isDir = data.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0
					}
				}
			}
			next, changed, protected, err := inheritInto(d.sd, child, isDir, token)
			p.Done.Add(1)
			if err != nil {
				p.fail(child, err)
				continue
			}
			if changed {
				p.Changed.Add(1)
			}
			if isDir && !protected && !isReparse(e) {
				stack = append(stack, dir{child, next})
			}
		}
	}
	return nil
}

// countObjects counts what is inside root, the same way propagate walks it.
func countObjects(ctx context.Context, root string) (int64, error) {
	var n int64
	stack := []string{root}
	for len(stack) > 0 {
		d := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		entries, err := os.ReadDir(longPath(d))
		if err != nil {
			continue
		}
		for _, e := range entries {
			if err := ctx.Err(); err != nil {
				return n, err
			}
			n++
			if e.IsDir() && !isReparse(e) {
				stack = append(stack, filepath.Join(d, e.Name()))
			}
		}
	}
	return n, nil
}

// inBackground runs fn on a thread of its own at background priority (lower disk and CPU priority), so a long
// walk leaves the owner's computer responsive. The thread ends with fn.
func inBackground(fn func()) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		runtime.LockOSThread() // never unlocked: the thread goes when this goroutine ends
		th, _, _ := procGetCurrentThread.Call()
		_, _, _ = procSetThreadPriority.Call(th, threadModeBackgroundOn)
		fn()
	}()
	<-done
}

// changeTree adds or removes entries on folder and passes the change down to everything inside it, at once
// (for a folder majhi just made, or a small one).
func changeTree(ctx context.Context, folder string, change func() error) error {
	_, before, err := readFolder(folder)
	if err != nil {
		return err
	}
	if err := change(); err != nil {
		return err
	}
	if _, after, err := readFolder(folder); err == nil && sameACEs(before, after) {
		return nil
	}
	var p walkProgress
	if err := propagate(ctx, folder, &p); err != nil {
		return err
	}
	if p.Errors.Load() > 0 {
		return errors.New("some files kept their old rights: " + p.FirstError())
	}
	return nil
}

func sameACEs(a, b []ACE) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if string(a[i].Raw) != string(b[i].Raw) {
			return false
		}
	}
	return true
}

// eta is how long the rest of a walk takes at its rate so far.
func eta(done, total int64, elapsed time.Duration) time.Duration {
	if done <= 0 || total <= done || elapsed <= 0 {
		return 0
	}
	return time.Duration(float64(elapsed) * float64(total-done) / float64(done))
}
