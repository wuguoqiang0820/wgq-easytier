// Package app coordinates local client state, independent remote Hub sessions,
// SSH deployment/admin registration, and managed EasyTier shared-intranet runners.
package app

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"wgq-easytier/internal/deploy"
	"wgq-easytier/internal/easytier"
	"wgq-easytier/internal/hub"
	"wgq-easytier/internal/sshx"
	"wgq-easytier/internal/store"
)

type App struct {
	Store   *store.Store
	Manager *easytier.Manager

	syncMu     sync.Mutex
	syncCancel context.CancelFunc
}

func New(home string) (*App, error) {
	st, err := store.Open(home)
	if err != nil {
		return nil, err
	}
	return &App{
		Store:   st,
		Manager: easytier.NewManager(st.RunDir()),
	}, nil
}

func (a *App) Close() {
	a.syncMu.Lock()
	if a.syncCancel != nil {
		a.syncCancel()
		a.syncCancel = nil
	}
	a.syncMu.Unlock()
	a.Manager.StopAll()
}

// StartBackgroundSync polls Hub profiles every 30s for running local mesh instances.
// When an admin rotates the network secret or edits server listeners, active clients
// auto-reload seamlessly; if an account is disabled/deleted, the local runner stops immediately.
func (a *App) StartBackgroundSync() {
	a.syncMu.Lock()
	defer a.syncMu.Unlock()
	if a.syncCancel != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	a.syncCancel = cancel
	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				a.syncRunningMeshes(ctx)
			}
		}
	}()
}

func (a *App) localDeviceHostname(username string) string {
	localHost, _ := os.Hostname()
	if localHost == "" {
		localHost = "device"
	}
	return fmt.Sprintf("%s-%s", username, sanitizeNodeLabel(localHost))
}

// AutoJoinSavedMeshes restores previously joined meshes (AutoJoin=true) asynchronously
// when `etdeck serve` starts, automatically restoring fixed IP tunnels and port forwards.
func (a *App) AutoJoinSavedMeshes(ctx context.Context) {
	list, err := a.Store.ListServers()
	if err != nil {
		return
	}
	for _, srv := range list {
		if !srv.AutoJoin || strings.TrimSpace(srv.SessionToken) == "" {
			continue
		}
		serverID := srv.ID
		go func() {
			joinCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
			defer cancel()
			_, _, _ = a.JoinMesh(joinCtx, serverID)
		}()
	}
}

func (a *App) syncRunningMeshes(ctx context.Context) {
	statuses := a.Manager.AllStatuses()
	for serverID, st := range statuses {
		if !st.Running {
			continue
		}
		srv, err := a.Store.GetServer(serverID)
		if err != nil || srv.SessionToken == "" {
			_ = a.Manager.Stop(serverID)
			continue
		}
		hc := hub.NewClient(srv.HubURL, srv.SessionToken, srv.HubCertFingerprint)
		prof, err := hc.MeshProfileForDevice(ctx, a.Store.DeviceID(), a.localDeviceHostname(srv.Username))
		if err != nil {
			var apiErr *hub.APIError
			if errors.As(err, &apiErr) && (apiErr.Status == 401 || apiErr.Status == 403) {
				// Account disabled or session revoked by admin: disconnect immediately
				_ = a.Manager.Stop(serverID)
				_, _ = a.Store.UpdateServer(serverID, func(r *store.ServerRecord) error {
					r.SessionToken = ""
					return nil
				})
			}
			continue
		}
		ipChanged := strings.TrimSpace(prof.AssignedIPv4) != "" && strings.TrimSpace(prof.AssignedIPv4) != strings.TrimSpace(st.VirtualIP)
		if prof.ConfigRevision > st.ConfigRevision || ipChanged {
			if prof.AssignedIPv4 != "" && prof.AssignedIPv4 != srv.AssignedIPv4 {
				_, _ = a.Store.UpdateServer(serverID, func(r *store.ServerRecord) error {
					r.NetworkName = prof.NetworkName
					r.AssignedIPv4 = prof.AssignedIPv4
					return nil
				})
				srv.AssignedIPv4 = prof.AssignedIPv4
			}
			_, _ = a.startWithProfile(ctx, *srv, prof)
		}
	}
}

