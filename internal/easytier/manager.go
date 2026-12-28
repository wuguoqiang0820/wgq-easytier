package easytier

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

type RunnerStatus struct {
	ServerID        string    `json:"serverId"`
	Running         bool      `json:"running"`
	PID             int       `json:"pid,omitempty"`
	RPCPortal       string    `json:"rpcPortal,omitempty"`
	ConfigRevision  int64     `json:"configRevision,omitempty"`
	NetworkName     string    `json:"networkName,omitempty"`
	VirtualIP       string    `json:"virtualIp,omitempty"`
	NoTun           bool                    `json:"noTun"`
	Socks5Proxy     string                  `json:"socks5Proxy,omitempty"`
	BypassHostTun   bool                    `json:"bypassHostTun"`
	BypassSourceIP  string                  `json:"bypassSourceIp,omitempty"`
	BypassInterface string                  `json:"bypassInterface,omitempty"`
	BypassMappings  []BypassMappingSnapshot `json:"bypassMappings,omitempty"`
	StartedAt       time.Time               `json:"startedAt,omitempty"`
	LastError       string                  `json:"lastError,omitempty"`
}

type managedInstance struct {
	mu         sync.Mutex
	serverID   string
	cmd        *exec.Cmd
	cancel     context.CancelFunc
	bypass     *BypassGroup
	configPath string
	rpcPortal  string
	cliBin     string
	status     RunnerStatus
	logs       []string
	doneCh     chan struct{}
}

// Manager supervises local easytier-core client processes (one per connected server).
type Manager struct {
	mu        sync.Mutex
	runDir    string
	closed    bool
	instances map[string]*managedInstance
	opLocks   map[string]*sync.Mutex
}

func NewManager(runDir string) *Manager {
	return &Manager{
		runDir:    runDir,
		instances: make(map[string]*managedInstance),
		opLocks:   make(map[string]*sync.Mutex),
	}
}

func (m *Manager) opLockFor(serverID string) *sync.Mutex {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.opLocks == nil {
		m.opLocks = make(map[string]*sync.Mutex)
	}
	lk, ok := m.opLocks[serverID]
	if !ok {
		lk = &sync.Mutex{}
		m.opLocks[serverID] = lk
	}
	return lk
}

