// Package hub implements the remote EasyTier companion control plane (etdeck-hub):
// independent account authentication, SSH-only admin registration, admin server
// configuration, secret rotation, and shared-intranet join profiles.
package hub

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"wgq-easytier/internal/easytier"
)

const (
	DefaultHubPort      = 18500
	DefaultRPCPortal    = "127.0.0.1:15888"
	DefaultInstallDir   = "/opt/wgq-easytier"
	DefaultServiceName  = "easytier-server"
	DefaultHubService   = "easytier-hub"
)

type Config struct {
	ListenAddr         string `json:"listenAddr"`
	PublicHost         string `json:"publicHost"`
	DataDir            string `json:"dataDir"`
	CertFile           string `json:"certFile"`
	KeyFile            string `json:"keyFile"`
	EasyTierService    string `json:"easyTierService"`
	EasyTierConfigPath string `json:"easyTierConfigPath"`
	EasyTierCoreBin    string `json:"easyTierCoreBin"`
	EasyTierCLIBin     string `json:"easyTierCliBin"`
	EasyTierRPCPortal  string `json:"easyTierRpcPortal"`
	EasyTierVersion    string `json:"easyTierVersion"`

	// Shared EasyTier intranet settings managed by admin accounts
	NetworkName            string   `json:"networkName"`
	NetworkSecret          string   `json:"networkSecret"`
	ConfigRevision         int64    `json:"configRevision"`
	NetworkCIDR            string   `json:"networkCidr"`
	ServerIPv4             string   `json:"serverIpv4"`
	Listeners              []string `json:"listeners"`
	MappedListeners        []string `json:"mappedListeners,omitempty"`
	RelayNetworkWhitelist  string   `json:"relayNetworkWhitelist"`
	ServerNoTun            bool     `json:"serverNoTun"`
	EnableKCPProxy         bool     `json:"enableKcpProxy"`
	EnableQUICProxy        bool     `json:"enableQuicProxy"`
	AllowMemberSubnetProxy bool     `json:"allowMemberSubnetProxy"`
	DefaultClientNoTun     bool     `json:"defaultClientNoTun"`
	ExtraPeers             []string `json:"extraPeers,omitempty"`
	ServerProxyCIDRs       []string `json:"serverProxyCidrs,omitempty"`
}

func (c *Config) ApplyDefaults() {
	if strings.TrimSpace(c.ListenAddr) == "" {
		c.ListenAddr = "0.0.0.0:18500"
	}
	if strings.TrimSpace(c.DataDir) == "" {
		c.DataDir = filepath.Join(DefaultInstallDir, "hub-data")
	}
	if strings.TrimSpace(c.CertFile) == "" {
		c.CertFile = filepath.Join(c.DataDir, "tls.crt")
	}
	if strings.TrimSpace(c.KeyFile) == "" {
		c.KeyFile = filepath.Join(c.DataDir, "tls.key")
	}
	if strings.TrimSpace(c.EasyTierService) == "" {
		c.EasyTierService = DefaultServiceName
	}
	if strings.TrimSpace(c.EasyTierConfigPath) == "" {
		c.EasyTierConfigPath = filepath.Join(DefaultInstallDir, "easytier-server.toml")
	}
	if strings.TrimSpace(c.EasyTierCoreBin) == "" {
		c.EasyTierCoreBin = filepath.Join(DefaultInstallDir, "bin", "easytier-core")
	}
	if strings.TrimSpace(c.EasyTierCLIBin) == "" {
		c.EasyTierCLIBin = filepath.Join(DefaultInstallDir, "bin", "easytier-cli")
	}
	if strings.TrimSpace(c.EasyTierRPCPortal) == "" {
		c.EasyTierRPCPortal = DefaultRPCPortal
	}
	if strings.TrimSpace(c.EasyTierVersion) == "" {
		c.EasyTierVersion = easytier.DefaultVersion
	}
	if strings.TrimSpace(c.NetworkName) == "" {
		c.NetworkName = "wgq_mesh_" + randomSlug(6)
	}
	if strings.TrimSpace(c.NetworkSecret) == "" {
		c.NetworkSecret = randomSecret(24)
	}
	if c.ConfigRevision <= 0 {
		c.ConfigRevision = 1
	}
	if strings.TrimSpace(c.NetworkCIDR) == "" {
		c.NetworkCIDR = "10.144.0.0/24"
	}
	if strings.TrimSpace(c.ServerIPv4) == "" {
		c.ServerIPv4 = "10.144.0.1/24"
	}
	if len(c.Listeners) == 0 {
		c.Listeners = []string{
			"tcp://0.0.0.0:11010",
			"udp://0.0.0.0:11010",
			"ws://0.0.0.0:11011",
		}
	}
	if strings.TrimSpace(c.RelayNetworkWhitelist) == "" {
		c.RelayNetworkWhitelist = c.NetworkName
	}
}

func (c Config) ToEasyTierServerConfig() easytier.ServerConfig {
	c.ApplyDefaults()
	return easytier.ServerConfig{
		InstanceName:          c.EasyTierService,
		Hostname:              "hub-" + sanitizeHostLabel(c.PublicHost),
		NetworkName:           c.NetworkName,
		NetworkSecret:         c.NetworkSecret,
		ServerIPv4:            c.ServerIPv4,
		Listeners:             append([]string(nil), c.Listeners...),
		MappedListeners:       append([]string(nil), c.MappedListeners...),
		RelayNetworkWhitelist: c.RelayNetworkWhitelist,
		NoTun:                 c.ServerNoTun,
		EnableKCPProxy:        c.EnableKCPProxy,
		EnableQUICProxy:       c.EnableQUICProxy,
		ProxyCIDRs:            append([]string(nil), c.ServerProxyCIDRs...),
		ExtraPeers:            append([]string(nil), c.ExtraPeers...),
	}
}

func LoadConfig(path string) (*Config, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var cfg Config
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return nil, err
	}
	cfg.ApplyDefaults()
	return &cfg, nil
}

func SaveConfig(path string, cfg *Config) error {
	cfg.ApplyDefaults()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func randomSlug(nBytes int) string {
	buf := make([]byte, nBytes)
	_, _ = rand.Read(buf)
	s := strings.ToLower(base64.RawURLEncoding.EncodeToString(buf))
	s = strings.ReplaceAll(s, "-", "")
	s = strings.ReplaceAll(s, "_", "")
	if len(s) > 10 {
		s = s[:10]
	}
	return s
}

func sanitizeHostLabel(h string) string {
	h = strings.TrimSpace(h)
	if h == "" {
		return "gateway"
	}
	var b strings.Builder
	for _, r := range h {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('-')
		}
	}
	return strings.Trim(b.String(), "-")
}
