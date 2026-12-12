//go:build windows

package protect

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

// The real backend behind a real pipe, as the current user: a long folder change runs while status is asked
// every 100 ms, then the service stops. Status must answer within a second every time and stop within five
// seconds: the hang of the first real install (status and stop waiting on a lock held by folder work). The
// group is a stand-in SID, so the scratch tree stays open to this process. Opt in: MAJHI_LOCK_TEST=1.
func TestServiceAnswersWhileItWorks(t *testing.T) {
	if os.Getenv("MAJHI_LOCK_TEST") == "" {
		t.Skip("set MAJHI_LOCK_TEST=1 and run from a scratch folder")
	}
	wd, _ := os.Getwd()
	base := filepath.Join(wd, fmt.Sprintf("answer-%d", time.Now().UnixNano()))
	defer os.RemoveAll(base)
	roots := []string{filepath.Join(base, "globex"), filepath.Join(base, "private")}
	files := 0
	for _, root := range roots {
		for i := 0; i < 100; i++ {
			dir := filepath.Join(root, "node_modules", strconv.Itoa(i))
			if err := os.MkdirAll(dir, 0o755); err != nil {
				t.Fatal(err)
			}
			for j := 0; j < 100; j++ {
				_ = os.WriteFile(filepath.Join(dir, strconv.Itoa(j)+".js"), nil, 0o644)
				files++
			}
		}
	}
	t.Logf("%d files", files)
	stateDir := filepath.Join(base, "state")
	_ = os.MkdirAll(stateDir, 0o755)
	owner, _ := currentSID()
	group, _ := windows.StringToSid(standInGroup)
	home, _ := os.UserHomeDir()
	windir, _ := windows.GetWindowsDirectory()
	st := &state{Owner: owner, Workspaces: map[string]*workspace{"acme": {User: "acme-stand-in", SID: standInUser}}}
	var logMu sync.Mutex
	var lines []string
	log := func(l string) { logMu.Lock(); lines = append(lines, l); logMu.Unlock() }
	b, err := openBackend(stateDir, log)
	if err == nil {
		t.Fatal("no state yet, want an error")
	}
	_ = writeState(stateDir, st)
	b, err = openBackend(stateDir, log)
	if err != nil {
		t.Fatal(err)
	}
	b.group = group
	b.machine = Machine{Profile: home, Never: []string{windir}}
	b.publish()
	pipe := `\\.\pipe\majhi-protect-answer-` + strconv.Itoa(os.Getpid())
	sddl, _ := PipeSDDL(owner)
	l, err := listen(pipe, sddl)
	if err != nil {
		t.Fatal(err)
	}
	server := &Server{Backend: b, Log: log}
	go func() { _ = server.Serve(l) }()

	lockDone := make(chan error, 1)
	go func() {
		conn, err := dial(pipe, false)
		if err != nil {
			lockDone <- err
			return
		}
		_, err = Ask(conn, Request{Op: "lock", Roots: roots})
		lockDone <- err
	}()
	var slowest time.Duration
	asked := 0
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		start := time.Now()
		conn, err := dial(pipe, false)
		if err != nil {
			t.Fatal(err)
		}
		res, err := Ask(conn, Request{Op: "status"})
		d := time.Since(start)
		if err != nil || res.Status == nil {
			t.Fatalf("status: %v", err)
		}
		if d > slowest {
			slowest = d
		}
		asked++
		time.Sleep(100 * time.Millisecond)
	}
	t.Logf("%d status answers while the lock ran, slowest %v", asked, slowest)
	if slowest > time.Second {
		t.Errorf("a status took %v", slowest)
	}
	start := time.Now()
	b.stop()
	_ = l.Close()
	server.KillAll()
	if d := time.Since(start); d > 5*time.Second {
		t.Errorf("stop took %v", d)
	}
	select {
	case err := <-lockDone:
		t.Logf("the lock ended: %v", err)
	case <-time.After(2 * time.Minute):
		t.Error("the lock did not end after the stop")
	}
	// What majhi added comes off again.
	for _, root := range roots {
		if err := revoke(root, group); err != nil {
			t.Error(err)
		}
	}
	logMu.Lock()
	for _, l := range lines {
		t.Log("service.log: " + l)
	}
	logMu.Unlock()
}
