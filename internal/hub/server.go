package hub

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"wgq-easytier/internal/easytier"
)

const HubVersion = "1.0.0"

// MeshProfile is returned to authenticated accounts so they can join the shared
// EasyTier virtual intranet automatically after logging in.
type MeshProfile struct {
	PublicHost             string       `json:"publicHost"`
	NetworkName            string       `json:"networkName"`
	NetworkSecret          string       `json:"networkSecret"`
	ConfigRevision         int64        `json:"configRevision"`
	NetworkCIDR            string       `json:"networkCidr"`
	ServerIPv4             string       `json:"serverIpv4"`
	Peers                  []string     `json:"peers"`
	AssignedIPv4           string       `json:"assignedIpv4,omitempty"`
	Lease                  *DeviceLease `json:"lease,omitempty"`
	AllowedProxyCIDRs      []string     `json:"allowedProxyCidrs,omitempty"`
	AllowMemberSubnetProxy bool         `json:"allowMemberSubnetProxy"`
	DefaultClientNoTun     bool         `json:"defaultClientNoTun"`
	EnableKCPProxy         bool         `json:"enableKcpProxy"`
	EnableQUICProxy        bool         `json:"enableQuicProxy"`
	EasyTierVersion        string       `json:"easyTierVersion"`
}

type HealthInfo struct {
	OK              bool   `json:"ok"`
	Service         string `json:"service"`
	Version         string `json:"version"`
	Initialized     bool   `json:"initialized"`
	PublicHost      string `json:"publicHost"`
	NetworkName     string `json:"networkName"`
	EasyTierVersion string `json:"easyTierVersion"`
}

type AuthResult struct {
	Token   string      `json:"token"`
	User    PublicUser  `json:"user"`
	Profile MeshProfile `json:"profile"`
}

// AdminMeshConfig is the structured server configuration editable by admin accounts.
type AdminMeshConfig struct {
	PublicHost             string   `json:"publicHost"`
	NetworkName            string   `json:"networkName"`
	ConfigRevision         int64    `json:"configRevision"`
	NetworkCIDR            string   `json:"networkCidr"`
	ServerIPv4             string   `json:"serverIpv4"`
	Listeners              []string `json:"listeners"`
	MappedListeners        []string `json:"mappedListeners,omitempty"`
	RelayNetworkWhitelist  string   `json:"relayNetworkWhitelist"`
	ServerNoTun            bool     `json:"serverNoTun"`
	EnableKCPProxy         bool     `json:"enableKcpProxy"`
	EnableQUICProxy        bool     `json:"enableQuicProxy"`
	AllowMemberSubnetProxy bool     `json:"allowMemberSubnetProxy"`
	DefaultClientNoTun     bool     `json:"defaultClientNoTun"`
	ExtraPeers             []string `json:"extraPeers,omitempty"`
	ServerProxyCIDRs       []string `json:"serverProxyCidrs,omitempty"`
	EasyTierService        string   `json:"easyTierService"`
	EasyTierVersion        string   `json:"easyTierVersion"`
}

type Server struct {
	cfgMu      sync.RWMutex
	cfgWriteMu sync.Mutex
	cfg        Config
	configPath string

	store   *HubStore
	ops     EasyTierOps
	mux     *http.ServeMux
	limiter *rateLimiter
}

func NewServer(cfg Config, configPath string, store *HubStore) *Server {
	cfg.ApplyDefaults()
	s := &Server{
		cfg:        cfg,
		configPath: configPath,
		store:      store,
		mux:        http.NewServeMux(),
		limiter:    newRateLimiter(30, time.Minute),
	}
	s.ops = &localEasyTierOps{srv: s}
	s.routes()
	return s
}

func (s *Server) SetOps(ops EasyTierOps) { s.ops = ops }

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mux.ServeHTTP(w, r)
}

func (s *Server) configSnapshot() Config {
	s.cfgMu.RLock()
	defer s.cfgMu.RUnlock()
	return s.cfg
}

