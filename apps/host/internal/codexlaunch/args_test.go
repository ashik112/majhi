package codexlaunch

import (
	"reflect"
	"testing"
)

// Security: Codex starts only as the app server and only with majhi's hook overrides, each one argument.
func TestCommand(t *testing.T) {
	cmd := "C:\\Program Files\\nodejs\\node.exe\nC:\\Users\\owner\\npm\\codex.js"
	overrides := "-c\nhooks={PreToolUse=[]}\n-c\nfeatures.hooks=true"
	got, err := Command(cmd, overrides, []string{"--flag", "app-server", "--listen", "stdio://"})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		"C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\owner\\npm\\codex.js",
		"--flag", "app-server", "-c", "hooks={PreToolUse=[]}", "-c", "features.hooks=true", "--listen", "stdio://",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %q", got)
	}
	// A native Codex with a space and a wildcard in its path stays one argument.
	got, _ = Command("C:\\Users\\owner\\my codex*.exe", overrides, []string{"app-server"})
	if got[0] != "C:\\Users\\owner\\my codex*.exe" || got[1] != "app-server" {
		t.Fatalf("got %q", got)
	}
	for _, refused := range []struct {
		cmd, overrides string
		args           []string
	}{
		{cmd, "", []string{"app-server"}},
		{"", overrides, []string{"app-server"}},
		{cmd, overrides, []string{"exec", "rm -rf /"}},
		{cmd, overrides, []string{"login"}},
		{cmd, overrides, []string{"-c", "x=1", "exec", "ls"}},
	} {
		if _, err := Command(refused.cmd, refused.overrides, refused.args); err == nil {
			t.Fatalf("not refused: %+v", refused)
		}
	}
}
