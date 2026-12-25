// 本文件处理一类「官方构建假设宿主装齐了共享库」的问题。
//
// 实测（2026-12，这台 fnOS / Debian 12）：node-v26.15.1-linux-x64 的 ELF 里有
//
//	DT_NEEDED: libatomic.so.1
//	DT_RPATH : None
//	DT_RUNPATH: None
//
// 也就是动态加载器只会去系统搜索路径找它，而 Debian 12 默认**不装** libatomic1。
// 于是「下载成功、解包成功、一跑就 exit 127」：
//
//	error while loading shared libraries: libatomic.so.1: cannot open shared object file
//
// 安装流程把「跑不起来」判成失败并删掉刚解包的目录 —— 用户看到的是「node 装不上」，
// 而且重试多少次都一样：宿主缺库这件事不会自己变。node 24 的构建不链接 libatomic
// （同一台机器实测缺库数 0），所以「换版本能装上」只是碰巧绕开了，根因还在。
//
// 修法与 sandboxbin 取 bwrap 同一条口径：**从 Debian 镜像取那一个库、校验 sha256、
// 解进托管目录**，不 apt、不写 /usr/lib、不依赖宿主有没有装。区别只在「怎么让 node
// 找到它」：ELF 里没有 RUNPATH，把 .so 放在二进制旁边不够（实测仍然找不到），所以
// 装一个三行的启动器 bin/node → node.real，由它把 ../lib 放进 LD_LIBRARY_PATH。
//
// 启动器不是权宜之计而是更稳的一层：无论从 PATH、绝对路径，还是 npm 的
// `#!/usr/bin/env node` 进来，都要经过它，不必要求每个消费方各自记得设环境变量
// （officebin / browserbin / 模型自己敲的 bash 都是不同的调用方）。
package runtimebin

import (
	"archive/tar"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"ccweb/backend/internal/debfile"
)

// debBaseURL 与 sandboxbin 用同一个镜像。
//
// 国内直连 deb.debian.org 常常几十 KB/s，USTC 实测 MB/s；两者都是第三方，所以
// 下载后一律按官方 Packages 索引里的 sha256 校验（见 libatomicSHA256）。
const debBaseURL = "https://mirrors.ustc.edu.cn/debian"

// libatomicVersion 是 Debian bookworm 里 libatomic1 的当前版本（gcc-12 提供）。
//
// 钉版本而不是跟着 bookworm 走：这条路径每次安装都会跑，版本漂移意味着摘要表
// 与下载物对不上，表现成「昨天能装、今天装不上」。
const libatomicVersion = "12.2.0-14+deb12u1"

// libatomicSHA256 是各架构 libatomic1 deb 的 SHA-256。
//
// 取自 Debian 官方 Packages 索引（dists/bookworm/main/binary-<arch>/Packages），
// 与 mirrors.ustc.edu.cn 上实际下载到的文件实测逐字节一致。
//
// **必须校验**：与 sandboxbin 的 debSHA256 同一条口径——镜像都是第三方，
// 「能下载」不等于「可信」，而解出来的东西会被 node（进而被 playwright 与
// npm postinstall）加载。
var libatomicSHA256 = map[string]string{
	"amd64": "fbd4e154a6b444229ea002cc209df099209c0adc09102e5fd21239a3d2b55e2d",
	"arm64": "1693aa13ce2b30d061a519fc28b77b9bab8c8e45804ced5969d99821e1bc2159",
}

// hostLib 是「宿主可能没装、但我们可以自带」的一个共享库。
type hostLib struct {
	// Name 是动态加载器报出来的名字（`... loading shared libraries: <Name>`）。
	Name string
	// Pkg / PoolDir / Version 定位 Debian pool 里的那个 deb。
	Pkg     string
	PoolDir string
	Version string
	// File 是 deb 里 usr/lib/<triple>/ 下的真实文件（不是指向它的那个软链）。
	File string
	// SHA256 按 Debian 架构名索引。
	SHA256 map[string]string
}

// bundledLibs 是可自带的库清单。
//
// 目前只有 libatomic：它是实测唯一挡住安装的一个。留着表结构而不是写死一段
// if，是因为下一次遇到的会是别的库（libstdc++ / libnss3 之类），那时只需加一项。
var bundledLibs = []hostLib{
	{
		Name:    "libatomic.so.1",
		Pkg:     "libatomic1",
		PoolDir: "g/gcc-12",
		Version: libatomicVersion,
		File:    "libatomic.so.1.2.0",
		SHA256:  libatomicSHA256,
	},
}

// debArch 把 GOARCH 映射成 Debian 的包架构名。
func debArch() (string, error) {
	switch runtime.GOARCH {
	case "amd64":
		return "amd64", nil
	case "arm64":
		return "arm64", nil
	}
	return "", fmt.Errorf("%w: deb 没有 %s 的构建", ErrUnsupported, runtime.GOARCH)
}

