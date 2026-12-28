package easytier

import (
	"fmt"
	"io"
	"net"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestVirtualInterfaceAndFakeIPHelpers(t *testing.T) {
	for _, name := range []string{"lo", "tun0", "utun3", "docker0", "veth123", "virbr0", "_________"} {
		if !isVirtualInterfaceName(name) {
			t.Fatalf("expected %q to be classified as virtual interface", name)
		}
	}
	for _, name := range []string{"wlp130s0", "eth0", "enp3s0", "en0"} {
		if isVirtualInterfaceName(name) {
			t.Fatalf("expected %q to be classified as physical interface", name)
		}
	}
	if !isFakeIPv4(net.IPv4(198, 18, 0, 1)) || !isFakeIPv4(net.IPv4(198, 19, 255, 1)) {
		t.Fatalf("expected 198.18.0.0/15 to be detected as Fake-IP")
	}
	if isFakeIPv4(net.IPv4(192, 168, 1, 7)) || isFakeIPv4(net.IPv4(120, 24, 179, 52)) {
		t.Fatalf("unexpected Fake-IP detection on real IPv4")
	}
	if isUsablePhysicalIPv4(net.IPv4(198, 18, 0, 0)) || isUsablePhysicalIPv4(net.IPv4(127, 0, 0, 1)) {
		t.Fatalf("loopback/fake-ip must not be usable physical IP")
	}
	if !isUsablePhysicalIPv4(net.IPv4(192, 168, 1, 7)) {
		t.Fatalf("expected LAN IPv4 to be usable physical IP")
	}
}

func TestBypassGroupTCPAndUDPForwarding(t *testing.T) {
	// Start local echo TCP server bound to 127.0.0.2 (non-127.0.0.1 loopback check bypasses only 127.0.0.0/8,
	// so test addPeer + startTCPForwarder/startUDPForwarder directly).
	tcpLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("tcp listen: %v", err)
	}
	defer tcpLn.Close()
	go func() {
		for {
			c, err := tcpLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	udpEcho, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		t.Fatalf("udp listen: %v", err)
	}
	defer udpEcho.Close()
	go func() {
		buf := make([]byte, 2048)
		for {
			n, addr, err := udpEcho.ReadFromUDP(buf)
			if err != nil {
				return
			}
			_, _ = udpEcho.WriteToUDP(buf[:n], addr)
		}
	}()

	// Use 127.0.0.1 as simulated source IP to test end-to-end TCP/UDP relay mechanics.
	g, rewritten, err := newBypassGroupWithRoute(
		[]string{
			"tcp://203.0.113.10:18083",
			"udp://203.0.113.10:18083",
			"wss://example.com:11012/ws",
			"tcp://198.18.0.5:18083",
		},
		PhysicalRouteInfo{IP: net.IPv4(127, 0, 0, 1), Interface: "lo0"},
		nil,
	)
	if err != nil {
		t.Fatalf("newBypassGroupWithRoute: %v", err)
	}
	defer g.Close()

	if len(rewritten) != 4 {
		t.Fatalf("expected 4 peers, got %d: %v", len(rewritten), rewritten)
	}
	for i, wantScheme := range []string{"tcp", "udp"} {
		u, err := url.Parse(rewritten[i])
		if err != nil || u.Scheme != wantScheme || !strings.HasPrefix(u.Host, "127.0.0.1:") {
			t.Fatalf("peer %d should be rewritten to loopback %s, got %q", i, wantScheme, rewritten[i])
		}
	}
	if rewritten[2] != "wss://example.com:11012/ws" {
		t.Fatalf("wss peer should stay untouched, got %q", rewritten[2])
	}
	if rewritten[3] != "tcp://198.18.0.5:18083" {
		t.Fatalf("fake-ip peer should stay untouched, got %q", rewritten[3])
	}

	// Test live TCP echo through startTCPForwarder
	tcpLocal, err := g.startTCPForwarder("tcp", tcpLn.Addr().String())
	if err != nil {
		t.Fatalf("startTCPForwarder: %v", err)
	}
	c, err := net.DialTimeout("tcp4", tcpLocal, 2*time.Second)
	if err != nil {
		t.Fatalf("dial tcp forwarder: %v", err)
	}
	defer c.Close()
	msg := "hello-bypass-tcp"
	if _, err := c.Write([]byte(msg)); err != nil {
		t.Fatalf("tcp write: %v", err)
	}
	_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
	buf := make([]byte, len(msg))
	if _, err := io.ReadFull(c, buf); err != nil || string(buf) != msg {
		t.Fatalf("tcp echo mismatch: got=%q err=%v", string(buf), err)
	}

	// Test live UDP echo through startUDPForwarder
	udpLocal, err := g.startUDPForwarder("udp", udpEcho.LocalAddr().String())
	if err != nil {
		t.Fatalf("startUDPForwarder: %v", err)
	}
	uAddr, _ := net.ResolveUDPAddr("udp4", udpLocal)
	uc, err := net.DialUDP("udp4", nil, uAddr)
	if err != nil {
		t.Fatalf("dial udp forwarder: %v", err)
	}
	defer uc.Close()
	umsg := fmt.Sprintf("hello-bypass-udp-%d", time.Now().UnixNano())
	if _, err := uc.Write([]byte(umsg)); err != nil {
		t.Fatalf("udp write: %v", err)
	}
	_ = uc.SetReadDeadline(time.Now().Add(2 * time.Second))
	ubuf := make([]byte, 256)
	n, err := uc.Read(ubuf)
	if err != nil || string(ubuf[:n]) != umsg {
		t.Fatalf("udp echo mismatch: got=%q err=%v", string(ubuf[:n]), err)
	}
}
