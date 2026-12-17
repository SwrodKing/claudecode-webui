// Package officefonts 托管内置 Office 引擎要用的中文字体。
//
// 为什么必须有它：LibreOffice 的字体替换链只认**字族名能解析到**的字体，而 NAS 上
// 通常没有任何中文衬线字体（实测本机 `fc-list :lang=zh` 只有 Droid Sans Fallback）。
// 中文文档里写的是「宋体」「楷体」，替换链走完落到 fontconfig，fontconfig 给出
// DejaVu Sans（没有中文字形）——整页全是豆腐块（□）。实测一份 .doc 申请表：
// 引擎报 `missingFonts: []`（它只检查字族名能否解析到*某个*字体），画出来一个字
// 都认不出。详见 docs/pitfalls/office-preview.md 4.28.3。
//
// 为什么用 Debian 的 fonts-noto-cjk 而不是 npm 上的字体包：
//   - npm 上的 `noto-serif-sc` 是 **woff2 网页切片**（707 个分片），LibreOffice 不认；
//   - Debian 那份是 OTC（TTC）合集，Regular + Bold 各一份、五个语言变体共享字形，
//     56MB 覆盖所需全部内容，且许可（OFL-1.1）明确允许再分发。
//
// 为什么要「抽出 SC face」：TTC 里 5 个 face 共享同一套 CFF 字形，只有 cmap 不同。
// 引擎选 face 时取第一个（JP），而 `--initial-font-family` / `--font-fallbacks` /
// `LANG=zh_CN` 都纠正不了它（实测），结果是**日文变体字形**（「直」「骨」等写法与
// 简体不同）。把它抽成独立 OTF 之后引擎就只有一个选择，实测选中 NotoSerifCJKsc。
//
// 产物落在 CCWEB_OFFICE_DIR/fonts/<版本>/，由 officebin 通过 `--font-directory`
// 传给引擎（**不能靠宿主 fontconfig**：引擎会生成一份私有 fonts.conf，注释里写明
// 「不声明字体目录，宿主字体被排除」，实测改 ~/.config/fontconfig 无效）。
package officefonts

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/netproxy"
)

var (
	proxyMu     sync.RWMutex
	proxySource = func() string { return "" }
)

// SetProxySource 接上「当前代理」的取值函数（装配层注入，与其它下载组件一致）。
func SetProxySource(fn func() string) {
	if fn == nil {
		return
	}
	proxyMu.Lock()
	proxySource = fn
	proxyMu.Unlock()
}

func currentProxy() string {
	proxyMu.RLock()
	defer proxyMu.RUnlock()
	return proxySource()
}

// PackageVersion 是钉住的 fonts-noto-cjk 包版本（Debian trixie）。
//
// 与引擎版本同一条口径：这是产品承诺的一部分，不跟着 latest 走——字形与 cmap
// 变化会直接改变「同一份文档渲染出来长什么样」。升级时 debSHA256 一起改。
const PackageVersion = "20240730+repack1-1"

// debURL 是软件包地址。与 sandboxbin 同一套镜像口径（国内直连官方 CDN 太慢），
// 但用清华源：实测 fonts-noto-cjk 从 USTC 拉是 1MB/s 上下，从清华更快。
const debURL = "https://mirrors.tuna.tsinghua.edu.cn/debian/pool/main/f/fonts-noto-cjk/fonts-noto-cjk_" + PackageVersion + "_all.deb"

// debSHA256 是这个包的 SHA-256（实测下载后计算）。
//
// **必须校验**：镜像都是第三方，而这个包解出来的字体会被 LibreOffice 拿去排版并
// 写进用户看到的 PDF。换包/截断/镜像返回 HTML 错误页都在这里失败，而不是等到
// 渲染出来一堆奇怪的字形。升级 PackageVersion 时这张表要一起改（有测试钉住）。
const debSHA256 = "f5dc28a754e17327d99f0a612134d92c8dd6187314ae967cb77f25df60860139"

// maxDebBytes 是下载体积上限（实际 56.6MB，留余量）。
const maxDebBytes = 200 << 20

