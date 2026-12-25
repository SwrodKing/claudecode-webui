package runtimebin

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// 加载器报错里要能准确抽出缺的库名。
//
// 守的是「归因」：同一个 exit 127，缺库与「架构不对」是两件事。抽不出来就必须
// 原样把输出报出去，不能猜一个原因去自带一个不相关的库。
//
// 真实输出（实测这台机器，node-v26.15.1-linux-x64 缺 libatomic1 时）：
//
//	/path/bin/node: error while loading shared libraries: libatomic.so.1: cannot open
//	shared object file: No such file or directory
func TestMissingSharedLibs(t *testing.T) {
	real := "/vol2/@appdata/ClaudeCode/runtime/node/26.15.1/bin/node: error while loading " +
		"shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory"
	if got := missingSharedLibs(real); len(got) != 1 || got[0] != "libatomic.so.1" {
		t.Fatalf("应抽出 libatomic.so.1，得到 %v", got)
	}

	// 多个库、多行：每个都要抽到，且不重复。
	multi := "a: error while loading shared libraries: libfoo.so.1: cannot open shared object file\n" +
		"b: error while loading shared libraries: libbar.so.2: cannot open shared object file\n" +
		"c: error while loading shared libraries: libfoo.so.1: cannot open shared object file"
	got := missingSharedLibs(multi)
	if len(got) != 2 || got[0] != "libfoo.so.1" || got[1] != "libbar.so.2" {
		t.Fatalf("多行应去重后按出现顺序给出两个库，得到 %v", got)
	}

	// 不是缺库的报错（架构不对、权限、坏包）→ 空，调用方原样上报。
	for _, s := range []string{
		"",
		"exec format error",
		"permission denied",
		"error while loading shared libraries",   // 没有冒号后的库名
		"error while loading shared libraries: ", // 库名为空
	} {
		if got := missingSharedLibs(s); len(got) != 0 {
			t.Fatalf("%q 不该抽出库名，得到 %v", s, got)
		}
	}
}

// 库清单与摘要表必须成对维护：只改版本不改摘要，下载完才发现对不上。
func TestBundledLibTablesCoverPlatform(t *testing.T) {
	if !Supported() {
		t.Skip("本平台不支持托管运行时")
	}
	arch, err := debArch()
	if err != nil {
		t.Fatalf("debArch: %v", err)
	}
	if _, err := multiarchTriple(arch); err != nil {
		t.Fatalf("multiarchTriple: %v", err)
	}
	for _, l := range bundledLibs {
		if l.Name == "" || l.Pkg == "" || l.PoolDir == "" || l.Version == "" || l.File == "" {
			t.Fatalf("库定义不完整：%+v", l)
		}
		sum := l.SHA256[arch]
		if len(sum) != 64 {
			t.Fatalf("%s 在 %s 上的 sha256 长度不对（%d）：%q", l.Pkg, arch, len(sum), sum)
		}
		// deb 里放的是带补丁号的真名，加载器要的是 SONAME：两者不能相同，
		// 否则 installLib 建的那个软链会指向自己。
		if l.File == l.Name {
			t.Fatalf("%s 的 File 与 Name 相同，软链会自指", l.Pkg)
		}
		// 地址形状取自 Debian pool 的约定。
		u := l.debURL(arch)
		if !strings.HasPrefix(u, debBaseURL+"/pool/main/") || !strings.HasSuffix(u, "_"+arch+".deb") {
			t.Fatalf("%s 的 deb 地址形状不对：%s", l.Pkg, u)
		}
	}
}

// 能自带的库要认得出来，别的要老实说不认识（这决定了错误信息是「我们补上」
// 还是「请你自己装」）。
func TestFindBundledLib(t *testing.T) {
	if _, ok := findBundledLib("libatomic.so.1"); !ok {
		t.Fatal("libatomic.so.1 应当在可自带清单里")
	}
	if _, ok := findBundledLib("libnss3.so"); ok {
		t.Fatal("没有自带的库不该被认成能自带")
	}
	if !strings.Contains(bundledLibNames(), "libatomic.so.1") {
		t.Fatalf("清单名串应包含 libatomic.so.1，得到 %q", bundledLibNames())
	}
}

