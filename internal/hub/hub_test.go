package hub

import (
	"context"
	"crypto/tls"
	"errors"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"wgq-easytier/internal/easytier"
)

type mockOps struct {
	svcState string
	config   string
	restarts int
	logs     string
	topo     easytier.MeshTopology
}

func (m *mockOps) ServiceStatus(context.Context) (string, error) { return m.svcState, nil }
func (m *mockOps) ServiceAction(_ context.Context, action string) (string, error) {
	if action == "restart" || action == "start" {
		m.restarts++
		m.svcState = "active"
	} else if action == "stop" {
		m.svcState = "inactive"
	}
	return m.svcState, nil
}
func (m *mockOps) ReadLogs(context.Context, int) (string, error) { return m.logs, nil }
func (m *mockOps) ReadConfig() (string, error)                   { return m.config, nil }
func (m *mockOps) WriteConfig(content string) error {
	if err := easytier.ValidateServerTOML(content); err != nil {
		return err
	}
	m.config = content
	return nil
}
func (m *mockOps) InspectTopology(context.Context) easytier.MeshTopology { return m.topo }

func TestHubSSHOnlyAdminAndSharedMeshWorkflow(t *testing.T) {
	dir := t.TempDir()
	st, err := OpenStore(filepath.Join(dir, "hub-data"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}

	// 1. Register initial admin strictly via SSH local path
	adminUser, err := st.RegisterViaSSH("rootadmin", "AdminPass123!", RoleAdmin, "10.144.0.2/24", "SSH 初始管理员")
	if err != nil {
		t.Fatalf("RegisterViaSSH admin: %v", err)
	}
	if adminUser.Role != RoleAdmin || adminUser.CreatedVia != "ssh" {
		t.Fatalf("unexpected admin user: %+v", adminUser)
	}

	cfgPath := filepath.Join(dir, "hub.json")
	cfg := Config{
		PublicHost:             "203.0.113.10",
		DataDir:                filepath.Join(dir, "hub-data"),
		EasyTierConfigPath:     filepath.Join(dir, "easytier-server.toml"),
		NetworkName:            "wgq_mesh_test",
		NetworkSecret:          "initial-secret-value",
		NetworkCIDR:            "10.144.0.0/24",
		ServerIPv4:             "10.144.0.1/24",
		Listeners:              []string{"tcp://0.0.0.0:11010", "udp://0.0.0.0:11010"},
		AllowMemberSubnetProxy: true,
	}
	if err := SaveConfig(cfgPath, &cfg); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}

	srv := NewServer(cfg, cfgPath, st)
	ops := &mockOps{
		svcState: "active",
		config:   easytier.RenderServerTOML(cfg.ToEasyTierServerConfig()),
		logs:     "easytier started ok",
		topo: easytier.MeshTopology{
			Peers: []easytier.PeerStatus{
				{IPv4: "10.144.0.2", Hostname: "rootadmin-dev", Cost: "p2p", LatencyMs: "12.4", IsDirectP2P: true},
			},
		},
	}
	srv.SetOps(ops)

	// Start real TLS test server to verify TOFU fingerprint pinning
	cert, fp, err := EnsureTLSCert(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), "127.0.0.1")
	if err != nil {
		t.Fatalf("EnsureTLSCert: %v", err)
	}
	ts := httptest.NewUnstartedServer(srv)
	ts.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	ts.StartTLS()
	defer ts.Close()

	ctx := context.Background()

	// 2. Verify mismatched TLS fingerprint is rejected
	badClient := NewClient(ts.URL, "", "sha256:"+strings.Repeat("0", 64))
	if _, err := badClient.Health(ctx); err == nil {
		t.Fatalf("expected TLS fingerprint mismatch error")
	}

	// 3. Independent admin login over HTTPS with TOFU fingerprint
	anonClient := NewClient(ts.URL, "", fp)
	health, err := anonClient.Health(ctx)
	if err != nil || !health.Initialized {
		t.Fatalf("Health failed: %+v err=%v", health, err)
	}
	adminAuth, err := anonClient.Login(ctx, "rootadmin", "AdminPass123!")
	if err != nil {
		t.Fatalf("admin login: %v", err)
	}
	if adminAuth.Profile.NetworkName != "wgq_mesh_test" || adminAuth.Profile.NetworkSecret != "initial-secret-value" {
		t.Fatalf("unexpected mesh profile: %+v", adminAuth.Profile)
	}
	adminClient := NewClient(ts.URL, adminAuth.Token, fp)

	// 4. Verify HTTPS API STRICTLY FORBIDS creating admin accounts
	_, err = adminClient.AdminCreateUser(ctx, map[string]any{
		"username": "sneakyadmin",
		"password": "Password123!",
		"role":     "admin",
	})
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Status != 403 {
		t.Fatalf("expected 403 Forbidden when attempting to create admin via API, got: %v", err)
	}

	// 5. Admin creates regular member account to share the EasyTier intranet
	member, err := adminClient.AdminCreateUser(ctx, map[string]any{
		"username":          "alice",
		"password":          "AlicePass123!",
		"assignedIpv4":      "10.144.0.10/24",
		"allowedProxyCidrs": []string{"192.168.50.0/24"},
		"note":              "研发协作电脑",
	})
	if err != nil {
		t.Fatalf("AdminCreateUser member: %v", err)
	}
	if member.Role != RoleUser {
		t.Fatalf("expected user role, got %s", member.Role)
	}

	// 6. Verify admin cannot promote member to admin over API
	_, err = adminClient.AdminUpdateUser(ctx, member.ID, map[string]any{"role": "admin"})
	if !errors.As(err, &apiErr) || apiErr.Status != 403 {
		t.Fatalf("expected 403 when promoting user to admin via API, got: %v", err)
	}

	// 7. Member logs in independently and receives shared EasyTier intranet credentials
	memberAuth, err := anonClient.Login(ctx, "alice", "AlicePass123!")
	if err != nil {
		t.Fatalf("member login: %v", err)
	}
	if memberAuth.Profile.NetworkName != "wgq_mesh_test" || memberAuth.Profile.AssignedIPv4 != "10.144.0.10/24" {
		t.Fatalf("unexpected member profile: %+v", memberAuth.Profile)
	}
	if len(memberAuth.Profile.Peers) < 2 || !strings.HasPrefix(memberAuth.Profile.Peers[0], "udp://") {
		t.Fatalf("expected UDP peer prioritized first, got: %v", memberAuth.Profile.Peers)
	}
	memberClient := NewClient(ts.URL, memberAuth.Token, fp)

	// 8. Member CANNOT access admin server configuration
	if _, err := memberClient.AdminGetMeshConfig(ctx); !errors.As(err, &apiErr) || apiErr.Status != 403 {
		t.Fatalf("expected 403 for member accessing admin config, got: %v", err)
	}

	// 9. Admin reconfigures server (adds WS listener + enables KCP proxy)
	updRes, err := adminClient.AdminUpdateMeshConfig(ctx, map[string]any{
		"listeners":      []string{"tcp://0.0.0.0:11010", "udp://0.0.0.0:11010", "ws://0.0.0.0:11011"},
		"enableKcpProxy": true,
	})
	if err != nil {
		t.Fatalf("AdminUpdateMeshConfig: %v", err)
	}
	if ops.restarts < 1 || !strings.Contains(ops.config, "enable_kcp_proxy = true") {
		t.Fatalf("expected server config updated & restarted, restarts=%d cfg=%s", ops.restarts, ops.config)
	}
	if updRes["configRevision"].(float64) != 2 {
		t.Fatalf("expected configRevision=2, got %v", updRes["configRevision"])
	}

	// 10. Admin disables member -> automatically revokes session & rotates mesh secret!
	disRes, err := adminClient.AdminUpdateUser(ctx, member.ID, map[string]any{"disabled": true})
	if err != nil {
		t.Fatalf("disable member: %v", err)
	}
	if disRes["secretRotated"] != true {
		t.Fatalf("expected secretRotated=true on member disable")
	}
	// Disabled member's session is immediately rejected
	if _, err := memberClient.MeshProfile(ctx); err == nil {
		t.Fatalf("expected disabled member token to be rejected")
	}
	// Active admin gets rotated secret & bumped configRevision automatically
	refreshed, err := adminClient.MeshProfile(ctx)
	if err != nil {
		t.Fatalf("admin refreshed profile: %v", err)
	}
	if refreshed.NetworkSecret == "initial-secret-value" || refreshed.ConfigRevision <= 2 {
		t.Fatalf("expected rotated secret and higher revision, got rev=%d", refreshed.ConfigRevision)
	}
}
