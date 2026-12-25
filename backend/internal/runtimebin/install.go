package runtimebin

// 安装流程：下载 node 官方 tarball → 解包；下载 uv → 解包；用 uv 装 CPython →
// 建 Office 用的 venv 并装库。三步各自独立可重试，任何一步失败都清掉自己的半成品。

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"ccweb/backend/internal/netproxy"
)

// maxArchiveBytes 是单个归档的上限（node 32MB、uv 8MB，给 256MB 足够）。
// 是变量不是常量：测试要调小来钉住「超过上限就停」。
var maxArchiveBytes int64 = 256 << 20

// installTimeout 是整条安装链路的上限。
//
// 实测（2026-12，这台机器）：node 归档 8.5 秒、uv 6.5 秒、CPython 81 秒。
// 给 30 分钟覆盖「网慢 + 镜像慢」，超时仍然有上限。
const installTimeout = 30 * time.Minute

// StartInstall 启动**某一步骤**的安装（node / python / libs）。
//
// **三步各自独立**：下载的东西不同（node tarball、CPython 归档、PyPI wheel）、
// 失败原因也不同，所以状态与错误各报各的。做成一条流水线时，一次 Python 库
// 装失败会把已经装好的 node 一起清掉，界面上三行全退回「未安装」。
// 唯二的顺序约束是：python 必须先于 libs（venv 建在托管解释器上），
// node 与它们无关（它自带 npm）。
//
// **不带下载源参数**：源固定为阿里（见 runtimebin.go 的说明）。少一个参数就
// 少一类「选错了源，装到 30% 卡住」的问题。
func (m *Manager) StartInstall(target string) error {
	if !Supported() {
		return ErrUnsupported
	}
	var run func(ctx context.Context, job *installJob, pkgs []PyPkg) error
	switch target {
	case TargetNode:
		run = func(ctx context.Context, job *installJob, _ []PyPkg) error {
			return m.installNode(ctx, job)
		}
	case TargetPython:
		run = func(ctx context.Context, job *installJob, _ []PyPkg) error {
			if err := m.installUV(ctx, job); err != nil {
				return err
			}
			return m.installPython(ctx, job)
		}
	case TargetLibs:
		// 库装在 uv 建的 venv 里，venv 建在托管解释器上：没有解释器就没有落点。
		// 先挡在这里，否则报出来的是 uv 的一句 "venv 失败"，看不出缺哪一步。
		if !m.PyInstalled() {
			return ErrNotReady
		}
		run = m.installVenv
	default:
		return ErrBadTarget
	}

	m.mu.Lock()
	if j := m.jobs[target]; j != nil && j.running {
		m.mu.Unlock()
		return ErrBusy
	}
	ctx, cancel := context.WithTimeout(context.Background(), installTimeout)
	job := &installJob{phase: PhaseDownloading, running: true, cancel: cancel, note: "准备安装"}
	m.jobs[target] = job
	// 库装哪些，由装配层决定（Office 需要的那几个）。
	pkgs := append([]PyPkg{}, m.pyPkgs...)
	m.mu.Unlock()

	go m.run(ctx, job, target, pkgs, run)
	return nil
}

// PyPkg 是一项要装进 venv 的 Python 包（名字 + 锁死的版本）。
type PyPkg struct {
	Name    string
	Version string
}

// SetPyPackages 接上「往 venv 里装哪些库」。
//
// 由装配层（officebin）提供：那些库是 Office 生成文档用的，版本锁在那边，
// 这里只负责装。两边各写一份版本表必然漂移。
func (m *Manager) SetPyPackages(pkgs []PyPkg) {
	m.mu.Lock()
	m.pyPkgs = pkgs
	m.mu.Unlock()
}