// 一个都不认识时，错误必须能直接给用户看：说清缺哪个、这台机器怎么修。
func TestProvisionLibsExplainsUnknown(t *testing.T) {
	m, err := Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	_, err = m.provisionLibs(context.Background(), []string{"libnss3.so"})
	if err == nil {
		t.Fatal("无法自带的库应报错")
	}
	for _, want := range []string{"libnss3.so", "apt-get install", "libatomic.so.1"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("错误信息应包含 %q：%v", want, err)
		}
	}
}

// 启动器必须把 ../lib 放进 LD_LIBRARY_PATH，且幂等（重复调用不把 node.real 再改名）。
//
// 用假 node.real 验证：它把收到的 LD_LIBRARY_PATH 打出来，比断言脚本文本更接近
// 「真的会生效」。
func TestInstallNodeLauncherIdempotent(t *testing.T) {
	dir := t.TempDir()
	m, err := Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(m.nodeRuntimeDir(), "bin"), 0o755); err != nil {
		t.Fatal(err)
	}
	// 假 node：回报 LD_LIBRARY_PATH，便于断言启动器真的设了它。
	fake := "#!/bin/sh\nprintf '%s\\n' \"$LD_LIBRARY_PATH\"\n"
	if err := os.WriteFile(m.NodeBin(), []byte(fake), 0o755); err != nil {
		t.Fatal(err)
	}

	for i := 0; i < 2; i++ { // 第二次是幂等性检查
		if err := m.installNodeLauncher(); err != nil {
			t.Fatalf("第 %d 次 installNodeLauncher: %v", i+1, err)
		}
	}

	real := m.nodeRealBin()
	body, err := os.ReadFile(real)
	if err != nil {
		t.Fatalf("node.real 应当存在: %v", err)
	}
	if string(body) != fake {
		t.Fatalf("node.real 内容被改了：%q", body)
	}
	// bin/node 现在是脚本，不是原二进制。
	launcher, err := os.ReadFile(m.NodeBin())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(launcher), "LD_LIBRARY_PATH") || !strings.Contains(string(launcher), "node.real") {
		t.Fatalf("bin/node 应是启动器：%q", launcher)
	}

	// 库目录由 installLib 在装启动器之前建好（见 provisionLibs 的顺序），
	// 这里照同样的顺序造出来，否则启动器走的是「目录不存在、保持原样」那条分支。
	if err := os.MkdirAll(m.nodeLibDir(), 0o755); err != nil {
		t.Fatal(err)
	}
	wantLib := filepath.Join(m.nodeRuntimeDir(), "lib")

	out, err := m.runCapture(context.Background(), nil, m.NodeBin())
	if err != nil {
		t.Fatalf("启动器跑不起来: %v（%s）", err, out)
	}
	if got := strings.TrimSpace(out); got != wantLib {
		t.Fatalf("启动器应把 %s 放进 LD_LIBRARY_PATH，实际输出 %q", wantLib, got)
	}

	// 外部已经有 LD_LIBRARY_PATH 时追加在后面（不是覆盖），且不出现空的搜索项
	// （空项会被加载器当「当前目录」，是个已知的劫持面）。
	out, err = m.runCapture(context.Background(), []string{"LD_LIBRARY_PATH=/opt/x"}, m.NodeBin())
	if err != nil {
		t.Fatalf("带外部 LD_LIBRARY_PATH 跑不起来: %v", err)
	}
	if got := strings.TrimSpace(out); got != wantLib+":/opt/x" {
		t.Fatalf("外部 LD_LIBRARY_PATH 应被追加在后面，得到 %q", got)
	}
}