// userAgent 是下载标识。**必须发**：实测部分镜像对空 UA 直接回 403
// （curl 默认有 UA 所以看不出问题，而 Go 的 client 不发时请求头里就没有这一项）。
const userAgent = "ccweb-office-fonts"

// debBaseURL 与 sandboxbin 分开写：那边装的是可执行文件（USTC 镜像），这边是
// 字体（清华镜像）。合成一个常量会逼着两边用同一个源。
var debBaseURL = ""

var (
	// ErrUnsupported 表示这平台不装中文字体。
	ErrUnsupported = errors.New("officefonts: 当前平台不支持托管中文字体")
	// ErrNotInstalled 表示字体还没装。
	ErrNotInstalled = errors.New("officefonts: 中文字体未安装")
)

// FontFile 是一款产出字体的说明：从哪个 TTC、取第几个 face、写成什么文件名。
//
// `face` 是 TTC 里的下标（实测 NotoSerifCJK-*.ttc 的 5 个 face 依次是
// JP/KR/SC/TC/HK，Sans 的 10 个是 JP/KR/SC/TC/HK × 两个字重家族）。
// **不要按顺序猜**：装完之后有测试会核对产物里的字族名确实是 SC。
type FontFile struct {
	// Src 是包内路径（posix 斜杠，相对 data.tar 根）。
	Src string
	// Face 是 TTC 内的 face 下标。
	Face int
	// Name 是产出的文件名。
	Name string
	// Family 是期望的字族名（装完之后核对，写错了会让引擎又选回日文变体）。
	Family string
}

// Files 是产出的四款字体：宋体类（Serif）与黑体类（Sans）各 Regular + Bold。
//
// 为什么四种都要：公文里标题与表头几乎一定加粗，缺 Bold 时 LibreOffice 会合成
// 伪粗体（笔画发胖、字形变形），比缺字体更容易被当成「排版坏了」。
var Files = []FontFile{
	{Src: "usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc", Face: 2, Name: "NotoSerifCJKsc-Regular.otf", Family: "Noto Serif CJK SC"},
	{Src: "usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc", Face: 2, Name: "NotoSerifCJKsc-Bold.otf", Family: "Noto Serif CJK SC"},
	{Src: "usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", Face: 2, Name: "NotoSansCJKsc-Regular.otf", Family: "Noto Sans CJK SC"},
	{Src: "usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc", Face: 2, Name: "NotoSansCJKsc-Bold.otf", Family: "Noto Sans CJK SC"},
}

// Manager 管理一份托管字体目录。并发安全。
type Manager struct {
	dir string

	mu   sync.Mutex
	busy bool
	// lastErr 是最近一次安装失败的原因（给状态接口用；成功时清空）。
	lastErr string
}

// Open 打开（必要时创建）字体根目录。
func Open(dir string) (*Manager, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, errors.New("officefonts: 字体目录为空")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("officefonts: 创建字体目录: %w", err)
	}
	return &Manager{dir: dir}, nil
}

// Dir 返回字体根目录。
func (m *Manager) Dir() string { return m.dir }

// FontDir 是**当前版本**字体所在的目录（传给引擎 `--font-directory` 的那个）。
func (m *Manager) FontDir() string { return filepath.Join(m.dir, "fonts", PackageVersion) }

// FontDirs 返回要传给引擎的目录列表（当前版本存在时只有一个）。
//
// 返回切片而不是单个路径：引擎的 `--font-directory` 可重复，将来要追加「用户自己
// 放的字体」目录时不必改签名。
func (m *Manager) FontDirs() []string {
	if !m.Installed() {
		return nil
	}
	return []string{m.FontDir()}
}

// Installed 报告四款字体是否都在。
//
// 只查文件存在与大小，不在这里解析字族名：这个函数会被状态接口轮询，
// 「装完核对」是一次性动作（见 install）。
func (m *Manager) Installed() bool {
	for _, f := range Files {
		st, err := os.Stat(filepath.Join(m.FontDir(), f.Name))
		if err != nil || st.IsDir() || st.Size() == 0 {
			return false
		}
	}
	return true
}

