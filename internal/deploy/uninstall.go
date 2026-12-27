package deploy

import (
	"context"
	"fmt"
	"strings"

	"wgq-easytier/internal/hub"
	"wgq-easytier/internal/sshx"
	"wgq-easytier/internal/store"
)

type UninstallRequest struct {
	SSHParams
	InstallDir string `json:"installDir,omitempty"`
}

// UninstallRemote stops and removes easytier-hub and easytier-server from the remote Linux host.
// Intentionally SSH-only: the remote Hub HTTPS API exposes no uninstall endpoint.
func UninstallRemote(ctx context.Context, st *store.Store, req UninstallRequest) (string, error) {
	if err := req.SSHParams.normalize(); err != nil {
		return "", err
	}
	dir := strings.TrimSpace(req.InstallDir)
	if dir == "" {
		dir = hub.DefaultInstallDir
	}
	if dir == "/" || dir == "/opt" || dir == "/usr" || dir == "/etc" || dir == "/root" {
		return "", fmt.Errorf("拒绝删除危险路径: %s", dir)
	}

	sshc, err := dialSSH(ctx, st, req.SSHParams)
	if err != nil {
		return "", err
	}
	defer sshc.Close()

	cmd := fmt.Sprintf(`
set -e
systemctl disable --now easytier-hub.service 2>/dev/null || true
systemctl disable --now easytier-server.service 2>/dev/null || true
rm -f /etc/systemd/system/easytier-hub.service /etc/systemd/system/easytier-server.service
systemctl daemon-reload || true
rm -rf %s
echo "uninstalled"
`, sshx.ShellQuote(dir))

	res, err := sshc.RunSudo(ctx, cmd, req.SudoPassword)
	if err != nil {
		return "", err
	}
	if !res.OK() {
		return "", fmt.Errorf("SSH 卸载失败: %s", res.Output())
	}
	return fmt.Sprintf("已从 %s 卸载 easytier-server 与 easytier-hub，并清理目录 %s", req.Host, dir), nil
}
