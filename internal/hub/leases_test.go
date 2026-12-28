package hub

import (
	"context"
	"crypto/tls"
	"errors"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"wgq-easytier/internal/easytier"
)

func TestDeviceIPLeaseLifecycleAndPermissions(t *testing.T) {
	dir := t.TempDir()
	st, err := OpenStore(filepath.Join(dir, "hub-data"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}

	if _, err := st.RegisterViaSSH("admin", "AdminPass123!", RoleAdmin, "", "管理员"); err != nil {
		t.Fatalf("RegisterViaSSH admin: %v", err)
	}
	if _, err := st.CreateMemberByAdmin("alice", "AlicePass123!", RoleUser, "", nil, "成员"); err != nil {
		t.Fatalf("CreateMemberByAdmin alice: %v", err)
	}

	cfgPath := filepath.Join(dir, "hub.json")
	cfg := Config{
		PublicHost:         "203.0.113.20",
		DataDir:            filepath.Join(dir, "hub-data"),
		EasyTierConfigPath: filepath.Join(dir, "easytier-server.toml"),
		NetworkName:        "wgq-lease-test",
		NetworkSecret:      "lease-secret-123",
		NetworkCIDR:        "10.144.144.0/24",
		ServerIPv4:         "10.144.144.254/24",
		Listeners:          []string{"udp://0.0.0.0:11010", "tcp://0.0.0.0:11010"},
	}
	if err := SaveConfig(cfgPath, &cfg); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}

	srv := NewServer(cfg, cfgPath, st)
	ops := &mockOps{
		svcState: "active",
		topo: easytier.MeshTopology{
			Peers: []easytier.PeerStatus{
				{IPv4: "10.144.144.10", Hostname: "admin-B860M", Cost: "p2p", IsDirectP2P: true},
			},
		},
	}
	srv.SetOps(ops)

	cert, fp, err := EnsureTLSCert(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), "127.0.0.1")
	if err != nil {
		t.Fatalf("EnsureTLSCert: %v", err)
	}
	ts := httptest.NewUnstartedServer(srv)
	ts.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	ts.StartTLS()
	defer ts.Close()

	ctx := context.Background()
	anon := NewClient(ts.URL, "", fp)

	adminAuth, err := anon.Login(ctx, "admin", "AdminPass123!")
	if err != nil {
		t.Fatalf("admin login: %v", err)
	}
	aliceAuth, err := anon.Login(ctx, "alice", "AlicePass123!")
	if err != nil {
		t.Fatalf("alice login: %v", err)
	}
	adminCli := NewClient(ts.URL, adminAuth.Token, fp)
	aliceCli := NewClient(ts.URL, aliceAuth.Token, fp)

	// 1. Legacy client without device_id gets empty AssignedIPv4 (DHCP fallback)
	legacyProf, err := adminCli.MeshProfile(ctx)
	if err != nil {
		t.Fatalf("legacy MeshProfile: %v", err)
	}
	if legacyProf.AssignedIPv4 != "" {
		t.Fatalf("expected empty assignedIpv4 for legacy client, got %q", legacyProf.AssignedIPv4)
	}

	// 2. First two devices of admin get smallest free IPs starting at .10 and .11
	p1, err := adminCli.MeshProfileForDevice(ctx, "dev-b860m-001", "admin-B860M")
	if err != nil {
		t.Fatalf("MeshProfileForDevice dev1: %v", err)
	}
	if p1.AssignedIPv4 != "10.144.144.10/24" {
		t.Fatalf("expected 10.144.144.10/24, got %s", p1.AssignedIPv4)
	}
	p2, err := adminCli.MeshProfileForDevice(ctx, "dev-redmi-002", "admin-RedmiBook")
	if err != nil {
		t.Fatalf("MeshProfileForDevice dev2: %v", err)
	}
	if p2.AssignedIPv4 != "10.144.144.11/24" {
		t.Fatalf("expected 10.144.144.11/24, got %s", p2.AssignedIPv4)
	}

	// 3. Re-joining with same device_id & renamed hostname keeps exact same IP and updates hostname
	p1Again, err := adminCli.MeshProfileForDevice(ctx, "dev-b860m-001", "admin-B860M-Renamed")
	if err != nil {
		t.Fatalf("re-join dev1: %v", err)
	}
	if p1Again.AssignedIPv4 != "10.144.144.10/24" || p1Again.Lease == nil || p1Again.Lease.Hostname != "admin-B860M-Renamed" {
		t.Fatalf("unexpected re-join lease: %+v", p1Again)
	}

	// 4. Alice's device gets .12; alice only sees her own lease, admin sees all 3 (with online flag)
	pAlice, err := aliceCli.MeshProfileForDevice(ctx, "dev-alice-003", "alice-laptop")
	if err != nil {
		t.Fatalf("MeshProfileForDevice alice: %v", err)
	}
	if pAlice.AssignedIPv4 != "10.144.144.12/24" {
		t.Fatalf("expected 10.144.144.12/24, got %s", pAlice.AssignedIPv4)
	}

	aliceLeases, err := aliceCli.ListLeases(ctx)
	if err != nil || len(aliceLeases.Leases) != 1 || aliceLeases.Leases[0].DeviceID != "dev-alice-003" {
		t.Fatalf("alice ListLeases unexpected: %+v err=%v", aliceLeases, err)
	}
	adminLeases, err := adminCli.ListLeases(ctx)
	if err != nil || len(adminLeases.Leases) != 3 {
		t.Fatalf("admin ListLeases expected 3, got %+v err=%v", adminLeases, err)
	}
	if !adminLeases.Leases[0].Online || adminLeases.Leases[1].Online {
		t.Fatalf("expected .10 online and .11 offline, got: %+v", adminLeases.Leases)
	}

	// 5. Alice cannot edit or delete admin's lease (403 Forbidden)
	var apiErr *APIError
	host25 := 25
	if _, err := aliceCli.UpdateLease(ctx, "dev-b860m-001", "", &host25); !errors.As(err, &apiErr) || apiErr.Status != 403 {
		t.Fatalf("expected 403 when alice edits admin lease, got: %v", err)
	}
	if err := aliceCli.DeleteLease(ctx, "dev-b860m-001"); !errors.As(err, &apiErr) || apiErr.Status != 403 {
		t.Fatalf("expected 403 when alice deletes admin lease, got: %v", err)
	}

	// 6. Edit lease validation: rejects reserved (.1, .254, .255), out-of-subnet, and occupied IPs
	for _, bad := range []string{"10.144.144.0/24", "10.144.144.1/24", "10.144.144.254/24", "10.144.144.255/24", "10.144.99.20/24"} {
		if _, err := adminCli.UpdateLease(ctx, "dev-redmi-002", bad, nil); !errors.As(err, &apiErr) || apiErr.Status != 400 {
			t.Fatalf("expected 400 for invalid/reserved IP %s, got: %v", bad, err)
		}
	}
	if _, err := adminCli.UpdateLease(ctx, "dev-redmi-002", "10.144.144.10/24", nil); !errors.As(err, &apiErr) || apiErr.Status != 409 {
		t.Fatalf("expected 409 conflict for occupied IP, got: %v", err)
	}

	// 7. Valid host-octet update pins lease to .25
	upd, err := adminCli.UpdateLease(ctx, "dev-redmi-002", "", &host25)
	if err != nil {
		t.Fatalf("UpdateLease host=25: %v", err)
	}
	if upd.IPv4 != "10.144.144.25/24" || !upd.Pinned {
		t.Fatalf("expected pinned 10.144.144.25/24, got: %+v", upd)
	}

	// 8. Delete alice's lease (.12) and verify .11 (freed when redmi moved to .25) is reused by next new device
	if err := aliceCli.DeleteLease(ctx, "dev-alice-003"); err != nil {
		t.Fatalf("alice DeleteLease own device: %v", err)
	}
	pNew, err := aliceCli.MeshProfileForDevice(ctx, "dev-alice-new", "alice-new-pc")
	if err != nil {
		t.Fatalf("MeshProfileForDevice new device: %v", err)
	}
	if pNew.AssignedIPv4 != "10.144.144.11/24" {
		t.Fatalf("expected smallest freed IP 10.144.144.11/24, got %s", pNew.AssignedIPv4)
	}
}
