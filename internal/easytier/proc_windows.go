//go:build windows

package easytier

import (
	"os/exec"
	"time"
)

func configureManagedCmd(cmd *exec.Cmd) {
	cmd.WaitDelay = 3 * time.Second
}