// Cancel 取消进行中的安装（幂等）。
//
// target 为空时取消**所有**在跑的步骤（界面上「全部取消」的位置就在进度条旁边，
// 那里不该逼用户先分辨是哪一步）。
func (m *Manager) Cancel(target string) error {
	m.mu.Lock()
	var jobs []*installJob
	for k, j := range m.jobs {
		if j == nil || !j.running || j.cancel == nil {
			continue
		}
		if target == "" || k == target {
			jobs = append(jobs, j)
		}
	}
	m.mu.Unlock()
	for _, j := range jobs {
		j.cancel()
	}
	return nil
}

func (m *Manager) run(ctx context.Context, job *installJob, target string, pkgs []PyPkg, run func(context.Context, *installJob, []PyPkg) error) {
	if job.cancel != nil {
		defer job.cancel()
	}
	err := run(ctx, job, pkgs)

	m.mu.Lock()
	job.running = false
	switch {
	case err == nil:
		job.phase, job.note, job.err = PhaseDone, "已安装", ""
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		job.phase, job.err, job.note = PhaseCancelled, "", "已取消"
	default:
		job.phase, job.err, job.note = PhaseError, err.Error(), ""
	}
	m.mu.Unlock()

	// 失败时清掉**本步骤装坏的半成品**：留一棵装了一半的目录会让下一次安装
	// 看起来「已经好了」。别的步骤的产物一律不动——那是它们自己装好的。
	//
	// 只清「我们亲手解包、可能留半截」的那几样（node / uv）。解释器与 venv 由 uv
	// 自己保证原子性（下载到临时目录再挪），装失败了**原来那份往往还在**——
	// 一律删掉的话，「重装失败」会把还在用的解释器一起带走，那是比装不上更糟的结果。
	if err != nil {
		switch target {
		case TargetNode:
			_ = os.RemoveAll(m.nodeRuntimeDir())
		case TargetPython:
			_ = os.RemoveAll(m.uvBinDir())
			if !m.PyInstalled() {
				_ = os.RemoveAll(m.PyRuntimeDir())
			}
		case TargetLibs:
			// installVenv 一开始就清了旧 venv，失败时留的是这次建了半截的那个。
			_ = os.RemoveAll(m.VenvDir())
		}
		return
	}
	m.fireReady()
}

/* ---------------------------------------------------------------- node */

func nodeURL() (string, error) {
	arch, err := nodeArch()
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%s/v%s/node-v%s-linux-%s.tar.xz", nodeBase, NodeVersion, NodeVersion, arch), nil
}

