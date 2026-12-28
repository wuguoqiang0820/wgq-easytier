package easytier

import (
	"bufio"
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// PhysicalRouteInfo identifies the host's primary non-TUN physical IPv4 interface.
type PhysicalRouteInfo struct {
	IP        net.IP
	Interface string
}

// BypassMappingSnapshot reports live local->remote relay mapping and traffic counters.
type BypassMappingSnapshot struct {
	Scheme      string `json:"scheme"`
	LocalAddr   string `json:"localAddr"`
	RemoteAddr  string `json:"remoteAddr"`
	TxBytes     int64  `json:"txBytes"`
	RxBytes     int64  `json:"rxBytes"`
	ActiveConns int64  `json:"activeConns"`
}

type bypassMapping struct {
	scheme      string
	localAddr   string
	remoteAddr  string
	txBytes     atomic.Int64
	rxBytes     atomic.Int64
	activeConns atomic.Int64
}

// DetectPhysicalOutboundIPv4 locates the host's primary physical outbound IPv4 address
// (explicitly ignoring TUN/TAP/proxy/container/loopback interfaces and 198.18.0.0/15 fake-IPs).
// On Linux it reads the kernel's main routing table (/proc/net/route), which remains intact
// even when policy-routed TUN proxies (Clash/Mihomo/sing-box) divert unbound sockets to another table.
func DetectPhysicalOutboundIPv4() (PhysicalRouteInfo, error) {
	if runtime.GOOS == "linux" {
		if info, err := detectLinuxMainDefaultRoute("/proc/net/route"); err == nil {
			return info, nil
		}
	}
	return detectFallbackPhysicalIPv4()
}

type linuxDefaultRoute struct {
	iface  string
	metric int
}

func detectLinuxMainDefaultRoute(procRoutePath string) (PhysicalRouteInfo, error) {
	f, err := os.Open(procRoutePath)
	if err != nil {
		return PhysicalRouteInfo{}, err
	}
	defer f.Close()

	var candidates []linuxDefaultRoute
	sc := bufio.NewScanner(f)
	lineNo := 0
	for sc.Scan() {
		lineNo++
		if lineNo == 1 {
			continue // header
		}
		fields := strings.Fields(sc.Text())
		if len(fields) < 8 {
			continue
		}
		iface := fields[0]
		dest := fields[1]
		flagsVal, err := strconv.ParseUint(fields[3], 16, 32)
		if err != nil {
			continue
		}
		// Default route: dest == 00000000, RTF_UP (0x1) && RTF_GATEWAY (0x2)
		if dest != "00000000" || (flagsVal&0x3) != 0x3 {
			continue
		}
		metric, _ := strconv.Atoi(fields[6])
		candidates = append(candidates, linuxDefaultRoute{iface: iface, metric: metric})
	}
	sort.Slice(candidates, func(i, j int) bool {
		return candidates[i].metric < candidates[j].metric
	})
	for _, cand := range candidates {
		if isVirtualInterfaceName(cand.iface) {
			continue
		}
		ifi, err := net.InterfaceByName(cand.iface)
		if err != nil {
			continue
		}
		if ip := pickPhysicalIPv4FromIface(ifi); ip != nil {
			return PhysicalRouteInfo{IP: ip, Interface: ifi.Name}, nil
		}
	}
	return PhysicalRouteInfo{}, errors.New("未在主路由表找到可用的物理网卡默认路由")
}

func detectFallbackPhysicalIPv4() (PhysicalRouteInfo, error) {
	ifaces, err := net.Interfaces()
	if err != nil {
		return PhysicalRouteInfo{}, err
	}
	// Prefer the OS-selected egress interface via a non-transmitting UDP route probe,
	// as long as the chosen local IP belongs to a non-virtual, non-P2P physical adapter.
	if probeConn, err := net.DialTimeout("udp4", "223.5.5.5:53", 500*time.Millisecond); err == nil {
		localAddr, ok := probeConn.LocalAddr().(*net.UDPAddr)
		_ = probeConn.Close()
		if ok && localAddr != nil && isUsablePhysicalIPv4(localAddr.IP) {
			probeIP := localAddr.IP.To4()
			for i := range ifaces {
				ifi := &ifaces[i]
				if isVirtualInterfaceName(ifi.Name) {
					continue
				}
				if ip := pickPhysicalIPv4FromIface(ifi); ip != nil && ip.Equal(probeIP) {
					return PhysicalRouteInfo{IP: ip, Interface: ifi.Name}, nil
				}
			}
		}
	}
	for i := range ifaces {
		ifi := &ifaces[i]
		if isVirtualInterfaceName(ifi.Name) {
			continue
		}
		if ip := pickPhysicalIPv4FromIface(ifi); ip != nil {
			return PhysicalRouteInfo{IP: ip, Interface: ifi.Name}, nil
		}
	}
	return PhysicalRouteInfo{}, errors.New("未找到可用的物理出口网卡 IPv4 地址")
}

func pickPhysicalIPv4FromIface(ifi *net.Interface) net.IP {
	if ifi == nil {
		return nil
	}
	if (ifi.Flags & net.FlagUp) == 0 {
		return nil
	}
	if (ifi.Flags & net.FlagLoopback) != 0 {
		return nil
	}
	// TUN / WireGuard / VPN / proxy interfaces on Linux/macOS carry IFF_POINTOPOINT
	if (ifi.Flags & net.FlagPointToPoint) != 0 {
		return nil
	}
	addrs, err := ifi.Addrs()
	if err != nil {
		return nil
	}
	for _, a := range addrs {
		var ip net.IP
		switch v := a.(type) {
		case *net.IPNet:
			ip = v.IP
		case *net.IPAddr:
			ip = v.IP
		}
		ip4 := ip.To4()
		if ip4 == nil || !isUsablePhysicalIPv4(ip4) {
			continue
		}
		return ip4
	}
	return nil
}

func isVirtualInterfaceName(name string) bool {
	low := strings.ToLower(strings.TrimSpace(name))
	if low == "" {
		return true
	}
	for _, p := range []string{
		"lo", "tun", "tap", "utun", "wg", "tailscale", "zt",
		"docker", "br-", "veth", "virbr", "cni", "flannel", "kube",
		"vmnet", "vboxnet", "vethernet", "vmware", "virtualbox",
		"bridge", "podman", "lxcbr", "incusbr", "dummy",
		"mihomo", "clash", "sing", "meta", "nekoray", "v2ray", "xray",
		"easytier", "et_", "___",
	} {
		if low == p || strings.HasPrefix(low, p) {
			return true
		}
	}
	return false
}

// isFakeIPv4 reports whether ip falls inside 198.18.0.0/15 (RFC 2544, used by Fake-IP TUN proxies).
func isFakeIPv4(ip net.IP) bool {
	ip4 := ip.To4()
	if ip4 == nil {
		return false
	}
	return ip4[0] == 198 && (ip4[1] == 18 || ip4[1] == 19)
}

func isUsablePhysicalIPv4(ip net.IP) bool {
	ip4 := ip.To4()
	if ip4 == nil {
		return false
	}
	if ip4.IsLoopback() || ip4.IsLinkLocalUnicast() || ip4.IsLinkLocalMulticast() || ip4.IsMulticast() || ip4.IsUnspecified() {
		return false
	}
	if isFakeIPv4(ip4) {
		return false
	}
	return true
}

// BypassGroup runs local loopback TCP/UDP forwarders whose upstream sockets bind to the
// host's physical outbound IPv4 address. On Linux (where TUN proxies divert unbound sockets
// via `from 0.0.0.0 iif lo lookup <table>`), binding the physical NIC source IP causes both
// TCP and UDP packets to route straight through the physical NIC via the main table —
// working identically whether a host TUN proxy is turned on or off, without requiring root.
type BypassGroup struct {
	ctx    context.Context
	cancel context.CancelFunc
	logf   func(string)

	routeMu sync.RWMutex
	route   PhysicalRouteInfo

	mu       sync.Mutex
	closers  []io.Closer
	mappings []*bypassMapping
	closed   bool
}

// NewBypassGroup builds local bypass relays for supported peer URIs (tcp, udp, ws, wg)
// and returns the rewritten peer list that easytier-core should connect to.
func NewBypassGroup(peers []string, logf func(string)) (*BypassGroup, []string, error) {
	info, err := DetectPhysicalOutboundIPv4()
	if err != nil {
		return nil, peers, err
	}
	return newBypassGroupWithRoute(peers, info, logf)
}

func newBypassGroupWithRoute(peers []string, info PhysicalRouteInfo, logf func(string)) (*BypassGroup, []string, error) {
	if logf == nil {
		logf = func(string) {}
	}
	ctx, cancel := context.WithCancel(context.Background())
	g := &BypassGroup{
		ctx:    ctx,
		cancel: cancel,
		logf:   logf,
		route:  info,
	}
	rewritten := make([]string, 0, len(peers))
	mappedCount := 0
	for _, raw := range peers {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		nextURI, mapped, err := g.addPeer(raw)
		if err != nil {
			g.logf(fmt.Sprintf("绕过通道跳过 %s: %v", raw, err))
			rewritten = append(rewritten, raw)
			continue
		}
		if mapped {
			mappedCount++
		}
		rewritten = append(rewritten, nextURI)
	}
	if mappedCount == 0 {
		g.Close()
		return nil, peers, errors.New("未匹配到可绕过转发的 TCP/UDP 节点地址")
	}
	return g, rewritten, nil
}

func (g *BypassGroup) SourceIP() string {
	g.routeMu.RLock()
	defer g.routeMu.RUnlock()
	if g.route.IP == nil {
		return ""
	}
	return g.route.IP.String()
}

func (g *BypassGroup) Interface() string {
	g.routeMu.RLock()
	defer g.routeMu.RUnlock()
	return g.route.Interface
}

func (g *BypassGroup) currentSourceIP() net.IP {
	g.routeMu.RLock()
	ip := g.route.IP
	g.routeMu.RUnlock()
	return ip
}

func (g *BypassGroup) refreshRoute() net.IP {
	info, err := DetectPhysicalOutboundIPv4()
	if err != nil || info.IP == nil {
		return g.currentSourceIP()
	}
	g.routeMu.Lock()
	g.route = info
	g.routeMu.Unlock()
	return info.IP
}

func (g *BypassGroup) trackCloser(c io.Closer) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.closed {
		_ = c.Close()
		return
	}
	g.closers = append(g.closers, c)
}

