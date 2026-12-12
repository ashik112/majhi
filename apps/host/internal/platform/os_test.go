package platform

import (
	"testing"

	"majhi/host/internal/protocol"
)

func TestDetectOSTellsEachSystemApart(t *testing.T) {
	cases := []struct {
		facts Facts
		want  string
	}{
		{Facts{GOOS: "darwin"}, protocol.OSMacOS},
		{Facts{GOOS: "linux", Release: "6.8.0-45-generic"}, protocol.OSLinux},
		{Facts{GOOS: "linux", Release: "5.15.153.1-microsoft-standard-WSL2"}, protocol.OSWSL},
		{Facts{GOOS: "linux", Env: map[string]string{"WSL_DISTRO_NAME": "Ubuntu"}}, protocol.OSWSL},
		{Facts{GOOS: "windows"}, protocol.OSWindows},
		{Facts{GOOS: "freebsd"}, ""},
	}
	for _, c := range cases {
		if got := DetectOS(c.facts); got != c.want {
			t.Errorf("DetectOS(%+v) = %q, want %q", c.facts, got, c.want)
		}
	}
}
