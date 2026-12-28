package hub

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"

	"wgq-easytier/internal/atomicfile"
	"wgq-easytier/internal/easytier"
	"wgq-easytier/internal/flock"
)

const (
	hubStateVersion    = 1
	encPrefix          = "enc:v1:"
	RoleAdmin          = "admin"
	RoleUser           = "user"
	sessionTTL         = 30 * 24 * time.Hour
	maxSessionsPerUser = 16
)

var dummyBcryptHash []byte

func init() {
	h, err := bcrypt.GenerateFromPassword([]byte("wgq-easytier-dummy-equalizer"), bcrypt.DefaultCost)
	if err == nil {
		dummyBcryptHash = h
	}
}

var (
	ErrUserExists     = errors.New("用户名已存在")
	ErrInvalidCreds   = errors.New("用户名或密码错误")
	ErrUserDisabled   = errors.New("该账号已被管理员停用")
	ErrUnauthorized   = errors.New("未登录或登录已过期")
	ErrForbidden      = errors.New("权限不足，仅管理员可执行此操作")
	ErrAdminSSHOnly   = errors.New("安全策略限制：管理员账号仅允许通过服务器 SSH 连接注册，不允许通过 Web/API 创建或提权")
	ErrNotFound       = errors.New("目标账号不存在")
	ErrLastAdmin      = errors.New("不能停用或删除最后一个可用管理员账号")
	ErrCannotDelSelf  = errors.New("不能删除当前登录的管理员账号")
	ErrInvalidRequest = errors.New("请求参数无效")
)

var usernameRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{1,31}$`)

type User struct {
	ID                string    `json:"id"`
	Username          string    `json:"username"`
	PasswordHash      string    `json:"passwordHash"`
	Role              string    `json:"role"` // admin | user
	Disabled          bool      `json:"disabled,omitempty"`
	AssignedIPv4      string    `json:"assignedIpv4,omitempty"` // optional fixed virtual IP; empty => DHCP
	AllowedProxyCIDRs []string  `json:"allowedProxyCidrs,omitempty"`
	Note              string    `json:"note,omitempty"`
	CreatedVia        string    `json:"createdVia,omitempty"` // ssh | admin_api
	CreatedAt         time.Time `json:"createdAt"`
	UpdatedAt         time.Time `json:"updatedAt"`
}

type PublicUser struct {
	ID                string    `json:"id"`
	Username          string    `json:"username"`
	Role              string    `json:"role"`
	Disabled          bool      `json:"disabled"`
	AssignedIPv4      string    `json:"assignedIpv4,omitempty"`
	AllowedProxyCIDRs []string  `json:"allowedProxyCidrs,omitempty"`
	Note              string    `json:"note,omitempty"`
	CreatedVia        string    `json:"createdVia,omitempty"`
	CreatedAt         time.Time `json:"createdAt"`
	UpdatedAt         time.Time `json:"updatedAt"`
}

func (u *User) Public() PublicUser {
	return PublicUser{
		ID:                u.ID,
		Username:          u.Username,
		Role:              u.Role,
		Disabled:          u.Disabled,
		AssignedIPv4:      u.AssignedIPv4,
		AllowedProxyCIDRs: append([]string(nil), u.AllowedProxyCIDRs...),
		Note:              u.Note,
		CreatedVia:        u.CreatedVia,
		CreatedAt:         u.CreatedAt,
		UpdatedAt:         u.UpdatedAt,
	}
}

type Session struct {
	TokenHash string    `json:"tokenHash"`
	UserID    string    `json:"userId"`
	CreatedAt time.Time `json:"createdAt"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type hubState struct {
	Version  int            `json:"version"`
	Users    []*User        `json:"users"`
	Sessions []*Session     `json:"sessions"`
	Leases   []*DeviceLease `json:"leases,omitempty"`
}

type HubStore struct {
	dir    string
	key    []byte
	lockMu sync.RWMutex
}

