package paths

import (
	"reflect"
	"testing"
)

func TestExpandHomeOnEachSystem(t *testing.T) {
	cases := []struct {
		path, home string
		windows    bool
		want       string
	}{
		{"~", "/Users/owner", false, "/Users/owner"},
		{"~/code/", "/Users/owner", false, "/Users/owner/code"},
		{"/srv/acme", "/Users/owner", false, "/srv/acme"},
		{"/", "/Users/owner", false, "/"},
		{`~\code`, "/Users/owner", false, `~\code`},
		{"~", `C:\Users\owner`, true, `C:\Users\owner`},
		{`~\code\`, `C:\Users\owner`, true, `C:\Users\owner\code`},
		{"~/code", `C:\Users\owner\`, true, `C:\Users\owner\code`},
		{`D:\acme\`, `C:\Users\owner`, true, `D:\acme`},
		{`C:\`, `C:\Users\owner`, true, `C:\`},
		{`C:\\`, `C:\Users\owner`, true, `C:\`},
	}
	for _, c := range cases {
		if got := expandHome(c.path, c.home, c.windows); got != c.want {
			t.Errorf("expandHome(%q, %q, windows=%v) = %q, want %q", c.path, c.home, c.windows, got, c.want)
		}
	}
}

func TestCollapseHomeOnlyAtAFolderBoundary(t *testing.T) {
	cases := []struct {
		path, home string
		windows    bool
		want       string
	}{
		{"/Users/owner/.ssh/id_ed25519", "/Users/owner", false, "~/.ssh/id_ed25519"},
		{"/Users/owner2/x", "/Users/owner", false, "/Users/owner2/x"},
		{`C:\Users\owner\.ssh\id_ed25519`, `C:\Users\owner`, true, "~/.ssh/id_ed25519"},
		{`c:\users\OWNER\code`, `C:\Users\owner`, true, "~/code"},
		{"~/.ssh/id_ed25519", `C:\Users\owner`, true, "~/.ssh/id_ed25519"},
		{`C:\Users\owner2\code`, `C:\Users\owner`, true, `C:\Users\owner2\code`},
		{`C:\Users\owner`, `C:\Users\owner`, true, "~"},
	}
	for _, c := range cases {
		if got := collapseHome(c.path, c.home, c.windows); got != c.want {
			t.Errorf("collapseHome(%q, %q) = %q, want %q", c.path, c.home, got, c.want)
		}
	}
}

func TestWindowsFindsProgramsByPATHEXT(t *testing.T) {
	if got := executableNames("git", ".COM;.EXE;.BAT;.CMD", true); !reflect.DeepEqual(got, []string{"git.com", "git.exe", "git.bat", "git.cmd"}) {
		t.Errorf("names = %v", got)
	}
	if got := executableNames("code.cmd", ".EXE", true); !reflect.DeepEqual(got, []string{"code.cmd"}) {
		t.Errorf("a name with an extension is taken as it is, got %v", got)
	}
	if got := executableNames("git", "", true); len(got) != 4 {
		t.Errorf("an empty PATHEXT falls back to the usual four, got %v", got)
	}
	if got := executableNames("git", ".EXE", false); !reflect.DeepEqual(got, []string{"git"}) {
		t.Errorf("elsewhere the name is taken as it is, got %v", got)
	}
	if got := splitList(`C:\Windows;"C:\Program Files\Git\cmd";`, true); !reflect.DeepEqual(got, []string{`C:\Windows`, `C:\Program Files\Git\cmd`, ""}) {
		t.Errorf("split = %v", got)
	}
}
