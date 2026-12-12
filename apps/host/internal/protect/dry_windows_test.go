//go:build windows

package protect

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

// The dry service on a real named pipe, with runs as the current user: the pipe, the relay, batch files,
// exit codes and kills, end to end, without an administrator.

func startDry(t *testing.T) (string, *Server) {
	t.Helper()
	pipe := `\\.\pipe\majhi-protect-test-` + strconv.Itoa(os.Getpid()) + "-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	owner, err := currentSID()
	if err != nil {
		t.Fatal(err)
	}
	sddl, _ := PipeSDDL(owner)
	l, err := listen(pipe, sddl)
	if err != nil {
		t.Fatal(err)
	}
	home, _ := os.UserHomeDir()
	windir, _ := windows.GetWindowsDirectory()
	s := &Server{Backend: &dryBackend{machine: Machine{Profile: home, Never: []string{windir}}, log: func(string) {}}}
	go func() { _ = s.Serve(l) }()
	t.Cleanup(func() { _ = l.Close() })
	return pipe, s
}

func runDryCase(pipe string, stdin string, env map[string]string, flags []string, argv ...string) (int, string, string) {
	var out, errOut bytes.Buffer
	args := append([]string{"--dry", "--pipe", pipe, "--workspace", "acme"}, flags...)
	args = append(append(args, "--"), argv...)
	code := sandboxRun(args, env, strings.NewReader(stdin), &out, &errOut)
	return code, out.String(), errOut.String()
}

func TestDryRunRelaysOutputAndExitCode(t *testing.T) {
	pipe, _ := startDry(t)
	code, out, errOut := runDryCase(pipe, "", environ(), nil, "cmd.exe", "/d", "/c", "echo hi& echo oops 1>&2& exit 7")
	if code != 7 || strings.TrimSpace(out) != "hi" || !strings.Contains(errOut, "oops") {
		t.Fatalf("code %d out %q err %q", code, out, errOut)
	}
}

func TestDryRunRelaysStdin(t *testing.T) {
	pipe, _ := startDry(t)
	code, out, errOut := runDryCase(pipe, "globex\r\nacme\r\n", environ(), nil, "sort")
	if code != 0 || strings.Fields(out)[0] != "acme" || strings.Fields(out)[1] != "globex" {
		t.Fatalf("code %d out %q err %q", code, out, errOut)
	}
}

func TestDryRunGetsOnlyItsOwnEnvironment(t *testing.T) {
	pipe, _ := startDry(t)
	env := map[string]string{"PATH": os.Getenv("PATH"), "SystemRoot": os.Getenv("SystemRoot"), "MAJHI_TEST_VALUE": "acme-value"}
	code, out, _ := runDryCase(pipe, "", env, nil, "cmd.exe", "/d", "/c", "echo %MAJHI_TEST_VALUE%;%USERPROFILE%")
	if code != 0 || strings.TrimSpace(out) != "acme-value;%USERPROFILE%" {
		t.Fatalf("code %d out %q", code, out)
	}
}

func TestDryRunStartsBatchFiles(t *testing.T) {
	pipe, _ := startDry(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "acme-tool.cmd"), []byte("@echo tool %1 %2\r\n@exit /b 4\r\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	env := environ()
	env["PATH"] = dir + ";" + env["PATH"]
	code, out, errOut := runDryCase(pipe, "", env, nil, "acme-tool", "a & b", `C:\dir\`)
	if code != 4 || strings.TrimSpace(out) != `tool "a & b" "C:\dir\\"` {
		t.Fatalf("code %d out %q err %q", code, out, errOut)
	}
}

func TestDryRunRefusesAWholeDrive(t *testing.T) {
	pipe, _ := startDry(t)
	code, _, errOut := runDryCase(pipe, "", environ(), []string{"--write", `D:\`}, "cmd.exe", "/c", "exit 0")
	if code != ExitFailed || !strings.Contains(errOut, "whole drive") {
		t.Fatalf("code %d err %q", code, errOut)
	}
}

func TestNoServiceMeansProtectionIsOff(t *testing.T) {
	code, _, errOut := runDryCase(`\\.\pipe\majhi-protect-test-nobody`, "", environ(), nil, "cmd.exe", "/c", "exit 0")
	if code != ExitOff || !strings.HasPrefix(errOut, OffMarker) {
		t.Fatalf("code %d err %q", code, errOut)
	}
}

func pings(t *testing.T) int {
	out, err := exec.Command("tasklist", "/fi", "imagename eq PING.EXE", "/fo", "csv", "/nh").Output()
	if err != nil {
		t.Fatal(err)
	}
	return strings.Count(strings.ToUpper(string(out)), `"PING.EXE"`)
}

func TestClosingTheClientKillsTheRunAndWhatItStarted(t *testing.T) {
	pipe, s := startDry(t)
	before := pings(t)
	conn, err := dial(pipe, false)
	if err != nil {
		t.Fatal(err)
	}
	// cmd starts one ping in the background and waits on another: both are in the run's job.
	_, _, err = StartRelay(conn, Request{Op: "run", Workspace: "acme", Env: environ(),
		Argv: []string{"cmd.exe", "/d", "/c", "start /b ping -n 60 127.0.0.1 >nul & ping -n 60 127.0.0.1 >nul"}})
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for pings(t) < before+2 && time.Now().Before(deadline) {
		time.Sleep(100 * time.Millisecond)
	}
	if pings(t) < before+2 {
		t.Fatal("the run's pings did not start")
	}
	conn.Close()
	deadline = time.Now().Add(5 * time.Second)
	for pings(t) > before && time.Now().Before(deadline) {
		time.Sleep(100 * time.Millisecond)
	}
	if n := pings(t); n > before {
		t.Fatalf("%d pings outlived their run", n-before)
	}
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		s.mu.Lock()
		left := len(s.runs)
		s.mu.Unlock()
		if left == 0 {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("the service still lists the run")
}

func TestStatusOverThePipe(t *testing.T) {
	pipe, _ := startDry(t)
	_, _, _ = runDryCase(pipe, "", environ(), nil, "cmd.exe", "/c", "exit 0")
	st := status(pipe, false)
	if !st.Running || !st.Dry || len(st.Workspaces) != 1 || st.Workspaces[0] != "acme" {
		t.Fatalf("%+v", st)
	}
	// The real check refuses a pipe that SYSTEM does not own.
	if _, err := dial(pipe, true); err == nil || !strings.Contains(err.Error(), "not majhi's") {
		t.Fatal(err)
	}
}
