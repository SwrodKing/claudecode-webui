package sandboxbin

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// debBaseURL 是 Debian 软件包的下载根。
//
// 用镜像而不是官方 CDN：国内直连 deb.debian.org 常常几十 KB/s，而国内镜像
// （USTC / 清华）实测能到 MB/s。bwrap 只有 47KB，但同一条路以后还要装别的。
const debBaseURL = "https://mirrors.ustc.edu.cn/debian"

// bwrapVersion 是钉住的 bubblewrap 版本（Debian bookworm 的 0.8.0）。
//
// 钉版本的理由与 browserbin.PlaywrightVersion 一致：它是产品承诺，不是「跟着
// latest 走」——新版可能依赖更新的 glibc / libcap，而 NAS 上是 Debian 12。
const bwrapVersion = "0.8.0-2+deb12u1"

// debSHA256 是各架构 deb 的 SHA-256（取自 Debian 官方 Packages 索引）。
//
// **必须校验**：与 claudebin 的 `dist.integrity` 同一条口径——镜像都是第三方，
// 「能下载」不等于「可信」，而这个包解出来的是一个会被 claude 用来隔离命令的
// 可执行文件。换包/截断/镜像返回 HTML 错误页都会在这里失败，而不是等到 bwrap
// 跑起来才表现成别的样子。
//
// 升级 bwrapVersion 时两张表要一起改，`sandboxbin_test.go` 会钉住这条。
var debSHA256 = map[string]string{
	"amd64": "3cc9134a3286ad01a323dcd924ba123eb634cefaeec82d774257e06308aeaadb",
	"arm64": "d044ba1d7961d835669035fcd1e11121f1dc960a1a2e1c6489a93ea44e083557",
}

// archName 把 Go 的 GOARCH 映射成 Debian 的包架构名。
func archName() (string, error) {
	switch runtime.GOARCH {
	case "amd64":
		return "amd64", nil
	case "arm64":
		return "arm64", nil
	}
	return "", fmt.Errorf("sandboxbin: 不支持的架构 %s", runtime.GOARCH)
}

// debURL 拼出 bubblewrap 的 .deb 地址。
//
// 路径形状取自 Debian pool 的约定：pool/main/<首字母>/<包名>/<包名>_<版本>_<架构>.deb。
func debURL() (string, error) {
	arch, err := archName()
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%s/pool/main/b/bubblewrap/bubblewrap_%s_%s.deb", debBaseURL, bwrapVersion, arch), nil
}

// Install 下载并安装 bwrap 到托管目录，返回安装后的状态。
//
// 流程：下载 .deb → 解出 data.tar.xz → 解 xz → 从 tar 里取 usr/bin/bwrap →
// 落到托管目录 → 跑一次 --version 自检。任一步失败都直接返回原因，不留半截文件。
//
// **同步接口，没有进度状态**：bwrap 只有 47KB，实测 0.14 秒就装完。与内置浏览器
// 那条（真有几 MB 要下载，必须后台任务 + 轮询 phase）不是同一类，摆一套 phase
// 只会多一份没人消费的状态。
func (m *Manager) Install(ctx context.Context) (Status, error) {
	m.mu.Lock()
	if m.installing {
		m.mu.Unlock()
		return m.Probe(ctx), ErrBusy
	}
	m.installing = true
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		m.installing = false
		m.mu.Unlock()
	}()

	if err := m.install(ctx, m.client); err != nil {
		return m.Probe(ctx), err
	}
	return m.Probe(ctx), nil
}

