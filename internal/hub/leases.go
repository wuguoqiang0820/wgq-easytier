package hub

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"regexp"
	"sort"
	"strings"
	"time"
)

const (
	maxLeasesPerUser      = 10
	leaseLastSeenInterval = 5 * time.Minute
)

var (
	ErrLeaseNotFound  = errors.New("未找到对应的设备固定 IP 租约")
	ErrLeaseAmbiguous = errors.New("多个账号存在相同 deviceId 的租约，请使用 deviceKey 指定目标")
	ErrLeaseQuota     = errors.New("当前账号已达到最大设备租约配额上限")
	ErrIPConflict     = errors.New("该虚拟 IP 已被其他设备或账号占用")
	deviceIDRe        = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{2,63}$`)
)

// DeviceLease represents a persistent fixed virtual IPv4 assignment bound to (userId + deviceId).
// Hostname is updated dynamically on check-in / profile sync and never used as the primary key.
type DeviceLease struct {
	DeviceKey  string    `json:"deviceKey"`
	UserID     string    `json:"userId"`
	Username   string    `json:"username"`
	DeviceID   string    `json:"deviceId"`
	Hostname   string    `json:"hostname"`
	IPv4       string    `json:"ipv4"`
	Pinned     bool      `json:"pinned"`
	Online     bool      `json:"online,omitempty"`
	CreatedAt  time.Time `json:"createdAt"`
	LastSeenAt time.Time `json:"lastSeenAt"`
}

func parseSubnetBounds(networkCIDR string) (ipNet *net.IPNet, maskBits int, netStart, netEnd uint32, err error) {
	cidr := strings.TrimSpace(networkCIDR)
	if cidr == "" {
		cidr = "10.144.0.0/24"
	}
	_, parsedNet, parseErr := net.ParseCIDR(cidr)
	if parseErr != nil {
		return nil, 0, 0, 0, fmt.Errorf("%w: 无效的网段 CIDR (%s)", ErrInvalidRequest, cidr)
	}
	ip4 := parsedNet.IP.To4()
	if ip4 == nil {
		return nil, 0, 0, 0, fmt.Errorf("%w: 仅支持 IPv4 网段 (%s)", ErrInvalidRequest, cidr)
	}
	ones, bits := parsedNet.Mask.Size()
	if bits != 32 || ones < 16 || ones > 30 {
		return nil, 0, 0, 0, fmt.Errorf("%w: 网段掩码需在 /16 到 /30 之间 (%s)", ErrInvalidRequest, cidr)
	}
	start := binary.BigEndian.Uint32(ip4)
	hostCount := uint32(1) << uint(32-ones)
	end := start + hostCount - 1
	return parsedNet, ones, start, end, nil
}

func ipv4ToUint32(raw string) (uint32, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, false
	}
	if idx := strings.IndexByte(s, '/'); idx > 0 {
		s = s[:idx]
	}
	ip := net.ParseIP(s)
	if ip == nil {
		return 0, false
	}
	ip4 := ip.To4()
	if ip4 == nil {
		return 0, false
	}
	return binary.BigEndian.Uint32(ip4), true
}

func uint32ToIPv4CIDR(v uint32, maskBits int) string {
	var b [4]byte
	binary.BigEndian.PutUint32(b[:], v)
	return fmt.Sprintf("%s/%d", net.IP(b[:]).String(), maskBits)
}

// ValidateLeaseIP validates and normalizes a client fixed IP (accepting either
// "10.144.144.10/24" or bare "10.144.144.10") against the network CIDR and reserved addresses.
func ValidateLeaseIP(rawIP, networkCIDR, serverIPv4 string) (string, uint32, error) {
	ipNet, maskBits, netStart, netEnd, err := parseSubnetBounds(networkCIDR)
	if err != nil {
		return "", 0, err
	}
	s := strings.TrimSpace(rawIP)
	if s == "" {
		return "", 0, fmt.Errorf("%w: 请填写有效的 IPv4 地址", ErrInvalidRequest)
	}
	var ip4 net.IP
	if strings.Contains(s, "/") {
		ip, parsedNet, parseErr := net.ParseCIDR(s)
		if parseErr != nil || ip.To4() == nil {
			return "", 0, fmt.Errorf("%w: 无效的 IPv4 CIDR (%s)", ErrInvalidRequest, s)
		}
		ones, _ := parsedNet.Mask.Size()
		if ones != maskBits {
			return "", 0, fmt.Errorf("%w: 掩码长度需为 /%d (与当前网段 %s 一致)", ErrInvalidRequest, maskBits, networkCIDR)
		}
		ip4 = ip.To4()
	} else {
		ip := net.ParseIP(s)
		if ip == nil || ip.To4() == nil {
			return "", 0, fmt.Errorf("%w: 无效的 IPv4 地址 (%s)", ErrInvalidRequest, s)
		}
		ip4 = ip.To4()
	}
	if !ipNet.Contains(ip4) {
		return "", 0, fmt.Errorf("%w: IP %s 不在当前共享内网网段 %s 内", ErrInvalidRequest, ip4.String(), networkCIDR)
	}
	u32 := binary.BigEndian.Uint32(ip4)
	if u32 == netStart {
		return "", 0, fmt.Errorf("%w: 不能使用网段网络地址 (%s)", ErrInvalidRequest, ip4.String())
	}
	if u32 == netEnd {
		return "", 0, fmt.Errorf("%w: 不能使用网段广播地址 (%s)", ErrInvalidRequest, ip4.String())
	}
	if u32 == netStart+1 {
		return "", 0, fmt.Errorf("%w: %s 为保留位，不能分配给普通设备", ErrInvalidRequest, ip4.String())
	}
	if srvU32, ok := ipv4ToUint32(serverIPv4); ok && u32 == srvU32 {
		return "", 0, fmt.Errorf("%w: %s 为服务端/中转节点占用地址", ErrInvalidRequest, ip4.String())
	}
	return fmt.Sprintf("%s/%d", ip4.String(), maskBits), u32, nil
}

// BuildLeaseIPFromHost builds a normalized CIDR IP from the last host octet (e.g. 10 -> "10.144.144.10/24").
func BuildLeaseIPFromHost(hostOctet int, networkCIDR string) (string, error) {
	_, maskBits, netStart, netEnd, err := parseSubnetBounds(networkCIDR)
	if err != nil {
		return "", err
	}
	if hostOctet <= 1 || int64(hostOctet) >= int64(netEnd-netStart) {
		return "", fmt.Errorf("%w: 主机号 %d 超出网段 %s 范围", ErrInvalidRequest, hostOctet, networkCIDR)
	}
	return uint32ToIPv4CIDR(netStart+uint32(hostOctet), maskBits), nil
}

func makeDeviceKey(userID, deviceID string) string {
	return strings.TrimSpace(userID) + ":" + strings.TrimSpace(deviceID)
}

func validateDeviceID(deviceID string) (string, error) {
	id := strings.TrimSpace(deviceID)
	if !deviceIDRe.MatchString(id) {
		return "", fmt.Errorf("%w: deviceId 格式无效（需为 3-64 位字母/数字/._-）", ErrInvalidRequest)
	}
	return id, nil
}

// EnsureLease returns the persistent fixed IP lease for (user, deviceID),
// creating one from the auto-allocation pool (.10 - .250) on first join.
func (s *HubStore) EnsureLease(user PublicUser, deviceID, hostname, networkCIDR, serverIPv4 string) (DeviceLease, error) {
	cleanDevID, err := validateDeviceID(deviceID)
	if err != nil {
		return DeviceLease{}, err
	}
	ipNet, maskBits, netStart, netEnd, err := parseSubnetBounds(networkCIDR)
	if err != nil {
		return DeviceLease{}, err
	}
	cleanHost := strings.TrimSpace(hostname)
	key := makeDeviceKey(user.ID, cleanDevID)
	now := time.Now().UTC()
	srvU32, hasSrv := ipv4ToUint32(serverIPv4)

	isLeaseValidInSubnet := func(ipStr string) (uint32, string, bool) {
		curU32, ok := ipv4ToUint32(ipStr)
		if !ok {
			return 0, "", false
		}
		var b [4]byte
		binary.BigEndian.PutUint32(b[:], curU32)
		if !ipNet.Contains(net.IP(b[:])) || curU32 == netStart || curU32 == netStart+1 || curU32 == netEnd || (hasSrv && curU32 == srvU32) {
			return 0, "", false
		}
		return curU32, uint32ToIPv4CIDR(curU32, maskBits), true
	}

	// Fast read-only path: avoid exclusive lock & disk rewrite when an up-to-date valid lease already exists.
	var cached DeviceLease
	var hit bool
	if rErr := s.read(func(st *hubState) error {
		for _, l := range st.Leases {
			if l.DeviceKey != key {
				continue
			}
			_, normIP, ok := isLeaseValidInSubnet(l.IPv4)
			if !ok || normIP != l.IPv4 {
				return nil
			}
			if l.Username != user.Username {
				return nil
			}
			if cleanHost != "" && l.Hostname != cleanHost {
				return nil
			}
			if now.Sub(l.LastSeenAt) < leaseLastSeenInterval {
				cached = *l
				hit = true
			}
			return nil
		}
		return nil
	}); rErr == nil && hit {
		return cached, nil
	}

	var result DeviceLease
	err = s.update(func(st *hubState) error {
		// 1. Existing lease for this (userId + deviceId): keep IPv4 unchanged across restarts.
		for _, l := range st.Leases {
			if l.DeviceKey == key {
				l.Username = user.Username
				if cleanHost != "" {
					l.Hostname = cleanHost
				}
				l.LastSeenAt = now
				if _, normIP, ok := isLeaseValidInSubnet(l.IPv4); ok {
					l.IPv4 = normIP
					result = *l
					return nil
				}
				// Subnet changed underneath: re-allocate in new subnet below.
				break
			}
		}

		// Enforce per-user lease quota for non-admin members before allocating a brand-new lease.
		exists := false
		userLeaseCount := 0
		for _, l := range st.Leases {
			if l.DeviceKey == key {
				exists = true
			}
			if l.UserID == user.ID {
				userLeaseCount++
			}
		}
		if !exists && user.Role != RoleAdmin && userLeaseCount >= maxLeasesPerUser {
			return fmt.Errorf("%w（最多 %d 台设备，请先释放离线设备租约）", ErrLeaseQuota, maxLeasesPerUser)
		}

		// 2. Build set of reserved / occupied IPv4 addresses.
		used := map[uint32]bool{
			netStart:     true, // .0
			netStart + 1: true, // .1 reserved
			netEnd:       true, // .255 broadcast
		}
		if hasSrv {
			used[srvU32] = true
		}
		for _, l := range st.Leases {
			if l.DeviceKey == key {
				continue
			}
			if u32, ok := ipv4ToUint32(l.IPv4); ok {
				used[u32] = true
			}
		}
		for _, u := range st.Users {
			if u.ID != user.ID && u.AssignedIPv4 != "" {
				if u32, ok := ipv4ToUint32(u.AssignedIPv4); ok {
					used[u32] = true
				}
			}
		}

		// 3. Pick IP: honor user's pre-configured static IP if free & valid in subnet, else smallest free in .10..250.
		var chosen string
		if strings.TrimSpace(user.AssignedIPv4) != "" {
			if norm, u32, vErr := ValidateLeaseIP(user.AssignedIPv4, networkCIDR, serverIPv4); vErr == nil && !used[u32] {
				chosen = norm
			}
		}
		if chosen == "" {
			poolStart := netStart + 10
			poolEnd := netStart + 250
			if poolEnd >= netEnd {
				poolEnd = netEnd - 1
			}
			if poolStart <= netStart+1 || poolStart > poolEnd {
				poolStart = netStart + 2
			}
			for cand := poolStart; cand <= poolEnd; cand++ {
				if !used[cand] {
					chosen = uint32ToIPv4CIDR(cand, maskBits)
					break
				}
			}
			// Fallback to remaining usable addresses outside .10-.250 if pool is exhausted.
			if chosen == "" {
				for cand := netStart + 2; cand < netEnd; cand++ {
					if !used[cand] {
						chosen = uint32ToIPv4CIDR(cand, maskBits)
						break
					}
				}
			}
		}
		if chosen == "" {
			return fmt.Errorf("%w: 网段 %s 已无可用 IP 地址", ErrInvalidRequest, networkCIDR)
		}

		for _, l := range st.Leases {
			if l.DeviceKey == key {
				l.IPv4 = chosen
				l.Pinned = false
				l.Username = user.Username
				if cleanHost != "" {
					l.Hostname = cleanHost
				}
				l.LastSeenAt = now
				result = *l
				return nil
			}
		}

		lease := &DeviceLease{
			DeviceKey:  key,
			UserID:     user.ID,
			Username:   user.Username,
			DeviceID:   cleanDevID,
			Hostname:   cleanHost,
			IPv4:       chosen,
			Pinned:     false,
			CreatedAt:  now,
			LastSeenAt: now,
		}
		st.Leases = append(st.Leases, lease)
		result = *lease
		return nil
	})
	return result, err
}

// ListLeases returns all leases for admin, or only the caller's own device leases for regular users.
func (s *HubStore) ListLeases(actor PublicUser) ([]DeviceLease, error) {
	var out []DeviceLease
	err := s.read(func(st *hubState) error {
		for _, l := range st.Leases {
			if actor.Role != RoleAdmin && l.UserID != actor.ID {
				continue
			}
			out = append(out, *l)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	sort.Slice(out, func(i, j int) bool {
		a, oka := ipv4ToUint32(out[i].IPv4)
		b, okb := ipv4ToUint32(out[j].IPv4)
		if oka && okb && a != b {
			return a < b
		}
		return out[i].DeviceKey < out[j].DeviceKey
	})
	return out, nil
}

func findTargetLeaseIndex(leases []*DeviceLease, actor PublicUser, targetID string) (int, error) {
	// 1. Exact DeviceKey match always wins unambiguously.
	for i, l := range leases {
		if l.DeviceKey == targetID {
			if actor.Role == RoleAdmin || l.UserID == actor.ID {
				return i, nil
			}
			return -1, ErrForbidden
		}
	}
	// 2. Fallback to bare DeviceID match among permitted leases; error if ambiguous across users.
	matchedIdx := -1
	matchedCount := 0
	otherOwnerMatch := false
	for i, l := range leases {
		if l.DeviceID != targetID {
			continue
		}
		if actor.Role == RoleAdmin || l.UserID == actor.ID {
			matchedIdx = i
			matchedCount++
		} else {
			otherOwnerMatch = true
		}
	}
	if matchedCount > 1 {
		return -1, ErrLeaseAmbiguous
	}
	if matchedIdx >= 0 {
		return matchedIdx, nil
	}
	if otherOwnerMatch {
		return -1, ErrForbidden
	}
	return -1, ErrLeaseNotFound
}

// UpdateLeaseIP updates a device's fixed IPv4 (marking pinned=true) with strict validation & conflict checks.
func (s *HubStore) UpdateLeaseIP(actor PublicUser, deviceIDOrKey, rawIPv4, networkCIDR, serverIPv4 string) (DeviceLease, error) {
	targetID := strings.TrimSpace(deviceIDOrKey)
	if targetID == "" {
		return DeviceLease{}, fmt.Errorf("%w: 缺少 deviceId", ErrInvalidRequest)
	}
	normIP, targetU32, err := ValidateLeaseIP(rawIPv4, networkCIDR, serverIPv4)
	if err != nil {
		return DeviceLease{}, err
	}

	var updated DeviceLease
	err = s.update(func(st *hubState) error {
		idx, findErr := findTargetLeaseIndex(st.Leases, actor, targetID)
		if findErr != nil {
			return findErr
		}
		target := st.Leases[idx]

		// Conflict check against all other leases and other users' static IPs.
		for _, l := range st.Leases {
			if l.DeviceKey == target.DeviceKey {
				continue
			}
			if u32, ok := ipv4ToUint32(l.IPv4); ok && u32 == targetU32 {
				label := l.Hostname
				if label == "" {
					label = l.DeviceID
				}
				return fmt.Errorf("%w: %s 已被设备 %s (%s) 占用", ErrIPConflict, normIP, label, l.Username)
			}
		}
		for _, u := range st.Users {
			if u.ID != target.UserID && u.AssignedIPv4 != "" {
				if u32, ok := ipv4ToUint32(u.AssignedIPv4); ok && u32 == targetU32 {
					return fmt.Errorf("%w: %s 已被账号 %s 静态占用", ErrIPConflict, normIP, u.Username)
				}
			}
		}

		target.IPv4 = normIP
		target.Pinned = true
		updated = *target
		return nil
	})
	return updated, err
}

// DeleteLease releases a device's fixed IP lease.
func (s *HubStore) DeleteLease(actor PublicUser, deviceIDOrKey string) error {
	targetID := strings.TrimSpace(deviceIDOrKey)
	if targetID == "" {
		return fmt.Errorf("%w: 缺少 deviceId", ErrInvalidRequest)
	}
	return s.update(func(st *hubState) error {
		idx, findErr := findTargetLeaseIndex(st.Leases, actor, targetID)
		if findErr != nil {
			return findErr
		}
		st.Leases = append(st.Leases[:idx], st.Leases[idx+1:]...)
		return nil
	})
}

func deleteUserLeases(st *hubState, userID string) {
	kept := st.Leases[:0]
	for _, l := range st.Leases {
		if l.UserID != userID {
			kept = append(kept, l)
		}
	}
	st.Leases = kept
}
