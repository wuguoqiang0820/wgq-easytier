// Package sshx wraps SSH/SFTP for remote EasyTier deployment and SSH-only admin registration.
package sshx

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/agent"
	"golang.org/x/crypto/ssh/knownhosts"

	"wgq-easytier/internal/flock"
)

type Target struct {
	Host           string
	Port           int
	User           string
	Password       string
	PrivateKey     string
	KeyPassphrase  string
	Timeout        time.Duration
	Insecure       bool
	KnownHostsPath string
}

func (t Target) addr() string {
	port := t.Port
	if port == 0 {
		port = 22
	}
	return net.JoinHostPort(t.Host, fmt.Sprint(port))
}

func (t Target) user() string {
	if t.User == "" {
		return "root"
	}
	return t.User
}

type Client struct {
	ssh        *ssh.Client
	sftp       *sftp.Client
	mu         sync.Mutex
	root       *bool
	sudoNoPass *bool
}

type Result struct {
	ExitCode int
	Stdout   string
	Stderr   string
}

func (r Result) Output() string {
	out := strings.TrimSpace(r.Stdout)
	errOut := strings.TrimSpace(r.Stderr)
	if out == "" {
		return errOut
	}
	if errOut == "" {
		return out
	}
	return out + "\n" + errOut
}

func (r Result) OK() bool { return r.ExitCode == 0 }

// Dial opens an SSH connection using explicit private key, password, or ssh-agent/default keys.
func Dial(ctx context.Context, t Target) (*Client, error) {
	if t.Host == "" {
		return nil, errors.New("ssh: 必须提供服务器地址 (host)")
	}
	if t.Timeout == 0 {
		t.Timeout = 15 * time.Second
	}

	auths, closeAgent, err := buildAuths(t)
	if err != nil {
		return nil, err
	}
	defer closeAgent()
	if len(auths) == 0 {
		return nil, errors.New("ssh: 未提供可用的认证方式（请输入密码、私钥或启用 ssh-agent）")
	}

	cfg := &ssh.ClientConfig{
		User:            t.user(),
		Auth:            auths,
		HostKeyCallback: hostKeyCallback(t),
		Timeout:         t.Timeout,
	}

	type dialResult struct {
		c   *ssh.Client
		err error
	}
	ch := make(chan dialResult, 1)
	go func() {
		c, err := ssh.Dial("tcp", t.addr(), cfg)
		ch <- dialResult{c, err}
	}()
	select {
	case <-ctx.Done():
		go func() {
			res := <-ch
			if res.c != nil {
				_ = res.c.Close()
			}
		}()
		return nil, ctx.Err()
	case res := <-ch:
		if res.err != nil {
			return nil, friendlyDialError(res.err, t)
		}
		return &Client{ssh: res.c}, nil
	}
}

func friendlyDialError(err error, t Target) error {
	msg := err.Error()
	switch {
	case strings.Contains(msg, "unable to authenticate"):
		return fmt.Errorf("SSH 认证失败 (%s@%s)：%s", t.user(), t.addr(), authFailureReason(msg, t))
	case strings.Contains(strings.ToLower(msg), "too many authentication"):
		return fmt.Errorf("SSH 认证次数超限 (%s@%s)：请改用指定私钥或密码登录", t.user(), t.addr())
	case strings.Contains(msg, "connection refused"):
		return fmt.Errorf("SSH 连接被拒绝 (%s)：端口未开放或 sshd 未运行", t.addr())
	case strings.Contains(msg, "i/o timeout"), strings.Contains(msg, "connection timed out"):
		return fmt.Errorf("SSH 连接超时 (%s)：请检查网络、防火墙或安全组", t.addr())
	case strings.Contains(msg, "knownhosts: key mismatch"), strings.Contains(msg, "remote host identification has changed"):
		return fmt.Errorf("SSH 主机密钥已变化 (%s)，存在中间人风险；确认无误后可清理 %s 对应条目或显式启用 insecure", t.addr(), t.KnownHostsPath)
	}
	return fmt.Errorf("SSH 连接失败 (%s): %w", t.addr(), err)
}

