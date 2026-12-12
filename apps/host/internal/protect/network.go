package protect

import (
	"fmt"
	"net/netip"
)

// NetFilter is one Windows Filtering Platform filter of the service, for the workspace users' group: at the
// connect layer, so it covers loopback, which Windows Firewall rules never see.
type NetFilter struct {
	Name string
	V6   bool
	// Permit lets the connection through; otherwise it is blocked. A permit weighs more, so it wins.
	Permit bool
	Weight uint8
	// Nets are the remote addresses it matches (any of them).
	Nets []netip.Prefix
	// TCPPort, when set, narrows it to TCP to that remote port.
	TCPPort uint16
}

// privateV4 and privateV6 are what a client run never reaches: loopback, private and LAN ranges, the carrier
// range and link-local (the runner container's netguard refuses the same).
var (
	privateV4 = []string{"127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16"}
	privateV6 = []string{"::1/128", "fc00::/7", "fe80::/10"}
)

func prefixes(list []string) []netip.Prefix {
	out := make([]netip.Prefix, len(list))
	for i, s := range list {
		out[i] = netip.MustParsePrefix(s)
	}
	return out
}

// NetFilters are the service's filters for majhi's port: no loopback, private or LAN address, except TCP to
// majhi's own port on loopback. The public internet is not matched, so it stays open. With no port known yet,
// loopback is closed entirely.
func NetFilters(port int) []NetFilter {
	filters := []NetFilter{
		{Name: "majhi: client workspaces reach no local or private IPv4 address", Weight: 10, Nets: prefixes(privateV4)},
		{Name: "majhi: client workspaces reach no local or private IPv6 address", V6: true, Weight: 10, Nets: prefixes(privateV6)},
	}
	if port > 0 && port <= 65535 {
		filters = append(filters,
			NetFilter{Name: fmt.Sprintf("majhi: client workspaces reach majhi on 127.0.0.0/8 port %d", port), Permit: true,
				Weight: 15, Nets: prefixes([]string{"127.0.0.0/8"}), TCPPort: uint16(port)},
			NetFilter{Name: fmt.Sprintf("majhi: client workspaces reach majhi on ::1 port %d", port), V6: true, Permit: true,
				Weight: 15, Nets: prefixes([]string{"::1/128"}), TCPPort: uint16(port)},
		)
	}
	return filters
}

// GroupMatchSDDL is the security descriptor an ALE user id condition matches: a process whose token holds the
// group gets FWP_ACTRL_MATCH_FILTER (CC) from it.
func GroupMatchSDDL(groupSID string) (string, error) {
	if !ValidSID(groupSID) {
		return "", fmt.Errorf("bad SID")
	}
	return "O:SYG:SYD:(A;;CC;;;" + groupSID + ")", nil
}
