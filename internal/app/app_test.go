package app

import (
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"wgq-easytier/internal/easytier"
	"wgq-easytier/internal/hub"
)

type stubHubOps struct{}

func (s *stubHubOps) ServiceStatus(context.Context) (string, error)         { return "active", nil }
func (s *stubHubOps) ServiceAction(context.Context, string) (string, error) { return "active", nil }
func (s *stubHubOps) ReadLogs(context.Context, int) (string, error)         { return "ok", nil }
func (s *stubHubOps) ReadConfig() (string, error)                           { return "", nil }
func (s *stubHubOps) WriteConfig(string) error                              { return nil }
func (s *stubHubOps) InspectTopology(context.Context) easytier.MeshTopology {
	return easytier.MeshTopology{}
}

func TestAppReusesHubClientAndClosesOnLifecycle(t *testing.T) {
	dir := t.TempDir()

	hubStore, err := hub.OpenStore(filepath.Join(dir, "hub-data"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	if _, err := hubStore.RegisterViaSSH("admin", "AdminPass123!", hub.RoleAdmin, "10.144.0.2/24", ""); err != nil {
		t.Fatalf("RegisterViaSSH: %v", err)
	}
	cfgPath := filepath.Join(dir, "hub.json")
	cfg := hub.Config{
		PublicHost:         "127.0.0.1",
		DataDir:            filepath.Join(dir, "hub-data"),
		EasyTierConfigPath: filepath.Join(dir, "easytier-server.toml"),
		NetworkName:        "wgq_mesh_pool",
		NetworkSecret:      "pool-secret",
		NetworkCIDR:        "10.144.0.0/24",
		ServerIPv4:         "10.144.0.1/24",
		Listeners:          []string{"tcp://0.0.0.0:11010"},
	}
	if err := hub.SaveConfig(cfgPath, &cfg); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}
	hubSrv := hub.NewServer(cfg, cfgPath, hubStore)
	hubSrv.SetOps(&stubHubOps{})

	cert, _, err := hub.EnsureTLSCert(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), "127.0.0.1")
	if err != nil {
		t.Fatalf("EnsureTLSCert: %v", err)
	}

	var newConns atomic.Int64
	var closedConns atomic.Int64
	ts := httptest.NewUnstartedServer(hubSrv)
	ts.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	ts.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		switch state {
		case http.StateNew:
			newConns.Add(1)
		case http.StateClosed:
			closedConns.Add(1)
		}
	}
	ts.StartTLS()
	defer ts.Close()

	a, err := New(filepath.Join(dir, "client-home"))
	if err != nil {
		t.Fatalf("app.New: %v", err)
	}
	defer a.Close()

	ctx := context.Background()
	pub, _, err := a.LoginServer(ctx, LoginRequest{
		Endpoint: ts.URL,
		Username: "admin",
		Password: "AdminPass123!",
	})
	if err != nil {
		t.Fatalf("LoginServer: %v", err)
	}
	// LoginServer uses a one-off client with defer Close(), so its connection should close promptly.
	deadline := time.Now().Add(2 * time.Second)
	for closedConns.Load() < 1 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if closedConns.Load() < 1 {
		t.Fatalf("expected LoginServer one-off connection to be closed, closedConns=%d", closedConns.Load())
	}

	beforePollNew := newConns.Load()
	var firstClient *hub.Client
	for i := 0; i < 15; i++ {
		_, hc, err := a.HubClient(pub.ID)
		if err != nil {
			t.Fatalf("HubClient #%d: %v", i, err)
		}
		if firstClient == nil {
			firstClient = hc
		} else if hc != firstClient {
			t.Fatalf("expected cached *hub.Client to be reused on call #%d", i)
		}
		if _, err := hc.MeshTopology(ctx); err != nil {
			t.Fatalf("MeshTopology #%d: %v", i, err)
		}
	}
	if delta := newConns.Load() - beforePollNew; delta != 1 {
		t.Fatalf("expected exactly 1 TCP connection across 15 HubClient/MeshTopology polls, got %d", delta)
	}

	beforeLogoutClosed := closedConns.Load()
	if err := a.LogoutServer(ctx, pub.ID); err != nil {
		t.Fatalf("LogoutServer: %v", err)
	}
	deadline = time.Now().Add(2 * time.Second)
	for closedConns.Load() <= beforeLogoutClosed && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if closedConns.Load() <= beforeLogoutClosed {
		t.Fatalf("expected LogoutServer to close cached idle connection")
	}
}
