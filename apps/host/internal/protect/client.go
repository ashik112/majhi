package protect

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
)

// ErrOff is returned when the service cannot be reached: protection is not installed or not running.
var ErrOff = errors.New("client protection is off")

// Ask sends one request on a new connection and reads its answer.
func Ask(conn io.ReadWriteCloser, req Request) (Response, error) {
	defer conn.Close()
	if err := send(conn, req); err != nil {
		return Response{}, err
	}
	return readResponse(bufio.NewReader(conn))
}

func send(w io.Writer, req Request) error {
	data, err := json.Marshal(req)
	if err != nil {
		return err
	}
	_, err = w.Write(append(data, '\n'))
	return err
}

func readResponse(r *bufio.Reader) (Response, error) {
	line, err := readLine(r)
	if err != nil {
		return Response{}, fmt.Errorf("the service did not answer: %w", err)
	}
	var res Response
	if err := json.Unmarshal(line, &res); err != nil {
		return Response{}, errors.New("the service's answer is not JSON")
	}
	if !res.OK {
		return res, errors.New(res.Error)
	}
	return res, nil
}

// Relay is a running `sandbox-run`: it sends a run request, then relays stdio until the run ends.
type Relay struct {
	conn io.ReadWriteCloser
	out  *FrameWriter
}

// Kill asks the service to stop the run.
func (r *Relay) Kill() {
	if r != nil && r.out != nil {
		_ = r.out.Write(FrameKill, nil)
	}
}

// StartRelay sends the run request on conn. Its answer says whether the run started.
func StartRelay(conn io.ReadWriteCloser, req Request) (*Relay, *bufio.Reader, error) {
	if err := send(conn, req); err != nil {
		conn.Close()
		return nil, nil, err
	}
	in := bufio.NewReaderSize(conn, 64*1024)
	if _, err := readResponse(in); err != nil {
		conn.Close()
		return nil, nil, err
	}
	return &Relay{conn: conn, out: NewFrameWriter(conn)}, in, nil
}

// Pump relays stdin to the run and the run's output to stdout and stderr, and returns the run's exit code.
func (r *Relay) Pump(in *bufio.Reader, stdin io.Reader, stdout, stderr io.Writer) int {
	defer r.conn.Close()
	if stdin != nil {
		go func() {
			buf := make([]byte, 32*1024)
			for {
				n, err := stdin.Read(buf)
				if n > 0 {
					if r.out.Write(FrameStdin, buf[:n]) != nil {
						return
					}
				}
				if err != nil {
					_ = r.out.Write(FrameStdinClose, nil)
					return
				}
			}
		}()
	} else {
		_ = r.out.Write(FrameStdinClose, nil)
	}
	for {
		kind, data, err := ReadFrame(in)
		if err != nil {
			fmt.Fprintln(stderr, "majhi: lost the connection to the client protection service")
			return ExitFailed
		}
		switch kind {
		case FrameStdout:
			_, _ = stdout.Write(data)
		case FrameStderr:
			_, _ = stderr.Write(data)
		case FrameExit:
			return ExitCode(data)
		}
	}
}
