// Package deploy implements SSH remote deployment, pre-deploy scanning,
// SSH-only admin registration, and SSH uninstall for wgq-easytier.
package deploy

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"wgq-easytier/internal/easytier"
	"wgq-easytier/internal/hub"
	"wgq-easytier/internal/sshx"
	"wgq-easytier/internal/store"
)

var safeInstallDirRe = regexp.MustCompile(`^[a-zA-Z0-9/_.-]+$`)

// ValidateRemoteInstallDir validates and normalizes a remote POSIX install directory
// to prevent systemd unit injection, shell breakage, and unsafe path operations.
func ValidateRemoteInstallDir(raw string) (string, error) {
	dir := strings.TrimSpace(raw)
	if dir == "" {
		dir = hub.DefaultInstallDir
	}
	if !strings.HasPrefix(dir, "/") {
		return "", fmt.Errorf("安装目录必须为绝对路径（以 / 开头）: %q", raw)
	}
	if strings.ContainsAny(dir, "\r\n\t %\"'`;$&|<>\\") || strings.Contains(dir, "..") || !safeInstallDirRe.MatchString(dir) {
		return "", fmt.Errorf("安装目录包含非法字符（仅允许字母/数字/下划线/横线/点/斜杠）: %q", raw)
	}
	cleaned := path.Clean(dir)
	if cleaned == "/" || cleaned == "." || strings.Count(cleaned, "/") < 2 {
		return "", fmt.Errorf("安装目录层级过浅（至少需二级子目录，如 /opt/wgq-easytier）: %q", cleaned)
	}
	return cleaned, nil
}

type SSHParams struct {
	Host          string `json:"host"`
	SSHPort       int    `json:"sshPort"`
	SSHUser       string `json:"sshUser"`
	SSHPassword   string `json:"sshPassword,omitempty"`
	SSHKey        string `json:"sshKey,omitempty"`
	SSHKeyPass    string `json:"sshKeyPass,omitempty"`
	SudoPassword  string `json:"sudoPassword,omitempty"`
	SSHInsecure   bool   `json:"sshInsecure,omitempty"`
	UseLocalAgent bool   `json:"useLocalAgent,omitempty"`
}

func (p *SSHParams) normalize() error {
	p.Host = strings.TrimSpace(p.Host)
	if p.Host == "" {
		return errors.New("必须提供远程服务器地址 (host)")
	}
	if strings.ContainsAny(p.Host, " \t\r\n;\"'`$|&<>") {
		return errors.New("服务器地址包含非法字符")
	}
	if p.SSHPort == 0 {
		p.SSHPort = 22
	}
	if p.SSHPort < 1 || p.SSHPort > 65535 {
		return fmt.Errorf("无效的 SSH 端口: %d（有效范围 1-65535）", p.SSHPort)
	}
	p.SSHUser = strings.TrimSpace(p.SSHUser)
	if p.SSHUser == "" {
		p.SSHUser = "root"
	}
	if p.SudoPassword == "" && p.SSHPassword != "" {
		p.SudoPassword = p.SSHPassword
	}
	return nil
}

func dialSSH(ctx context.Context, st *store.Store, p SSHParams) (*sshx.Client, error) {
	if err := p.normalize(); err != nil {
		return nil, err
	}
	var kh string
	if st != nil {
		kh = st.KnownHostsPath()
	}
	return sshx.Dial(ctx, sshx.Target{
		Host:            p.Host,
		Port:            p.SSHPort,
		User:            p.SSHUser,
		Password:        p.SSHPassword,
		PrivateKey:      p.SSHKey,
		KeyPassphrase:   p.SSHKeyPass,
		Insecure:        p.SSHInsecure,
		AllowLocalAgent: p.UseLocalAgent,
		KnownHostsPath:  kh,
	})
}

type ScanResult struct {
	Host            string   `json:"host"`
	OS              string   `json:"os"`
	Arch            string   `json:"arch"`
	HasSystemd      bool     `json:"hasSystemd"`
	HasTun          bool     `json:"hasTun"`
	ExistingHub     bool     `json:"existingHub"`
	ExistingCore    bool     `json:"existingCore"`
	OccupiedPorts   []int    `json:"occupiedPorts"`
	Conflicts       []string `json:"conflicts"`
	Warnings        []string `json:"warnings"`
	ReadyToDeploy   bool     `json:"readyToDeploy"`
}

