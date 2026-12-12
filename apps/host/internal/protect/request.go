// Package protect is majhi's client protection on Windows: each sandboxed (client) workspace's agents run as
// a hidden Windows user of their own, so they cannot read the owner's files or another client's. A small
// Windows service (this binary, `majhi-host service run`, as LocalSystem) owns those users and starts runs as
// them; the server reaches it through `majhi-host sandbox-run`, which relays a run's stdio. See
// docs/DECISIONS.md (2026-12-12, client protection on Windows).
//
// The service answers on one named pipe that only the owner (and SYSTEM) may open. Each connection carries
// JSON requests, one per line. A `run` request turns the connection into a stream of frames (frames.go):
// the run's stdin one way, its stdout, stderr and exit code the other. When the connection closes, the run
// is killed, so a killed `sandbox-run` never leaves its run behind.
package protect

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// Version is the protocol version. A service that answers with another one is from another majhi.
const Version = 2

// ServiceName is the Windows service's name.
const ServiceName = "majhi-protect"

// DefaultPipe is where the service listens.
const DefaultPipe = `\\.\pipe\majhi-protect`

// GroupName is the local group every workspace user is in: the tool folders and the firewall rules name it.
const GroupName = "majhi-sandboxes"

// Exit codes of `sandbox-run` that are not the run's own.
const (
	// ExitOff: the service is not installed or not running, so nothing started.
	ExitOff = 78
	// ExitFailed: the service refused or failed the run.
	ExitFailed = 125
)

// OffMarker starts the line `sandbox-run` prints when protection is off, so the server can tell it apart.
const OffMarker = "majhi: client protection is off"

// Request is one request on the service's pipe.
type Request struct {
	Op string `json:"op"` // status, ensure, run, kill, remove
	// Workspace is the workspace id (ensure, run, remove).
	Workspace string `json:"workspace,omitempty"`
	// Write and Read are folders the workspace's user gets Modify or read on, made private to the owner and
	// that user. Tools are folders every workspace user may read (agent CLIs, Node, git). Ensure and run.
	Write []string `json:"write,omitempty"`
	Read  []string `json:"read,omitempty"`
	Tools []string `json:"tools,omitempty"`
	// Port is majhi's port on loopback, the only local port a run may reach. 0: unchanged.
	Port int `json:"port,omitempty"`
	// Argv, Env and Cwd are the run's (run). Env is the whole environment the run gets.
	Argv []string          `json:"argv,omitempty"`
	Env  map[string]string `json:"env,omitempty"`
	Cwd  string            `json:"cwd,omitempty"`
	// RunID names the run to kill (kill).
	RunID string `json:"runId,omitempty"`
	// Roots are majhi's workspace roots and its tasks folder, closed to every workspace user by a deny entry
	// for the group (ensure, lock). The whole list each time: a root no longer listed gets its entry removed.
	Roots []string `json:"roots,omitempty"`
	// Projects are client workspaces' project folders, which their own workspace's user may read (ensure, lock).
	Projects []Project `json:"projects,omitempty"`
}

// Project is a client workspace's project folder.
type Project struct {
	Path      string `json:"path"`
	Workspace string `json:"workspace"`
}

// ParseProject reads a project from the command line: `<workspace>|<path>`. No Windows path holds a `|`.
func ParseProject(s string) (Project, error) {
	ws, path, ok := strings.Cut(s, "|")
	if !ok || !ValidWorkspace(ws) {
		return Project{}, fmt.Errorf("%q is not <workspace>|<path>", s)
	}
	return Project{Path: path, Workspace: ws}, nil
}

// Unlocked is a folder the lock does not reach, and why.
type Unlocked struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

// Response answers a request. A `run` that starts answers with its RunID, then frames follow.
type Response struct {
	OK      bool   `json:"ok"`
	Error   string `json:"error,omitempty"`
	Version int    `json:"version"`
	RunID   string `json:"runId,omitempty"`
	// Status (status).
	Status *Status `json:"status,omitempty"`
}

// Status is what the service has set up.
type Status struct {
	Installed  bool     `json:"installed"`
	Running    bool     `json:"running"`
	Version    int      `json:"version,omitempty"`
	Workspaces []string `json:"workspaces"`
	Port       int      `json:"port,omitempty"`
	Dry        bool     `json:"dry,omitempty"`
	// SSHAgent is Windows' own SSH agent: running, stopped or absent. Filled in by `protection status`.
	SSHAgent string `json:"sshAgent,omitempty"`
	// SSHKeyLocked: the owner has an SSH key with a passphrase, which needs the agent to stay unlocked.
	SSHKeyLocked bool `json:"sshKeyLocked,omitempty"`
	// Unlocked are the folders the last lock did not reach: a root the deny entry could not be added to, or a
	// folder in a root with rights of its own for all users. Other workspaces' users may still read them.
	Unlocked []Unlocked `json:"unlocked,omitempty"`
	// Network is why the network filters could not be set; while it is set, no run starts.
	Network string `json:"network,omitempty"`
	// Filters: the network filters are in place.
	Filters bool `json:"filters,omitempty"`
	// Current is the helper's own version, filled in by `protection status`: a service older than it needs
	// the owner's yes to be updated.
	Current int `json:"current,omitempty"`
	// Walks are the one-time passes over majhi's roots that give everything inside a root the group's deny
	// entry (or take it back). Client runs wait until every pass that adds one is done.
	Walks []Walk `json:"walks,omitempty"`
	// Protecting: a pass that adds the deny entry is not done yet. Percent and ETA (seconds) are over all of them.
	Protecting bool `json:"protecting,omitempty"`
	Percent    int  `json:"percent,omitempty"`
	ETA        int  `json:"eta,omitempty"`
}