func (m *Manager) installNode(ctx context.Context, job *installJob) error {
	arch, err := nodeArch()
	if err != nil {
		return err
	}
	want := nodeSHA256[platformID()]
	if want == "" {
		return fmt.Errorf("%w: 没有 node %s 在本平台的摘要", ErrUnsupported, runtimeID())
	}
	u, err := nodeURL()
	if err != nil {
		return err
	}

	m.setPhase(job, PhaseDownloading, "正在下载 Node.js "+NodeVersion)
	archive := filepath.Join(m.root, ".tmp-node.tar.xz")
	if err := m.fetchVerified(ctx, u, archive, want); err != nil {
		return err
	}
	defer os.Remove(archive)

	m.setPhase(job, PhaseExtracting, "正在解包 Node.js")
	if err := os.RemoveAll(m.nodeRuntimeDir()); err != nil {
		return fmt.Errorf("runtimebin: 清理旧 node: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(m.nodeRuntimeDir()), 0o755); err != nil {
		return fmt.Errorf("runtimebin: 创建 node 目录: %w", err)
	}
	// 官方 tarball 顶层是 `node-v<版本>-linux-<arch>/`，解包时去掉这一层。
	if err := extractTarXZ(archive, m.nodeRuntimeDir(), true); err != nil {
		return err
	}
	if !m.NodeInstalled() {
		return errors.New("runtimebin: node 解包后没有 bin/node 或 bin/npm")
	}
	// 先确认它能跑起来，必要时把宿主缺的共享库自带进来（见 syslib.go）。
	//
	// **这一步必须在 npm 自检之前**：缺库时报的是「node 起不来」，而 npm 走
	// `#!/usr/bin/env node`，它报的是同一件事、但错误里混着一层 env —— 看起来
	// 像「npm 坏了」，实际是宿主缺 libatomic。先跑 node 本体，归因才对得上。
	m.setPhase(job, PhaseInstalling, "正在校验 Node.js 运行时")
	if err := m.ensureNodeLibs(ctx, job); err != nil {
		return err
	}
	// npm 是个指向 lib/node_modules/npm/bin/npm-cli.js 的相对符号链接，
	// 解包时我们保留符号链接（tar.TypeSymlink 会被还原），但要确认它能跑。
	//
	// **必须用托管 node 显式跑 npm-cli.js**，不能直接 exec `bin/npm`：那个符号链接的
	// 目标是 `#!/usr/bin/env node` 脚本，它会去 PATH 里找 node，而 ccweb 进程的 PATH
	// 里通常没有托管 node（正是这个函数要装的那份）。实测裸跑会回
	// `env: 'node': No such file or directory`（exit 127），整条安装被判失败、
	// 刚解包的 node 又被 run() 清掉——症状是界面三项全「未安装」+ 一句 npm 跑不起来。
	// officebin 装引擎那条同理（`node <npm> install ...`）。
	ctx2, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	out, err := m.runCapture(ctx2, m.env(), m.NodeBin(), m.NpmBin(), "--version")
	if err != nil {
		return fmt.Errorf("runtimebin: 托管 npm 跑不起来（%s）: %w", strings.TrimSpace(out), err)
	}
	_ = arch
	return nil
}

/* ---------------------------------------------------------------- uv */

func (m *Manager) installUV(ctx context.Context, job *installJob) error {
	arch, err := uvArch()
	if err != nil {
		return err
	}
	want := uvWheelSHA256[platformID()]

	m.setPhase(job, PhaseDownloading, "正在下载 uv "+UVVersion)
	// **不走 GitHub**：uv 的 release 只在 GitHub 上，而本机直连 GitHub 实测超时。
	// 它同时发布在 PyPI（manylinux wheel，里面就是可执行文件），而 PyPI 有国内镜像。
	// 因此这里按「wheel 名 → simple 索引里的实际路径」取，而不是拼 release 地址。
	whlURL, whlSHA, err := m.resolveUVWheel(ctx, arch, want)
	if err != nil {
		return err
	}
	whl := filepath.Join(m.root, ".tmp-uv.whl")
	if err := m.fetchVerified(ctx, whlURL, whl, whlSHA); err != nil {
		return err
	}
	defer os.Remove(whl)

	m.setPhase(job, PhaseExtracting, "正在解包 uv")
	if err := os.RemoveAll(m.uvBinDir()); err != nil {
		return fmt.Errorf("runtimebin: 清理旧 uv: %w", err)
	}
	if err := os.MkdirAll(m.uvBinDir(), 0o755); err != nil {
		return fmt.Errorf("runtimebin: 创建 uv 目录: %w", err)
	}
	// wheel 是个 zip；可执行文件在 `<包>-<版本>.data/scripts/uv`（少数轮子直接放
	// 在包目录里）。解包后把它挪到 uvBinDir/uv。
	if err := extractUVFromWheel(whl, m.UVBin()); err != nil {
		return err
	}
	_ = os.Chmod(m.UVBin(), 0o755)
	out, err := m.runCapture(ctx, m.env(), m.UVBin(), "--version")
	if err != nil {
		return fmt.Errorf("runtimebin: 托管 uv 跑不起来（%s）: %w", strings.TrimSpace(out), err)
	}
	return nil
}

// resolveUVWheel 在 PyPI 的 simple 索引里找到本平台 wheel 的地址与摘要。
//
// 为什么不在代码里写死一条 URL：镜像把文件挂在内容哈希路径下
// （`../../packages/98/42/.../uv-0.13.13-...whl`），这个路径在上游换版本/换镜像时
// 会变，而**索引页是稳定的**。索引里同时带 `#sha256=<hex>`，正好当摘要用。
//
// wantSHA 非空时优先用它（本平台钉死的那条）；为空（arm64）时用索引里的值。
func (m *Manager) resolveUVWheel(ctx context.Context, arch, wantSHA string) (string, string, error) {
	index := pypiSimpleURL(uvPyPkg)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, index, nil)
	if err != nil {
		return "", "", fmt.Errorf("runtimebin: 构造索引请求: %w", err)
	}
	resp, err := m.client().Do(req)
	if err != nil {
		return "", "", fmt.Errorf("runtimebin: 读取 uv 索引: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", "", fmt.Errorf("runtimebin: 读取 uv 索引返回 HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return "", "", fmt.Errorf("runtimebin: 读取 uv 索引内容: %w", err)
	}

	// 目标 wheel 名：`uv-<版本>-py3-none-manylinux*_<arch>*.whl`。
	want := fmt.Sprintf("uv-%s-py3-none-manylinux", UVVersion)
	archTag := map[string]string{"x86_64": "x86_64", "aarch64": "aarch64"}[arch]
	found := ""
	for _, line := range strings.Split(string(body), "\n") {
		if !strings.Contains(line, want) || !strings.Contains(line, archTag) || !strings.Contains(line, ".whl") {
			continue
		}
		found = line
		break
	}
	if found == "" {
		return "", "", fmt.Errorf("runtimebin: 镜像 %s 上没有 uv %s 的 %s wheel", index, UVVersion, arch)
	}

	var href, sha string
	if i := strings.Index(found, `href="`); i >= 0 {
		rest := found[i+6:]
		if j := strings.IndexByte(rest, '"'); j >= 0 {
			href = rest[:j]
		}
	}
	if i := strings.Index(found, "#sha256="); i >= 0 {
		rest := found[i+8:]
		end := len(rest)
		for k, c := range rest {
			if c == '"' || c == '<' || c == ' ' {
				end = k
				break
			}
		}
		sha = rest[:end]
	}
	if href == "" {
		return "", "", fmt.Errorf("runtimebin: uv wheel 的索引项里没有地址")
	}
	abs, err := resolveRelative(index, href)
	if err != nil {
		return "", "", err
	}
	if wantSHA != "" {
		sha = wantSHA
	}
	if len(sha) != 64 {
		return "", "", fmt.Errorf("%w: uv wheel 没有可用的 sha256（索引里是 %q）", ErrChecksum, sha)
	}
	return abs, sha, nil
}

// extractUVFromWheel 从 wheel（zip）里取出 uv 可执行文件放到 dst。
func extractUVFromWheel(whl, dst string) error {
	zr, err := zipOpen(whl)
	if err != nil {
		return fmt.Errorf("runtimebin: 打开 uv wheel: %w", err)
	}
	defer zr.Close()
	for _, f := range zr.File {
		name := f.Name
		// 标准位置是 `<pkg>-<ver>.data/scripts/uv`；也接受 `uv/uv` 与裸 `uv`。
		if !(strings.HasSuffix(name, ".data/scripts/uv") || name == "uv/uv" || name == "uv") {
			continue
		}
		if f.FileInfo().IsDir() {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			return fmt.Errorf("runtimebin: 读取 wheel 内文件: %w", err)
		}
		out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
		if err != nil {
			rc.Close()
			return fmt.Errorf("runtimebin: 写入 uv: %w", err)
		}
		_, cpErr := io.Copy(out, rc)
		rc.Close()
		if closeErr := out.Close(); cpErr == nil {
			cpErr = closeErr
		}
		if cpErr != nil {
			return fmt.Errorf("runtimebin: 写入 uv: %w", cpErr)
		}
		return nil
	}
	return errors.New("runtimebin: uv wheel 里找不到可执行文件")
}

/* ---------------------------------------------------------------- python */

func (m *Manager) installPython(ctx context.Context, job *installJob) error {
	m.setPhase(job, PhaseInstalling, "正在下载 Python "+PythonVersion)
	env := m.env()
	// uv 默认把解释器装到 ~/.local/share/uv/python，而 claude 的 HOME 可能只读。
	// UV_PYTHON_INSTALL_DIR 把它挪到我们的运行时目录下。
	if err := os.MkdirAll(m.pythonInstallDir(), 0o755); err != nil {
		return fmt.Errorf("runtimebin: 创建 Python 目录: %w", err)
	}
	// **这一步允许 uv 下载**：`python install` 本身就是下载动作，而 m.env() 里
	// 默认带着 `UV_PYTHON_DOWNLOADS=never`（那是给 venv/pip 用的：那两步不该
	// 自己去网上再拉一个解释器，必须用我们钉的这个）。实测带着 never 时它会直接报
	// "Python downloads are not allowed"。
	dlEnv := setEnv(env, "UV_PYTHON_DOWNLOADS=manual")
	// 解释器归档走阿里（uv 默认去 GitHub 拉，这台机器直连超时）。
	dlEnv = setEnv(dlEnv, "UV_PYTHON_INSTALL_MIRROR="+pyBuildBase)
	out, err := m.runCapture(ctx, dlEnv, m.UVBin(), "python", "install", PythonVersion)
	if err != nil {
		return fmt.Errorf("runtimebin: uv 安装 Python 失败: %s", truncate(strings.TrimSpace(out), 500))
	}
	if !m.PyInstalled() {
		// uv 可能装到了别的命名（版本补丁号不同）。扫一下目录找真正的位置。
		if dir := m.findInstalledPython(); dir != "" {
			m.mu.Lock()
			m.pyDirOverride = dir
			m.mu.Unlock()
		}
		if !m.PyInstalled() {
			return fmt.Errorf("runtimebin: uv 报告装好了，但找不到 cpython-%s 的解释器（%s）", PythonVersion, truncate(strings.TrimSpace(out), 300))
		}
	}
	return nil
}

// findInstalledPython 在 uv 的安装目录里找匹配的 CPython（补丁号可能不同）。
func (m *Manager) findInstalledPython() string {
	entries, err := os.ReadDir(m.pythonInstallDir())
	if err != nil {
		return ""
	}
	want := "cpython-" + majorMinor(PythonVersion) // cpython-3.12
	for _, e := range entries {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), want) {
			continue
		}
		p := filepath.Join(m.pythonInstallDir(), e.Name(), "bin", "python3")
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return filepath.Join(m.pythonInstallDir(), e.Name())
		}
	}
	return ""
}

