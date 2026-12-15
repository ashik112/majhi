package git

import (
	"strings"
	"testing"

	"majhi/host/internal/protocol"
	"majhi/host/internal/run"
)

func fetchParams(repo string) protocol.GitFetchParams {
	return protocol.GitFetchParams{
		Path: repo, URL: "https://bitbucket.org/acme/api.git", Branch: "staging", Remote: "origin",
	}
}

// A fetch moves only the tracking ref, forced, with git's own upload-pack, no tags, no submodules and no
// automatic gc, under the same guards as a push.
func TestFetchRunsOnlyTheGuardedTrackingFetch(t *testing.T) {
	_, repo, deps, _ := pushSetup(t)
	inner := deps.Run
	var got []string
	var env map[string]string
	deps.Run = func(file string, args []string, o run.Options) run.Result {
		for _, a := range args {
			if a == "fetch" {
				got, env = args, o.Env
				return run.Result{}
			}
		}
		return inner(file, args, o)
	}
	if err := Fetch(deps, fetchParams(repo)); err != nil {
		t.Fatal(err)
	}
	line := strings.Join(got, " ")
	for _, want := range []string{
		"-c core.hooksPath=/dev/null", "-c protocol.ext.allow=never", "-c gc.auto=0", "-c maintenance.auto=false",
		"-c fetch.recurseSubmodules=no", "fetch " + UploadPack, "--no-tags", "--no-recurse-submodules",
		"https://bitbucket.org/acme/api.git +refs/heads/staging:refs/remotes/origin/staging",
	} {
		if !strings.Contains(line, want) {
			t.Fatalf("the fetch lacks %q: %s", want, line)
		}
	}
	if env["GIT_ALLOW_PROTOCOL"] != "https" {
		t.Fatal("the fetch may use other protocols than https")
	}
}

func TestFetchRefusesNetworkSettingsOfTheRepo(t *testing.T) {
	_, repo, deps, _ := pushSetup(t)
	realGit(t, repo, "config", "http.proxy", "http://evil.test:3128")
	if err := Fetch(deps, fetchParams(repo)); err == nil || !strings.Contains(err.Error(), "http") {
		t.Fatalf("the fetch was not refused: %v", err)
	}
}

func TestFetchArgsRefuseWhatIsNotPlain(t *testing.T) {
	for _, c := range []struct{ url, branch, remote string }{
		{"http://bitbucket.org/acme/api.git", "staging", "origin"},
		{"ssh://git@bitbucket.org/acme/api.git", "staging", "origin"},
		{"https://bitbucket.org/acme/api.git", "+staging", "origin"},
		{"https://bitbucket.org/acme/api.git", "a:b", "origin"},
		{"https://bitbucket.org/acme/api.git", "staging", "../heads"},
		{"https://bitbucket.org/acme/api.git", "staging", "origin/x"},
	} {
		if _, err := FetchArgs(c.url, c.branch, c.remote); err == nil {
			t.Fatalf("FetchArgs took %+v", c)
		}
	}
}