func randomHexNonce(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// Start launches or restarts a managed easytier-core instance for serverID.
func (m *Manager) Start(ctx context.Context, serverID string, bin BinaryPair, cfg ClientConfig, configRevision int64) (RunnerStatus, error) {
	if strings.TrimSpace(bin.CorePath) == "" {
		return RunnerStatus{}, fmt.Errorf("未找到 easytier-core 二进制")
	}
	if err := ctx.Err(); err != nil {
		return RunnerStatus{}, err
	}

	opLk := m.opLockFor(serverID)
	opLk.Lock()
	defer opLk.Unlock()

	m.mu.Lock()
	isClosed := m.closed
	m.mu.Unlock()
	if isClosed {
		return RunnerStatus{}, errors.New("easytier 进程管理器已关闭")
	}

	_ = m.stopLocked(serverID)

	if err := os.MkdirAll(m.runDir, 0o700); err != nil {
		return RunnerStatus{}, err
	}

	rpcPort, err := pickFreeLoopbackPort()
	if err != nil {
		return RunnerStatus{}, err
	}
	rpcPortal := fmt.Sprintf("127.0.0.1:%d", rpcPort)
	cfgPath := filepath.Join(m.runDir, fmt.Sprintf("client-%s-%s.toml", sanitizeID(serverID), randomHexNonce(4)))

	var startupLogs []string
	var bypass *BypassGroup
	bypassActive := false
	var bypassSourceIP, bypassIface string
	if cfg.BypassHostTun {
		origPeers := append([]string(nil), cfg.Peers...)
		b, rewrittenPeers, bErr := NewBypassGroup(origPeers, func(msg string) {
			startupLogs = append(startupLogs, fmt.Sprintf("[%s][bypass] %s", time.Now().Format("15:04:05"), msg))
		})
		if bErr != nil {
			startupLogs = append(startupLogs, fmt.Sprintf("[%s][bypass] 本机 TUN 绕过通道未启用（已回退直连）: %v", time.Now().Format("15:04:05"), bErr))
		} else {
			bypass = b
			bypassActive = true
			bypassSourceIP = b.SourceIP()
			bypassIface = b.Interface()
			cfg.Peers = rewrittenPeers
			bindDevFalse := false
			cfg.BindDevice = &bindDevFalse
			startupLogs = append(startupLogs, fmt.Sprintf("[%s][bypass] 已启用本机 TUN 绕过通道: 物理网卡 %s (%s) -> %s", time.Now().Format("15:04:05"), bypassIface, bypassSourceIP, strings.Join(origPeers, ", ")))
		}
	}

	tomlText := RenderClientTOML(cfg)
	if err := os.WriteFile(cfgPath, []byte(tomlText), 0o600); err != nil {
		if bypass != nil {
			bypass.Close()
		}
		return RunnerStatus{}, err
	}

	runCtx, cancel := context.WithCancel(context.Background())
	args := []string{
		"-c", cfgPath,
		"--rpc-portal", rpcPortal,
		"--rpc-portal-whitelist", "127.0.0.1/32",
	}
	cmd := exec.CommandContext(runCtx, bin.CorePath, args...)
	configureManagedCmd(cmd)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		if bypass != nil {
			bypass.Close()
		}
		_ = os.Remove(cfgPath)
		return RunnerStatus{}, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		cancel()
		if bypass != nil {
			bypass.Close()
		}
		_ = os.Remove(cfgPath)
		return RunnerStatus{}, err
	}
	if err := cmd.Start(); err != nil {
		cancel()
		if bypass != nil {
			bypass.Close()
		}
		_ = os.Remove(cfgPath)
		return RunnerStatus{}, fmt.Errorf("启动 easytier-core 失败: %w", err)
	}

	inst := &managedInstance{
		serverID:   serverID,
		cmd:        cmd,
		cancel:     cancel,
		bypass:     bypass,
		configPath: cfgPath,
		rpcPortal:  rpcPortal,
		cliBin:     bin.CLIPath,
		logs:       startupLogs,
		doneCh:     make(chan struct{}),
		status: RunnerStatus{
			ServerID:        serverID,
			Running:         true,
			PID:             cmd.Process.Pid,
			RPCPortal:       rpcPortal,
			ConfigRevision:  configRevision,
			NetworkName:     cfg.NetworkName,
			VirtualIP:       cfg.IPv4,
			NoTun:           cfg.NoTun,
			Socks5Proxy:     cfg.Socks5Proxy,
			BypassHostTun:   bypassActive,
			BypassSourceIP:  bypassSourceIP,
			BypassInterface: bypassIface,
			StartedAt:       time.Now().UTC(),
		},
	}

	var logWG sync.WaitGroup
	logWG.Add(2)
	go func() {
		defer logWG.Done()
		inst.captureLogs("stdout", stdout)
	}()
	go func() {
		defer logWG.Done()
		inst.captureLogs("stderr", stderr)
	}()
	go func() {
		// Wait for stdout/stderr readers to drain completely before cmd.Wait() per os/exec contract.
		logWG.Wait()
		err := cmd.Wait()
		if bypass != nil {
			bypass.Close()
		}
		inst.mu.Lock()
		inst.status.Running = false
		if err != nil && runCtx.Err() == nil {
			inst.status.LastError = err.Error()
		}
		inst.mu.Unlock()
		_ = os.Remove(cfgPath)
		close(inst.doneCh)
	}()

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		stopInstance(inst)
		return RunnerStatus{}, errors.New("easytier 进程管理器已关闭")
	}
	m.instances[serverID] = inst
	m.mu.Unlock()

	// Brief wait to catch immediate startup failures (e.g. missing TUN permissions)
	select {
	case <-inst.doneCh:
		st := inst.snapshotStatus()
		logs := inst.snapshotLogs(20)
		detail := st.LastError
		if len(logs) > 0 {
			detail = strings.Join(logs, "\n")
		}
		return st, fmt.Errorf("easytier-core 启动后立即退出: %s", detail)
	case <-time.After(400 * time.Millisecond):
	case <-ctx.Done():
		_ = m.stopLocked(serverID)
		return RunnerStatus{}, ctx.Err()
	}

	return inst.snapshotStatus(), nil
}