// multiarchTriple 是 deb 里 usr/lib/ 下的多架构目录名。
func multiarchTriple(arch string) (string, error) {
	switch arch {
	case "amd64":
		return "x86_64-linux-gnu", nil
	case "arm64":
		return "aarch64-linux-gnu", nil
	}
	return "", fmt.Errorf("%w: 未知的 deb 架构 %s", ErrUnsupported, arch)
}

// debURL 拼出这个库的 deb 地址。
func (l hostLib) debURL(arch string) string {
	return fmt.Sprintf("%s/pool/main/%s/%s_%s_%s.deb", debBaseURL, l.PoolDir, l.Pkg, l.Version, arch)
}

// missingSharedLibs 从加载器的报错里抽缺失的库名。
//
// 真实输出形如：
//
//	/path/bin/node: error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory
//
// 一个进程也可能一次报多个库（每个一行）。解析不到就返回空——那种情况调用方
// 应当原样把输出报出去，而不是猜一个原因。
func missingSharedLibs(out string) []string {
	const marker = "loading shared libraries: "
	var libs []string
	seen := map[string]bool{}
	rest := out
	for {
		i := strings.Index(rest, marker)
		if i < 0 {
			return libs
		}
		rest = rest[i+len(marker):]
		j := strings.IndexByte(rest, ':')
		if j < 0 {
			return libs
		}
		name := strings.TrimSpace(rest[:j])
		rest = rest[j+1:]
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		libs = append(libs, name)
	}
}

// nodeLibDir 是随 node 一起托管的共享库目录。
//
// 用 node 自带的那层 `lib`（官方 tarball 本来就有 lib/node_modules）：不多造一层
// 目录，启动器里的相对路径也就不用跟着版本号变。
func (m *Manager) nodeLibDir() string { return filepath.Join(m.nodeRuntimeDir(), "lib") }

// nodeRealBin 是启动器背后那份真正的可执行文件。
func (m *Manager) nodeRealBin() string {
	return filepath.Join(m.nodeRuntimeDir(), "bin", "node.real")
}

// ensureNodeLibs 让刚解包的 node 真的能跑：缺什么库就自带什么。
//
// 先实跑一次 `node -v`，而不是「按已知清单预先塞库」：
//   - 宿主本来就装齐了库的机器上（比如装了 libatomic1 的），这里一次就过，
//     bin/node 保持原样，一处行为都不改；
//   - 只在真的报出缺库时才动手，报错也就能给出真实的那一条。
func (m *Manager) ensureNodeLibs(ctx context.Context, job *installJob) error {
	run := func() (string, error) {
		cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		defer cancel()
		return m.runCapture(cctx, m.env(), m.NodeBin(), "-v")
	}

	out, err := run()
	if err == nil {
		return nil
	}
	missing := missingSharedLibs(out)
	if len(missing) == 0 {
		// 不是缺库（架构不对、镜像给了个坏包、权限问题）：原样报出来，别猜。
		return fmt.Errorf("runtimebin: node 跑不起来（%s）: %w", strings.TrimSpace(out), err)
	}

	provided, err := m.provisionLibs(ctx, missing)
	if err != nil {
		return err
	}
	m.setPhase(job, PhaseInstalling, "已补齐 "+strings.Join(provided, "、")+"，正在重试")
	if out, err = run(); err != nil {
		return fmt.Errorf("runtimebin: 补齐 %s 后 node 仍跑不起来（%s）: %w",
			strings.Join(provided, "、"), strings.TrimSpace(out), err)
	}
	return nil
}

// provisionLibs 把 missing 里能自带的库取进托管目录，装好启动器，返回补齐的库名。
//
// 一个都补不上时返回的错误要能直接给用户看：说清「缺哪个库、这台机器怎么修」。
func (m *Manager) provisionLibs(ctx context.Context, missing []string) ([]string, error) {
	arch, err := debArch()
	if err != nil {
		return nil, err
	}
	var provided, unknown []string
	for _, name := range missing {
		lib, ok := findBundledLib(name)
		if !ok {
			unknown = append(unknown, name)
			continue
		}
		if err := m.installLib(ctx, lib, arch); err != nil {
			return nil, err
		}
		provided = append(provided, name)
	}
	if len(unknown) > 0 {
		return provided, fmt.Errorf(
			"runtimebin: 宿主缺少共享库 %s，而本应用只能自带 %s；"+
				"请在这台机器上安装对应软件包（Debian: apt-get install libatomic1）后重试",
			strings.Join(unknown, "、"), bundledLibNames())
	}
	if len(provided) == 0 {
		return nil, fmt.Errorf("runtimebin: 缺共享库 %s，但没有可自带的对应版本", strings.Join(missing, "、"))
	}
	// 库就位之后再换启动器：中途失败的话 bin/node 还是原样，不会留下一个指向
	// 不存在 node.real 的壳。
	if err := m.installNodeLauncher(); err != nil {
		return nil, err
	}
	return provided, nil
}

func findBundledLib(name string) (hostLib, bool) {
	for _, l := range bundledLibs {
		if l.Name == name {
			return l, true
		}
	}
	return hostLib{}, false
}

