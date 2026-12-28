package easytier

import (
	"strings"
	"testing"
)

func TestRenderServerAndClientTOML(t *testing.T) {
	srvTOML := RenderServerTOML(ServerConfig{
		NetworkName:   "wgq_mesh_demo",
		NetworkSecret: "secret-123",
		ServerIPv4:    "10.144.0.1/24",
		Listeners:     []string{"tcp://0.0.0.0:11010", "udp://0.0.0.0:11010", "ws://0.0.0.0:11011"},
		ProxyCIDRs:    []string{"172.20.0.0/16"},
	})
	for _, want := range []string{
		`[network_identity]`,
		`network_name = "wgq_mesh_demo"`,
		`network_secret = "secret-123"`,
		`relay_network_whitelist = "wgq_mesh_demo"`,
		`cidr = "172.20.0.0/16"`,
		`ipv4 = "10.144.0.1/24"`,
	} {
		if !strings.Contains(srvTOML, want) {
			t.Fatalf("server TOML missing %q:\n%s", want, srvTOML)
		}
	}
	// rpc_portal is a CLI flag in EasyTier v2.7+, must NOT be in TOML
	if strings.Contains(srvTOML, "rpc_portal") {
		t.Fatalf("server TOML must not contain rpc_portal (CLI flag in EasyTier v2.7+)")
	}

	bindDevFalse := false
	cliTOML := RenderClientTOML(ClientConfig{
		Hostname:      "alice-laptop",
		NetworkName:   "wgq_mesh_demo",
		NetworkSecret: "secret-123",
		DHCP:          true,
		Peers:         BuildPeerURIs("1.2.3.4", []string{"tcp://0.0.0.0:11010", "udp://0.0.0.0:11010"}),
		NoTun:         true,
		Socks5Proxy:   "socks5://127.0.0.1:10880",
		BindDevice:    &bindDevFalse,
		PortForwards: []PortForward{
			{Proto: "tcp", BindAddr: "127.0.0.1:13389", DstAddr: "10.144.0.10:3389", Comment: "win-rdp"},
		},
	})
	if strings.Index(cliTOML, "udp://1.2.3.4:11010") > strings.Index(cliTOML, "tcp://1.2.3.4:11010") {
		t.Fatalf("expected UDP peer before TCP peer:\n%s", cliTOML)
	}
	for _, want := range []string{
		`"udp://0.0.0.0:0"`,
		`"tcp://0.0.0.0:0"`,
		`bind_addr = "127.0.0.1:13389"`,
		`no_tun = true`,
		`socks5_proxy = "socks5://127.0.0.1:10880"`,
		`bind_device = false`,
	} {
		if !strings.Contains(cliTOML, want) {
			t.Fatalf("client TOML missing %q:\n%s", want, cliTOML)
		}
	}
}

func TestNormalizeSocks5Proxy(t *testing.T) {
	cases := []struct {
		in      string
		want    string
		wantErr bool
	}{
		{"", "", false},
		{"10880", "socks5://127.0.0.1:10880", false},
		{"127.0.0.1:10880", "socks5://127.0.0.1:10880", false},
		{"socks5://0.0.0.0:1080", "socks5://0.0.0.0:1080", false},
		{"http://127.0.0.1:1080", "", true},
		{"99999", "", true},
		{"bad-host-without-port", "", true},
	}
	for _, tc := range cases {
		got, err := NormalizeSocks5Proxy(tc.in)
		if tc.wantErr {
			if err == nil {
				t.Fatalf("NormalizeSocks5Proxy(%q) expected error, got %q", tc.in, got)
			}
			continue
		}
		if err != nil || got != tc.want {
			t.Fatalf("NormalizeSocks5Proxy(%q) = (%q, %v), want (%q, nil)", tc.in, got, err, tc.want)
		}
	}
}

func TestTOMLEscapingValidationAndVersionChecks(t *testing.T) {
	// Control chars must emit valid TOML \u00XX escapes (never Go-only \a, \v, \xNN)
	rendered := RenderServerTOML(ServerConfig{
		NetworkName:   "net\x07\x0bname",
		NetworkSecret: "sec",
	})
	if strings.Contains(rendered, `\a`) || strings.Contains(rendered, `\v`) || strings.Contains(rendered, `\x`) {
		t.Fatalf("invalid Go-only escape in TOML:\n%s", rendered)
	}
	if err := ValidateServerTOML(rendered); err != nil {
		t.Fatalf("ValidateServerTOML failed on rendered config: %v", err)
	}

	// Commented-out [network_identity] must NOT pass validation
	if err := ValidateServerTOML("# [network_identity]\n# network_name = \"x\"\n"); err == nil {
		t.Fatalf("expected commented TOML to fail validation")
	}
	// Broken unclosed quote must fail validation
	if err := ValidateServerTOML("[network_identity]\nnetwork_name = \"unclosed\n"); err == nil {
		t.Fatalf("expected unclosed string TOML to fail validation")
	}

	// IPv6 bracket normalization in BuildPeerURIs
	uris := BuildPeerURIs("[2001:db8::1]", []string{"tcp://0.0.0.0:11010"})
	if len(uris) != 1 || uris[0] != "tcp://[2001:db8::1]:11010" {
		t.Fatalf("unexpected IPv6 peer URI: %v", uris)
	}

	// Port forward validation
	if _, err := ValidatePortForward(PortForward{Proto: "icmp", BindAddr: "127.0.0.1:80", DstAddr: "10.0.0.2:80"}); err == nil {
		t.Fatalf("expected invalid proto rejected")
	}
	if _, err := ValidatePortForward(PortForward{Proto: "tcp", BindAddr: "127.0.0.1:99999", DstAddr: "10.0.0.2:80"}); err == nil {
		t.Fatalf("expected out-of-range port rejected")
	}

	// Binary version traversal guard
	if _, err := ValidateVersion("../../evil"); err == nil {
		t.Fatalf("expected traversal version rejected")
	}
}

