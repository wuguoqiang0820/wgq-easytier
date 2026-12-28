package easytier

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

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
	add(filepath.Join("bin", "bundled"))
	return dirs
}

// FindBundledBinaries locates easytier-core (and optional easytier-cli) bundled inside the plugin
// for the requested target goos/goarch. Never performs network downloads.
func FindBundledBinaries(goos, goarch, version string) (BinaryPair, bool) {
	v := strings.TrimPrefix(strings.TrimSpace(version), "v")
	if v == "" {
		v = DefaultVersion
	}
	ext := ""
	if goos == "windows" {
		ext = ".exe"
	}
	targetSubdir := fmt.Sprintf("%s-%s", goos, goarch)
	for _, root := range BundledDirCandidates() {
		dir := filepath.Join(root, targetSubdir)
		core := filepath.Join(dir, "easytier-core"+ext)
		if st, err := os.Stat(core); err == nil && !st.IsDir() {
			cli := filepath.Join(dir, "easytier-cli"+ext)
			if st2, err2 := os.Stat(cli); err2 != nil || st2.IsDir() {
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
		if st, err := os.Stat(cand); err == nil && !st.IsDir() {
			return cand, true
		}
	}
	return "", false
}

// FindLocalBinaries checks explicit env overrides, plugin-bundled binaries, local cache, ./bin, and PATH.
func FindLocalBinaries(cacheDir, version string) (BinaryPair, bool) {
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	v := strings.TrimPrefix(strings.TrimSpace(version), "v")
	if v == "" {
		v = DefaultVersion
	}

	if envCore := strings.TrimSpace(os.Getenv("ETDECK_EASYTIER_CORE")); envCore != "" {
		if st, err := os.Stat(envCore); err == nil && !st.IsDir() {
			cli := strings.TrimSpace(os.Getenv("ETDECK_EASYTIER_CLI"))
			if cli == "" {
				cli = filepath.Join(filepath.Dir(envCore), "easytier-cli"+ext)
				if st2, err2 := os.Stat(cli); err2 != nil || st2.IsDir() {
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
	candidates = append(candidates, "./bin", "/usr/local/bin", "/opt/wgq-easytier/bin")

	for _, dir := range candidates {
		core := filepath.Join(dir, "easytier-core"+ext)
		if st, err := os.Stat(core); err == nil && !st.IsDir() {
			cli := filepath.Join(dir, "easytier-cli"+ext)
			if st2, err2 := os.Stat(cli); err2 != nil || st2.IsDir() {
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
	if pair, ok := FindLocalBinaries(cacheDir, version); ok {
		return pair, nil
	}
	return EnsureTargetBinaries(ctx, cacheDir, version, runtime.GOOS, runtime.GOARCH, mirrorURL)
}

// EnsureTargetBinaries resolves easytier-core and easytier-cli for target goos/goarch
// strictly from plugin-bundled assets (or existing local cache), without downloading at runtime.
func EnsureTargetBinaries(_ context.Context, cacheDir, version, goos, goarch, _ string) (BinaryPair, error) {
	v := strings.TrimPrefix(strings.TrimSpace(version), "v")
	if v == "" {
		v = DefaultVersion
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
		if st1, err1 := os.Stat(corePath); err1 == nil && !st1.IsDir() {
			cliPath := filepath.Join(targetDir, "easytier-cli"+ext)
			if st2, err2 := os.Stat(cliPath); err2 != nil || st2.IsDir() {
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
