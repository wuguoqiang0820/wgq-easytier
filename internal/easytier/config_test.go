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

	cliTOML := RenderClientTOML(ClientConfig{
		Hostname:      "alice-laptop",
		NetworkName:   "wgq_mesh_demo",
		NetworkSecret: "secret-123",
		DHCP:          true,
		Peers:         BuildPeerURIs("1.2.3.4", []string{"tcp://0.0.0.0:11010", "udp://0.0.0.0:11010"}),
		NoTun:         true,
		PortForwards: []PortForward{
			{Proto: "tcp", BindAddr: "127.0.0.1:13389", DstAddr: "10.144.0.10:3389", Comment: "win-rdp"},
		},
	})
	if strings.Index(cliTOML, "udp://1.2.3.4:11010") > strings.Index(cliTOML, "tcp://1.2.3.4:11010") {
		t.Fatalf("expected UDP peer before TCP peer:\n%s", cliTOML)
	}
	if !strings.Contains(cliTOML, `bind_addr = "127.0.0.1:13389"`) || !strings.Contains(cliTOML, `no_tun = true`) {
		t.Fatalf("client TOML missing port_forward or no_tun:\n%s", cliTOML)
	}
}
