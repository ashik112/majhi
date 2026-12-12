//go:build windows

package protect

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"time"
)

// The background worker that passes a root's deny entry to everything inside it, or takes it back: one root
// at a time, at background priority, stopping between objects when the service stops. Each pass is kept in the
// state (state.Walks), so one that was stopped starts again when the service does; objects already right are
// only read, so a pass that starts again catches up quickly.

// liveWalk is the pass in progress, read by Status without a lock.
type liveWalk struct {
	path    string
	remove  bool
	started time.Time
	total   atomic.Int64
	p       walkProgress
	cancel  context.CancelFunc
}

// queueWalk adds a pass for path, replacing one not done yet for the same path. Called with opMu held.
func (b *realBackend) queueWalk(path string, remove bool) {
	kept := b.st.Walks[:0:0]
	for _, w := range b.st.Walks {
		if !strings.EqualFold(w.Path, path) {
			kept = append(kept, w)
		}
	}
	if live := b.live.Load(); live != nil && strings.EqualFold(live.path, path) && live.remove != remove {
		live.cancel()
	}
	b.st.Walks = append(kept, Walk{Path: path, Remove: remove})
}

// wakeWalker tells the worker there may be a pass to do.
func (b *realBackend) wakeWalker() {
	select {
	case b.wake <- struct{}{}:
	default:
	}
}

// walker runs the passes until the service stops.
func (b *realBackend) walker() {
	defer recoverLog(b.log, "walker")
	for {
		for {
			w, ok := b.nextWalk()
			if !ok {
				break
			}
			b.runWalk(w)
			if b.ctx.Err() != nil {
				return
			}
		}
		select {
		case <-b.ctx.Done():
			return
		case <-b.wake:
		}
	}
}

func (b *realBackend) nextWalk() (Walk, bool) {
	b.opMu.Lock()
	defer b.opMu.Unlock()
	for _, w := range b.st.Walks {
		if !w.Finished {
			return w, true
		}
	}
	return Walk{}, false
}

// runWalk does one pass and records how it went. A pass stopped by the service stays to do.
func (b *realBackend) runWalk(w Walk) {
	ctx, cancel := context.WithCancel(b.ctx)
	defer cancel()
	live := &liveWalk{path: w.Path, remove: w.Remove, started: time.Now(), cancel: cancel}
	b.live.Store(live)
	defer b.live.Store(nil)
	b.log("walk start " + w.Path)
	var err error
	inBackground(func() { err = b.walkRoot(ctx, live) })
	b.opMu.Lock()
	defer b.opMu.Unlock()
	defer b.publish()
	i := -1
	for j, x := range b.st.Walks {
		if strings.EqualFold(x.Path, w.Path) && x.Remove == w.Remove && !x.Finished {
			i = j
		}
	}
	if errors.Is(err, context.Canceled) || i < 0 {
		// Stopped, or replaced by another pass for the same root: nothing to record.
		b.log("walk stopped " + w.Path)
		return
	}
	done := &b.st.Walks[i]
	done.Done, done.Total, done.Errors = live.p.Done.Load(), live.total.Load(), live.p.Errors.Load()
	done.Error = live.p.FirstError()
	if err != nil {
		done.Error = err.Error()
	}
	done.Finished = true
	if done.Total < done.Done {
		done.Total = done.Done
	}
	if w.Remove && err == nil {
		b.st.Denied = without(b.st.Denied, w.Path)
		b.st.Walks = append(b.st.Walks[:i], b.st.Walks[i+1:]...)
	}
	_ = writeState(b.dir, b.st)
	b.log("walk end " + w.Path + " after " + time.Since(live.started).Round(time.Millisecond).String())
}

// walkRoot changes the root's own entries, then passes the change down.
func (b *realBackend) walkRoot(ctx context.Context, live *liveWalk) error {
	if _, _, err := readFolder(live.path); err != nil {
		if live.remove {
			return nil // a root that is gone has nothing left to take back
		}
		return err
	}
	go func() {
		// Counted alongside the pass, so the pass starts at once; until the count is in, Total is 0.
		if n, err := countObjects(ctx, live.path); err == nil {
			live.total.Store(n)
		}
	}()
	if live.remove {
		if err := removeFromFolder(live.path, b.group); err != nil {
			return err
		}
	} else {
		deny, err := RootDenySDDL(b.group.String())
		if err != nil {
			return err
		}
		if err := addToFolder(live.path, deny); err != nil {
			return err
		}
	}
	return propagate(ctx, live.path, &live.p)
}

// walkStatus adds the passes, with the running one's live counts, to a status.
func (b *realBackend) walkStatus(st *Status, walks []Walk) {
	live := b.live.Load()
	st.Walks = make([]Walk, len(walks))
	copy(st.Walks, walks)
	left := 0
	for i := range st.Walks {
		w := &st.Walks[i]
		if live == nil || w.Finished || !strings.EqualFold(w.Path, live.path) || w.Remove != live.remove {
			continue
		}
		w.Done, w.Total, w.Errors = live.p.Done.Load(), live.total.Load(), live.p.Errors.Load()
		w.Error = live.p.FirstError()
		if w.Total < w.Done {
			w.Total = 0 // still counting
		}
		left = int(eta(w.Done, w.Total, time.Since(live.started)).Seconds())
	}
	// Passes not started yet count at the running one's rate once their size is known; until then the
	// estimate is the running pass's own.
	st.Summarize(left)
}

// protecting is why a client run cannot start yet, or "".
func (b *realBackend) protecting() string {
	st := b.Status()
	if !st.Protecting {
		return ""
	}
	return "majhi is protecting your folders, one time: client runs start when it is done"
}
