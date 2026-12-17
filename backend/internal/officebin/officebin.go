// Package officebin 管理内置 Office MCP 所用的 LibreOffice 运行时。
//
// 为什么由本应用托管、而不是让用户自己 `npm i` 或装系统 LibreOffice：
//   - 项目只部署一个 ccweb 二进制，用户机器上没有稳定的 npm 环境（NAS 上常常
//     连 npm 都没有），更没有「一版能用的系统 LibreOffice」；
//   - 引擎版本必须可解释：出问题时界面要能说出「跑的是 libreoffice-kit 0.2.5 /
//     引擎 0.2.4」，而不是「N 个月前系统包管理器装的那一版」。
//
// 被托管的到底是什么：`@deepseek-ai/libreoffice-kit` 是 DeepSeek 把 LibreOffice
// 核心编译成 Node 可调用的引擎（native .so 或 WASM），对外给 `dsoffice` 一个
// CLI：render / convert / recalculate / capabilities。它**不需要系统装 LibreOffice**，
// 这正是它比「起一个 soffice 容器」更适合本机部署的地方。
//
// 目录布局（都在 CCWEB_OFFICE_DIR 下，可以被用户直接删掉重装）：
//
//	<root>/office/<kit 版本>/package.json
//	<root>/office/<kit 版本>/node_modules/@deepseek-ai/libreoffice-kit/
//	<root>/office/<kit 版本>/node_modules/@deepseek-ai/libreoffice-kit-linux-x64-glibc/
//	<root>/office/<kit 版本>/npm-cache/            ← 让重装不重复下载
//
// 固定版本：升级只改下面那几个常量。不跟随 latest ——「今天能跑」与「三个月后
// 还能渲染出同一份 PDF」是两件事。
package officebin

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/envpath"
)

// KitVersion 是固定的 libreoffice-kit 包版本（CLI 与 Node API 都在这个包里）。
const KitVersion = "0.2.5"

// EngineVersion 是固定预编译引擎包的版本。与 kit 版本**不同步**：kit 0.2.5 自己
// 的 optionalDependencies 里锁的是 0.2.4，那是它验证过的那一份。
const EngineVersion = "0.2.4"

// 安装任务的阶段。前端按字符串映射文案，不要改成数字。
const (
	PhaseDownloading = "downloading"
	PhaseInstalling  = "installing"
	PhaseDone        = "done"
	PhaseError       = "error"
	PhaseCancelled   = "cancelled"
)

// 下载源：**固定阿里**（registry.npmmirror.com），不提供选择。
//
// 与 internal/runtimebin 同一个决定：这台机器上「选错了源」的表现是装到一半
// 卡住，而那不是用户能自己诊断的事。engine 包与 kit 在 npmmirror 上都有
// （实测 kit 0.2.5 与 engine 0.2.4 都在，且带 dist.integrity）。
const (
	// SourceNpmmirror 保留名字而不是散落的字面量（日志与状态里要能读出来）。
	SourceNpmmirror = "npmmirror"
	// npmRegistry 是唯一使用的 npm 源。
	npmRegistry = "https://registry.npmmirror.com"
)

var (
	// ErrBusy 表示已有安装任务在跑：同一时刻只允许一个，避免抢带宽与写坏目录。
	ErrBusy = errors.New("officebin: 已有安装任务在进行")
	// ErrNoNode 表示找不到 node 运行时。
	ErrNoNode = errors.New("officebin: 找不到 node 运行时")
	// ErrNoNpm 表示找不到 npm（引擎只能经 npm 安装：它是一棵树，不是一个 tgz）。
	ErrNoNpm = errors.New("officebin: 找不到 npm")
	// ErrUnsupported 表示当前平台没有预编译引擎。
	ErrUnsupported = errors.New("officebin: 当前平台没有可用的 Office 引擎")
	// ErrNotInstalled 表示运行时还没装。
	ErrNotInstalled = errors.New("officebin: Office 运行时未安装")
)