func OpenStore(dir string) (*HubStore, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	unlock, err := flock.OpenAndLock(filepath.Join(dir, "hub.lock"), true)
	if err != nil {
		return nil, err
	}
	masterKey, err := loadOrCreateMasterKey(filepath.Join(dir, "hub.key"))
	unlock()
	if err != nil {
		return nil, err
	}
	hs := &HubStore{dir: dir, key: masterKey}
	if _, err := os.Stat(hs.statePath()); errors.Is(err, os.ErrNotExist) {
		if err := hs.update(func(st *hubState) error { return nil }); err != nil {
			return nil, err
		}
	}
	return hs, nil
}

func (s *HubStore) statePath() string { return filepath.Join(s.dir, "hub.state.json") }
func (s *HubStore) lockPath() string  { return filepath.Join(s.dir, "hub.lock") }

func (s *HubStore) Initialized() (bool, error) {
	var hasAdmin bool
	err := s.read(func(st *hubState) error {
		for _, u := range st.Users {
			if u.Role == RoleAdmin && !u.Disabled {
				hasAdmin = true
				break
			}
		}
		return nil
	})
	return hasAdmin, err
}

func (s *HubStore) UserCount() (int, error) {
	var n int
	err := s.read(func(st *hubState) error {
		n = len(st.Users)
		return nil
	})
	return n, err
}

// RegisterViaSSH registers an admin or user account locally on the remote server
// (invoked exclusively by `etdeck hub register-admin` over an authenticated SSH session).
func (s *HubStore) RegisterViaSSH(username, password, role, assignedIPv4, note string) (PublicUser, error) {
	role = strings.ToLower(strings.TrimSpace(role))
	if role == "" {
		role = RoleAdmin
	}
	if role != RoleAdmin && role != RoleUser {
		return PublicUser{}, fmt.Errorf("%w: 角色仅支持 admin 或 user", ErrInvalidRequest)
	}
	return s.createUserInternal(username, password, role, assignedIPv4, nil, note, "ssh")
}

// CreateMemberByAdmin creates a standard mesh member ("user") via Admin HTTPS API.
// Admin creation is strictly prohibited here and enforced to SSH-only.
func (s *HubStore) CreateMemberByAdmin(username, password, role, assignedIPv4 string, allowedProxyCIDRs []string, note string) (PublicUser, error) {
	role = strings.ToLower(strings.TrimSpace(role))
	if role == RoleAdmin {
		return PublicUser{}, ErrAdminSSHOnly
	}
	if role != "" && role != RoleUser {
		return PublicUser{}, fmt.Errorf("%w: 成员角色仅支持 user", ErrInvalidRequest)
	}
	return s.createUserInternal(username, password, RoleUser, assignedIPv4, allowedProxyCIDRs, note, "admin_api")
}

func (s *HubStore) createUserInternal(username, password, role, assignedIPv4 string, allowedProxyCIDRs []string, note, via string) (PublicUser, error) {
	username = strings.TrimSpace(username)
	if !usernameRe.MatchString(username) {
		return PublicUser{}, fmt.Errorf("%w: 用户名需为 2-32 位字母/数字/._-，且以字母或数字开头", ErrInvalidRequest)
	}
	if len(password) < 6 {
		return PublicUser{}, fmt.Errorf("%w: 密码长度至少 6 位", ErrInvalidRequest)
	}
	assignedIPv4 = strings.TrimSpace(assignedIPv4)
	if err := easytier.ValidateVirtualIP(assignedIPv4); err != nil {
		return PublicUser{}, fmt.Errorf("%w: %v", ErrInvalidRequest, err)
	}
	cleanCIDRs := make([]string, 0, len(allowedProxyCIDRs))
	for _, c := range allowedProxyCIDRs {
		c = strings.TrimSpace(c)
		if c == "" {
			continue
		}
		if err := easytier.ValidateCIDR(c); err != nil {
			return PublicUser{}, fmt.Errorf("%w: %v", ErrInvalidRequest, err)
		}
		cleanCIDRs = append(cleanCIDRs, c)
	}
	hashBytes, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return PublicUser{}, err
	}

	var created PublicUser
	now := time.Now().UTC()
	assignedU32, hasAssignedIP := ipv4ToUint32(assignedIPv4)
	err = s.update(func(st *hubState) error {
		pruneExpiredSessions(st, now)
		for _, u := range st.Users {
			if strings.EqualFold(u.Username, username) {
				return ErrUserExists
			}
			if hasAssignedIP {
				if u32, ok := ipv4ToUint32(u.AssignedIPv4); ok && u32 == assignedU32 {
					return fmt.Errorf("%w: 虚拟 IP %s 已被账号 %s 占用", ErrInvalidRequest, assignedIPv4, u.Username)
				}
			}
		}
		if hasAssignedIP {
			for _, l := range st.Leases {
				if u32, ok := ipv4ToUint32(l.IPv4); ok && u32 == assignedU32 {
					return fmt.Errorf("%w: 虚拟 IP %s 已被设备 %s (%s) 租用", ErrInvalidRequest, assignedIPv4, l.DeviceID, l.Username)
				}
			}
		}
		u := &User{
			ID:                newID("usr"),
			Username:          username,
			PasswordHash:      string(hashBytes),
			Role:              role,
			AssignedIPv4:      assignedIPv4,
			AllowedProxyCIDRs: cleanCIDRs,
			Note:              strings.TrimSpace(note),
			CreatedVia:        via,
			CreatedAt:         now,
			UpdatedAt:         now,
		}
		st.Users = append(st.Users, u)
		created = u.Public()
		return nil
	})
	return created, err
}

