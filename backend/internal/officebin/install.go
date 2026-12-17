package officebin

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"ccweb/backend/internal/netproxy"
)

// SetProxySource 接上「当前代理」的取值函数（与 claudebin / browserbin 同一个理由：
// 设置里配的代理不会自动进入 http.ProxyFromEnvironment，而 npm 走的是自己的环境变量）。
func SetProxySource(fn func() string) { proxySource = fn }

var proxySource = func() string { return "" }

// SetReadyHook 接上「安装结束」的回调。
//
// 为什么需要它：这条 MCP 服务是**装好才注册**的（见 gateway.EnsureOfficeMCP）。
// 安装是在后台跑的，网关没有别的时机知道「现在可以注册了」——不接这个钩子，
// 用户点完下载、看到「已就绪」，MCP 列表里却还是空的，得等到下次重启 ccweb。
// 回调在任务状态落定之后才跑（那时 Installed() 已经是 true），并且只报结果，
// 不让安装流程因为注册失败而变成「安装失败」——那是两件事。
func (m *Manager) SetReadyHook(fn func()) {
	m.mu.Lock()
	m.readyHook = fn
	m.mu.Unlock()
}

func (m *Manager) fireReadyHook() {
	m.mu.Lock()
	fn := m.readyHook
	m.mu.Unlock()
	if fn != nil {
		fn()
	}
}

// StartInstall 启动一次安装。同一时刻只允许一个任务。
//
// source 为空表示沿用当前选择。这里只做校验与登记，真正的下载在后台跑，界面轮询 Status。
// **不带下载源参数**：源固定为阿里（见 officebin.go 的说明）。
func (m *Manager) StartInstall() error {
	m.mu.Lock()
	if m.job != nil && m.job.running {
		m.mu.Unlock()
		return ErrBusy
	}
	if !EngineAvailable() {
		m.mu.Unlock()
		return fmt.Errorf("%w（%s/%s 没有预编译引擎包）", ErrUnsupported, runtime.GOOS, runtime.GOARCH)
	}
	if _, err := m.NodePath(); err != nil {
		m.mu.Unlock()
		return err
	}
	if _, err := m.NpmPath(); err != nil {
		m.mu.Unlock()
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), installTimeout)
	job := &installJob{phase: PhaseDownloading, running: true, cancel: cancel, note: "准备安装"}
	m.job = job
	m.mu.Unlock()

	go m.runInstall(ctx, job)
	return nil
}

// Cancel 取消进行中的安装（幂等）。
func (m *Manager) Cancel() error {
	m.mu.Lock()
	job := m.job
	m.mu.Unlock()
	if job == nil || !job.running || job.cancel == nil {
		return nil
	}
	job.cancel()
	return nil
}

func (m *Manager) runInstall(ctx context.Context, job *installJob) {
	// 成功路径也要收掉 20 分钟的超时定时器（否则它会一直挂到点）。
	if job.cancel != nil {
		defer job.cancel()
	}
	err := m.install(ctx, job)

	// **自检要在把任务标成「结束」之前跑**：反过来的话中间有一个窗口，界面
	// 显示「已安装 · 就绪」而后端还是「没探测过」——那正是「文件在、引擎起不来」
	// 最容易骗过用户的几秒钟。
	if err == nil {
		m.setPhase(job, PhaseInstalling, "正在检查引擎能不能启动")
		m.selfTest(ctx)
	}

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

	// 取消/失败时清掉半成品：留一棵装了一半的 node_modules 会让下一次安装
	// 看起来「已经装好了」，而实际缺包。
	if err != nil {
		_ = os.RemoveAll(filepath.Join(m.runtimeDir(), "node_modules"))
		_ = os.RemoveAll(filepath.Join(m.runtimeDir(), "package-lock.json"))
		return
	}
	// 装完之后把 npm 的缓存删掉：它占 108MB，而它的唯一用处是让「重新安装」
	// 快几秒——那件事一年也做不了一次，留着它只是让「这个功能占多少磁盘」
	// 从 261MB 变成 370MB。
	_ = os.RemoveAll(filepath.Join(m.runtimeDir(), "npm-cache"))
	m.resetSizeCache()
	// 装好了才通知网关去注册 MCP 服务（失败的那条在上面的 return 里已经走掉了）。
	m.fireReadyHook()
}