// Status 是给设置页看的快照。
type Status struct {
	// Dir 是字体根目录。
	Dir string `json:"dir"`
	// Version 是钉住的包版本。
	Version string `json:"version"`
	// Installed 表示四款字体都在。
	Installed bool `json:"installed"`
	// Running 表示正在装。
	Running bool `json:"running"`
	// Error 是最近一次安装失败的原因。
	Error string `json:"error,omitempty"`
	// SizeBytes 是当前版本占用的字节数。
	SizeBytes int64 `json:"size_bytes"`
	// Files 是四款字体的文件名（界面用来回答「装了哪几种」）。
	Files []string `json:"files"`
}

// Key 是**当前生效字体集合**的短标识，用于 Office 预览的缓存键。
//
// 装上字体前后，同一份文档渲染出来的结果完全不同（豆腐块 vs 正常），
// 所以这个标签必须进缓存键——否则「字体装上了还是豆腐块」会一直复现。
// 没装时返回空串（由调用方记成 nofont）。
func (m *Manager) Key() string {
	if !m.Installed() {
		return ""
	}
	// 版本号里已经含日期与打包号，足够区分「换了字体」。
	return PackageVersion
}

// FontsStatus 是 officebin.FontProvider 要的那一问（避免两个包的类型互相绑死：
// 那边的接口只认几个标量，改这里的 Status 结构不会波及它）。
func (m *Manager) FontsStatus() (version string, installed, running bool, lastErr string, sizeBytes int64) {
	st := m.Status()
	return st.Version, st.Installed, st.Running, st.Error, st.SizeBytes
}

// Status 返回当前快照。
func (m *Manager) Status() Status {
	m.mu.Lock()
	busy, lastErr := m.busy, m.lastErr
	m.mu.Unlock()
	st := Status{
		Dir:       m.dir,
		Version:   PackageVersion,
		Installed: m.Installed(),
		Running:   busy,
		Error:     lastErr,
		Files:     make([]string, 0, len(Files)),
	}
	for _, f := range Files {
		st.Files = append(st.Files, f.Name)
	}
	st.SizeBytes = dirSize(m.FontDir())
	return st
}

// Install 下载并安装字体（同步，约 56MB）。
//
// 为什么同步而不是像引擎那样开后台任务：调用方是引擎的安装流程（已经是一个
// 后台任务、有自己的进度与取消），这里再套一层任务会多出一份状态、多一个能
// 不同步的地方。直接阻塞、由调用方的 ctx 控制取消。
func (m *Manager) Install(ctx context.Context) error {
	m.mu.Lock()
	if m.busy {
		m.mu.Unlock()
		return errors.New("officefonts: 已有字体安装在进行")
	}
	m.busy = true
	m.lastErr = ""
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		m.busy = false
		m.mu.Unlock()
	}()

	if err := m.install(ctx); err != nil {
		m.mu.Lock()
		m.lastErr = err.Error()
		m.mu.Unlock()
		return err
	}
	return nil
}

func (m *Manager) install(ctx context.Context) error {
	if err := os.MkdirAll(filepath.Join(m.dir, "fonts"), 0o755); err != nil {
		return fmt.Errorf("officefonts: 创建目录: %w", err)
	}
	// 先落到临时目录，全部成功之后再整体 rename 过去：中途失败不会留下
	// 「四款里装了三款」这种看起来能用的半成品（缺一款 Bold 时 LibreOffice
	// 会静默合成伪粗体，症状与「字体没装」完全不同，很难查）。
	stage, err := os.MkdirTemp(m.dir, ".fonts-*")
	if err != nil {
		return fmt.Errorf("officefonts: 创建临时目录: %w", err)
	}
	defer os.RemoveAll(stage)

	deb, err := m.download(ctx)
	if err != nil {
		return err
	}
	if err := extractFonts(ctx, deb, stage); err != nil {
		return err
	}
	// 装完核对字族名：TTC 的 face 下标写错、或上游换了 face 顺序时，
	// 引擎会静默选到日文变体，而肉眼看「字都在」——只有这一步能挡住。
	if err := verifyFamilies(stage); err != nil {
		return err
	}

	dst := m.FontDir()
	// 目标目录已存在时先删：rename 到一个已存在的**非空**目录会 ENOTEMPTY。
	if err := os.RemoveAll(dst); err != nil {
		return fmt.Errorf("officefonts: 清理旧字体: %w", err)
	}
	if err := os.Rename(stage, dst); err != nil {
		return fmt.Errorf("officefonts: 落盘失败: %w", err)
	}
	return nil
}