// majorMinor 把 3.12.16 变成 3.12。
func majorMinor(v string) string {
	parts := strings.Split(v, ".")
	if len(parts) < 2 {
		return v
	}
	return parts[0] + "." + parts[1]
}

/* ---------------------------------------------------------------- venv */

func (m *Manager) installVenv(ctx context.Context, job *installJob, pkgs []PyPkg) error {
	m.setPhase(job, PhaseInstalling, "正在创建 Python 环境")
	if err := os.RemoveAll(m.VenvDir()); err != nil {
		return fmt.Errorf("runtimebin: 清理旧 venv: %w", err)
	}
	// UV_PYTHON_DOWNLOADS=never：只用已经装好的那个解释器，不许它再去网上拉
	// 一个新的（那样会绕过我们钉的版本，而且下次安装又多一份几百 MB 的副本）。
	env := setEnv(m.env(), "UV_PYTHON_DOWNLOADS=never")
	out, err := m.runCapture(ctx, env, m.UVBin(), "venv", "--python", PythonVersion, m.VenvDir())
	if err != nil {
		return fmt.Errorf("runtimebin: 创建 venv 失败: %s", truncate(strings.TrimSpace(out), 500))
	}
	if len(pkgs) == 0 {
		return nil
	}

	m.setPhase(job, PhaseDownloading, "正在下载 Python 库")
	args := []string{"pip", "install", "--python", m.VenvPython(), "--index-url", pypiIndex}
	for _, p := range pkgs {
		args = append(args, p.Name+"=="+p.Version)
	}
	out, err = m.runCapture(ctx, env, m.UVBin(), args...)
	if err != nil {
		return fmt.Errorf("runtimebin: 安装 Python 库失败: %s", truncate(strings.TrimSpace(out), 800))
	}

	// 真跑一次：只 import 的话，坏掉的 wheel 要到调用才炸。
	m.setPhase(job, PhaseInstalling, "正在校验 Python 库")
	const probe = `import docx, openpyxl, pptx
from docx import Document
from openpyxl import Workbook
from pptx import Presentation
Document().add_paragraph("x")
wb = Workbook(); wb.active["A1"] = "x"
p = Presentation(); p.slides.add_slide(p.slide_layouts[6])
print("ok")`
	out, err = m.runCapture(ctx, env, m.VenvPython(), "-c", probe)
	if err != nil || !strings.Contains(out, "ok") {
		return fmt.Errorf("runtimebin: Python 库装上了但用不起来: %s", truncate(strings.TrimSpace(out), 600))
	}
	// .ready 标记：它存在 = 上面每一步都过了。
	return os.WriteFile(filepath.Join(m.VenvDir(), ".ready"), []byte(PythonVersion+"\n"), 0o644)
}

