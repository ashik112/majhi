package protect

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"runtime/debug"
	"sync"
	"time"
)

// Conn is one client of the service: the owner's `sandbox-run` or majhi's server.
type Conn interface {
	io.ReadWriteCloser
	// AsCaller runs fn with the client's own rights, not the service's: folder rights are changed that way,
	// so the owner can only share what they could share themselves.
	AsCaller(fn func() error) error
}

// Listener hands out connections.
type Listener interface {
	Accept() (Conn, error)
	Close() error
}

// Process is a started run.
type Process interface {
	Stdin() io.WriteCloser
	Stdout() io.Reader
	Stderr() io.Reader
	// Wait waits for the run's process to end, then stops whatever it left running, and returns its exit code.
	Wait() int
	// Kill stops the run and everything it started. Safe to call more than once.
	Kill()
}

// Backend does the work: the real one makes users and starts runs as them, the dry one (for tests) starts
// runs as the current user and changes nothing on the machine.
type Backend interface {
	Status() Status
	Ensure(c Conn, r *Request) error
	// Lock closes majhi's roots (Request.Roots) to workspace users and opens each client project to its own
	// workspace's user, as the caller. A folder it cannot lock is not an error: Status lists it in Unlocked.
	Lock(c Conn, r *Request) error
	Start(c Conn, r *Request) (Process, error)
	Remove(workspace string) error
}

// Server answers the service's requests.
type Server struct {
	Backend Backend
	Log     func(string)
	// Drain is how long a run's output may still come after its process ended. Default 5s.
	Drain time.Duration

	mu   sync.Mutex
	runs map[string]Process
}

const maxLine = 8 << 20

// Serve answers connections until the listener is closed.
func (s *Server) Serve(l Listener) error {
	for {
		c, err := l.Accept()
		if err != nil {
			return err
		}
		go s.Handle(c)
	}
}

// recoverLog logs a panic with its stack instead of ending the process. Every goroutine of the service
// defers it.
func recoverLog(log func(string), where string) {
	if r := recover(); r != nil {
		if log != nil {
			log(fmt.Sprintf("panic in %s: %v\n%s", where, r, debug.Stack()))
		}
	}
}

// slowStatus is how long a status may take before it is logged: other requests are logged always.
const slowStatus = 250 * time.Millisecond

// KillAll stops every run, when the service stops.
func (s *Server) KillAll() {
	s.mu.Lock()
	runs := make([]Process, 0, len(s.runs))
	for _, p := range s.runs {
		runs = append(runs, p)
	}
	s.mu.Unlock()
	for _, p := range runs {
		p.Kill()
	}
}

func (s *Server) log(line string) {
	if s.Log != nil {
		s.Log(line)
	}
}

func reply(c Conn, r Response) error {
	r.Version = Version
	data, err := json.Marshal(r)
	if err != nil {
		return err
	}
	_, err = c.Write(append(data, '\n'))
	return err
}

func failed(c Conn, err error) error { return reply(c, Response{Error: err.Error()}) }

// Handle answers one connection's requests until it closes or starts a run.
func (s *Server) Handle(c Conn) {
	defer c.Close()
	defer recoverLog(s.Log, "a request")
	in := bufio.NewReaderSize(c, 64*1024)
	for {
		line, err := readLine(in)
		if err != nil {
			return
		}
		var req Request
		if err := json.Unmarshal(line, &req); err != nil {
			_ = failed(c, errors.New("the request is not JSON"))
			return
		}
		if err := req.Validate(); err != nil {
			_ = failed(c, err)
			continue
		}
		start := time.Now()
		if req.Op != "status" {
			s.log("start " + req.Op + " " + req.Workspace)
		}
		switch req.Op {
		case "status":
			st := s.Backend.Status()
			err = reply(c, Response{OK: true, Status: &st})
		case "ensure":
			if e := s.Backend.Ensure(c, &req); e != nil {
				s.log("ensure " + req.Workspace + ": " + e.Error())
				err = failed(c, e)
			} else {
				err = reply(c, Response{OK: true})
			}
		case "lock":
			if e := s.Backend.Lock(c, &req); e != nil {
				err = failed(c, e)
			} else {
				st := s.Backend.Status()
				err = reply(c, Response{OK: true, Status: &st})
			}
		case "remove":
			if e := s.Backend.Remove(req.Workspace); e != nil {
				err = failed(c, e)
			} else {
				err = reply(c, Response{OK: true})
			}
		case "kill":
			s.mu.Lock()
			p := s.runs[req.RunID]
			s.mu.Unlock()
			if p != nil {
				p.Kill()
			}
			err = reply(c, Response{OK: true})
		case "run":
			s.run(c, in, &req)
			s.log(fmt.Sprintf("end run %s after %v", req.Workspace, time.Since(start).Round(time.Millisecond)))
			return
		}
		if d := time.Since(start); req.Op != "status" || d > slowStatus {
			s.log(fmt.Sprintf("end %s %s after %v", req.Op, req.Workspace, d.Round(time.Millisecond)))
		}
		if err != nil {
			return
		}
	}
}

