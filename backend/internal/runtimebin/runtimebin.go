// Package runtimebin 托管本应用依赖的两个语言运行时：Node.js 与 Python。
//
// ## 为什么托管
//
// 这台机器（飞牛 NAS）上的两个运行时都是「系统装着就有、卸了就全残」：
//   - node 来自应用商店的 nodejs_v24，被卸载/升级之后：
//   - 内置浏览器（playwright 驱动）不可用；
//   - Office 引擎（npm 装的 libreoffice-kit）不可用；
//   - Python 来自 Debian 12 的 python3.11，而它是 EXTERNALLY-MANAGED（PEP 668）：
//     模型想 `pip install python-docx` 会被挡，只能现场建 venv —— 实测默认源
//     **7 分 35 秒**，且每条 Bash 命令都要弹一次审批。
//
// 两者都不是产品该依赖的东西。沙箱依赖（bubblewrap）已经证明了这个形态可行：
// 钉版本、校验摘要、落在数据目录、不回退系统。这里照抄那套做法。
//
// ## 目录布局（都在 CCWEB_RUNTIME_DIR 下，可整目录删除重装）
//
//	<root>/node/<版本>/                     ← 官方 node tarball，自带 npm
//	<root>/python/uv/<uv 版本>/uv           ← uv 可执行（管 Python，自己也是钉死的）
//	<root>/python/<python 版本>/            ← uv 装出来的 CPython（可重定位）
//	<root>/python/<python 版本>/.pkgs       ← 我们往里装的库？不——见下
//
// **库装在各自的 venv 里，不装进托管解释器**：uv 明确禁止修改它管理的 Python
// （实测 `uv pip install --python <managed>` 直接报 "This Python installation is
// managed by uv and should not be modified"）。这也正合适：venv 是「项目级」的，
// Office 要的那几个库各有一个 venv，互不污染。
//
// ## 为什么不回退系统
//
// 与 claude 二进制同一条口径（见 AGENTS.md 约定 15）：**用哪个版本必须能说出来**。
// 「系统 PATH 里正好有个 node」会让「跑的是 v24.11.0 还是 v20」变成一件没人知道的事，
// 而 playwright 的内核与 npm 包的 ABI 都对版本敏感。
package runtimebin

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/netproxy"
)

// NodeVersion 是钉住的 Node.js 版本（与 claude 无关，是本应用自己要用的那个）。
//
// 26 是当前的 LTS 线，playwright 1.65 与 libreoffice-kit 都跑得起来
// （后者的 engines 只要 >= 22.19）。**不跟随 latest**：本应用里跑着 playwright
// 的内核驱动与 npm 装的引擎包，两者的 ABI 都对 node 版本敏感。
const NodeVersion = "26.15.1"

// UVVersion 是钉住的 uv 版本（用它下载并管理 Python）。
const UVVersion = "0.13.13"

// PythonVersion 是钉住的 CPython 版本，由 uv 下载。
//
// 3.14 而不是系统那个 3.11：系统的 python3 是 EXTERNALLY-MANAGED（PEP 668），
// 而且 3.11 已经进维护期。实测 3.14.10 上 python-docx / openpyxl / python-pptx /
// lxml / pillow / xlsxwriter **六个都有 cp314 wheel**，装完 1.5 秒（走阿里云镜像）。
// 不跟到 3.15/3.16：一个是太新（wheel 生态刚跟上），一个是 alpha。
const PythonVersion = "3.14.10"

// 安装阶段（与 browserbin / officebin 同一套名字，前端按字符串映射文案）。
const (
	PhaseDownloading = "downloading"
	PhaseExtracting  = "extracting"
	PhaseInstalling  = "installing"
	PhaseDone        = "done"
	PhaseError       = "error"
	PhaseCancelled   = "cancelled"
)

