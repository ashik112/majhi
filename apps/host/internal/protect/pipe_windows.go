//go:build windows

package protect

import (
	"errors"
	"fmt"
	"io"
	"os"
	"runtime"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// The service's pipe. Handles are overlapped: a run reads and writes its connection at the same time, which a
// synchronous pipe handle would serialize.

type pipeListener struct {
	name string
	sa   *windows.SecurityAttributes

	mu      sync.Mutex
	closed  bool
	pending windows.Handle
}

func newPipe(name string, sa *windows.SecurityAttributes, first bool) (windows.Handle, error) {
	flags := uint32(windows.PIPE_ACCESS_DUPLEX | windows.FILE_FLAG_OVERLAPPED)
	if first {
		flags |= windows.FILE_FLAG_FIRST_PIPE_INSTANCE
	}
	return windows.CreateNamedPipe(utf16(name), flags,
		windows.PIPE_TYPE_BYTE|windows.PIPE_READMODE_BYTE|windows.PIPE_WAIT|windows.PIPE_REJECT_REMOTE_CLIENTS,
		windows.PIPE_UNLIMITED_INSTANCES, 64*1024, 64*1024, 0, sa)
}

// listen makes the pipe with the DACL sddl. It fails when another process already has the name.
func listen(name, sddl string) (*pipeListener, error) {
	sd, err := windows.SecurityDescriptorFromString(sddl)
	if err != nil {
		return nil, err
	}
	sa := &windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(*sa))
	h, err := newPipe(name, sa, true)
	if err != nil {
		return nil, fmt.Errorf("cannot make %s: %w", name, err)
	}
	return &pipeListener{name: name, sa: sa, pending: h}, nil
}

func (l *pipeListener) Accept() (Conn, error) {
	for {
		l.mu.Lock()
		if l.closed {
			l.mu.Unlock()
			return nil, errors.New("closed")
		}
		h := l.pending
		l.mu.Unlock()
		err := connectPipe(h)
		l.mu.Lock()
		if l.closed {
			l.mu.Unlock()
			windows.CloseHandle(h)
			return nil, errors.New("closed")
		}
		next, nerr := newPipe(l.name, l.sa, false)
		if nerr != nil {
			l.mu.Unlock()
			windows.CloseHandle(h)
			return nil, nerr
		}
		l.pending = next
		l.mu.Unlock()
		if err != nil {
			windows.CloseHandle(h)
			continue
		}
		return &pipeConn{File: os.NewFile(uintptr(h), l.name), h: h}, nil
	}
}

// connectPipe waits for a client on an overlapped pipe instance.
func connectPipe(h windows.Handle) error {
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(event)
	ov := windows.Overlapped{HEvent: event}
	err = windows.ConnectNamedPipe(h, &ov)
	if err == windows.ERROR_PIPE_CONNECTED {
		return nil
	}
	if err != windows.ERROR_IO_PENDING {
		return err
	}
	var n uint32
	return windows.GetOverlappedResult(h, &ov, &n, true)
}

func (l *pipeListener) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return nil
	}
	l.closed = true
	// Ends the wait in Accept.
	return windows.CancelIoEx(l.pending, nil)
}

type pipeConn struct {
	*os.File
	h windows.Handle
}

// AsCaller runs fn as the pipe's client, on a thread of its own that stops impersonating afterwards.
func (c *pipeConn) AsCaller(fn func() error) error {
	runtime.LockOSThread()
	if err := impersonatePipeClient(c.h); err != nil {
		runtime.UnlockOSThread()
		return fmt.Errorf("cannot act as the caller: %w", err)
	}
	result := fn()
	if err := windows.RevertToSelf(); err != nil {
		// The thread still acts as the caller: it ends with this goroutine instead of serving another.
		panic("RevertToSelf failed: " + err.Error())
	}
	runtime.UnlockOSThread()
	return result
}

const (
	securitySqosPresent   = 0x00100000
	securityImpersonation = 0x00020000
)

// selfConn is a connection whose caller is this process (the dry service's tests use none other).
type selfConn struct{ io.ReadWriteCloser }

func (selfConn) AsCaller(fn func() error) error { return fn() }

// dial opens the service's pipe. With verify, the pipe must belong to SYSTEM or the Administrators, so no
// other program that took the name while the service was down gets a run's environment.
func dial(name string, verify bool) (io.ReadWriteCloser, error) {
	var h windows.Handle
	var err error
	for try := 0; try < 50; try++ {
		h, err = windows.CreateFile(utf16(name), windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil,
			windows.OPEN_EXISTING, windows.FILE_FLAG_OVERLAPPED|securitySqosPresent|securityImpersonation, 0)
		if err != windows.ERROR_PIPE_BUSY {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if err != nil {
		if err == windows.ERROR_FILE_NOT_FOUND {
			return nil, ErrOff
		}
		return nil, err
	}
	if verify {
		if err := checkPipeOwner(h); err != nil {
			windows.CloseHandle(h)
			return nil, err
		}
	}
	return os.NewFile(uintptr(h), name), nil
}

func checkPipeOwner(h windows.Handle) error {
	sd, err := windows.GetSecurityInfo(h, windows.SE_KERNEL_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return fmt.Errorf("cannot read who owns the service's pipe: %w", err)
	}
	owner, _, err := sd.Owner()
	if err != nil || owner == nil {
		return errors.New("the service's pipe has no owner")
	}
	if owner.IsWellKnown(windows.WinLocalSystemSid) || owner.IsWellKnown(windows.WinBuiltinAdministratorsSid) {
		return nil
	}
	return errors.New("the service's pipe is not majhi's: another program holds its name")
}
