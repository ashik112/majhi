//go:build windows

package protect

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func sddlOf(t *testing.T, path string) string {
	t.Helper()
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		t.Fatal(err)
	}
	return sd.String()
}

// The lock on a scratch tree, as the current user: Authenticated Users (in this user's token) stands in for
// majhi's group, this user for a workspace user. A root with the group's deny, a child with an explicit allow
// for the user: the user reads and writes the child and below, passes through and reads the attributes of the
// root, and cannot list the root or open a sibling. Taking majhi's entries off leaves every folder and file
// with the access list it had before. Run from a scratch folder: MAJHI_LOCK_TEST=1.
func TestDenyRootAllowChild(t *testing.T) {
	if os.Getenv("MAJHI_LOCK_TEST") == "" {
		t.Skip("set MAJHI_LOCK_TEST=1 and run from a scratch folder")
	}
	wd, _ := os.Getwd()
	root := filepath.Join(wd, "locktest")
	_ = os.RemoveAll(root)
	child, sibling := filepath.Join(root, "acme"), filepath.Join(root, "globex")
	deep := filepath.Join(child, "api", "src")
	for _, d := range []string{deep, sibling} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, f := range []string{filepath.Join(deep, "a.txt"), filepath.Join(sibling, "b.txt"), filepath.Join(root, "c.txt")} {
		if err := os.WriteFile(f, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	paths := []string{root, child, deep, filepath.Join(deep, "a.txt"), sibling, filepath.Join(sibling, "b.txt"), filepath.Join(root, "c.txt")}
	before := map[string]string{}
	for _, p := range paths {
		before[p] = sddlOf(t, p)
	}
	group, _ := windows.StringToSid("S-1-5-11")
	me, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	user := me.User.Sid
	cleaned := false
	cleanup := func() {
		if cleaned {
			return
		}
		cleaned = true
		removeLikeWindows(t, root, group)
		if err := revoke(context.Background(), child, user); err != nil {
			t.Error(err)
		}
	}
	defer func() {
		cleanup()
		_ = os.RemoveAll(root)
	}()
	// This process is in the group, so after the deny it could not change rights inside the root: the child's
	// entry is given first, and Windows passes the deny down here (the service, not in the group, walks;
	// TestWalkMatchesWindows checks both agree).
	if err := grant(context.Background(), child, user, MaskModify, true); err != nil {
		t.Fatal(err)
	}
	deny, _ := RootDenySDDL(group.String())
	addLikeWindows(t, root, deny)
	before2, _, _ := readFolder(root)
	if err := addToFolder(root, deny); err != nil { // twice: nothing more is added
		t.Fatal(err)
	}
	if after2, _, _ := readFolder(root); after2 != before2 {
		t.Error("adding the entries twice changed the root")
	}
	if _, err := os.ReadDir(root); err == nil {
		t.Error("the root can be listed")
	}
	if _, err := os.Stat(root); err != nil {
		t.Errorf("the root cannot be passed through: %v", err)
	}
	if _, err := os.ReadFile(filepath.Join(root, "c.txt")); err == nil {
		t.Error("a file in the root can be read")
	}
	if _, err := os.ReadDir(sibling); err == nil {
		t.Error("the sibling can be listed")
	}
	if _, err := os.ReadFile(filepath.Join(sibling, "b.txt")); err == nil {
		t.Error("a file in the sibling can be read")
	}
	if _, err := os.ReadFile(filepath.Join(deep, "a.txt")); err != nil {
		t.Errorf("the child's file cannot be read: %v", err)
	}
	if err := os.WriteFile(filepath.Join(deep, "new.txt"), []byte("y"), 0o644); err != nil {
		t.Errorf("the child cannot be written: %v", err)
	}
	if err := os.Remove(filepath.Join(deep, "new.txt")); err != nil {
		t.Errorf("a file the run made cannot be deleted: %v", err)
	}
	if _, err := os.ReadDir(child); err != nil {
		t.Errorf("the child cannot be listed: %v", err)
	}
	// A run whose cwd is deep inside gets there without rights on the folders above (bypass traverse).
	old, _ := os.Getwd()
	if err := os.Chdir(deep); err != nil {
		t.Errorf("cannot reach the cwd: %v", err)
	} else {
		if _, err := os.ReadFile("a.txt"); err != nil {
			t.Errorf("cannot read in the cwd: %v", err)
		}
		_ = os.Chdir(old)
	}
	if _, list, _ := readACEs(sibling); OpensToAll(list) {
		t.Error("the sibling counts as open to all")
	}
	cleanup()
	for _, p := range paths {
		if got := sddlOf(t, p); got != before[p] {
			t.Errorf("%s: %s, was %s", p, got, before[p])
		}
	}
}