// 下载源：**固定阿里**，不提供选择。
//
// 为什么不做成可选项：这四类下载物在国内只有一条真正好走的路，而「选错了源」
// 的表现是「装到 30% 卡住不动」——那不是用户能自己诊断的事。与其给一个
// 必然要选对的开关，不如钉死一条实测可用的路：
//
//	node 归档      mirrors.aliyun.com/nodejs-release     （摘要与 nodejs.org 逐字节一致）
//	pypi 包        mirrors.aliyun.com/pypi/simple
//	CPython 归档   registry.npmmirror.com/.../python-build-standalone
//	               （阿里主站没有 python-build-standalone；npmmirror 是阿里运营的）
//	uv            从上面那个 pypi 镜像取 wheel（它的 release 只在 GitHub 上）
//
// 「官方源」不再是一个选项：GitHub 与 nodejs.org 直连在实测里超时，留着它
// 只会让人在排障时走一条必然失败的弯路。
const (
	// SourceAliyun 是唯一使用的源标识（保留名字而不是散落的字面量）。
	SourceAliyun = "aliyun"

	// nodeBase 是 node 归档的下载根。
	nodeBase = "https://mirrors.aliyun.com/nodejs-release"
	// pypiIndex 是 Python 包的 simple 索引。
	pypiIndex = "https://mirrors.aliyun.com/pypi/simple/"
	// pyBuildBase 是 CPython 解释器归档的下载根。
	pyBuildBase = "https://registry.npmmirror.com/-/binary/python-build-standalone"
	// uvPyPkg 是 uv 在 PyPI 上的包名（我们取它的 wheel，里面有可执行文件）。
	uvPyPkg = "uv"
)

// nodeSHA256 / uvWheelSHA256 是各架构下载物的 SHA-256。
//
// **必须校验**：与 claudebin 的 dist.integrity、sandboxbin 的 debSHA256 同一条口径。
// 解出来的东西会被用来执行任意代码（node 跑 playwright 与 npm postinstall）。
//
// 升级版本时三张表一起改，runtimebin_test.go 会钉住「表里必须有本平台的项」。
var (
	nodeSHA256 = map[string]string{
		"linux/amd64": "382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae",
		"linux/arm64": "47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420",
	}
	// uv 的 wheel 摘要（取自 PyPI 的 simple 索引，形如 `...whl#sha256=<hex>`）。
	// 与 node 那两张表同一口径：解出来的东西会被执行，必须校验。
	uvWheelSHA256 = map[string]string{
		"linux/amd64": "282acd989aab172885143c209d8ecf3b5cce1d38a8756f243567853039f26dde",
		// arm64 的 wheel 摘要：装到 arm64 时现取（见 uvWheelURL 的注释），这里留空。
		"linux/arm64": "",
	}
)

var (
	ErrBusy        = errors.New("runtimebin: 已有安装任务在进行")
	ErrBadTarget   = errors.New("runtimebin: 未知的安装目标")
	ErrUnsupported = errors.New("runtimebin: 当前平台没有预编译运行时")
	ErrBadSource   = errors.New("runtimebin: 未知的下载源")
	ErrNotReady    = errors.New("runtimebin: 运行时未安装")
	ErrChecksum    = errors.New("runtimebin: 下载内容与官方摘要不一致")
)

// 平台标识（用于查哈希表与拼 URL）。
func platformID() string { return runtime.GOOS + "/" + runtime.GOARCH }

// nodeArch 把 GOARCH 映射成 node 官方 tarball 的架构名。
func nodeArch() (string, error) {
	switch runtime.GOARCH {
	case "amd64":
		return "x64", nil
	case "arm64":
		return "arm64", nil
	}
	return "", fmt.Errorf("%w: node 没有 %s 的构建", ErrUnsupported, runtime.GOARCH)
}

// uvArch 把 GOARCH 映射成 uv release 的架构名。
func uvArch() (string, error) {
	switch runtime.GOARCH {
	case "amd64":
		return "x86_64", nil
	case "arm64":
		return "aarch64", nil
	}
	return "", fmt.Errorf("%w: uv 没有 %s 的构建", ErrUnsupported, runtime.GOARCH)
}

