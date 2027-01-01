package web

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"wgq-easytier/internal/atomicfile"
)

const (
	defaultReleaseRepo   = "wuguoqiang0820/wgq-easytier"
	defaultClientVersion = "0.1.0"
	downloadConfigFile   = "downloads-config.json"
)

var (
	dlRepoRe = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`)
	dlTagRe  = regexp.MustCompile(`^v?[0-9A-Za-z][0-9A-Za-z._-]{0,63}$`)

	dlShaMu    sync.RWMutex
	dlShaCache = map[string]string{}
	dlCfgMu    sync.Mutex
)

type platformSpec struct {
	ID           string
	Name         string
	Arch         string
	Version      string
	ReleaseAsset string
	MimeType     string
	InstallHint  string
	RelPaths     []string
}

var downloadPlatformOrder = []string{"android", "linux", "windows", "macos"}

var downloadPlatforms = map[string]platformSpec{
	"android": {
		ID:           "android",
		Name:         "Android 客户端 (ETDeck)",
		Arch:         "arm64-v8a (APK)",
		Version:      defaultClientVersion,
		ReleaseAsset: "etdeck-android-arm64.apk",
		MimeType:     "application/vnd.android.package-archive",
		InstallHint:  "支持 Android 8.0+ 手机/平板（独立账号 TOFU 指纹校验、固定虚拟 IP、TUN 全网互通及 No-TUN 22118 端口转发联动远程桌面）",
		RelPaths: []string{
			filepath.Join("dist", "etdeck-android-arm64.apk"),
			filepath.Join("android", "app", "build", "outputs", "apk", "release", "etdeck-android-arm64.apk"),
			filepath.Join("android", "app", "build", "outputs", "apk", "release", "app-release.apk"),
			filepath.Join("android", "app", "build", "outputs", "apk", "release", "app-arm64-v8a-release.apk"),
		},
	},
	"linux": {
		ID:           "linux",
		Name:         "Linux 桌面 / 服务端",
		Arch:         "x86_64 (.tar.gz 离线包)",
		Version:      defaultClientVersion,
		ReleaseAsset: "etdeck-bundle-linux-amd64.tar.gz",
		MimeType:     "application/gzip",
		InstallHint:  "解压后运行 ./etdeck serve（内置 EasyTier 离线核心，亦可作为 DSH 插件独立后台服务）",
		RelPaths: []string{
			filepath.Join("dist", "etdeck-bundle-linux-amd64.tar.gz"),
		},
	},
	"windows": {
		ID:           "windows",
		Name:         "Windows 客户端",
		Arch:         "x64 (.zip 离线包)",
		Version:      defaultClientVersion,
		ReleaseAsset: "etdeck-bundle-windows-amd64.zip",
		MimeType:     "application/zip",
		InstallHint:  "解压后运行 etdeck.exe serve 打开本地工作台，支持 TUN 全网互通与免管理员 No-TUN 端口转发",
		RelPaths: []string{
			filepath.Join("dist", "etdeck-bundle-windows-amd64.zip"),
		},
	},
	"macos": {
		ID:           "macos",
		Name:         "macOS 客户端",
		Arch:         "Apple Silicon arm64 (.tar.gz)",
		Version:      defaultClientVersion,
		ReleaseAsset: "etdeck-bundle-darwin-arm64.tar.gz",
		MimeType:     "application/gzip",
		InstallHint:  "解压后运行 ./etdeck serve（Apple Silicon M 系列，含内置 EasyTier 离线核心）",
		RelPaths: []string{
			filepath.Join("dist", "etdeck-bundle-darwin-arm64.tar.gz"),
		},
	},
}

type DownloadItem struct {
	ID             string  `json:"id"`
	Name           string  `json:"name"`
	Arch           string  `json:"arch"`
	Version        string  `json:"version"`
	Filename       string  `json:"filename"`
	InstallHint    string  `json:"installHint"`
	DownloadURL    string  `json:"downloadUrl"`
	GithubURL      string  `json:"githubUrl"`
	CustomURL      string  `json:"customUrl"`
	LocalAvailable bool    `json:"localAvailable"`
	LocalURL       *string `json:"localUrl"`
	LocalSize      *int64  `json:"localSize"`
	LocalUpdatedAt *string `json:"localUpdatedAt"`
	SHA256         *string `json:"sha256"`
}

type DownloadConfigDTO struct {
	ReleaseRepo string            `json:"releaseRepo"`
	ReleaseTag  string            `json:"releaseTag"`
	MirrorURL   string            `json:"mirrorUrl"`
	Downloads   map[string]string `json:"downloads"`
}

type DownloadCatalog struct {
	Repo         string            `json:"repo"`
	Tag          string            `json:"tag"`
	MirrorURL    string            `json:"mirrorUrl"`
	ReleasesPage string            `json:"releasesPage"`
	Config       DownloadConfigDTO `json:"config"`
	Items        []DownloadItem    `json:"items"`
}

type localArtifact struct {
	Path     string
	Size     int64
	ModTime  time.Time
	Filename string
	MimeType string
	SHA256   string
}

func defaultDownloadConfigDTO() DownloadConfigDTO {
	return DownloadConfigDTO{
		ReleaseRepo: defaultReleaseRepo,
		ReleaseTag:  "latest",
		MirrorURL:   "",
		Downloads: map[string]string{
			"android": "",
			"linux":   "",
			"windows": "",
			"macos":   "",
		},
	}
}

func normalizeDownloadRepo(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	for _, pref := range []string{"https://github.com/", "http://github.com/"} {
		if strings.HasPrefix(strings.ToLower(s), pref) {
			s = s[len(pref):]
			break
		}
	}
	s = strings.TrimRight(s, "/")
	if s == "" {
		return defaultReleaseRepo, nil
	}
	if !dlRepoRe.MatchString(s) || strings.Contains(s, "..") {
		return "", fmt.Errorf("无效的 GitHub 仓库格式 (%s)，应为 owner/repo", raw)
	}
	return s, nil
}

func normalizeDownloadTag(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" || s == "latest" {
		return "latest", nil
	}
	if !dlTagRe.MatchString(s) || strings.Contains(s, "..") {
		return "", fmt.Errorf("无效的 Release Tag (%s)", raw)
	}
	return s, nil
}

func normalizeDownloadMirror(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", nil
	}
	if strings.Contains(s, "{url}") {
		return "", errors.New("安全策略限制：镜像地址不支持 {url} 模板，请填写 https:// 前缀地址")
	}
	u, err := url.Parse(s)
	if err != nil || !strings.EqualFold(u.Scheme, "https") || u.Host == "" {
		return "", errors.New("安全策略限制：镜像地址必须为有效的 https:// URL")
	}
	if u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("镜像地址不能包含凭据、查询参数或锚点")
	}
	if allowRaw := strings.TrimSpace(os.Getenv("ETDECK_ALLOWED_MIRRORS")); allowRaw != "" {
		hostLower := strings.ToLower(u.Hostname())
		allowed := false
		for _, item := range strings.Split(allowRaw, ",") {
			if strings.ToLower(strings.TrimSpace(item)) == hostLower && hostLower != "" {
				allowed = true
				break
			}
		}
		if !allowed {
			return "", fmt.Errorf("镜像域名 %s 不在 ETDECK_ALLOWED_MIRRORS 白名单内", u.Hostname())
		}
	}
	return s, nil
}

func normalizeCustomDownloadURL(raw, label string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", nil
	}
	if strings.ContainsAny(s, " \t\r\n\x00") {
		return "", fmt.Errorf("%s不能包含空白或控制字符", label)
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" {
		return "", fmt.Errorf("%s格式无效", label)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return "", fmt.Errorf("%s仅支持 http:// 或 https:// 协议", label)
	}
	if u.User != nil {
		return "", fmt.Errorf("%s不允许包含内嵌凭据", label)
	}
	return u.String(), nil
}

// readSharedDownloadConfig reads `<ETDECK_HOME>/downloads-config.json` (shared with DSH plugin
// `dsh/lib/downloads.js`), falling back to legacy `store.Settings` fields when the file does not exist yet.
func (s *Server) readSharedDownloadConfig() (DownloadConfigDTO, error) {
	cfg := defaultDownloadConfigDTO()
	cfgPath := filepath.Join(s.app.Store.Home(), downloadConfigFile)

	if fi, err := os.Lstat(cfgPath); err == nil && fi.Mode().IsRegular() {
		raw, readErr := os.ReadFile(cfgPath)
		if readErr == nil {
			var disk DownloadConfigDTO
			if json.Unmarshal(raw, &disk) == nil {
				if r, err := normalizeDownloadRepo(disk.ReleaseRepo); err == nil {
					cfg.ReleaseRepo = r
				}
				if t, err := normalizeDownloadTag(disk.ReleaseTag); err == nil {
					cfg.ReleaseTag = t
				}
				if m, err := normalizeDownloadMirror(disk.MirrorURL); err == nil {
					cfg.MirrorURL = m
				}
				for _, id := range downloadPlatformOrder {
					if disk.Downloads != nil {
						if u, err := normalizeCustomDownloadURL(disk.Downloads[id], id); err == nil {
							cfg.Downloads[id] = u
						}
					}
				}
				return cfg, nil
			}
		}
	}

	// Fallback for legacy settings saved inside state.json
	if st, err := s.app.Store.Settings(); err == nil {
		if r, err := normalizeDownloadRepo(st.ReleaseRepo); err == nil {
			cfg.ReleaseRepo = r
		}
		if t, err := normalizeDownloadTag(st.ReleaseTag); err == nil {
			cfg.ReleaseTag = t
		}
		if m, err := normalizeDownloadMirror(st.DownloadMirror); err == nil {
			cfg.MirrorURL = m
		}
		for _, id := range downloadPlatformOrder {
			if st.CustomDownloads != nil {
				if u, err := normalizeCustomDownloadURL(st.CustomDownloads[id], id); err == nil {
					cfg.Downloads[id] = u
				}
			}
		}
	}
	return cfg, nil
}

func (s *Server) writeSharedDownloadConfig(cfg DownloadConfigDTO) error {
	if err := os.MkdirAll(s.app.Store.Home(), 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	cfgPath := filepath.Join(s.app.Store.Home(), downloadConfigFile)
	return atomicfile.WriteFile(cfgPath, data, 0o600)
}

func (s *Server) downloadRoots() []string {
	seen := map[string]struct{}{}
	var roots []string
	add := func(dir string) {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			return
		}
		abs, err := filepath.Abs(dir)
		if err != nil {
			return
		}
		if _, ok := seen[abs]; ok {
			return
		}
		seen[abs] = struct{}{}
		roots = append(roots, abs)
	}
	if cwd, err := os.Getwd(); err == nil {
		add(cwd)
	}
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		add(exeDir)
		add(filepath.Dir(exeDir))
	}
	if bundleDir := strings.TrimSpace(os.Getenv("ETDECK_BUNDLE_DIR")); bundleDir != "" {
		add(filepath.Dir(filepath.Dir(bundleDir)))
	}
	return roots
}

func (s *Server) resolveLocalDownload(platformID string) *localArtifact {
	spec, ok := downloadPlatforms[platformID]
	if !ok {
		return nil
	}
	var candidates []string
	for _, root := range s.downloadRoots() {
		for _, rel := range spec.RelPaths {
			candidates = append(candidates, filepath.Join(root, rel))
		}
	}
	if s.app != nil && s.app.Store != nil {
		candidates = append(candidates, filepath.Join(s.app.Store.Home(), "downloads", spec.ReleaseAsset))
	}
	for _, cand := range candidates {
		fi, err := os.Lstat(cand)
		if err != nil || !fi.Mode().IsRegular() || fi.Size() <= 0 {
			continue
		}
		cacheKey := fmt.Sprintf("%s:%d:%d", cand, fi.Size(), fi.ModTime().UnixNano())
		dlShaMu.RLock()
		cached := dlShaCache[cacheKey]
		dlShaMu.RUnlock()
		return &localArtifact{
			Path:     cand,
			Size:     fi.Size(),
			ModTime:  fi.ModTime(),
			Filename: spec.ReleaseAsset,
			MimeType: spec.MimeType,
			SHA256:   cached,
		}
	}
	return nil
}

func computeFileSHA256(art *localArtifact) (string, error) {
	if art == nil {
		return "", nil
	}
	cacheKey := fmt.Sprintf("%s:%d:%d", art.Path, art.Size, art.ModTime.UnixNano())
	dlShaMu.RLock()
	if v, ok := dlShaCache[cacheKey]; ok {
		dlShaMu.RUnlock()
		return v, nil
	}
	dlShaMu.RUnlock()

	f, err := os.Open(art.Path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	sum := hex.EncodeToString(h.Sum(nil))
	dlShaMu.Lock()
	if len(dlShaCache) > 64 {
		dlShaCache = map[string]string{}
	}
	dlShaCache[cacheKey] = sum
	dlShaMu.Unlock()
	return sum, nil
}

func buildGithubAssetURL(repo, tag, filename, mirror string) string {
	var raw string
	if tag == "" || tag == "latest" {
		raw = fmt.Sprintf("https://github.com/%s/releases/latest/download/%s", repo, filename)
	} else {
		raw = fmt.Sprintf("https://github.com/%s/releases/download/%s/%s", repo, url.PathEscape(tag), filename)
	}
	if mirror != "" {
		return strings.TrimRight(mirror, "/") + "/" + raw
	}
	return raw
}

func (s *Server) buildDownloadCatalog(includeSHA bool) (DownloadCatalog, error) {
	cfg, err := s.readSharedDownloadConfig()
	if err != nil {
		return DownloadCatalog{}, err
	}

	items := make([]DownloadItem, 0, len(downloadPlatformOrder))
	for _, id := range downloadPlatformOrder {
		spec := downloadPlatforms[id]
		art := s.resolveLocalDownload(id)
		ghURL := buildGithubAssetURL(cfg.ReleaseRepo, cfg.ReleaseTag, spec.ReleaseAsset, cfg.MirrorURL)
		customURL := cfg.Downloads[id]
		dlURL := ghURL
		if customURL != "" {
			dlURL = customURL
		}
		item := DownloadItem{
			ID:             spec.ID,
			Name:           spec.Name,
			Arch:           spec.Arch,
			Version:        spec.Version,
			Filename:       spec.ReleaseAsset,
			InstallHint:    spec.InstallHint,
			DownloadURL:    dlURL,
			GithubURL:      ghURL,
			CustomURL:      customURL,
			LocalAvailable: art != nil,
		}
		if art != nil {
			u := "/api/v1/downloads/" + spec.ID
			sz := art.Size
			mt := art.ModTime.UTC().Format(time.RFC3339)
			item.LocalURL = &u
			item.LocalSize = &sz
			item.LocalUpdatedAt = &mt
			sha := art.SHA256
			if includeSHA && sha == "" {
				if calc, sErr := computeFileSHA256(art); sErr == nil {
					sha = calc
				}
			}
			if sha != "" {
				sVal := sha
				item.SHA256 = &sVal
			}
		}
		items = append(items, item)
	}

	return DownloadCatalog{
		Repo:         cfg.ReleaseRepo,
		Tag:          cfg.ReleaseTag,
		MirrorURL:    cfg.MirrorURL,
		ReleasesPage: fmt.Sprintf("https://github.com/%s/releases", cfg.ReleaseRepo),
		Config:       cfg,
		Items:        items,
	}, nil
}

func (s *Server) handleGetDownloads(w http.ResponseWriter, r *http.Request) {
	includeSHA := r.URL.Query().Get("sha256") == "1"
	cat, err := s.buildDownloadCatalog(includeSHA)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeOK(w, cat)
}

func (s *Server) handlePutDownloadsConfig(w http.ResponseWriter, r *http.Request) {
	var req struct {
		ReleaseRepo *string           `json:"releaseRepo,omitempty"`
		ReleaseTag  *string           `json:"releaseTag,omitempty"`
		MirrorURL   *string           `json:"mirrorUrl,omitempty"`
		Downloads   map[string]string `json:"downloads,omitempty"`
	}
	if err := decodeJSON(w, r, &req); err != nil {
		writeDecodeErr(w, err)
		return
	}

	dlCfgMu.Lock()
	defer dlCfgMu.Unlock()

	cur, err := s.readSharedDownloadConfig()
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if req.ReleaseRepo != nil {
		v, err := normalizeDownloadRepo(*req.ReleaseRepo)
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		cur.ReleaseRepo = v
	}
	if req.ReleaseTag != nil {
		v, err := normalizeDownloadTag(*req.ReleaseTag)
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		cur.ReleaseTag = v
	}
	if req.MirrorURL != nil {
		v, err := normalizeDownloadMirror(*req.MirrorURL)
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		cur.MirrorURL = v
	}
	for k, v := range req.Downloads {
		if _, ok := downloadPlatforms[k]; !ok {
			continue
		}
		clean, err := normalizeCustomDownloadURL(v, k+" 自定义直链")
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		cur.Downloads[k] = clean
	}

	if err := s.writeSharedDownloadConfig(cur); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	cat, err := s.buildDownloadCatalog(false)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeOK(w, cat)
}

func (s *Server) handleDownloadLocalArtifact(w http.ResponseWriter, r *http.Request) {
	platformID := strings.TrimSpace(r.PathValue("platform"))
	if _, ok := downloadPlatforms[platformID]; !ok {
		writeErr(w, 404, fmt.Sprintf("未知的客户端平台: %s", platformID))
		return
	}
	art := s.resolveLocalDownload(platformID)
	if art == nil {
		writeErr(w, 404, fmt.Sprintf("本机未找到 %s 安装包，请先执行构建或使用 GitHub Releases 下载", platformID))
		return
	}
	f, err := os.Open(art.Path)
	if err != nil {
		writeErr(w, 500, "读取本地安装包失败")
		return
	}
	defer f.Close()
	w.Header().Set("Content-Type", art.MimeType)
	w.Header().Set("Content-Length", strconv.FormatInt(art.Size, 10))
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, art.Filename))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, f)
}
