//go:build unix

package mcp

import (
	"os/exec"
	"syscall"
)

// setPgid 让探测子进程自成进程组。
//
// `npx` 会再 spawn node 子进程；超时只杀直接子进程的话，孙进程仍持有 stdout 管道，
// 扫描 goroutine 与 cmd.Wait 会一直阻塞，超时形同虚设且留下孤儿。
func setPgid(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setpgid = true
}

func killGroup(pid int) {
	if pid > 0 {
		_ = syscall.Kill(-pid, syscall.SIGKILL)
	}
}
