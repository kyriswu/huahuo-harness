// Package screenstream forwards only matching status hints from a local device tool.
package screenstream

import (
	"bufio"
	"os/exec"
	"time"
)

func Observe(cmd *exec.Cmd, isHint func(string) bool, notify func()) error {
	output, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	cmd.WaitDelay = time.Second
	if err := cmd.Start(); err != nil {
		return err
	}
	scanner := bufio.NewScanner(output)
	for scanner.Scan() {
		if isHint(scanner.Text()) {
			notify()
		}
	}
	if err := scanner.Err(); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return err
	}
	return cmd.Wait()
}
