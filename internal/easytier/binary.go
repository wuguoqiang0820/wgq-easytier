package easytier

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

var validVersionRe = regexp.MustCompile(`^[0-9]+(\.[0-9]+)*([A-Za-z0-9._-]{0,32})?$`)

// ValidateVersion validates an EasyTier version string against path traversal and control characters.
func ValidateVersion(version string) (string, error) {
	v := strings.TrimPrefix(strings.TrimSpace(version), "v")
	if v == "" {
		return DefaultVersion, nil
	}
	if strings.Contains(v, "..") || strings.ContainsAny(v, `/\`) || !validVersionRe.MatchString(v) {
		return "", fmt.Errorf("无效的 EasyTier 版本号: %q", version)
	}
	return v, nil
}

func isRegularExecutable(path string, targetGOOS string) bool {
	st, err := os.Stat(path)
	if err != nil || !st.Mode().IsRegular() {
		return false
	}
	if targetGOOS != "windows" && runtime.GOOS != "windows" && (st.Mode().Perm()&0o111) == 0 {
		return false
	}
	return true
}

type BinaryPair struct {
	CorePath string `json:"corePath"`
	CLIPath  string `json:"cliPath"`
	Version  string `json:"version"`
}

// BundledDirCandidates returns ordered candidate directories where plugin-bundled
// EasyTier & etdeck binaries are stored (layout: <dir>/<goos>-<goarch>/{easytier-core,easytier-cli,etdeck}).
func BundledDirCandidates() []string {
	var dirs []string
	seen := map[string]struct{}{}
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		clean := filepath.Clean(p)
		if _, ok := seen[clean]; ok {
			return
		}
		seen[clean] = struct{}{}
		dirs = append(dirs, clean)
	}

	add(os.Getenv("ETDECK_BUNDLE_DIR"))
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		add(filepath.Join(exeDir, "bundled"))
		add(filepath.Join(exeDir, "..", "bundled"))
		add(filepath.Join(exeDir, "..", "bin", "bundled"))
	}
	if home := strings.TrimSpace(os.Getenv("ETDECK_HOME")); home != "" {
		add(filepath.Join(home, "bundled"))
	}
	if strings.TrimSpace(os.Getenv("ETDECK_ALLOW_CWD_BIN")) == "1" {
		add(filepath.Join("bin", "bundled"))
	}
	return dirs
}

// FindBundledBinaries locates easytier-core (and optional easytier-cli) bundled inside the plugin
// for the requested target goos/goarch. Never performs network downloads.
func FindBundledBinaries(goos, goarch, version string) (BinaryPair, bool) {
	v, err := ValidateVersion(version)
	if err != nil {
		return BinaryPair{}, false
	}
	ext := ""
	if goos == "windows" {
		ext = ".exe"
	}
	targetSubdir := fmt.Sprintf("%s-%s", goos, goarch)
	for _, root := range BundledDirCandidates() {
		dir := filepath.Join(root, targetSubdir)
		core := filepath.Join(dir, "easytier-core"+ext)
		if isRegularExecutable(core, goos) {
			cli := filepath.Join(dir, "easytier-cli"+ext)
			if !isRegularExecutable(cli, goos) {
				cli = ""
			}
			return BinaryPair{CorePath: core, CLIPath: cli, Version: v}, true
		}
	}
	return BinaryPair{}, false
}

// FindBundledHubBinary locates the plugin-bundled etdeck binary for the target goos/goarch.
func FindBundledHubBinary(goos, goarch string) (string, bool) {
	ext := ""
	if goos == "windows" {
		ext = ".exe"
	}
	targetSubdir := fmt.Sprintf("%s-%s", goos, goarch)
	for _, root := range BundledDirCandidates() {
		cand := filepath.Join(root, targetSubdir, "etdeck"+ext)
		if isRegularExecutable(cand, goos) {
			return cand, true
		}
	}
	return "", false
}

// FindLocalBinaries checks explicit env overrides, plugin-bundled binaries, local cache, exe dir, and PATH.
func FindLocalBinaries(cacheDir, version string) (BinaryPair, bool) {
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	v, err := ValidateVersion(version)
	if err != nil {
		return BinaryPair{}, false
	}

	if envCore := strings.TrimSpace(os.Getenv("ETDECK_EASYTIER_CORE")); envCore != "" {
		if isRegularExecutable(envCore, runtime.GOOS) {
			cli := strings.TrimSpace(os.Getenv("ETDECK_EASYTIER_CLI"))
			if cli == "" {
				cli = filepath.Join(filepath.Dir(envCore), "easytier-cli"+ext)
				if !isRegularExecutable(cli, runtime.GOOS) {
					cli = ""
				}
			}
			return BinaryPair{CorePath: envCore, CLIPath: cli, Version: v}, true
		}
	}

	if pair, ok := FindBundledBinaries(runtime.GOOS, runtime.GOARCH, v); ok {
		return pair, true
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
	if strings.TrimSpace(os.Getenv("ETDECK_ALLOW_CWD_BIN")) == "1" {
		candidates = append(candidates, "./bin")
	}
	candidates = append(candidates, "/usr/local/bin", "/opt/wgq-easytier/bin")

	for _, dir := range candidates {
		core := filepath.Join(dir, "easytier-core"+ext)
		if isRegularExecutable(core, runtime.GOOS) {
			cli := filepath.Join(dir, "easytier-cli"+ext)
			if !isRegularExecutable(cli, runtime.GOOS) {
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

// EnsureLocalBinaries resolves local/bundled binaries without performing runtime downloads.
func EnsureLocalBinaries(ctx context.Context, cacheDir, version, mirrorURL string) (BinaryPair, error) {
	if _, err := ValidateVersion(version); err != nil {
		return BinaryPair{}, err
	}
	if pair, ok := FindLocalBinaries(cacheDir, version); ok {
		return pair, nil
	}
	return EnsureTargetBinaries(ctx, cacheDir, version, runtime.GOOS, runtime.GOARCH, mirrorURL)
}

// EnsureTargetBinaries resolves easytier-core and easytier-cli for target goos/goarch
// strictly from plugin-bundled assets (or existing local cache), without downloading at runtime.
func EnsureTargetBinaries(_ context.Context, cacheDir, version, goos, goarch, _ string) (BinaryPair, error) {
	v, err := ValidateVersion(version)
	if err != nil {
		return BinaryPair{}, err
	}
	ext := ""
	if goos == "windows" {
		ext = ".exe"
	}

	// 1. Primary: plugin-bundled offline binaries
	if pair, ok := FindBundledBinaries(goos, goarch, v); ok {
		return pair, nil
	}

	// 2. Secondary: pre-existing local cache directory (never downloads)
	if cacheDir != "" {
		targetDir := filepath.Join(cacheDir, "easytier", fmt.Sprintf("v%s-%s-%s", v, goos, goarch))
		corePath := filepath.Join(targetDir, "easytier-core"+ext)
		if isRegularExecutable(corePath, goos) {
			cliPath := filepath.Join(targetDir, "easytier-cli"+ext)
			if !isRegularExecutable(cliPath, goos) {
				cliPath = ""
			}
			return BinaryPair{CorePath: corePath, CLIPath: cliPath, Version: v}, nil
		}
	}

	// 3. Fallback when target matches local host
	if goos == runtime.GOOS && goarch == runtime.GOARCH {
		if pair, ok := FindLocalBinaries(cacheDir, v); ok {
			return pair, nil
		}
	}

	searched := BundledDirCandidates()
	expected := filepath.Join("bin", "bundled", fmt.Sprintf("%s-%s", goos, goarch), "easytier-core"+ext)
	if len(searched) > 0 {
		expected = filepath.Join(searched[0], fmt.Sprintf("%s-%s", goos, goarch), "easytier-core"+ext)
	}
	return BinaryPair{}, fmt.Errorf("插件中未内置适用于 %s/%s 的 EasyTier 二进制（未找到 %s）；请运行 ./scripts/build-all.sh 打包内置二进制或设置 ETDECK_BUNDLE_DIR", goos, goarch, expected)
}