// EnginePackage 返回当前平台对应的预编译引擎包名。
//
// 目前只声明了 linux 的两个（x64 / arm64，都是 glibc）。**没有的就不猜**：
// 返回空串表示这台机器装不了，界面据此给出「不支持」而不是装到一半失败。
func EnginePackage() string {
	if runtime.GOOS != "linux" {
		return ""
	}
	switch runtime.GOARCH {
	case "amd64":
		return "@deepseek-ai/libreoffice-kit-linux-x64-glibc"
	case "arm64":
		return "@deepseek-ai/libreoffice-kit-linux-arm64-glibc"
	}
	return ""
}

// EngineAvailable 报告这台机器有没有可装的引擎。
func EngineAvailable() bool { return EnginePackage() != "" }

// Status 是给界面的完整快照。
type Status struct {
	// Root 是运行时根目录（用户可以据此手工清理）。
	Root string `json:"root"`
	// KitVersion / EngineVersion 是固定版本。
	KitVersion    string `json:"kit_version"`
	EngineVersion string `json:"engine_version"`
	// EnginePackage 是当前平台对应的引擎包名（空表示这平台没有）。
	EnginePackage string `json:"engine_package"`
	// Installed 为 true 表示 node_modules 里的 kit 与引擎都对得上、且 CLI 能跑。
	Installed bool `json:"installed"`
	// NodePath / NodeVersion / NpmPath 是解析到的运行时（空表示没找到）。
	NodePath    string `json:"node_path"`
	NodeVersion string `json:"node_version"`
	NpmPath     string `json:"npm_path"`
	// Backend 是自检拿到的引擎后端（native / wasm / ""）。
	Backend string `json:"backend"`
	// Phase 是安装任务阶段；空闲时为 done（已装）或 ""（未装）。
	Phase string `json:"phase"`
	// Note 是当前动作（「正在下载 …」），给进度条上方那行字用。
	Note string `json:"note"`
	// Error 是上一次失败的原因。
	Error string `json:"error"`
	// StaleVersions 列出磁盘上**别的** kit 版本目录（升级 ccweb 之后留下的）。
	StaleVersions []string `json:"stale_versions"`
	// Running 表示安装任务正在进行。
	Running bool `json:"running"`
	// SizeBytes 是当前版本运行时占用的字节数（0 表示没装或还没算）。
	SizeBytes int64 `json:"size_bytes"`
	// Fonts 是中文字体的状态（没接字体管理器时为 nil）。
	//
	// **单独一栏而不是塞进 Installed**：引擎是引擎、字体是字体。引擎装好、
	// 字体没装时中文文档会整页豆腐块，而 Installed 仍然为真——那正是需要
	// 分别说出来的情况。
	Fonts *FontStatus `json:"fonts,omitempty"`
}

// FontStatus 是字体管理器状态的镜像（避免 officebin 的 JSON 直接依赖另一个包的
// 字段名：那边改字段不会静默改变这里的接口形状）。
type FontStatus struct {
	Version   string `json:"version"`
	Installed bool   `json:"installed"`
	Running   bool   `json:"running"`
	Error     string `json:"error,omitempty"`
	SizeBytes int64  `json:"size_bytes"`
}

// Manager 管理一份托管运行时。并发安全。
type Manager struct {
	dir string

	mu  sync.Mutex
	job *installJob
	// backend 是自检结论（capabilities 报回来的后端）。
	backend string
	// readyHook 是安装成功后的回调（网关注册 MCP 服务用）。
	readyHook func()
	// runtimes 是托管的 node / Python（internal/runtimebin）。
	//
	// 为 nil 时（单测装配）退回系统 PATH —— 只读调用不受影响，但安装决策
	// 必须走托管那份。
	runtimes RuntimeProvider
	// fonts 是托管的中文字体（internal/officefonts）。为 nil 时（单测装配）
	// 不加 --font-directory，行为与没有这个特性之前一致。
	fonts FontProvider
	// fontErr 是上一次字体安装失败的原因（引擎装成功、字体没装上时要能说出来）。
	fontErr string
	// probing 保证同一时刻只跑一次自检。
	//
	// 用互斥量而不是 atomic.Bool：Probe 是**同步**调用，抢不到锁的调用方应该
	// 等前一次跑完拿到结论，而不是拿到一个「正在探测」的空结论再自己测一遍。
	probing sync.Mutex

	nodeOnce    sync.Once
	nodePath    string
	nodeVersion string
	npmOnce     sync.Once
	npmPath     string
	// sizeMu 保护 sizeOnce / sizeBytes：Remove/安装成功会重置缓存，而 Status 可能
	// 正在并发调用 Size（重置 sync.Once 本身不是并发安全的）。
	sizeMu    sync.Mutex
	sizeOnce  sync.Once
	sizeBytes int64
}

