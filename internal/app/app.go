// Package app coordinates local client state, independent remote Hub sessions,
// SSH deployment/admin registration, and managed EasyTier shared-intranet runners.
package app

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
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

type cachedHubClient struct {
	hubURL      string
	token       string
	fingerprint string
	client      *hub.Client
}

type App struct {
	Store   *store.Store
	Manager *easytier.Manager

	appCtx    context.Context
	appCancel context.CancelFunc
	bgWG      sync.WaitGroup

	syncMu     sync.Mutex
	syncCancel context.CancelFunc

	hubClientsMu sync.Mutex
	hubClients   map[string]*cachedHubClient
	closed       bool

	srvOpMu    sync.Mutex
	srvOpLocks map[string]*sync.Mutex
}

func New(home string) (*App, error) {
	st, err := store.Open(home)
	if err != nil {
		return nil, err
	}
	appCtx, appCancel := context.WithCancel(context.Background())
	return &App{
		Store:      st,
		Manager:    easytier.NewManager(st.RunDir()),
		appCtx:     appCtx,
		appCancel:  appCancel,
		hubClients: make(map[string]*cachedHubClient),
		srvOpLocks: make(map[string]*sync.Mutex),
	}, nil
}

func (a *App) serverLock(serverID string) *sync.Mutex {
	a.srvOpMu.Lock()
	defer a.srvOpMu.Unlock()
	if a.srvOpLocks == nil {
		a.srvOpLocks = make(map[string]*sync.Mutex)
	}
	lk, ok := a.srvOpLocks[serverID]
	if !ok {
		lk = &sync.Mutex{}
		a.srvOpLocks[serverID] = lk
	}
	return lk
}

func (a *App) Close() {
	a.hubClientsMu.Lock()
	a.closed = true
	a.hubClientsMu.Unlock()

	if a.appCancel != nil {
		a.appCancel()
	}
	a.syncMu.Lock()
	if a.syncCancel != nil {
		a.syncCancel()
		a.syncCancel = nil
	}
	a.syncMu.Unlock()

	// Wait for background sync and AutoJoin goroutines to finish before tearing down clients/runners.
	a.bgWG.Wait()
	a.closeHubClients()
	a.Manager.StopAll()
}