func (m *Manager) install(ctx context.Context, client *http.Client) error {
	src, err := debURL()
	if err != nil {
		return err
	}
	if client == nil {
		// 兜底也不能是裸 client：Manager 总是带着代理感知的那个 client，
		// 走到这里只可能是单测里手工构造的 Manager。
		client = &http.Client{Timeout: 5 * time.Minute, Transport: &http.Transport{Proxy: proxyForRequest}}
	}

	if err := os.MkdirAll(m.dir, 0o755); err != nil {
		return fmt.Errorf("sandboxbin: 建目录失败: %w", err)
	}

	// 下载到临时文件再改名：中途失败不会留下一个看起来能用的半截二进制。
	tmp, err := os.CreateTemp(m.dir, ".bwrap-*")
	if err != nil {
		return fmt.Errorf("sandboxbin: 建临时文件失败: %w", err)
	}
	tmpPath := tmp.Name()
	defer func() {
		tmp.Close()
		os.Remove(tmpPath)
	}()

	// 下载的同时算摘要，下完立刻比对：先落盘再读一遍会让 47KB 的包多一次 I/O，
	// 更重要的是**在解包之前**就挡住被换掉的包。
	h := sha256.New()
	if err := download(ctx, client, src, io.MultiWriter(tmp, h)); err != nil {
		return err
	}
	arch, err := archName()
	if err != nil {
		return err
	}
	if want := debSHA256[arch]; want != "" {
		if got := hex.EncodeToString(h.Sum(nil)); got != want {
			return fmt.Errorf("sandboxbin: 软件包校验失败（%s），镜像可能已被替换", got[:16])
		}
	}

	bin, err := extractBwrap(ctx, tmpPath)
	if err != nil {
		return err
	}

	dst := m.managedPath()
	// **先写临时文件再 rename**，不要直接 os.WriteFile 到 dst：
	//   - 已装过的 bwrap 可能正被一个 claude 会话的沙箱用着，原地覆写会得到
	//     `text file busy`（重装/升级时必现，而用户点的正是「重新安装」）；
	//   - rename 是原子的，CLI 不会读到一份写了一半的可执行文件。
	// 临时文件必须与 dst 同目录：跨文件系统 rename 会失败。
	stage, err := os.CreateTemp(m.dir, ".bwrap-install-*")
	if err != nil {
		return fmt.Errorf("sandboxbin: 建临时文件失败: %w", err)
	}
	stagePath := stage.Name()
	if _, err := stage.Write(bin); err != nil {
		stage.Close()
		os.Remove(stagePath)
		return fmt.Errorf("sandboxbin: 写临时文件失败: %w", err)
	}
	if err := stage.Close(); err != nil {
		os.Remove(stagePath)
		return fmt.Errorf("sandboxbin: 写临时文件失败: %w", err)
	}
	if err := os.Chmod(stagePath, 0o755); err != nil {
		os.Remove(stagePath)
		return fmt.Errorf("sandboxbin: 设置权限失败: %w", err)
	}

	// 装完先跑一次：架构不对、缺动态库都在这里暴露，而不是等会话起不来。
	// **在 rename 之前自检**：自检不过就不该让 dst 指向一份跑不起来的二进制
	// ——那会让「已经装好的那份」被一份坏的顶掉。
	if _, err := runVersion(ctx, stagePath); err != nil {
		os.Remove(stagePath)
		return fmt.Errorf("sandboxbin: 装好的 bwrap 跑不起来: %w", err)
	}
	if err := os.Rename(stagePath, dst); err != nil {
		os.Remove(stagePath)
		return fmt.Errorf("sandboxbin: 写入 %s 失败: %w", dst, err)
	}
	return nil
}

// download 把 url 拉进 dst。
//
// **必须带 User-Agent**：实测 USTC 镜像对空 UA 直接回 403（curl 默认有 UA 所以
// 看不出问题），而 Go 的 http.Client 不发 UA 时请求头里就没有这一项。这条不是
// 可选的礼貌，缺了它整个下载都拿不到。
func download(ctx context.Context, client *http.Client, url string, dst io.Writer) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return fmt.Errorf("sandboxbin: %w", err)
	}
	req.Header.Set("User-Agent", userAgent)
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("sandboxbin: 下载失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("sandboxbin: 下载失败: %s", resp.Status)
	}
	// **限体积**：正常的 deb 只有 47KB，而没有上限时一个被换掉的镜像（或一个
	// 返回在线视频站首页的错误路由）能把 NAS 的磁盘写满——这条路径由界面按钮触发、
	// 没有人在旁边盯着进度条。
	n, err := io.Copy(dst, io.LimitReader(resp.Body, maxDebBytes+1))
	if err != nil {
		return fmt.Errorf("sandboxbin: 下载中断: %w", err)
	}
	if n > maxDebBytes {
		return fmt.Errorf("sandboxbin: 软件包超过 %d MB，已中止", maxDebBytes>>20)
	}
	return nil
}

// maxDebBytes 是 deb 下载的体积上限（bwrap 实际约 47KB，留足余量）。
const maxDebBytes = 32 << 20

// userAgent 是下载请求用的标识。
const userAgent = "ccweb-sandbox-installer"

// extractBwrap 从 .deb 里取出 usr/bin/bwrap 的字节。
//
// .deb 是一个 **ar 归档**：全局头 `!<arch>\n`，之后每个成员是 60 字节的固定头
// （名字 16 / 时间 12 / uid 6 / gid 6 / 权限 8 / 长度 10 / 魔术 2）+ 数据，
// 数据按偶数对齐。格式够简单，Go 自己解就行——**不依赖系统的 `ar`**：精简系统上
// 未必有它，而 `ar` 本身对我们只是一个 60 字节的解析器。
//
// 成员 data.tar.{xz,gz} 再解一层。xz 用**系统命令**：Go 标准库没有 xz，而项目
// 约定零依赖（不引纯 Go 的 xz 库）。gzip 走标准库。
func extractBwrap(ctx context.Context, debPath string) ([]byte, error) {
	f, err := os.Open(debPath)
	if err != nil {
		return nil, fmt.Errorf("sandboxbin: %w", err)
	}
	defer f.Close()

	data, err := arMember(f, "data.tar")
	if err != nil {
		return nil, err
	}

	var tarStream io.Reader
	switch {
	case bytes.HasPrefix(data[:min(6, len(data))], []byte{0xfd, '7', 'z', 'X', 'Z', 0x00}):
		// xz：交给系统命令。`xz -dc` 从 stdin 读、写 stdout。
		out, err := runXz(ctx, data)
		if err != nil {
			return nil, err
		}
		tarStream = bytes.NewReader(out)
	case bytes.HasPrefix(data[:min(2, len(data))], []byte{0x1f, 0x8b}):
		zr, err := gzip.NewReader(bytes.NewReader(data))
		if err != nil {
			return nil, fmt.Errorf("sandboxbin: gzip 解压失败: %w", err)
		}
		defer zr.Close()
		tarStream = zr
	default:
		// 未压缩的 data.tar
		tarStream = bytes.NewReader(data)
	}

	return bwrapFromTar(tarStream)
}