type LoginRequest struct {
	Name        string `json:"name,omitempty"`
	Endpoint    string `json:"endpoint,omitempty"` // https://host:18500 or host:18500 or host
	Host        string `json:"host,omitempty"`
	HubPort     int    `json:"hubPort,omitempty"`
	Fingerprint string `json:"fingerprint,omitempty"`
	Username    string `json:"username"`
	Password    string `json:"password"`
}

func parseHubEndpoint(endpoint, host string, port int) (cleanHost string, cleanPort int, hubURL string, err error) {
	raw := strings.TrimSpace(endpoint)
	if raw == "" {
		raw = strings.TrimSpace(host)
	}
	if raw == "" {
		return "", 0, "", errors.New("请填写远程服务器地址")
	}
	if port <= 0 {
		port = hub.DefaultHubPort
	}
	if strings.HasPrefix(raw, "https://") || strings.HasPrefix(raw, "http://") {
		scheme, rest, _ := strings.Cut(raw, "://")
		rest = strings.Split(rest, "/")[0]
		h, pStr, splitErr := net.SplitHostPort(rest)
		if splitErr == nil {
			if p, err := strconv.Atoi(pStr); err == nil && p > 0 {
				port = p
			}
			cleanHost = h
		} else {
			cleanHost = strings.Trim(rest, "[]")
		}
		hubURL = fmt.Sprintf("%s://%s", strings.ToLower(scheme), net.JoinHostPort(cleanHost, strconv.Itoa(port)))
		return cleanHost, port, hubURL, nil
	}
	if h, pStr, splitErr := net.SplitHostPort(raw); splitErr == nil {
		if p, err := strconv.Atoi(pStr); err == nil && p > 0 {
			port = p
		}
		cleanHost = h
	} else {
		cleanHost = strings.Trim(raw, "[]")
	}
	hubURL = fmt.Sprintf("https://%s", net.JoinHostPort(cleanHost, strconv.Itoa(port)))
	return cleanHost, port, hubURL, nil
}

// LoginServer authenticates against a remote etdeck-hub using independent credentials
// (never reusing DSH login) and pins its TLS certificate fingerprint via TOFU.
func (a *App) LoginServer(ctx context.Context, req LoginRequest) (store.PublicServer, hub.MeshProfile, error) {
	host, port, hubURL, err := parseHubEndpoint(req.Endpoint, req.Host, req.HubPort)
	if err != nil {
		return store.PublicServer{}, hub.MeshProfile{}, err
	}
	username := strings.TrimSpace(req.Username)
	if username == "" || req.Password == "" {
		return store.PublicServer{}, hub.MeshProfile{}, errors.New("请输入用户名和密码")
	}

	// If already recorded locally with a pinned fingerprint, enforce it unless explicitly overridden
	expectedFP := hub.NormalizeFingerprint(req.Fingerprint)
	if expectedFP == "" {
		if list, err := a.Store.ListServers(); err == nil {
			for _, item := range list {
				if strings.EqualFold(item.Host, host) && item.HubPort == port && item.HubCertFingerprint != "" {
					expectedFP = item.HubCertFingerprint
					break
				}
			}
		}
	}

	hc := hub.NewClient(hubURL, "", expectedFP)
	authRes, err := hc.Login(ctx, username, req.Password)
	if err != nil {
		return store.PublicServer{}, hub.MeshProfile{}, err
	}
	fp := expectedFP
	if fp == "" {
		fp = hc.ObservedFingerprint()
	}

	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = host
	}
	defaultSocks5 := ""
	if authRes.Profile.DefaultClientNoTun {
		defaultSocks5 = "socks5://127.0.0.1:10880"
	}
	defaultAutoRestoreForwards := true
	saved, err := a.Store.UpsertServer(store.ServerRecord{
		Name:                     name,
		Host:                     host,
		HubPort:                  port,
		HubURL:                   hubURL,
		HubCertFingerprint:       fp,
		Username:                 authRes.User.Username,
		Role:                     authRes.User.Role,
		SessionToken:             authRes.Token,
		AssignedIPv4:             authRes.User.AssignedIPv4,
		NetworkName:              authRes.Profile.NetworkName,
		LocalNoTun:               authRes.Profile.DefaultClientNoTun,
		LocalSocks5Proxy:         defaultSocks5,
		LocalBypassHostTun:       true,
		LocalAutoRestoreForwards: &defaultAutoRestoreForwards,
	})
	if err != nil {
		return store.PublicServer{}, hub.MeshProfile{}, err
	}
	return saved.Public(), authRes.Profile, nil
}

