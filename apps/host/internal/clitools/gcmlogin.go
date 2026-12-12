package clitools

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"majhi/host/internal/git"
	"majhi/host/internal/protocol"
	"majhi/host/internal/run"
)

// Signs a workspace in to Bitbucket Cloud through Git Credential Manager: `git credential fill` for
// https://bitbucket.org with the workspace's own GCM settings (git/gcm.go), the only GCM run that
// may interact, so GCM opens Bitbucket's OAuth page in the browser. What GCM keeps goes to a staging
// folder first and replaces the workspace's store only once the sign-in finished, so a cancelled or
// failed sign-in leaves the old one as it was.

const gcmApproveTimeout = 60 * time.Second

// stopSame cancels every running sign-in with this key.
func (l *Logins) stopSame(key string) {
	l.mu.Lock()
	var same []string
	for id, r := range l.running {
		if r.key == key {
			same = append(same, id)
		}
	}
	l.mu.Unlock()
	for _, id := range same {
		l.Cancel(id)
	}
}

func (l *Logins) loginGCM(params protocol.GitCliLoginParams, progress func(protocol.LoginProgress)) (protocol.GitCliLoginResult, error) {
	if params.Host != git.GCMHost {
		return protocol.GitCliLoginResult{}, errors.New("Git Credential Manager signs in to Bitbucket Cloud only.")
	}
	gcm := ""
	if l.deps.GCM != nil {
		gcm = l.deps.GCM()
	}
	if gcm == "" {
		return protocol.GitCliLoginResult{State: "missing"}, nil
	}
	key := params.Org + "/gcm"
	l.stopSame(key)

	staging := git.GCMStagingDir(l.deps.MajhiHome, params.Org)
	if err := os.RemoveAll(staging); err != nil {
		return protocol.GitCliLoginResult{}, err
	}
	for _, folder := range []string{filepath.Join(l.deps.MajhiHome, "git"), filepath.Join(l.deps.MajhiHome, "git", params.Org), staging} {
		if err := mkdir700(folder); err != nil {
			return protocol.GitCliLoginResult{}, err
		}
	}
	defer os.RemoveAll(staging)

	signIn, err := git.GCMSettings(gcm, staging, params.Org, l.deps.OS, l.deps.Path, true)
	if err != nil {
		return protocol.GitCliLoginResult{}, err
	}
	for _, name := range []string{"TMPDIR", "LANG"} {
		if v := l.deps.Env[name]; v != "" {
			signIn.Env[name] = v
		}
	}
	var mu sync.Mutex
	var stdout, stderr strings.Builder
	keep := func(b *strings.Builder) func([]byte) {
		return func(chunk []byte) {
			mu.Lock()
			defer mu.Unlock()
			if b.Len() < maxOutput {
				b.Write(chunk)
			}
		}
	}
	proc := run.Spawn(run.SpawnOptions{
		File: "git", Args: append(append([]string{}, signIn.Config...), "credential", "fill"),
		Env: signIn.Env, Cwd: staging, Stdin: true,
		OnStdout: keep(&stdout), OnStderr: keep(&stderr),
	})
	go func() {
		proc.WriteStdin(git.GCMRequest("", ""))
		proc.CloseStdin()
	}()
	r := &running{proc: proc, key: key}
	l.mu.Lock()
	l.running[params.SignIn] = r
	l.mu.Unlock()
	// GCM opens the page itself and prints nothing until it is done: tell the server it started.
	progress(protocol.LoginProgress{URL: git.GCMAuthorizePage})

	timeout := l.deps.Timeout
	if timeout <= 0 {
		timeout = GitLoginTimeout
	}
	timedOut := false
	var code int
	select {
	case <-proc.Done():
		code = proc.Wait()
	case <-time.After(timeout):
		timedOut = true
		proc.TerminateThenKill(killGrace)
		code = proc.Wait()
	}
	l.mu.Lock()
	if l.running[params.SignIn] == r {
		delete(l.running, params.SignIn)
	}
	l.mu.Unlock()
	mu.Lock()
	out, errText := stdout.String(), stderr.String()
	mu.Unlock()
	switch {
	case r.wasCancelled():
		return protocol.GitCliLoginResult{State: "cancelled"}, nil
	case timedOut:
		return protocol.GitCliLoginResult{}, errors.New("The Bitbucket sign-in ran out of time. Nothing was saved.")
	}
	user, token := git.ParseCredential(out)
	if code != 0 || !git.ValidCredentialField(token) || !git.ValidCredentialField(user) {
		return protocol.GitCliLoginResult{}, gcmFailure(errText)
	}

	// Keep the access token in the staging store (GCM kept its refresh token there during `fill`).
	quiet, err := git.GCMSettings(gcm, staging, params.Org, l.deps.OS, l.deps.Path, false)
	if err != nil {
		return protocol.GitCliLoginResult{}, err
	}
	runFn := l.deps.Run
	if runFn == nil {
		runFn = run.Exec
	}
	approve := runFn("git", append(append([]string{}, quiet.Config...), "credential", "approve"), run.Options{
		Env: quiet.Env, Cwd: staging, Timeout: gcmApproveTimeout, Input: git.GCMRequest(user, token),
	})
	if !approve.OK() {
		return protocol.GitCliLoginResult{}, errors.New("Git Credential Manager signed in, but did not keep the sign-in. Nothing was saved. Start it again.")
	}
	final := git.GCMDir(l.deps.MajhiHome, params.Org)
	if err := os.RemoveAll(final); err != nil {
		return protocol.GitCliLoginResult{}, errors.New("majhi could not replace the workspace's old Bitbucket sign-in.")
	}
	if err := os.Rename(staging, final); err != nil {
		return protocol.GitCliLoginResult{}, errors.New("majhi could not keep the Bitbucket sign-in. Start it again.")
	}
	_ = os.Chmod(final, 0o700)
	return protocol.GitCliLoginResult{State: "done", Token: token, Account: user}, nil
}

// gcmFailure is a safe sentence for a GCM sign-in that ended without a credential. Never GCM's own words.
func gcmFailure(output string) error {
	lower := strings.ToLower(output)
	switch {
	case containsAny(lower, "access_denied", "access denied", "denied", "refused"):
		return errors.New("The sign-in was refused on Bitbucket. Nothing was saved.")
	case containsAny(lower, "timed out", "timeout"):
		return errors.New("The Bitbucket sign-in ran out of time. Nothing was saved. Start it again.")
	case containsAny(lower, "desktop session", "no browser", "interaction", "interactive"):
		return errors.New("Git Credential Manager could not open the browser on this computer. Paste a token instead.")
	}
	return errors.New("Git Credential Manager did not finish the Bitbucket sign-in. Nothing was saved. Start it again.")
}