func readLine(r *bufio.Reader) ([]byte, error) {
	var line []byte
	for {
		part, prefix, err := r.ReadLine()
		if err != nil {
			return nil, err
		}
		line = append(line, part...)
		if len(line) > maxLine {
			return nil, errors.New("request too long")
		}
		if !prefix {
			return line, nil
		}
	}
}

func newRunID() string {
	var b [12]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// run starts a run and relays it over the connection until it ends. A closed connection kills the run.
func (s *Server) run(c Conn, in *bufio.Reader, req *Request) {
	if err := s.Backend.Ensure(c, req); err != nil {
		s.log("run " + req.Workspace + ": " + err.Error())
		_ = failed(c, err)
		return
	}
	p, err := s.Backend.Start(c, req)
	if err != nil {
		s.log("run " + req.Workspace + ": " + err.Error())
		_ = failed(c, err)
		return
	}
	id := newRunID()
	s.mu.Lock()
	if s.runs == nil {
		s.runs = map[string]Process{}
	}
	s.runs[id] = p
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.runs, id)
		s.mu.Unlock()
	}()
	if err := reply(c, Response{OK: true, RunID: id}); err != nil {
		p.Kill()
		p.Wait()
		return
	}
	out := NewFrameWriter(c)
	var copies sync.WaitGroup
	for _, stream := range []struct {
		r    io.Reader
		kind byte
	}{{p.Stdout(), FrameStdout}, {p.Stderr(), FrameStderr}} {
		copies.Add(1)
		go func(r io.Reader, kind byte) {
			defer copies.Done()
			defer recoverLog(s.Log, "output relay")
			_, _ = io.Copy(streamWriter{out, kind}, r)
		}(stream.r, stream.kind)
	}
	stdin := newQueue(p.Stdin())
	go func() {
		defer recoverLog(s.Log, "input relay")
		defer stdin.close()
		for {
			kind, data, err := ReadFrame(in)
			if err != nil {
				// The client went away: nothing may keep running for it.
				p.Kill()
				return
			}
			switch kind {
			case FrameStdin:
				stdin.push(data)
			case FrameStdinClose:
				stdin.close()
			case FrameKill:
				p.Kill()
			}
		}
	}()
	code := p.Wait()
	drained := make(chan struct{})
	go func() {
		defer recoverLog(s.Log, "drain")
		copies.Wait()
		close(drained)
	}()
	drain := s.Drain
	if drain == 0 {
		drain = 5 * time.Second
	}
	select {
	case <-drained:
	case <-time.After(drain):
	}
	_ = out.WriteExit(code)
}

// queue feeds a run's stdin without ever blocking the frame reader, which must still see a kill.
type queue struct {
	mu     sync.Mutex
	cond   *sync.Cond
	items  [][]byte
	closed bool
}

func newQueue(w io.WriteCloser) *queue {
	q := &queue{}
	q.cond = sync.NewCond(&q.mu)
	go func() {
		defer w.Close()
		for {
			q.mu.Lock()
			for len(q.items) == 0 && !q.closed {
				q.cond.Wait()
			}
			if len(q.items) == 0 {
				q.mu.Unlock()
				return
			}
			item := q.items[0]
			q.items = q.items[1:]
			q.mu.Unlock()
			if _, err := w.Write(item); err != nil {
				q.close()
				return
			}
		}
	}()
	return q
}

func (q *queue) push(b []byte) {
	q.mu.Lock()
	if !q.closed {
		q.items = append(q.items, b)
	}
	q.mu.Unlock()
	q.cond.Signal()
}

func (q *queue) close() {
	q.mu.Lock()
	q.closed = true
	q.mu.Unlock()
	q.cond.Broadcast()
}
