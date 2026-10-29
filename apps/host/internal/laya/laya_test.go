package laya

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"majhi/host/internal/protocol"
	"majhi/host/internal/run"
)

func TestDisabledNeverStartsLaya(t *testing.T) {
	for _, installed := range []bool{false, true} {
		name := "not installed"
		if installed {
			name = "already installed"
		}
		t.Run(name, func(t *testing.T) {
			home := t.TempDir()
			if installed {
				dir := filepath.Join(home, "laya")
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
				marker := `{"version":"0.2.0","model":"aac6fef/laya-mlx","installedAt":"2026-10-21T00:00:00Z"}`
				if err := os.WriteFile(filepath.Join(dir, "installed.json"), []byte(marker), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			l := New(Options{
				Disabled: true, MajhiHome: home, GOOS: "darwin", Arch: "arm64", OSRelease: "25.6.0",
				Run: func(string, []string, run.Options) run.Result {
					t.Error("disabled Laya ran an install command")
					return run.Result{Code: 1}
				},
				Spawn: func(string, []string, map[string]string) Proc {
					t.Fatal("disabled Laya spawned Python")
					return nil
				},
			})
			status := l.Status()
			if status.State != protocol.LayaUnsupported || !strings.Contains(status.Detail, "disabled") {
				t.Fatalf("unexpected status: %+v", status)
			}
			if got := l.Install(); got != status {
				t.Fatalf("install changed disabled status: %+v", got)
			}
			l.Settled()
			for range 2 {
				if _, err := l.Decide(protocol.DecideParams{}); err == nil || err.Error() != status.Detail {
					t.Fatalf("decide should report disabled: %v", err)
				}
			}
			if _, err := os.Stat(filepath.Join(home, "laya", "layad.py")); !os.IsNotExist(err) {
				t.Fatalf("disabled Laya wrote its Python service: %v", err)
			}
		})
	}
}