func (s *Server) meshProfileFor(u PublicUser) MeshProfile {
	cfg := s.configSnapshot()
	peers := easytier.BuildPeerURIs(cfg.PublicHost, cfg.Listeners)
	peers = append(peers, cfg.ExtraPeers...)
	return MeshProfile{
		PublicHost:             cfg.PublicHost,
		NetworkName:            cfg.NetworkName,
		NetworkSecret:          cfg.NetworkSecret,
		ConfigRevision:         cfg.ConfigRevision,
		NetworkCIDR:            cfg.NetworkCIDR,
		ServerIPv4:             cfg.ServerIPv4,
		Peers:                  peers,
		AssignedIPv4:           u.AssignedIPv4,
		AllowedProxyCIDRs:      append([]string(nil), u.AllowedProxyCIDRs...),
		AllowMemberSubnetProxy: cfg.AllowMemberSubnetProxy,
		DefaultClientNoTun:     cfg.DefaultClientNoTun,
		EnableKCPProxy:         cfg.EnableKCPProxy,
		EnableQUICProxy:        cfg.EnableQUICProxy,
		EasyTierVersion:        cfg.EasyTierVersion,
	}
}

func (s *Server) routes() {
	// Public routes:
	// INTENTIONALLY NO registration endpoint!
	// Admin accounts MUST be registered via SSH (`etdeck hub register-admin`).
	s.mux.HandleFunc("GET /hub/api/v1/health", s.handleHealth)
	s.mux.HandleFunc("POST /hub/api/v1/auth/login", s.handleLogin)

	// Authenticated routes (all logged-in members share the EasyTier intranet)
	s.mux.HandleFunc("POST /hub/api/v1/auth/logout", s.withAuth(false, s.handleLogout))
	s.mux.HandleFunc("GET /hub/api/v1/me", s.withAuth(false, s.handleMe))
	s.mux.HandleFunc("POST /hub/api/v1/me/password", s.withAuth(false, s.handleChangePassword))
	s.mux.HandleFunc("GET /hub/api/v1/mesh/profile", s.withAuth(false, s.handleMeshProfile))
	s.mux.HandleFunc("GET /hub/api/v1/mesh/topology", s.withAuth(false, s.handleMeshTopology))
	s.mux.HandleFunc("GET /hub/api/v1/mesh/leases", s.withAuth(false, s.handleListLeases))
	s.mux.HandleFunc("PUT /hub/api/v1/mesh/leases/{deviceId}", s.withAuth(false, s.handleUpdateLease))
	s.mux.HandleFunc("DELETE /hub/api/v1/mesh/leases/{deviceId}", s.withAuth(false, s.handleDeleteLease))

	// Admin-only routes (server configuration + member management; NO uninstall route, NO admin creation route!)
	s.mux.HandleFunc("GET /hub/api/v1/admin/mesh/config", s.withAuth(true, s.handleAdminGetMeshConfig))
	s.mux.HandleFunc("PUT /hub/api/v1/admin/mesh/config", s.withAuth(true, s.handleAdminPutMeshConfig))
	s.mux.HandleFunc("POST /hub/api/v1/admin/mesh/rotate-secret", s.withAuth(true, s.handleAdminRotateSecret))
	s.mux.HandleFunc("GET /hub/api/v1/admin/easytier/config", s.withAuth(true, s.handleAdminGetRawConfig))
	s.mux.HandleFunc("PUT /hub/api/v1/admin/easytier/config", s.withAuth(true, s.handleAdminPutRawConfig))
	s.mux.HandleFunc("POST /hub/api/v1/admin/easytier/service/{action}", s.withAuth(true, s.handleAdminServiceAction))
	s.mux.HandleFunc("GET /hub/api/v1/admin/easytier/logs", s.withAuth(true, s.handleAdminLogs))
	s.mux.HandleFunc("GET /hub/api/v1/admin/users", s.withAuth(true, s.handleAdminListUsers))
	s.mux.HandleFunc("POST /hub/api/v1/admin/users", s.withAuth(true, s.handleAdminCreateUser))
	s.mux.HandleFunc("PUT /hub/api/v1/admin/users/{id}", s.withAuth(true, s.handleAdminUpdateUser))
	s.mux.HandleFunc("DELETE /hub/api/v1/admin/users/{id}", s.withAuth(true, s.handleAdminDeleteUser))
}

type authCtx struct {
	user     PublicUser
	rawToken string
}