/* ---------------------------------------------------------------- 环境 */

// env 是给 uv / pip 的环境。
//
// 三件事必须显式给：
//   - UV_PYTHON_INSTALL_DIR：否则 uv 把解释器装到 ~/.local/share/uv/python，
//     而 claude 的 HOME 可能是只读挂载（实测 Permission denied）；
//   - UV_CACHE_DIR 同理（实测 uv 连 ~/.cache/uv 都建不出来）；
//   - UV_PYTHON_DOWNLOADS=never：`uv venv` 默认可能自己去网上拉一个新解释器，
//     那会绕过我们钉的版本。
//
// HOME 也换成运行时目录下的可写目录（与 browserbin / officebin 同一条口径）。
func (m *Manager) env() []string {
	home := filepath.Join(m.root, "home")
	tmp := filepath.Join(m.root, "tmp")
	cache := filepath.Join(m.root, "cache")
	for _, d := range []string{home, tmp, cache} {
		_ = os.MkdirAll(d, 0o755)
	}
	env := []string{
		"PATH=" + nodeBinOrDefault(m),
		"HOME=" + home,
		"TMPDIR=" + tmp,
		"UV_PYTHON_INSTALL_DIR=" + m.pythonInstallDir(),
		"UV_CACHE_DIR=" + cache,
		"UV_NO_CONFIG=1",
		"PIP_DISABLE_PIP_VERSION_CHECK=1",
		"NO_COLOR=1",
	}
	return append(env, netproxy.Env(proxySource())...)
}