func (g *BypassGroup) addMapping(scheme, localAddr, remoteAddr string) *bypassMapping {
	m := &bypassMapping{
		scheme:     scheme,
		localAddr:  localAddr,
		remoteAddr: remoteAddr,
	}
	g.mu.Lock()
	g.mappings = append(g.mappings, m)
	g.mu.Unlock()
	return m
}

// Snapshots returns a point-in-time view of all active bypass relays and their byte counters.
func (g *BypassGroup) Snapshots() []BypassMappingSnapshot {
	if g == nil {
		return nil
	}
	g.mu.Lock()
	list := append([]*bypassMapping(nil), g.mappings...)
	g.mu.Unlock()
	out := make([]BypassMappingSnapshot, 0, len(list))
	for _, m := range list {
		out = append(out, BypassMappingSnapshot{
			Scheme:      m.scheme,
			LocalAddr:   m.localAddr,
			RemoteAddr:  m.remoteAddr,
			TxBytes:     m.txBytes.Load(),
			RxBytes:     m.rxBytes.Load(),
			ActiveConns: m.activeConns.Load(),
		})
	}
	return out
}

func (g *BypassGroup) Close() {
	g.cancel()
	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return
	}
	g.closed = true
	closers := g.closers
	g.closers = nil
	g.mu.Unlock()
	for _, c := range closers {
		_ = c.Close()
	}
}