// install 走一条 npm install 把 kit + 当前平台的引擎装进运行时目录。
//
// 为什么用 npm 而不是自己按 packument 下 tgz：
//   - 引擎包带一层依赖（fontkit / saxes / fflate 及其传递依赖，共 17 个包），
//     手写解析等于把 npm 的版本解析规则抄一遍，迟早和 registry 上实际的东西漂移；
//   - 装完之后我们**独立校验**（见 verifyInstall），不盲信 npm 的结果。
//
// 三个必须带的开关：
//   - `--ignore-scripts`：npm 默认会跑包的 postinstall。引擎包里 koffi 有一个
//     `cnoke` 编译钩子（我们根本用不到它，见下），而「从镜像装来的包自动执行脚本」
//     这件事本身就不该发生。
//   - `--omit=optional`：kit 的 optionalDependencies 列了六个平台的引擎 + koffi。
//     不省略就会把 Windows / macOS 的两百多兆也拖下来。当前平台的引擎我们**显式**
//     当直接依赖装，所以省掉 optional 不会少东西。
//   - `--no-audit --no-fund`：它们会在安装结束之后再打一轮网络请求，装完还得等。
func (m *Manager) install(ctx context.Context, job *installJob) error {
	reg := npmRegistry
	node, err := m.NodePath()
	if err != nil {
		return err
	}
	npm, err := m.NpmPath()
	if err != nil {
		return err
	}
	pkg := EnginePackage()
	if pkg == "" {
		return ErrUnsupported
	}

	// 先核对包里有没有完整性摘要。**这一条是硬要求**（与 claudebin / browserbin 同一条
	// 口径）：拿不到 dist.integrity 就不装——三个国内源都是第三方镜像，装出来的
	// 东西会被 node 直接 require。
	versions := map[string]string{
		"@deepseek-ai/libreoffice-kit": KitVersion,
		pkg:                            EngineVersion,
	}
	wantIntegrity, err := m.fetchIntegrity(ctx, reg, versions)
	if err != nil {
		return err
	}

	dir := m.runtimeDir()
	// 清掉上一次的半成品，但不删 npm-cache：缓存留着才能「重装一次只要 3 秒」。
	if err := os.RemoveAll(filepath.Join(dir, "node_modules")); err != nil {
		return fmt.Errorf("officebin: 清理旧运行时: %w", err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "npm-cache"), 0o755); err != nil {
		return fmt.Errorf("officebin: 创建运行时目录: %w", err)
	}
	// package.json 自己写：npm 没有它也能装，但会顺手造一个，日志里那句
	// 「重新运行时 npm install 会装别的」对人是个谜。
	manifest := map[string]any{
		"name":    "ccweb-office-runtime",
		"private": true,
		"version": "0.0.0",
	}
	if b, mErr := json.MarshalIndent(manifest, "", "  "); mErr == nil {
		_ = os.WriteFile(filepath.Join(dir, "package.json"), b, 0o644)
	}

	m.setPhase(job, PhaseDownloading, "正在下载 Office 引擎 "+EngineVersion)
	args := []string{
		"install",
		"--prefix", dir,
		"--registry=" + reg,
		"--ignore-scripts",
		"--omit=optional",
		"--no-audit",
		"--no-fund",
		"--loglevel=error",
		"@deepseek-ai/libreoffice-kit@" + KitVersion,
		pkg + "@" + EngineVersion,
	}
	env := m.installEnv(reg)
	if err := m.runStreaming(ctx, job, node, append([]string{npm}, args...), env); err != nil {
		return err
	}

	m.setPhase(job, PhaseInstalling, "正在校验安装结果")
	if err := m.verifyInstall(dir, versions, wantIntegrity); err != nil {
		return err
	}

	// **中文字体跟着引擎一起装**。不装的话中文文档整页是豆腐块（LibreOffice
	// 的替换链只认字族名能解析到的字体，而 NAS 上通常没有中文衬线字体）。
	//
	// 失败**不**让整次安装失败：引擎本身是好的，能看英文文档、能转格式；
	// 把「字体没装上」说成「引擎装失败」会让人放弃一个其实已经能用的功能。
	// 字体自己的状态接口会如实报出来，设置页据此给一颗「补装字体」的按钮。
	if err := m.installFonts(ctx, job); err != nil {
		m.setFontErr(err)
	}

	// Python 库**不在这里装**：它们现在归 internal/runtimebin 管（托管 CPython
	// + venv，见那边的包注释）。这里只管引擎这一件事，职责单一好排障：
	// 「引擎起了但渲染失败」与「库没装所以生成不了」是两个完全不同的问题。
	return nil
}

