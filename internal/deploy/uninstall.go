package deploy

import (
	"context"
	"fmt"
	"strings"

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
	dir, err := ValidateRemoteInstallDir(req.InstallDir)
	if err != nil {
		return "", fmt.Errorf("拒绝删除不安全的安装路径: %w", err)
	}
	for _, forbiddenPrefix := range []string{"/bin", "/boot", "/dev", "/etc", "/lib", "/lib64", "/proc", "/root", "/run", "/sbin", "/sys", "/usr"} {
		if dir == forbiddenPrefix || strings.HasPrefix(dir, forbiddenPrefix+"/") {
			return "", fmt.Errorf("拒绝删除系统目录路径: %s", dir)
		}
	}

	sshc, err := dialSSH(ctx, st, req.SSHParams)
	if err != nil {
		return "", err
	}
	defer sshc.Close()

	// Verify target directory is a real directory (not symlink) containing wgq-easytier markers before rm -rf.
	quotedDir := sshx.ShellQuote(dir)
	cmd := fmt.Sprintf(`
set -e
systemctl disable --now easytier-hub.service 2>/dev/null || true
systemctl disable --now easytier-server.service 2>/dev/null || true
rm -f /etc/systemd/system/easytier-hub.service /etc/systemd/system/easytier-server.service
systemctl daemon-reload || true
if [ -e %s ]; then
  if [ -L %s ] || [ ! -d %s ]; then
    echo "refusing to remove non-directory or symlink: %s" >&2
    exit 1
  fi
  if [ -f %s/hub.json ] || [ -f %s/easytier-server.toml ] || [ -x %s/bin/etdeck ]; then
    rm -rf -- %s
  else
    echo "refusing to remove directory without wgq-easytier installation markers: %s" >&2
    exit 1
  fi
fi
echo "uninstalled"
`, quotedDir, quotedDir, quotedDir, dir, quotedDir, quotedDir, quotedDir, quotedDir, dir)

	res, err := sshc.RunSudo(ctx, cmd, req.SudoPassword)
	if err != nil {
		return "", err
	}
	if !res.OK() {
		return "", fmt.Errorf("SSH 卸载失败: %s", res.Output())
	}
	return fmt.Sprintf("已从 %s 卸载 easytier-server 与 easytier-hub，并清理目录 %s", req.Host, dir), nil
}