// arMember 按名字取出一个 ar 成员的数据（名字允许带后缀，如 data.tar.xz）。
func arMember(r io.Reader, want string) ([]byte, error) {
	br := bufio.NewReader(r)
	magic := make([]byte, 8)
	if _, err := io.ReadFull(br, magic); err != nil {
		return nil, fmt.Errorf("sandboxbin: 不是 deb（读不到 ar 头）: %w", err)
	}
	if string(magic) != "!<arch>\n" {
		return nil, errors.New("sandboxbin: 不是 deb（ar 头不匹配）")
	}
	for {
		hdr := make([]byte, 60)
		if _, err := io.ReadFull(br, hdr); err != nil {
			if errors.Is(err, io.EOF) {
				return nil, fmt.Errorf("sandboxbin: deb 里没有 %s", want)
			}
			return nil, fmt.Errorf("sandboxbin: 读 ar 成员头失败: %w", err)
		}
		name := strings.TrimSpace(string(hdr[0:16]))
		// 长度字段左对齐、右侧补空格（真实 deb 的格式），但用 TrimSpace 两向都容错：
		// 手造的归档可能补在左边，而这里多容一点不会把合法输入判错。
		sizeText := strings.TrimSpace(string(hdr[48:58]))
		size, err := strconv.ParseInt(sizeText, 10, 64)
		if err != nil || size < 0 {
			return nil, fmt.Errorf("sandboxbin: ar 成员长度非法（%q）", sizeText)
		}
		if strings.HasPrefix(name, want) {
			buf := make([]byte, size)
			if _, err := io.ReadFull(br, buf); err != nil {
				return nil, fmt.Errorf("sandboxbin: 读 ar 成员 %s 失败: %w", name, err)
			}
			return buf, nil
		}
		if _, err := io.CopyN(io.Discard, br, size); err != nil {
			return nil, fmt.Errorf("sandboxbin: 跳过 ar 成员失败: %w", err)
		}
		// 数据按偶数对齐：长度为奇数时后面有一个填充字节。
		if size%2 == 1 {
			if _, err := br.Discard(1); err != nil {
				return nil, fmt.Errorf("sandboxbin: 跳过对齐字节失败: %w", err)
			}
		}
	}
}

// runXz 用系统的 `xz -dc` 解压。
//
// 为什么调系统命令：Go 标准库没有 xz，引一个纯 Go 的 xz 库就破了本项目的零依赖
// 约定。`xz` 在 Debian 上是基础包（连精简镜像都带），依赖只有 liblzma。
// 找不到时把原因说清楚——那是「这台机器装不了沙箱」，不是我们的 bug。
func runXz(ctx context.Context, data []byte) ([]byte, error) {
	xz, err := exec.LookPath("xz")
	if err != nil {
		return nil, errors.New("sandboxbin: 需要系统的 xz 来解 deb（未找到 xz 命令）")
	}
	cmd := exec.CommandContext(ctx, xz, "-dc")
	cmd.Stdin = bytes.NewReader(data)
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(errBuf.String())
		if msg == "" {
			return nil, fmt.Errorf("sandboxbin: xz 解压失败: %w", err)
		}
		return nil, fmt.Errorf("sandboxbin: xz 解压失败: %v（%s）", err, msg)
	}
	return out.Bytes(), nil
}

// bwrapFromTar 从 tar 流里取出 usr/bin/bwrap。
//
// 只认这一个成员：deb 里还有 changelog / man / 依赖库，我们只要那个二进制。
// 解出来的字节通常 ~70KB，整份读进内存没有压力。
func bwrapFromTar(r io.Reader) ([]byte, error) {
	tr := tar.NewReader(r)
	for {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil, errors.New("sandboxbin: deb 里没有 usr/bin/bwrap")
		}
		if err != nil {
			return nil, fmt.Errorf("sandboxbin: 读 tar 失败: %w", err)
		}
		if h.Typeflag != tar.TypeReg {
			continue
		}
		if strings.TrimPrefix(h.Name, "./") == "usr/bin/bwrap" {
			buf := make([]byte, h.Size)
			if _, err := io.ReadFull(tr, buf); err != nil {
				return nil, fmt.Errorf("sandboxbin: 读 bwrap 失败: %w", err)
			}
			return buf, nil
		}
	}
}