type DeployRequest struct {
	SSHParams
	InstallDir      string   `json:"installDir,omitempty"`
	HubPort         int      `json:"hubPort,omitempty"`
	RelayPort       int      `json:"relayPort,omitempty"`
	WSPort          int      `json:"wsPort,omitempty"`
	NetworkName     string   `json:"networkName,omitempty"`
	NetworkCIDR     string   `json:"networkCidr,omitempty"`
	ServerIPv4      string   `json:"serverIpv4,omitempty"`
	ServerNoTun     bool     `json:"serverNoTun,omitempty"`
	EasyTierVersion string   `json:"easyTierVersion,omitempty"`
	MirrorURL       string   `json:"mirrorUrl,omitempty"`
	AdminUser       string   `json:"adminUser,omitempty"`
	AdminPass       string   `json:"adminPass,omitempty"`
	Force           bool     `json:"force,omitempty"`
}

type DeployResult struct {
	Host               string          `json:"host"`
	HubURL             string          `json:"hubUrl"`
	HubPort            int             `json:"hubPort"`
	HubCertFingerprint string          `json:"hubCertFingerprint"`
	InstallDir         string          `json:"installDir"`
	NetworkName        string          `json:"networkName"`
	NetworkCIDR        string          `json:"networkCidr"`
	ServerIPv4         string          `json:"serverIpv4"`
	Listeners          []string        `json:"listeners"`
	EasyTierVersion    string          `json:"easyTierVersion"`
	AdminUser          *hub.PublicUser `json:"adminUser,omitempty"`
	Logs               []string        `json:"logs"`
}

// ScanRemote performs a strictly read-only inspection of the remote Linux server.
func ScanRemote(ctx context.Context, st *store.Store, p SSHParams, installDir string, hubPort, relayPort, wsPort int) (*ScanResult, error) {
	sshc, err := dialSSH(ctx, st, p)
	if err != nil {
		return nil, err
	}
	defer sshc.Close()
	return scanConnected(ctx, sshc, p.Host, installDir, hubPort, relayPort, wsPort)
}