// Supported 报告这台机器能不能托管这两个运行时。
func Supported() bool {
	_, e1 := nodeArch()
	_, e2 := uvArch()
	return e1 == nil && e2 == nil && runtime.GOOS == "linux"
}

// NodeStatus 是 node 托管的一份快照。
type NodeStatus struct {
	Version   string `json:"version"`
	Installed bool   `json:"installed"`
	Path      string `json:"path"`
	// NpmPath 是同目录下的 npm（官方 tarball 自带，不用另装）。
	NpmPath string `json:"npm_path"`
	// Version2 是 `node -v` 的实测输出（与 Version 对得上才可信）。
	Version2  string `json:"version_actual"`
	SizeBytes int64  `json:"size_bytes"`
	// OutdatedVersion 是当前钉死版本没装、但磁盘上还留着旧托管版本时的那个版本号。
	// 升级 ccweb 会改钉死的 node 版本，旧目录还在，界面据此说「需要更新」而不是「未安装」。
	OutdatedVersion string `json:"outdated_version"`
}

// PythonStatus 是 Python 托管的一份快照。
type PythonStatus struct {
	// UVVersion / PyVersion 是两个钉死的版本。
	UVVersion string `json:"uv_version"`
	PyVersion string `json:"py_version"`
	// UVPath 是 uv 可执行路径（空表示没装）。
	UVPath string `json:"uv_path"`
	// Installed 表示解释器就位且能跑。
	Installed bool   `json:"installed"`
	Path      string `json:"path"`
	// Venv 是 Office 用的那个库环境（库装在这里，不装进托管解释器本身）。
	Venv string `json:"venv"`
	// VenvInstalled 表示 venv 里那几库都在。
	VenvInstalled bool  `json:"venv_installed"`
	SizeBytes     int64 `json:"size_bytes"`
	// OutdatedVersion 与 NodeStatus.OutdatedVersion 同义：磁盘上只有旧托管解释器。
	OutdatedVersion string `json:"outdated_version"`
}

// JobStatus 是**某一步骤**的安装快照。
//
// 三个步骤（Node.js / Python / Python 库）各自独立安装、独立报错：它们下载的东西
// 不同（node tarball / CPython 归档 / PyPI wheel），失败原因也各不相同。做成一条
// 流水线的话，一次 Python 库装失败会把已经装好的 node 一起清掉、界面上三行全部
// 退回「未安装」——而用户只是点了一个「安装库」。
type JobStatus struct {
	Phase   string `json:"phase"`
	Note    string `json:"note"`
	Error   string `json:"error"`
	Running bool   `json:"running"`
}

// InstallStatus 是三个步骤各自的状态（键与 Target* 常量同名）。
type InstallStatus struct {
	Node   JobStatus `json:"node"`
	Python JobStatus `json:"python"`
	Libs   JobStatus `json:"libs"`
}

// Status 是给界面的完整快照。
type Status struct {
	Root string `json:"root"`
	// Supported 为 false 时前端把三个安装按钮都禁掉并说明原因。
	Supported bool         `json:"supported"`
	Node      NodeStatus   `json:"node"`
	Python    PythonStatus `json:"python"`
	// Install 是三个步骤各自的进度 / 错误（互不影响）。
	Install InstallStatus `json:"install"`
	// Running 表示**任一步骤**在跑——前端据此决定要不要轮询。
	Running bool `json:"running"`
	// Needed 表示「该装而没装」——界面据此在对话页顶部挂一条常驻提示。
	//
	// 由后端算而不是前端拼：这个判定要对齐后端的实际行为（没装时 PathDirs()
	// 返回空，内置浏览器与 Office 引擎都跑不起来）。它是**一个布尔**，因为
	// 「没装」的几种情形（什么都没有 / 只缺 Python 库 / 平台不支持）界面上
	// 该说的话不一样，但「要不要提醒」是同一个答案。
	Needed bool `json:"needed"`
}

