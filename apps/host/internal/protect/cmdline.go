package protect

import (
	"errors"
	"strings"
)

// QuoteArg quotes one argument for a Windows command line, so the C runtime's parser (and Go's, and Node's)
// reads it back as it was: backslashes are doubled only before a quote, quotes are escaped, and the argument
// is put in quotes when it is empty or holds a space, a tab or a quote.
func QuoteArg(s string) string {
	if s != "" && !strings.ContainsAny(s, " \t\"\n\v") {
		return s
	}
	return quoteAlways(s)
}

func quoteAlways(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	slashes := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch c {
		case '\\':
			slashes++
		case '"':
			b.WriteString(strings.Repeat(`\`, slashes*2+1))
			slashes = 0
		default:
			b.WriteString(strings.Repeat(`\`, slashes))
			slashes = 0
		}
		if c != '\\' {
			b.WriteByte(c)
		}
	}
	b.WriteString(strings.Repeat(`\`, slashes*2))
	b.WriteByte('"')
	return b.String()
}

// CommandLine joins argv into one Windows command line.
func CommandLine(argv []string) string {
	parts := make([]string, len(argv))
	for i, a := range argv {
		parts[i] = QuoteArg(a)
	}
	return strings.Join(parts, " ")
}

// IsBatch reports whether a program is a batch file, which only cmd.exe can start (npm's `.cmd` shims).
func IsBatch(program string) bool {
	l := strings.ToLower(program)
	return strings.HasSuffix(l, ".cmd") || strings.HasSuffix(l, ".bat")
}

// BatchCommandLine is the command line that runs a batch file through cmd.exe. cmd reads % and " in its
// own way even inside quotes, so an argument with either, or a line break, is refused rather than passed
// in a form cmd would read as something else. Every argument is quoted, so & | < > ^ stay plain text.
func BatchCommandLine(comspec, script string, args []string) (string, error) {
	parts := []string{quoteAlways(script)}
	for _, a := range append([]string{script}, args...) {
		if strings.ContainsAny(a, "\"%\r\n\x00") {
			return "", errors.New("an argument for a batch file holds a quote, a % or a line break")
		}
	}
	for _, a := range args {
		parts = append(parts, quoteAlways(a))
	}
	return QuoteArg(comspec) + ` /d /s /v:off /c "` + strings.Join(parts, " ") + `"`, nil
}

// ResolveProgram finds the file a program name stands for, as Windows would on PATH with PATHEXT, but never
// in the current folder. A name with a folder in it is used as it is, with PATHEXT tried when it has no
// extension. Empty when nothing is found.
func ResolveProgram(name, path, pathext string, isFile func(string) bool) string {
	exts := []string{}
	for _, e := range strings.Split(pathext, ";") {
		if e = strings.TrimSpace(e); e != "" {
			exts = append(exts, strings.ToLower(e))
		}
	}
	if len(exts) == 0 {
		exts = []string{".com", ".exe", ".bat", ".cmd"}
	}
	try := func(base string) string {
		if hasExt(base) && isFile(base) {
			return base
		}
		for _, e := range exts {
			if isFile(base + e) {
				return base + e
			}
		}
		return ""
	}
	if strings.ContainsAny(name, `\/:`) {
		if !IsAbsWindows(name) {
			return ""
		}
		return try(CleanPath(name))
	}
	for _, dir := range strings.Split(path, ";") {
		dir = strings.Trim(strings.TrimSpace(dir), `"`)
		if !IsAbsWindows(dir) {
			continue
		}
		if found := try(CleanPath(dir) + `\` + name); found != "" {
			return strings.ReplaceAll(found, `\\`, `\`)
		}
	}
	return ""
}

func hasExt(p string) bool {
	base := p[strings.LastIndexAny(p, `\/`)+1:]
	return strings.Contains(base, ".")
}

// lookupEnv reads a variable from a Windows environment, whose names have no case.
func lookupEnv(env map[string]string, name string) string {
	for k, v := range env {
		if strings.EqualFold(k, name) {
			return v
		}
	}
	return ""
}