func bundledLibNames() string {
	names := make([]string, 0, len(bundledLibs))
	for _, l := range bundledLibs {
		names = append(names, l.Name)
	}
	return strings.Join(names, "、")
}

// installLib 下载一个库的 deb、校验摘要、把它解进 nodeLibDir。
func (m *Manager) installLib(ctx context.Context, lib hostLib, arch string) error {
	want := lib.SHA256[arch]
	if want == "" {
		return fmt.Errorf("%w: 没有 %s 在 %s 上的摘要", ErrUnsupported, lib.Pkg, arch)
	}
	if err := os.MkdirAll(m.nodeLibDir(), 0o755); err != nil {
		return fmt.Errorf("runtimebin: 创建库目录: %w", err)
	}

	tmp := filepath.Join(m.root, ".tmp-"+lib.Pkg+"-"+arch+".deb")
	if err := m.fetchVerified(ctx, lib.debURL(arch), tmp, want); err != nil {
		return err
	}
	defer os.Remove(tmp)

	f, err := os.Open(tmp)
	if err != nil {
		return fmt.Errorf("runtimebin: 打开 deb: %w", err)
	}
	defer f.Close()
	data, err := debfile.Member(f, "data.tar")
	if err != nil {
		return fmt.Errorf("runtimebin: %s: %w", lib.Pkg, err)
	}
	tr, err := debfile.TarReader(ctx, data)
	if err != nil {
		return fmt.Errorf("runtimebin: %s: %w", lib.Pkg, err)
	}
	defer tr.Close()

	dst := filepath.Join(m.nodeLibDir(), lib.File)
	if err := extractOneFromTar(tr, lib.File, dst); err != nil {
		return fmt.Errorf("runtimebin: %s: %w", lib.Pkg, err)
	}
	// 加载器要的是 SONAME（libatomic.so.1），deb 里那份是带补丁号的真名。
	link := filepath.Join(m.nodeLibDir(), lib.Name)
	_ = os.Remove(link)
	if err := os.Symlink(lib.File, link); err != nil {
		return fmt.Errorf("runtimebin: 创建 %s 的软链: %w", lib.Name, err)
	}
	return nil
}

// extractOneFromTar 从 tar 流里取出 basename 等于 name 的普通文件，写到 dst。
func extractOneFromTar(r io.Reader, name, dst string) error {
	tf := tar.NewReader(r)
	for {
		h, err := tf.Next()
		if errors.Is(err, io.EOF) {
			return fmt.Errorf("deb 里没有 %s", name)
		}
		if err != nil {
			return fmt.Errorf("读 deb 内容: %w", err)
		}
		if h.Typeflag != tar.TypeReg {
			continue
		}
		if filepath.Base(strings.TrimPrefix(h.Name, "./")) != name {
			continue
		}
		out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			return fmt.Errorf("写 %s: %w", dst, err)
		}
		if _, err := io.Copy(out, tf); err != nil {
			out.Close()
			return fmt.Errorf("写 %s: %w", dst, err)
		}
		return out.Close()
	}
}

// nodeLauncher 是装到 bin/node 的那段脚本。
//
// `env LD_LIBRARY_PATH=...` 而不是 `export`：多一行都不该让 node 的启动路径变长。
// 前缀空值时不留一个尾随冒号（那会把当前目录塞进库搜索路径，是个已知的安全坑）。
const nodeLauncher = `#!/bin/sh
# 由 runtimebin 生成：node 官方构建硬链接了宿主没装的共享库（见 syslib.go），
# 副本放在 ../lib，靠 LD_LIBRARY_PATH 交给动态加载器 —— ELF 里没有 RUNPATH，
# 只把 .so 放在二进制旁边不会被找到（实测）。
HERE=$(cd "$(dirname "$0")" && pwd)
LIB="$HERE/../lib"
# 归一成绝对路径再交给加载器：路径里带 .. 虽然能用，但一旦有人把 LD_LIBRARY_PATH
# 原样打进日志或诊断信息，读的人就得自己去拼。目录还不存在时保持原样（不 cd 进去失败）。
if [ -d "$LIB" ]; then LIB=$(cd "$LIB" && pwd); fi
exec env LD_LIBRARY_PATH="$LIB${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" "$HERE/node.real" "$@"
`

// installNodeLauncher 把 bin/node 换成启动器，真身改名为 node.real。
//
// 幂等：已经换过（node.real 在）就不重复改名，只刷新脚本内容。
func (m *Manager) installNodeLauncher() error {
	bin := m.NodeBin()
	real := m.nodeRealBin()
	if _, err := os.Stat(real); err != nil {
		if err := os.Rename(bin, real); err != nil {
			return fmt.Errorf("runtimebin: 备份 node 可执行文件: %w", err)
		}
		if err := os.Chmod(real, 0o755); err != nil {
			return fmt.Errorf("runtimebin: 设置 node.real 权限: %w", err)
		}
	}
	if err := os.WriteFile(bin, []byte(nodeLauncher), 0o755); err != nil {
		return fmt.Errorf("runtimebin: 写 node 启动器: %w", err)
	}
	return nil
}
