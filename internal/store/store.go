// Package store persists local client state (saved remote EasyTier servers,
// independent login sessions, and local mesh preferences) encrypted at rest.
package store

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"wgq-easytier/internal/atomicfile"
	"wgq-easytier/internal/easytier"
	"wgq-easytier/internal/flock"
)

const (
	stateVersion = 1
	encPrefix    = "enc:v1:"
)

// ServerRecord represents one remote EasyTier Hub server logged into by this client.
// Sessions belong solely to that remote EasyTier Hub (never reusing DSH auth).
type ServerRecord struct {
	ID                 string                 `json:"id"`
	Name               string                 `json:"name"`
	Host               string                 `json:"host"`
	HubPort            int                    `json:"hubPort"`
	HubURL             string                 `json:"hubUrl"`
	HubCertFingerprint string                 `json:"hubCertFingerprint,omitempty"`
	Username           string                 `json:"username"`
	Role               string                 `json:"role"` // admin | user
	SessionToken       string                 `json:"sessionToken,omitempty"` // encrypted at rest
	AssignedIPv4             string                 `json:"assignedIpv4,omitempty"`
	NetworkName              string                 `json:"networkName,omitempty"`
	LocalNoTun               bool                   `json:"localNoTun"`
	LocalSocks5Proxy         string                 `json:"localSocks5Proxy,omitempty"`
	LocalBypassHostTun       bool                   `json:"localBypassHostTun"`
	LocalAutoRestoreForwards *bool                  `json:"localAutoRestoreForwards,omitempty"`
	LocalProxyCIDRs          []string               `json:"localProxyCidrs,omitempty"`
	LocalPortForwards        []easytier.PortForward `json:"localPortForwards,omitempty"`
	AutoJoin                 bool                   `json:"autoJoin"`
	CreatedAt                time.Time              `json:"createdAt"`
	UpdatedAt                time.Time              `json:"updatedAt"`
}

// PublicServer is the safe API projection without the raw SessionToken.
type PublicServer struct {
	ID                       string                 `json:"id"`
	Name                     string                 `json:"name"`
	Host                     string                 `json:"host"`
	HubPort                  int                    `json:"hubPort"`
	HubURL                   string                 `json:"hubUrl"`
	HubCertFingerprint       string                 `json:"hubCertFingerprint,omitempty"`
	Username                 string                 `json:"username"`
	Role                     string                 `json:"role"`
	LoggedIn                 bool                   `json:"loggedIn"`
	AssignedIPv4             string                 `json:"assignedIpv4,omitempty"`
	NetworkName              string                 `json:"networkName,omitempty"`
	LocalNoTun               bool                   `json:"localNoTun"`
	LocalSocks5Proxy         string                 `json:"localSocks5Proxy,omitempty"`
	LocalBypassHostTun       bool                   `json:"localBypassHostTun"`
	LocalAutoRestoreForwards bool                   `json:"localAutoRestoreForwards"`
	LocalProxyCIDRs          []string               `json:"localProxyCidrs,omitempty"`
	LocalPortForwards        []easytier.PortForward `json:"localPortForwards,omitempty"`
	AutoJoin                 bool                   `json:"autoJoin"`
	CreatedAt                time.Time              `json:"createdAt"`
	UpdatedAt                time.Time              `json:"updatedAt"`
}

func (r ServerRecord) AutoRestoreForwardsEnabled() bool {
	if r.LocalAutoRestoreForwards == nil {
		return true
	}
	return *r.LocalAutoRestoreForwards
}

func (r ServerRecord) Public() PublicServer {
	return PublicServer{
		ID:                       r.ID,
		Name:                     r.Name,
		Host:                     r.Host,
		HubPort:                  r.HubPort,
		HubURL:                   r.HubURL,
		HubCertFingerprint:       r.HubCertFingerprint,
		Username:                 r.Username,
		Role:                     r.Role,
		LoggedIn:                 strings.TrimSpace(r.SessionToken) != "",
		AssignedIPv4:             r.AssignedIPv4,
		NetworkName:              r.NetworkName,
		LocalNoTun:               r.LocalNoTun,
		LocalSocks5Proxy:         r.LocalSocks5Proxy,
		LocalBypassHostTun:       r.LocalBypassHostTun,
		LocalAutoRestoreForwards: r.AutoRestoreForwardsEnabled(),
		LocalProxyCIDRs:          append([]string(nil), r.LocalProxyCIDRs...),
		LocalPortForwards:        append([]easytier.PortForward(nil), r.LocalPortForwards...),
		AutoJoin:                 r.AutoJoin,
		CreatedAt:                r.CreatedAt,
		UpdatedAt:                r.UpdatedAt,
	}
}

