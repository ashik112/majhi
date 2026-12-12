package protect

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strconv"
	"strings"
)

// Main runs the helper's client protection commands. ok is false when args name none of them.
//
//	majhi-host service install --owner <SID> [--result <file>] | uninstall | run [--dry] [--pipe <name>]
//	majhi-host protection status | on [--port N] | ensure --workspace <id> [--port N]   (prints JSON)
//	majhi-host sandbox-run --workspace <id> [--cwd X] [--write P]... [--read P]... [--tool P]... [--port N] -- argv...
func Main(args []string) (code int, ok bool) {
	if len(args) == 0 {
		return 0, false
	}
	switch args[0] {
	case "service":
		return serviceCommand(args[1:]), true
	case "protection":
		return protectionCommand(args[1:]), true
	case "sandbox-run":
		return sandboxRun(args[1:], environ(), os.Stdin, os.Stdout, os.Stderr), true
	}
	return 0, false
}

func environ() map[string]string {
	env := map[string]string{}
	for _, kv := range os.Environ() {
		// Windows keeps per-drive folders as variables named like `=C:`; they are not the run's.
		if k, v, ok := strings.Cut(kv, "="); ok && k != "" {
			env[k] = v
		}
	}
	return env
}

// runFlags are sandbox-run's options.
type runFlags struct {
	req  Request
	pipe string
	dry  bool
}

func parseRunFlags(args []string) (runFlags, error) {
	f := runFlags{req: Request{Op: "run"}, pipe: DefaultPipe}
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			f.req.Argv = append([]string{}, args[i+1:]...)
			return f, nil
		}
		if a == "--dry" {
			f.dry = true
			continue
		}
		if i+1 >= len(args) {
			return f, fmt.Errorf("%s needs a value", a)
		}
		v := args[i+1]
		i++
		switch a {
		case "--workspace":
			f.req.Workspace = v
		case "--cwd":
			f.req.Cwd = v
		case "--write":
			f.req.Write = append(f.req.Write, v)
		case "--read":
			f.req.Read = append(f.req.Read, v)
		case "--tool":
			f.req.Tools = append(f.req.Tools, v)
		case "--port":
			port, err := strconv.Atoi(v)
			if err != nil {
				return f, fmt.Errorf("%q is not a port", v)
			}
			f.req.Port = port
		case "--pipe":
			f.pipe = v
		default:
			return f, fmt.Errorf("sandbox-run does not take %s", a)
		}
	}
	return f, errors.New("sandbox-run needs -- and the program to run")
}

// sandboxRun asks the service to start argv as the workspace's user and relays its stdio. Its environment
// is the run's: majhi's server starts it with the run's own, built from scratch.
func sandboxRun(args []string, env map[string]string, stdin io.Reader, stdout, stderr io.Writer) int {
	f, err := parseRunFlags(args)
	if err != nil {
		fmt.Fprintln(stderr, "majhi: "+err.Error())
		return ExitFailed
	}
	f.req.Env = env
	if err := f.req.Validate(); err != nil {
		fmt.Fprintln(stderr, "majhi: "+err.Error())
		return ExitFailed
	}
	conn, err := dial(f.pipe, !f.dry)
	if err != nil {
		if errors.Is(err, ErrOff) {
			fmt.Fprintln(stderr, OffMarker+".")
		} else {
			fmt.Fprintln(stderr, OffMarker+": "+err.Error())
		}
		return ExitOff
	}
	relay, in, err := StartRelay(conn, f.req)
	if err != nil {
		fmt.Fprintln(stderr, "majhi: the run did not start: "+err.Error())
		return ExitFailed
	}
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt)
	go func() {
		for range signals {
			relay.Kill()
		}
	}()
	return relay.Pump(in, stdin, stdout, stderr)
}

// printJSON writes v as one line of JSON.
func printJSON(v any) {
	data, _ := json.Marshal(v)
	fmt.Println(string(data))
}

// TurnOnResult is what `protection on` prints.
type TurnOnResult struct {
	State  string `json:"state"` // on, declined, failed
	Detail string `json:"detail,omitempty"`
}
