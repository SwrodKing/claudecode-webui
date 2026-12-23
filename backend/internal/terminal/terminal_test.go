//go:build linux

package terminal

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestFindShell(t *testing.T) {
	sh, err := FindShell("")
	if err != nil {
		t.Skipf("没有可用 shell: %v", err)
	}
	if !strings.HasPrefix(sh, "/") {
		t.Fatalf("shell = %q，期望绝对路径", sh)
	}
	if _, err := FindShell("/definitely/not/a/shell"); err != nil {
		// 显式配置无效时会回落到 $SHELL / bash / sh；有回落到就仍然成功。
		if _, fallback := FindShell(""); fallback == nil {
			t.Fatalf("无效应回落到可用 shell，err = %v", err)
		}
	}
}

func TestClampSize(t *testing.T) {
	if c, r := clampSize(0, 0); c != DefaultCols || r != DefaultRows {
		t.Fatalf("clamp = %d,%d", c, r)
	}
	if c, r := clampSize(10000, 10000); c != MaxCols || r != MaxRows {
		t.Fatalf("clamp = %d,%d", c, r)
	}
}

func TestSessionEcho(t *testing.T) {
	sh, err := FindShell("")
	if err != nil {
		t.Skipf("没有可用 shell: %v", err)
	}
	dir := t.TempDir()
	s, err := Start(sh, dir, 80, 24)
	if err != nil {
		t.Skipf("无法启动 PTY（可能容器缺少 /dev/pts）: %v", err)
	}
	defer s.Close()

	if _, err := s.Write([]byte("printf 'ccweb-pty-ok\\n'\n")); err != nil {
		t.Fatalf("写入: %v", err)
	}

	out := make(chan string, 1)
	go func() {
		var b strings.Builder
		buf := make([]byte, 4096)
		for {
			n, err := s.Read(buf)
			if n > 0 {
				b.Write(buf[:n])
				if strings.Contains(b.String(), "ccweb-pty-ok") {
					out <- b.String()
					return
				}
			}
			if err != nil {
				out <- b.String()
				return
			}
		}
	}()

	select {
	case got := <-out:
		if !strings.Contains(got, "ccweb-pty-ok") {
			t.Fatalf("输出 = %q", got)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("等待 shell 输出超时")
	}

	if err := s.Resize(120, 40); err != nil {
		t.Fatalf("resize: %v", err)
	}
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("cwd 被破坏: %v", err)
	}
}

func TestFindShellWithoutPath(t *testing.T) {
	// 启动器用空环境 exec 时 PATH 是空的：仍然要能找到 /bin/sh。
	t.Setenv("PATH", "")
	t.Setenv("SHELL", "")
	shell, err := FindShell("")
	if err != nil {
		t.Skipf("这台机器没有 /bin/sh 或 /usr/bin/sh: %v", err)
	}
	if !filepath.IsAbs(shell) {
		t.Fatalf("shell 应为绝对路径，得到 %q", shell)
	}
}

// 本应用由系统启动器拉起，继承环境里常常没有任何 locale 变量。此时 bash 的
// `\w` 会把中文目录名逐字节转义成 `M-fM-~\M-^X` 一类形态（实测）
//
// 判据：环境里没有 LC_ALL/LC_CTYPE/LANG 时补一个 UTF-8 的 LC_CTYPE。
func TestShellEnvAddsUTF8Locale(t *testing.T) {
	// 构造一个「干净」的继承环境：不依赖跑测试时宿主有没有 locale。
	t.Setenv("LC_ALL", "")
	t.Setenv("LC_CTYPE", "")
	t.Setenv("LANG", "")
	os.Unsetenv("LC_ALL")
	os.Unsetenv("LC_CTYPE")
	os.Unsetenv("LANG")

	env := shellEnv("/tmp")
	var got string
	for _, kv := range env {
		if strings.HasPrefix(kv, "LC_CTYPE=") {
			got = kv
		}
	}
	if got != "LC_CTYPE=C.UTF-8" {
		t.Fatalf("缺 locale 时应补 LC_CTYPE=C.UTF-8，实际 %q", got)
	}
}

// 用户自己设过的 locale 不许被覆盖。
func TestShellEnvKeepsUserLocale(t *testing.T) {
	t.Setenv("LANG", "zh_CN.UTF-8")
	os.Unsetenv("LC_ALL")
	os.Unsetenv("LC_CTYPE")

	for _, kv := range shellEnv("/tmp") {
		if strings.HasPrefix(kv, "LC_CTYPE=") {
			t.Fatalf("用户已设 LANG 时不该补 LC_CTYPE，实际补了 %q", kv)
		}
	}
}

func TestAgentEnvScrubsCredentialsAndPinsInteractiveDefaults(t *testing.T) {
	t.Setenv("CCWEB_DATA_DIR", "/data")
	t.Setenv("ANTHROPIC_API_KEY", "sk-test")
	t.Setenv("CLAUDE_CODE_FOO", "x")
	t.Setenv("TRIM_API_TOKEN", "host-secret")
	t.Setenv("PAGER", "less")
	t.Setenv("HISTFILE", "/home/u/.bash_history")
	env := AgentEnv("/work/app")
	got := map[string]string{}
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok {
			got[k] = v
		}
	}
	for _, key := range []string{"CCWEB_DATA_DIR", "ANTHROPIC_API_KEY", "CLAUDE_CODE_FOO", "TRIM_API_TOKEN"} {
		if _, ok := got[key]; ok {
			t.Fatalf("AgentEnv 不应保留 %s", key)
		}
	}
	want := map[string]string{
		"PWD":       "/work/app",
		"TERM":      "xterm-256color",
		"COLORTERM": "truecolor",
		"PAGER":     "cat",
		"GIT_PAGER": "cat",
		"HISTFILE":  "/dev/null",
	}
	for key, value := range want {
		if got[key] != value {
			t.Fatalf("AgentEnv %s = %q, want %q", key, got[key], value)
		}
	}
}

func TestWrappedSessionBusyIgnoresBwrapAndBaseShell(t *testing.T) {
	procs := []procSample{
		{pid: 100, ppid: 1, comm: "bwrap", exe: "/usr/bin/bwrap"},
		{pid: 101, ppid: 100, comm: "bwrap", exe: "/usr/bin/bwrap"},
		{pid: 102, ppid: 101, comm: "bash", exe: "/bin/bash"},
	}
	if wrappedSessionBusy(100, "/bin/bash", procs) {
		t.Fatal("只有 bwrap 链与空闲基础 shell 时应判为空闲")
	}
	if !wrappedSessionBusy(100, "/bin/bash", append(append([]procSample(nil), procs...), procSample{pid: 103, ppid: 102, comm: "sleep", exe: "/bin/sleep"})) {
		t.Fatal("shell 里还有子命令运行时应判为忙")
	}
	if !wrappedSessionBusy(100, "/bin/bash", append(append([]procSample(nil), procs...), procSample{pid: 104, ppid: 102, comm: "bash", exe: "/bin/bash"})) {
		t.Fatal("嵌套子 shell 应判为忙，不能按同名进程忽略")
	}
}
