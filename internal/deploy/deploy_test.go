package deploy

import "testing"

func TestValidateRemoteInstallDir(t *testing.T) {
	good := []string{"/opt/wgq-easytier", "/srv/easytier/hub", "/opt/wgq-easytier/"}
	for _, g := range good {
		if _, err := ValidateRemoteInstallDir(g); err != nil {
			t.Fatalf("expected %q valid, got %v", g, err)
		}
	}
	bad := []string{
		"/",
		"/opt",
		"/opt/",
		"relative/path",
		"/opt/wgq\nExecStartPre=/bin/sh",
		"/opt/wgq easytier",
		"/opt/wgq/%i",
		"/opt/wgq/../etc",
		"//",
	}
	for _, b := range bad {
		if got, err := ValidateRemoteInstallDir(b); err == nil {
			t.Fatalf("expected %q rejected, got %q", b, got)
		}
	}
}
