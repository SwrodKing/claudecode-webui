package manager

import (
	"os"
	"strings"
	"testing"

	"ccweb/backend/internal/agent/process"
)

// 托管运行时（node / Python）**只经 PATH 注入** claude 子进程。
//
// 这条测试钉住三件事：
//  1. 注入真的发生（extraPathDirs 的结果进了 PATH）；
//  2. 托管目录排在系统目录**前面**（否则 `python3` 会解析到系统那个
//     EXTERNALLY-MANAGED 解释器，`node` 会解析到应用商店那份）；
//  3. 已有的 PATH 内容一个不丢（claude 的 bash 工具还要找 git/bash/ripgrep）。
//
// 不注入时的症状很容易被误判：模型在 Bash 里 `python3 -c "import docx"` 报
// ModuleNotFoundError，看起来像「库没装」，实际是「注入没发生」。
func TestExtraPathDirsArePrepended(t *testing.T) {
	base := process.CleanEnv(os.Environ(), "/tmp/home", "/tmp/cwd")
	dirs := []string{"/data/runtime/node/26.14.0/bin", "/data/runtime/python/office-venv/bin"}
	got := process.PrependPath(base, dirs...)

	var path string
	for _, kv := range got {
		if strings.HasPrefix(kv, "PATH=") {
			path = strings.TrimPrefix(kv, "PATH=")
			break
		}
	}
	if path == "" {
		t.Fatal("没有 PATH")
	}
	parts := strings.Split(path, ":")
	if len(parts) < 2 {
		t.Fatalf("PATH 太短: %s", path)
	}
	if parts[0] != dirs[0] || parts[1] != dirs[1] {
		t.Fatalf("托管目录应排在最前，得到 %v", parts[:3])
	}
	// 原有条目必须还在（bwrap 目录、nodejs、/usr/bin 都可能被用到）。
	for _, want := range []string{"/usr/bin", "/bin"} {
		found := false
		for _, p := range parts {
			if p == want {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("原有 PATH 条目 %s 丢了：%v", want, parts)
		}
	}
}

// 重复注入不该让 PATH 越拼越长（每次建会话都会调一次）。
func TestPrependPathDedupes(t *testing.T) {
	dir := "/data/runtime/python/office-venv/bin"
	base := []string{"PATH=/usr/bin:/bin"}
	once := process.PrependPath(base, dir)
	twice := process.PrependPath(once, dir)
	var p1, p2 string
	for _, kv := range once {
		if strings.HasPrefix(kv, "PATH=") {
			p1 = kv
		}
	}
	for _, kv := range twice {
		if strings.HasPrefix(kv, "PATH=") {
			p2 = kv
		}
	}
	if p1 != p2 {
		t.Fatalf("重复注入改变了 PATH：\n%s\n%s", p1, p2)
	}
	if strings.Count(p2, dir) != 1 {
		t.Fatalf("同一目录出现了多次: %s", p2)
	}
}

// 空目录列表应原样返回（没装运行时的情况）。
func TestPrependPathNoDirs(t *testing.T) {
	base := []string{"PATH=/usr/bin"}
	got := process.PrependPath(base)
	if len(got) != 1 || got[0] != "PATH=/usr/bin" {
		t.Fatalf("没有目录时不该改动：%v", got)
	}
}