func authFailureReason(msg string, t Target) string {
	tried := msg
	if i := strings.Index(msg, "attempted methods"); i >= 0 {
		tried = msg[i+len("attempted methods"):]
	}
	triedKey := strings.Contains(tried, "publickey")
	triedPassword := strings.Contains(tried, "password") || strings.Contains(tried, "keyboard-interactive")
	key, hasKey := "", t.PrivateKey != ""
	if hasKey {
		if signer, err := ParseKey(t.PrivateKey, t.KeyPassphrase); err == nil {
			key = ssh.FingerprintSHA256(signer.PublicKey())
		}
	}
	switch {
	case hasKey && t.Password != "":
		if triedKey && triedPassword {
			return fmt.Sprintf("私钥（%s）和密码均被目标机拒绝", key)
		}
		if triedKey {
			return fmt.Sprintf("私钥（%s）被拒绝，且服务器不支持密码登录", key)
		}
		return "密码被拒绝，且服务器不支持私钥登录"
	case hasKey:
		if !triedKey {
			return "目标机未开启公钥登录"
		}
		return fmt.Sprintf("目标机拒绝了私钥（%s），请核对 ~/.ssh/authorized_keys", key)
	case t.Password != "":
		if !triedPassword {
			return "目标机不接受密码登录，请改用私钥"
		}
		return "用户名或密码错误"
	default:
		return "本机 ssh-agent 与默认密钥均未被认可，请提供私钥或密码"
	}
}

func buildAuths(t Target) (auths []ssh.AuthMethod, closeAgent func(), err error) {
	closeAgent = func() {}
	if t.PrivateKey != "" {
		signer, err := ParseKey(t.PrivateKey, t.KeyPassphrase)
		if err != nil {
			return nil, nil, err
		}
		auths = append(auths, ssh.PublicKeys(signer))
	}
	if t.Password != "" {
		auths = append(auths, ssh.Password(t.Password), ssh.KeyboardInteractive(func(_, _ string, questions []string, _ []bool) ([]string, error) {
			answers := make([]string, len(questions))
			for i := range answers {
				answers[i] = t.Password
			}
			return answers, nil
		}))
	}
	if t.PrivateKey == "" {
		if sock := os.Getenv("SSH_AUTH_SOCK"); sock != "" {
			if conn, dialErr := net.Dial("unix", sock); dialErr == nil {
				closeAgent = func() { _ = conn.Close() }
				if signers, signErr := agent.NewClient(conn).Signers(); signErr == nil && len(signers) > 0 {
					auths = append(auths, ssh.PublicKeysCallback(func() ([]ssh.Signer, error) {
						return signers, nil
					}))
				}
			}
		}
		home, _ := os.UserHomeDir()
		for _, name := range []string{"id_ed25519", "id_ecdsa", "id_rsa"} {
			data, err := os.ReadFile(filepath.Join(home, ".ssh", name))
			if err != nil {
				continue
			}
			signer, err := ssh.ParsePrivateKey(data)
			if err != nil {
				continue
			}
			auths = append(auths, ssh.PublicKeys(signer))
		}
	}
	return auths, closeAgent, nil
}

func hostKeyCallback(t Target) ssh.HostKeyCallback {
	if t.Insecure {
		return ssh.InsecureIgnoreHostKey()
	}
	path := t.KnownHostsPath
	return func(hostname string, remote net.Addr, key ssh.PublicKey) error {
		if path == "" {
			return nil
		}
		verify := func() error {
			cb, err := knownhosts.New(path)
			if err != nil {
				var pathErr *os.PathError
				if errors.As(err, &pathErr) || strings.Contains(err.Error(), "no entries") {
					return nil
				}
				return err
			}
			err = cb(hostname, remote, key)
			if err == nil {
				return nil
			}
			var ke *knownhosts.KeyError
			if errors.As(err, &ke) && len(ke.Want) == 0 {
				return nil
			}
			return err
		}
		if err := verify(); err != nil {
			return err
		}
		return appendKnownHost(path, hostname, key)
	}
}