type installJob struct {
	phase   string
	note    string
	err     string
	running bool
	cancel  func()
	// progress 只用来判断「已经到哪一步」，npm 自己的输出会覆盖 note。
	progress string
}

// RuntimeProvider 是 officebin 需要 runtimebin 提供的那几个回答。
//
// 抽成接口而不是直接 import：单测里不想为了「查一个路径」去装 210MB 的 node。
// 生产装配只有 runtimebin.Manager 一个实现。
type RuntimeProvider interface {
	NodeBin() string
	NpmBin() string
	NodeInstalled() bool
	// VenvPython 是装好库的那个解释器（模型该用的就是它）。
	VenvPython() string
	VenvInstalled() bool
	// PathDirs 是该插进 claude 子进程 PATH 的目录。
	PathDirs() []string
	// PyPkgs 是往 venv 里装哪些库（版本由 officebin 决定，装由 runtimebin 干）。
	PyPkgs() []PyPkgRef
}

// PyPkgRef 是一项 Python 包（名字 + 锁死的版本）。
type PyPkgRef struct {
	Name    string
	Version string
}

// FontProvider 是 officebin 需要 officefonts 提供的那一个回答。
//
// 抽成接口：单测不想为了「取一个目录列表」去准备 90MB 字体。
type FontProvider interface {
	// FontDirs 是当前可用的字体目录（没装时为空切片）。
	FontDirs() []string
	// Install 下载并安装字体（阻塞，由 ctx 控制取消）。
	Install(ctx context.Context) error
	// FontsStatus 是给状态接口的快照。
	FontsStatus() (version string, installed, running bool, lastErr string, sizeBytes int64)
}

// SetFonts 接上托管字体的提供者（装配层调用一次）。
func (m *Manager) SetFonts(p FontProvider) {
	m.mu.Lock()
	m.fonts = p
	m.mu.Unlock()
}

// SetRuntimes 接上托管运行时的提供者（装配层调用一次）。
func (m *Manager) SetRuntimes(p RuntimeProvider) {
	m.mu.Lock()
	m.runtimes = p
	m.mu.Unlock()
}

// Open 打开（必要时创建）运行时根目录。
func Open(dir string) (*Manager, error) {
	if strings.TrimSpace(dir) == "" {
		return nil, errors.New("officebin: 运行时目录为空")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("officebin: 创建运行时目录: %w", err)
	}
	m := &Manager{dir: dir}
	// 已装好的话在后台补一次自检：`backend` 只存在内存里，进程重启后是空的，
	// 而界面要靠它说「引擎跑的是 native 还是 wasm」。不能同步跑——这是启动路径，
	// 一次引擎冷启动（实测 0.15–3 秒）会直接拖慢整个应用启动。
	if m.Installed() {
		go m.selfTest(context.Background())
	}
	return m, nil
}

// Dir 返回运行时根目录。
func (m *Manager) Dir() string { return m.dir }

// runtimeDir 是固定版本运行时的目录。
func (m *Manager) runtimeDir() string { return filepath.Join(m.dir, "office", KitVersion) }

// nodeModulesDir 是 npm 装出来的那棵树。
func (m *Manager) nodeModulesDir() string { return filepath.Join(m.runtimeDir(), "node_modules") }

