//go:build windows

package protect

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

// winProcess is a run's process in a job of its own: whatever it starts is in the job too, and goes when
// the run ends or is killed.
type winProcess struct {
	process windows.Handle
	job     windows.Handle
	stdin   *os.File
	stdout  *os.File
	stderr  *os.File
	// done runs once the process has ended (unloads the user's profile, closes the token).
	done func()

	mu     sync.Mutex
	closed bool
}

func (p *winProcess) Stdin() io.WriteCloser { return p.stdin }
func (p *winProcess) Stdout() io.Reader     { return p.stdout }
func (p *winProcess) Stderr() io.Reader     { return p.stderr }

func (p *winProcess) Kill() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.closed {
		_ = windows.TerminateJobObject(p.job, 1)
	}
}

func (p *winProcess) Wait() int {
	_, _ = windows.WaitForSingleObject(p.process, windows.INFINITE)
	var code uint32
	if windows.GetExitCodeProcess(p.process, &code) != nil {
		code = ExitFailed
	}
	p.mu.Lock()
	// What the run left behind goes with it, so its output pipes close.
	_ = windows.TerminateJobObject(p.job, 1)
	windows.CloseHandle(p.job)
	windows.CloseHandle(p.process)
	p.closed = true
	p.mu.Unlock()
	if p.done != nil {
		p.done()
	}
	return int(code)
}

func isFile(p string) bool {
	info, err := os.Stat(p)
	return err == nil && !info.IsDir()
}

func envBlock(env map[string]string) *uint16 {
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(a, b int) bool { return strings.ToUpper(keys[a]) < strings.ToUpper(keys[b]) })
	var block []uint16
	for _, k := range keys {
		u, _ := windows.UTF16FromString(k + "=" + env[k])
		block = append(block, u...)
	}
	block = append(block, 0)
	if len(block) == 1 {
		block = append(block, 0)
	}
	return &block[0]
}

// inheritablePipe makes a pipe whose child end is inheritable and whose own end is not.
func inheritablePipe(childReads bool) (child windows.Handle, own *os.File, err error) {
	sa := &windows.SecurityAttributes{InheritHandle: 1}
	sa.Length = uint32(unsafe.Sizeof(*sa))
	var r, w windows.Handle
	if err := windows.CreatePipe(&r, &w, sa, 0); err != nil {
		return 0, nil, err
	}
	child, mine := w, r
	if childReads {
		child, mine = r, w
	}
	if err := windows.SetHandleInformation(mine, windows.HANDLE_FLAG_INHERIT, 0); err != nil {
		windows.CloseHandle(r)
		windows.CloseHandle(w)
		return 0, nil, err
	}
	return child, os.NewFile(uintptr(mine), "run pipe"), nil
}

// startProcess starts argv with env in cwd, as the token's user (token 0: as this process's user), suspended
// until it is in its job. A batch file (npm's `.cmd` shims) runs through cmd.exe.
func startProcess(token windows.Token, argv []string, env map[string]string, cwd string, desktop string) (*winProcess, error) {
	program := ResolveProgram(argv[0], lookupEnv(env, "PATH"), lookupEnv(env, "PATHEXT"), isFile)
	if program == "" {
		return nil, fmt.Errorf("%s was not found on the run's PATH", argv[0])
	}
	app := program
	line := CommandLine(append([]string{program}, argv[1:]...))
	if IsBatch(program) {
		system, err := windows.GetSystemDirectory()
		if err != nil {
			return nil, err
		}
		app = filepath.Join(system, "cmd.exe")
		if line, err = BatchCommandLine(app, program, argv[1:]); err != nil {
			return nil, err
		}
	}
	var children [3]windows.Handle
	var own [3]*os.File
	closeAll := func() {
		for i := range children {
			if children[i] != 0 {
				windows.CloseHandle(children[i])
			}
			if own[i] != nil {
				own[i].Close()
			}
		}
	}
	for i := range children {
		var err error
		if children[i], own[i], err = inheritablePipe(i == 0); err != nil {
			closeAll()
			return nil, err
		}
	}
	attrs, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		closeAll()
		return nil, err
	}
	defer attrs.Delete()
	// Only the three pipes are inherited, never another handle of the service.
	if err := attrs.Update(windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&children[0]),
		uintptr(len(children))*unsafe.Sizeof(children[0])); err != nil {
		closeAll()
		return nil, err
	}
	si := new(windows.StartupInfoEx)
	si.Cb = uint32(unsafe.Sizeof(*si))
	si.Flags = windows.STARTF_USESTDHANDLES
	si.StdInput, si.StdOutput, si.StdErr = children[0], children[1], children[2]
	si.ProcThreadAttributeList = attrs.List()
	if token != 0 {
		si.Desktop = utf16(desktop)
	}
	var dir *uint16
	if cwd != "" {
		dir = utf16(cwd)
	}
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		closeAll()
		return nil, err
	}
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | windows.JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		windows.CloseHandle(job)
		closeAll()
		return nil, err
	}
	flags := uint32(windows.CREATE_SUSPENDED | windows.CREATE_UNICODE_ENVIRONMENT | windows.EXTENDED_STARTUPINFO_PRESENT | windows.CREATE_NO_WINDOW)
	var pi windows.ProcessInformation
	if token != 0 {
		err = windows.CreateProcessAsUser(token, utf16(app), utf16(line), nil, nil, true, flags, envBlock(env), dir, &si.StartupInfo, &pi)
	} else {
		err = windows.CreateProcess(utf16(app), utf16(line), nil, nil, true, flags, envBlock(env), dir, &si.StartupInfo, &pi)
	}
	for i := range children {
		windows.CloseHandle(children[i])
		children[i] = 0
	}
	if err != nil {
		windows.CloseHandle(job)
		closeAll()
		return nil, fmt.Errorf("cannot start %s: %w", program, err)
	}
	if err := windows.AssignProcessToJobObject(job, pi.Process); err != nil {
		_ = windows.TerminateProcess(pi.Process, 1)
		windows.CloseHandle(pi.Thread)
		windows.CloseHandle(pi.Process)
		windows.CloseHandle(job)
		closeAll()
		return nil, errors.New("cannot put the run in its job: " + err.Error())
	}
	_, _ = windows.ResumeThread(pi.Thread)
	windows.CloseHandle(pi.Thread)
	return &winProcess{process: pi.Process, job: job, stdin: own[0], stdout: own[1], stderr: own[2]}, nil
}
