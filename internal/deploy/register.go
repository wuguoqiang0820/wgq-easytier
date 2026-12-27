package deploy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"path/filepath"
	"strconv"
	"strings"

	"wgq-easytier/internal/hub"
	"wgq-easytier/internal/sshx"
	"wgq-easytier/internal/store"
)

type SSHRegisterRequest struct {
	SSHParams
	InstallDir   string `json:"installDir,omitempty"`
	Username     string `json:"username"`
	Password     string `json:"password"`
	Role         string `json:"role,omitempty"` // default "admin"; also allows "user" over SSH
	AssignedIPv4 string `json:"assignedIpv4,omitempty"`
	Note         string `json:"note,omitempty"`
}

type SSHRegisterResult struct {
	Host               string         `json:"host"`
	HubURL             string         `json:"hubUrl"`
	HubPort            int            `json:"hubPort"`
	HubCertFingerprint string         `json:"hubCertFingerprint,omitempty"`
	NetworkName        string         `json:"networkName,omitempty"`
	User               hub.PublicUser `json:"user"`
}

// RegisterAccountViaSSH connects to a deployed remote EasyTier Hub over SSH and
// registers an admin (or user) account directly on the server.
// This is the ONLY channel allowed to create admin accounts.
func RegisterAccountViaSSH(ctx context.Context, st *store.Store, req SSHRegisterRequest) (*SSHRegisterResult, error) {
	if err := req.SSHParams.normalize(); err != nil {
		return nil, err
	}
	req.Username = strings.TrimSpace(req.Username)
	if req.Username == "" {
		return nil, errors.New("用户名不能为空")
	}
	if len(req.Password) < 6 {
		return nil, errors.New("密码长度至少 6 位")
	}
	role := strings.ToLower(strings.TrimSpace(req.Role))
	if role == "" {
		role = hub.RoleAdmin
	}
	if role != hub.RoleAdmin && role != hub.RoleUser {
		return nil, errors.New("角色仅支持 admin 或 user")
	}

	sshc, err := dialSSH(ctx, st, req.SSHParams)
	if err != nil {
		return nil, err
	}
	defer sshc.Close()

	dir := strings.TrimSpace(req.InstallDir)
	if dir == "" {
		dir = hub.DefaultInstallDir
	}
	hubBin := filepath.Join(dir, "bin", "etdeck")
	hubCfg := filepath.Join(dir, "hub.json")

	checkCmd := fmt.Sprintf("[ -x %s ] && [ -f %s ]", sshx.ShellQuote(hubBin), sshx.ShellQuote(hubCfg))
	if res, err := sshc.RunSudo(ctx, checkCmd, req.SudoPassword); err != nil || !res.OK() {
		return nil, fmt.Errorf("未在目标机 %s 找到已部署的 wgq-easytier Hub，请先执行 SSH 部署", dir)
	}
	return runRemoteRegister(ctx, sshc, req.Host, hubBin, hubCfg, req.Username, req.Password, role, req.AssignedIPv4, req.Note, req.SudoPassword)
}

func runRemoteRegister(ctx context.Context, sshc *sshx.Client, host, hubBin, hubCfg, username, password, role, assignedIPv4, note, sudoPass string) (*SSHRegisterResult, error) {
	// Pass password through a root-only temp file removed immediately so it never enters argv or ps output.
	isRoot, err := sshc.IsRoot(ctx)
	if err != nil {
		return nil, err
	}

	args := []string{
		sshx.ShellQuote(hubBin),
		"hub", "register-admin",
		"--config", sshx.ShellQuote(hubCfg),
		"--username", sshx.ShellQuote(username),
		"--role", sshx.ShellQuote(role),
		"--password-stdin",
		"--json",
	}
	if strings.TrimSpace(assignedIPv4) != "" {
		args = append(args, "--ipv4", sshx.ShellQuote(strings.TrimSpace(assignedIPv4)))
	}
	if strings.TrimSpace(note) != "" {
		args = append(args, "--note", sshx.ShellQuote(strings.TrimSpace(note)))
	}

	var res sshx.Result
	if isRoot {
		res, err = sshc.RunInput(ctx, strings.Join(args, " "), password+"\n")
	} else {
		// Upload password to a 0600 tmp file, feed stdin via sudo, and shred/delete immediately
		tmpPass := fmt.Sprintf("/tmp/.etdeck-reg-%d", len(username)+len(host))
		if werr := sshc.WriteFile(ctx, tmpPass, []byte(password+"\n"), 0o600, false, ""); werr != nil {
			return nil, werr
		}
		defer func() { _, _ = sshc.Run(context.Background(), "rm -f "+sshx.ShellQuote(tmpPass)) }()
		cmd := fmt.Sprintf("%s < %s", strings.Join(args, " "), sshx.ShellQuote(tmpPass))
		res, err = sshc.RunSudo(ctx, cmd, sudoPass)
	}
	if err != nil {
		return nil, err
	}
	if !res.OK() {
		return nil, fmt.Errorf("远端注册账号失败: %s", res.Output())
	}

	var parsed struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
		Data  struct {
			User               hub.PublicUser `json:"user"`
			HubPort            int            `json:"hubPort"`
			HubCertFingerprint string         `json:"hubCertFingerprint"`
			NetworkName        string         `json:"networkName"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(res.Stdout)), &parsed); err != nil {
		return nil, fmt.Errorf("解析远端注册输出失败: %w (stdout=%s)", err, strings.TrimSpace(res.Stdout))
	}
	if !parsed.OK {
		return nil, errors.New(parsed.Error)
	}
	port := parsed.Data.HubPort
	if port <= 0 {
		port = hub.DefaultHubPort
	}
	return &SSHRegisterResult{
		Host:               host,
		HubURL:             fmt.Sprintf("https://%s", net.JoinHostPort(host, strconv.Itoa(port))),
		HubPort:            port,
		HubCertFingerprint: hub.NormalizeFingerprint(parsed.Data.HubCertFingerprint),
		NetworkName:        parsed.Data.NetworkName,
		User:               parsed.Data.User,
	}, nil
}