// CLIPath 是 dsoffice 的入口脚本。
//
// 走 `lib/cli.js` 而不是包里的 `bin`：那一个 bin 是 `dsoffice`，在 npm 的
// node_modules/.bin 下才会生成符号链接，而我们不想依赖那个链接（Windows 上也
// 不是普通符号链接）。直接指 JS 文件、交给 node 跑，跨平台一致。
func (m *Manager) CLIPath() string {
	return filepath.Join(m.nodeModulesDir(), "@deepseek-ai", "libreoffice-kit", "lib", "cli.js")
}

// NodePath 解析 node 可执行文件。
//
// **只认托管那份**（见 internal/runtimebin）。理由与 claude 二进制同一条：
// 「跑的是哪个版本」必须能说出来。engine 包（libreoffice-kit）对 node 的
// 版本有要求，而应用商店那份随时可能被卸载或升级掉——那会让这个功能
// 在用户毫无操作的情况下坏掉。
func (m *Manager) NodePath() (string, error) {
	if m.runtimes != nil {
		if p := m.runtimes.NodeBin(); m.runtimes.NodeInstalled() {
			return p, nil
		}
		return "", ErrNoNode
	}
	// 没接 runtimebin 时（单测装配）退回 PATH：只读调用，不参与安装决策。
	envpath.Apply()
	if p, err := exec.LookPath("node"); err == nil {
		return p, nil
	}
	return "", ErrNoNode
}

// NpmPath 解析 npm。
//
// 用 `npm` 而不是「自己按 packument 拼一棵依赖树」：引擎包有一层依赖
// （fontkit/saxes/fflate 和它们自己的依赖），手写解析等于把 npm 的解析规则
// 抄一遍，而那件事迟早会和 registry 上的实际包漂移。装完之后我们**校验**
// 版本与摘要（见 verifyInstall），不盲信 npm 的结果。
func (m *Manager) NpmPath() (string, error) {
	m.npmOnce.Do(func() {
		if m.runtimes != nil {
			if m.runtimes.NodeInstalled() {
				m.npmPath = m.runtimes.NpmBin()
			}
			return
		}
		envpath.Apply()
		if p, err := exec.LookPath("npm"); err == nil {
			m.npmPath = p
		}
	})
	if m.npmPath == "" {
		return "", ErrNoNpm
	}
	return m.npmPath, nil
}

// NodeVersion 返回 `node -v` 的输出（解析失败时为空）。缓存一次。
func (m *Manager) NodeVersion() string {
	m.nodeOnce.Do(func() {
		node, err := m.NodePath()
		if err != nil {
			return
		}
		out, err := exec.Command(node, "-v").Output()
		if err != nil {
			return
		}
		m.nodeVersion = strings.TrimSpace(string(out))
	})
	return m.nodeVersion
}

// Installed 报告运行时是否就位。
//
// 判定只认磁盘事实：kit 的 cli.js 在、引擎包目录在。**不在这里跑 CLI**——
// 这个函数被状态接口每 1.5 秒轮询一次，每次 spawn 一次 node + LibreOffice 是不可能的。
// 「装得上但跑不起来」（缺系统库）由 selfTest 单独回答。
func (m *Manager) Installed() bool {
	if st, err := os.Stat(m.CLIPath()); err != nil || st.IsDir() {
		return false
	}
	pkg := EnginePackage()
	if pkg == "" {
		return false
	}
	engineDir := filepath.Join(m.nodeModulesDir(), filepath.FromSlash(pkg))
	if st, err := os.Stat(engineDir); err != nil || !st.IsDir() {
		return false
	}
	return true
}

// Ready 报告「工具可以真的用」：运行时在、且自检说引擎能用。
//
// 与 browserbin 的 Ready 同一语义：光有文件不算，得真的能跑。没做过自检时
// 返回 Installed —— 不谎称坏（第一次调用时真报错，那条错误比这里猜的准）。
func (m *Manager) Ready() bool {
	if !m.Installed() {
		return false
	}
	m.mu.Lock()
	backend := m.backend
	m.mu.Unlock()
	return backend != "unavailable"
}