// installFonts 中转给字体管理器（它自己管下载与校验）。
func (m *Manager) installFonts(ctx context.Context, job *installJob) error {
	m.mu.Lock()
	fonts := m.fonts
	m.mu.Unlock()
	if fonts == nil {
		// 单测装配：没有字体管理器就不装。
		return nil
	}
	m.setPhase(job, PhaseInstalling, "正在下载中文字体（约 57MB）")
	return fonts.Install(ctx)
}

// setFontErr 记下字体安装失败的原因（状态接口要能说出来）。
func (m *Manager) setFontErr(err error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err != nil {
		m.fontErr = err.Error()
		return
	}
	m.fontErr = ""
}

// fetchIntegrity 取每个包指定版本的 dist.integrity，缺一个就整体失败。
func (m *Manager) fetchIntegrity(ctx context.Context, reg string, want map[string]string) (map[string]string, error) {
	out := make(map[string]string, len(want))
	// 包名里的 `/` 要被转义成 %2F，否则 scoped 包的元数据地址会 404。
	base := strings.TrimRight(reg, "/")
	client := m.client()
	defer client.CloseIdleConnections()
	for name, version := range want {
		u := fmt.Sprintf("%s/%s/%s", base, url.PathEscape(name), version)
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		if err != nil {
			return nil, fmt.Errorf("officebin: 构造元数据请求: %w", err)
		}
		resp, err := client.Do(req)
		if err != nil {
			return nil, fmt.Errorf("officebin: 读取 %s@%s 元数据: %w", name, version, err)
		}
		func() {
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				err = fmt.Errorf("officebin: %s 在 %s 上没有 %s（HTTP %d）", name, reg, version, resp.StatusCode)
				return
			}
			var meta struct {
				Dist struct {
					Integrity string `json:"integrity"`
				} `json:"dist"`
			}
			// 元数据只有几 KB，但不要相信对端给的长度。
			if decErr := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&meta); decErr != nil {
				err = fmt.Errorf("officebin: 解析 %s 元数据: %w", name, decErr)
				return
			}
			if !strings.HasPrefix(meta.Dist.Integrity, "sha512-") {
				err = fmt.Errorf("officebin: %s@%s 没有 dist.integrity，拒绝安装未校验的包", name, version)
				return
			}
			out[name] = meta.Dist.Integrity
		}()
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

// verifyInstall 校验装出来的东西确实是我们要的那一版。
//
// 三条：
//  1. kit 与引擎的 package.json 版本与固定值一致（npm 的 `^` 解析可能给出别的一版，
//     而「界面写着 0.2.5、实际跑的是 0.2.6」是那种没人会去查的错）；
//  2. package-lock.json 里这两个包的 integrity 与刚才从 registry 取到的一致
//     ——镜像在两次请求之间换了包的话，这里会发现；
//  3. 引擎包的 program 目录在（只装了壳、没装引擎时 Installed() 也会为 false，
//     但那条判据在 Status 里，这里给的是安装时就能说清的失败原因）。
func (m *Manager) verifyInstall(dir string, versions, integrity map[string]string) error {
	for name, version := range versions {
		pkgJSON := filepath.Join(dir, "node_modules", filepath.FromSlash(name), "package.json")
		b, err := os.ReadFile(pkgJSON)
		if err != nil {
			return fmt.Errorf("officebin: 安装不完整，缺 %s: %w", name, err)
		}
		var got struct {
			Name    string `json:"name"`
			Version string `json:"version"`
		}
		if err := json.Unmarshal(b, &got); err != nil {
			return fmt.Errorf("officebin: 解析 %s 的 package.json: %w", name, err)
		}
		if got.Name != name || got.Version != version {
			return fmt.Errorf("officebin: 期望 %s@%s，实际装的是 %s@%s", name, version, got.Name, got.Version)
		}
	}

	lockPath := filepath.Join(dir, "package-lock.json")
	lb, err := os.ReadFile(lockPath)
	if err != nil {
		return fmt.Errorf("officebin: 读取 package-lock.json 失败，无法校验摘要: %w", err)
	}
	var lock struct {
		Packages map[string]struct {
			Version   string `json:"version"`
			Integrity string `json:"integrity"`
		} `json:"packages"`
	}
	if err := json.Unmarshal(lb, &lock); err != nil {
		return fmt.Errorf("officebin: 解析 package-lock.json 失败，无法校验摘要: %w", err)
	}
	for name, want := range integrity {
		entry, ok := lock.Packages["node_modules/"+name]
		if !ok {
			return fmt.Errorf("officebin: package-lock.json 缺少 %s 的条目，无法校验摘要", name)
		}
		if entry.Integrity == "" {
			return fmt.Errorf("officebin: %s 在 package-lock.json 里没有 integrity，拒绝未校验的安装", name)
		}
		if entry.Integrity != want {
			return fmt.Errorf("officebin: %s 的摘要与 registry 不一致（lock 里 %s，registry 上 %s）：可能是镜像在两次请求之间换了包", name, entry.Integrity, want)
		}
	}

	engineDir := filepath.Join(dir, "node_modules", filepath.FromSlash(EnginePackage()), "program")
	if st, err := os.Stat(engineDir); err != nil || !st.IsDir() {
		return errors.New("officebin: 引擎包缺 program 目录，安装不完整（可重试或检查磁盘空间）")
	}
	return nil
}