// download 拉 deb 并校验摘要，返回字节。
func (m *Manager) download(ctx context.Context) ([]byte, error) {
	client := &http.Client{Timeout: 10 * time.Minute, Transport: &http.Transport{Proxy: netproxy.Func(currentProxy())}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, debURL, nil)
	if err != nil {
		return nil, fmt.Errorf("officefonts: %w", err)
	}
	req.Header.Set("User-Agent", userAgent)
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("officefonts: 下载失败: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("officefonts: 下载失败: %s", resp.Status)
	}
	var buf bytes.Buffer
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(&buf, h), io.LimitReader(resp.Body, maxDebBytes+1))
	if err != nil {
		return nil, fmt.Errorf("officefonts: 下载中断: %w", err)
	}
	if n > maxDebBytes {
		return nil, fmt.Errorf("officefonts: 软件包超过 %d MB，已中止", maxDebBytes>>20)
	}
	if got := hex.EncodeToString(h.Sum(nil)); got != debSHA256 {
		return nil, fmt.Errorf("officefonts: 软件包校验失败（%s），镜像可能已被替换", got[:16])
	}
	return buf.Bytes(), nil
}

// extractFonts 从 deb 里取出 TTC 并抽成四款独立 OTF。
func extractFonts(ctx context.Context, deb []byte, stage string) error {
	// .deb 是 ar 归档（格式见 sandboxbin/extractBwrap 的说明），这里只认
	// data.tar.{xz,gz} 两种成员。
	member, err := arMember(deb, "data.tar")
	if err != nil {
		return err
	}
	// 按 deb 的惯例：先试 xz，再试 gz。xz 走系统命令（Go 标准库没有），
	// 与 sandboxbin 同一口径。
	tarBytes, err := maybeDecompress(member)
	if err != nil {
		return err
	}
	want := map[string][]byte{}
	for _, f := range Files {
		want[f.Src] = nil
	}
	tr := tar.NewReader(bytes.NewReader(tarBytes))
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return fmt.Errorf("officefonts: 读取包内容: %w", err)
		}
		name := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(hdr.Name)), "./")
		if _, ok := want[name]; !ok {
			continue
		}
		b, err := io.ReadAll(io.LimitReader(tr, 128<<20))
		if err != nil {
			return fmt.Errorf("officefonts: 读取 %s: %w", name, err)
		}
		want[name] = b
	}
	for _, f := range Files {
		ttc := want[f.Src]
		if len(ttc) == 0 {
			return fmt.Errorf("officefonts: 软件包里没有 %s（包版本换了？）", f.Src)
		}
		otf, err := ExtractTTFace(ttc, f.Face)
		if err != nil {
			return fmt.Errorf("officefonts: 抽取 %s 的 face %d: %w", filepath.Base(f.Src), f.Face, err)
		}
		target := filepath.Join(stage, f.Name)
		if err := os.WriteFile(target, otf, 0o644); err != nil {
			return fmt.Errorf("officefonts: 写 %s: %w", f.Name, err)
		}
	}
	return nil
}

