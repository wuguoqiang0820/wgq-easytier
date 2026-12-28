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
		req := httptest.NewRequest(method, path, &buf)
		req.Header.Set("Content-Type", "application/json")
		rr := httptest.NewRecorder()
		webSrv.ServeHTTP(rr, req)
		var out map[string]any
		_ = json.Unmarshal(rr.Body.Bytes(), &out)
		return rr.Code, out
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

	// 4.5 Local mesh prefs (No-TUN + SOCKS5 + Bypass Host TUN)
	code, res = doJSON(http.MethodPut, "/api/v1/servers/"+sid+"/mesh/prefs", map[string]any{
		"localNoTun":         true,
		"localBypassHostTun": true,
		"localSocks5Proxy":   "10880",
	})
	if code != 200 || res["ok"] != true {
		t.Fatalf("mesh prefs update failed: code=%d res=%v", code, res)
	}
	updatedSrv := res["data"].(map[string]any)["server"].(map[string]any)
	if updatedSrv["localNoTun"] != true || updatedSrv["localBypassHostTun"] != true || updatedSrv["localSocks5Proxy"] != "socks5://127.0.0.1:10880" {
		t.Fatalf("unexpected saved prefs: %v", updatedSrv)
	}

	// 5. Static Web UI index serves cleanly
	rr := httptest.NewRecorder()
	webSrv.ServeHTTP(rr, httptest.NewRequest(http.MethodGet, "/", nil))
	if rr.Code != 200 || !bytes.Contains(rr.Body.Bytes(), []byte("wgq-easytier")) {
		t.Fatalf("expected static index.html, got code=%d", rr.Code)
	}
}