type Settings struct {
	EasyTierVersion string            `json:"easyTierVersion"`
	MirrorURL       string            `json:"mirrorUrl,omitempty"`
	ReleaseRepo     string            `json:"releaseRepo,omitempty"`
	ReleaseTag      string            `json:"releaseTag,omitempty"`
	DownloadMirror  string            `json:"downloadMirror,omitempty"`
	CustomDownloads map[string]string `json:"customDownloads,omitempty"`
}

type fileState struct {
	Version  int             `json:"version"`
	DeviceID string          `json:"deviceId,omitempty"`
	Settings Settings        `json:"settings"`
	Servers  []*ServerRecord `json:"servers"`
}

type Store struct {
	home     string
	key      []byte
	apiToken string
	deviceID string
	mu       sync.RWMutex
}

func DefaultHome() string {
	if env := strings.TrimSpace(os.Getenv("ETDECK_HOME")); env != "" {
		return env
	}
	h, err := os.UserHomeDir()
	if err != nil {
		return ".etdeck"
	}
	return filepath.Join(h, ".etdeck")
}

func Open(home string) (*Store, error) {
	if strings.TrimSpace(home) == "" {
		home = DefaultHome()
	}
	if err := os.MkdirAll(home, 0o700); err != nil {
		return nil, err
	}
	unlock, err := flock.OpenAndLock(filepath.Join(home, "state.lock"), true)
	if err != nil {
		return nil, err
	}
	key, err := loadOrCreateKey(filepath.Join(home, "master.key"))
	if err != nil {
		unlock()
		return nil, err
	}
	apiTok, err := loadOrCreateAPIToken(filepath.Join(home, "api.token"))
	unlock()
	if err != nil {
		return nil, err
	}
	s := &Store{home: home, key: key, apiToken: apiTok}
	if err := s.update(func(st *fileState) error {
		if st.Settings.EasyTierVersion == "" {
			st.Settings.EasyTierVersion = easytier.DefaultVersion
		}
		if strings.TrimSpace(st.DeviceID) == "" {
			st.DeviceID = newUUIDv4()
		}
		s.deviceID = st.DeviceID
		return nil
	}); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Store) Home() string           { return s.home }
func (s *Store) DeviceID() string       { return s.deviceID }
func (s *Store) LocalAPIToken() string  { return s.apiToken }
func (s *Store) CacheDir() string       { return filepath.Join(s.home, "cache") }
func (s *Store) RunDir() string         { return filepath.Join(s.home, "run") }
func (s *Store) KnownHostsPath() string { return filepath.Join(s.home, "known_hosts") }
func (s *Store) statePath() string      { return filepath.Join(s.home, "state.json") }

func (s *Store) Settings() (Settings, error) {
	var out Settings
	err := s.read(func(st *fileState) error {
		out = st.Settings
		if out.EasyTierVersion == "" {
			out.EasyTierVersion = easytier.DefaultVersion
		}
		return nil
	})
	return out, err
}

func (s *Store) UpdateSettings(fn func(*Settings)) error {
	return s.update(func(st *fileState) error {
		fn(&st.Settings)
		if st.Settings.EasyTierVersion == "" {
			st.Settings.EasyTierVersion = easytier.DefaultVersion
		}
		return nil
	})
}

func (s *Store) ListServers() ([]ServerRecord, error) {
	var out []ServerRecord
	err := s.read(func(st *fileState) error {
		out = make([]ServerRecord, 0, len(st.Servers))
		for _, srv := range st.Servers {
			out = append(out, *srv)
		}
		return nil
	})
	return out, err
}