// installEnv 是给 npm 的环境。
//
// HOME 必须可写（npm 会在里面找配置、放日志），而 claude 子进程的 HOME 就是
// CCWEB_CLAUDE_HOME，通常可写——但设置里没配数据目录时它也可能是只读挂载，
// 所以额外给一个运行时目录下的 HOME 兜底。TMPDIR 同理：引擎解压要临时空间，
// 而那台机器上 /tmp 可能是很小的 tmpfs。
func (m *Manager) installEnv(reg string) []string {
	home := filepath.Join(m.runtimeDir(), "home")
	tmp := filepath.Join(m.runtimeDir(), "tmp")
	_ = os.MkdirAll(home, 0o755)
	_ = os.MkdirAll(tmp, 0o755)
	env := append(os.Environ(),
		"npm_config_cache="+filepath.Join(m.runtimeDir(), "npm-cache"),
		"npm_config_registry="+strings.TrimRight(reg, "/"),
		// 装完别再打一行「npm 有新版本」——那行会被我们当成进度显示出来。
		"npm_config_update_notifier=false",
		"NO_UPDATE_NOTIFIER=1",
		"npm_config_fund=false",
		"npm_config_audit=false",
		"HOME="+home,
		"TMPDIR="+tmp,
	)
	return append(env, netproxy.Env(proxySource())...)
}

// client 是取元数据用的 HTTP 客户端（带代理与各项超时）。
func (m *Manager) client() *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			Proxy: func(req *http.Request) (*url.URL, error) {
				return netproxy.Func(proxySource())(req)
			},
			ResponseHeaderTimeout: 30 * time.Second,
			TLSHandshakeTimeout:   15 * time.Second,
			IdleConnTimeout:       60 * time.Second,
		},
	}
}

// runStreaming 跑一个子命令并把输出逐行喂给进度。
//
// 独立进程组：npm 会 spawn 自己的子进程，取消时必须整组杀，否则取消之后
// 后台还在写 node_modules，下一次安装又读到半成品。
func (m *Manager) runStreaming(ctx context.Context, job *installJob, name string, args, env []string) error {
	cmd := exec.Command(name, args...)
	cmd.Env = env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("officebin: 接管道: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return fmt.Errorf("officebin: 接管道: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("officebin: 启动 npm: %w", err)
	}

	// 失败时的原因只在输出里（npm 把真正的错写在最后几行），留一个尾巴。
	tail := &tailBuffer{limit: 4 << 10}
	var wg sync.WaitGroup
	scan := func(r io.Reader) {
		defer wg.Done()
		sc := bufio.NewScanner(r)
		sc.Buffer(make([]byte, 0, 8<<10), 256<<10)
		for sc.Scan() {
			line := strings.TrimSpace(sc.Text())
			if line == "" {
				continue
			}
			tail.Write([]byte(line + "\n"))
			m.setNote(job, truncateLine(line, 140))
		}
	}
	wg.Add(2)
	go scan(stdout)
	go scan(stderr)

	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()

	select {
	case <-ctx.Done():
		killGroup(cmd)
		<-done
		wg.Wait()
		return ctx.Err()
	case err := <-done:
		wg.Wait()
		if err != nil {
			detail := tail.String()
			if detail == "" {
				return fmt.Errorf("officebin: 安装失败: %w", err)
			}
			return fmt.Errorf("officebin: 安装失败: %s", detail)
		}
		return nil
	}
}

