package web

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"wgq-easytier/internal/app"
	"wgq-easytier/internal/easytier"
	"wgq-easytier/internal/hub"
)

type stubOps struct {
	cfg string
}

func (s *stubOps) ServiceStatus(context.Context) (string, error)               { return "active", nil }
func (s *stubOps) ServiceAction(context.Context, string) (string, error)       { return "active", nil }
func (s *stubOps) ReadLogs(context.Context, int) (string, error)               { return "ok", nil }
func (s *stubOps) ReadConfig() (string, error)                                 { return s.cfg, nil }
func (s *stubOps) WriteConfig(c string) error                                  { s.cfg = c; return nil }
func (s *stubOps) InspectTopology(context.Context) easytier.MeshTopology       { return easytier.MeshTopology{} }

func TestWebAPIEndToEndIndependentAuth(t *testing.T) {
	dir := t.TempDir()

	// Spin up a real remote Hub over TLS
	hubStore, err := hub.OpenStore(filepath.Join(dir, "remote-hub"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	if _, err := hubStore.RegisterViaSSH("opsadmin", "SecretAdmin1!", hub.RoleAdmin, "10.144.0.2/24", ""); err != nil {
		t.Fatalf("RegisterViaSSH: %v", err)
	}
	hubCfgPath := filepath.Join(dir, "hub.json")
	hubCfg := hub.Config{
		PublicHost:             "127.0.0.1",
		DataDir:                filepath.Join(dir, "remote-hub"),
		EasyTierConfigPath:     filepath.Join(dir, "easytier-server.toml"),
		NetworkName:            "wgq_mesh_e2e",
		NetworkSecret:          "e2e-secret",
		NetworkCIDR:            "10.144.0.0/24",
		ServerIPv4:             "10.144.0.1/24",
		Listeners:              []string{"udp://0.0.0.0:11010", "tcp://0.0.0.0:11010"},
		AllowMemberSubnetProxy: true,
	}
	_ = hub.SaveConfig(hubCfgPath, &hubCfg)
	hubSrv := hub.NewServer(hubCfg, hubCfgPath, hubStore)
	hubSrv.SetOps(&stubOps{cfg: easytier.RenderServerTOML(hubCfg.ToEasyTierServerConfig())})
	cert, _, err := hub.EnsureTLSCert(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), "127.0.0.1")
	if err != nil {
		t.Fatalf("EnsureTLSCert: %v", err)
	}
	remoteTS := httptest.NewUnstartedServer(hubSrv)
	remoteTS.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	remoteTS.StartTLS()
	defer remoteTS.Close()

	// Spin up local client web server
	localApp, err := app.New(filepath.Join(dir, "client-home"))
	if err != nil {
		t.Fatalf("app.New: %v", err)
	}
	defer localApp.Close()
	webSrv := NewServer(localApp)

	doJSON := func(method, path string, body any) (int, map[string]any) {
		var buf bytes.Buffer
		if body != nil {
			_ = json.NewEncoder(&buf).Encode(body)
		}
		req := httptest.NewRequest(method, "http://127.0.0.1:18510"+path, &buf)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Etdeck-Token", localApp.Store.LocalAPIToken())
		rr := httptest.NewRecorder()
		webSrv.ServeHTTP(rr, req)
		var out map[string]any
		_ = json.Unmarshal(rr.Body.Bytes(), &out)
		return rr.Code, out
	}

	// 0. Security checks: DNS rebinding, missing token, cross-site CSRF, and text/plain Content-Type must be rejected
	{
		// DNS rebinding Host rejected
		rr := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "http://evil.example:18510/api/v1/servers", nil)
		req.Header.Set("X-Etdeck-Token", localApp.Store.LocalAPIToken())
		webSrv.ServeHTTP(rr, req)
		if rr.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for non-loopback Host, got %d", rr.Code)
		}

		// Missing auth token rejected (except /api/v1/health)
		rr = httptest.NewRecorder()
		webSrv.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18510/api/v1/servers", nil))
		if rr.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 without auth token, got %d", rr.Code)
		}

		// /api/v1/health succeeds on loopback without auth token
		rr = httptest.NewRecorder()
		webSrv.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18510/api/v1/health", nil))
		if rr.Code != http.StatusOK {
			t.Fatalf("expected 200 for /api/v1/health, got %d", rr.Code)
		}

		// Cross-site Origin rejected
		rr = httptest.NewRecorder()
		req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18510/api/v1/servers/login", bytes.NewBufferString(`{}`))
		req.Header.Set("Origin", "https://attacker.example")
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Etdeck-Token", localApp.Store.LocalAPIToken())
		webSrv.ServeHTTP(rr, req)
		if rr.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for cross-origin request, got %d", rr.Code)
		}

		// CORS-simple text/plain Content-Type rejected
		rr = httptest.NewRecorder()
		req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:18510/api/v1/servers/login", bytes.NewBufferString(`{}`))
		req.Header.Set("Content-Type", "text/plain")
		req.Header.Set("X-Etdeck-Token", localApp.Store.LocalAPIToken())
		webSrv.ServeHTTP(rr, req)
		if rr.Code != http.StatusUnsupportedMediaType {
			t.Fatalf("expected 415 for text/plain JSON body, got %d", rr.Code)
		}
	}

	// 1. Login with independent admin account (TOFU pins cert automatically)
	code, res := doJSON(http.MethodPost, "/api/v1/servers/login", map[string]any{
		"endpoint": remoteTS.URL,
		"username": "opsadmin",
		"password": "SecretAdmin1!",
	})
	if code != 200 || res["ok"] != true {
		t.Fatalf("login failed: code=%d res=%v", code, res)
	}
	srvObj := res["data"].(map[string]any)["server"].(map[string]any)
	sid := srvObj["id"].(string)

	// 2. Admin attempts to create another admin via Web API -> must be blocked (403)
	code, _ = doJSON(http.MethodPost, "/api/v1/servers/"+sid+"/admin/users", map[string]any{
		"username": "badadmin",
		"password": "Password123!",
		"role":     "admin",
	})
	if code != 403 {
		t.Fatalf("expected 403 blocking web admin creation, got %d", code)
	}

	// 3. Admin creates regular member -> succeeds
	code, res = doJSON(http.MethodPost, "/api/v1/servers/"+sid+"/admin/users", map[string]any{
		"username": "bob",
		"password": "BobPassword1!",
		"role":     "user",
	})
	if code != 200 || res["ok"] != true {
		t.Fatalf("create member failed: code=%d res=%v", code, res)
	}

	// 4. Admin updates server config -> succeeds
	code, res = doJSON(http.MethodPut, "/api/v1/servers/"+sid+"/admin/mesh-config", map[string]any{
		"enableQuicProxy":    true,
		"defaultClientNoTun": true,
	})
	if code != 200 || res["ok"] != true {
		t.Fatalf("admin config update failed: code=%d res=%v", code, res)
	}

	// 4.5 Local mesh prefs (No-TUN + SOCKS5 + Bypass Host TUN + AutoRestoreForwards default true)
	if srvObj["localAutoRestoreForwards"] != true {
		t.Fatalf("expected localAutoRestoreForwards to default to true on login, got: %v", srvObj["localAutoRestoreForwards"])
	}
	code, res = doJSON(http.MethodPut, "/api/v1/servers/"+sid+"/mesh/prefs", map[string]any{
		"localNoTun":               true,
		"localBypassHostTun":       true,
		"localAutoRestoreForwards": false,
		"localSocks5Proxy":         "10880",
	})
	if code != 200 || res["ok"] != true {
		t.Fatalf("mesh prefs update failed: code=%d res=%v", code, res)
	}
	updatedSrv := res["data"].(map[string]any)["server"].(map[string]any)
	if updatedSrv["localNoTun"] != true || updatedSrv["localBypassHostTun"] != true || updatedSrv["localAutoRestoreForwards"] != false || updatedSrv["localSocks5Proxy"] != "socks5://127.0.0.1:10880" {
		t.Fatalf("unexpected saved prefs: %v", updatedSrv)
	}

	// 4.6 Device ID persistence & fixed IP lease API via local Web Server
	devID := localApp.Store.DeviceID()
	if len(devID) < 32 {
		t.Fatalf("expected persistent UUID deviceId, got %q", devID)
	}
	reopenedApp, err := app.New(filepath.Join(dir, "client-home"))
	if err != nil {
		t.Fatalf("reopen app.New: %v", err)
	}
	if reopenedApp.Store.DeviceID() != devID {
		t.Fatalf("expected deviceId to persist across restarts: %q vs %q", reopenedApp.Store.DeviceID(), devID)
	}
	reopenedApp.Close()

	// Seed a lease on Hub via profile request with local deviceId, then list/update/delete via Web API
	_, hc, err := localApp.HubClient(sid)
	if err != nil {
		t.Fatalf("HubClient: %v", err)
	}
	prof, err := hc.MeshProfileForDevice(context.Background(), devID, "opsadmin-workstation")
	if err != nil || prof.AssignedIPv4 == "" {
		t.Fatalf("MeshProfileForDevice: prof=%+v err=%v", prof, err)
	}
	code, res = doJSON(http.MethodGet, "/api/v1/servers/"+sid+"/mesh/leases", nil)
	if code != 200 || res["ok"] != true {
		t.Fatalf("GET mesh/leases failed: code=%d res=%v", code, res)
	}
	leasesData := res["data"].(map[string]any)
	if leasesData["localDeviceId"] != devID {
		t.Fatalf("expected localDeviceId=%s, got %v", devID, leasesData["localDeviceId"])
	}
	code, res = doJSON(http.MethodPut, "/api/v1/servers/"+sid+"/mesh/leases/"+devID, map[string]any{"host": 42})
	if code != 200 || res["ok"] != true {
		t.Fatalf("PUT mesh/leases failed: code=%d res=%v", code, res)
	}
	leaseObj := res["data"].(map[string]any)["lease"].(map[string]any)
	if leaseObj["ipv4"] != "10.144.0.42/24" || leaseObj["pinned"] != true {
		t.Fatalf("unexpected updated lease: %v", leaseObj)
	}
	code, res = doJSON(http.MethodDelete, "/api/v1/servers/"+sid+"/mesh/leases/"+devID, nil)
	if code != 200 || res["ok"] != true {
		t.Fatalf("DELETE mesh/leases failed: code=%d res=%v", code, res)
	}

	// 5. Static Web UI index serves cleanly and sets SameSite=Strict CSRF cookie
	rr := httptest.NewRecorder()
	webSrv.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18510/", nil))
	if rr.Code != 200 || !bytes.Contains(rr.Body.Bytes(), []byte("wgq-easytier")) {
		t.Fatalf("expected static index.html, got code=%d", rr.Code)
	}
	var csrfCookie *http.Cookie
	for _, c := range rr.Result().Cookies() {
		if c.Name == csrfCookieName {
			csrfCookie = c
			break
		}
	}
	if csrfCookie == nil || csrfCookie.Value == "" || csrfCookie.SameSite != http.SameSiteStrictMode {
		t.Fatalf("expected SameSite=Strict CSRF cookie on GET /, got %+v", csrfCookie)
	}
	// Verify double-submit CSRF cookie+header works for browser UI without X-Etdeck-Token
	rr2 := httptest.NewRecorder()
	req2 := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:18510/api/v1/servers", nil)
	req2.AddCookie(csrfCookie)
	req2.Header.Set("X-Etdeck-CSRF", csrfCookie.Value)
	webSrv.ServeHTTP(rr2, req2)
	if rr2.Code != http.StatusOK {
		t.Fatalf("expected 200 with double-submit CSRF cookie+header, got %d", rr2.Code)
	}
}
