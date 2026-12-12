// Package paths holds the small path rules the helper shares: `~` expansion and the tool folders
// a login service's PATH may lack. On Windows `~\` works as `~/` does, PATH is split on `;`, and a
// program is a file with one of PATHEXT's extensions.
package paths

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// onWindows is true for a native Windows helper. The pure functions below take it as an argument, so
// tests on any OS cover both rules.
var onWindows = runtime.GOOS == "windows"

// ExpandHome expands a leading `~` against home. Absolute paths are left alone.
func ExpandHome(path, home string) string { return expandHome(path, home, onWindows) }

func expandHome(path, home string, windows bool) string {
	trimmed := strings.TrimSpace(path)
	if trimmed == "~" {
		return stripTrailingSlash(home, windows)
	}
	if strings.HasPrefix(trimmed, "~/") || (windows && strings.HasPrefix(trimmed, `~\`)) {
		sep := "/"
		if windows {
			sep = `\`
		}
		return stripTrailingSlash(stripTrailingSlash(home, windows)+sep+trimmed[2:], windows)
	}
	return stripTrailingSlash(trimmed, windows)
}

// CollapseHome replaces a leading home with `~` for display. On Windows the rest uses `/` too, so a
// key or folder reads `~/.ssh/id_ed25519` on every system, and ExpandHome takes it back.
func CollapseHome(path, home string) string { return collapseHome(path, home, onWindows) }

func collapseHome(path, home string, windows bool) string {
	base := stripTrailingSlash(home, windows)
	if path == base || (windows && strings.EqualFold(path, base)) {
		return "~"
	}
	for _, sep := range separators(windows) {
		prefix := base + sep
		if strings.HasPrefix(path, prefix) || (windows && len(path) > len(prefix) && strings.EqualFold(path[:len(prefix)], prefix)) {
			rest := path[len(base):]
			if windows {
				rest = strings.ReplaceAll(rest, `\`, "/")
			}
			return "~" + rest
		}
	}
	return path
}

func separators(windows bool) []string {
	if windows {
		return []string{`\`, "/"}
	}
	return []string{"/"}
}

// stripTrailingSlash drops trailing separators, but never from a root (`/`, `C:\`).
func stripTrailingSlash(p string, windows bool) string {
	cut := "/"
	if windows {
		cut = `/\`
		if len(p) == 3 && p[1] == ':' {
			return p
		}
	}
	if len(p) > 1 && strings.ContainsRune(cut, rune(p[len(p)-1])) {
		trimmed := strings.TrimRight(p, cut)
		if windows && len(trimmed) == 2 && trimmed[1] == ':' {
			return trimmed + `\`
		}
		if trimmed == "" {
			return p[:1]
		}
		return trimmed
	}
	return p
}

// WindowsOpenSSH is where Windows keeps its own OpenSSH tools.
const WindowsOpenSSH = `C:\Windows\System32\OpenSSH`

// ToolDirs are the folders where docker, git and the editor CLIs live that a login service's PATH may lack.
func ToolDirs(os string, home string) []string {
	switch os {
	case "macos":
		return []string{"/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"}
	case "windows":
		programs := filepath.Join(home, "AppData", "Local", "Programs")
		return []string{
			`C:\Program Files\Git\cmd`,
			`C:\Program Files\GitHub CLI`,
			`C:\Program Files\Docker\Docker\resources\bin`,
			`C:\Windows\System32`,
			`C:\Windows`,
			filepath.Join(programs, "Microsoft VS Code", "bin"),
			filepath.Join(programs, "cursor", "resources", "app", "bin"),
		}
	}
	return []string{"/usr/local/bin", "/usr/bin", "/bin", "/snap/bin", filepath.Join(home, ".local", "bin")}
}

// ToolPath is the current PATH with the OS's usual tool folders added, each folder once.
func ToolPath(current, os, home string) string {
	windows := os == "windows"
	var out []string
	seen := map[string]bool{}
	add := func(dir string) {
		key := dir
		if windows {
			key = strings.ToLower(dir)
		}
		if dir == "" || seen[key] {
			return
		}
		seen[key] = true
		out = append(out, dir)
	}
	if windows {
		// Windows' own OpenSSH comes first: only its ssh, ssh-add and ssh-keygen reach the agent's
		// named pipe. Git for Windows puts its own (MSYS) ones on PATH, which cannot.
		add(WindowsOpenSSH)
	}
	for _, dir := range splitList(current, windows) {
		add(dir)
	}
	for _, dir := range ToolDirs(os, home) {
		add(dir)
	}
	return strings.Join(out, listSeparator(windows))
}

func listSeparator(windows bool) string {
	if windows {
		return ";"
	}
	return ":"
}

// SplitList is a PATH's folders, on `;` on Windows and `:` elsewhere. Empty entries stay, as `""`.
func SplitList(path string) []string { return splitList(path, onWindows) }

func splitList(path string, windows bool) []string {
	if path == "" {
		return nil
	}
	parts := strings.Split(path, listSeparator(windows))
	if windows {
		for i, p := range parts {
			parts[i] = strings.Trim(p, `"`)
		}
	}
	return parts
}

// ExecutableNames are the file names `name` may have on disk: itself, and on Windows, when it has no
// extension, itself with each of PATHEXT's (`.COM;.EXE;.BAT;.CMD` when PATHEXT is empty).
func ExecutableNames(name string) []string {
	return executableNames(name, os.Getenv("PATHEXT"), onWindows)
}

func executableNames(name, pathext string, windows bool) []string {
	if !windows || filepath.Ext(name) != "" {
		return []string{name}
	}
	var out []string
	for _, ext := range windowsExts(pathext) {
		out = append(out, name+strings.ToLower(ext))
	}
	return out
}

func windowsExts(pathext string) []string {
	if strings.TrimSpace(pathext) == "" {
		pathext = ".COM;.EXE;.BAT;.CMD"
	}
	var out []string
	for _, ext := range strings.Split(pathext, ";") {
		if ext = strings.TrimSpace(ext); strings.HasPrefix(ext, ".") {
			out = append(out, ext)
		}
	}
	return out
}

// FindExecutable returns the absolute path of the first executable `name` on path, or "".
func FindExecutable(name, path string) string {
	for _, dir := range SplitList(path) {
		if dir == "" {
			continue
		}
		for _, file := range ExecutableNames(name) {
			candidate := filepath.Join(dir, file)
			if IsExecutable(candidate) {
				return candidate
			}
		}
	}
	return ""
}

// IsExecutable is true for a regular file the owner may run: on Windows one with a PATHEXT extension.
func IsExecutable(path string) bool {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return false
	}
	if onWindows {
		ext := filepath.Ext(path)
		for _, known := range windowsExts(os.Getenv("PATHEXT")) {
			if strings.EqualFold(ext, known) {
				return true
			}
		}
		return false
	}
	return info.Mode().Perm()&0o111 != 0
}

// Exists is true when something is at path.
func Exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}