func killGroup(cmd *exec.Cmd) {
	if cmd.Process == nil {
		return
	}
	pid, err := syscall.Getpgid(cmd.Process.Pid)
	if err != nil {
		_ = cmd.Process.Kill()
		return
	}
	_ = syscall.Kill(-pid, syscall.SIGKILL)
}

// selfTest 跑一次 `capabilities`，确认引擎真的能起来。
//
// 为什么必须真跑一次：文件在、但引擎起不来是这台机器上最可能的失败（预编译的
// .so 链接系统库的符号版本，glibc 版本不够时 load 直接失败）。只查目录的话，
// 界面会写「已安装」，模型第一次调用才炸。
//
// 结论落在 m.backend 上（不落盘：capabilities 只要几百毫秒，每次启动重测一次
// 比「读一份可能是别的机器写的结论」更可信）。
func (m *Manager) selfTest(ctx context.Context) {
	m.probe(ctx, true)
}

// Probe 返回引擎后端（native / wasm / unavailable / ""），必要时当场测一次。
//
// 为什么要有它：`backend` 只存在内存里，而 `mcp-office` 是 claude 每次会话
// 拉起的**新进程**——`Open` 里那次自检是后台 goroutine，`office_env` 经常在它
// 跑完之前就被调用，于是模型读到「后端 未检测通过」，很容易理解成「引擎坏了」，
// 转而去 Bash 手搓 Python（那正是这个工具要避免的事）。这里同步补一次。
func (m *Manager) Probe(ctx context.Context) string {
	return m.probe(ctx, false)
}