// staleVersions 列出 `office/` 下除当前版本之外的目录。
//
// **`tmp` 不是版本**：它是 mcp-office 每次渲染 / 转换用的临时父目录（见
// cmd/ccweb/mcpoffice.go 的 tempRoot）。老版本把它建在 `office/tmp`，于是界面上
// 冒出一句「旧版本 tmp 的运行时仍占着磁盘」——而它跟版本毫无关系，里面是模型
// 生成文档时留下的渲染图。这里显式排掉，`PruneStale` 也就不会拿它当版本删。
func (m *Manager) staleVersions() []string {
	entries, err := os.ReadDir(filepath.Join(m.dir, "office"))
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range entries {
		if !e.IsDir() || e.Name() == KitVersion || e.Name() == legacyScratchName || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		out = append(out, e.Name())
	}
	sort.Strings(out)
	return out
}

// ScratchDir 是 mcp-office 放临时产物的父目录（渲染出的 PNG、转换 / 重算的输出）。
//
// 名字带点是有意的：`staleVersions` 跳过点开头的名字，它不会被当成「另一个版本的
// 运行时」。同时它和 `office/<版本>/` 平级，`Remove` 删 `office/` 时一起清掉。
func (m *Manager) ScratchDir() string { return filepath.Join(m.dir, "office", scratchDirName) }

// legacyScratchName 是老版本放临时产物的目录名（`office/tmp`）。
//
// 保留它只是为了回收：老版本既没有回收机制、名字又不带点，升级之后那份残留
// 永远没人删。新代码一律写 ScratchDir。
const (
	scratchDirName    = ".tmp"
	legacyScratchName = "tmp"
)

// PruneScratch 删掉临时产物里超过 maxAge 的目录，返回删掉的个数。
//
// 为什么按年龄而不是「用完就删」：convert / recalculate 的输出是**要交给模型的
// 临时文件**（模型得用 shell 把它 cp 到目标位置），当场删掉等于把结果弄丢。
// 而 maxAge 之前的那批不可能还在被谁用着。
//
// 为什么由 mcp-office 进程自己调、而不是放进 Open：主进程也调 Open，在那里清理
// 会删掉某个正在跑的 mcp-office 进程刚写好的目录。多进程并发回收同一份目录是
// 安全的——年龄阈值保证了谁都不会碰到别人正在用的那份。
func (m *Manager) PruneScratch(maxAge time.Duration) int {
	cutoff := time.Now().Add(-maxAge)
	removed := 0
	for _, dir := range []string{m.ScratchDir(), filepath.Join(m.dir, "office", legacyScratchName)} {
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			info, ierr := e.Info()
			if ierr != nil || info.ModTime().After(cutoff) {
				continue
			}
			if os.RemoveAll(filepath.Join(dir, e.Name())) == nil {
				removed++
			}
		}
	}
	return removed
}

// PruneStale 删掉除当前版本之外的运行时目录，返回删掉的版本号。
func (m *Manager) PruneStale() ([]string, error) {
	m.mu.Lock()
	busy := m.job != nil && m.job.running
	m.mu.Unlock()
	if busy {
		return nil, ErrBusy
	}
	stale := m.staleVersions()
	for _, v := range stale {
		if err := os.RemoveAll(filepath.Join(m.dir, "office", v)); err != nil {
			return nil, fmt.Errorf("officebin: 删除旧版本 %s: %w", v, err)
		}
	}
	return stale, nil
}

// Remove 删除整个运行时目录。正在安装时拒绝。
//
// 正在跑的 mcp-office 进程已经 require 了这些文件：Linux 上删掉已打开的文件不会
// 让它立刻崩，但下一次要读新文件就会失败——所以界面上的文案是「新会话才生效」。
func (m *Manager) Remove() error {
	m.mu.Lock()
	busy := m.job != nil && m.job.running
	m.mu.Unlock()
	if busy {
		return ErrBusy
	}
	if err := os.RemoveAll(filepath.Join(m.dir, "office")); err != nil {
		return fmt.Errorf("officebin: 删除运行时: %w", err)
	}
	m.resetSizeCache()
	return nil
}