func (g *BypassGroup) addPeer(rawURI string) (string, bool, error) {
	u, err := url.Parse(rawURI)
	if err != nil || u.Host == "" {
		return rawURI, false, fmt.Errorf("无效 peer URI")
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "tcp", "ws", "udp", "wg":
	default:
		// Leave wss/quic/ring/etc. untouched (e.g. TLS SNI depends on hostname)
		return rawURI, false, nil
	}
	host, portStr, err := net.SplitHostPort(u.Host)
	if err != nil || host == "" || portStr == "" {
		return rawURI, false, fmt.Errorf("缺少主机或端口")
	}
	if ip := net.ParseIP(host); ip != nil {
		if ip.To4() == nil {
			// Only IPv4 bypass is handled here; keep IPv6 direct
			return rawURI, false, nil
		}
		if ip.IsLoopback() || isFakeIPv4(ip) {
			return rawURI, false, nil
		}
	} else if scheme == "ws" {
		// Rewriting ws://hostname:port to 127.0.0.1:<port> would alter the HTTP Host header
		// required by domain-based WebSocket reverse proxies; keep hostname WS peers direct.
		return rawURI, false, nil
	}
	targetAddr := net.JoinHostPort(host, portStr)

	if scheme == "tcp" || scheme == "ws" {
		localAddr, err := g.startTCPForwarder(scheme, targetAddr)
		if err != nil {
			return rawURI, false, err
		}
		cloned := *u
		cloned.Host = localAddr
		return cloned.String(), true, nil
	}

	localAddr, err := g.startUDPForwarder(scheme, targetAddr)
	if err != nil {
		return rawURI, false, err
	}
	cloned := *u
	cloned.Host = localAddr
	return cloned.String(), true, nil
}