// 三个可独立安装的步骤。字符串同时是接口参数与 InstallStatus 的键名。
//
// **依赖顺序是 python → libs**：库装在 venv 里，venv 由托管的 CPython 建出来。
// node 与它们无关（它在自己那份 tarball 里自带 npm）。
const (
	TargetNode   = "node"
	TargetPython = "python"
	TargetLibs   = "libs"
)

// Manager 管理两个运行时。并发安全。
type Manager struct {
	root string

	mu       sync.Mutex
	jobs     map[string]*installJob
	readyHks []func()
	// pyPkgs 是要装进 venv 的库（由装配层通过 SetPyPackages 提供）。
	pyPkgs []PyPkg
	// pyDirOverride 是 uv 实际装出来的解释器目录（补丁号与钉的不一致时用）。
	pyDirOverride string

	clientOnce sync.Once
	httpClient *http.Client
}

type installJob struct {
	phase   string
	note    string
	err     string
	running bool
	cancel  context.CancelFunc
}

// stepStatus 把 job 摊成对外的快照；job 缺席时按「磁盘上装没装」给一个静态答案。
func stepStatus(job *installJob, installed bool) JobStatus {
	if job == nil {
		if installed {
			return JobStatus{Phase: PhaseDone}
		}
		return JobStatus{}
	}
	return JobStatus{Phase: job.phase, Note: job.note, Error: job.err, Running: job.running}
}

// SetProxySource 接上「当前代理」的取值函数（与其它托管组件同一条口径）。
func SetProxySource(fn func() string) { proxySource = fn }

// proxySource 是设置里配的代理；空表示没配。
//
// **与其它托管组件的关键差别**：node 官方 tarball 与 uv 都在 GitHub /
// nodejs.org 上，国内直连常常超时（实测这台机器不经代理 15 秒 0 字节）。
// 所以这里的 client() 在「设置里没配代理」时会回落到进程环境变量的代理
// （http.ProxyFromEnvironment），而不是像 netproxy.Func 那样直连——
// 后者对 npm/pypi 镜像（国内直连）是对的，对 GitHub 是错的。
// 用户显式配了代理时仍然优先用设置里的那份。
var proxySource = func() string { return "" }

// Open 打开（必要时创建）运行时根目录。
func Open(root string) (*Manager, error) {
	if strings.TrimSpace(root) == "" {
		return nil, errors.New("runtimebin: 运行时目录为空")
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		return nil, fmt.Errorf("runtimebin: 创建运行时目录: %w", err)
	}
	return &Manager{root: root, jobs: map[string]*installJob{}}, nil
}

// Root 返回运行时根目录。
func (m *Manager) Root() string { return m.root }

/* ---------------------------------------------------------------- 路径 */

// nodeRuntimeDir 是固定版本 node 的目录。
func (m *Manager) nodeRuntimeDir() string {
	return filepath.Join(m.root, "node", NodeVersion)
}

// NodeBin 是托管 node 的路径。
func (m *Manager) NodeBin() string {
	return filepath.Join(m.nodeRuntimeDir(), "bin", "node")
}

// NpmBin 是托管 npm 的路径（官方 tarball 自带）。
func (m *Manager) NpmBin() string {
	return filepath.Join(m.nodeRuntimeDir(), "bin", "npm")
}

// NodeInstalled 报告托管 node 是否就位。
func (m *Manager) NodeInstalled() bool {
	if st, err := os.Stat(m.NodeBin()); err != nil || st.IsDir() {
		return false
	}
	if _, err := os.Stat(m.NpmBin()); err != nil {
		return false
	}
	return true
}

// uvBinDir / UVBin 是托管 uv 的位置。
func (m *Manager) uvBinDir() string { return filepath.Join(m.root, "python", "uv", UVVersion) }