func (s *Store) GetServer(idOrName string) (*ServerRecord, error) {
	idOrName = strings.TrimSpace(idOrName)
	var found *ServerRecord
	err := s.read(func(st *fileState) error {
		for _, srv := range st.Servers {
			if srv.ID == idOrName || strings.EqualFold(srv.Name, idOrName) || strings.EqualFold(srv.Host, idOrName) {
				cp := *srv
				found = &cp
				return nil
			}
		}
		return fmt.Errorf("未找到服务器记录: %s", idOrName)
	})
	return found, err
}

// UpsertServer inserts or updates a server record (matched by ID or Host+HubPort),
// preserving local mesh preferences and saved port forwards on re-login.
func (s *Store) UpsertServer(rec ServerRecord) (ServerRecord, error) {
	now := time.Now().UTC()
	var saved ServerRecord
	err := s.update(func(st *fileState) error {
		for i, existing := range st.Servers {
			sameID := rec.ID != "" && existing.ID == rec.ID
			sameEndpoint := rec.ID == "" && strings.EqualFold(existing.Host, rec.Host) && existing.HubPort == rec.HubPort
			if sameID || sameEndpoint {
				merged := *existing
				if strings.TrimSpace(rec.Name) != "" {
					merged.Name = strings.TrimSpace(rec.Name)
				}
				merged.Host = rec.Host
				merged.HubPort = rec.HubPort
				merged.HubURL = rec.HubURL
				if rec.HubCertFingerprint != "" {
					merged.HubCertFingerprint = rec.HubCertFingerprint
				}
				merged.Username = rec.Username
				merged.Role = rec.Role
				merged.SessionToken = rec.SessionToken
				if rec.AssignedIPv4 != "" {
					merged.AssignedIPv4 = rec.AssignedIPv4
				}
				if rec.NetworkName != "" {
					merged.NetworkName = rec.NetworkName
				}
				if merged.CreatedAt.IsZero() {
					merged.CreatedAt = now
				}
				merged.UpdatedAt = now
				st.Servers[i] = &merged
				saved = merged
				return nil
			}
		}
		if rec.ID == "" {
			rec.ID = newID("srv")
		}
		if strings.TrimSpace(rec.Name) == "" {
			rec.Name = rec.Host
		}
		rec.CreatedAt = now
		rec.UpdatedAt = now
		cp := rec
		st.Servers = append(st.Servers, &cp)
		saved = cp
		return nil
	})
	return saved, err
}

func (s *Store) UpdateServer(id string, fn func(*ServerRecord) error) (ServerRecord, error) {
	var saved ServerRecord
	err := s.update(func(st *fileState) error {
		for _, srv := range st.Servers {
			if srv.ID == id {
				if err := fn(srv); err != nil {
					return err
				}
				srv.UpdatedAt = time.Now().UTC()
				saved = *srv
				return nil
			}
		}
		return fmt.Errorf("未找到服务器: %s", id)
	})
	return saved, err
}

func (s *Store) DeleteServer(id string) error {
	return s.update(func(st *fileState) error {
		for i, srv := range st.Servers {
			if srv.ID == id {
				st.Servers = append(st.Servers[:i], st.Servers[i+1:]...)
				return nil
			}
		}
		return fmt.Errorf("未找到服务器: %s", id)
	})
}

func (s *Store) read(fn func(*fileState) error) error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	unlock, err := flock.OpenAndLock(filepath.Join(s.home, "state.lock"), false)
	if err != nil {
		return err
	}
	defer unlock()
	st, err := s.loadUnlocked()
	if err != nil {
		return err
	}
	return fn(st)
}

func (s *Store) update(fn func(*fileState) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	unlock, err := flock.OpenAndLock(filepath.Join(s.home, "state.lock"), true)
	if err != nil {
		return err
	}
	defer unlock()
	st, err := s.loadUnlocked()
	if err != nil {
		return err
	}
	if err := fn(st); err != nil {
		return err
	}
	return s.saveUnlocked(st)
}