func scanConnected(ctx context.Context, sshc *sshx.Client, host, installDir string, hubPort, relayPort, wsPort int) (*ScanResult, error) {
	cleanDir, err := ValidateRemoteInstallDir(installDir)
	if err != nil {
		return nil, err
	}
	installDir = cleanDir
	if hubPort <= 0 {
		hubPort = hub.DefaultHubPort
	}
	if relayPort <= 0 {
		relayPort = 11010
	}
	if wsPort <= 0 {
		wsPort = 11011
	}
	for label, p := range map[string]int{"Hub 端口": hubPort, "中继端口": relayPort, "WS 端口": wsPort} {
		if p < 1 || p > 65535 {
			return nil, fmt.Errorf("无效的 %s: %d（有效范围 1-65535）", label, p)
		}
	}

	script := fmt.Sprintf(`
OS=$(uname -s 2>/dev/null || echo unknown)
ARCH=$(uname -m 2>/dev/null || echo unknown)
SYSTEMD=0; command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] && SYSTEMD=1
TUN=0; [ -c /dev/net/tun ] && TUN=1
HAS_HUB=0; [ -f %s/hub.json ] || systemctl list-unit-files easytier-hub.service 2>/dev/null | grep -q easytier-hub && HAS_HUB=1
HAS_CORE=0; [ -f %s/easytier-server.toml ] || systemctl list-unit-files easytier-server.service 2>/dev/null | grep -q easytier-server && HAS_CORE=1
PORTS=""
for p in %d %d %d; do
  if ss -tuln 2>/dev/null | grep -qE "[:.]${p}[[:space:]]"; then
    PORTS="${PORTS}${p},"
  fi
done
echo "OS=${OS}"
echo "ARCH=${ARCH}"
echo "SYSTEMD=${SYSTEMD}"
echo "TUN=${TUN}"
echo "HAS_HUB=${HAS_HUB}"
echo "HAS_CORE=${HAS_CORE}"
echo "PORTS=${PORTS}"
`, sshx.ShellQuote(installDir), sshx.ShellQuote(installDir), hubPort, relayPort, wsPort)

	res, err := sshc.Run(ctx, "LC_ALL=C bash -c "+sshx.ShellQuote(script))
	if err != nil {
		return nil, fmt.Errorf("探查目标服务器失败: %w", err)
	}
	if !res.OK() {
		return nil, fmt.Errorf("探查脚本执行失败 (exit=%d): %s", res.ExitCode, res.Output())
	}
	kv := parseKV(res.Stdout)
	out := &ScanResult{
		Host:          host,
		OS:            kv["OS"],
		Arch:          normalizeArch(kv["ARCH"]),
		HasSystemd:    kv["SYSTEMD"] == "1",
		HasTun:        kv["TUN"] == "1",
		ExistingHub:   kv["HAS_HUB"] == "1",
		ExistingCore:  kv["HAS_CORE"] == "1",
		OccupiedPorts: []int{},
		Conflicts:     []string{},
		Warnings:      []string{},
	}
	for _, ps := range strings.Split(kv["PORTS"], ",") {
		if n, err := strconv.Atoi(strings.TrimSpace(ps)); err == nil && n > 0 {
			out.OccupiedPorts = append(out.OccupiedPorts, n)
		}
	}
	if !strings.EqualFold(out.OS, "Linux") {
		out.Conflicts = append(out.Conflicts, fmt.Sprintf("目标系统为 %s，目前仅支持 Linux 服务器部署", out.OS))
	}
	if !out.HasSystemd {
		out.Conflicts = append(out.Conflicts, "目标机未检测到 systemd")
	}
	if out.Arch == "" {
		out.Conflicts = append(out.Conflicts, fmt.Sprintf("不支持的 CPU 架构: %s", kv["ARCH"]))
	}
	if out.ExistingHub || out.ExistingCore {
		out.Conflicts = append(out.Conflicts, fmt.Sprintf("目标机已存在 wgq-easytier 部署（目录 %s），默认拒绝重复部署；如需覆盖请开启 force", installDir))
	}
	if len(out.OccupiedPorts) > 0 {
		out.Conflicts = append(out.Conflicts, fmt.Sprintf("计划端口已被占用: %v", out.OccupiedPorts))
	}
	if !out.HasTun {
		out.Warnings = append(out.Warnings, "目标机未检测到 /dev/net/tun，部署时将自动开启服务端 no_tun 中继模式")
	}
	out.ReadyToDeploy = len(out.Conflicts) == 0
	return out, nil
}

