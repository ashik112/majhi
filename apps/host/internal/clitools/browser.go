package clitools

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
)

// OpenURLEnv turns the helper into the "browser" a CLI's sign-in opens on Windows, where the shell script
// below cannot run: it prints the page with urlMarker and exits, so majhi shows it to the owner.
const OpenURLEnv = "MAJHI_OPEN_URL"

// OpenURL is the helper's whole job when started with OpenURLEnv=1.
func OpenURL(args []string) int {
	if len(args) == 0 {
		return 2
	}
	fmt.Fprintf(os.Stderr, "%s %s\n", urlMarker, args[len(args)-1])
	return 0
}

func withBrowser(browser string, browserEnv map[string]string) map[string]string {
	env := map[string]string{"BROWSER": browser}
	for k, v := range browserEnv {
		env[k] = v
	}
	return env
}

// browserFor is the BROWSER a sign-in runs with, and what it adds to the CLI's environment.
// Windows: the helper itself (forward slashes, since gh and glab split BROWSER like a shell and drop backslashes).
func browserFor(dir string) (string, map[string]string, error) {
	if runtime.GOOS == "windows" {
		exe, err := os.Executable()
		if err != nil {
			return "", nil, err
		}
		return filepath.ToSlash(exe), map[string]string{OpenURLEnv: "1"}, nil
	}
	browser := filepath.Join(dir, "open-url")
	if err := os.WriteFile(browser, []byte(browserScript), 0o700); err != nil {
		return "", nil, err
	}
	return browser, map[string]string{}, nil
}