// UVBin 是托管 uv 可执行文件的路径。
func (m *Manager) UVBin() string { return filepath.Join(m.uvBinDir(), "uv") }

// pythonInstallDir 是 `uv python install` 的落点（UV_PYTHON_INSTALL_DIR）。
func (m *Manager) pythonInstallDir() string { return filepath.Join(m.root, "python") }

// PyRuntimeDir 是 uv 装出来的那个解释器目录。
//
// uv 的命名是 `cpython-<版本>-<平台>-<libc>`，平台串要现算：写死会把 arm64 的机器
// 指到一个不存在的目录（而表现是「明明装了却说没装」）。
func (m *Manager) PyRuntimeDir() string {
	m.mu.Lock()
	override := m.pyDirOverride
	m.mu.Unlock()
	if override != "" {
		return override
	}
	return filepath.Join(m.pythonInstallDir(),
		fmt.Sprintf("cpython-%s-linux-%s-gnu", PythonVersion, uvArchOrEmpty()))
}

func uvArchOrEmpty() string {
	a, err := uvArch()
	if err != nil {
		return "unknown"
	}
	return map[string]string{"x86_64": "x86_64", "aarch64": "aarch64"}[a]
}

// PyBin 是托管 Python 解释器的路径。
func (m *Manager) PyBin() string { return filepath.Join(m.PyRuntimeDir(), "bin", "python3") }

// PyInstalled 报告托管 Python 是否就位。
func (m *Manager) PyInstalled() bool {
	st, err := os.Stat(m.PyBin())
	return err == nil && !st.IsDir()
}

// VenvDir 是 Office 那些库所在的 venv。
func (m *Manager) VenvDir() string { return filepath.Join(m.root, "python", "office-venv") }

// VenvPython 是那个 venv 的解释器 —— **模型该用的就是它**。
func (m *Manager) VenvPython() string { return filepath.Join(m.VenvDir(), "bin", "python3") }

// VenvInstalled 报告 venv 与其中的库是否都在。
func (m *Manager) VenvInstalled() bool {
	_, err := os.Stat(filepath.Join(m.VenvDir(), ".ready"))
	return err == nil
}

// PathDirs 返回该插进 claude 子进程 PATH 的目录（按优先级）。
//
// **顺序有意义**：托管 node 与托管 Python 的 venv 都要排在系统那个前面，
// 否则模型 `python3` 会解析到系统的 EXTERNALLY-MANAGED 解释器上，
// `node` 会解析到应用商店那份（版本不可控）。
func (m *Manager) PathDirs() []string {
	var out []string
	if m.NodeInstalled() {
		out = append(out, filepath.Join(m.nodeRuntimeDir(), "bin"))
	}
	if m.VenvInstalled() {
		out = append(out, filepath.Join(m.VenvDir(), "bin"))
	} else if m.PyInstalled() {
		// venv 还没建好时至少给出托管解释器（它也能跑，只是没有第三方库）。
		out = append(out, filepath.Join(m.PyRuntimeDir(), "bin"))
	}
	return out
}