// probe 是 selfTest / Probe 的共同实现。
//
// force=false 时已有结论就直接返回：一次自检要付一次引擎冷启动（实测
// 0.15–3 秒），而 Open 的后台自检与 office_env 的同步探测很容易撞在一起。
func (m *Manager) probe(ctx context.Context, force bool) string {
	m.probing.Lock()
	defer m.probing.Unlock()

	m.mu.Lock()
	cur := m.backend
	m.mu.Unlock()
	if cur != "" && !force {
		return cur
	}

	_, backend, err := m.runCLI(ctx, "capabilities")
	// 调用方超时（office_env 那个 20 秒上限）不等于引擎坏：不能把结论落成
	// unavailable，否则下一次调用会照着这个错误结论说「起不来」。
	if ctx.Err() != nil {
		return ""
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if err != nil {
		m.backend = "unavailable"
	} else {
		m.backend = backend
	}
	return m.backend
}

// CLIRun 是一次 dsoffice 调用的结果。Stdout 是 CLI 自己打的 JSON（**成功与失败都是
// JSON**：这个 CLI 从不靠退出码表达「参数不对」，它打 `{"code":"failed","error":…}`
// 然后退出 1，所以我们两边都要读）。
type CLIRun struct {
	Stdout string
	Stderr string
	Err    error
}

// RunCLI 跑一条 dsoffice 子命令（给 MCP 子命令用）。
func (m *Manager) RunCLI(ctx context.Context, args ...string) CLIRun {
	return m.runCLIRaw(ctx, args...)
}

func (m *Manager) runCLIRaw(ctx context.Context, args ...string) CLIRun {
	node, err := m.NodePath()
	if err != nil {
		return CLIRun{Err: err}
	}
	if !m.Installed() {
		return CLIRun{Err: ErrNotInstalled}
	}
	// 字体目录放在子命令**之后**：dsoffice 的 parseArgs 允许选项与子命令交错，
	// 但跟在子命令后面最直观（也避免与 `--input` 这类同名参数混淆）。
	// 子命令名取第一个不以 `-` 开头的参数之外的**首位**参数（调用方一律把子命令
	// 放在第一个，见 officepreview 与 mcpoffice）。
	var sub string
	if len(args) > 0 {
		sub = args[0]
	}
	full := append(append([]string{}, args...), m.fontArgs(sub)...)
	cmd := exec.CommandContext(ctx, node, append([]string{m.CLIPath()}, full...)...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Env = m.runEnv()
	var out, errb strings.Builder
	// 输出上限：渲染一页 PNG 的 JSON 只有几百字节，但错误栈可能很长；
	// 各留 1MB 足够，且不让一条异常输出把内存吃满。
	cmd.Stdout = &limitedWriter{w: &out, left: 1 << 20}
	cmd.Stderr = &limitedWriter{w: &errb, left: 1 << 20}
	err = cmd.Run()
	if ctx.Err() != nil {
		err = ctx.Err()
	}
	return CLIRun{Stdout: out.String(), Stderr: errb.String(), Err: err}
}

// runCLI 跑一条子命令并解析出后端标识（只给 selfTest / Probe 用）。
func (m *Manager) runCLI(ctx context.Context, args ...string) (string, string, error) {
	res := m.runCLIRaw(ctx, args...)
	stdout := strings.TrimSpace(res.Stdout)
	var caps struct {
		Runtime struct {
			Backend string `json:"backend"`
		} `json:"runtime"`
		Code  string `json:"code"`
		Error string `json:"error"`
	}
	if stdout != "" {
		_ = json.Unmarshal([]byte(stdout), &caps)
	}
	if res.Err != nil {
		if caps.Error != "" {
			return stdout, "", errors.New(caps.Error)
		}
		detail := strings.TrimSpace(res.Stderr)
		if detail == "" {
			detail = res.Err.Error()
		}
		return stdout, "", errors.New(truncateLine(detail, 400))
	}
	return stdout, caps.Runtime.Backend, nil
}

// fontArgs 返回要追加到 dsoffice 命令行的字体目录参数。
//
// **必须走 `--font-directory`，不能靠宿主 fontconfig**：引擎会给每次调用准备一份
// 私有 fonts.conf，注释里写明「不声明字体目录，宿主字体被排除」（实测改
// ~/.config/fontconfig 完全不生效）。中文字体装上之后，引擎只看得见这里给的目录。
//
// **但只有会排版的子命令才能带**：`capabilities` 的参数校验是严格的
// （`capabilities accepts only --json.`），多给一个 `--font-directory` 会让自检
// 直接失败，界面就变成「运行时文件都在，但引擎启动失败」——而引擎其实好好的。
// 实测踩过：给所有子命令统一追加，整个 Office 功能当场不可用。
//
// 三条排版命令都要带：render / convert / recalculate。缺一条就会出现
// 「预览正常、导出 PDF 是豆腐块」这种自相矛盾的结果。
func (m *Manager) fontArgs(subcommand string) []string {
	switch subcommand {
	case "render", "convert", "recalculate":
	default:
		return nil
	}
	m.mu.Lock()
	fonts := m.fonts
	m.mu.Unlock()
	if fonts == nil {
		return nil
	}
	dirs := fonts.FontDirs()
	if len(dirs) == 0 {
		return nil
	}
	out := make([]string, 0, len(dirs)*2)
	for _, d := range dirs {
		out = append(out, "--font-directory", d)
	}
	return out
}

// runEnv 是给 dsoffice 的环境。
//
// HOME 换成运行时目录下的可写目录：LibreOffice 会往 HOME 里写 profile（字体缓存、
// 用户配置），而 claude 的 HOME 可能是只读挂载或属于别人的。同时也不该让它把
// 缓存写进 claude 的状态目录。TMPDIR 同理——渲染中间产物可能不小。
func (m *Manager) runEnv() []string {
	home := filepath.Join(m.runtimeDir(), "home")
	tmp := filepath.Join(m.runtimeDir(), "tmp")
	_ = os.MkdirAll(home, 0o755)
	_ = os.MkdirAll(tmp, 0o755)
	env := append(os.Environ(), "HOME="+home, "TMPDIR="+tmp)
	return env
}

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

func (m *Manager) setNote(job *installJob, note string) {
	if job == nil {
		return
	}
	m.mu.Lock()
	job.note = note
	m.mu.Unlock()
}

// truncateLine 按 rune 截断一行输出（npm 的进度行带色块与制表符，别切坏 UTF-8）。
func truncateLine(s string, limit int) string {
	r := []rune(s)
	if len(r) <= limit {
		return s
	}
	return string(r[:limit]) + "…"
}

// limitedWriter 是带上限的写入器：超过上限就只保留前面的内容。
type limitedWriter struct {
	w    io.Writer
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

// tailBuffer 只保留最后 limit 字节。
type tailBuffer struct {
	mu    sync.Mutex
	limit int
	buf   []byte
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if len(t.buf) > t.limit {
		t.buf = t.buf[len(t.buf)-t.limit:]
	}
	return len(p), nil
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.TrimSpace(string(t.buf))
}