func (g *BypassGroup) dialBypassTCP(ctx context.Context, targetAddr string) (net.Conn, error) {
	srcIP := g.currentSourceIP()
	dialWithIP := func(ip net.IP) (net.Conn, error) {
		d := &net.Dialer{
			Timeout:   8 * time.Second,
			KeepAlive: 30 * time.Second,
		}
		if ip != nil {
			d.LocalAddr = &net.TCPAddr{IP: ip, Port: 0}
		}
		return d.DialContext(ctx, "tcp4", targetAddr)
	}

	// Guard against fake-IP DNS resolution when target is a hostname
	host, port, err := net.SplitHostPort(targetAddr)
	if err == nil && net.ParseIP(host) == nil {
		if ips, lerr := net.DefaultResolver.LookupIP(ctx, "ip4", host); lerr == nil && len(ips) > 0 {
			if isFakeIPv4(ips[0]) {
				// Fake-IP only exists inside the host TUN; cannot bypass-bind to physical NIC
				return (&net.Dialer{Timeout: 8 * time.Second}).DialContext(ctx, "tcp4", targetAddr)
			}
			targetAddr = net.JoinHostPort(ips[0].String(), port)
		}
	}

	conn, err := dialWithIP(srcIP)
	if err == nil {
		return conn, nil
	}
	// Physical IP might have changed (e.g. Wi-Fi reconnect); refresh once and retry
	if newIP := g.refreshRoute(); newIP != nil && !newIP.Equal(srcIP) {
		if conn2, err2 := dialWithIP(newIP); err2 == nil {
			return conn2, nil
		}
	}
	return nil, err
}

func (g *BypassGroup) startTCPForwarder(scheme, targetAddr string) (string, error) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	g.trackCloser(ln)
	m := g.addMapping(scheme, ln.Addr().String(), targetAddr)

	go func() {
		for {
			clientConn, err := ln.Accept()
			if err != nil {
				return
			}
			go g.pipeTCP(clientConn, targetAddr, m)
		}
	}()
	return ln.Addr().String(), nil
}

