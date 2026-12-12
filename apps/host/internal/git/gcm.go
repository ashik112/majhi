package git

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"majhi/host/internal/paths"
	"majhi/host/internal/run"
)

// Bitbucket Cloud sign-in through Git Credential Manager (GCM, shipped with Git for Windows as
// `git credential-manager`). GCM's own Bitbucket OAuth app signs the owner in in the browser, so
// majhi needs no app of its own and the owner pastes no token.
//
// Isolation, so neither the owner's own GCM credentials nor another workspace's are read or changed:
//   - Every GCM run gets its settings here, both as `-c` options and as GCM_* variables (which win
//     over any git config). `credential.helper=` first empties the helper list, so the system's
//     `manager` and the owner's own helpers are never asked.
//   - The namespace is the workspace's own (`majhi-<org>`), and the store is a folder of the
//     workspace's own, `<MAJHI_HOME>/git/<org>/gcm` (mode 700): DPAPI-protected files on Windows,
//     plain files in that folder elsewhere. Never Windows Credential Manager or a keychain, so a
//     sign-out removes everything GCM kept (its refresh token too) with the folder.
//   - The owner's global and system git config are not read (GIT_CONFIG_GLOBAL points at a file in
//     that folder, GIT_CONFIG_NOSYSTEM=1).
//   - Only the sign-in may interact (it opens the browser). Every other run has GCM_INTERACTIVE=never
//     and `credential.interactive=false`: an expired login fails, it never prompts.
//   - Only the host helper runs GCM. Agents never do: their git has `credential.helper=` and
//     GCM_INTERACTIVE=never (packages/acp buildEnv), and the token GCM hands out reaches majhi's own
//     git through majhi's askpass like any other workspace token.

// GCMHost is the only host signed in through GCM.
const GCMHost = "bitbucket.org"

// GCMAuthorizePage is Bitbucket's OAuth page, shown as the link while GCM has the browser open.
const GCMAuthorizePage = "https://bitbucket.org/site/oauth2/authorize"

const gcmTokenTimeout = 60 * time.Second

// GCMNamespace is the workspace's GCM namespace. org is a workspace id.
func GCMNamespace(org string) string { return "majhi-" + org }

// GCMDir is the workspace's GCM store. org is a workspace id, so it never leaves the folder.
func GCMDir(majhiHome, org string) string { return filepath.Join(majhiHome, "git", org, "gcm") }

// GCMStagingDir is where a sign-in keeps what GCM stores until it finished; it then replaces GCMDir.
func GCMStagingDir(majhiHome, org string) string {
	return filepath.Join(majhiHome, "git", org, "gcm-signin")
}

// GCMSetup is how to run git so that GCM serves one workspace's Bitbucket login.
type GCMSetup struct {
	// Config are `-c` options that come before the git command.
	Config []string
	// Env is the whole environment for git (and GCM, its child).
	Env map[string]string
}

// GCMHelperValue is the `credential.helper` value that runs GCM at its absolute path. The `!` form
// runs through git's shell, so a path with spaces (`C:/Program Files/Git/...`) works when quoted.
func GCMHelperValue(gcm string) (string, bool) {
	if gcm == "" || !filepath.IsAbs(gcm) || strings.ContainsAny(gcm, "'\r\n\x00") {
		return "", false
	}
	return "!'" + filepath.ToSlash(gcm) + "'", true
}