func appendKnownHost(path, hostname string, key ssh.PublicKey) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	unlock, err := flock.OpenAndLock(path+".lock", true)
	if err != nil {
		return err
	}
	defer unlock()

	line := knownhosts.Line([]string{hostname}, key)
	existing, _ := os.ReadFile(path)
	for _, l := range strings.Split(string(existing), "\n") {
		trimmed := strings.TrimSpace(l)
		if trimmed == line || strings.HasPrefix(trimmed, hostname+" ") {
			return nil
		}
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.WriteString(line + "\n")
	return err
}

func (c *Client) Close() error {
	if c.sftp != nil {
		_ = c.sftp.Close()
	}
	if c.ssh != nil {
		return c.ssh.Close()
	}
	return nil
}

func (c *Client) Run(ctx context.Context, cmd string) (Result, error) {
	return c.RunInput(ctx, cmd, "")
}

func (c *Client) RunInput(ctx context.Context, cmd, stdin string) (Result, error) {
	session, err := c.ssh.NewSession()
	if err != nil {
		return Result{}, err
	}
	defer session.Close()

	var stdout, stderr bytes.Buffer
	session.Stdout = &stdout
	session.Stderr = &stderr
	session.Stdin = strings.NewReader(stdin)

	done := make(chan error, 1)
	go func() { done <- session.Run(cmd) }()

	select {
	case <-ctx.Done():
		_ = session.Signal(ssh.SIGKILL)
		_ = session.Close()
		return Result{}, ctx.Err()
	case err = <-done:
	}

	res := Result{Stdout: stdout.String(), Stderr: stderr.String()}
	if err == nil {
		return res, nil
	}
	var exitErr *ssh.ExitError
	if errors.As(err, &exitErr) {
		res.ExitCode = exitErr.ExitStatus()
		return res, nil
	}
	return res, err
}

func (c *Client) IsRoot(ctx context.Context) (bool, error) {
	c.mu.Lock()
	if c.root != nil {
		v := *c.root
		c.mu.Unlock()
		return v, nil
	}
	c.mu.Unlock()
	res, err := c.Run(ctx, "id -u")
	if err != nil {
		return false, err
	}
	isRoot := strings.TrimSpace(res.Stdout) == "0"
	c.mu.Lock()
	c.root = &isRoot
	c.mu.Unlock()
	return isRoot, nil
}

var (
	ErrSudoPasswordRequired = errors.New("目标机 sudo 需要密码：非 root 用户请提供 sudo 密码")
	ErrSudoDenied           = errors.New("sudo 密码错误或该用户无 sudo 权限")
)

func (c *Client) RunSudo(ctx context.Context, cmd, password string) (Result, error) {
	isRoot, err := c.IsRoot(ctx)
	if err != nil {
		return Result{}, err
	}
	if isRoot {
		return c.Run(ctx, "bash -lc "+ShellQuote(cmd))
	}

	c.mu.Lock()
	noPass := c.sudoNoPass
	c.mu.Unlock()
	if noPass == nil {
		res, err := c.Run(ctx, "sudo -n true")
		if err != nil {
			return Result{}, err
		}
		v := res.OK()
		c.mu.Lock()
		c.sudoNoPass = &v
		c.mu.Unlock()
		noPass = &v
	}

	if *noPass {
		return c.Run(ctx, "sudo -n -- bash -lc "+ShellQuote(cmd))
	}
	if password == "" {
		return Result{}, ErrSudoPasswordRequired
	}
	res, err := c.RunInput(ctx, "sudo -S -p '' -- bash -lc "+ShellQuote(cmd), password+"\n")
	if err != nil {
		return res, err
	}
	if !res.OK() && LooksLikeSudoAuthError(res.Stderr) {
		return res, ErrSudoDenied
	}
	return res, nil
}

func LooksLikeSudoAuthError(stderr string) bool {
	s := strings.ToLower(stderr)
	return strings.Contains(s, "incorrect password") ||
		strings.Contains(s, "sorry, try again") ||
		strings.Contains(s, "not in the sudoers") ||
		strings.Contains(s, "a password is required")
}