func (s *HubStore) Authenticate(username, password string) (string, PublicUser, error) {
	username = strings.TrimSpace(username)

	// 1. Short shared read to snapshot user's bcrypt hash without blocking other requests.
	var foundID string
	var foundHash string
	var foundDisabled bool
	if err := s.read(func(st *hubState) error {
		for _, u := range st.Users {
			if strings.EqualFold(u.Username, username) {
				foundID = u.ID
				foundHash = u.PasswordHash
				foundDisabled = u.Disabled
				break
			}
		}
		return nil
	}); err != nil {
		return "", PublicUser{}, err
	}

	// 2. Run bcrypt outside all locks; run against dummy hash when user is absent to prevent username timing oracle.
	if foundID == "" {
		if len(dummyBcryptHash) > 0 {
			_ = bcrypt.CompareHashAndPassword(dummyBcryptHash, []byte(password))
		}
		return "", PublicUser{}, ErrInvalidCreds
	}
	if bcrypt.CompareHashAndPassword([]byte(foundHash), []byte(password)) != nil {
		return "", PublicUser{}, ErrInvalidCreds
	}
	if foundDisabled {
		return "", PublicUser{}, ErrUserDisabled
	}

	// 3. Acquire exclusive lock briefly to re-verify state and record the new session.
	var rawToken string
	var pub PublicUser
	now := time.Now().UTC()
	err := s.update(func(st *hubState) error {
		pruneExpiredSessions(st, now)
		var target *User
		for _, u := range st.Users {
			if u.ID == foundID {
				target = u
				break
			}
		}
		if target == nil || target.PasswordHash != foundHash {
			return ErrInvalidCreds
		}
		if target.Disabled {
			return ErrUserDisabled
		}
		capUserSessions(st, target.ID, maxSessionsPerUser-1)
		rawToken = "et_sess_" + randomSecret(32)
		st.Sessions = append(st.Sessions, &Session{
			TokenHash: hashToken(rawToken),
			UserID:    target.ID,
			CreatedAt: now,
			ExpiresAt: now.Add(sessionTTL),
		})
		pub = target.Public()
		return nil
	})
	return rawToken, pub, err
}

func (s *HubStore) ValidateSession(rawToken string) (PublicUser, error) {
	rawToken = strings.TrimSpace(rawToken)
	if rawToken == "" {
		return PublicUser{}, ErrUnauthorized
	}
	th := []byte(hashToken(rawToken))
	now := time.Now().UTC()
	var pub PublicUser
	err := s.read(func(st *hubState) error {
		var uid string
		for _, sess := range st.Sessions {
			if sess.ExpiresAt.After(now) && subtle.ConstantTimeCompare([]byte(sess.TokenHash), th) == 1 {
				uid = sess.UserID
				break
			}
		}
		if uid == "" {
			return ErrUnauthorized
		}
		for _, u := range st.Users {
			if u.ID == uid {
				if u.Disabled {
					return ErrUserDisabled
				}
				pub = u.Public()
				return nil
			}
		}
		return ErrUnauthorized
	})
	return pub, err
}