type countingWriter struct {
	w io.Writer
	n *atomic.Int64
}

func (cw countingWriter) Write(p []byte) (int, error) {
	n, err := cw.w.Write(p)
	if n > 0 {
		cw.n.Add(int64(n))
	}
	return n, err
}

func (g *BypassGroup) pipeTCP(clientConn net.Conn, targetAddr string, m *bypassMapping) {
	defer clientConn.Close()
	upConn, err := g.dialBypassTCP(g.ctx, targetAddr)
	if err != nil {
		return
	}
	defer upConn.Close()
	m.activeConns.Add(1)
	defer m.activeConns.Add(-1)

	done := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(countingWriter{w: upConn, n: &m.txBytes}, clientConn)
		if tc, ok := upConn.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		}
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(countingWriter{w: clientConn, n: &m.rxBytes}, upConn)
		if tc, ok := clientConn.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		}
		done <- struct{}{}
	}()
	remaining := 2
	for remaining > 0 {
		select {
		case <-done:
			remaining--
		case <-g.ctx.Done():
			_ = clientConn.Close()
			_ = upConn.Close()
			for remaining > 0 {
				<-done
				remaining--
			}
			return
		}
	}
}

const maxUDPBypassSessions = 256

type udpBypassSession struct {
	upConn   *net.UDPConn
	srcIP    net.IP
	lastSeen time.Time
}

