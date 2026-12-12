package protect

import (
	"encoding/binary"
	"errors"
	"io"
	"sync"
)

// After a run starts, its connection carries frames: one byte of kind, four of length (big-endian), then
// the bytes. One connection holds the run's three streams and its exit code, so the run needs no pipes of
// its own that another user could open.
const (
	FrameStdin      = 'i' // to the service: bytes for the run's stdin
	FrameStdinClose = 'c' // to the service: the run's stdin ends
	FrameKill       = 'k' // to the service: stop the run and everything it started
	FrameStdout     = 'o' // from the service
	FrameStderr     = 'e' // from the service
	FrameExit       = 'x' // from the service: the exit code, four bytes; the last frame
)

// MaxFrame is the most bytes one frame carries.
const MaxFrame = 64 * 1024

// FrameWriter writes frames; it is safe for several writers.
type FrameWriter struct {
	mu sync.Mutex
	w  io.Writer
}

// NewFrameWriter writes frames to w.
func NewFrameWriter(w io.Writer) *FrameWriter { return &FrameWriter{w: w} }

// Write sends data as frames of one kind, split at MaxFrame.
func (f *FrameWriter) Write(kind byte, data []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for first := true; first || len(data) > 0; first = false {
		n := len(data)
		if n > MaxFrame {
			n = MaxFrame
		}
		var head [5]byte
		head[0] = kind
		binary.BigEndian.PutUint32(head[1:], uint32(n))
		if _, err := f.w.Write(append(head[:], data[:n]...)); err != nil {
			return err
		}
		data = data[n:]
	}
	return nil
}

// WriteExit sends the exit code.
func (f *FrameWriter) WriteExit(code int) error {
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], uint32(int32(code)))
	return f.Write(FrameExit, b[:])
}

// ReadFrame reads one frame.
func ReadFrame(r io.Reader) (byte, []byte, error) {
	var head [5]byte
	if _, err := io.ReadFull(r, head[:]); err != nil {
		return 0, nil, err
	}
	n := binary.BigEndian.Uint32(head[1:])
	if n > MaxFrame {
		return 0, nil, errors.New("frame too large")
	}
	data := make([]byte, n)
	if _, err := io.ReadFull(r, data); err != nil {
		return 0, nil, err
	}
	return head[0], data, nil
}

// ExitCode reads an exit frame's code.
func ExitCode(data []byte) int {
	if len(data) != 4 {
		return ExitFailed
	}
	return int(int32(binary.BigEndian.Uint32(data)))
}

// streamWriter is an io.Writer that sends what it gets as frames of one kind.
type streamWriter struct {
	f    *FrameWriter
	kind byte
}

func (s streamWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if err := s.f.Write(s.kind, p); err != nil {
		return 0, err
	}
	return len(p), nil
}
