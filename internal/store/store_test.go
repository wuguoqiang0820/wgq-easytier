package store

import (
	"os"
	"path/filepath"
	"testing"

	"wgq-easytier/internal/easytier"
)

func TestStoreEncryptsEncPrefixTokenAndPreservesPrefsOnUpsert(t *testing.T) {
	dir := t.TempDir()
	st, err := Open(dir)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	// 1. A malicious Hub returning a token prefixed with "enc:v1:" must STILL be encrypted and never brick loadUnlocked.
	autoRestore := false
	saved, err := st.UpsertServer(ServerRecord{
		Name:                     "Custom Alias",
		Host:                     "10.0.0.1",
		HubPort:                  18500,
		HubURL:                   "https://10.0.0.1:18500",
		Username:                 "admin",
		Role:                     "admin",
		SessionToken:             "enc:v1:not-valid-base64!!!",
		LocalNoTun:               true,
		LocalSocks5Proxy:         "socks5://127.0.0.1:10880",
		LocalAutoRestoreForwards: &autoRestore,
		LocalPortForwards: []easytier.PortForward{
			{Proto: "tcp", BindAddr: "127.0.0.1:22118", DstAddr: "10.144.0.10:21118", Comment: "rustdesk"},
		},
		AutoJoin: true,
	})
	if err != nil {
		t.Fatalf("UpsertServer initial: %v", err)
	}
	got, err := st.GetServer(saved.ID)
	if err != nil {
		t.Fatalf("GetServer after enc:v1: token: %v", err)
	}
	if got.SessionToken != "enc:v1:not-valid-base64!!!" {
		t.Fatalf("token roundtrip mismatch: got %q", got.SessionToken)
	}

	// 2. Re-login UpsertServer must preserve local prefs, port forwards, AutoJoin, and existing custom alias.
	relogged, err := st.UpsertServer(ServerRecord{
		Name:         "",
		Host:         "10.0.0.1",
		HubPort:      18500,
		HubURL:       "https://10.0.0.1:18500",
		Username:     "admin",
		Role:         "admin",
		SessionToken: "fresh-session-token",
	})
	if err != nil {
		t.Fatalf("UpsertServer relogin: %v", err)
	}
	if relogged.Name != "Custom Alias" {
		t.Fatalf("expected custom alias preserved, got %q", relogged.Name)
	}
	if !relogged.AutoJoin || !relogged.LocalNoTun || relogged.AutoRestoreForwardsEnabled() != false || len(relogged.LocalPortForwards) != 1 {
		t.Fatalf("expected local prefs preserved across re-login, got %+v", relogged)
	}

	// 3. Corrupted master.key must NOT be silently overwritten on Open.
	keyPath := filepath.Join(dir, "master.key")
	if err := os.WriteFile(keyPath, []byte("corrupted-not-32-bytes\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(dir); err == nil {
		t.Fatalf("expected Open to fail on corrupted master.key instead of overwriting it")
	}
	rawKey, _ := os.ReadFile(keyPath)
	if string(rawKey) != "corrupted-not-32-bytes\n" {
		t.Fatalf("master.key was unexpectedly overwritten!")
	}
}