// nodeBinOrDefault 给 uv 用的 PATH：托管 node 的 bin 在前，其余沿用当前进程。
func nodeBinOrDefault(m *Manager) string {
	base := os.Getenv("PATH")
	if base == "" {
		base = "/usr/local/bin:/usr/bin:/bin"
	}
	if m.NodeInstalled() {
		return filepath.Join(m.nodeRuntimeDir(), "bin") + ":" + base
	}
	return base
}

/* ---------------------------------------------------------------- 下载 */

// userAgent 是下载请求用的标识。
//
// **必须带 User-Agent**：Go 的 http.Client 在不设时发 `Go-http-client/2.0`，
// 而 USTC 镜像对它直接回 403（实测：同一 URL，UA 换成 curl/8.0 或
// ccweb-runtime-installer 都是 200，`Go-http-client/2.0` 与不带 UA 是 403）。
// curl 默认带 UA，所以手工 curl 复现不出这个问题——症状是「浏览器能下、
// 应用下不了」，看起来像应用被镜像封了。
//
// sandboxbin 早记过这条（它取 bwrap 的 deb 走的也是 USTC），这里补上是因为
// 本函数原来只下阿里云：阿里云不挑 UA，接上 Debian 镜像之后才暴露。
const userAgent = "ccweb-runtime-installer"