func (s *Server) withAuth(requireAdmin bool, next func(http.ResponseWriter, *http.Request, authCtx)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		raw := bearerToken(r)
		u, err := s.store.ValidateSession(raw)
		if err != nil {
			status := http.StatusUnauthorized
			if errors.Is(err, ErrUserDisabled) {
				status = http.StatusForbidden
			}
			writeErr(w, status, err.Error())
			return
		}
		if requireAdmin && u.Role != RoleAdmin {
			writeErr(w, http.StatusForbidden, ErrForbidden.Error())
			return
		}
		next(w, r, authCtx{user: u, rawToken: raw})
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	initDone, _ := s.store.Initialized()
	writeOK(w, HealthInfo{
		OK:          true,
		Service:     "wgq-easytier-hub",
		Version:     HubVersion,
		Initialized: initDone,
	})
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	ip := normalizeRateKey(clientIP(r))
	if !s.limiter.allow(ip) {
		writeErr(w, http.StatusTooManyRequests, "登录尝试过于频繁，请稍后再试")
		return
	}
	var req struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	token, user, err := s.store.Authenticate(req.Username, req.Password)
	if err != nil {
		status := http.StatusUnauthorized
		if errors.Is(err, ErrUserDisabled) {
			status = http.StatusForbidden
		}
		writeErr(w, status, err.Error())
		return
	}
	writeOK(w, AuthResult{
		Token:   token,
		User:    user,
		Profile: s.meshProfileFor(user),
	})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request, ac authCtx) {
	_ = s.store.RevokeSession(ac.rawToken)
	writeOK(w, map[string]any{"loggedOut": true})
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request, ac authCtx) {
	writeOK(w, map[string]any{
		"user":    ac.user,
		"profile": s.meshProfileFor(ac.user),
	})
}

func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request, ac authCtx) {
	var req struct {
		OldPassword string `json:"oldPassword"`
		NewPassword string `json:"newPassword"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	if err := s.store.ChangePassword(ac.user.ID, req.OldPassword, req.NewPassword); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeOK(w, map[string]any{"changed": true})
}

func (s *Server) handleMeshProfile(w http.ResponseWriter, r *http.Request, ac authCtx) {
	prof := s.meshProfileFor(ac.user)
	deviceID := strings.TrimSpace(r.URL.Query().Get("device_id"))
	if deviceID == "" {
		deviceID = strings.TrimSpace(r.URL.Query().Get("deviceId"))
	}
	hostname := strings.TrimSpace(r.URL.Query().Get("hostname"))
	if deviceID != "" {
		cfg := s.configSnapshot()
		lease, err := s.store.EnsureLease(ac.user, deviceID, hostname, cfg.NetworkCIDR, cfg.ServerIPv4)
		if err != nil {
			status := http.StatusBadRequest
			if errors.Is(err, ErrLeaseQuota) {
				status = http.StatusTooManyRequests
			}
			writeErr(w, status, err.Error())
			return
		}
		prof.AssignedIPv4 = lease.IPv4
		prof.Lease = &lease
	}
	writeOK(w, prof)
}

func markOnlineLeases(leases []DeviceLease, topo easytier.MeshTopology) []DeviceLease {
	onlineIPs := make(map[string]bool, len(topo.Peers))
	for _, p := range topo.Peers {
		ip := strings.TrimSpace(p.IPv4)
		if idx := strings.IndexByte(ip, '/'); idx > 0 {
			ip = ip[:idx]
		}
		if ip != "" {
			onlineIPs[ip] = true
		}
	}
	out := make([]DeviceLease, len(leases))
	for i, l := range leases {
		ip := l.IPv4
		if idx := strings.IndexByte(ip, '/'); idx > 0 {
			ip = ip[:idx]
		}
		l.Online = onlineIPs[ip]
		out[i] = l
	}
	return out
}

func (s *Server) handleListLeases(w http.ResponseWriter, r *http.Request, ac authCtx) {
	leases, err := s.store.ListLeases(ac.user)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	topo := s.ops.InspectTopology(r.Context())
	cfg := s.configSnapshot()
	writeOK(w, map[string]any{
		"leases":      markOnlineLeases(leases, topo),
		"networkCidr": cfg.NetworkCIDR,
		"serverIpv4":  cfg.ServerIPv4,
	})
}

func (s *Server) handleUpdateLease(w http.ResponseWriter, r *http.Request, ac authCtx) {
	deviceID := strings.TrimSpace(r.PathValue("deviceId"))
	var req struct {
		IPv4 string `json:"ipv4,omitempty"`
		Host *int   `json:"host,omitempty"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	cfg := s.configSnapshot()
	targetIP := strings.TrimSpace(req.IPv4)
	if targetIP == "" && req.Host != nil {
		built, err := BuildLeaseIPFromHost(*req.Host, cfg.NetworkCIDR)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		targetIP = built
	}
	lease, err := s.store.UpdateLeaseIP(ac.user, deviceID, targetIP, cfg.NetworkCIDR, cfg.ServerIPv4)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, ErrForbidden) {
			status = http.StatusForbidden
		} else if errors.Is(err, ErrLeaseNotFound) {
			status = http.StatusNotFound
		} else if errors.Is(err, ErrIPConflict) || errors.Is(err, ErrLeaseAmbiguous) {
			status = http.StatusConflict
		}
		writeErr(w, status, err.Error())
		return
	}
	writeOK(w, map[string]any{"lease": lease})
}