func (a *App) LogoutServer(ctx context.Context, serverID string) error {
	_ = a.Manager.Stop(serverID)
	srv, err := a.Store.GetServer(serverID)
	if err != nil {
		return err
	}
	if srv.SessionToken != "" {
		hc := hub.NewClient(srv.HubURL, srv.SessionToken, srv.HubCertFingerprint)
		_ = hc.Logout(ctx)
	}
	_, err = a.Store.UpdateServer(srv.ID, func(r *store.ServerRecord) error {
		r.SessionToken = ""
		return nil
	})
	return err
}

func (a *App) DeleteServer(serverID string) error {
	_ = a.Manager.Stop(serverID)
	return a.Store.DeleteServer(serverID)
}

func (a *App) ListServers() ([]map[string]any, error) {
	list, err := a.Store.ListServers()
	if err != nil {
		return nil, err
	}
	out := make([]map[string]any, 0, len(list))
	for _, item := range list {
		out = append(out, map[string]any{
			"server": item.Public(),
			"runner": a.Manager.Status(item.ID),
		})
	}
	return out, nil
}

// JoinMesh pulls the latest shared EasyTier intranet profile from the remote Hub
// (binding a persistent fixed IP lease for this device_id when supported by Hub)
// and starts the local easytier-core daemon to join the entire shared intranet.
func (a *App) JoinMesh(ctx context.Context, serverID string) (easytier.RunnerStatus, hub.MeshProfile, error) {
	srv, hc, err := a.hubClientFor(serverID)
	if err != nil {
		return easytier.RunnerStatus{}, hub.MeshProfile{}, err
	}
	prof, err := hc.MeshProfileForDevice(ctx, a.Store.DeviceID(), a.localDeviceHostname(srv.Username))
	if err != nil {
		return easytier.RunnerStatus{}, hub.MeshProfile{}, fmt.Errorf("从远程 Hub 拉取内网配置失败: %w", err)
	}
	_, _ = a.Store.UpdateServer(srv.ID, func(r *store.ServerRecord) error {
		r.NetworkName = prof.NetworkName
		r.AssignedIPv4 = prof.AssignedIPv4
		r.AutoJoin = true
		return nil
	})
	srv.NetworkName = prof.NetworkName
	srv.AssignedIPv4 = prof.AssignedIPv4

	st, err := a.startWithProfile(ctx, srv, prof)
	return st, prof, err
}

func (a *App) startWithProfile(ctx context.Context, srv store.ServerRecord, prof hub.MeshProfile) (easytier.RunnerStatus, error) {
	settings, _ := a.Store.Settings()
	etVer := prof.EasyTierVersion
	if etVer == "" {
		etVer = settings.EasyTierVersion
	}
	bin, err := easytier.EnsureLocalBinaries(ctx, a.Store.CacheDir(), etVer, settings.MirrorURL)
	if err != nil {
		return easytier.RunnerStatus{}, err
	}

	hostname := a.localDeviceHostname(srv.Username)

	proxyCIDRs := []string{}
	if prof.AllowMemberSubnetProxy {
		for _, c := range srv.LocalProxyCIDRs {
			if len(prof.AllowedProxyCIDRs) == 0 || containsString(prof.AllowedProxyCIDRs, c) {
				proxyCIDRs = append(proxyCIDRs, c)
			}
		}
	}

	var activeForwards []easytier.PortForward
	if srv.AutoRestoreForwardsEnabled() {
		activeForwards = srv.LocalPortForwards
	}

	cliCfg := easytier.ClientConfig{
		InstanceName:    "wgq-" + srv.ID,
		Hostname:        hostname,
		NetworkName:     prof.NetworkName,
		NetworkSecret:   prof.NetworkSecret,
		IPv4:            prof.AssignedIPv4,
		DHCP:            prof.AssignedIPv4 == "",
		DHCPCIDR:        prof.NetworkCIDR,
		Peers:           prof.Peers,
		ProxyCIDRs:      proxyCIDRs,
		PortForwards:    activeForwards,
		NoTun:           srv.LocalNoTun,
		Socks5Proxy:     srv.LocalSocks5Proxy,
		BypassHostTun:   srv.LocalBypassHostTun,
		EnableKCPProxy:  prof.EnableKCPProxy,
		EnableQUICProxy: prof.EnableQUICProxy,
	}
	return a.Manager.Start(ctx, srv.ID, bin, cliCfg, prof.ConfigRevision)
}

