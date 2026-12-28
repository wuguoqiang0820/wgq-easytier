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
	"path"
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
	Host            string
	Port            int
	User            string
	Password        string
	PrivateKey      string
	KeyPassphrase   string
	Timeout         time.Duration
	Insecure        bool
	AllowLocalAgent bool
	KnownHostsPath  string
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

	dialCtx := ctx
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		dialCtx, cancel = context.WithTimeout(ctx, t.Timeout)
		defer cancel()
	}

	rawConn, err := (&net.Dialer{Timeout: t.Timeout}).DialContext(dialCtx, "tcp", t.addr())
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, friendlyDialError(err, t)
	}
	if dl, ok := dialCtx.Deadline(); ok {
		_ = rawConn.SetDeadline(dl)
	}
	stopCancel := context.AfterFunc(dialCtx, func() {
		_ = rawConn.Close()
	})
	cc, chans, reqs, err := ssh.NewClientConn(rawConn, t.addr(), cfg)
	stopCancel()
	if err != nil {
		_ = rawConn.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, friendlyDialError(err, t)
	}
	_ = rawConn.SetDeadline(time.Time{})
	return &Client{ssh: ssh.NewClient(cc, chans, reqs)}, nil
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
	// Only fall back to local ssh-agent / ~/.ssh/id_* when neither explicit PrivateKey
	// nor explicit Password is provided AND caller explicitly opted into local agent auth.
	if t.PrivateKey == "" && t.Password == "" && t.AllowLocalAgent {
		seenFP := make(map[string]bool)
		if sock := os.Getenv("SSH_AUTH_SOCK"); sock != "" {
			if conn, dialErr := net.Dial("unix", sock); dialErr == nil {
				closeAgent = func() { _ = conn.Close() }
				if signers, signErr := agent.NewClient(conn).Signers(); signErr == nil && len(signers) > 0 {
					dedup := make([]ssh.Signer, 0, len(signers))
					for _, s := range signers {
						fp := ssh.FingerprintSHA256(s.PublicKey())
						if !seenFP[fp] {
							seenFP[fp] = true
							dedup = append(dedup, s)
						}
					}
					if len(dedup) > 0 {
						auths = append(auths, ssh.PublicKeysCallback(func() ([]ssh.Signer, error) {
							return dedup, nil
						}))
					}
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
			fp := ssh.FingerprintSHA256(signer.PublicKey())
			if seenFP[fp] {
				continue
			}
			seenFP[fp] = true
			auths = append(auths, ssh.PublicKeys(signer))
		}
	}
	return auths, closeAgent, nil
}

func hostKeyCallback(t Target) ssh.HostKeyCallback {
	if t.Insecure {
		return ssh.InsecureIgnoreHostKey()
	}
	khPath := strings.TrimSpace(t.KnownHostsPath)
	return func(hostname string, remote net.Addr, key ssh.PublicKey) error {
		if khPath == "" {
			return errors.New("ssh: 未配置 known_hosts 路径且未开启 insecure，拒绝跳过主机密钥校验")
		}
		if err := os.MkdirAll(filepath.Dir(khPath), 0o700); err != nil {
			return err
		}
		unlock, err := flock.OpenAndLock(khPath+".lock", true)
		if err != nil {
			return err
		}
		defer unlock()

		needAppend := false
		if _, statErr := os.Stat(khPath); errors.Is(statErr, os.ErrNotExist) {
			needAppend = true
		} else if statErr != nil {
			return statErr
		} else {
			cb, cbErr := knownhosts.New(khPath)
			if cbErr != nil {
				return fmt.Errorf("加载 known_hosts 失败: %w", cbErr)
			}
			if vErr := cb(hostname, remote, key); vErr != nil {
				var ke *knownhosts.KeyError
				if errors.As(vErr, &ke) && len(ke.Want) == 0 {
					needAppend = true
				} else {
					return vErr
				}
			}
		}
		if !needAppend {
			return nil
		}
		return appendKnownHostLocked(khPath, hostname, key)
	}
}

func appendKnownHostLocked(khPath, hostname string, key ssh.PublicKey) error {
	normHost := knownhosts.Normalize(hostname)
	line := knownhosts.Line([]string{normHost}, key)
	existing, _ := os.ReadFile(khPath)
	for _, l := range strings.Split(string(existing), "\n") {
		trimmed := strings.TrimSpace(l)
		if trimmed == line || strings.HasPrefix(trimmed, normHost+" ") {
			return nil
		}
	}
	f, err := os.OpenFile(khPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.WriteString(line + "\n"); err != nil {
		return err
	}
	return f.Sync()
}

func (c *Client) Close() error {
	c.mu.Lock()
	sc := c.sftp
	c.sftp = nil
	c.mu.Unlock()
	if sc != nil {
		_ = sc.Close()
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
		return c.Run(ctx, "LC_ALL=C bash -c "+ShellQuote(cmd))
	}

	c.mu.Lock()
	noPass := c.sudoNoPass
	c.mu.Unlock()
	if noPass == nil {
		res, err := c.Run(ctx, "LC_ALL=C sudo -n true")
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
		res, err := c.Run(ctx, "LC_ALL=C sudo -n -- bash -c "+ShellQuote(cmd))
		if err == nil && !res.OK() && LooksLikeSudoAuthError(res.Stderr) {
			// Cached sudo timestamp expired; fall back to password prompt if provided.
			f := false
			c.mu.Lock()
			c.sudoNoPass = &f
			c.mu.Unlock()
			if password == "" {
				return res, ErrSudoPasswordRequired
			}
		} else {
			return res, err
		}
	}
	if password == "" {
		return Result{}, ErrSudoPasswordRequired
	}
	res, err := c.RunInput(ctx, "LC_ALL=C sudo -S -p '' -- bash -c "+ShellQuote(cmd), password+"\n")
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
		strings.Contains(s, "a password is required") ||
		strings.Contains(s, "authentication failure")
}

func (c *Client) ensureSFTP() (*sftp.Client, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.sftp != nil {
		return c.sftp, nil
	}
	sc, err := sftp.NewClient(c.ssh)
	if err != nil {
		return nil, err
	}
	c.sftp = sc
	return sc, nil
}

// createPrivateTempFile atomically creates a 0600 file inside /tmp using umask 077 + mktemp
// so there is zero world-readable window before writing secrets.
func (c *Client) createPrivateTempFile(ctx context.Context) (string, func(), error) {
	res, err := c.Run(ctx, "umask 077 && mktemp /tmp/.etdeck-XXXXXXXXXXXX")
	if err != nil {
		return "", func() {}, err
	}
	if !res.OK() {
		return "", func() {}, fmt.Errorf("创建远端临时文件失败: %s", res.Output())
	}
	tmp := strings.TrimSpace(res.Stdout)
	if !strings.HasPrefix(tmp, "/tmp/.etdeck-") || strings.ContainsAny(tmp, " \t\r\n") {
		return "", func() {}, fmt.Errorf("远端 mktemp 返回异常路径: %q", tmp)
	}
	cleanup := func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = c.Run(cleanCtx, "rm -f "+ShellQuote(tmp))
	}
	return tmp, cleanup, nil
}

// WriteTempSecret writes sensitive bytes to an atomically 0600 remote temp file
// and returns its path plus a cleanup function that removes it with a bounded timeout.
func (c *Client) WriteTempSecret(ctx context.Context, content []byte) (string, func(), error) {
	if err := ctx.Err(); err != nil {
		return "", func() {}, err
	}
	sc, err := c.ensureSFTP()
	if err != nil {
		return "", func() {}, err
	}
	tmp, cleanup, err := c.createPrivateTempFile(ctx)
	if err != nil {
		return "", func() {}, err
	}
	f, err := sc.OpenFile(tmp, os.O_WRONLY|os.O_TRUNC)
	if err != nil {
		cleanup()
		return "", func() {}, err
	}
	if _, err := f.Write(content); err != nil {
		_ = f.Close()
		cleanup()
		return "", func() {}, err
	}
	if err := f.Close(); err != nil {
		cleanup()
		return "", func() {}, err
	}
	return tmp, cleanup, nil
}

// WriteFile uploads content via SFTP and installs it to remotePath with mode.
func (c *Client) WriteFile(ctx context.Context, remotePath string, content []byte, mode os.FileMode, sudo bool, sudoPass string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	sc, err := c.ensureSFTP()
	if err != nil {
		return err
	}
	remoteDir := path.Dir(remotePath)
	if !sudo {
		tmp, cleanup, err := c.WriteTempSecret(ctx, content)
		if err != nil {
			return err
		}
		defer cleanup()
		if err := sc.MkdirAll(remoteDir); err != nil {
			return err
		}
		cmd := fmt.Sprintf("install -m %04o %s %s", mode.Perm(), ShellQuote(tmp), ShellQuote(remotePath))
		res, err := c.Run(ctx, "LC_ALL=C bash -c "+ShellQuote(cmd))
		if err != nil {
			return err
		}
		if !res.OK() {
			return fmt.Errorf("install %s failed: %s", remotePath, res.Output())
		}
		return nil
	}

	tmp, cleanup, err := c.WriteTempSecret(ctx, content)
	if err != nil {
		return err
	}
	defer cleanup()
	cmd := fmt.Sprintf("mkdir -p %s && install -m %04o %s %s",
		ShellQuote(remoteDir), mode.Perm(), ShellQuote(tmp), ShellQuote(remotePath))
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
	if err := ctx.Err(); err != nil {
		return err
	}
	sc, err := c.ensureSFTP()
	if err != nil {
		return err
	}
	src, err := os.Open(localPath)
	if err != nil {
		return err
	}
	defer src.Close()

	tmp, cleanup, err := c.createPrivateTempFile(ctx)
	if err != nil {
		return err
	}
	defer cleanup()

	dst, err := sc.OpenFile(tmp, os.O_WRONLY|os.O_TRUNC)
	if err != nil {
		return err
	}
	if _, err := io.Copy(dst, src); err != nil {
		_ = dst.Close()
		return err
	}
	if err := dst.Close(); err != nil {
		return err
	}
	cmd := fmt.Sprintf("mkdir -p %s && install -m %04o %s %s",
		ShellQuote(path.Dir(remotePath)), mode.Perm(), ShellQuote(tmp), ShellQuote(remotePath))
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
	if err := ctx.Err(); err != nil {
		return "", err
	}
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
	sc, err := c.ensureSFTP()
	if err != nil {
		return "", err
	}
	f, err := sc.Open(remotePath)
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