// DeployRemote deploys easytier-server + easytier-hub to a remote Linux server via SSH.
func DeployRemote(ctx context.Context, st *store.Store, req DeployRequest, logFn func(string)) (*DeployResult, error) {
	if err := req.SSHParams.normalize(); err != nil {
		return nil, err
	}
	cleanDir, err := ValidateRemoteInstallDir(req.InstallDir)
	if err != nil {
		return nil, err
	}
	req.InstallDir = cleanDir
	if req.HubPort == 0 {
		req.HubPort = hub.DefaultHubPort
	}
	if req.RelayPort == 0 {
		req.RelayPort = 11010
	}
	if req.WSPort == 0 {
		req.WSPort = 11011
	}
	for label, p := range map[string]int{"Hub 端口": req.HubPort, "中继端口": req.RelayPort, "WS 端口": req.WSPort} {
		if p < 1 || p > 65535 {
			return nil, fmt.Errorf("无效的 %s: %d（有效范围 1-65535）", label, p)
		}
	}
	if req.HubPort == req.RelayPort || req.HubPort == req.WSPort || req.RelayPort == req.WSPort {
		return nil, fmt.Errorf("Hub 端口 (%d)、中继端口 (%d) 与 WS 端口 (%d) 不能冲突", req.HubPort, req.RelayPort, req.WSPort)
	}
	req.NetworkCIDR = strings.TrimSpace(req.NetworkCIDR)
	if req.NetworkCIDR == "" {
		req.NetworkCIDR = "10.144.0.0/24"
	}
	_, parsedNet, cidrErr := net.ParseCIDR(req.NetworkCIDR)
	if cidrErr != nil || parsedNet == nil || parsedNet.IP.To4() == nil {
		return nil, fmt.Errorf("无效的共享内网网段 CIDR: %q", req.NetworkCIDR)
	}
	ones, bits := parsedNet.Mask.Size()
	if bits != 32 || ones < 16 || ones > 30 {
		return nil, fmt.Errorf("共享内网网段掩码需在 /16 到 /30 之间: %q", req.NetworkCIDR)
	}
	netStart := binary.BigEndian.Uint32(parsedNet.IP.To4())
	netEnd := netStart + (uint32(1) << uint(32-ones)) - 1
	req.ServerIPv4 = strings.TrimSpace(req.ServerIPv4)
	if req.ServerIPv4 == "" {
		var b [4]byte
		binary.BigEndian.PutUint32(b[:], netStart+1)
		req.ServerIPv4 = fmt.Sprintf("%s/%d", net.IP(b[:]).String(), ones)
	}
	if err := easytier.ValidateVirtualIP(req.ServerIPv4); err != nil {
		return nil, err
	}
	srvHostIP := req.ServerIPv4
	if idx := strings.IndexByte(srvHostIP, '/'); idx > 0 {
		srvHostIP = srvHostIP[:idx]
	}
	srvIP4 := net.ParseIP(srvHostIP).To4()
	if srvIP4 == nil || !parsedNet.Contains(srvIP4) {
		return nil, fmt.Errorf("服务端虚拟 IP %s 不在共享内网网段 %s 内", req.ServerIPv4, req.NetworkCIDR)
	}
	srvU32 := binary.BigEndian.Uint32(srvIP4)
	if srvU32 == netStart || srvU32 == netEnd {
		return nil, fmt.Errorf("服务端虚拟 IP %s 不能为网段网络地址或广播地址", req.ServerIPv4)
	}
	if req.AdminUser != "" {
		if len(req.AdminPass) < 6 {
			return nil, errors.New("初始管理员密码长度至少 6 位")
		}
		if strings.ContainsAny(req.AdminPass, "\r\n") {
			return nil, errors.New("初始管理员密码不能包含换行符")
		}
	}

	var logs []string
	emit := func(msg string) {
		line := fmt.Sprintf("[%s] %s", time.Now().Format("15:04:05"), msg)
		logs = append(logs, line)
		if logFn != nil {
			logFn(line)
		}
	}

	emit(fmt.Sprintf("正在连接 SSH %s@%s:%d ...", req.SSHUser, req.Host, req.SSHPort))
	sshc, err := dialSSH(ctx, st, req.SSHParams)
	if err != nil {
		return nil, err
	}
	defer sshc.Close()

	emit("执行部署前只读探查...")
	scan, err := scanConnected(ctx, sshc, req.Host, req.InstallDir, req.HubPort, req.RelayPort, req.WSPort)
	if err != nil {
		return nil, err
	}
	// Hard platform incompatibilities can NEVER be bypassed by Force.
	var hardBlockers []string
	if !strings.EqualFold(scan.OS, "Linux") {
		hardBlockers = append(hardBlockers, fmt.Sprintf("目标系统为 %s，仅支持 Linux", scan.OS))
	}
	if !scan.HasSystemd {
		hardBlockers = append(hardBlockers, "目标机未检测到 systemd")
	}
	if scan.Arch == "" {
		hardBlockers = append(hardBlockers, "不支持的目标 CPU 架构")
	}
	if len(hardBlockers) > 0 {
		return nil, fmt.Errorf("目标服务器环境不满足硬性要求：%s", strings.Join(hardBlockers, "；"))
	}
	if !scan.ReadyToDeploy && !req.Force {
		return nil, fmt.Errorf("部署前探查发现冲突，已中止（未修改目标机）：%s", strings.Join(scan.Conflicts, "；"))
	}
	if !scan.HasTun {
		req.ServerNoTun = true
		emit("未检测到 /dev/net/tun，自动切换服务端为 no_tun 中继网关模式")
	}

	settings := store.Settings{EasyTierVersion: easytier.DefaultVersion}
	cacheDir := filepath.Join(os.TempDir(), "etdeck-cache")
	if st != nil {
		if s, err := st.Settings(); err == nil {
			settings = s
		}
		cacheDir = st.CacheDir()
	}
	etVer := strings.TrimSpace(req.EasyTierVersion)
	if etVer == "" {
		etVer = settings.EasyTierVersion
	}
	mirror := strings.TrimSpace(req.MirrorURL)
	if mirror == "" {
		mirror = settings.MirrorURL
	}

	emit(fmt.Sprintf("目标机架构: linux/%s，正在加载插件内置的 EasyTier v%s 与 etdeck 二进制...", scan.Arch, etVer))
	etBins, err := easytier.EnsureTargetBinaries(ctx, cacheDir, etVer, "linux", scan.Arch, mirror)
	if err != nil {
		return nil, fmt.Errorf("加载插件内置 EasyTier 二进制失败: %w", err)
	}
	hubBinPath, cleanupHubBin, err := resolveRemoteHubBinary(ctx, scan.Arch)
	if err != nil {
		return nil, fmt.Errorf("加载插件内置 etdeck 控制面二进制失败: %w", err)
	}
	defer cleanupHubBin()

	binDir := path.Join(req.InstallDir, "bin")
	dataDir := path.Join(req.InstallDir, "hub-data")
	fpPath := path.Join(dataDir, "tls.fingerprint")
	if req.Force && (scan.ExistingHub || scan.ExistingCore) {
		emit("已启用覆盖模式，正在停止旧服务并清理旧指纹标记...")
		_, _ = sshc.RunSudo(ctx, "systemctl stop easytier-hub easytier-server 2>/dev/null || true; rm -f "+sshx.ShellQuote(fpPath), req.SudoPassword)
	}

	emit("推送插件内置二进制 easytier-core / easytier-cli / etdeck 到目标服务器...")
	if err := sshc.UploadFile(ctx, etBins.CorePath, path.Join(binDir, "easytier-core"), 0o755, req.SudoPassword); err != nil {
		return nil, fmt.Errorf("上传 easytier-core 失败: %w", err)
	}
	if etBins.CLIPath != "" {
		if err := sshc.UploadFile(ctx, etBins.CLIPath, path.Join(binDir, "easytier-cli"), 0o755, req.SudoPassword); err != nil {
			return nil, fmt.Errorf("上传 easytier-cli 失败: %w", err)
		}
	}
	if err := sshc.UploadFile(ctx, hubBinPath, path.Join(binDir, "etdeck"), 0o755, req.SudoPassword); err != nil {
		return nil, fmt.Errorf("上传 etdeck 失败: %w", err)
	}

	netName := strings.TrimSpace(req.NetworkName)
	if netName == "" {
		netName = "wgq_mesh_" + randSlug(5)
	}
	netSecret := randSecret(24)
	listeners := []string{
		fmt.Sprintf("tcp://0.0.0.0:%d", req.RelayPort),
		fmt.Sprintf("udp://0.0.0.0:%d", req.RelayPort),
		fmt.Sprintf("ws://0.0.0.0:%d", req.WSPort),
	}

	hubCfg := hub.Config{
		ListenAddr:             fmt.Sprintf("0.0.0.0:%d", req.HubPort),
		PublicHost:             req.Host,
		DataDir:                dataDir,
		CertFile:               path.Join(dataDir, "tls.crt"),
		KeyFile:                path.Join(dataDir, "tls.key"),
		EasyTierService:        hub.DefaultServiceName,
		EasyTierConfigPath:     path.Join(req.InstallDir, "easytier-server.toml"),
		EasyTierCoreBin:        path.Join(binDir, "easytier-core"),
		EasyTierCLIBin:         path.Join(binDir, "easytier-cli"),
		EasyTierRPCPortal:      hub.DefaultRPCPortal,
		EasyTierVersion:        etBins.Version,
		NetworkName:            netName,
		NetworkSecret:          netSecret,
		ConfigRevision:         1,
		NetworkCIDR:            req.NetworkCIDR,
		ServerIPv4:             req.ServerIPv4,
		Listeners:              listeners,
		RelayNetworkWhitelist:  netName,
		ServerNoTun:            req.ServerNoTun,
		AllowMemberSubnetProxy: true,
	}
	hubCfgJSON, err := json.MarshalIndent(hubCfg, "", "  ")
	if err != nil {
		return nil, err
	}
	serverTOML := easytier.RenderServerTOML(hubCfg.ToEasyTierServerConfig())

	emit("写入 hub.json 与 easytier-server.toml...")
	if err := sshc.WriteFile(ctx, path.Join(req.InstallDir, "hub.json"), hubCfgJSON, 0o600, true, req.SudoPassword); err != nil {
		return nil, err
	}
	if err := sshc.WriteFile(ctx, hubCfg.EasyTierConfigPath, []byte(serverTOML), 0o600, true, req.SudoPassword); err != nil {
		return nil, err
	}

	coreUnit := fmt.Sprintf(`[Unit]
Description=wgq-easytier EasyTier Core Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=%s -c %s --rpc-portal %s --rpc-portal-whitelist 127.0.0.1/32
Restart=always
RestartSec=3
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
`, hubCfg.EasyTierCoreBin, hubCfg.EasyTierConfigPath, hubCfg.EasyTierRPCPortal)

	hubUnit := fmt.Sprintf(`[Unit]
Description=wgq-easytier Account & Config Hub
After=network-online.target easytier-server.service
Wants=network-online.target

[Service]
Type=simple
ExecStart=%s hub serve --config %s
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
`, path.Join(binDir, "etdeck"), path.Join(req.InstallDir, "hub.json"))

	emit("安装并启动 systemd 服务 (easytier-server & easytier-hub)...")
	if err := sshc.WriteFile(ctx, "/etc/systemd/system/easytier-server.service", []byte(coreUnit), 0o644, true, req.SudoPassword); err != nil {
		return nil, err
	}
	if err := sshc.WriteFile(ctx, "/etc/systemd/system/easytier-hub.service", []byte(hubUnit), 0o644, true, req.SudoPassword); err != nil {
		return nil, err
	}

	fwCmd := fmt.Sprintf(`
set -e
systemctl daemon-reload
systemctl enable --now easytier-server.service
systemctl enable --now easytier-hub.service
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -qi "Status: active"; then
  ufw allow %d/tcp >/dev/null 2>&1 || true
  ufw allow %d/udp >/dev/null 2>&1 || true
  ufw allow %d/tcp >/dev/null 2>&1 || true
  ufw allow %d/tcp >/dev/null 2>&1 || true
elif command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld; then
  firewall-cmd --permanent --add-port=%d/tcp >/dev/null 2>&1 || true
  firewall-cmd --permanent --add-port=%d/udp >/dev/null 2>&1 || true
  firewall-cmd --permanent --add-port=%d/tcp >/dev/null 2>&1 || true
  firewall-cmd --permanent --add-port=%d/tcp >/dev/null 2>&1 || true
  firewall-cmd --reload >/dev/null 2>&1 || true
fi
`, req.RelayPort, req.RelayPort, req.WSPort, req.HubPort, req.RelayPort, req.RelayPort, req.WSPort, req.HubPort)

	res, err := sshc.RunSudo(ctx, fwCmd, req.SudoPassword)
	if err != nil {
		return nil, err
	}
	if !res.OK() {
		return nil, fmt.Errorf("启动远端服务失败: %s", res.Output())
	}

	// Wait for TLS fingerprint file generated by easytier-hub on startup
	var fp string
	for i := 0; i < 20; i++ {
		if raw, err := sshc.ReadFile(ctx, fpPath, true, req.SudoPassword); err == nil && strings.TrimSpace(raw) != "" {
			fp = hub.NormalizeFingerprint(raw)
			break
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(300 * time.Millisecond):
		}
	}
	if fp == "" {
		return nil, errors.New("easytier-hub 已启动但未生成 TLS 指纹，请检查目标机 journalctl -u easytier-hub")
	}

	hubURL := fmt.Sprintf("https://%s", net.JoinHostPort(req.Host, strconv.Itoa(req.HubPort)))
	emit(fmt.Sprintf("验活远端 Hub (%s)...", hubURL))
	hc := hub.NewClient(hubURL, "", fp)
	defer hc.Close()
	if _, err := hc.Health(ctx); err != nil {
		emit("警告: 客户端直连 Hub HTTPS 验活未通过（可能是云安全组尚未放行 Hub 端口）：" + err.Error())
	} else {
		emit("Hub HTTPS 连通性及 TLS 指纹校验通过")
	}

	out := &DeployResult{
		Host:               req.Host,
		HubURL:             hubURL,
		HubPort:            req.HubPort,
		HubCertFingerprint: fp,
		InstallDir:         req.InstallDir,
		NetworkName:        netName,
		NetworkCIDR:        req.NetworkCIDR,
		ServerIPv4:         req.ServerIPv4,
		Listeners:          listeners,
		EasyTierVersion:    etBins.Version,
		Logs:               logs,
	}

	if strings.TrimSpace(req.AdminUser) != "" && req.AdminPass != "" {
		emit(fmt.Sprintf("通过当前 SSH 通道注册初始管理员账号 %q ...", req.AdminUser))
		regRes, err := runRemoteRegister(ctx, sshc, req.Host, path.Join(binDir, "etdeck"), path.Join(req.InstallDir, "hub.json"), req.AdminUser, req.AdminPass, hub.RoleAdmin, "", "SSH 部署初始化管理员", req.SudoPassword)
		if err != nil {
			out.Logs = append(logs, fmt.Sprintf("[%s] 初始管理员注册失败: %v", time.Now().Format("15:04:05"), err))
			return out, fmt.Errorf("服务部署成功（Hub 指纹 %s），但初始管理员注册失败: %w", fp, err)
		}
		out.AdminUser = &regRes.User
		emit("初始管理员注册完成")
		out.Logs = logs
	}

	return out, nil
}