// Status 返回当前快照。
func (m *Manager) Status() Status {
	node, _ := m.NodePath()
	npm, _ := m.NpmPath()
	m.mu.Lock()
	backend := m.backend
	var snap installJob
	hasJob := m.job != nil
	if hasJob {
		snap = *m.job
	}
	m.mu.Unlock()

	st := Status{
		Root:          m.dir,
		KitVersion:    KitVersion,
		EngineVersion: EngineVersion,
		EnginePackage: EnginePackage(),
		NodePath:      node,
		NpmPath:       npm,
		Backend:       backend,
		StaleVersions: m.staleVersions(),
	}
	if node != "" {
		st.NodeVersion = m.NodeVersion()
	}
	st.Installed = m.Installed()
	if st.Installed {
		st.Phase = PhaseDone
		st.SizeBytes = m.Size()
	}
	if hasJob {
		st.Running = snap.running
		st.Note = snap.note
		if snap.phase != "" {
			st.Phase = snap.phase
		}
		st.Error = snap.err
	}
	if m.fonts != nil {
		version, installed, running, lastErr, size := m.fonts.FontsStatus()
		st.Fonts = &FontStatus{
			Version:   version,
			Installed: installed,
			Running:   running,
			Error:     lastErr,
			SizeBytes: size,
		}
	}
	return st
}

// Size 返回当前版本运行时的字节数（结果缓存一次）。
//
// 状态接口每 1.5 秒轮询一次，而这份目录有 260MB / 二十多万个文件：每轮都遍历
// 一次等于让界面自己把 NAS 的 IO 打满。
func (m *Manager) Size() int64 {
	m.sizeMu.Lock()
	defer m.sizeMu.Unlock()
	m.sizeOnce.Do(func() {
		m.sizeBytes = dirSize(m.runtimeDir())
	})
	return m.sizeBytes
}

func (m *Manager) resetSizeCache() {
	m.sizeMu.Lock()
	m.sizeOnce = sync.Once{}
	m.sizeBytes = 0
	m.sizeMu.Unlock()
}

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

// sha256Of 返回文件的十六进制 sha256（自检落盘用，防止把别人的结论当成自己的）。
func sha256Of(path string) string {
	h := sha256.New()
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	buf := make([]byte, 64<<10)
	for {
		n, rerr := f.Read(buf)
		if n > 0 {
			_, _ = h.Write(buf[:n])
		}
		if rerr != nil {
			break
		}
	}
	return hex.EncodeToString(h.Sum(nil))
}

// installTimeout 是整条安装链路的上限。
//
// 引擎包 253MB（解压后），国内镜像实测 3–10 秒能装完；给 20 分钟是为了不让
// 「网慢」变成「装到一半失败」，超时仍然有上限。
const installTimeout = 20 * time.Minute

// PyPkgs 返回 Office 生成文档所需的 Python 包（名字 + 锁死的版本）。
//
// **版本表在这里**，而不在 runtimebin：这些库是 Office 功能的依赖，升级它们
// 属于「Office 能不能生成文档」这件事；runtimebin 只负责把给定的东西装进 venv。
// 两边各写一份版本表必然漂移，而漂移的表现是「界面写着 1.2.0、实际是 1.3.0」。
//
// 为什么锁死：python-pptx 0.6→1.0 改过 chart API，python-docx 的 run/paragraph
// 语义在次版本之间也动过。模型的脚本是按 SKILL 里的写法生成的——「今天能跑、
// 三个月后还能跑同一份脚本」比「拿到最新版」重要。
func PyPkgs() []PyPkgRef {
	return []PyPkgRef{
		{Name: "python-docx", Version: "1.2.0"},
		{Name: "openpyxl", Version: "3.1.5"},
		{Name: "python-pptx", Version: "1.0.2"},
		{Name: "lxml", Version: "6.2.1"},
		{Name: "pillow", Version: "13.0.0"},
		{Name: "xlsxwriter", Version: "3.3.5"},
	}
}