// arMember 从 ar 归档里取出指定前缀的成员（`data.tar` 会匹配 `data.tar.xz`）。
//
// 与 sandboxbin 的实现同形：ar 的格式够简单（60 字节固定头 + 偶数对齐的数据），
// 自己解就行，不依赖系统的 `ar`（精简系统上未必有）。
func arMember(deb []byte, prefix string) ([]byte, error) {
	if len(deb) < 8 || string(deb[:8]) != "!<arch>\n" {
		return nil, errors.New("officefonts: 不是 ar 归档")
	}
	off := 8
	for off+60 <= len(deb) {
		hdr := deb[off : off+60]
		name := strings.TrimSpace(string(hdr[0:16]))
		name = strings.TrimSuffix(name, "/")
		sizeField := strings.TrimSpace(string(hdr[48:58]))
		var size int
		if _, err := fmt.Sscanf(sizeField, "%d", &size); err != nil || size < 0 {
			return nil, fmt.Errorf("officefonts: 归档成员长度无法解析: %q", sizeField)
		}
		dataStart := off + 60
		if dataStart+size > len(deb) {
			return nil, errors.New("officefonts: 归档成员被截断")
		}
		if strings.HasPrefix(name, prefix) {
			return deb[dataStart : dataStart+size], nil
		}
		off = dataStart + size
		if size%2 == 1 {
			off++ // ar 的成员按偶数对齐
		}
	}
	return nil, fmt.Errorf("officefonts: 归档里没有 %s", prefix)
}

// maybeDecompress 按魔数解压（xz / gzip / 原样）。
func maybeDecompress(b []byte) ([]byte, error) {
	switch {
	case len(b) > 6 && bytes.HasPrefix(b, []byte{0xFD, '7', 'z', 'X', 'Z', 0x00}):
		return runXz(b)
	case len(b) > 2 && b[0] == 0x1f && b[1] == 0x8b:
		zr, err := gzip.NewReader(bytes.NewReader(b))
		if err != nil {
			return nil, fmt.Errorf("officefonts: 解压: %w", err)
		}
		defer zr.Close()
		out, err := io.ReadAll(zr)
		if err != nil {
			return nil, fmt.Errorf("officefonts: 解压: %w", err)
		}
		return out, nil
	}
	return b, nil
}

// runXz 用系统的 `xz -dc` 解压。
//
// 与 sandboxbin 同一条理由：Go 标准库没有 xz，引一个纯 Go 的库就破了本项目的
// 零依赖约定；`xz` 在 Debian 上是基础包（连精简镜像都带）。
func runXz(data []byte) ([]byte, error) {
	xz, err := exec.LookPath("xz")
	if err != nil {
		return nil, errors.New("officefonts: 需要系统的 xz 来解 deb（未找到 xz 命令）")
	}
	cmd := exec.Command(xz, "-dc")
	cmd.Stdin = bytes.NewReader(data)
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(errBuf.String())
		if msg == "" {
			return nil, fmt.Errorf("officefonts: xz 解压失败: %w", err)
		}
		return nil, fmt.Errorf("officefonts: xz 解压失败: %v（%s）", err, msg)
	}
	return out.Bytes(), nil
}