func (s *Server) handleDeleteLease(w http.ResponseWriter, r *http.Request, ac authCtx) {
	deviceID := strings.TrimSpace(r.PathValue("deviceId"))
	if err := s.store.DeleteLease(ac.user, deviceID); err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, ErrForbidden) {
			status = http.StatusForbidden
		} else if errors.Is(err, ErrLeaseNotFound) {
			status = http.StatusNotFound
		} else if errors.Is(err, ErrLeaseAmbiguous) {
			status = http.StatusConflict
		}
		writeErr(w, status, err.Error())
		return
	}
	writeOK(w, map[string]any{"deleted": true, "deviceId": deviceID})
}

func (s *Server) handleMeshTopology(w http.ResponseWriter, r *http.Request, ac authCtx) {
	svcState, _ := s.ops.ServiceStatus(r.Context())
	topo := s.ops.InspectTopology(r.Context())
	cfg := s.configSnapshot()
	users, _ := s.store.ListUsers()
	leases, _ := s.store.ListLeases(ac.user)
	memberSummary := make([]map[string]any, 0, len(users))
	for _, u := range users {
		if u.Disabled && ac.user.Role != RoleAdmin {
			continue
		}
		memberSummary = append(memberSummary, map[string]any{
			"username":          u.Username,
			"role":              u.Role,
			"assignedIpv4":      u.AssignedIPv4,
			"allowedProxyCidrs": u.AllowedProxyCIDRs,
		})
	}
	writeOK(w, map[string]any{
		"serviceState":   svcState,
		"networkName":    cfg.NetworkName,
		"networkCidr":    cfg.NetworkCIDR,
		"serverIpv4":     cfg.ServerIPv4,
		"configRevision": cfg.ConfigRevision,
		"topology":       topo,
		"members":        memberSummary,
		"leases":         markOnlineLeases(leases, topo),
	})
}

func (s *Server) handleAdminGetMeshConfig(w http.ResponseWriter, r *http.Request, ac authCtx) {
	cfg := s.configSnapshot()
	svcState, _ := s.ops.ServiceStatus(r.Context())
	writeOK(w, map[string]any{
		"serviceState": svcState,
		"config": AdminMeshConfig{
			PublicHost:             cfg.PublicHost,
			NetworkName:            cfg.NetworkName,
			ConfigRevision:         cfg.ConfigRevision,
			NetworkCIDR:            cfg.NetworkCIDR,
			ServerIPv4:             cfg.ServerIPv4,
			Listeners:              append([]string(nil), cfg.Listeners...),
			MappedListeners:        append([]string(nil), cfg.MappedListeners...),
			RelayNetworkWhitelist:  cfg.RelayNetworkWhitelist,
			ServerNoTun:            cfg.ServerNoTun,
			EnableKCPProxy:         cfg.EnableKCPProxy,
			EnableQUICProxy:        cfg.EnableQUICProxy,
			AllowMemberSubnetProxy: cfg.AllowMemberSubnetProxy,
			DefaultClientNoTun:     cfg.DefaultClientNoTun,
			ExtraPeers:             append([]string(nil), cfg.ExtraPeers...),
			ServerProxyCIDRs:       append([]string(nil), cfg.ServerProxyCIDRs...),
			EasyTierService:        cfg.EasyTierService,
			EasyTierVersion:        cfg.EasyTierVersion,
		},
	})
}