func (g *BypassGroup) dialBypassUDP(ctx context.Context, targetAddr string) (*net.UDPConn, net.IP, error) {
	host, portStr, err := net.SplitHostPort(targetAddr)
	if err != nil {
		return nil, nil, err
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port < 1 || port > 65535 {
		return nil, nil, fmt.Errorf("无效 UDP 端口: %s", portStr)
	}
	var ip4 net.IP
	if parsed := net.ParseIP(host); parsed != nil {
		ip4 = parsed.To4()
	} else {
		resolveCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		ips, lerr := net.DefaultResolver.LookupIP(resolveCtx, "ip4", host)
		cancel()
		if lerr != nil || len(ips) == 0 {
			if lerr != nil {
				return nil, nil, lerr
			}
			return nil, nil, fmt.Errorf("未解析到 IPv4 地址: %s", host)
		}
		ip4 = ips[0].To4()
	}
	if ip4 == nil {
		return nil, nil, fmt.Errorf("仅支持 IPv4 UDP 绕过目标: %s", targetAddr)
	}
	remoteAddr := &net.UDPAddr{IP: ip4, Port: port}
	if isFakeIPv4(remoteAddr.IP) {
		c, err := net.DialUDP("udp4", nil, remoteAddr)
		return c, nil, err
	}
	srcIP := g.currentSourceIP()
	conn, err := net.DialUDP("udp4", &net.UDPAddr{IP: srcIP, Port: 0}, remoteAddr)
	if err == nil {
		return conn, srcIP, nil
	}
	if newIP := g.refreshRoute(); newIP != nil && !newIP.Equal(srcIP) {
		if conn2, err2 := net.DialUDP("udp4", &net.UDPAddr{IP: newIP, Port: 0}, remoteAddr); err2 == nil {
			return conn2, newIP, nil
		}
	}
	return nil, nil, err
}

func (g *BypassGroup) startUDPForwarder(scheme, targetAddr string) (string, error) {
	pc, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		return "", err
	}
	g.trackCloser(pc)
	m := g.addMapping(scheme, pc.LocalAddr().String(), targetAddr)

	var mu sync.Mutex
	sessions := make(map[string]*udpBypassSession)
	closed := false

	closeAllSessions := func() {
		mu.Lock()
		closed = true
		for k, s := range sessions {
			_ = s.upConn.Close()
			delete(sessions, k)
		}
		m.activeConns.Store(0)
		mu.Unlock()
	}

	// Idle UDP session sweeper
	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-g.ctx.Done():
				closeAllSessions()
				return
			case <-ticker.C:
				cutoff := time.Now().Add(-120 * time.Second)
				curSrc := g.currentSourceIP()
				mu.Lock()
				for k, s := range sessions {
					staleSrc := s.srcIP != nil && curSrc != nil && !s.srcIP.Equal(curSrc)
					if s.lastSeen.Before(cutoff) || staleSrc {
						_ = s.upConn.Close()
						delete(sessions, k)
					}
				}
				m.activeConns.Store(int64(len(sessions)))
				mu.Unlock()
			}
		}
	}()

	go func() {
		defer closeAllSessions()
		buf := make([]byte, 64*1024)
		for {
			n, clientAddr, err := pc.ReadFromUDP(buf)
			if err != nil {
				return
			}
			key := clientAddr.String()
			curSrc := g.currentSourceIP()

			mu.Lock()
			if closed {
				mu.Unlock()
				return
			}
			sess, ok := sessions[key]
			if ok && sess.srcIP != nil && curSrc != nil && !sess.srcIP.Equal(curSrc) {
				_ = sess.upConn.Close()
				delete(sessions, key)
				m.activeConns.Store(int64(len(sessions)))
				ok = false
				sess = nil
			}
			var up *net.UDPConn
			if ok {
				sess.lastSeen = time.Now()
				up = sess.upConn
				mu.Unlock()
			} else {
				if len(sessions) >= maxUDPBypassSessions {
					mu.Unlock()
					continue
				}
				mu.Unlock()

				upConn, boundIP, dialErr := g.dialBypassUDP(g.ctx, targetAddr)
				if dialErr != nil {
					continue
				}
				mu.Lock()
				if closed {
					mu.Unlock()
					_ = upConn.Close()
					return
				}
				if existing, exists := sessions[key]; exists {
					existing.lastSeen = time.Now()
					up = existing.upConn
					mu.Unlock()
					_ = upConn.Close()
				} else {
					sess = &udpBypassSession{upConn: upConn, srcIP: boundIP, lastSeen: time.Now()}
					sessions[key] = sess
					m.activeConns.Store(int64(len(sessions)))
					up = upConn
					mu.Unlock()

					go func(cAddr *net.UDPAddr, cKey string, uConn *net.UDPConn) {
						rbuf := make([]byte, 64*1024)
						for {
							rn, rerr := uConn.Read(rbuf)
							if rerr != nil {
								mu.Lock()
								if cur, exists := sessions[cKey]; exists && cur.upConn == uConn {
									delete(sessions, cKey)
									m.activeConns.Store(int64(len(sessions)))
								}
								mu.Unlock()
								_ = uConn.Close()
								return
							}
							mu.Lock()
							if cur, exists := sessions[cKey]; exists && cur.upConn == uConn {
								cur.lastSeen = time.Now()
							}
							mu.Unlock()
							if wn, werr := pc.WriteToUDP(rbuf[:rn], cAddr); werr == nil && wn > 0 {
								m.rxBytes.Add(int64(wn))
							}
						}
					}(clientAddr, key, upConn)
				}
			}

			if wn, werr := up.Write(buf[:n]); werr == nil && wn > 0 {
				m.txBytes.Add(int64(wn))
			} else if werr != nil {
				// Evict broken UDP socket (e.g. after Wi-Fi/NIC IP change) so next packet re-dials.
				mu.Lock()
				if cur, exists := sessions[key]; exists && cur.upConn == up {
					delete(sessions, key)
					m.activeConns.Store(int64(len(sessions)))
				}
				mu.Unlock()
				_ = up.Close()
				_ = g.refreshRoute()
			}
		}
	}()

	return pc.LocalAddr().String(), nil
}

// hexIPv4LittleEndian is kept only for clarity/testing if needed.
var _ = hex.DecodeString