// Status 返回当前快照。
func (m *Manager) Status() Status {
	m.mu.Lock()
	var snaps map[string]installJob
	if len(m.jobs) > 0 {
		snaps = make(map[string]installJob, len(m.jobs))
		for k, v := range m.jobs {
			snaps[k] = *v
		}
	}
	m.mu.Unlock()

	nodeInstalled := m.NodeInstalled()
	pyInstalled := m.PyInstalled()
	venvInstalled := pyInstalled && m.VenvInstalled()

	st := Status{
		Root:      m.root,
		Supported: Supported(),
		Node: NodeStatus{
			Version:   NodeVersion,
			Installed: nodeInstalled,
			Path:      m.NodeBin(),
			NpmPath:   m.NpmBin(),
		},
		Python: PythonStatus{
			UVVersion: UVVersion,
			PyVersion: PythonVersion,
			UVPath:    m.UVBin(),
			Installed: pyInstalled,
			Path:      m.PyBin(),
			Venv:      m.VenvPython(),
		},
	}
	if st.Node.Installed {
		st.Node.SizeBytes = dirSize(m.nodeRuntimeDir())
		st.Node.Version2 = m.probeNodeVersion()
	} else {
		st.Node.OutdatedVersion = m.oldNodeVersion()
	}
	if st.Python.Installed {
		st.Python.SizeBytes = dirSize(m.PyRuntimeDir()) + dirSize(m.VenvDir())
		st.Python.VenvInstalled = venvInstalled
	} else {
		st.Python.OutdatedVersion = m.oldPyVersion()
	}
	st.Needed = st.Supported && !(st.Node.Installed && st.Python.Installed && st.Python.VenvInstalled)

	// 三步各自报各自的进度与错误（见 JobStatus 的说明）。
	step := func(target string, installed bool) JobStatus {
		if s, ok := snaps[target]; ok {
			return stepStatus(&s, installed)
		}
		return stepStatus(nil, installed)
	}
	st.Install = InstallStatus{
		Node:   step(TargetNode, st.Node.Installed),
		Python: step(TargetPython, st.Python.Installed),
		Libs:   step(TargetLibs, st.Python.VenvInstalled),
	}
	st.Running = st.Install.Node.Running || st.Install.Python.Running || st.Install.Libs.Running
	return st
}

// oldNodeVersion 在当前钉死的 node 未安装时找出磁盘上残留的旧托管版本。
//
// 只看带 bin/node 与 bin/npm 的目录：半截安装（上次下载中断）不算「装过旧版本」。
func (m *Manager) oldNodeVersion() string {
	base := filepath.Join(m.root, "node")
	entries, err := os.ReadDir(base)
	if err != nil {
		return ""
	}
	var found []string
	for _, e := range entries {
		name := e.Name()
		if !e.IsDir() || name == NodeVersion || strings.HasPrefix(name, ".") {
			continue
		}
		bin := filepath.Join(base, name, "bin")
		if isRegularFile(filepath.Join(bin, "node")) && isRegularFile(filepath.Join(bin, "npm")) {
			found = append(found, name)
		}
	}
	if len(found) == 0 {
		return ""
	}
	sort.Sort(sort.Reverse(sort.StringSlice(found)))
	return found[0]
}

// oldPyVersion 在当前钉死的 Python 未安装时找出磁盘上残留的旧托管解释器。
func (m *Manager) oldPyVersion() string {
	base := m.pythonInstallDir()
	entries, err := os.ReadDir(base)
	if err != nil {
		return ""
	}
	current := filepath.Base(m.PyRuntimeDir())
	var found []string
	for _, e := range entries {
		name := e.Name()
		if !e.IsDir() || name == current || !strings.HasPrefix(name, "cpython-") {
			continue
		}
		if !isRegularFile(filepath.Join(base, name, "bin", "python3")) {
			continue
		}
		// 目录名形如 cpython-3.14.10-linux-x86_64-gnu，取版本段给界面显示。
		v := strings.TrimPrefix(name, "cpython-")
		if i := strings.IndexByte(v, '-'); i > 0 {
			v = v[:i]
		}
		if v != "" {
			found = append(found, v)
		}
	}
	if len(found) == 0 {
		return ""
	}
	sort.Sort(sort.Reverse(sort.StringSlice(found)))
	return found[0]
}

// isRegularFile 报告 p 是否存在且不是目录。
// os.Stat 跟随符号链接：node 的 bin/npm 本身就是指向 npm-cli.js 的符号链接。
func isRegularFile(p string) bool {
	st, err := os.Stat(p)
	return err == nil && !st.IsDir()
}

