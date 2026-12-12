package git

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"majhi/host/internal/run"
)

func configOf(t *testing.T, args []string) map[string][]string {
	t.Helper()
	out := map[string][]string{}
	for i := 0; i+1 < len(args); i += 2 {
		if args[i] != "-c" {
			t.Fatalf("expected -c at %d, got %q", i, args[i])
		}
		key, value, _ := strings.Cut(args[i+1], "=")
		out[key] = append(out[key], value)
	}
	return out
}

func gcmPath() string {
	if filepath.Separator == '\\' {
		return `C:\Program Files\Git\ucrt64\bin\git-credential-manager.exe`
	}
	return "/usr/local/bin/git-credential-manager"
}

// Each workspace gets its own namespace and store, the owner's helpers are dropped first, and only
// the sign-in may interact.
func TestGCMSettingsKeepWorkspacesApart(t *testing.T) {
	home := filepath.Join(t.TempDir(), "majhi")
	acme, err := GCMSettings(gcmPath(), GCMDir(home, "acme"), "acme", "windows", "/bin", false)
	if err != nil {
		t.Fatal(err)
	}
	globex, err := GCMSettings(gcmPath(), GCMDir(home, "globex"), "globex", "windows", "/bin", false)
	if err != nil {
		t.Fatal(err)
	}
	a, g := configOf(t, acme.Config), configOf(t, globex.Config)

	helpers := a["credential.helper"]
	if len(helpers) != 2 || helpers[0] != "" || !strings.HasPrefix(helpers[1], "!'") || !strings.HasSuffix(helpers[1], "git-credential-manager.exe'") && !strings.HasSuffix(helpers[1], "git-credential-manager'") {
		t.Fatalf("helper list must be emptied, then GCM alone: %q", helpers)
	}
	if a["credential.namespace"][0] != "majhi-acme" || g["credential.namespace"][0] != "majhi-globex" {
		t.Fatalf("namespaces: %q %q", a["credential.namespace"], g["credential.namespace"])
	}
	if acme.Env["GCM_NAMESPACE"] != "majhi-acme" || globex.Env["GCM_NAMESPACE"] != "majhi-globex" {
		t.Fatal("GCM_NAMESPACE must be the workspace's own")
	}
	if a["credential.credentialStore"][0] != "dpapi" || acme.Env["GCM_CREDENTIAL_STORE"] != "dpapi" {
		t.Fatal("Windows must use the DPAPI file store, never Credential Manager")
	}
	if a["credential.dpapiStorePath"][0] == g["credential.dpapiStorePath"][0] ||
		acme.Env["GCM_DPAPI_STORE_PATH"] != GCMDir(home, "acme") {
		t.Fatal("each workspace needs its own store folder")
	}
	if a["credential.https://bitbucket.org.provider"][0] != "bitbucket" || a["credential.bitbucketAuthModes"][0] != "oauth" {
		t.Fatal("bitbucket.org must use the Bitbucket provider with OAuth only")
	}
	if a["credential.interactive"][0] != "false" || acme.Env["GCM_INTERACTIVE"] != "false" || acme.Env["GIT_TERMINAL_PROMPT"] != "0" {
		t.Fatal("a run that is not the sign-in must never interact")
	}
	if acme.Env["GIT_CONFIG_NOSYSTEM"] != "1" || !strings.HasPrefix(acme.Env["GIT_CONFIG_GLOBAL"], GCMDir(home, "acme")) {
		t.Fatal("the owner's global and system git config must not be read")
	}
	for k := range acme.Env {
		if k == "SSH_AUTH_SOCK" || k == "GIT_ASKPASS" || k == "GH_TOKEN" {
			t.Fatalf("unexpected variable %s", k)
		}
	}

	signIn, err := GCMSettings(gcmPath(), GCMStagingDir(home, "acme"), "acme", "linux", "/bin", true)
	if err != nil {
		t.Fatal(err)
	}
	s := configOf(t, signIn.Config)
	if s["credential.interactive"][0] != "true" || signIn.Env["GCM_INTERACTIVE"] != "true" {
		t.Fatal("the sign-in may open the browser")
	}
	if s["credential.credentialStore"][0] != "plaintext" || signIn.Env["GCM_PLAINTEXT_STORE_PATH"] != GCMStagingDir(home, "acme") {
		t.Fatal("elsewhere the store is the workspace's own folder")
	}
}

