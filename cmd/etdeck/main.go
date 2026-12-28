package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"wgq-easytier/internal/app"
	"wgq-easytier/internal/deploy"
	"wgq-easytier/internal/hub"
	"wgq-easytier/internal/sshx"
)

func main() {
	if len(os.Args) < 2 {
		printUsage()
		os.Exit(2)
	}
	var err error
	switch os.Args[1] {
	case "serve":
		err = cmdServe(os.Args[2:])
	case "hub":
		err = cmdHub(os.Args[2:])
	case "server":
		err = cmdServer(os.Args[2:])
	case "account":
		err = cmdAccount(os.Args[2:])
	case "mesh":
		err = cmdMesh(os.Args[2:])
	case "-h", "--help", "help":
		printUsage()
		return
	default:
		fmt.Fprintf(os.Stderr, "未知子命令: %s\n\n", os.Args[1])
		printUsage()
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "错误: %v\n", err)
		os.Exit(1)
	}
}

func printUsage() {
	fmt.Println(`wgq-easytier (etdeck) — EasyTier 远程 SSH 部署 + 独立账号控制面 + 共享内网客户端

用法:
  etdeck serve [--addr 127.0.0.1:18510] [--home ~/.etdeck] [--allow-remote]
      启动本地 Web 控制台与后台 EasyTier 内网同步服务

  etdeck hub serve --config /opt/wgq-easytier/hub.json
      在远程 Linux 服务器上运行独立账号与配置控制面 (HTTPS)
  etdeck hub register-admin --config /opt/wgq-easytier/hub.json --username <name> [--role admin|user] --password-stdin [--json]
      [仅限服务器本机/SSH调用] 注册管理员或普通账号

  etdeck server scan --host <ip> [--user root] [--password ... | --key-file ...]
  etdeck server deploy --host <ip> [--admin-user admin --admin-pass ...]
  etdeck server register-admin --host <ip> --username <admin> --account-password <pass>
  etdeck server uninstall --host <ip>

  etdeck account login --host <ip> [--port 18500] --username <u> [--password <p> | --password-stdin]
  etdeck account list
  etdeck account logout <server-id-or-host>

  etdeck mesh join [--no-tun] <server-id-or-host>
  etdeck mesh leave <server-id-or-host>
  etdeck mesh topology <server-id-or-host>`)
}

