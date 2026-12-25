package runtimebin

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 这条测试**默认跳过**：它真的会下载 35MB 的 node 归档与 9KB 的 libatomic deb。
//
// 打开方式：
//
//	CCWEB_RUNTIME_REAL_INSTALL=1 go test ./internal/runtimebin/ -run TestRealNodeInstall -v
//
// 它守的是这次修好的那个根因：宿主缺 libatomic.so.1 时，安装必须仍然成功
// （把库自带进托管目录 + 装启动器），而不是 exit 127 之后把整棵目录删掉、
// 界面上只剩一句「托管 npm 跑不起来」。
//
// 为什么必须有一条真跑的：这条链路上每一步都能被单测「看起来验证过」——
// 下载有 fetchVerified 的 httptest、解包有手造的 tar、启动器有假 node.real。
// 但「宿主缺库」这件事只有真的在这样一台机器上装一次才会暴露，而它正是
// 用户点了安装之后看到失败的那个路径。
func TestRealNodeInstall(t *testing.T) {
	if os.Getenv("CCWEB_RUNTIME_REAL_INSTALL") != "1" {
		t.Skip("设 CCWEB_RUNTIME_REAL_INSTALL=1 才跑（会真的下载 node 归档）")
	}
	if !Supported() {
		t.Skip("本平台不支持托管运行时")
	}

	m, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := m.StartInstall(TargetNode); err != nil {
		t.Fatalf("StartInstall: %v", err)
	}

	deadline := time.Now().Add(10 * time.Minute)
	for {
		st := m.Status()
		if !st.Running {
			if st.Install.Node.Phase != PhaseDone {
				t.Fatalf("node 安装没成功：phase=%q error=%q", st.Install.Node.Phase, st.Install.Node.Error)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("安装超时（10 分钟）")
		}
		time.Sleep(500 * time.Millisecond)
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()

	// 1) node 本体要能跑，且版本就是钉死的那个。
	out, err := m.runCapture(ctx, m.env(), m.NodeBin(), "-v")
	if err != nil {
		t.Fatalf("node -v 失败: %v（%s）", err, out)
	}
	if got := strings.TrimSpace(out); got != "v"+NodeVersion {
		t.Fatalf("node 版本不对：%q（期望 v%s）", got, NodeVersion)
	}

	// 2) npm 要能跑。它走 `#!/usr/bin/env node`，所以这一条同时证明启动器在
	//    「PATH 里没有别处 node」的情形下也被 npm 找到了。
	if out, err = m.runCapture(ctx, m.env(), m.NodeBin(), m.NpmBin(), "--version"); err != nil {
		t.Fatalf("托管 npm 跑不起来: %v（%s）", err, out)
	}

	// 3) 宿主缺库时必须自带：库文件与启动器都在，并且 node.real 与 bin/node 不是同一个。
	if _, err := os.Stat(m.nodeRealBin()); err != nil {
		t.Fatalf("缺库的宿主上应当装出启动器（node.real 缺席）: %v", err)
	}
	launcher, err := os.ReadFile(m.NodeBin())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(launcher), "LD_LIBRARY_PATH") {
		t.Fatalf("bin/node 应当是把 ../lib 交给加载器的启动器：%q", launcher)
	}
	entries, err := os.ReadDir(m.nodeLibDir())
	if err != nil {
		t.Fatalf("库目录不存在: %v", err)
	}
	found := false
	for _, e := range entries {
		if e.Name() == "libatomic.so.1" {
			found = true
		}
	}
	if !found {
		t.Fatalf("库目录里应当有 libatomic.so.1，实际 %v", names(entries))
	}

	// 4) 装完之后 npm 的相对符号链接仍指向 lib/node_modules（解包没丢符号链接）。
	link := filepath.Join(m.nodeRuntimeDir(), "bin", "npm")
	if target, err := os.Readlink(link); err == nil && !strings.Contains(target, "npm-cli.js") {
		t.Fatalf("bin/npm 的符号链接被解包破坏了：%s", target)
	}
}

func names(entries []os.DirEntry) []string {
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		out = append(out, e.Name())
	}
	return out
}