func (a *App) LeaveMesh(serverID string) error {
	_, _ = a.Store.UpdateServer(serverID, func(r *store.ServerRecord) error {
		r.AutoJoin = false
		return nil
	})
	return a.Manager.Stop(serverID)
}

func (a *App) ListLeases(ctx context.Context, serverID string) (hub.LeaseListResult, error) {
	_, hc, err := a.hubClientFor(serverID)
	if err != nil {
		return hub.LeaseListResult{}, err
	}
	return hc.ListLeases(ctx)
}

func (a *App) UpdateLease(ctx context.Context, serverID, deviceID, ipv4 string, host *int) (hub.DeviceLease, bool, error) {
	_, hc, err := a.hubClientFor(serverID)
	if err != nil {
		return hub.DeviceLease{}, false, err
	}
	lease, err := hc.UpdateLease(ctx, deviceID, ipv4, host)
	if err != nil {
		return hub.DeviceLease{}, false, err
	}
	reloaded := false
	isLocal := lease.DeviceID == a.Store.DeviceID() || strings.HasSuffix(lease.DeviceKey, ":"+a.Store.DeviceID())
	if isLocal {
		_, _ = a.Store.UpdateServer(serverID, func(r *store.ServerRecord) error {
			r.AssignedIPv4 = lease.IPv4
			return nil
		})
		if st := a.Manager.Status(serverID); st.Running {
			if _, _, jErr := a.JoinMesh(ctx, serverID); jErr == nil {
				reloaded = true
			}
		}
	}
	return lease, reloaded, nil
}

func (a *App) DeleteLease(ctx context.Context, serverID, deviceID string) error {
	_, hc, err := a.hubClientFor(serverID)
	if err != nil {
		return err
	}
	return hc.DeleteLease(ctx, deviceID)
}

type LocalMeshPrefs struct {
	LocalNoTun               *bool                  `json:"localNoTun,omitempty"`
	LocalSocks5Proxy         *string                `json:"localSocks5Proxy,omitempty"`
	LocalBypassHostTun       *bool                  `json:"localBypassHostTun,omitempty"`
	LocalAutoRestoreForwards *bool                  `json:"localAutoRestoreForwards,omitempty"`
	LocalProxyCIDRs          []string               `json:"localProxyCidrs,omitempty"`
	LocalPortForwards        []easytier.PortForward `json:"localPortForwards,omitempty"`
	AutoJoin                 *bool                  `json:"autoJoin,omitempty"`
}

