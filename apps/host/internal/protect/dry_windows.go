//go:build windows

package protect

import (
	"sort"
	"sync"
)

// dryBackend is the service without its power: runs start as the current user, no user, folder right or
// firewall rule is made. It checks requests as the real one does, so the protocol, the relay, kills and exit
// codes can be tested end to end without an administrator.
type dryBackend struct {
	machine Machine
	log     func(string)

	mu         sync.Mutex
	workspaces map[string]bool
	port       int
}

func (d *dryBackend) Status() Status {
	d.mu.Lock()
	defer d.mu.Unlock()
	ids := make([]string, 0, len(d.workspaces))
	for id := range d.workspaces {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return Status{Installed: true, Running: true, Version: Version, Workspaces: ids, Port: d.port, Dry: true}
}

func (d *dryBackend) Ensure(c Conn, r *Request) error {
	for _, list := range [][]string{r.Write, r.Read} {
		for _, p := range list {
			if err := d.machine.CheckFolder(p); err != nil {
				return err
			}
		}
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.workspaces == nil {
		d.workspaces = map[string]bool{}
	}
	d.workspaces[r.Workspace] = true
	if r.Port != 0 {
		d.port = r.Port
	}
	d.log("dry: ensure " + r.Workspace)
	return nil
}

func (d *dryBackend) Start(c Conn, r *Request) (Process, error) {
	return startProcess(0, r.Argv, r.Env, r.Cwd, "")
}

func (d *dryBackend) Remove(workspace string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	delete(d.workspaces, workspace)
	return nil
}