// Walk is one pass over a root.
type Walk struct {
	Path   string `json:"path"`
	Remove bool   `json:"remove,omitempty"`
	// Done and Total count files and folders; Total is 0 while they are counted.
	Done  int64 `json:"done"`
	Total int64 `json:"total"`
	// Errors counts what could not be changed; Error is the first of them.
	Errors   int64  `json:"errors,omitempty"`
	Error    string `json:"error,omitempty"`
	Finished bool   `json:"finished,omitempty"`
}

// Summarize fills in Protecting, Percent and ETA from the walks; secondsLeft is the running walk's estimate.
func (s *Status) Summarize(secondsLeft int) {
	var done, total int64
	s.Protecting, s.Percent, s.ETA = false, 0, 0
	for _, w := range s.Walks {
		if w.Remove || w.Finished {
			continue
		}
		s.Protecting = true
		done += w.Done
		total += w.Total
	}
	if !s.Protecting {
		return
	}
	if total > 0 {
		s.Percent = int(done * 100 / total)
		if s.Percent > 99 {
			s.Percent = 99
		}
	}
	s.ETA = secondsLeft
}

var workspaceID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

// ValidWorkspace reports whether id is a workspace id majhi could have made (packages/shared IdSchema).
func ValidWorkspace(id string) bool { return workspaceID.MatchString(id) }

// UserName is the Windows user of a workspace. Windows user names have at most 20 characters, so a long id
// is cut and a hash of the whole id keeps it apart from others with the same start.
func UserName(workspace string) string {
	name := "majhi-" + workspace
	if len(name) <= 20 {
		return name
	}
	sum := sha256.Sum256([]byte(workspace))
	return "majhi-" + strings.TrimRight(workspace[:8], "-") + "-" + hex.EncodeToString(sum[:])[:5]
}

const (
	maxArgs     = 4096
	maxEnv      = 4096
	maxTextSize = 1 << 20
	maxFolders  = 512
)

// Validate checks a request before anything is done with it. Paths are checked again, against the
// machine's own folders, by checkFolder where they are used.
func (r *Request) Validate() error {
	switch r.Op {
	case "status":
		return nil
	case "kill":
		if r.RunID == "" || len(r.RunID) > 64 {
			return errors.New("kill needs a run id")
		}
		return nil
	case "ensure", "run", "remove", "lock":
	default:
		return fmt.Errorf("unknown request %q", r.Op)
	}
	if len(r.Roots)+len(r.Projects) > maxFolders {
		return errors.New("too many roots")
	}
	for _, root := range r.Roots {
		if !IsAbsWindows(root) {
			return fmt.Errorf("%q is not a full path", root)
		}
	}
	for _, p := range r.Projects {
		if !IsAbsWindows(p.Path) {
			return fmt.Errorf("%q is not a full path", p.Path)
		}
		if !ValidWorkspace(p.Workspace) {
			return fmt.Errorf("%q is not a workspace id", p.Workspace)
		}
	}
	if r.Op == "lock" {
		return nil
	}
	if !ValidWorkspace(r.Workspace) {
		return fmt.Errorf("%q is not a workspace id", r.Workspace)
	}
	if r.Op == "remove" {
		return nil
	}
	if len(r.Write)+len(r.Read)+len(r.Tools) > maxFolders {
		return errors.New("too many folders")
	}
	for _, list := range [][]string{r.Write, r.Read, r.Tools} {
		for _, p := range list {
			if !IsAbsWindows(p) {
				return fmt.Errorf("%q is not a full path", p)
			}
		}
	}
	if r.Port < 0 || r.Port > 65535 {
		return fmt.Errorf("%d is not a port", r.Port)
	}
	if r.Op == "ensure" {
		return nil
	}
	if len(r.Argv) == 0 || r.Argv[0] == "" {
		return errors.New("run needs a program")
	}
	if len(r.Argv) > maxArgs || len(r.Env) > maxEnv {
		return errors.New("too many arguments or variables")
	}
	size := 0
	for _, a := range r.Argv {
		if strings.ContainsRune(a, 0) {
			return errors.New("an argument holds a NUL")
		}
		size += len(a)
	}
	for k, v := range r.Env {
		if k == "" || strings.ContainsAny(k, "=\x00") || strings.ContainsRune(v, 0) {
			return fmt.Errorf("bad variable %q", k)
		}
		size += len(k) + len(v)
	}
	if size > maxTextSize {
		return errors.New("the arguments and variables are too long")
	}
	if r.Cwd != "" && !IsAbsWindows(r.Cwd) {
		return fmt.Errorf("%q is not a full path", r.Cwd)
	}
	return nil
}

// IsAbsWindows reports whether p is a full local Windows path, like C:\Users\owner. UNC and device paths
// (\\server\share, \\?\C:\) are refused: the service only works on this computer's own drives.
func IsAbsWindows(p string) bool {
	if len(p) < 3 || strings.ContainsRune(p, 0) {
		return false
	}
	c := p[0] | 0x20
	return c >= 'a' && c <= 'z' && p[1] == ':' && (p[2] == '\\' || p[2] == '/')
}