func (s *Server) handleAdminPutMeshConfig(w http.ResponseWriter, r *http.Request, ac authCtx) {
	var req struct {
		PublicHost             *string  `json:"publicHost,omitempty"`
		NetworkName            *string  `json:"networkName,omitempty"`
		NetworkCIDR            *string  `json:"networkCidr,omitempty"`
		ServerIPv4             *string  `json:"serverIpv4,omitempty"`
		Listeners              []string `json:"listeners,omitempty"`
		MappedListeners        []string `json:"mappedListeners,omitempty"`
		RelayNetworkWhitelist  *string  `json:"relayNetworkWhitelist,omitempty"`
		ServerNoTun            *bool    `json:"serverNoTun,omitempty"`
		EnableKCPProxy         *bool    `json:"enableKcpProxy,omitempty"`
		EnableQUICProxy        *bool    `json:"enableQuicProxy,omitempty"`
		AllowMemberSubnetProxy *bool    `json:"allowMemberSubnetProxy,omitempty"`
		DefaultClientNoTun     *bool    `json:"defaultClientNoTun,omitempty"`
		ExtraPeers             []string `json:"extraPeers,omitempty"`
		ServerProxyCIDRs       []string `json:"serverProxyCidrs,omitempty"`
		Restart                *bool    `json:"restart,omitempty"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}

	if req.NetworkCIDR != nil && strings.TrimSpace(*req.NetworkCIDR) != "" {
		if _, _, _, _, err := parseSubnetBounds(*req.NetworkCIDR); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	if req.ServerIPv4 != nil && strings.TrimSpace(*req.ServerIPv4) != "" {
		if err := easytier.ValidateVirtualIP(*req.ServerIPv4); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	for _, c := range req.ServerProxyCIDRs {
		if strings.TrimSpace(c) != "" {
			if err := easytier.ValidateCIDR(c); err != nil {
				writeErr(w, http.StatusBadRequest, err.Error())
				return
			}
		}
	}
	if req.Listeners != nil && len(cleanSlice(req.Listeners)) == 0 {
		writeErr(w, http.StatusBadRequest, "监听地址列表不能为空")
		return
	}

	s.cfgWriteMu.Lock()
	defer s.cfgWriteMu.Unlock()

	prevCfg := s.configSnapshot()
	prevTOML, _ := s.ops.ReadConfig()
	next := prevCfg
	if req.PublicHost != nil && strings.TrimSpace(*req.PublicHost) != "" {
		next.PublicHost = strings.TrimSpace(*req.PublicHost)
	}
	if req.NetworkName != nil && strings.TrimSpace(*req.NetworkName) != "" {
		oldNet := next.NetworkName
		next.NetworkName = strings.TrimSpace(*req.NetworkName)
		if next.RelayNetworkWhitelist == oldNet && req.RelayNetworkWhitelist == nil {
			next.RelayNetworkWhitelist = next.NetworkName
		}
	}
	if req.NetworkCIDR != nil && strings.TrimSpace(*req.NetworkCIDR) != "" {
		next.NetworkCIDR = strings.TrimSpace(*req.NetworkCIDR)
	}
	if req.ServerIPv4 != nil && strings.TrimSpace(*req.ServerIPv4) != "" {
		next.ServerIPv4 = strings.TrimSpace(*req.ServerIPv4)
	}
	if req.Listeners != nil {
		next.Listeners = cleanSlice(req.Listeners)
	}
	if req.MappedListeners != nil {
		next.MappedListeners = cleanSlice(req.MappedListeners)
	}
	if req.RelayNetworkWhitelist != nil {
		next.RelayNetworkWhitelist = strings.TrimSpace(*req.RelayNetworkWhitelist)
	}
	if req.ServerNoTun != nil {
		next.ServerNoTun = *req.ServerNoTun
	}
	if req.EnableKCPProxy != nil {
		next.EnableKCPProxy = *req.EnableKCPProxy
	}
	if req.EnableQUICProxy != nil {
		next.EnableQUICProxy = *req.EnableQUICProxy
	}
	if req.AllowMemberSubnetProxy != nil {
		next.AllowMemberSubnetProxy = *req.AllowMemberSubnetProxy
	}
	if req.DefaultClientNoTun != nil {
		next.DefaultClientNoTun = *req.DefaultClientNoTun
	}
	if req.ExtraPeers != nil {
		next.ExtraPeers = cleanSlice(req.ExtraPeers)
	}
	if req.ServerProxyCIDRs != nil {
		next.ServerProxyCIDRs = cleanSlice(req.ServerProxyCIDRs)
	}
	// Validate ServerIPv4 against effective NetworkCIDR (must be inside subnet and not network/broadcast).
	if ipNet, _, netStart, netEnd, subErr := parseSubnetBounds(next.NetworkCIDR); subErr != nil {
		writeErr(w, http.StatusBadRequest, subErr.Error())
		return
	} else if srvU32, ok := ipv4ToUint32(next.ServerIPv4); !ok || !ipNet.Contains(net.IPv4(byte(srvU32>>24), byte(srvU32>>16), byte(srvU32>>8), byte(srvU32))) || srvU32 == netStart || srvU32 == netEnd {
		writeErr(w, http.StatusBadRequest, "服务端虚拟 IP 必须位于当前共享内网网段内且不能为网络/广播地址")
		return
	}

	next.ConfigRevision++
	cfgPath := s.configPath
	tomlContent := easytier.RenderServerTOML(next.ToEasyTierServerConfig())
	if err := s.ops.WriteConfig(tomlContent); err != nil {
		writeErr(w, http.StatusInternalServerError, "写入 EasyTier 配置失败: "+err.Error())
		return
	}
	if cfgPath != "" {
		if err := SaveConfig(cfgPath, &next); err != nil {
			if prevTOML != "" {
				_ = s.ops.WriteConfig(prevTOML)
			}
			writeErr(w, http.StatusInternalServerError, "保存 Hub 配置失败: "+err.Error())
			return
		}
	}

	restart := true
	if req.Restart != nil {
		restart = *req.Restart
	}
	var svcState string
	if restart {
		var err error
		svcState, err = s.ops.ServiceAction(r.Context(), "restart")
		if err != nil {
			if prevTOML != "" {
				_ = s.ops.WriteConfig(prevTOML)
			}
			if cfgPath != "" {
				_ = SaveConfig(cfgPath, &prevCfg)
			}
			writeErr(w, http.StatusInternalServerError, "重启 easytier-server 失败，已回滚配置: "+err.Error())
			return
		}
	} else {
		svcState, _ = s.ops.ServiceStatus(r.Context())
	}

	s.cfgMu.Lock()
	s.cfg = next
	s.cfgMu.Unlock()

	writeOK(w, map[string]any{
		"saved":          true,
		"restarted":      restart,
		"serviceState":   svcState,
		"configRevision": next.ConfigRevision,
		"toml":           tomlContent,
	})
}

func (s *Server) rotateMeshSecret(ctx context.Context) (int64, string, error) {
	s.cfgWriteMu.Lock()
	defer s.cfgWriteMu.Unlock()

	prevCfg := s.configSnapshot()
	prevTOML, _ := s.ops.ReadConfig()
	next := prevCfg
	next.NetworkSecret = randomSecret(24)
	next.ConfigRevision++
	cfgPath := s.configPath

	tomlContent := easytier.RenderServerTOML(next.ToEasyTierServerConfig())
	if err := s.ops.WriteConfig(tomlContent); err != nil {
		return 0, "", err
	}
	if cfgPath != "" {
		if err := SaveConfig(cfgPath, &next); err != nil {
			if prevTOML != "" {
				_ = s.ops.WriteConfig(prevTOML)
			}
			return 0, "", err
		}
	}
	svcState, err := s.ops.ServiceAction(ctx, "restart")
	if err != nil {
		if prevTOML != "" {
			_ = s.ops.WriteConfig(prevTOML)
		}
		if cfgPath != "" {
			_ = SaveConfig(cfgPath, &prevCfg)
		}
		return 0, "", err
	}
	s.cfgMu.Lock()
	s.cfg = next
	s.cfgMu.Unlock()
	return next.ConfigRevision, svcState, nil
}

func (s *Server) handleAdminRotateSecret(w http.ResponseWriter, r *http.Request, ac authCtx) {
	rev, svcState, err := s.rotateMeshSecret(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "轮换内网密钥失败: "+err.Error())
		return
	}
	writeOK(w, map[string]any{
		"rotated":        true,
		"configRevision": rev,
		"serviceState":   svcState,
	})
}

func (s *Server) handleAdminGetRawConfig(w http.ResponseWriter, r *http.Request, ac authCtx) {
	content, err := s.ops.ReadConfig()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 EasyTier 配置失败: "+err.Error())
		return
	}
	writeOK(w, map[string]any{
		"path":    s.configSnapshot().EasyTierConfigPath,
		"content": content,
	})
}

func (s *Server) handleAdminPutRawConfig(w http.ResponseWriter, r *http.Request, ac authCtx) {
	var req struct {
		Content string `json:"content"`
		Restart *bool  `json:"restart,omitempty"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	s.cfgWriteMu.Lock()
	defer s.cfgWriteMu.Unlock()

	prevTOML, _ := s.ops.ReadConfig()
	if err := s.ops.WriteConfig(req.Content); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	restart := true
	if req.Restart != nil {
		restart = *req.Restart
	}
	var svcState string
	if restart {
		var err error
		svcState, err = s.ops.ServiceAction(r.Context(), "restart")
		if err != nil {
			if prevTOML != "" {
				_ = s.ops.WriteConfig(prevTOML)
			}
			writeErr(w, http.StatusInternalServerError, "重启失败，已回滚配置: "+err.Error())
			return
		}
	}
	writeOK(w, map[string]any{"saved": true, "restarted": restart, "serviceState": svcState})
}

func (s *Server) handleAdminServiceAction(w http.ResponseWriter, r *http.Request, ac authCtx) {
	action := r.PathValue("action")
	svcState, err := s.ops.ServiceAction(r.Context(), action)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeOK(w, map[string]any{"action": action, "serviceState": svcState})
}

func (s *Server) handleAdminLogs(w http.ResponseWriter, r *http.Request, ac authCtx) {
	lines, _ := strconv.Atoi(r.URL.Query().Get("lines"))
	if lines <= 0 {
		lines = 120
	}
	out, err := s.ops.ReadLogs(r.Context(), lines)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeOK(w, map[string]any{"logs": out})
}

func (s *Server) handleAdminListUsers(w http.ResponseWriter, r *http.Request, ac authCtx) {
	users, err := s.store.ListUsers()
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeOK(w, map[string]any{"users": users})
}

// handleAdminCreateUser creates a standard member ("user") account.
// Creating an "admin" account over HTTPS API is strictly forbidden (SSH-only).
func (s *Server) handleAdminCreateUser(w http.ResponseWriter, r *http.Request, ac authCtx) {
	var req struct {
		Username          string   `json:"username"`
		Password          string   `json:"password"`
		Role              string   `json:"role,omitempty"`
		AssignedIPv4      string   `json:"assignedIpv4,omitempty"`
		AllowedProxyCIDRs []string `json:"allowedProxyCidrs,omitempty"`
		Note              string   `json:"note,omitempty"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	u, err := s.store.CreateMemberByAdmin(req.Username, req.Password, req.Role, req.AssignedIPv4, req.AllowedProxyCIDRs, req.Note)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, ErrAdminSSHOnly) {
			status = http.StatusForbidden
		} else if errors.Is(err, ErrUserExists) {
			status = http.StatusConflict
		}
		writeErr(w, status, err.Error())
		return
	}
	writeOK(w, map[string]any{"user": u})
}

func (s *Server) handleAdminUpdateUser(w http.ResponseWriter, r *http.Request, ac authCtx) {
	targetID := r.PathValue("id")
	var req struct {
		UserUpdate
		RotateSecretOnDisable *bool `json:"rotateSecretOnDisable,omitempty"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求格式错误")
		return
	}
	u, becameDisabled, err := s.store.UpdateUser(ac.user.ID, targetID, req.UserUpdate)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, ErrAdminSSHOnly) {
			status = http.StatusForbidden
		} else if errors.Is(err, ErrNotFound) {
			status = http.StatusNotFound
		}
		writeErr(w, status, err.Error())
		return
	}
	rotated := false
	var rotateErr string
	shouldRotate := becameDisabled && (req.RotateSecretOnDisable == nil || *req.RotateSecretOnDisable)
	if shouldRotate {
		if _, _, rotErr := s.rotateMeshSecret(r.Context()); rotErr == nil {
			rotated = true
		} else {
			rotateErr = rotErr.Error()
		}
	}
	out := map[string]any{"user": u, "secretRotated": rotated}
	if rotateErr != "" {
		out["rotateError"] = rotateErr
	}
	writeOK(w, out)
}

