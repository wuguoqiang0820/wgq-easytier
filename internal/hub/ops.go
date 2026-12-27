package hub

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"wgq-easytier/internal/easytier"
)

// EasyTierOps abstracts local systemd/file/RPC operations on the EasyTier server host
// so unit tests can mock them cleanly.
type EasyTierOps interface {
	ServiceStatus(ctx context.Context) (string, error)
	ServiceAction(ctx context.Context, action string) (string, error)
	ReadLogs(ctx context.Context, lines int) (string, error)
	ReadConfig() (string, error)
	WriteConfig(content string) error
	InspectTopology(ctx context.Context) easytier.MeshTopology
}

type localEasyTierOps struct {
	srv *Server
}

func (o *localEasyTierOps) ServiceStatus(ctx context.Context) (string, error) {
	cfg := o.srv.configSnapshot()
	cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, "systemctl", "is-active", cfg.EasyTierService)
	out, err := cmd.CombinedOutput()
	state := strings.TrimSpace(string(out))
	if state == "" && err != nil {
		return "unknown", err
	}
	return state, nil
}

func (o *localEasyTierOps) ServiceAction(ctx context.Context, action string) (string, error) {
	switch action {
	case "start", "stop", "restart":
	default:
		return "", fmt.Errorf("不支持的服务操作: %s", action)
	}
	cfg := o.srv.configSnapshot()
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, "systemctl", action, cfg.EasyTierService)
	var buf bytes.Buffer
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(buf.String())
		if msg == "" {
			msg = err.Error()
		}
		return msg, fmt.Errorf("systemctl %s %s 失败: %s", action, cfg.EasyTierService, msg)
	}
	st, _ := o.ServiceStatus(ctx)
	return st, nil
}

func (o *localEasyTierOps) ReadLogs(ctx context.Context, lines int) (string, error) {
	if lines <= 0 || lines > 1000 {
		lines = 120
	}
	cfg := o.srv.configSnapshot()
	cctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	cmd := exec.CommandContext(cctx, "journalctl", "-u", cfg.EasyTierService, "-n", strconv.Itoa(lines), "--no-pager")
	out, err := cmd.CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("读取日志失败: %w", err)
	}
	return string(out), nil
}

func (o *localEasyTierOps) ReadConfig() (string, error) {
	cfg := o.srv.configSnapshot()
	data, err := os.ReadFile(cfg.EasyTierConfigPath)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

func (o *localEasyTierOps) WriteConfig(content string) error {
	if err := easytier.ValidateServerTOML(content); err != nil {
		return err
	}
	cfg := o.srv.configSnapshot()
	if err := os.MkdirAll(filepath.Dir(cfg.EasyTierConfigPath), 0o755); err != nil {
		return err
	}
	tmp := cfg.EasyTierConfigPath + ".tmp"
	if err := os.WriteFile(tmp, []byte(content), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, cfg.EasyTierConfigPath)
}

func (o *localEasyTierOps) InspectTopology(ctx context.Context) easytier.MeshTopology {
	cfg := o.srv.configSnapshot()
	return easytier.InspectMesh(ctx, cfg.EasyTierCLIBin, cfg.EasyTierRPCPortal)
}
