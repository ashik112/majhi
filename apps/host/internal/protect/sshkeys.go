package protect

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
)

// The elevated step also turns Windows' own SSH agent on, but only for an owner who needs it: a key with a
// passphrase. A key without one needs no agent, so majhi never asks for it.

// KeyHasPassphrase reports whether a private key file's text is locked with a passphrase: OpenSSH's own format
// with a cipher other than "none", or an encrypted PEM key.
func KeyHasPassphrase(text string) bool {
	if strings.Contains(text, "ENCRYPTED") {
		return true
	}
	const begin, end = "-----BEGIN OPENSSH PRIVATE KEY-----", "-----END OPENSSH PRIVATE KEY-----"
	i, j := strings.Index(text, begin), strings.Index(text, end)
	if i < 0 || j < i {
		return false
	}
	body := strings.Join(strings.Fields(text[i+len(begin):j]), "")
	data, err := base64.StdEncoding.DecodeString(body)
	if err != nil {
		return false
	}
	magic := []byte("openssh-key-v1\x00")
	if !bytes.HasPrefix(data, magic) || len(data) < len(magic)+4 {
		return false
	}
	rest := data[len(magic):]
	n := binary.BigEndian.Uint32(rest)
	if uint64(n) > uint64(len(rest)-4) {
		return false
	}
	return string(rest[4:4+n]) != "none"
}

// LockedKey reports whether the owner has an SSH key with a passphrase in ~/.ssh: a file with a `.pub` beside it.
func LockedKey(home string) bool {
	dir := filepath.Join(home, ".ssh")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || !strings.HasSuffix(name, ".pub") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, strings.TrimSuffix(name, ".pub")))
		if err == nil && len(data) < 64*1024 && KeyHasPassphrase(string(data)) {
			return true
		}
	}
	return false
}