// fetchVerified 下载 u 到 dst，并校验 sha256。
func (m *Manager) fetchVerified(ctx context.Context, u, dst, want string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return fmt.Errorf("runtimebin: 构造请求: %w", err)
	}
	req.Header.Set("User-Agent", userAgent)
	resp, err := m.client().Do(req)
	if err != nil {
		return fmt.Errorf("runtimebin: 下载 %s: %w", u, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("runtimebin: 下载 %s 返回 HTTP %d", u, resp.StatusCode)
	}
	if resp.ContentLength > maxArchiveBytes {
		return fmt.Errorf("runtimebin: 归档体积异常（%d 字节）: %s", resp.ContentLength, u)
	}

	f, err := os.Create(dst)
	if err != nil {
		return fmt.Errorf("runtimebin: 创建文件: %w", err)
	}
	defer f.Close()

	body := io.LimitReader(resp.Body, maxArchiveBytes+1)
	written, err := io.Copy(f, body)
	if err != nil {
		return fmt.Errorf("runtimebin: 写入文件: %w", err)
	}
	if written > maxArchiveBytes {
		_ = os.Remove(dst)
		return fmt.Errorf("runtimebin: 下载超过上限（%d MB）", maxArchiveBytes>>20)
	}

	got, err := sha256File(dst)
	if err != nil {
		return fmt.Errorf("runtimebin: 计算摘要: %w", err)
	}
	if !strings.EqualFold(got, want) {
		_ = os.Remove(dst)
		return fmt.Errorf("%w（期望 %s，实际 %s）：%s", ErrChecksum, want, got, u)
	}
	return nil
}

/* ---------------------------------------------------------------- 解包 */

// extractTarGZ / extractTarXZ 把归档解到 dst。
//
// stripTop 为 true 时去掉顶层目录（官方归档都套了一层 `<name>-<版本>/`）。
// 符号链接**保留**：node tarball 的 bin/npm → ../lib/node_modules/npm/bin/npm-cli.js
// 就是符号链接，丢掉它 npm 就不可用了。
func extractTarGZ(archive, dst string, stripTop bool) error {
	f, err := os.Open(archive)
	if err != nil {
		return fmt.Errorf("runtimebin: 打开归档: %w", err)
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return fmt.Errorf("runtimebin: 解压 gzip: %w", err)
	}
	defer gz.Close()
	return extractTar(gz, dst, stripTop)
}

func extractTarXZ(archive, dst string, stripTop bool) error {
	// Go 标准库没有 xz。用系统 tar（Debian 自带，支持 -J）解一层，再交给 hash 校验。
	// 为什么不用第三方库：一个只用来解一次归档的依赖不值得引进来。
	//
	// `--strip-components=1` 依赖调用方已经建好 dst：tar 不会替我们创建目标目录，
	// 而报错是「Cannot open: No such file or directory」——看起来像归档坏了。
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return fmt.Errorf("runtimebin: 创建解包目录: %w", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	cmd := commandContext(ctx, "tar", "-xJf", archive, "-C", dst, "--strip-components=1")
	setPgid(cmd)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("runtimebin: 解包 xz 失败（%s）: %w", truncate(strings.TrimSpace(string(out)), 300), err)
	}
	return nil
}