func (s *HubStore) RevokeSession(rawToken string) error {
	th := []byte(hashToken(strings.TrimSpace(rawToken)))
	now := time.Now().UTC()
	return s.update(func(st *hubState) error {
		pruneExpiredSessions(st, now)
		kept := st.Sessions[:0]
		for _, sess := range st.Sessions {
			if subtle.ConstantTimeCompare([]byte(sess.TokenHash), th) != 1 {
				kept = append(kept, sess)
			}
		}
		st.Sessions = kept
		return nil
	})
}

func (s *HubStore) ChangePassword(userID, oldPass, newPass string) error {
	if len(newPass) < 6 {
		return fmt.Errorf("%w: 新密码长度至少 6 位", ErrInvalidRequest)
	}
	var curHash string
	var found bool
	if err := s.read(func(st *hubState) error {
		for _, u := range st.Users {
			if u.ID == userID {
				curHash = u.PasswordHash
				found = true
				break
			}
		}
		return nil
	}); err != nil {
		return err
	}
	if !found {
		return ErrNotFound
	}
	if bcrypt.CompareHashAndPassword([]byte(curHash), []byte(oldPass)) != nil {
		return ErrInvalidCreds
	}
	newHash, err := bcrypt.GenerateFromPassword([]byte(newPass), bcrypt.DefaultCost)
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	return s.update(func(st *hubState) error {
		pruneExpiredSessions(st, now)
		var target *User
		for _, u := range st.Users {
			if u.ID == userID {
				target = u
				break
			}
		}
		if target == nil {
			return ErrNotFound
		}
		if target.PasswordHash != curHash {
			return ErrInvalidCreds
		}
		target.PasswordHash = string(newHash)
		target.UpdatedAt = now
		revokeUserSessions(st, userID)
		return nil
	})
}

func (s *HubStore) ListUsers() ([]PublicUser, error) {
	var out []PublicUser
	err := s.read(func(st *hubState) error {
		out = make([]PublicUser, 0, len(st.Users))
		for _, u := range st.Users {
			out = append(out, u.Public())
		}
		return nil
	})
	return out, err
}

type UserUpdate struct {
	Role              *string   `json:"role,omitempty"`
	Disabled          *bool     `json:"disabled,omitempty"`
	Password          *string   `json:"password,omitempty"`
	AssignedIPv4      *string   `json:"assignedIpv4,omitempty"`
	AllowedProxyCIDRs *[]string `json:"allowedProxyCidrs,omitempty"`
	Note              *string   `json:"note,omitempty"`
}