// StartBackgroundSync polls Hub profiles every 30s for running local mesh instances.
// When an admin rotates the network secret or edits server listeners, active clients
// auto-reload seamlessly; if an account is disabled/deleted, the local runner stops immediately.
func (a *App) StartBackgroundSync() {
	a.syncMu.Lock()
	defer a.syncMu.Unlock()
	if a.syncCancel != nil || a.appCtx.Err() != nil {
		return
	}
	ctx, cancel := context.WithCancel(a.appCtx)
	a.syncCancel = cancel
	a.bgWG.Add(1)
	go func() {
		defer a.bgWG.Done()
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
	if a.appCtx.Err() != nil {
		return
	}
	list, err := a.Store.ListServers()
	if err != nil {
		return
	}
	for _, srv := range list {
		if !srv.AutoJoin || strings.TrimSpace(srv.SessionToken) == "" {
			continue
		}
		serverID := srv.ID
		a.bgWG.Add(1)
		go func() {
			defer a.bgWG.Done()
			baseCtx := a.appCtx
			if ctx != nil {
				var stopWatch func() bool
				var cancelBase context.CancelFunc
				baseCtx, cancelBase = context.WithCancel(a.appCtx)
				stopWatch = context.AfterFunc(ctx, cancelBase)
				defer func() {
					stopWatch()
					cancelBase()
				}()
			}
			joinCtx, cancel := context.WithTimeout(baseCtx, 25*time.Second)
			defer cancel()
			_, _, _ = a.JoinMesh(joinCtx, serverID)
		}()
	}
}

func (a *App) syncRunningMeshes(ctx context.Context) {
	statuses := a.Manager.AllStatuses()
	for serverID, st := range statuses {
		if !st.Running || ctx.Err() != nil {
			continue
		}
		srv, err := a.Store.GetServer(serverID)
		if err != nil || strings.TrimSpace(srv.SessionToken) == "" {
			lk := a.serverLock(serverID)
			lk.Lock()
			_ = a.Manager.Stop(serverID)
			a.dropHubClient(serverID)
			lk.Unlock()
			continue
		}
		hc := a.getOrCreateHubClient(*srv)
		prof, err := hc.MeshProfileForDevice(ctx, a.Store.DeviceID(), a.localDeviceHostname(srv.Username))
		if err != nil {
			var apiErr *hub.APIError
			if errors.As(err, &apiErr) && (apiErr.Status == 401 || apiErr.Status == 403) {
				// Account disabled or session revoked by admin: disconnect immediately
				lk := a.serverLock(serverID)
				lk.Lock()
				_ = a.Manager.Stop(serverID)
				_, _ = a.Store.UpdateServer(serverID, func(r *store.ServerRecord) error {
					r.SessionToken = ""
					return nil
				})
				a.dropHubClient(serverID)
				lk.Unlock()
			}
			continue
		}
		ipChanged := strings.TrimSpace(prof.AssignedIPv4) != strings.TrimSpace(st.VirtualIP)
		revChanged := prof.ConfigRevision != st.ConfigRevision
		netChanged := prof.NetworkName != "" && prof.NetworkName != st.NetworkName
		if revChanged || ipChanged || netChanged {
			lk := a.serverLock(serverID)
			lk.Lock()
			// Re-verify under lock so we never resurrect a mesh stopped/logged-out/deleted mid-request.
			curSt := a.Manager.Status(serverID)
			curSrv, curErr := a.Store.GetServer(serverID)
			if curSt.Running && curErr == nil && strings.TrimSpace(curSrv.SessionToken) != "" && ctx.Err() == nil {
				if prof.AssignedIPv4 != curSrv.AssignedIPv4 || (prof.NetworkName != "" && prof.NetworkName != curSrv.NetworkName) {
					_, _ = a.Store.UpdateServer(serverID, func(r *store.ServerRecord) error {
						if prof.NetworkName != "" {
							r.NetworkName = prof.NetworkName
						}
						r.AssignedIPv4 = prof.AssignedIPv4
						return nil
					})
					if prof.NetworkName != "" {
						curSrv.NetworkName = prof.NetworkName
					}
					curSrv.AssignedIPv4 = prof.AssignedIPv4
				}
				_, _ = a.startWithProfile(ctx, *curSrv, prof)
			}
			lk.Unlock()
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
	if strings.ContainsAny(raw, " \t\r\n") {
		return "", 0, "", errors.New("远程服务器地址不能包含空白或换行字符")
	}
	if port < 0 || port > 65535 {
		return "", 0, "", fmt.Errorf("无效的 Hub 端口: %d（有效范围 1-65535）", port)
	}
	if port == 0 {
		port = hub.DefaultHubPort
	}

	rawForURL := raw
	if strings.Contains(raw, "://") {
		low := strings.ToLower(raw)
		if strings.HasPrefix(low, "http://") {
			return "", 0, "", errors.New("安全策略限制：Hub 仅允许使用 https:// 协议，禁止明文 http://")
		}
		if !strings.HasPrefix(low, "https://") {
			return "", 0, "", errors.New("仅支持 https:// 协议或主机地址")
		}
	} else {
		rawForURL = "https://" + raw
	}
	u, parseErr := url.Parse(rawForURL)
	if parseErr != nil || u.Host == "" {
		return "", 0, "", fmt.Errorf("无效的远程服务器地址: %q", raw)
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", 0, "", errors.New("远程服务器地址不能包含凭据、查询参数或片段")
	}
	cleanHost = strings.TrimSpace(u.Hostname())
	if cleanHost == "" || strings.ContainsAny(cleanHost, "/\\@#? ") {
		return "", 0, "", fmt.Errorf("无效的远程服务器主机名: %q", raw)
	}
	if pStr := u.Port(); pStr != "" {
		p, pErr := strconv.Atoi(pStr)
		if pErr != nil || p < 1 || p > 65535 {
			return "", 0, "", fmt.Errorf("无效的 Hub 端口: %q（有效范围 1-65535）", pStr)
		}
		port = p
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
	var prevServer *store.ServerRecord
	if list, err := a.Store.ListServers(); err == nil {
		for _, item := range list {
			if strings.EqualFold(item.Host, host) && item.HubPort == port {
				cp := item
				prevServer = &cp
				if expectedFP == "" && item.HubCertFingerprint != "" {
					expectedFP = item.HubCertFingerprint
				}
				break
			}
		}
	}

	hc := hub.NewClient(hubURL, "", expectedFP)
	defer hc.Close()
	authRes, err := hc.Login(ctx, username, req.Password)
	if err != nil {
		return store.PublicServer{}, hub.MeshProfile{}, err
	}
	fp := expectedFP
	if fp == "" {
		fp = hc.ObservedFingerprint()
	}

	// Pass empty Name when not explicitly provided so UpsertServer preserves any existing custom alias.
	name := strings.TrimSpace(req.Name)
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
	// If switching accounts on the same Hub endpoint, stop the previous user's mesh runner.
	if prevServer != nil && prevServer.ID == saved.ID && !strings.EqualFold(prevServer.Username, authRes.User.Username) {
		_ = a.Manager.Stop(saved.ID)
	}
	a.dropHubClient(saved.ID)
	return saved.Public(), authRes.Profile, nil
}

func (a *App) LogoutServer(ctx context.Context, serverID string) error {
	srv, err := a.Store.GetServer(serverID)
	if err != nil {
		return err
	}
	lk := a.serverLock(srv.ID)
	lk.Lock()
	defer lk.Unlock()

	_ = a.Manager.Stop(srv.ID)
	if strings.TrimSpace(srv.SessionToken) != "" {
		hc := a.getOrCreateHubClient(*srv)
		_ = hc.Logout(ctx)
	}
	_, err = a.Store.UpdateServer(srv.ID, func(r *store.ServerRecord) error {
		r.SessionToken = ""
		return nil
	})
	// Drop cached client AFTER clearing SessionToken in Store to prevent TOCTOU repopulation.
	a.dropHubClient(srv.ID)
	return err
}

func (a *App) DeleteServer(serverID string) error {
	srv, err := a.Store.GetServer(serverID)
	if err != nil {
		a.dropHubClient(serverID)
		return err
	}
	lk := a.serverLock(srv.ID)
	lk.Lock()
	defer lk.Unlock()

	_ = a.Manager.Stop(srv.ID)
	delErr := a.Store.DeleteServer(srv.ID)
	// Drop cached client AFTER deleting from Store to prevent TOCTOU repopulation.
	a.dropHubClient(srv.ID)
	return delErr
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
	lk := a.serverLock(srv.ID)
	lk.Lock()
	defer lk.Unlock()

	prof, err := hc.MeshProfileForDevice(ctx, a.Store.DeviceID(), a.localDeviceHostname(srv.Username))
	if err != nil {
		return easytier.RunnerStatus{}, hub.MeshProfile{}, fmt.Errorf("从远程 Hub 拉取内网配置失败: %w", err)
	}
	updated, updErr := a.Store.UpdateServer(srv.ID, func(r *store.ServerRecord) error {
		r.NetworkName = prof.NetworkName
		r.AssignedIPv4 = prof.AssignedIPv4
		r.AutoJoin = true
		return nil
	})
	if updErr == nil {
		srv = updated
	} else {
		srv.NetworkName = prof.NetworkName
		srv.AssignedIPv4 = prof.AssignedIPv4
	}

	st, err := a.startWithProfile(ctx, srv, prof)
	return st, prof, err
}

// JoinMeshWithOptions joins the mesh with an optional ephemeral no-tun override (does not overwrite saved LocalNoTun).
func (a *App) JoinMeshWithOptions(ctx context.Context, serverID string, ephemeralNoTun bool) (easytier.RunnerStatus, hub.MeshProfile, error) {
	srv, hc, err := a.hubClientFor(serverID)
	if err != nil {
		return easytier.RunnerStatus{}, hub.MeshProfile{}, err
	}
	lk := a.serverLock(srv.ID)
	lk.Lock()
	defer lk.Unlock()

	prof, err := hc.MeshProfileForDevice(ctx, a.Store.DeviceID(), a.localDeviceHostname(srv.Username))
	if err != nil {
		return easytier.RunnerStatus{}, hub.MeshProfile{}, fmt.Errorf("从远程 Hub 拉取内网配置失败: %w", err)
	}
	srv.NetworkName = prof.NetworkName
	srv.AssignedIPv4 = prof.AssignedIPv4
	if ephemeralNoTun {
		srv.LocalNoTun = true
	}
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
	targetID := serverID
	if srv, err := a.Store.GetServer(serverID); err == nil {
		targetID = srv.ID
	}
	lk := a.serverLock(targetID)
	lk.Lock()
	defer lk.Unlock()

	_, _ = a.Store.UpdateServer(targetID, func(r *store.ServerRecord) error {
		r.AutoJoin = false
		return nil
	})
	return a.Manager.Stop(targetID)
}

// StopMesh stops a running local runner without modifying saved AutoJoin preferences.
func (a *App) StopMesh(serverID string) error {
	targetID := serverID
	if srv, err := a.Store.GetServer(serverID); err == nil {
		targetID = srv.ID
	}
	lk := a.serverLock(targetID)
	lk.Lock()
	defer lk.Unlock()
	return a.Manager.Stop(targetID)
}

func (a *App) ListLeases(ctx context.Context, serverID string) (hub.LeaseListResult, error) {
	_, hc, err := a.hubClientFor(serverID)
	if err != nil {
		return hub.LeaseListResult{}, err
	}
	return hc.ListLeases(ctx)
}

func (a *App) UpdateLease(ctx context.Context, serverID, deviceID, ipv4 string, host *int) (hub.DeviceLease, bool, error) {
	srv, hc, err := a.hubClientFor(serverID)
	if err != nil {
		return hub.DeviceLease{}, false, err
	}
	lease, err := hc.UpdateLease(ctx, deviceID, ipv4, host)
	if err != nil {
		return hub.DeviceLease{}, false, err
	}
	reloaded := false
	isLocal := strings.EqualFold(lease.Username, srv.Username) &&
		(lease.DeviceID == a.Store.DeviceID() || strings.HasSuffix(lease.DeviceKey, ":"+a.Store.DeviceID()))
	if isLocal {
		_, _ = a.Store.UpdateServer(srv.ID, func(r *store.ServerRecord) error {
			r.AssignedIPv4 = lease.IPv4
			return nil
		})
		if st := a.Manager.Status(srv.ID); st.Running {
			if _, _, jErr := a.JoinMesh(ctx, srv.ID); jErr == nil {
				reloaded = true
			}
		}
	}
	return lease, reloaded, nil
}

func (a *App) DeleteLease(ctx context.Context, serverID, deviceID string) error {
	srv, hc, err := a.hubClientFor(serverID)
	if err != nil {
		return err
	}
	if err := hc.DeleteLease(ctx, deviceID); err != nil {
		return err
	}
	cleanTarget := strings.TrimSpace(deviceID)
	isLocal := cleanTarget == a.Store.DeviceID() || strings.HasSuffix(cleanTarget, ":"+a.Store.DeviceID())
	if isLocal {
		_, _ = a.Store.UpdateServer(srv.ID, func(r *store.ServerRecord) error {
			r.AssignedIPv4 = ""
			return nil
		})
		if st := a.Manager.Status(srv.ID); st.Running {
			_, _, _ = a.JoinMesh(ctx, srv.ID)
		}
	}
	return nil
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
	var cleanCIDRs []string
	if prefs.LocalProxyCIDRs != nil {
		cleanCIDRs = make([]string, 0, len(prefs.LocalProxyCIDRs))
		for _, c := range prefs.LocalProxyCIDRs {
			c = strings.TrimSpace(c)
			if c == "" {
				continue
			}
			if err := easytier.ValidateCIDR(c); err != nil {
				return store.PublicServer{}, err
			}
			cleanCIDRs = append(cleanCIDRs, c)
		}
	}
	var cleanForwards []easytier.PortForward
	if prefs.LocalPortForwards != nil {
		cleanForwards = make([]easytier.PortForward, 0, len(prefs.LocalPortForwards))
		for _, pf := range prefs.LocalPortForwards {
			normPF, err := easytier.ValidatePortForward(pf)
			if err != nil {
				return store.PublicServer{}, err
			}
			cleanForwards = append(cleanForwards, normPF)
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
	targetID := serverID
	if srv, err := a.Store.GetServer(serverID); err == nil {
		targetID = srv.ID
	}
	saved, err := a.Store.UpdateServer(targetID, func(r *store.ServerRecord) error {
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
			r.LocalProxyCIDRs = cleanCIDRs
		}
		if prefs.LocalPortForwards != nil {
			r.LocalPortForwards = cleanForwards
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
		return res, nil, err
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
		} else {
			res.Logs = append(res.Logs, fmt.Sprintf("警告: 管理员注册成功，但自动 HTTPS 登录失败（请检查安全组端口 %d 后手动登录）: %v", res.HubPort, loginErr))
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
		} else {
			res.AutoLoginError = loginErr.Error()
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
		a.dropHubClient(srv.ID)
		return *srv, nil, errors.New("当前服务器未登录，请先使用独立账号登录")
	}
	return *srv, a.getOrCreateHubClient(*srv), nil
}

func (a *App) getOrCreateHubClient(srv store.ServerRecord) *hub.Client {
	hubURL := strings.TrimRight(strings.TrimSpace(srv.HubURL), "/")
	token := strings.TrimSpace(srv.SessionToken)
	fp := hub.NormalizeFingerprint(srv.HubCertFingerprint)

	a.hubClientsMu.Lock()
	if a.closed {
		a.hubClientsMu.Unlock()
		return hub.NewClient(hubURL, token, fp)
	}
	if a.hubClients == nil {
		a.hubClients = make(map[string]*cachedHubClient)
	}
	if existing, ok := a.hubClients[srv.ID]; ok {
		if existing.hubURL == hubURL && existing.token == token && existing.fingerprint == fp {
			c := existing.client
			a.hubClientsMu.Unlock()
			return c
		}
		old := existing.client
		fresh := hub.NewClient(hubURL, token, fp)
		a.hubClients[srv.ID] = &cachedHubClient{
			hubURL:      hubURL,
			token:       token,
			fingerprint: fp,
			client:      fresh,
		}
		a.hubClientsMu.Unlock()
		old.Close()
		return fresh
	}
	fresh := hub.NewClient(hubURL, token, fp)
	a.hubClients[srv.ID] = &cachedHubClient{
		hubURL:      hubURL,
		token:       token,
		fingerprint: fp,
		client:      fresh,
	}
	a.hubClientsMu.Unlock()
	return fresh
}

func (a *App) dropHubClient(serverID string) {
	a.hubClientsMu.Lock()
	var old *hub.Client
	if existing, ok := a.hubClients[serverID]; ok {
		old = existing.client
		delete(a.hubClients, serverID)
	}
	a.hubClientsMu.Unlock()
	if old != nil {
		old.Close()
	}
}

func (a *App) closeHubClients() {
	a.hubClientsMu.Lock()
	clients := make([]*hub.Client, 0, len(a.hubClients))
	for id, entry := range a.hubClients {
		clients = append(clients, entry.client)
		delete(a.hubClients, id)
	}
	a.hubClientsMu.Unlock()
	for _, c := range clients {
		c.Close()
	}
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