// probeNodeVersion 跑一次 `node -v`（只在状态查询时、且已装时跑）。
func (m *Manager) probeNodeVersion() string {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := m.runCapture(ctx, nil, m.NodeBin(), "-v")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(out)
}

/* ---------------------------------------------------------------- 工具 */

// client 返回带代理的 HTTP 客户端。
func (m *Manager) client() *http.Client {
	m.clientOnce.Do(func() {
		m.httpClient = &http.Client{
			Transport: &http.Transport{
				Proxy: func(req *http.Request) (*url.URL, error) {
					if strings.TrimSpace(proxySource()) == "" {
						// 没配：回落到环境变量（部署脚本 / systemd 里常有一份）。
						// 这是唯一一个这么做的托管组件，理由见 proxySource 的注释。
						return http.ProxyFromEnvironment(req)
					}
					return netproxy.Func(proxySource())(req)
				},
				ResponseHeaderTimeout: 60 * time.Second,
				TLSHandshakeTimeout:   20 * time.Second,
				IdleConnTimeout:       90 * time.Second,
			},
		}
	})
	return m.httpClient
}

// runCapture 跑一条命令并收集输出（带超时与独立进程组）。
func (m *Manager) runCapture(ctx context.Context, env []string, name string, args ...string) (string, error) {
	cmd := commandContext(ctx, name, args...)
	if env != nil {
		cmd.Env = env
	}
	setPgid(cmd)
	out, err := cmd.CombinedOutput()
	if ctx.Err() != nil {
		return string(out), ctx.Err()
	}
	return string(out), err
}

// RunResult 是一次 Python 调用的结果。
//
// Stdout / Stderr **分开**收（不像 runCapture 那样合并）：调用方要靠 stdout 解析
// 生成器的 JSON 结果，而库里偶尔会往 stderr 打警告（openpyxl 的 deprecation、
// 字体缺失）——合并之后 JSON 就被那些警告污染了，解析直接失败。
type RunResult struct {
	Stdout string
	Stderr string
	Err    error
}

// RunPython 用**托管 venv 的解释器**跑一个脚本。
//
// 为什么一定要走这里、而不是让调用方直接 exec `python3`：
//   - PATH 里那个 `python3` 是会话环境的，可能不是托管的（极简模式、或者用户
//     自己在 Bash 里改了 PATH）；
//   - venv 才是装了 python-docx / openpyxl / python-pptx 的那个。
//     跑错解释器的症状是 ModuleNotFoundError，看起来像「库没装」。
func (m *Manager) RunPython(ctx context.Context, script string, args ...string) RunResult {
	if !m.VenvInstalled() {
		return RunResult{Err: ErrNotReady}
	}
	cmd := commandContext(ctx, m.VenvPython(), append([]string{script}, args...)...)
	cmd.Env = m.env()
	setPgid(cmd)
	var out, errb strings.Builder
	// 上限：生成器的输出只有几百字节，但错误栈可能很长；各留 1MB 足够。
	cmd.Stdout = &limitedWriter{w: &out, left: 1 << 20}
	cmd.Stderr = &limitedWriter{w: &errb, left: 1 << 20}
	err := cmd.Run()
	if ctx.Err() != nil {
		err = ctx.Err()
	}
	return RunResult{Stdout: out.String(), Stderr: errb.String(), Err: err}
}

// limitedWriter 是带上限的写入器：超过上限就只保留前面的内容。
type limitedWriter struct {
	w    interface{ Write([]byte) (int, error) }
	left int
}

func (l *limitedWriter) Write(p []byte) (int, error) {
	if l.left <= 0 {
		return len(p), nil
	}
	if len(p) > l.left {
		p = p[:l.left]
	}
	n, err := l.w.Write(p)
	l.left -= n
	return n, err
}

// dirSize 递归统计目录字节数。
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

