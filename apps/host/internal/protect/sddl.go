package protect

import (
	"fmt"
	"regexp"
	"strings"
)

// Access masks for folders (winnt.h).
const (
	// MaskModify is read, write, run and delete: what Explorer calls Modify.
	MaskModify = 0x1301BF
	// MaskRead is read and run (Explorer's Read & execute).
	MaskRead = 0x1200A9
	// MaskTraverse lets a user pass through a folder and read its attributes, without listing it.
	MaskTraverse = 0x100000 | 0x80 | 0x20 // SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_TRAVERSE
)

const (
	sidSystem = "S-1-5-18"
	sidAdmins = "S-1-5-32-544"
)

var sidPattern = regexp.MustCompile(`^S-1-[0-9]+(-[0-9]+)+$`)

// ValidSID reports whether s is a SID in text form, like S-1-5-21-1-2-3-1001.
func ValidSID(s string) bool { return sidPattern.MatchString(s) }

func ace(sid string, mask uint32, inherit bool) string {
	flags := ""
	if inherit {
		flags = "OICI"
	}
	return fmt.Sprintf("(A;%s;0x%x;;;%s)", flags, mask, sid)
}

// PrivateFolderSDDL is the DACL a client folder gets: protected, so nothing it inherited (a drive's
// "Authenticated Users: Modify", for one) lets another workspace's user in. SYSTEM, the Administrators and
// the owner keep full control; the workspace's user gets Modify, or Read for a folder it only reads.
func PrivateFolderSDDL(owner, user string, write bool) (string, error) {
	if !ValidSID(owner) || !ValidSID(user) {
		return "", fmt.Errorf("bad SID")
	}
	mask := uint32(MaskRead)
	if write {
		mask = MaskModify
	}
	return "D:PAI" + ace(sidSystem, 0x1F01FF, true) + ace(sidAdmins, 0x1F01FF, true) + ace(owner, 0x1F01FF, true) +
		ace(user, mask, true), nil
}

// PipeSDDL is the service pipe's DACL: SYSTEM and the owner only. No workspace user may open it, so no run
// can ask for a run as another workspace's user.
func PipeSDDL(owner string) (string, error) {
	if !ValidSID(owner) {
		return "", fmt.Errorf("bad SID")
	}
	return "D:P" + ace(sidSystem, 0x1F01FF, false) + ace(owner, 0x12019F, false), nil
}

// StateDirSDDL is the DACL of the service's own folder, where it keeps its state: SYSTEM and the
// Administrators only.
const StateDirSDDL = "D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"

// FirewallRules is the PowerShell that sets the service's firewall rules for the group: no private network
// and no LAN, no loopback but majhi's own port, the public internet open (the same rules as a runner
// container's netguard). It removes the rules it set before, so it can run again when the port changes.
func FirewallRules(groupSID string, port int) (string, error) {
	if !ValidSID(groupSID) {
		return "", fmt.Errorf("bad SID")
	}
	user := "D:(A;;CC;;;" + groupSID + ")"
	group := "majhi client protection"
	rule := func(name, extra string) string {
		return "New-NetFirewallRule -DisplayName '" + name + "' -Group '" + group +
			"' -Direction Outbound -Action Block -LocalUser '" + user + "' " + extra + " | Out-Null"
	}
	lines := []string{
		"$ErrorActionPreference = 'Stop'",
		"Get-NetFirewallRule -Group '" + group + "' -ErrorAction SilentlyContinue | Remove-NetFirewallRule",
		rule("majhi: client workspaces reach no private network",
			"-RemoteAddress LocalSubnet,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,169.254.0.0/16,fc00::/7,fe80::/10"),
		rule("majhi: client workspaces reach no local UDP", "-Protocol UDP -RemoteAddress 127.0.0.0/8,::1"),
	}
	if ranges := PortsBut(port); ranges != "" {
		lines = append(lines, rule("majhi: client workspaces reach only majhi locally",
			"-Protocol TCP -RemoteAddress 127.0.0.0/8,::1 -RemotePort "+ranges))
	}
	if port <= 0 || port > 65535 {
		lines = append(lines, rule("majhi: client workspaces reach nothing locally", "-RemoteAddress 127.0.0.0/8,::1"))
	}
	return strings.Join(lines, "\n"), nil
}

// PortsBut is every TCP port but port, as firewall ranges like 1-7069,7071-65535. Empty for no valid port.
func PortsBut(port int) string {
	if port <= 0 || port > 65535 {
		return ""
	}
	var parts []string
	if port > 1 {
		parts = append(parts, rangeText(1, port-1))
	}
	if port < 65535 {
		parts = append(parts, rangeText(port+1, 65535))
	}
	return strings.Join(parts, ",")
}

func rangeText(from, to int) string {
	if from == to {
		return fmt.Sprint(from)
	}
	return fmt.Sprintf("%d-%d", from, to)
}
