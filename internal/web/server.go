// Package web serves the local EasyTier Deck Web Console and REST API.
// Notice: authentication to remote EasyTier servers is completely independent
// and never reuses DSH credentials.
package web

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"

	"wgq-easytier/internal/app"
	"wgq-easytier/internal/deploy"
	"wgq-easytier/internal/easytier"
	"wgq-easytier/internal/hub"
	"wgq-easytier/internal/store"
)

const csrfCookieName = "etdeck_csrf"

type Server struct {
	app         *app.App
	mux         *http.ServeMux
	allowRemote bool
	csrfToken   string
}

func NewServer(a *app.App) *Server {
	return NewServerWithOptions(a, false)
}

func NewServerWithOptions(a *app.App, allowRemote bool) *Server {
	buf := make([]byte, 24)
	_, _ = rand.Read(buf)
	s := &Server{
		app:         a,
		mux:         http.NewServeMux(),
		allowRemote: allowRemote,
		csrfToken:   base64.RawURLEncoding.EncodeToString(buf),
	}
	s.routes()
	return s
}

func (s *Server) CSRFToken() string { return s.csrfToken }

func isLoopbackHost(hostHeader string) bool {
	h := strings.TrimSpace(hostHeader)
	if h == "" {
		return false
	}
	if host, _, err := net.SplitHostPort(h); err == nil {
		h = host
	}
	h = strings.Trim(strings.ToLower(h), "[]")
	if h == "localhost" || h == "127.0.0.1" || h == "::1" {
		return true
	}
	if ip := net.ParseIP(h); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

func (s *Server) validLocalAuth(r *http.Request) bool {
	expectedAPI := s.app.Store.LocalAPIToken()
	if expectedAPI != "" {
		cand := strings.TrimSpace(r.Header.Get("X-Etdeck-Token"))
		if cand == "" {
			auth := strings.TrimSpace(r.Header.Get("Authorization"))
			if strings.HasPrefix(strings.ToLower(auth), "bearer ") {
				cand = strings.TrimSpace(auth[7:])
			}
		}
		if cand != "" && subtle.ConstantTimeCompare([]byte(cand), []byte(expectedAPI)) == 1 {
			return true
		}
	}
	// Standalone browser UI double-submit SameSite=Strict CSRF cookie + header
	if c, err := r.Cookie(csrfCookieName); err == nil && c.Value != "" {
		hdr := strings.TrimSpace(r.Header.Get("X-Etdeck-CSRF"))
		if hdr != "" &&
			subtle.ConstantTimeCompare([]byte(c.Value), []byte(s.csrfToken)) == 1 &&
			subtle.ConstantTimeCompare([]byte(hdr), []byte(s.csrfToken)) == 1 {
			return true
		}
	}
	return false
}

func (s *Server) validDownloadCookieAuth(r *http.Request) bool {
	if s.validLocalAuth(r) {
		return true
	}
	if r.Method != http.MethodGet {
		return false
	}
	if c, err := r.Cookie(csrfCookieName); err == nil && c.Value != "" {
		return subtle.ConstantTimeCompare([]byte(c.Value), []byte(s.csrfToken)) == 1
	}
	return false
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// 1. Block DNS rebinding unless explicitly bound with --allow-remote
	if !s.allowRemote && !isLoopbackHost(r.Host) {
		writeErr(w, http.StatusForbidden, "禁止非本机 Host 访问（防 DNS 重绑定）")
		return
	}

	isAPI := strings.HasPrefix(r.URL.Path, "/api/")
	if isAPI {
		// 2. Block cross-site requests via Sec-Fetch-Site and Origin validation
		sfs := strings.ToLower(strings.TrimSpace(r.Header.Get("Sec-Fetch-Site")))
		if sfs == "cross-site" || (r.Method != http.MethodGet && r.Method != http.MethodHead && sfs != "" && sfs != "same-origin" && sfs != "none") {
			writeErr(w, http.StatusForbidden, "拒绝跨站请求")
			return
		}
		if origin := strings.TrimSpace(r.Header.Get("Origin")); origin != "" {
			u, err := url.Parse(origin)
			if err != nil || !strings.EqualFold(u.Host, r.Host) {
				writeErr(w, http.StatusForbidden, "拒绝跨源 Origin 请求")
				return
			}
		}
		// 3. Authenticate all /api/v1/* endpoints except unauthenticated liveness check /api/v1/health
		isArtifactDownload := r.Method == http.MethodGet &&
			strings.HasPrefix(r.URL.Path, "/api/v1/downloads/") &&
			r.URL.Path != "/api/v1/downloads/config"
		if !(r.Method == http.MethodGet && r.URL.Path == "/api/v1/health") {
			authed := s.validLocalAuth(r)
			if !authed && isArtifactDownload {
				authed = s.validDownloadCookieAuth(r)
			}
			if !authed {
				writeErr(w, http.StatusUnauthorized, "缺少有效的本地控制台认证令牌（请刷新页面或通过 X-Etdeck-Token 鉴权）")
				return
			}
		}
	} else if r.Method == http.MethodGet && (r.URL.Path == "/" || r.URL.Path == "/index.html") {
		http.SetCookie(w, &http.Cookie{
			Name:     csrfCookieName,
			Value:    s.csrfToken,
			Path:     "/",
			SameSite: http.SameSiteStrictMode,
		})
	}

	s.mux.ServeHTTP(w, r)
}

func (s *Server) routes() {
	// Health, local settings & cross-platform client download center
	s.mux.HandleFunc("GET /api/v1/health", s.handleHealth)
	s.mux.HandleFunc("GET /api/v1/settings", s.handleGetSettings)
	s.mux.HandleFunc("PUT /api/v1/settings", s.handlePutSettings)
	s.mux.HandleFunc("GET /api/v1/downloads", s.handleGetDownloads)
	s.mux.HandleFunc("PUT /api/v1/downloads/config", s.handlePutDownloadsConfig)
	s.mux.HandleFunc("GET /api/v1/downloads/{platform}", s.handleDownloadLocalArtifact)

	// SSH key inspect, scan, deploy, SSH-only admin register, SSH uninstall
	s.mux.HandleFunc("POST /api/v1/ssh/key-info", s.handleKeyInfo)
	s.mux.HandleFunc("POST /api/v1/deploy/scan", s.handleScan)
	s.mux.HandleFunc("POST /api/v1/deploy/server", s.handleDeploy)
	s.mux.HandleFunc("POST /api/v1/deploy/register-admin", s.handleRegisterAdmin)
	s.mux.HandleFunc("POST /api/v1/deploy/uninstall", s.handleUninstall)

	// Independent account login & saved remote servers
	s.mux.HandleFunc("GET /api/v1/servers", s.handleListServers)
	s.mux.HandleFunc("POST /api/v1/servers/login", s.handleServerLogin)
	s.mux.HandleFunc("POST /api/v1/servers/{id}/logout", s.handleServerLogout)
	s.mux.HandleFunc("DELETE /api/v1/servers/{id}", s.handleServerDelete)
	s.mux.HandleFunc("POST /api/v1/servers/{id}/password", s.handleServerChangePass)

	// Shared EasyTier intranet join / leave / local preferences / live topology / leases / logs
	s.mux.HandleFunc("POST /api/v1/servers/{id}/mesh/join", s.handleMeshJoin)
	s.mux.HandleFunc("POST /api/v1/servers/{id}/mesh/leave", s.handleMeshLeave)
	s.mux.HandleFunc("PUT /api/v1/servers/{id}/mesh/prefs", s.handleMeshPrefs)
	s.mux.HandleFunc("GET /api/v1/servers/{id}/mesh/topology", s.handleMeshTopology)
	s.mux.HandleFunc("GET /api/v1/servers/{id}/mesh/leases", s.handleMeshListLeases)
	s.mux.HandleFunc("PUT /api/v1/servers/{id}/mesh/leases/{deviceId}", s.handleMeshUpdateLease)
	s.mux.HandleFunc("DELETE /api/v1/servers/{id}/mesh/leases/{deviceId}", s.handleMeshDeleteLease)
	s.mux.HandleFunc("GET /api/v1/servers/{id}/mesh/logs", s.handleMeshLogs)

	// Admin-only server config & member management (forwarded to remote Hub using admin token)
	s.mux.HandleFunc("GET /api/v1/servers/{id}/admin/mesh-config", s.handleAdminGetMeshConfig)
	s.mux.HandleFunc("PUT /api/v1/servers/{id}/admin/mesh-config", s.handleAdminPutMeshConfig)
	s.mux.HandleFunc("POST /api/v1/servers/{id}/admin/rotate-secret", s.handleAdminRotateSecret)
	s.mux.HandleFunc("GET /api/v1/servers/{id}/admin/raw-config", s.handleAdminGetRawConfig)
	s.mux.HandleFunc("PUT /api/v1/servers/{id}/admin/raw-config", s.handleAdminPutRawConfig)
	s.mux.HandleFunc("POST /api/v1/servers/{id}/admin/service/{action}", s.handleAdminServiceAction)
	s.mux.HandleFunc("GET /api/v1/servers/{id}/admin/logs", s.handleAdminLogs)
	s.mux.HandleFunc("GET /api/v1/servers/{id}/admin/users", s.handleAdminListUsers)
	s.mux.HandleFunc("POST /api/v1/servers/{id}/admin/users", s.handleAdminCreateUser)
	s.mux.HandleFunc("PUT /api/v1/servers/{id}/admin/users/{uid}", s.handleAdminUpdateUser)
	s.mux.HandleFunc("DELETE /api/v1/servers/{id}/admin/users/{uid}", s.handleAdminDeleteUser)

	sub, _ := fs.Sub(staticFS, "static")
	s.mux.Handle("/", http.FileServer(http.FS(sub)))
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeOK(w, map[string]any{
		"ok":      true,
		"service": "wgq-easytier-etdeck",
		"version": "0.1.0",
	})
}

func (s *Server) handleGetSettings(w http.ResponseWriter, r *http.Request) {
	st, err := s.app.Store.Settings()
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeOK(w, st)
}

func (s *Server) handlePutSettings(w http.ResponseWriter, r *http.Request) {
	var req struct {
		EasyTierVersion *string `json:"easyTierVersion,omitempty"`
		MirrorURL       *string `json:"mirrorUrl,omitempty"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	var cleanVer *string
	if req.EasyTierVersion != nil {
		v, err := easytier.ValidateVersion(*req.EasyTierVersion)
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		cleanVer = &v
	}
	if err := s.app.Store.UpdateSettings(func(st *store.Settings) {
		if cleanVer != nil {
			st.EasyTierVersion = *cleanVer
		}
		if req.MirrorURL != nil {
			st.MirrorURL = strings.TrimSpace(*req.MirrorURL)
		}
	}); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	st, _ := s.app.Store.Settings()
	writeOK(w, st)
}

func (s *Server) handleKeyInfo(w http.ResponseWriter, r *http.Request) {
	var req struct {
		PrivateKey string `json:"privateKey"`
		Passphrase string `json:"passphrase"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	info, err := s.app.InspectSSHKey(req.PrivateKey, req.Passphrase)
	if err != nil {
		writeOK(w, map[string]any{"usable": false, "info": info, "error": err.Error()})
		return
	}
	writeOK(w, map[string]any{"usable": true, "info": info})
}

func (s *Server) handleScan(w http.ResponseWriter, r *http.Request) {
	var req struct {
		deploy.SSHParams
		InstallDir string `json:"installDir,omitempty"`
		HubPort    int    `json:"hubPort,omitempty"`
		RelayPort  int    `json:"relayPort,omitempty"`
		WSPort     int    `json:"wsPort,omitempty"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	res, err := deploy.ScanRemote(r.Context(), s.app.Store, req.SSHParams, req.InstallDir, req.HubPort, req.RelayPort, req.WSPort)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeOK(w, res)
}

func (s *Server) handleDeploy(w http.ResponseWriter, r *http.Request) {
	var req deploy.DeployRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	res, pub, err := s.app.DeployRemote(r.Context(), req)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeOK(w, map[string]any{"deploy": res, "server": pub})
}

func (s *Server) handleRegisterAdmin(w http.ResponseWriter, r *http.Request) {
	var req struct {
		deploy.SSHRegisterRequest
		AutoLogin *bool `json:"autoLogin,omitempty"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	autoLogin := true
	if req.AutoLogin != nil {
		autoLogin = *req.AutoLogin
	}
	res, pub, err := s.app.RegisterAdminViaSSH(r.Context(), req.SSHRegisterRequest, autoLogin)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeOK(w, map[string]any{"register": res, "server": pub})
}

func (s *Server) handleUninstall(w http.ResponseWriter, r *http.Request) {
	var req deploy.UninstallRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	msg, err := s.app.UninstallRemote(r.Context(), req)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeOK(w, map[string]any{"message": msg})
}

func (s *Server) handleListServers(w http.ResponseWriter, r *http.Request) {
	items, err := s.app.ListServers()
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeOK(w, map[string]any{"items": items})
}

func (s *Server) handleServerLogin(w http.ResponseWriter, r *http.Request) {
	var req app.LoginRequest
	if err := decodeJSON(w, r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	pub, prof, err := s.app.LoginServer(r.Context(), req)
	if err != nil {
		writeHubErr(w, err)
		return
	}
	writeOK(w, map[string]any{"server": pub, "profile": prof})
}

func (s *Server) handleServerLogout(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.app.LogoutServer(r.Context(), id); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeOK(w, map[string]any{"loggedOut": true})
}

func (s *Server) handleServerDelete(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.app.DeleteServer(id); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeOK(w, map[string]any{"deleted": true})
}

func (s *Server) handleServerChangePass(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req struct {
		OldPassword string `json:"oldPassword"`
		NewPassword string `json:"newPassword"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	_, hc, err := s.app.HubClient(id)
	if err != nil {
		writeErr(w, 401, err.Error())
		return
	}
	if err := hc.ChangePassword(r.Context(), req.OldPassword, req.NewPassword); err != nil {
		writeHubErr(w, err)
		return
	}
	_ = s.app.LogoutServer(r.Context(), id)
	writeOK(w, map[string]any{"changed": true})
}

func (s *Server) handleMeshJoin(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	st, prof, err := s.app.JoinMesh(r.Context(), id)
	if err != nil {
		writeHubErr(w, err)
		return
	}
	writeOK(w, map[string]any{"runner": st, "networkName": prof.NetworkName, "peers": prof.Peers})
}

func (s *Server) handleMeshLeave(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	_ = s.app.LeaveMesh(id)
	writeOK(w, map[string]any{"running": false})
}

func (s *Server) handleMeshPrefs(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req app.LocalMeshPrefs
	if err := decodeJSON(w, r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	pub, err := s.app.UpdateLocalMeshPrefs(id, req)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	reloaded := false
	runner := s.app.Manager.Status(pub.ID)
	if runner.Running {
		if nextSt, _, jErr := s.app.JoinMesh(r.Context(), pub.ID); jErr == nil {
			runner = nextSt
			reloaded = true
		} else {
			writeOK(w, map[string]any{"server": pub, "runner": s.app.Manager.Status(pub.ID), "reloaded": false, "reloadError": jErr.Error()})
			return
		}
	}
	writeOK(w, map[string]any{"server": pub, "runner": runner, "reloaded": reloaded})
}

func (s *Server) handleMeshTopology(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	localStatus := s.app.Manager.Status(id)
	localTopo := s.app.Manager.Topology(r.Context(), id)
	var remoteTopo map[string]any
	var remoteErr string
	if _, hc, err := s.app.HubClient(id); err == nil {
		if rt, err := hc.MeshTopology(r.Context()); err == nil {
			remoteTopo = rt
		} else {
			remoteErr = err.Error()
		}
	}

	hostName, _ := os.Hostname()
	physIP := localStatus.BypassSourceIP
	physIface := localStatus.BypassInterface
	if physIP == "" {
		if info, err := easytier.DetectPhysicalOutboundIPv4(); err == nil {
			physIP = info.IP.String()
			physIface = info.Interface
		}
	}
	etdeckAddr := strings.TrimSpace(r.Host)
	if etdeckAddr == "" {
		etdeckAddr = "127.0.0.1:18510"
	}

	writeOK(w, map[string]any{
		"runner": localStatus,
		"local":  localTopo,
		"remote": remoteTopo,
		"host": map[string]any{
			"hostname":          hostName,
			"deviceId":          s.app.Store.DeviceID(),
			"etdeckAddr":        etdeckAddr,
			"physicalIp":        physIP,
			"physicalInterface": physIface,
			"bypassMappings":    localStatus.BypassMappings,
		},
		"error": remoteErr,
	})
}

func (s *Server) handleMeshListLeases(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	res, err := s.app.ListLeases(r.Context(), id)
	if err != nil {
		writeHubErr(w, err)
		return
	}
	writeOK(w, map[string]any{
		"leases":        res.Leases,
		"networkCidr":   res.NetworkCIDR,
		"serverIpv4":    res.ServerIPv4,
		"localDeviceId": s.app.Store.DeviceID(),
	})
}

func (s *Server) handleMeshUpdateLease(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	deviceID := r.PathValue("deviceId")
	var req struct {
		IPv4 string `json:"ipv4,omitempty"`
		Host *int   `json:"host,omitempty"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	lease, reloaded, err := s.app.UpdateLease(r.Context(), id, deviceID, req.IPv4, req.Host)
	if err != nil {
		writeHubErr(w, err)
		return
	}
	writeOK(w, map[string]any{
		"lease":    lease,
		"reloaded": reloaded,
	})
}

func (s *Server) handleMeshDeleteLease(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	deviceID := r.PathValue("deviceId")
	if err := s.app.DeleteLease(r.Context(), id, deviceID); err != nil {
		writeHubErr(w, err)
		return
	}
	writeOK(w, map[string]any{"deleted": true, "deviceId": deviceID})
}

func (s *Server) handleMeshLogs(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	limit, _ := strconv.Atoi(r.URL.Query().Get("lines"))
	if limit <= 0 {
		limit = 150
	}
	writeOK(w, map[string]any{"logs": s.app.Manager.Logs(id, limit)})
}

func (s *Server) handleAdminGetMeshConfig(w http.ResponseWriter, r *http.Request) {
	_, hc, err := s.app.HubClient(r.PathValue("id"))
	if err != nil {
		writeErr(w, 401, err.Error())
		return
	}
	data, err := hc.AdminGetMeshConfig(r.Context())
	if err != nil {
		writeHubErr(w, err)
		return
	}
	writeOK(w, data)
}

func (s *Server) handleAdminPutMeshConfig(w http.ResponseWriter, r *http.Request) {
	_, hc, err := s.app.HubClient(r.PathValue("id"))
	if err != nil {
		writeErr(w, 401, err.Error())
		return
	}
	var payload map[string]any
	if err := decodeJSON(w, r, &payload); err != nil {
		writeDecodeErr(w, err)
		return
	}
	data, err := hc.AdminUpdateMeshConfig(r.Context(), payload)
	if err != nil {
		writeHubErr(w, err)
		return
	}
	writeOK(w, data)
}

func (s *Server) handleAdminRotateSecret(w http.ResponseWriter, r *http.Request) {
	_, hc, err := s.app.HubClient(r.PathValue("id"))
	if err != nil {
		writeErr(w, 401, err.Error())
		return
	}
	data, err := hc.AdminRotateSecret(r.Context())
	if err != nil {
		writeHubErr(w, err)
		return
	}
	writeOK(w, data)
}

func (s *Server) handleAdminGetRawConfig(w http.ResponseWriter, r *http.Request) {
	_, hc, err := s.app.HubClient(r.PathValue("id"))
	if err != nil {
		writeErr(w, 401, err.Error())
		return
	}
	data, err := hc.AdminGetRawConfig(r.Context())
	if err != nil {
		writeHubErr(w, err)
		return
	}
	writeOK(w, data)
}

func (s *Server) handleAdminPutRawConfig(w http.ResponseWriter, r *http.Request) {
	_, hc, err := s.app.HubClient(r.PathValue("id"))
	if err != nil {
		writeErr(w, 401, err.Error())
		return
	}
	var req struct {
		Content string `json:"content"`
		Restart *bool  `json:"restart,omitempty"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}
	restart := true
	if req.Restart != nil {
		restart = *req.Restart
	}
	data, err := hc.AdminPutRawConfig(r.Context(), req.Content, restart)
	if err != nil {
		writeHubErr(w, err)
		return
	}
	writeOK(w, data)
}

func (s *Server) handleAdminServiceAction(w http.ResponseWriter, r *http.Request) {
	act := strings.TrimSpace(r.PathValue("action"))
	switch act {
	case "start", "stop", "restart":
	default:
		writeErr(w, 400, "不支持的服务操作: "+act)
		return
	}
	_, hc, err := s.app.HubClient(r.PathValue("id"))
	if err != nil {
		writeErr(w, 401, err.Error())
		return
	}
	data, err := hc.AdminServiceAction(r.Context(), act)
	if err != nil {
		writeHubErr(w, err)
		return
	}
	writeOK(w, data)
}

func (s *Server) handleAdminLogs(w http.ResponseWriter, r *http.Request) {
	_, hc, err := s.app.HubClient(r.PathValue("id"))
	if err != nil {
		writeErr(w, 401, err.Error())
		return
	}
	lines, _ := strconv.Atoi(r.URL.Query().Get("lines"))
	data, err := hc.AdminLogs(r.Context(), lines)
	if err != nil {
		writeHubErr(w, err)
		return
	}
	writeOK(w, data)
}

func (s *Server) handleAdminListUsers(w http.ResponseWriter, r *http.Request) {
	_, hc, err := s.app.HubClient(r.PathValue("id"))
	if err != nil {
		writeErr(w, 401, err.Error())
		return
	}
	users, err := hc.AdminListUsers(r.Context())
	if err != nil {
		writeHubErr(w, err)
		return
	}
	writeOK(w, map[string]any{"users": users})
}

func (s *Server) handleAdminCreateUser(w http.ResponseWriter, r *http.Request) {
	_, hc, err := s.app.HubClient(r.PathValue("id"))
	if err != nil {
		writeErr(w, 401, err.Error())
		return
	}
	var payload map[string]any
	if err := decodeJSON(w, r, &payload); err != nil {
		writeDecodeErr(w, err)
		return
	}
	u, err := hc.AdminCreateUser(r.Context(), payload)
	if err != nil {
		writeHubErr(w, err)
		return
	}
	writeOK(w, map[string]any{"user": u})
}

func (s *Server) handleAdminUpdateUser(w http.ResponseWriter, r *http.Request) {
	_, hc, err := s.app.HubClient(r.PathValue("id"))
	if err != nil {
		writeErr(w, 401, err.Error())
		return
	}
	var payload map[string]any
	if err := decodeJSON(w, r, &payload); err != nil {
		writeDecodeErr(w, err)
		return
	}
	data, err := hc.AdminUpdateUser(r.Context(), r.PathValue("uid"), payload)
	if err != nil {
		writeHubErr(w, err)
		return
	}
	writeOK(w, data)
}

func (s *Server) handleAdminDeleteUser(w http.ResponseWriter, r *http.Request) {
	_, hc, err := s.app.HubClient(r.PathValue("id"))
	if err != nil {
		writeErr(w, 401, err.Error())
		return
	}
	rotate := r.URL.Query().Get("rotate") != "false"
	data, err := hc.AdminDeleteUser(r.Context(), r.PathValue("uid"), rotate)
	if err != nil {
		writeHubErr(w, err)
		return
	}
	writeOK(w, data)
}

var errUnsupportedMediaType = errors.New("Content-Type 必须为 application/json")

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if ct != "" && !strings.HasPrefix(ct, "application/json") {
		return errUnsupportedMediaType
	}
	if ct == "" {
		return errUnsupportedMediaType
	}
	defer r.Body.Close()
	return json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<20)).Decode(dst)
}

func writeDecodeErr(w http.ResponseWriter, err error) {
	if errors.Is(err, errUnsupportedMediaType) {
		writeErr(w, http.StatusUnsupportedMediaType, err.Error())
		return
	}
	writeErr(w, http.StatusBadRequest, "请求格式错误")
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

func writeHubErr(w http.ResponseWriter, err error) {
	var apiErr *hub.APIError
	if errors.As(err, &apiErr) && apiErr.Status >= 400 {
		writeErr(w, apiErr.Status, apiErr.Msg)
		return
	}
	writeErr(w, 400, err.Error())
}