func (s *Server) handleAdminDeleteUser(w http.ResponseWriter, r *http.Request, ac authCtx) {
	targetID := r.PathValue("id")
	if err := s.store.DeleteUser(ac.user.ID, targetID); err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, ErrNotFound) {
			status = http.StatusNotFound
		}
		writeErr(w, status, err.Error())
		return
	}
	rotated := false
	var rotateErr string
	if r.URL.Query().Get("rotate") != "false" {
		if _, _, rotErr := s.rotateMeshSecret(r.Context()); rotErr == nil {
			rotated = true
		} else {
			rotateErr = rotErr.Error()
		}
	}
	out := map[string]any{"deleted": true, "secretRotated": rotated}
	if rotateErr != "" {
		out["rotateError"] = rotateErr
	}
	writeOK(w, out)
}

func bearerToken(r *http.Request) string {
	h := strings.TrimSpace(r.Header.Get("Authorization"))
	if strings.HasPrefix(strings.ToLower(h), "bearer ") {
		return strings.TrimSpace(h[7:])
	}
	return ""
}

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func normalizeRateKey(rawIP string) string {
	ip := net.ParseIP(strings.TrimSpace(rawIP))
	if ip == nil {
		return rawIP
	}
	if ip4 := ip.To4(); ip4 != nil {
		return ip4.String()
	}
	// Group IPv6 clients by /64 prefix to prevent trivial per-address rate-limit bypass.
	mask := net.CIDRMask(64, 128)
	return ip.Mask(mask).String() + "/64"
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	defer r.Body.Close()
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<20))
	return dec.Decode(dst)
}