func TestGCMHelperValueRefusesUnsafePaths(t *testing.T) {
	for _, bad := range []string{"", "git-credential-manager", "relative/gcm", "/opt/it's/gcm", "/opt/gcm\nx"} {
		if _, ok := GCMHelperValue(bad); ok {
			t.Fatalf("accepted %q", bad)
		}
	}
	if _, err := GCMSettings("gcm", "/s", "acme", "linux", "/bin", false); err == nil {
		t.Fatal("a relative GCM must be refused")
	}
}

// The token job asks GCM without interaction, for its own workspace only, and stores the answer back.
func TestGCMTokenIsNonInteractive(t *testing.T) {
	home := t.TempDir()
	if err := os.MkdirAll(GCMDir(home, "acme"), 0o700); err != nil {
		t.Fatal(err)
	}
	var calls []struct {
		args []string
		o    run.Options
	}
	fake := func(file string, args []string, o run.Options) run.Result {
		calls = append(calls, struct {
			args []string
			o    run.Options
		}{args, o})
		if args[len(args)-1] == "fill" {
			return run.Result{Code: 0, Stdout: "protocol=https\nhost=bitbucket.org\nusername=acme-dev\npassword=fresh-token\n"}
		}
		return run.Result{Code: 0}
	}
	deps := GCMDeps{Run: fake, MajhiHome: home, Path: "/bin", OS: "windows", Find: gcmPath}
	token, err := GCMToken(deps, "acme", "acme-dev")
	if err != nil || token != "fresh-token" {
		t.Fatalf("token %q err %v", token, err)
	}
	if len(calls) != 2 || calls[1].args[len(calls[1].args)-1] != "approve" {
		t.Fatalf("expected fill then approve, got %d calls", len(calls))
	}
	for _, c := range calls {
		cfg := configOf(t, c.args[:len(c.args)-2])
		if cfg["credential.namespace"][0] != "majhi-acme" || c.o.Env["GCM_INTERACTIVE"] != "false" {
			t.Fatal("token runs must be non-interactive and in the workspace's namespace")
		}
	}
	if configOf(t, calls[0].args[:len(calls[0].args)-2])["credential.bitbucketAlwaysRefreshCredentials"][0] != "true" ||
		calls[0].o.Env["GCM_BITBUCKET_ALWAYS_REFRESH_CREDENTIALS"] != "true" {
		t.Fatal("the token job must refresh: GCM hands back an expired stored token in OAuth-only mode")
	}
	if !strings.Contains(calls[0].o.Input, "username=acme-dev\n") || strings.Contains(calls[0].o.Input, "password=") {
		t.Fatal("fill must name the account (GCM refreshes only for a named user) and send no password")
	}

	// A workspace that never signed in through GCM is not asked at all.
	calls = nil
	if _, err := GCMToken(deps, "globex", "acme-dev"); err == nil || len(calls) != 0 {
		t.Fatal("another workspace must not reach GCM")
	}
}

func TestGCMLogoutRemovesTheStore(t *testing.T) {
	home := t.TempDir()
	for _, org := range []string{"acme", "globex"} {
		if err := os.MkdirAll(GCMDir(home, org), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	var rejected bool
	fake := func(file string, args []string, o run.Options) run.Result {
		rejected = args[len(args)-1] == "reject" && o.Env["GCM_NAMESPACE"] == "majhi-acme"
		return run.Result{Code: 0}
	}
	removed, err := GCMLogout(GCMDeps{Run: fake, MajhiHome: home, Path: "/bin", OS: "linux", Find: gcmPath}, "acme")
	if err != nil || !removed || !rejected {
		t.Fatalf("removed %v rejected %v err %v", removed, rejected, err)
	}
	if _, err := os.Stat(GCMDir(home, "acme")); !os.IsNotExist(err) {
		t.Fatal("acme's store must be gone")
	}
	if _, err := os.Stat(GCMDir(home, "globex")); err != nil {
		t.Fatal("globex's store must stay")
	}
}

func TestParseCredential(t *testing.T) {
	user, pass := ParseCredential("protocol=https\r\nhost=bitbucket.org\r\nusername=acme-dev\r\npassword=abc\r\n")
	if user != "acme-dev" || pass != "abc" {
		t.Fatalf("%q %q", user, pass)
	}
}
