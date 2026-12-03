// Package sandboxbin 检测并托管命令沙箱依赖的 bubblewrap（bwrap）。
//
// 为什么需要它：claude 的「工作区内命令免审批」靠 sandbox 实现，而 sandbox 依赖
// bwrap。缺 bwrap 时 CLI 会**拒绝启动**（`Sandbox required but unavailable`），
// 所以宿主必须先知道自己有没有它，并在没有的时候把沙箱关掉，而不是让用户面对
// 一个起不来的会话。
//
// 探测与托管分两层：
//   - Probe 只回答「现在能不能用」，启动时调一次，结论决定 settings 里的开关要不要
//     被自动关掉；
//   - Install 负责把 bwrap 装进 CCWEB_DATA_DIR/sandbox，供 PATH 注入。
//
// **唯一可靠的注入方式是 PATH**：claude 的 `sandbox.bwrapPath` 只认 managed settings
// （用户级 settings 与 `--settings` 都不生效，实测 2.1.325），而托管目录是我们自己的，
// 改不了系统 managed settings。所以 manager 把托管目录插到子进程 PATH 最前面。
package sandboxbin

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/netproxy"
)

// BinaryName 是依赖的可执行文件名。
const BinaryName = "bwrap"

var (
	// ErrUnavailable 表示这台机器上没有可用的 bwrap。
	ErrUnavailable = errors.New("sandboxbin: 未找到可用的 bubblewrap")
	// ErrBusy 表示已有安装任务在跑。
	ErrBusy = errors.New("sandboxbin: 已有安装任务在进行")
)

// 安装任务的阶段常量已经删掉：安装是**同步接口**（bwrap 只有 47KB，下载 + 解包 +
// 自检实测 0.14 秒），调用方在响应里直接拿到最终结论，没有「进行中」这种状态可报。
// 再摆一套 phase/进度就没有任何消费方——与内置浏览器那条（真有几 MB 要下载、
// 必须后台任务 + 轮询）不是同一类。

// Status 是给设置页看的沙箱依赖状态。
type Status struct {
	// Available 表示现在能跑起 bwrap（已安装且 `bwrap --version` 通过）。
	Available bool `json:"available"`
	// Path 是解析到的 bwrap 绝对路径（Available 为假时为空）。
	Path string `json:"path"`
	// Version 是 `bwrap --version` 的原始输出。
	Version string `json:"version"`
	// Managed 表示这份 bwrap 由本应用托管（在数据目录下），不是系统的。
	Managed bool `json:"managed"`
	// Dir 是托管目录（安装落点）。
	Dir string `json:"dir"`
	// Note 说明不可用的原因，给界面直接显示。
	Note string `json:"note"`
}

// Manager 负责探测与安装 bwrap。
type Manager struct {
	dir string
	mu  sync.Mutex
	// installing 只用来挡住并发的安装请求（同一个落点写两份会互相覆盖）。
	installing bool
	// client 是下载用的 HTTP 客户端，Transport 走 proxyForRequest（见 SetProxySource）。
	// **必须复用它**：Install 里按需新建一个默认 client 的话，那条下载就绕过了代理
	// （用户配了代理却只看到这里失败）。
	client *http.Client
}

// New 创建管理器。dir 是托管目录（CCWEB_DATA_DIR/sandbox）。
func New(dir string) *Manager {
	return &Manager{
		dir: dir,
		client: &http.Client{
			Timeout: 5 * time.Minute,
			Transport: &http.Transport{
				Proxy: proxyForRequest,
			},
		},
	}
}

// proxySource 由装配层注册（见 SetProxySource）。
var proxySource func() string

// SetProxySource 注册代理来源；装配层启动时调用一次。
func SetProxySource(fn func() string) {
	proxySource = fn
}

// proxyForRequest 优先用面板设置，其次退回进程环境（部署时可以只配环境变量）。
//
// 与 claudebin 同一份逻辑：这个包自己的出站请求也必须走代理，否则「配了代理但
// 下载 bwrap 失败」会变成一条查不出原因的 403 / 超时。
func proxyForRequest(req *http.Request) (*url.URL, error) {
	if proxySource != nil {
		if p := strings.TrimSpace(proxySource()); p != "" {
			return netproxy.Func(p)(req)
		}
	}
	return http.ProxyFromEnvironment(req)
}

// Dir 返回托管目录。
func (m *Manager) Dir() string { return m.dir }

// managedPath 是托管 bwrap 的落点。
func (m *Manager) managedPath() string {
	return filepath.Join(m.dir, BinaryName)
}

// PathDirs 返回要插到子进程 PATH 最前面的目录。
//
// 只有托管的那份存在时才插：没有它时插一个空目录，等于给「找不到 bwrap」多一层
// 无意义的查找。系统 PATH 里本来就有的话，不用我们插。
func (m *Manager) PathDirs() []string {
	p := m.managedPath()
	if st, err := os.Stat(p); err == nil && !st.IsDir() {
		return []string{m.dir}
	}
	return nil
}

// Probe 探测当前是否可用，返回状态。
//
// 先看托管目录（它优先：用户可能先装了系统包、后来我们用托管那份覆盖），再查 PATH。
// 找到之后跑一次 `--version`：文件存在不等于能跑（缺动态库、架构不对、被截断都在
// 这里暴露），而「存在但跑不起来」正是最容易被误判成可用的情形。
func (m *Manager) Probe(ctx context.Context) Status {
	st := Status{Dir: m.dir}

	candidates := []struct {
		path    string
		managed bool
	}{{m.managedPath(), true}}
	if p, err := exec.LookPath(BinaryName); err == nil {
		candidates = append(candidates, struct {
			path    string
			managed bool
		}{p, false})
	}

	var reasons []string
	for _, c := range candidates {
		fi, err := os.Stat(c.path)
		if err != nil || fi.IsDir() {
			continue
		}
		ver, err := runVersion(ctx, c.path)
		if err != nil {
			reasons = append(reasons, fmt.Sprintf("%s: %v", c.path, err))
			continue
		}
		st.Available = true
		st.Path = c.path
		st.Version = ver
		st.Managed = c.managed
		return st
	}

	if len(reasons) > 0 {
		st.Note = strings.Join(reasons, "；")
	} else {
		st.Note = "未安装 bubblewrap"
	}
	return st
}

// runVersion 跑一次 `bwrap --version`，成功返回输出。
//
// 3 秒上限：正常的 bwrap 是毫秒级返回；卡住说明二进制有问题（比如动态链接器在
// 等一个不存在的库），那种情况下让它挂住等于每次建会话都多等一次超时。
func runVersion(ctx context.Context, path string) (string, error) {
	cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(cctx, path, "--version").CombinedOutput()
	text := strings.TrimSpace(string(out))
	if err != nil {
		if text != "" {
			return "", fmt.Errorf("%v（%s）", err, text)
		}
		return "", err
	}
	if text == "" {
		return "", errors.New("没有输出版本号")
	}
	return text, nil
}

// Available 是 Probe 的简化版（只要布尔值）。
func (m *Manager) Available(ctx context.Context) bool {
	return m.Probe(ctx).Available
}