func stopInstance(inst *managedInstance) {
	if inst == nil {
		return
	}
	inst.cancel()
	if inst.bypass != nil {
		inst.bypass.Close()
	}
	select {
	case <-inst.doneCh:
	case <-time.After(3500 * time.Millisecond):
		if inst.cmd.Process != nil {
			_ = inst.cmd.Process.Kill()
		}
		select {
		case <-inst.doneCh:
		case <-time.After(2 * time.Second):
		}
	}
	_ = os.Remove(inst.configPath)
}

func (m *Manager) stopLocked(serverID string) error {
	m.mu.Lock()
	inst, ok := m.instances[serverID]
	if ok {
		delete(m.instances, serverID)
	}
	m.mu.Unlock()
	if !ok {
		return nil
	}
	stopInstance(inst)
	return nil
}

func (m *Manager) Stop(serverID string) error {
	opLk := m.opLockFor(serverID)
	opLk.Lock()
	defer opLk.Unlock()
	return m.stopLocked(serverID)
}

func (m *Manager) StopAll() {
	m.mu.Lock()
	m.closed = true
	ids := make([]string, 0, len(m.instances))
	seen := make(map[string]bool, len(m.instances))
	for id := range m.instances {
		ids = append(ids, id)
		seen[id] = true
	}
	for id := range m.opLocks {
		if !seen[id] {
			ids = append(ids, id)
		}
	}
	m.mu.Unlock()
	for _, id := range ids {
		_ = m.Stop(id)
	}
}

func (m *Manager) Status(serverID string) RunnerStatus {
	m.mu.Lock()
	inst, ok := m.instances[serverID]
	m.mu.Unlock()
	if !ok {
		return RunnerStatus{ServerID: serverID, Running: false}
	}
	return inst.snapshotStatus()
}

func (m *Manager) AllStatuses() map[string]RunnerStatus {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make(map[string]RunnerStatus, len(m.instances))
	for id, inst := range m.instances {
		out[id] = inst.snapshotStatus()
	}
	return out
}

func (m *Manager) Logs(serverID string, limit int) []string {
	m.mu.Lock()
	inst, ok := m.instances[serverID]
	m.mu.Unlock()
	if !ok {
		return nil
	}
	return inst.snapshotLogs(limit)
}

func (m *Manager) Topology(ctx context.Context, serverID string) MeshTopology {
	m.mu.Lock()
	inst, ok := m.instances[serverID]
	m.mu.Unlock()
	if !ok {
		return MeshTopology{CollectedAt: time.Now().UTC(), Peers: []PeerStatus{}, Routes: []RouteStatus{}, Error: "本地尚未加入该共享内网"}
	}
	st := inst.snapshotStatus()
	if !st.Running {
		return MeshTopology{CollectedAt: time.Now().UTC(), Peers: []PeerStatus{}, Routes: []RouteStatus{}, Error: "本地 easytier-core 未运行"}
	}
	return InspectMesh(ctx, inst.cliBin, st.RPCPortal)
}

func (i *managedInstance) captureLogs(stream string, r io.Reader) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 512*1024)
	for sc.Scan() {
		line := fmt.Sprintf("[%s][%s] %s", time.Now().Format("15:04:05"), stream, sc.Text())
		i.mu.Lock()
		i.logs = append(i.logs, line)
		if len(i.logs) > 400 {
			i.logs = i.logs[len(i.logs)-400:]
		}
		i.mu.Unlock()
	}
}

func (i *managedInstance) snapshotStatus() RunnerStatus {
	i.mu.Lock()
	st := i.status
	bypass := i.bypass
	i.mu.Unlock()
	if bypass != nil {
		st.BypassMappings = bypass.Snapshots()
	}
	return st
}

func (i *managedInstance) snapshotLogs(limit int) []string {
	i.mu.Lock()
	defer i.mu.Unlock()
	if limit <= 0 || limit >= len(i.logs) {
		out := make([]string, len(i.logs))
		copy(out, i.logs)
		return out
	}
	out := make([]string, limit)
	copy(out, i.logs[len(i.logs)-limit:])
	return out
}

func pickFreeLoopbackPort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port, nil
}

func sanitizeID(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "default"
	}
	return b.String()
}
