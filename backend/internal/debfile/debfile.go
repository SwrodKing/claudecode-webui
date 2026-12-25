// Package debfile 读 Debian 二进制包（.deb）里的成员。
//
// .deb 是一个 **ar 归档**：全局头 `!<arch>\n`，之后每个成员是 60 字节的固定头
// （名字 16 / 时间 12 / uid 6 / gid 6 / 权限 8 / 长度 10 / 魔术 2）+ 数据，
// 数据按偶数对齐。里面装的是 `debian-binary`、`control.tar.*`、`data.tar.*`。
//
// 为什么自己解析：**不依赖系统的 `ar`**——精简系统上未必有它，而 `ar` 对我们
// 只是一个 60 字节的解析器。xz 仍交给系统命令：Go 标准库没有 xz，引一个纯 Go
// 的 xz 库会破本项目的零依赖约定（`xz` 在 Debian 上是基础包，连精简镜像都带）。
//
// 抽成独立包而不是各写一份：sandboxbin 取 bwrap、runtimebin 取 libatomic 走的
// 是同一条「下载 deb → 找 data.tar → 解开 → 按名取文件」的路。两处各写一份解析器，
// 等于把同一段 60 字节头的算术维护两遍（其中一处改错不会有人发现）。
package debfile

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strconv"
	"strings"
)

// ArMagic 是 ar 归档的全局头。
const ArMagic = "!<arch>\n"

// Member 按名字前缀取出一个 ar 成员的数据（名字允许带后缀，如 data.tar.xz）。
func Member(r io.Reader, want string) ([]byte, error) {
	br := bufio.NewReader(r)
	head := make([]byte, len(ArMagic))
	if _, err := io.ReadFull(br, head); err != nil {
		return nil, fmt.Errorf("不是 deb（读不到 ar 头）: %w", err)
	}
	if string(head) != ArMagic {
		return nil, errors.New("不是 deb（ar 头不匹配）")
	}
	for {
		hdr := make([]byte, 60)
		if _, err := io.ReadFull(br, hdr); err != nil {
			if errors.Is(err, io.EOF) {
				return nil, fmt.Errorf("deb 里没有 %s", want)
			}
			return nil, fmt.Errorf("读 ar 成员头失败: %w", err)
		}
		name := strings.TrimSpace(string(hdr[0:16]))
		// 长度字段左对齐、右侧补空格（真实 deb 的格式），但用 TrimSpace 两向都容错：
		// 手造的归档可能补在左边，而这里多容一点不会把合法输入判错。
		sizeText := strings.TrimSpace(string(hdr[48:58]))
		size, err := strconv.ParseInt(sizeText, 10, 64)
		if err != nil || size < 0 {
			return nil, fmt.Errorf("ar 成员长度非法（%q）", sizeText)
		}
		if strings.HasPrefix(name, want) {
			buf := make([]byte, size)
			if _, err := io.ReadFull(br, buf); err != nil {
				return nil, fmt.Errorf("读 ar 成员 %s 失败: %w", name, err)
			}
			return buf, nil
		}
		if _, err := io.CopyN(io.Discard, br, size); err != nil {
			return nil, fmt.Errorf("跳过 ar 成员失败: %w", err)
		}
		// 数据按偶数对齐：长度为奇数时后面有一个填充字节。
		if size%2 == 1 {
			if _, err := br.Discard(1); err != nil {
				return nil, fmt.Errorf("跳过对齐字节失败: %w", err)
			}
		}
	}
}

// TarReader 把 `data.tar` / `data.tar.xz` / `data.tar.gz` 的内容包成一个 tar 流。
//
// xz 用系统命令（见包注释），gzip 走标准库，未压缩的直接读。
// gzip 的情形返回的 ReadCloser 必须 Close；xz/未压缩那两个是无操作的 NopCloser。
func TarReader(ctx context.Context, data []byte) (io.ReadCloser, error) {
	switch {
	case bytes.HasPrefix(data, []byte{0xfd, '7', 'z', 'X', 'Z', 0x00}):
		out, err := ExtractXZ(ctx, data)
		if err != nil {
			return nil, err
		}
		return io.NopCloser(bytes.NewReader(out)), nil
	case bytes.HasPrefix(data, []byte{0x1f, 0x8b}):
		zr, err := gzip.NewReader(bytes.NewReader(data))
		if err != nil {
			return nil, fmt.Errorf("gzip 解压失败: %w", err)
		}
		return zr, nil
	default:
		return io.NopCloser(bytes.NewReader(data)), nil
	}
}

// ExtractXZ 用系统的 `xz -dc` 解压。
//
// 为什么调系统命令：Go 标准库没有 xz，引一个纯 Go 的 xz 库就破了本项目的零依赖
// 约定。`xz` 在 Debian 上是基础包（连精简镜像都带），依赖只有 liblzma。
// 找不到时把原因说清楚——那是「这台机器装不了这个组件」，不是我们的 bug。
func ExtractXZ(ctx context.Context, data []byte) ([]byte, error) {
	xz, err := exec.LookPath("xz")
	if err != nil {
		return nil, errors.New("需要系统的 xz 来解 deb（未找到 xz 命令）")
	}
	cmd := exec.CommandContext(ctx, xz, "-dc")
	cmd.Stdin = bytes.NewReader(data)
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(errBuf.String())
		if msg == "" {
			return nil, fmt.Errorf("xz 解压失败: %w", err)
		}
		return nil, fmt.Errorf("xz 解压失败: %v（%s）", err, msg)
	}
	return out.Bytes(), nil
}
