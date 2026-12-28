package hub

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
)

func TestClientReusesConnectionsAndClosesIdle(t *testing.T) {
	dir := t.TempDir()
	cert, fp, err := EnsureTLSCert(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), "127.0.0.1")
	if err != nil {
		t.Fatalf("EnsureTLSCert: %v", err)
	}

	var newConns atomic.Int64
	var closedConns atomic.Int64

	ts := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"data":{"ok":true,"initialized":true,"networkName":"test"}}`))
	}))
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

	cli := NewClient(ts.URL, "", fp)
	if cli.transport == nil {
		t.Fatalf("expected non-nil transport")
	}
	if cli.transport.IdleConnTimeout <= 0 {
		t.Fatalf("expected positive IdleConnTimeout, got %v", cli.transport.IdleConnTimeout)
	}
	if cli.transport.MaxIdleConns <= 0 || cli.transport.MaxIdleConnsPerHost <= 0 || cli.transport.MaxConnsPerHost <= 0 {
		t.Fatalf("expected bounded connection pool limits, got maxIdle=%d maxIdlePerHost=%d maxPerHost=%d",
			cli.transport.MaxIdleConns, cli.transport.MaxIdleConnsPerHost, cli.transport.MaxConnsPerHost)
	}

	ctx := context.Background()
	for i := 0; i < 20; i++ {
		if _, err := cli.Health(ctx); err != nil {
			t.Fatalf("Health #%d: %v", i, err)
		}
	}
	if got := newConns.Load(); got != 1 {
		t.Fatalf("expected 1 reused TCP connection across 20 requests, got %d", got)
	}
	if cli.ObservedFingerprint() != fp {
		t.Fatalf("expected observed fingerprint %s, got %s", fp, cli.ObservedFingerprint())
	}

	cli.Close()
	deadline := time.Now().Add(2 * time.Second)
	for closedConns.Load() < 1 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if closedConns.Load() < 1 {
		t.Fatalf("expected Close() to close idle connection, closedConns=%d", closedConns.Load())
	}
}

func TestClientRejectsPlaintextHTTPAndRedirects(t *testing.T) {
	ctx := context.Background()
	httpCli := NewClient("http://127.0.0.1:18500", "tok", "")
	defer httpCli.Close()
	if _, err := httpCli.Health(ctx); err == nil {
		t.Fatalf("expected plaintext http:// to be rejected")
	}

	dir := t.TempDir()
	cert, fp, err := EnsureTLSCert(filepath.Join(dir, "tls.crt"), filepath.Join(dir, "tls.key"), "127.0.0.1")
	if err != nil {
		t.Fatalf("EnsureTLSCert: %v", err)
	}
	ts := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://127.0.0.1:1/steal", http.StatusTemporaryRedirect)
	}))
	ts.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	ts.StartTLS()
	defer ts.Close()

	redirCli := NewClient(ts.URL, "tok", fp)
	defer redirCli.Close()
	if _, err := redirCli.Health(ctx); err == nil {
		t.Fatalf("expected redirect response to be rejected")
	}
}

func TestLeaseOverflowQuotaAndAmbiguity(t *testing.T) {
	// 64-bit int truncation guard: (1<<32)+10 must NOT wrap to .10
	if _, err := BuildLeaseIPFromHost((1<<32)+10, "10.144.0.0/24"); err == nil {
		t.Fatalf("expected error for out-of-range 64-bit host octet")
	}
	if _, err := BuildLeaseIPFromHost(1, "10.144.0.0/24"); err == nil {
		t.Fatalf("expected error for reserved .1 host octet")
	}

	st, err := OpenStore(t.TempDir())
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	admin, err := st.RegisterViaSSH("admin", "AdminPass123!", RoleAdmin, "", "")
	if err != nil {
		t.Fatal(err)
	}
	u1, err := st.CreateMemberByAdmin("alice", "AlicePass123!", RoleUser, "", nil, "")
	if err != nil {
		t.Fatal(err)
	}
	u2, err := st.CreateMemberByAdmin("bob", "BobPass1234!", RoleUser, "", nil, "")
	if err != nil {
		t.Fatal(err)
	}

	// Same deviceId under two accounts -> bare deviceId mutation by admin must fail with ErrLeaseAmbiguous
	l1, err := st.EnsureLease(u1, "shared-dev-01", "host-a", "10.144.0.0/24", "10.144.0.1/24")
	if err != nil {
		t.Fatal(err)
	}
	l2, err := st.EnsureLease(u2, "shared-dev-01", "host-b", "10.144.0.0/24", "10.144.0.1/24")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.UpdateLeaseIP(admin, "shared-dev-01", "10.144.0.50/24", "10.144.0.0/24", "10.144.0.1/24"); err != ErrLeaseAmbiguous {
		t.Fatalf("expected ErrLeaseAmbiguous on bare deviceId, got %v", err)
	}
	if _, err := st.UpdateLeaseIP(admin, l2.DeviceKey, "10.144.0.50/24", "10.144.0.0/24", "10.144.0.1/24"); err != nil {
		t.Fatalf("expected DeviceKey update to succeed, got %v", err)
	}
	if l1.IPv4 == "10.144.0.50/24" {
		t.Fatalf("expected l1 unchanged")
	}

	// Non-admin per-user lease quota enforcement
	for i := 0; i < maxLeasesPerUser-1; i++ {
		if _, err := st.EnsureLease(u1, "dev-quota-"+string(rune('a'+i)), "h", "10.144.0.0/24", "10.144.0.1/24"); err != nil {
			t.Fatalf("lease #%d failed unexpectedly: %v", i, err)
		}
	}
	if _, err := st.EnsureLease(u1, "dev-quota-overflow", "h", "10.144.0.0/24", "10.144.0.1/24"); err == nil {
		t.Fatalf("expected ErrLeaseQuota after exceeding maxLeasesPerUser")
	}
}

