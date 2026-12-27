package easytier

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

type BinaryPair struct {
	CorePath string `json:"corePath"`
	CLIPath  string `json:"cliPath"`
	Version  string `json:"version"`
}

// ReleaseAssetName returns the official EasyTier GitHub release zip filename for goos/goarch.
func ReleaseAssetName(version, goos, goarch string) (string, error) {
	v := strings.TrimPrefix(strings.TrimSpace(version), "v")
	if v == "" {
		v = DefaultVersion
	}
	var osPart, archPart string
	switch goos {
	case "linux":
		osPart = "linux"
	case "windows":
		osPart = "windows"
	case "darwin":
		osPart = "macos"
	default:
		return "", fmt.Errorf("暂不支持自动下载的操作系统: %s", goos)
	}
	switch goarch {
	case "amd64", "x86_64":
		archPart = "x86_64"
	case "arm64", "aarch64":
		archPart = "aarch64"
	case "arm", "armv7", "armv7l":
		archPart = "armv7"
	default:
		return "", fmt.Errorf("暂不支持自动下载的 CPU 架构: %s", goarch)
	}
	return fmt.Sprintf("easytier-%s-%s-v%s.zip", osPart, archPart, v), nil
}

// FindLocalBinaries checks explicit env overrides, local cache, ./bin, and PATH.
func FindLocalBinaries(cacheDir, version string) (BinaryPair, bool) {
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	if envCore := strings.TrimSpace(os.Getenv("ETDECK_EASYTIER_CORE")); envCore != "" {
		if st, err := os.Stat(envCore); err == nil && !st.IsDir() {
			cli := strings.TrimSpace(os.Getenv("ETDECK_EASYTIER_CLI"))
			if cli == "" {
				cli = filepath.Join(filepath.Dir(envCore), "easytier-cli"+ext)
			}
			return BinaryPair{CorePath: envCore, CLIPath: cli, Version: version}, true
		}
	}

	v := strings.TrimPrefix(strings.TrimSpace(version), "v")
	if v == "" {
		v = DefaultVersion
	}

	candidates := []string{}
	if cacheDir != "" {
		candidates = append(candidates,
			filepath.Join(cacheDir, "easytier", fmt.Sprintf("v%s-%s-%s", v, runtime.GOOS, runtime.GOARCH)),
		)
	}
	if exe, err := os.Executable(); err == nil {
		candidates = append(candidates, filepath.Dir(exe))
	}
	candidates = append(candidates, "./bin", "/usr/local/bin", "/opt/wgq-easytier/bin")

	for _, dir := range candidates {
		core := filepath.Join(dir, "easytier-core"+ext)
		if st, err := os.Stat(core); err == nil && !st.IsDir() {
			cli := filepath.Join(dir, "easytier-cli"+ext)
			if _, err := os.Stat(cli); err != nil {
				cli = ""
			}
			return BinaryPair{CorePath: core, CLIPath: cli, Version: v}, true
		}
	}

	if p, err := exec.LookPath("easytier-core" + ext); err == nil {
		cli, _ := exec.LookPath("easytier-cli" + ext)
		return BinaryPair{CorePath: p, CLIPath: cli, Version: v}, true
	}
	return BinaryPair{}, false
}

// EnsureLocalBinaries returns local binaries or downloads official release into cacheDir.
func EnsureLocalBinaries(ctx context.Context, cacheDir, version, mirrorURL string) (BinaryPair, error) {
	if pair, ok := FindLocalBinaries(cacheDir, version); ok {
		return pair, nil
	}
	return EnsureTargetBinaries(ctx, cacheDir, version, runtime.GOOS, runtime.GOARCH, mirrorURL)
}

// EnsureTargetBinaries ensures easytier-core and easytier-cli exist locally for target goos/goarch
// (used both for local client execution and for SFTP pushing to remote Linux servers).
func EnsureTargetBinaries(ctx context.Context, cacheDir, version, goos, goarch, mirrorURL string) (BinaryPair, error) {
	v := strings.TrimPrefix(strings.TrimSpace(version), "v")
	if v == "" {
		v = DefaultVersion
	}
	ext := ""
	if goos == "windows" {
		ext = ".exe"
	}
	targetDir := filepath.Join(cacheDir, "easytier", fmt.Sprintf("v%s-%s-%s", v, goos, goarch))
	corePath := filepath.Join(targetDir, "easytier-core"+ext)
	cliPath := filepath.Join(targetDir, "easytier-cli"+ext)

	if st1, err1 := os.Stat(corePath); err1 == nil && !st1.IsDir() {
		if st2, err2 := os.Stat(cliPath); err2 == nil && !st2.IsDir() {
			return BinaryPair{CorePath: corePath, CLIPath: cliPath, Version: v}, nil
		}
	}

	asset, err := ReleaseAssetName(v, goos, goarch)
	if err != nil {
		return BinaryPair{}, err
	}

	rawURL := fmt.Sprintf("https://github.com/EasyTier/EasyTier/releases/download/v%s/%s", v, asset)
	dlURL := rawURL
	if m := strings.TrimRight(strings.TrimSpace(mirrorURL), "/"); m != "" {
		if strings.Contains(m, "{url}") {
			dlURL = strings.ReplaceAll(m, "{url}", rawURL)
		} else {
			dlURL = m + "/" + rawURL
		}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, dlURL, nil)
	if err != nil {
		return BinaryPair{}, err
	}
	req.Header.Set("User-Agent", "wgq-easytier-etdeck/0.1")
	client := &http.Client{Timeout: 3 * time.Minute}
	resp, err := client.Do(req)
	if err != nil {
		return BinaryPair{}, fmt.Errorf("下载 EasyTier 发布包失败 (%s): %w", dlURL, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return BinaryPair{}, fmt.Errorf("下载 EasyTier 发布包失败 (%s): HTTP %d", dlURL, resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, 128<<20))
	if err != nil {
		return BinaryPair{}, fmt.Errorf("读取 EasyTier 发布包失败: %w", err)
	}

	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return BinaryPair{}, fmt.Errorf("解压 EasyTier 发布包失败: %w", err)
	}
	if err := os.MkdirAll(targetDir, 0o755); err != nil {
		return BinaryPair{}, err
	}

	var gotCore, gotCLI bool
	for _, f := range zr.File {
		base := filepath.Base(f.Name)
		var dst string
		switch base {
		case "easytier-core" + ext:
			dst = corePath
			gotCore = true
		case "easytier-cli" + ext:
			dst = cliPath
			gotCLI = true
		default:
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return BinaryPair{}, err
		}
		tmp := dst + ".tmp"
		out, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
		if err != nil {
			rc.Close()
			return BinaryPair{}, err
		}
		_, copyErr := io.Copy(out, rc)
		closeErr := out.Close()
		rc.Close()
		if copyErr != nil {
			_ = os.Remove(tmp)
			return BinaryPair{}, copyErr
		}
		if closeErr != nil {
			_ = os.Remove(tmp)
			return BinaryPair{}, closeErr
		}
		if err := os.Rename(tmp, dst); err != nil {
			_ = os.Remove(tmp)
			return BinaryPair{}, err
		}
	}

	if !gotCore {
		return BinaryPair{}, fmt.Errorf("发布包 %s 中未找到 easytier-core", asset)
	}
	if !gotCLI {
		cliPath = ""
	}
	return BinaryPair{CorePath: corePath, CLIPath: cliPath, Version: v}, nil
}