// staleNodeVersions / stalePyVersions 列出磁盘上别的版本目录（升级后留下的）。
func (m *Manager) staleDirs() []string {
	var out []string
	for _, spec := range []struct{ dir, current string }{
		{filepath.Join(m.root, "node"), NodeVersion},
		{filepath.Join(m.root, "python", "uv"), UVVersion},
	} {
		entries, err := os.ReadDir(spec.dir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if !e.IsDir() || e.Name() == spec.current || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			// python/ 下还有解释器目录与 venv，它们不是「版本目录」，跳过。
			if e.Name() == "office-venv" || strings.HasPrefix(e.Name(), "cpython-") {
				continue
			}
			out = append(out, e.Name())
		}
	}
	sort.Strings(out)
	return out
}

// StaleVersions 供界面显示与清理。
func (m *Manager) StaleVersions() []string { return m.staleDirs() }

// PruneStale 删掉旧版本目录。
func (m *Manager) PruneStale() ([]string, error) {
	stale := m.staleDirs()
	for _, v := range stale {
		for _, parent := range []string{filepath.Join(m.root, "node"), filepath.Join(m.root, "python", "uv")} {
			p := filepath.Join(parent, v)
			if _, err := os.Stat(p); err == nil {
				if err := os.RemoveAll(p); err != nil {
					return nil, fmt.Errorf("runtimebin: 删除旧版本 %s: %w", v, err)
				}
			}
		}
	}
	return stale, nil
}

// Remove 删掉**某一步骤**的东西。
//
// 分步骤删是为了和分步骤装对齐：只重装 Python 库时不该把 node 也删掉，
// 而重装 node 时也不该连带清掉 venv（那会让 Office 生成文档跟着坏掉）。
//
// libs 只删 venv、**不动解释器**；python 删解释器与 venv（venv 指向它，
// 留着就是个指向空目录的坏环境）。
func (m *Manager) Remove(target string) error {
	if m.Busy() {
		return ErrBusy
	}
	var paths []string
	switch target {
	case TargetNode:
		paths = []string{filepath.Join(m.root, "node")}
	case TargetPython:
		paths = []string{filepath.Join(m.root, "python")}
	case TargetLibs:
		paths = []string{m.VenvDir()}
	default:
		return ErrBadTarget
	}
	for _, p := range paths {
		if err := os.RemoveAll(p); err != nil {
			return fmt.Errorf("runtimebin: 删除运行时: %w", err)
		}
	}
	if target == TargetPython {
		// 解释器目录被删之后，缓存下来的 override 就是一条死路径。
		// **只在删 python 时清**：删库（libs）不碰解释器，清掉它会让 PyInstalled
		// 退回按钉死的目录名判定，补丁号不一致的机器上会误报「未安装」。
		m.mu.Lock()
		m.pyDirOverride = ""
		m.mu.Unlock()
	}
	return nil
}

// Busy 报告是否有安装任务在跑（任一步骤）。
func (m *Manager) Busy() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, j := range m.jobs {
		if j.running {
			return true
		}
	}
	return false
}

// SetReadyHook 接上「安装完成」的回调（装配层用它同步 MCP 注册 / 重启提示）。
func (m *Manager) SetReadyHook(fn func()) {
	m.mu.Lock()
	m.readyHks = append(m.readyHks, fn)
	m.mu.Unlock()
}

func (m *Manager) fireReady() {
	m.mu.Lock()
	hooks := append([]func(){}, m.readyHks...)
	m.mu.Unlock()
	for _, fn := range hooks {
		fn()
	}
}

// sha256File 返回文件的十六进制 sha256。
func sha256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// 让 encoding/base64 的导入不被优化掉（uv 的 .sha256 文件里带的是纯 hex，
// 但 npm 那边的 integrity 是 base64——两个包共用这个辅助文件，留个引用）。
var _ = base64.StdEncoding

// PyPkgList 返回当前配置要装的库（装配层用它做类型转换）。
func (m *Manager) PyPkgList() []PyPkg {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]PyPkg{}, m.pyPkgs...)
}
