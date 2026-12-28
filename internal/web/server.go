// Package web serves the local EasyTier Deck Web Console and REST API.
// Notice: authentication to remote EasyTier servers is completely independent
// and never reuses DSH credentials.
package web

import (
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"strconv"
	"strings"

	"wgq-easytier/internal/app"
	"wgq-easytier/internal/deploy"
	"wgq-easytier/internal/easytier"
	"wgq-easytier/internal/hub"
	"wgq-easytier/internal/store"
)

type Server struct {
	app *app.App
	mux *http.ServeMux
}

func NewServer(a *app.App) *Server {
	s := &Server{app: a, mux: http.NewServeMux()}
	s.routes()
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mux.ServeHTTP(w, r)
}

func (s *Server) routes() {
	// Health & local settings
	s.mux.HandleFunc("GET /api/v1/health", s.handleHealth)
	s.mux.HandleFunc("GET /api/v1/settings", s.handleGetSettings)
	s.mux.HandleFunc("PUT /api/v1/settings", s.handlePutSettings)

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
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, 400, "请求格式错误")
		return
	}
	if err := s.app.Store.UpdateSettings(func(st *store.Settings) {
		if req.EasyTierVersion != nil {
			st.EasyTierVersion = strings.TrimSpace(*req.EasyTierVersion)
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
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, 400, "请求格式错误")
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
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, 400, "请求格式错误")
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
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, 400, "请求格式错误")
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
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, 400, "请求格式错误")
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
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, 400, "请求格式错误")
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
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, 400, "请求格式错误")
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
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, 400, "请求格式错误")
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
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, 400, "请求格式错误")
		return
	}
	pub, err := s.app.UpdateLocalMeshPrefs(id, req)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	reloaded := false
	runner := s.app.Manager.Status(id)
	if runner.Running {
		if nextSt, _, jErr := s.app.JoinMesh(r.Context(), id); jErr == nil {
			runner = nextSt
			reloaded = true
		} else {
			writeOK(w, map[string]any{"server": pub, "runner": runner, "reloaded": false, "reloadError": jErr.Error()})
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
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, 400, "请求格式错误")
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
	if err := decodeJSON(r, &payload); err != nil {
		writeErr(w, 400, "请求格式错误")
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
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, 400, "请求格式错误")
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
	_, hc, err := s.app.HubClient(r.PathValue("id"))
	if err != nil {
		writeErr(w, 401, err.Error())
		return
	}
	data, err := hc.AdminServiceAction(r.Context(), r.PathValue("action"))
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
	if err := decodeJSON(r, &payload); err != nil {
		writeErr(w, 400, "请求格式错误")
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
	if err := decodeJSON(r, &payload); err != nil {
		writeErr(w, 400, "请求格式错误")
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

func decodeJSON(r *http.Request, dst any) error {
	defer r.Body.Close()
	return json.NewDecoder(http.MaxBytesReader(nil, r.Body, 4<<20)).Decode(dst)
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