// ExtractTTFace 从一个 TTC 里抽出第 idx 个 face，重排成一个独立 SFNT（OTF）。
//
// 为什么只重排表、而不重算校验和：TTC 的 face 共享同一套表数据（Noto CJK 的
// 5 个 face 共用同一段 CFF，只有 cmap 不同），所以抽出来的 OTF 里每张表都仍然
// 指向原始字节。`head` 的 checksumAdjustment 与各表 checksum 保持原值即可——
// FreeType / fontconfig / LibreOffice 都不校验（实测装进去引擎正常选中 SC face），
// 而重算会引入一个「算错就静默坏掉」的风险点。**唯一被改写的只有表目录的偏移**。
func ExtractTTFace(ttc []byte, idx int) ([]byte, error) {
	if len(ttc) < 12 || string(ttc[:4]) != "ttcf" {
		return nil, errors.New("不是 TTC 集合")
	}
	version := binary.BigEndian.Uint32(ttc[4:8])
	// 0x00010000 / 0x00020000 两种都支持：前者是 32 位偏移表，后者多了 DSIG。
	_ = version
	numFaces := int(binary.BigEndian.Uint32(ttc[8:12]))
	if idx < 0 || idx >= numFaces {
		return nil, fmt.Errorf("face 下标 %d 超出范围（共 %d 个）", idx, numFaces)
	}
	// TTC 头只有三样：tag(4) + version(4) + numFonts(4)，**紧跟其后就是偏移数组**
	// （第 16 字节起）。别把每个 face 自己的 sfnt 头（sfntVersion + numTables + …）
	// 当成 TTC 头的一部分——按 12+4*numFaces 算起点会跳到偏移表中间，读出来的是
	// 别的 face（实测 face 2 抽成了 TC）。
	offsetsStart := 12
	if offsetsStart+4*idx+4 > len(ttc) {
		return nil, errors.New("TTC 偏移数组被截断")
	}
	faceOff := int(binary.BigEndian.Uint32(ttc[offsetsStart+4*idx:]))
	if faceOff+12 > len(ttc) {
		return nil, errors.New("face 偏移超出范围")
	}
	sfntVersion := ttc[faceOff : faceOff+4]
	numTables := int(binary.BigEndian.Uint16(ttc[faceOff+4:]))
	dirStart := faceOff + 12
	if dirStart+16*numTables > len(ttc) {
		return nil, errors.New("表目录被截断")
	}

	type table struct {
		tag  []byte
		off  int
		size int
	}
	tables := make([]table, 0, numTables)
	for i := 0; i < numTables; i++ {
		p := dirStart + 16*i
		tag := ttc[p : p+4]
		off := int(binary.BigEndian.Uint32(ttc[p+8:]))
		size := int(binary.BigEndian.Uint32(ttc[p+12:]))
		if off < 0 || size < 0 || off+size > len(ttc) {
			return nil, fmt.Errorf("表 %q 超出范围", string(tag))
		}
		tables = append(tables, table{tag: tag, off: off, size: size})
	}
	// SFNT 要求表目录按 tag 升序（二进制查找用），原 TTC 里也已是升序，这里保持。
	sort.SliceStable(tables, func(i, j int) bool { return bytes.Compare(tables[i].tag, tables[j].tag) < 0 })

	out := make([]byte, 0, 12+16*numTables+len(ttc))
	out = append(out, sfntVersion...)
	// searchRange / entrySelector / rangeShift 是给二分查找用的派生值。
	entrySelector := 0
	for 1<<(entrySelector+1) <= numTables {
		entrySelector++
	}
	searchRange := 16 * (1 << entrySelector)
	var hdr [8]byte
	binary.BigEndian.PutUint16(hdr[0:], uint16(numTables))
	binary.BigEndian.PutUint16(hdr[2:], uint16(searchRange))
	binary.BigEndian.PutUint16(hdr[4:], uint16(entrySelector))
	binary.BigEndian.PutUint16(hdr[6:], uint16(numTables*16-searchRange))
	out = append(out, hdr[:]...)

	dataOff := 12 + 16*numTables
	dir := make([]byte, 0, 16*numTables)
	body := make([]byte, 0, len(ttc))
	for _, t := range tables {
		var rec [16]byte
		copy(rec[0:4], t.tag)
		// checksum 原样保留：见函数注释。
		binary.BigEndian.PutUint32(rec[4:], tableChecksum(ttc[t.off:t.off+t.size]))
		binary.BigEndian.PutUint32(rec[8:], uint32(dataOff+len(body)))
		binary.BigEndian.PutUint32(rec[12:], uint32(t.size))
		dir = append(dir, rec[:]...)
		body = append(body, ttc[t.off:t.off+t.size]...)
		for len(body)%4 != 0 {
			body = append(body, 0)
		}
	}
	out = append(out, dir...)
	out = append(out, body...)
	return out, nil
}