// UpdateUser updates an account by admin. Promoting any user to admin is strictly forbidden
// (admins can only be registered via SSH).
func (s *HubStore) UpdateUser(actorID, targetID string, patch UserUpdate) (PublicUser, bool, error) {
	if patch.Role != nil {
		r := strings.ToLower(strings.TrimSpace(*patch.Role))
		if r == RoleAdmin {
			return PublicUser{}, false, ErrAdminSSHOnly
		}
		if r != RoleUser {
			return PublicUser{}, false, fmt.Errorf("%w: 不支持的角色 %q", ErrInvalidRequest, r)
		}
	}
	if patch.AssignedIPv4 != nil {
		if err := easytier.ValidateVirtualIP(*patch.AssignedIPv4); err != nil {
			return PublicUser{}, false, fmt.Errorf("%w: %v", ErrInvalidRequest, err)
		}
	}
	if patch.AllowedProxyCIDRs != nil {
		for _, c := range *patch.AllowedProxyCIDRs {
			if strings.TrimSpace(c) == "" {
				continue
			}
			if err := easytier.ValidateCIDR(c); err != nil {
				return PublicUser{}, false, fmt.Errorf("%w: %v", ErrInvalidRequest, err)
			}
		}
	}
	var newHash string
	if patch.Password != nil && *patch.Password != "" {
		if len(*patch.Password) < 6 {
			return PublicUser{}, false, fmt.Errorf("%w: 密码长度至少 6 位", ErrInvalidRequest)
		}
		hb, err := bcrypt.GenerateFromPassword([]byte(*patch.Password), bcrypt.DefaultCost)
		if err != nil {
			return PublicUser{}, false, err
		}
		newHash = string(hb)
	}

	var updated PublicUser
	var becameDisabled bool
	now := time.Now().UTC()
	err := s.update(func(st *hubState) error {
		pruneExpiredSessions(st, now)
		var target *User
		activeAdmins := 0
		for _, u := range st.Users {
			if u.ID == targetID {
				target = u
			}
			if u.Role == RoleAdmin && !u.Disabled {
				activeAdmins++
			}
		}
		if target == nil {
			return ErrNotFound
		}
		if target.Role == RoleAdmin && !target.Disabled {
			willLoseAdmin := (patch.Disabled != nil && *patch.Disabled) || (patch.Role != nil && *patch.Role != RoleAdmin)
			if willLoseAdmin && activeAdmins <= 1 {
				return ErrLastAdmin
			}
		}
		if patch.AssignedIPv4 != nil {
			ip := strings.TrimSpace(*patch.AssignedIPv4)
			if ip != "" {
				targetU32, hasIP := ipv4ToUint32(ip)
				if hasIP {
					for _, u := range st.Users {
						if u.ID != targetID {
							if u32, ok := ipv4ToUint32(u.AssignedIPv4); ok && u32 == targetU32 {
								return fmt.Errorf("%w: 虚拟 IP %s 已被账号 %s 占用", ErrInvalidRequest, ip, u.Username)
							}
						}
					}
					for _, l := range st.Leases {
						if l.UserID != targetID {
							if u32, ok := ipv4ToUint32(l.IPv4); ok && u32 == targetU32 {
								return fmt.Errorf("%w: 虚拟 IP %s 已被设备 %s (%s) 租用", ErrInvalidRequest, ip, l.DeviceID, l.Username)
							}
						}
					}
				}
			}
			target.AssignedIPv4 = ip
		}
		if patch.AllowedProxyCIDRs != nil {
			clean := make([]string, 0, len(*patch.AllowedProxyCIDRs))
			for _, c := range *patch.AllowedProxyCIDRs {
				if c = strings.TrimSpace(c); c != "" {
					clean = append(clean, c)
				}
			}
			target.AllowedProxyCIDRs = clean
		}
		if patch.Note != nil {
			target.Note = strings.TrimSpace(*patch.Note)
		}
		if patch.Role != nil {
			target.Role = strings.ToLower(strings.TrimSpace(*patch.Role))
		}
		if patch.Disabled != nil {
			if *patch.Disabled && !target.Disabled {
				becameDisabled = true
			}
			target.Disabled = *patch.Disabled
			if target.Disabled {
				revokeUserSessions(st, target.ID)
			}
		}
		if newHash != "" {
			target.PasswordHash = newHash
			revokeUserSessions(st, target.ID)
		}
		target.UpdatedAt = time.Now().UTC()
		updated = target.Public()
		return nil
	})
	return updated, becameDisabled, err
}

func (s *HubStore) DeleteUser(actorID, targetID string) error {
	if actorID == targetID {
		return ErrCannotDelSelf
	}
	now := time.Now().UTC()
	return s.update(func(st *hubState) error {
		pruneExpiredSessions(st, now)
		idx := -1
		activeAdmins := 0
		for i, u := range st.Users {
			if u.ID == targetID {
				idx = i
			}
			if u.Role == RoleAdmin && !u.Disabled {
				activeAdmins++
			}
		}
		if idx < 0 {
			return ErrNotFound
		}
		target := st.Users[idx]
		if target.Role == RoleAdmin && !target.Disabled && activeAdmins <= 1 {
			return ErrLastAdmin
		}
		st.Users = append(st.Users[:idx], st.Users[idx+1:]...)
		revokeUserSessions(st, targetID)
		deleteUserLeases(st, targetID)
		return nil
	})
}

func pruneExpiredSessions(st *hubState, now time.Time) {
	kept := st.Sessions[:0]
	for _, s := range st.Sessions {
		if s.ExpiresAt.After(now) {
			kept = append(kept, s)
		}
	}
	st.Sessions = kept
}

func revokeUserSessions(st *hubState, userID string) {
	kept := st.Sessions[:0]
	for _, s := range st.Sessions {
		if s.UserID != userID {
			kept = append(kept, s)
		}
	}
	st.Sessions = kept
}