// GCMSettings are the git options and environment of one GCM run for one workspace. store is the
// folder GCM keeps the credential in (GCMDir, or GCMStagingDir during a sign-in). goos picks the
// store kind. interactive is true only for the sign-in.
func GCMSettings(gcm, store, org, goos, path string, interactive bool) (GCMSetup, error) {
	helper, ok := GCMHelperValue(gcm)
	if !ok {
		return GCMSetup{}, errors.New("Git Credential Manager is not at a path majhi can use.")
	}
	kind, storeKey, storeVar := "plaintext", "credential.plaintextStorePath", "GCM_PLAINTEXT_STORE_PATH"
	if goos == "windows" {
		kind, storeKey, storeVar = "dpapi", "credential.dpapiStorePath", "GCM_DPAPI_STORE_PATH"
	}
	flag := "false"
	if interactive {
		flag = "true"
	}
	namespace := GCMNamespace(org)
	settings := [][2]string{
		{"credential.helper", ""},
		{"credential.helper", helper},
		{"credential.namespace", namespace},
		{"credential.credentialStore", kind},
		{storeKey, store},
		{"credential.https://" + GCMHost + ".provider", "bitbucket"},
		{"credential.bitbucketAuthModes", "oauth"},
		{"credential.bitbucketValidateStoredCredentials", "true"},
		{"credential.interactive", flag},
		{"core.askPass", ""},
	}
	config := make([]string, 0, 2*len(settings))
	for _, s := range settings {
		config = append(config, "-c", s[0]+"="+s[1])
	}
	// GCM reads these before any git config (GCM docs, environment.md), so they decide.
	env := map[string]string{
		"PATH":                    path,
		"HOME":                    store,
		"GIT_CONFIG_GLOBAL":       filepath.Join(store, "gitconfig"),
		"GIT_CONFIG_NOSYSTEM":     "1",
		"GIT_TERMINAL_PROMPT":     "0",
		"GCM_INTERACTIVE":         flag,
		"GCM_NAMESPACE":           namespace,
		"GCM_CREDENTIAL_STORE":    kind,
		storeVar:                  store,
		"GCM_BITBUCKET_AUTHMODES": "oauth",
		"LC_ALL":                  "C",
	}
	// Checks a stored token before handing it out (GCM's default, stated so the owner's settings cannot turn it off).
	env["GCM_BITBUCKET_VALIDATE_STORED_CREDENTIALS"] = "true"
	return GCMSetup{Config: config, Env: env}, nil
}

// GCMRequest is what `git credential fill|approve|reject` reads for Bitbucket Cloud.
func GCMRequest(username, password string) string {
	text := "protocol=https\nhost=" + GCMHost + "\n"
	if username != "" {
		text += "username=" + username + "\n"
	}
	if password != "" {
		text += "password=" + password + "\n"
	}
	return text + "\n"
}

// ParseCredential reads `username=` and `password=` from `git credential fill` output.
func ParseCredential(output string) (username, password string) {
	for _, line := range strings.Split(output, "\n") {
		line = strings.TrimRight(line, "\r")
		if v, ok := strings.CutPrefix(line, "username="); ok && username == "" {
			username = v
		} else if v, ok := strings.CutPrefix(line, "password="); ok && password == "" {
			password = v
		}
	}
	return username, password
}

// ValidCredentialField is false for a value that would break git's credential protocol.
func ValidCredentialField(value string) bool {
	return value != "" && len(value) <= 4096 && !strings.ContainsAny(value, "\r\n\x00")
}

// FindGCM is the absolute path of Git Credential Manager: next to git's own programs (Git for
// Windows keeps it in `<git>/<mingw64|ucrt64>/bin`), else on PATH. "" when there is none.
func FindGCM(runFn run.Func, path string, env map[string]string) string {
	name := "git-credential-manager"
	result := runFn("git", []string{"--exec-path"}, run.Options{Env: withPath(env, path), Timeout: 10 * time.Second})
	if result.Code == 0 {
		dir := filepath.FromSlash(strings.TrimSpace(result.Stdout))
		if filepath.IsAbs(dir) {
			for _, folder := range []string{dir, filepath.Join(dir, "..", "..", "bin")} {
				for _, file := range paths.ExecutableNames(name) {
					candidate := filepath.Clean(filepath.Join(folder, file))
					if paths.IsExecutable(candidate) {
						return candidate
					}
				}
			}
		}
	}
	if file, ok := run.Resolve(name, path); ok && filepath.IsAbs(file) {
		return file
	}
	return ""
}