// tableChecksum 重算一张表的校验和。
//
// 既然数据是原样搬的，重算只是为了写出一个**正确**的值：保留原表的 checksum
// 在绝大多数情况下也对（偏移变了不影响内容），但 `head` 表被复制时它的
// checksumAdjustment 与新文件的整体校验和不再对应——不过没有任何消费方校验它。
// 写成重算版本是为了「哪怕将来有人加了校验也不会莫名失败」，同时避免抄错偏移。
func tableChecksum(b []byte) uint32 {
	var sum uint32
	for i := 0; i < len(b); i += 4 {
		var v uint32
		for j := 0; j < 4; j++ {
			v <<= 8
			if i+j < len(b) {
				v |= uint32(b[i+j])
			}
		}
		sum += v
	}
	return sum
}

// verifyFamilies 核对抽出来的文件里字族名确实是期望的那一款。
//
// 这一步挡的是「face 下标写错」：抽错了引擎会静默用日文变体，字形差异肉眼很难
// 当场发现（都是中文，只是「直」「骨」这类字写法不同），而它会一直错下去。
func verifyFamilies(dir string) error {
	for _, f := range Files {
		path := filepath.Join(dir, f.Name)
		b, err := os.ReadFile(path)
		if err != nil {
			return fmt.Errorf("officefonts: 读 %s: %w", f.Name, err)
		}
		family, err := sfntFamilyName(b)
		if err != nil {
			return fmt.Errorf("officefonts: %s 不是可用的字库: %w", f.Name, err)
		}
		if family != f.Family {
			return fmt.Errorf("officefonts: %s 的字族名是 %q，期望 %q（face 下标或包版本变了？）", f.Name, family, f.Family)
		}
	}
	return nil
}

// sfntFamilyName 从 SFNT 的 name 表里取家族名（nameID=1，Windows Unicode 英文）。
func sfntFamilyName(sfnt []byte) (string, error) {
	if len(sfnt) < 12 {
		return "", errors.New("文件太短")
	}
	numTables := int(binary.BigEndian.Uint16(sfnt[4:]))
	for i := 0; i < numTables; i++ {
		p := 12 + 16*i
		if p+16 > len(sfnt) {
			return "", errors.New("表目录被截断")
		}
		if string(sfnt[p:p+4]) != "name" {
			continue
		}
		off := int(binary.BigEndian.Uint32(sfnt[p+8:]))
		size := int(binary.BigEndian.Uint32(sfnt[p+12:]))
		if off+size > len(sfnt) || size < 6 {
			return "", errors.New("name 表超出范围")
		}
		name := sfnt[off : off+size]
		count := int(binary.BigEndian.Uint16(name[2:4]))
		strOff := int(binary.BigEndian.Uint16(name[4:6]))
		for _, query := range []struct{ pid, lid uint16 }{{3, 0x409}, {1, 0}} {
			for j := 0; j < count; j++ {
				q := 6 + 12*j
				if q+12 > len(name) {
					break
				}
				pid := binary.BigEndian.Uint16(name[q:])
				lid := binary.BigEndian.Uint16(name[q+4:])
				nameID := binary.BigEndian.Uint16(name[q+6:])
				length := int(binary.BigEndian.Uint16(name[q+8:]))
				strOffset := int(binary.BigEndian.Uint16(name[q+10:]))
				if nameID != 1 || pid != query.pid || lid != query.lid {
					continue
				}
				start := strOff + strOffset
				if start+length > len(name) {
					break
				}
				raw := name[start : start+length]
				if query.pid == 3 {
					// UTF-16BE
					runes := make([]rune, 0, length/2)
					for k := 0; k+1 < len(raw); k += 2 {
						runes = append(runes, rune(binary.BigEndian.Uint16(raw[k:])))
					}
					return string(runes), nil
				}
				return string(raw), nil
			}
		}
		return "", errors.New("name 表里没有家族名")
	}
	return "", errors.New("没有 name 表")
}

// dirSize 算目录占用（字体只有四份，遍历很便宜，不必缓存）。
func dirSize(root string) int64 {
	var total int64
	_ = filepath.WalkDir(root, func(_ string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if info, statErr := d.Info(); statErr == nil {
			total += info.Size()
		}
		return nil
	})
	return total
}