func capUserSessions(st *hubState, userID string, maxKeep int) {
	if maxKeep <= 0 {
		revokeUserSessions(st, userID)
		return
	}
	var userSessions []*Session
	for _, s := range st.Sessions {
		if s.UserID == userID {
			userSessions = append(userSessions, s)
		}
	}
	if len(userSessions) <= maxKeep {
		return
	}
	sort.Slice(userSessions, func(i, j int) bool {
		return userSessions[i].CreatedAt.Before(userSessions[j].CreatedAt)
	})
	drop := make(map[*Session]bool, len(userSessions)-maxKeep)
	for i := 0; i < len(userSessions)-maxKeep; i++ {
		drop[userSessions[i]] = true
	}
	kept := st.Sessions[:0]
	for _, s := range st.Sessions {
		if !drop[s] {
			kept = append(kept, s)
		}
	}
	st.Sessions = kept
}

func (s *HubStore) read(fn func(*hubState) error) error {
	s.lockMu.RLock()
	defer s.lockMu.RUnlock()
	unlock, err := flock.OpenAndLock(s.lockPath(), false)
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

func (s *HubStore) update(fn func(*hubState) error) error {
	s.lockMu.Lock()
	defer s.lockMu.Unlock()
	unlock, err := flock.OpenAndLock(s.lockPath(), true)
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

func (s *HubStore) loadUnlocked() (*hubState, error) {
	raw, err := os.ReadFile(s.statePath())
	if errors.Is(err, os.ErrNotExist) {
		return &hubState{Version: hubStateVersion}, nil
	}
	if err != nil {
		return nil, err
	}
	plain := raw
	if strings.HasPrefix(string(raw), encPrefix) {
		dec, err := s.decryptBytes(string(raw))
		if err != nil {
			return nil, err
		}
		plain = dec
	}
	var st hubState
	if err := json.Unmarshal(plain, &st); err != nil {
		return nil, err
	}
	return &st, nil
}

func (s *HubStore) saveUnlocked(st *hubState) error {
	st.Version = hubStateVersion
	data, err := json.Marshal(st)
	if err != nil {
		return err
	}
	enc, err := s.encryptBytes(data)
	if err != nil {
		return err
	}
	return atomicfile.WriteFile(s.statePath(), []byte(enc), 0o600)
}

func (s *HubStore) encryptBytes(plain []byte) (string, error) {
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
	return encPrefix + base64.RawStdEncoding.EncodeToString(gcm.Seal(nonce, nonce, plain, nil)), nil
}

func (s *HubStore) decryptBytes(text string) ([]byte, error) {
	raw, err := base64.RawStdEncoding.DecodeString(strings.TrimPrefix(strings.TrimSpace(text), encPrefix))
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(s.key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	if len(raw) < gcm.NonceSize() {
		return nil, errors.New("损坏的 Hub 状态文件")
	}
	return gcm.Open(nil, raw[:gcm.NonceSize()], raw[gcm.NonceSize():], nil)
}

func loadOrCreateMasterKey(path string) ([]byte, error) {
	raw, err := os.ReadFile(path)
	if err == nil {
		decoded, decErr := base64.RawStdEncoding.DecodeString(strings.TrimSpace(string(raw)))
		if decErr != nil || len(decoded) != 32 {
			return nil, fmt.Errorf("主密钥文件 %s 格式损坏（拒绝覆盖以免数据丢失）", path)
		}
		return decoded, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("读取主密钥文件 %s 失败: %w", path, err)
	}
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		return nil, err
	}
	if err := atomicfile.WriteFileExclusive(path, []byte(base64.RawStdEncoding.EncodeToString(key)+"\n"), 0o600); err != nil {
		return nil, err
	}
	return key, nil
}

func randomSecret(n int) string {
	buf := make([]byte, n)
	_, _ = io.ReadFull(rand.Reader, buf)
	return base64.RawURLEncoding.EncodeToString(buf)
}

func newID(prefix string) string {
	buf := make([]byte, 6)
	_, _ = io.ReadFull(rand.Reader, buf)
	return prefix + "_" + base64.RawURLEncoding.EncodeToString(buf)
}

func hashToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}