func (s *Store) loadUnlocked() (*fileState, error) {
	raw, err := os.ReadFile(s.statePath())
	if errors.Is(err, os.ErrNotExist) {
		return &fileState{Version: stateVersion, Settings: Settings{EasyTierVersion: easytier.DefaultVersion}}, nil
	}
	if err != nil {
		return nil, err
	}
	var st fileState
	if err := json.Unmarshal(raw, &st); err != nil {
		return nil, err
	}
	for _, srv := range st.Servers {
		if srv.SessionToken != "" {
			plain, err := s.decrypt(srv.SessionToken)
			if err != nil {
				return nil, err
			}
			srv.SessionToken = plain
		}
	}
	return &st, nil
}

func (s *Store) saveUnlocked(st *fileState) error {
	st.Version = stateVersion
	if strings.TrimSpace(st.DeviceID) == "" {
		st.DeviceID = s.deviceID
	}
	encState := fileState{
		Version:  st.Version,
		DeviceID: st.DeviceID,
		Settings: st.Settings,
		Servers:  make([]*ServerRecord, 0, len(st.Servers)),
	}
	for _, srv := range st.Servers {
		cp := *srv
		if cp.SessionToken != "" {
			enc, err := s.encrypt(cp.SessionToken)
			if err != nil {
				return err
			}
			cp.SessionToken = enc
		}
		encState.Servers = append(encState.Servers, &cp)
	}
	data, err := json.MarshalIndent(encState, "", "  ")
	if err != nil {
		return err
	}
	return atomicfile.WriteFile(s.statePath(), data, 0o600)
}

func (s *Store) encrypt(plain string) (string, error) {
	if plain == "" {
		return "", nil
	}
	block, err := aes.NewCipher(s.key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nonce, nonce, []byte(plain), nil)
	return encPrefix + base64.RawStdEncoding.EncodeToString(sealed), nil
}

func (s *Store) decrypt(cipherText string) (string, error) {
	if !strings.HasPrefix(cipherText, encPrefix) {
		return cipherText, nil
	}
	raw, err := base64.RawStdEncoding.DecodeString(strings.TrimPrefix(cipherText, encPrefix))
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(s.key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	if len(raw) < gcm.NonceSize() {
		return "", errors.New("损坏的加密凭据")
	}
	plain, err := gcm.Open(nil, raw[:gcm.NonceSize()], raw[gcm.NonceSize():], nil)
	if err != nil {
		return "", err
	}
	return string(plain), nil
}

func loadOrCreateKey(path string) ([]byte, error) {
	raw, err := os.ReadFile(path)
	if err == nil {
		decoded, decErr := base64.RawStdEncoding.DecodeString(strings.TrimSpace(string(raw)))
		if decErr != nil || len(decoded) != 32 {
			return nil, fmt.Errorf("本地加密密钥 %s 格式损坏（拒绝覆盖以免凭据丢失）", path)
		}
		return decoded, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("读取本地加密密钥 %s 失败: %w", path, err)
	}
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		return nil, err
	}
	enc := base64.RawStdEncoding.EncodeToString(key)
	if err := atomicfile.WriteFileExclusive(path, []byte(enc+"\n"), 0o600); err != nil {
		return nil, err
	}
	return key, nil
}

func loadOrCreateAPIToken(path string) (string, error) {
	raw, err := os.ReadFile(path)
	if err == nil {
		tok := strings.TrimSpace(string(raw))
		if len(tok) >= 32 {
			return tok, nil
		}
		return "", fmt.Errorf("本地 API 令牌文件 %s 格式损坏", path)
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("读取本地 API 令牌 %s 失败: %w", path, err)
	}
	buf := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, buf); err != nil {
		return "", err
	}
	tok := base64.RawURLEncoding.EncodeToString(buf)
	if err := atomicfile.WriteFileExclusive(path, []byte(tok+"\n"), 0o600); err != nil {
		return "", err
	}
	return tok, nil
}

func newID(prefix string) string {
	buf := make([]byte, 6)
	_, _ = io.ReadFull(rand.Reader, buf)
	return prefix + "_" + base64.RawURLEncoding.EncodeToString(buf)
}

func newUUIDv4() string {
	var b [16]byte
	_, _ = io.ReadFull(rand.Reader, b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x",
		b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}