func (c *Client) ensureSFTP() error {
	if c.sftp != nil {
		return nil
	}
	sc, err := sftp.NewClient(c.ssh)
	if err != nil {
		return err
	}
	c.sftp = sc
	return nil
}

// WriteFile uploads content via SFTP and installs it to remotePath with mode.
func (c *Client) WriteFile(ctx context.Context, remotePath string, content []byte, mode os.FileMode, sudo bool, sudoPass string) error {
	if err := c.ensureSFTP(); err != nil {
		return err
	}
	if !sudo {
		_ = c.sftp.MkdirAll(filepath.Dir(remotePath))
		f, err := c.sftp.OpenFile(remotePath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY)
		if err != nil {
			return err
		}
		if err := f.Chmod(0o600); err != nil {
			f.Close()
			return err
		}
		if _, err := f.Write(content); err != nil {
			f.Close()
			return err
		}
		if err := f.Close(); err != nil {
			return err
		}
		return c.sftp.Chmod(remotePath, mode)
	}

	tmp := fmt.Sprintf("/tmp/etdeck-%d-%s", time.Now().UnixNano(), filepath.Base(remotePath))
	f, err := c.sftp.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY)
	if err != nil {
		return err
	}
	if err := f.Chmod(0o600); err != nil {
		f.Close()
		return err
	}
	if _, err := f.Write(content); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	defer func() {
		_, _ = c.Run(context.Background(), "rm -f "+ShellQuote(tmp))
	}()
	cmd := fmt.Sprintf("mkdir -p %s && install -m %04o %s %s",
		ShellQuote(filepath.Dir(remotePath)), mode.Perm(), ShellQuote(tmp), ShellQuote(remotePath))
	res, err := c.RunSudo(ctx, cmd, sudoPass)
	if err != nil {
		return err
	}
	if !res.OK() {
		return fmt.Errorf("install %s failed: %s", remotePath, res.Output())
	}
	return nil
}

// UploadFile streams a local file via SFTP and installs it to remotePath with sudo.
func (c *Client) UploadFile(ctx context.Context, localPath, remotePath string, mode os.FileMode, sudoPass string) error {
	if err := c.ensureSFTP(); err != nil {
		return err
	}
	src, err := os.Open(localPath)
	if err != nil {
		return err
	}
	defer src.Close()

	tmp := fmt.Sprintf("/tmp/etdeck-%d-%s", time.Now().UnixNano(), filepath.Base(remotePath))
	dst, err := c.sftp.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY)
	if err != nil {
		return err
	}
	if err := dst.Chmod(0o600); err != nil {
		dst.Close()
		return err
	}
	if _, err := io.Copy(dst, src); err != nil {
		dst.Close()
		return err
	}
	if err := dst.Close(); err != nil {
		return err
	}
	defer func() {
		_, _ = c.Run(context.Background(), "rm -f "+ShellQuote(tmp))
	}()
	cmd := fmt.Sprintf("mkdir -p %s && install -m %04o %s %s",
		ShellQuote(filepath.Dir(remotePath)), mode.Perm(), ShellQuote(tmp), ShellQuote(remotePath))
	res, err := c.RunSudo(ctx, cmd, sudoPass)
	if err != nil {
		return err
	}
	if !res.OK() {
		return fmt.Errorf("install %s failed: %s", remotePath, res.Output())
	}
	return nil
}

func (c *Client) ReadFile(ctx context.Context, remotePath string, sudo bool, sudoPass string) (string, error) {
	if sudo {
		res, err := c.RunSudo(ctx, "cat "+ShellQuote(remotePath), sudoPass)
		if err != nil {
			return "", err
		}
		if !res.OK() {
			return "", fmt.Errorf("%s", res.Output())
		}
		return res.Stdout, nil
	}
	if err := c.ensureSFTP(); err != nil {
		return "", err
	}
	f, err := c.sftp.Open(remotePath)
	if err != nil {
		return "", err
	}
	defer f.Close()
	data, err := io.ReadAll(f)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

func ShellQuote(s string) string {
	if s == "" {
		return "''"
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
