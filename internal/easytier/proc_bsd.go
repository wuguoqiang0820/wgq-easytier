//go:build !linux && !windows

package easytier

import (
	"os/exec"
	"syscall"
	"time"
)

func configureManagedCmd(cmd *exec.Cmd) {
	cmd.Cancel = func() error {
		if cmd.Process == nil {
			return nil
		}
		return cmd.Process.Signal(syscall.SIGTERM)
	}
	cmd.WaitDelay = 3 * time.Second
}