func isLoopbackListenAddr(addr string) bool {
	host, _, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err != nil {
		return false
	}
	host = strings.Trim(strings.ToLower(host), "[]")
	if host == "localhost" || host == "127.0.0.1" || host == "::1" {
		return true
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

func cmdServe(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	addr := fs.String("addr", "127.0.0.1:18510", "Web 控制台监听地址")
	home := fs.String("home", "", "本地状态目录 (默认 ~/.etdeck)")
	allowRemote := fs.Bool("allow-remote", false, "允许监听非本机地址（需配合 api.token 鉴权）")
	_ = fs.Parse(args)

	if !*allowRemote && !isLoopbackListenAddr(*addr) {
		return fmt.Errorf("安全策略限制：禁止在非本机地址 %q 上监听；如确需局域网监听请显式指定 --allow-remote", *addr)
	}

	a, err := app.New(*home)
	if err != nil {
		return err
	}
	defer a.Close()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	a.StartBackgroundSync()
	a.AutoJoinSavedMeshes(ctx)

	srv := &http.Server{
		Addr:              *addr,
		Handler:           newWebHandler(a, *allowRemote),
		ReadHeaderTimeout: 15 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      180 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}

	go func() {
		<-ctx.Done()
		shCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shCtx)
	}()

	fmt.Printf("[etdeck] Web 控制台已启动: http://%s (数据目录: %s)\n", *addr, a.Store.Home())
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func cmdHub(args []string) error {
	if len(args) < 1 {
		return errors.New("用法: etdeck hub <serve|register-admin>")
	}
	switch args[0] {
	case "serve":
		fs := flag.NewFlagSet("hub serve", flag.ExitOnError)
		cfgPath := fs.String("config", filepath.Join(hub.DefaultInstallDir, "hub.json"), "hub.json 路径")
		_ = fs.Parse(args[1:])

		cfg, err := hub.LoadConfig(*cfgPath)
		if err != nil {
			return fmt.Errorf("加载 %s 失败: %w", *cfgPath, err)
		}
		st, err := hub.OpenStore(cfg.DataDir)
		if err != nil {
			return fmt.Errorf("打开 Hub 账号库失败: %w", err)
		}
		cert, fp, err := hub.EnsureTLSCert(cfg.CertFile, cfg.KeyFile, cfg.PublicHost)
		if err != nil {
			return err
		}
		hubSrv := hub.NewServer(*cfg, *cfgPath, st)
		httpSrv := &http.Server{
			Addr:              cfg.ListenAddr,
			Handler:           hubSrv,
			ReadHeaderTimeout: 15 * time.Second,
			ReadTimeout:       30 * time.Second,
			WriteTimeout:      60 * time.Second,
			IdleTimeout:       120 * time.Second,
			MaxHeaderBytes:    64 << 10,
			TLSConfig: &tls.Config{
				MinVersion:   tls.VersionTLS12,
				Certificates: []tls.Certificate{cert},
			},
		}
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		go func() {
			<-ctx.Done()
			shCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = httpSrv.Shutdown(shCtx)
		}()

		ln, err := net.Listen("tcp", cfg.ListenAddr)
		if err != nil {
			return err
		}
		tlsLn := tls.NewListener(ln, httpSrv.TLSConfig)
		fmt.Printf("[easytier-hub] HTTPS 控制面已启动: https://%s (fingerprint=%s)\n", cfg.ListenAddr, fp)
		if err := httpSrv.Serve(tlsLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil

	case "register-admin":
		fs := flag.NewFlagSet("hub register-admin", flag.ExitOnError)
		cfgPath := fs.String("config", filepath.Join(hub.DefaultInstallDir, "hub.json"), "hub.json 路径")
		username := fs.String("username", "", "用户名")
		password := fs.String("password", "", "密码")
		passStdin := fs.Bool("password-stdin", false, "从标准输入读取密码")
		role := fs.String("role", hub.RoleAdmin, "角色: admin | user")
		ipv4 := fs.String("ipv4", "", "可选固定虚拟 IP (如 10.144.0.2/24)")
		note := fs.String("note", "", "备注")
		asJSON := fs.Bool("json", false, "JSON 格式输出")
		_ = fs.Parse(args[1:])

		pw := *password
		if *passStdin {
			sc := bufio.NewScanner(os.Stdin)
			if sc.Scan() {
				pw = strings.TrimRight(sc.Text(), "\r\n")
			}
			if err := sc.Err(); err != nil {
				return emitErr(*asJSON, fmt.Errorf("读取标准输入密码失败: %w", err))
			}
		}
		if strings.ContainsAny(pw, "\r\n") {
			return emitErr(*asJSON, errors.New("密码不能包含换行符"))
		}
		cfg, err := hub.LoadConfig(*cfgPath)
		if err != nil {
			return emitErr(*asJSON, err)
		}
		st, err := hub.OpenStore(cfg.DataDir)
		if err != nil {
			return emitErr(*asJSON, err)
		}
		user, err := st.RegisterViaSSH(*username, pw, *role, *ipv4, *note)
		if err != nil {
			return emitErr(*asJSON, err)
		}
		fp := ""
		if derived, fErr := hub.CertFingerprintFromFile(cfg.CertFile); fErr == nil {
			fp = derived
		} else if fpRaw, rErr := os.ReadFile(filepath.Join(filepath.Dir(cfg.CertFile), "tls.fingerprint")); rErr == nil {
			fp = hub.NormalizeFingerprint(string(fpRaw))
		} else if fpRaw, rErr := os.ReadFile(filepath.Join(cfg.DataDir, "tls.fingerprint")); rErr == nil {
			fp = hub.NormalizeFingerprint(string(fpRaw))
		}
		_, portStr, _ := net.SplitHostPort(cfg.ListenAddr)
		hubPort, _ := strconv.Atoi(portStr)
		if hubPort <= 0 {
			hubPort = hub.DefaultHubPort
		}
		return emitOK(*asJSON, map[string]any{
			"user":               user,
			"hubPort":            hubPort,
			"hubCertFingerprint": fp,
			"networkName":        cfg.NetworkName,
		})
	default:
		return fmt.Errorf("未知 hub 子命令: %s", args[0])
	}
}

func cmdServer(args []string) error {
	if len(args) < 1 {
		return errors.New("用法: etdeck server <scan|deploy|register-admin|uninstall>")
	}
	sub := args[0]
	fs := flag.NewFlagSet("server "+sub, flag.ExitOnError)
	home := fs.String("home", "", "本地状态目录")
	host := fs.String("host", "", "远程服务器地址")
	sshPort := fs.Int("ssh-port", 22, "SSH 端口")
	sshUser := fs.String("user", "root", "SSH 用户名")
	sshPass := fs.String("password", "", "SSH 密码")
	keyFile := fs.String("key-file", "", "SSH 私钥文件路径")
	keyPass := fs.String("key-pass", "", "SSH 私钥口令")
	sudoPass := fs.String("sudo-password", "", "sudo 密码")
	insecure := fs.Bool("insecure", false, "跳过 SSH known_hosts 校验")
	installDir := fs.String("install-dir", hub.DefaultInstallDir, "远端安装目录")
	asJSON := fs.Bool("json", false, "JSON 输出")

	hubPort := fs.Int("hub-port", hub.DefaultHubPort, "Hub HTTPS 端口")
	relayPort := fs.Int("relay-port", 11010, "EasyTier TCP/UDP 监听端口")
	wsPort := fs.Int("ws-port", 11011, "EasyTier WS 监听端口")
	netName := fs.String("network-name", "", "共享内网名称 (留空自动生成)")
	netCIDR := fs.String("network-cidr", "10.144.0.0/24", "共享内网网段")
	srvIPv4 := fs.String("server-ipv4", "10.144.0.1/24", "服务端网关虚拟 IP")
	adminUser := fs.String("admin-user", "", "顺带注册的初始管理员用户名")
	adminPass := fs.String("admin-pass", "", "顺带注册的初始管理员密码")
	force := fs.Bool("force", false, "覆盖已有部署")

	regUser := fs.String("username", "", "要注册的账号用户名")
	regPass := fs.String("account-password", "", "要注册的账号密码")
	regRole := fs.String("role", hub.RoleAdmin, "角色: admin | user")
	_ = fs.Parse(args[1:])

	var privKey string
	if *keyFile != "" {
		k, err := sshx.ReadKeyFile(*keyFile)
		if err != nil {
			return err
		}
		privKey = k
	}
	if *sshPass == "" {
		*sshPass = os.Getenv("ETDECK_SSH_PASSWORD")
	}
	if *sudoPass == "" {
		*sudoPass = os.Getenv("ETDECK_SUDO_PASSWORD")
	}
	if *adminPass == "" {
		*adminPass = os.Getenv("ETDECK_ADMIN_PASSWORD")
	}
	if *regPass == "" {
		*regPass = os.Getenv("ETDECK_ACCOUNT_PASSWORD")
	}
	sshParams := deploy.SSHParams{
		Host:          *host,
		SSHPort:       *sshPort,
		SSHUser:       *sshUser,
		SSHPassword:   *sshPass,
		SSHKey:        privKey,
		SSHKeyPass:    *keyPass,
		SudoPassword:  *sudoPass,
		SSHInsecure:   *insecure,
		UseLocalAgent: true,
	}

	a, err := app.New(*home)
	if err != nil {
		return err
	}
	defer a.Close()
	ctx := context.Background()

	switch sub {
	case "scan":
		res, err := deploy.ScanRemote(ctx, a.Store, sshParams, *installDir, *hubPort, *relayPort, *wsPort)
		if err != nil {
			return emitErr(*asJSON, err)
		}
		return emitOK(*asJSON, res)
	case "deploy":
		res, pub, err := a.DeployRemote(ctx, deploy.DeployRequest{
			SSHParams:   sshParams,
			InstallDir:  *installDir,
			HubPort:     *hubPort,
			RelayPort:   *relayPort,
			WSPort:      *wsPort,
			NetworkName: *netName,
			NetworkCIDR: *netCIDR,
			ServerIPv4:  *srvIPv4,
			AdminUser:   *adminUser,
			AdminPass:   *adminPass,
			Force:       *force,
		})
		if err != nil {
			return emitErr(*asJSON, err)
		}
		return emitOK(*asJSON, map[string]any{"deploy": res, "server": pub})
	case "register-admin":
		pw := *regPass
		if pw == "" {
			pw = *adminPass
		}
		res, pub, err := a.RegisterAdminViaSSH(ctx, deploy.SSHRegisterRequest{
			SSHParams:  sshParams,
			InstallDir: *installDir,
			Username:   *regUser,
			Password:   pw,
			Role:       *regRole,
		}, true)
		if err != nil {
			return emitErr(*asJSON, err)
		}
		return emitOK(*asJSON, map[string]any{"register": res, "server": pub})
	case "uninstall":
		msg, err := a.UninstallRemote(ctx, deploy.UninstallRequest{
			SSHParams:  sshParams,
			InstallDir: *installDir,
		})
		if err != nil {
			return emitErr(*asJSON, err)
		}
		return emitOK(*asJSON, map[string]any{"message": msg})
	default:
		return fmt.Errorf("未知 server 子命令: %s", sub)
	}
}

func cmdAccount(args []string) error {
	if len(args) < 1 {
		return errors.New("用法: etdeck account <login|list|logout>")
	}
	sub := args[0]
	fs := flag.NewFlagSet("account "+sub, flag.ExitOnError)
	home := fs.String("home", "", "本地状态目录")
	host := fs.String("host", "", "远程服务器地址")
	port := fs.Int("port", hub.DefaultHubPort, "Hub HTTPS 端口")
	username := fs.String("username", "", "独立 EasyTier 账号")
	password := fs.String("password", "", "密码（推荐改用 --password-stdin 或 ETDECK_PASSWORD 环境变量）")
	passStdin := fs.Bool("password-stdin", false, "从标准输入读取密码")
	asJSON := fs.Bool("json", false, "JSON 输出")
	_ = fs.Parse(args[1:])

	a, err := app.New(*home)
	if err != nil {
		return err
	}
	defer a.Close()
	ctx := context.Background()

	switch sub {
	case "login":
		pw := *password
		if *passStdin {
			sc := bufio.NewScanner(os.Stdin)
			if sc.Scan() {
				pw = strings.TrimRight(sc.Text(), "\r\n")
			}
			if err := sc.Err(); err != nil {
				return emitErr(*asJSON, fmt.Errorf("读取标准输入密码失败: %w", err))
			}
		} else if pw == "" {
			pw = os.Getenv("ETDECK_PASSWORD")
		}
		pub, prof, err := a.LoginServer(ctx, app.LoginRequest{
			Host:     *host,
			HubPort:  *port,
			Username: *username,
			Password: pw,
		})
		if err != nil {
			return emitErr(*asJSON, err)
		}
		return emitOK(*asJSON, map[string]any{"server": pub, "networkName": prof.NetworkName, "peers": prof.Peers})
	case "list":
		items, err := a.ListServers()
		if err != nil {
			return emitErr(*asJSON, err)
		}
		return emitOK(*asJSON, items)
	case "logout":
		if fs.NArg() < 1 {
			return errors.New("请指定服务器 ID 或地址")
		}
		if err := a.LogoutServer(ctx, fs.Arg(0)); err != nil {
			return emitErr(*asJSON, err)
		}
		return emitOK(*asJSON, map[string]any{"loggedOut": true})
	default:
		return fmt.Errorf("未知 account 子命令: %s", sub)
	}
}

func cmdMesh(args []string) error {
	if len(args) < 2 {
		return errors.New("用法: etdeck mesh <join|leave|topology> <server-id-or-host>")
	}
	sub := args[0]
	fs := flag.NewFlagSet("mesh "+sub, flag.ExitOnError)
	home := fs.String("home", "", "本地状态目录")
	noTun := fs.Bool("no-tun", false, "以无 TUN 模式启动（仅本次临时生效）")
	asJSON := fs.Bool("json", false, "JSON 输出")
	// Allow trailing flags after positional server target (e.g. `etdeck mesh join myhost --no-tun`).
	var reorderedFlags, positional []string
	rawArgs := args[1:]
	for i := 0; i < len(rawArgs); i++ {
		arg := rawArgs[i]
		if strings.HasPrefix(arg, "-") {
			reorderedFlags = append(reorderedFlags, arg)
			if (arg == "--home" || arg == "-home") && i+1 < len(rawArgs) {
				i++
				reorderedFlags = append(reorderedFlags, rawArgs[i])
			}
		} else {
			positional = append(positional, arg)
		}
	}
	_ = fs.Parse(append(reorderedFlags, positional...))
	if fs.NArg() < 1 {
		return errors.New("请指定服务器 ID 或地址")
	}
	target := fs.Arg(0)

	a, err := app.New(*home)
	if err != nil {
		return err
	}
	defer a.Close()
	ctx := context.Background()

	srv, err := a.Store.GetServer(target)
	if err != nil {
		return emitErr(*asJSON, err)
	}
	switch sub {
	case "join":
		st, prof, err := a.JoinMeshWithOptions(ctx, srv.ID, *noTun)
		if err != nil {
			return emitErr(*asJSON, err)
		}
		fmt.Printf("[mesh] 已加入共享内网 %s (PID=%d, RPC=%s)，按 Ctrl+C 退出...\n", prof.NetworkName, st.PID, st.RPCPortal)
		sigCtx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		a.StartBackgroundSync()
		<-sigCtx.Done()
		_ = a.StopMesh(srv.ID)
		return nil
	case "leave":
		_ = a.LeaveMesh(srv.ID)
		return emitOK(*asJSON, map[string]any{"left": true})
	case "topology":
		_, hc, err := a.HubClient(srv.ID)
		if err != nil {
			return emitErr(*asJSON, err)
		}
		topo, err := hc.MeshTopology(ctx)
		if err != nil {
			return emitErr(*asJSON, err)
		}
		return emitOK(*asJSON, topo)
	default:
		return fmt.Errorf("未知 mesh 子命令: %s", sub)
	}
}

func emitOK(asJSON bool, data any) error {
	b, _ := json.MarshalIndent(map[string]any{"ok": true, "data": data}, "", "  ")
	fmt.Println(string(b))
	return nil
}

func emitErr(asJSON bool, err error) error {
	if asJSON {
		b, _ := json.Marshal(map[string]any{"ok": false, "error": err.Error()})
		fmt.Println(string(b))
	}
	return err
}