func resolveRemoteHubBinary(ctx context.Context, targetArch string) (string, func(), error) {
	noop := func() {}
	envKey := "ETDECK_REMOTE_BIN_" + strings.ToUpper(targetArch)
	if p := strings.TrimSpace(os.Getenv(envKey)); p != "" {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p, noop, nil
		}
	}
	if p, ok := easytier.FindBundledHubBinary("linux", targetArch); ok {
		return p, noop, nil
	}
	if exe, err := os.Executable(); err == nil {
		if runtime.GOOS == "linux" && runtime.GOARCH == targetArch {
			return exe, noop, nil
		}
		sibling := filepath.Join(filepath.Dir(exe), fmt.Sprintf("etdeck-linux-%s", targetArch))
		if st, err := os.Stat(sibling); err == nil && !st.IsDir() {
			return sibling, noop, nil
		}
	}
	if strings.TrimSpace(os.Getenv("ETDECK_ALLOW_CWD_BIN")) == "1" {
		distCand := filepath.Join("dist", fmt.Sprintf("etdeck-linux-%s", targetArch))
		if st, err := os.Stat(distCand); err == nil && st.Mode().IsRegular() {
			return distCand, noop, nil
		}
	}
	// Try cross-compiling on the fly if running from source tree with Go available
	if _, err := os.Stat("go.mod"); err == nil {
		if goBin, err := exec.LookPath("go"); err == nil {
			tmp := filepath.Join(os.TempDir(), fmt.Sprintf("etdeck-linux-%s-%d", targetArch, time.Now().UnixNano()))
			cmd := exec.CommandContext(ctx, goBin, "build", "-trimpath", "-ldflags=-s -w", "-o", tmp, "./cmd/etdeck")
			cmd.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS=linux", "GOARCH="+targetArch)
			if out, err := cmd.CombinedOutput(); err == nil {
				return tmp, func() { _ = os.Remove(tmp) }, nil
			} else {
				return "", noop, fmt.Errorf("交叉编译 linux/%s 失败: %s", targetArch, strings.TrimSpace(string(out)))
			}
		}
	}
	return "", noop, fmt.Errorf("插件中未内置适用于 linux/%s 的 etdeck 二进制，请先运行 ./scripts/build-all.sh 或设置 %s", targetArch, envKey)
}

func normalizeArch(m string) string {
	switch strings.ToLower(strings.TrimSpace(m)) {
	case "x86_64", "amd64":
		return "amd64"
	case "aarch64", "arm64":
		return "arm64"
	default:
		return ""
	}
}

func parseKV(s string) map[string]string {
	m := make(map[string]string)
	for _, line := range strings.Split(s, "\n") {
		if k, v, ok := strings.Cut(strings.TrimSpace(line), "="); ok {
			m[k] = v
		}
	}
	return m
}

func randSecret(n int) string {
	buf := make([]byte, n)
	_, _ = rand.Read(buf)
	return base64.RawURLEncoding.EncodeToString(buf)
}

func randSlug(n int) string {
	buf := make([]byte, n)
	_, _ = rand.Read(buf)
	s := strings.ToLower(base64.RawURLEncoding.EncodeToString(buf))
	s = strings.ReplaceAll(s, "-", "")
	s = strings.ReplaceAll(s, "_", "")
	return s
}