func extractTar(r io.Reader, dst string, stripTop bool) error {
	tr := tar.NewReader(r)
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return fmt.Errorf("runtimebin: 读归档: %w", err)
		}
		name := hdr.Name
		if stripTop {
			if i := strings.IndexByte(name, '/'); i >= 0 {
				name = name[i+1:]
			} else {
				continue // 顶层目录本身
			}
		}
		name = strings.TrimPrefix(name, "./")
		if name == "" {
			continue
		}
		if strings.HasPrefix(name, "..") || strings.HasPrefix(name, "/") {
			return fmt.Errorf("runtimebin: 归档内路径非法: %q", hdr.Name)
		}
		target := filepath.Join(dst, filepath.FromSlash(name))

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return fmt.Errorf("runtimebin: 创建目录: %w", err)
			}
		case tar.TypeSymlink:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return fmt.Errorf("runtimebin: 创建目录: %w", err)
			}
			_ = os.Remove(target)
			if err := os.Symlink(hdr.Linkname, target); err != nil {
				return fmt.Errorf("runtimebin: 创建符号链接: %w", err)
			}
		case tar.TypeLink:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return fmt.Errorf("runtimebin: 创建目录: %w", err)
			}
			_ = os.Remove(target)
			if err := os.Link(filepath.Join(dst, filepath.FromSlash(hdr.Linkname)), target); err != nil {
				return fmt.Errorf("runtimebin: 创建硬链接: %w", err)
			}
		case tar.TypeReg:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return fmt.Errorf("runtimebin: 创建目录: %w", err)
			}
			mode := os.FileMode(0o644)
			if hdr.Mode&0o111 != 0 {
				mode = 0o755
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
			if err != nil {
				return fmt.Errorf("runtimebin: 写入文件: %w", err)
			}
			if _, err := io.Copy(out, tr); err != nil {
				out.Close()
				return fmt.Errorf("runtimebin: 解包文件: %w", err)
			}
			if err := out.Close(); err != nil {
				return fmt.Errorf("runtimebin: 关闭文件: %w", err)
			}
		}
	}
}

/* ---------------------------------------------------------------- 杂项 */

func (m *Manager) setPhase(job *installJob, phase, note string) {
	if job == nil {
		return
	}
	m.mu.Lock()
	job.phase = phase
	if note != "" {
		job.note = note
	}
	m.mu.Unlock()
}

func truncate(s string, limit int) string {
	r := []rune(s)
	if len(r) <= limit {
		return s
	}
	return string(r[:limit]) + "…"
}

// runtimeID 给错误信息用。
func runtimeID() string { return platformID() }

// 平台相关的进程属性（Linux：独立进程组，取消时整组杀）。
func commandContext(ctx context.Context, name string, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, name, args...)
}

func setPgid(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setpgid = true
}

// setEnv 在环境切片里覆盖一个 KEY=VALUE（没有就追加）。
//
// 存在的原因：uv 的 `python install` 需要 `UV_PYTHON_DOWNLOADS=manual`（它本身
// 就是下载动作），而 `venv` / `pip install` 必须是 `never`（不许它绕过我们钉的
// 版本去网上再拉一个）。同一个进程里两套值，只能按阶段覆盖。
func setEnv(env []string, kv string) []string {
	key := kv
	if i := strings.IndexByte(kv, '='); i >= 0 {
		key = kv[:i]
	}
	out := make([]string, 0, len(env)+1)
	for _, e := range env {
		if strings.HasPrefix(e, key+"=") {
			continue
		}
		out = append(out, e)
	}
	return append(out, kv)
}

// pypiSimpleURL 拼出某个包在 PyPI 镜像上的 simple 索引地址。
func pypiSimpleURL(pkg string) string {
	return strings.TrimRight(pypiIndex, "/") + "/" + pkg + "/"
}

// resolveRelative 把索引里的相对地址补成绝对 URL。
//
// 阿里云给的形如 `../../packages/98/42/.../uv-0.13.13-...whl`：这是相对**索引页**
// 的路径，直接拼 host 会 404（实测）。所以必须按 URL 语义解析，而不是字符串拼接。
func resolveRelative(index, href string) (string, error) {
	base, err := url.Parse(index)
	if err != nil {
		return "", fmt.Errorf("runtimebin: 解析索引地址: %w", err)
	}
	ref, err := url.Parse(href)
	if err != nil {
		return "", fmt.Errorf("runtimebin: 解析下载地址: %w", err)
	}
	return base.ResolveReference(ref).String(), nil
}

// zipOpen 是 archive/zip 的薄包装（单独列出来是为了让测试能替换成内存 zip）。
func zipOpen(path string) (*zip.ReadCloser, error) { return zip.OpenReader(path) }