func (a *App) UpdateLocalMeshPrefs(serverID string, prefs LocalMeshPrefs) (store.PublicServer, error) {
	for _, c := range prefs.LocalProxyCIDRs {
		if strings.TrimSpace(c) != "" {
			if err := easytier.ValidateCIDR(c); err != nil {
				return store.PublicServer{}, err
			}
		}
	}
	var normalizedSocks5 *string
	if prefs.LocalSocks5Proxy != nil {
		norm, err := easytier.NormalizeSocks5Proxy(*prefs.LocalSocks5Proxy)
		if err != nil {
			return store.PublicServer{}, err
		}
		normalizedSocks5 = &norm
	}
	saved, err := a.Store.UpdateServer(serverID, func(r *store.ServerRecord) error {
		if prefs.LocalNoTun != nil {
			r.LocalNoTun = *prefs.LocalNoTun
		}
		if normalizedSocks5 != nil {
			r.LocalSocks5Proxy = *normalizedSocks5
		}
		if prefs.LocalBypassHostTun != nil {
			r.LocalBypassHostTun = *prefs.LocalBypassHostTun
		}
		if prefs.LocalAutoRestoreForwards != nil {
			v := *prefs.LocalAutoRestoreForwards
			r.LocalAutoRestoreForwards = &v
		}
		if prefs.LocalProxyCIDRs != nil {
			r.LocalProxyCIDRs = prefs.LocalProxyCIDRs
		}
		if prefs.LocalPortForwards != nil {
			r.LocalPortForwards = prefs.LocalPortForwards
		}
		if prefs.AutoJoin != nil {
			r.AutoJoin = *prefs.AutoJoin
		}
		return nil
	})
	return saved.Public(), err
}

func (a *App) TestSSH(ctx context.Context, req deploy.SSHParams) (map[string]any, error) {
	scan, err := deploy.ScanRemote(ctx, a.Store, req, "", 0, 0, 0)
	if err != nil {
		return nil, err
	}
	return map[string]any{"connected": true, "scan": scan}, nil
}

func (a *App) InspectSSHKey(key, passphrase string) (sshx.KeyInfo, error) {
	return sshx.InspectKey(key, passphrase)
}

func (a *App) DeployRemote(ctx context.Context, req deploy.DeployRequest) (*deploy.DeployResult, *store.PublicServer, error) {
	res, err := deploy.DeployRemote(ctx, a.Store, req, nil)
	if err != nil {
		return nil, nil, err
	}
	// If initial admin was created over SSH during deploy, auto-login via HTTPS so UI is immediately ready
	if res.AdminUser != nil && req.AdminPass != "" {
		if pub, _, loginErr := a.LoginServer(ctx, LoginRequest{
			Name:        req.Host,
			Host:        req.Host,
			HubPort:     res.HubPort,
			Fingerprint: res.HubCertFingerprint,
			Username:    res.AdminUser.Username,
			Password:    req.AdminPass,
		}); loginErr == nil {
			return res, &pub, nil
		}
	}
	return res, nil, nil
}

func (a *App) RegisterAdminViaSSH(ctx context.Context, req deploy.SSHRegisterRequest, autoLogin bool) (*deploy.SSHRegisterResult, *store.PublicServer, error) {
	res, err := deploy.RegisterAccountViaSSH(ctx, a.Store, req)
	if err != nil {
		return nil, nil, err
	}
	if autoLogin {
		if pub, _, loginErr := a.LoginServer(ctx, LoginRequest{
			Name:        res.Host,
			Host:        res.Host,
			HubPort:     res.HubPort,
			Fingerprint: res.HubCertFingerprint,
			Username:    res.User.Username,
			Password:    req.Password,
		}); loginErr == nil {
			return res, &pub, nil
		}
	}
	return res, nil, nil
}

func (a *App) UninstallRemote(ctx context.Context, req deploy.UninstallRequest) (string, error) {
	return deploy.UninstallRemote(ctx, a.Store, req)
}

func (a *App) HubClient(serverID string) (store.ServerRecord, *hub.Client, error) {
	return a.hubClientFor(serverID)
}

func (a *App) hubClientFor(serverID string) (store.ServerRecord, *hub.Client, error) {
	srv, err := a.Store.GetServer(serverID)
	if err != nil {
		return store.ServerRecord{}, nil, err
	}
	if strings.TrimSpace(srv.SessionToken) == "" {
		return *srv, nil, errors.New("当前服务器未登录，请先使用独立账号登录")
	}
	return *srv, hub.NewClient(srv.HubURL, srv.SessionToken, srv.HubCertFingerprint), nil
}

func sanitizeNodeLabel(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	res := strings.Trim(b.String(), "-")
	if res == "" {
		return "node"
	}
	return res
}

func containsString(list []string, target string) bool {
	for _, s := range list {
		if strings.EqualFold(strings.TrimSpace(s), strings.TrimSpace(target)) {
			return true
		}
	}
	return false
}