func withPath(env map[string]string, path string) map[string]string {
	out := map[string]string{"PATH": path}
	for k, v := range env {
		if k != "PATH" {
			out[k] = v
		}
	}
	return out
}

// GCMDeps are what the GCM token and sign-out jobs need.
type GCMDeps struct {
	Run       run.Func
	MajhiHome string
	Path      string
	OS        string
	// Find is GCM's absolute path, or "" when it is not installed.
	Find func() string
}

func (d GCMDeps) setup(org string) (GCMSetup, error) {
	gcm := d.Find()
	if gcm == "" {
		return GCMSetup{}, errors.New("Git Credential Manager is not installed on this computer. Install Git for Windows, or paste a token instead.")
	}
	return GCMSettings(gcm, GCMDir(d.MajhiHome, org), org, d.OS, d.Path, false)
}

// GCMToken is a fresh Bitbucket access token of the workspace, from its own GCM store and never
// interactively: GCM refreshes it with the refresh token it keeps there (that needs the account's
// username). The new token is stored back. It fails with a fixed sentence.
func GCMToken(deps GCMDeps, org, username string) (string, error) {
	signedOut := errors.New("Bitbucket needs a new sign-in for this workspace.")
	if !ValidCredentialField(username) {
		return "", errors.New("That is not an account name.")
	}
	dir := GCMDir(deps.MajhiHome, org)
	if info, err := os.Stat(dir); err != nil || !info.IsDir() {
		return "", signedOut
	}
	setup, err := deps.setup(org)
	if err != nil {
		return "", err
	}
	// GCM 2.x treats a stored OAuth token that fails its check as valid when OAuth is the only mode
	// (ValidateCredentialsWork falls through to true), so it would hand back an expired token. Always
	// refreshing with the stored refresh token avoids that; majhi asks only when its copy is about
	// to expire or was refused.
	fillEnv := map[string]string{"GCM_BITBUCKET_ALWAYS_REFRESH_CREDENTIALS": "true"}
	for k, v := range setup.Env {
		fillEnv[k] = v
	}
	fillArgs := append(append([]string{}, setup.Config...), "-c", "credential.bitbucketAlwaysRefreshCredentials=true", "credential", "fill")
	fill := deps.Run("git", fillArgs, run.Options{
		Env: fillEnv, Cwd: dir, Timeout: gcmTokenTimeout, Input: GCMRequest(username, ""),
	})
	user, token := ParseCredential(fill.Stdout)
	if fill.Code != 0 || !ValidCredentialField(token) {
		return "", signedOut
	}
	if user == "" {
		user = username
	}
	if ValidCredentialField(user) {
		_ = deps.Run("git", append(append([]string{}, setup.Config...), "credential", "approve"), run.Options{
			Env: setup.Env, Cwd: dir, Timeout: gcmTokenTimeout, Input: GCMRequest(user, token),
		})
	}
	return token, nil
}

// GCMLogout erases the workspace's GCM credential and removes its store, refresh token included.
// removed is false when there was none. Other workspaces and the owner's own GCM are not touched.
func GCMLogout(deps GCMDeps, org string) (bool, error) {
	dir := GCMDir(deps.MajhiHome, org)
	staging := GCMStagingDir(deps.MajhiHome, org)
	_, statErr := os.Stat(dir)
	existed := statErr == nil
	if existed {
		if setup, err := deps.setup(org); err == nil {
			_ = deps.Run("git", append(append([]string{}, setup.Config...), "credential", "reject"), run.Options{
				Env: setup.Env, Cwd: dir, Timeout: gcmTokenTimeout, Input: GCMRequest("", ""),
			})
		}
	}
	for _, folder := range []string{dir, staging} {
		if err := os.RemoveAll(folder); err != nil {
			return existed, errors.New("majhi could not remove the workspace's Bitbucket sign-in folder.")
		}
	}
	return existed, nil
}
