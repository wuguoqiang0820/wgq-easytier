package easytier

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBundledBinariesOfflineResolution(t *testing.T) {
	bundleRoot := t.TempDir()
	amd64Dir := filepath.Join(bundleRoot, "linux-amd64")
	if err := os.MkdirAll(amd64Dir, 0o755); err != nil {
		t.Fatal(err)
	}
	coreFile := filepath.Join(amd64Dir, "easytier-core")
	cliFile := filepath.Join(amd64Dir, "easytier-cli")
	hubFile := filepath.Join(amd64Dir, "etdeck")
	for _, f := range []string{coreFile, cliFile, hubFile} {
		if err := os.WriteFile(f, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	t.Setenv("ETDECK_BUNDLE_DIR", bundleRoot)

	// 1. EnsureTargetBinaries resolves from bundled directory with zero network calls
	pair, err := EnsureTargetBinaries(context.Background(), t.TempDir(), "2.7.2", "linux", "amd64", "http://127.0.0.1:1")
	if err != nil {
		t.Fatalf("expected bundled resolution to succeed, got error: %v", err)
	}
	if pair.CorePath != coreFile {
		t.Fatalf("expected CorePath=%s, got %s", coreFile, pair.CorePath)
	}
	if pair.CLIPath != cliFile {
		t.Fatalf("expected CLIPath=%s, got %s", cliFile, pair.CLIPath)
	}

	// 2. FindBundledHubBinary resolves bundled etdeck for target arch
	gotHub, ok := FindBundledHubBinary("linux", "amd64")
	if !ok || gotHub != hubFile {
		t.Fatalf("expected hub binary %s, got (%s, %v)", hubFile, gotHub, ok)
	}

	// 3. Missing target returns offline error immediately without attempting download
	_, err = EnsureTargetBinaries(context.Background(), t.TempDir(), "2.7.2", "linux", "riscv64", "")
	if err == nil {
		t.Fatal("expected error for unbundled target arch")
	}
	if !strings.Contains(err.Error(), "插件中未内置") {
		t.Fatalf("expected offline bundled error message, got: %v", err)
	}
}