func writeOK(w http.ResponseWriter, data any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "data": data})
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": msg})
}

func cleanSlice(in []string) []string {
	out := make([]string, 0, len(in))
	for _, s := range in {
		if s = strings.TrimSpace(s); s != "" {
			out = append(out, s)
		}
	}
	return out
}

const rateLimiterMaxKeys = 10000

type rateLimiter struct {
	mu        sync.Mutex
	max       int
	window    time.Duration
	hits      map[string][]time.Time
	lastSweep time.Time
}

func newRateLimiter(max int, window time.Duration) *rateLimiter {
	return &rateLimiter{max: max, window: window, hits: make(map[string][]time.Time), lastSweep: time.Now()}
}

func (l *rateLimiter) sweepLocked(cutoff time.Time) {
	for k, prev := range l.hits {
		kept := prev[:0]
		for _, t := range prev {
			if t.After(cutoff) {
				kept = append(kept, t)
			}
		}
		if len(kept) == 0 {
			delete(l.hits, k)
		} else {
			l.hits[k] = kept
		}
	}
}

func (l *rateLimiter) allow(key string) bool {
	now := time.Now()
	cutoff := now.Add(-l.window)
	l.mu.Lock()
	defer l.mu.Unlock()
	if now.Sub(l.lastSweep) >= l.window || len(l.hits) >= rateLimiterMaxKeys {
		l.sweepLocked(cutoff)
		l.lastSweep = now
	}
	prev := l.hits[key]
	kept := prev[:0]
	for _, t := range prev {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}
	if len(kept) >= l.max {
		l.hits[key] = kept
		return false
	}
	// If still at cardinality cap after sweeping expired keys, evict an arbitrary stale entry.
	if _, exists := l.hits[key]; !exists && len(l.hits) >= rateLimiterMaxKeys {
		for k := range l.hits {
			delete(l.hits, k)
			break
		}
	}
	l.hits[key] = append(kept, now)
	return true
}
