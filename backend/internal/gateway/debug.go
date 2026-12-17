package gateway

import (
	"fmt"
	"net"
	"net/http"
	"runtime"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"ccweb/backend/internal/config"
)

// debugMemStats 取一份内存快照（只给 /_debug 看，不参与任何判断）。
//
// 用 runtime.ReadMemStats 而不是别的：它在 NAS 这种长时间运行的进程上能直接回答
// 「内存是不是在涨」，而这正是「偶尔卡一下 / 偶尔白屏」排查时最想知道的事之一。
func debugMemStats() map[string]any {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return map[string]any{
		"heap_alloc_mb": m.HeapAlloc / (1 << 20),
		"heap_sys_mb":   m.HeapSys / (1 << 20),
		"sys_mb":        m.Sys / (1 << 20),
		"gc_cycles":     m.NumGC,
	}
}

// debugState 是调试通道的监听状态。
//
// 与 tcpState 分开而不是复用：调试通道**不参与设置页的开关与端口编辑**，它的生命周期
// 就是「进程启动时按启动参数开一次」，运行期不改也不关。混进 tcpState 会让
// 「关闭端口访问」顺手把调试入口一起断掉，反过来「换端口」也可能把它顶掉。
type debugState struct {
	mu sync.Mutex
	ln net.Listener
	// addr 是**实际**监听的地址（请求写的是 0 时由内核分配端口，只有这里知道真实值），
	// 启动日志与 /api/info 都用它。所以不再单独存 port——两份数据必然漂移。
	addr string
	// served 是已经处理过的请求数（原子）。调试模式是用来「看这个进程在干什么」的，
	// 一条「请求进来了」的线索比什么都没有强；只累加不记账，开销可以忽略。
	served atomic.Uint64
	// startedAt 是调试通道开始监听的时间，/_debug 用它算已运行多久。
	startedAt time.Time
}

// DebugStatus 返回调试通道的监听地址与是否在监听；供启动日志与 /api/info。
func (s *Server) DebugStatus() (addr string, listening bool) {
	s.debug.mu.Lock()
	defer s.debug.mu.Unlock()
	return s.debug.addr, s.debug.ln != nil
}

// debugSnapshot 是一次调试通道的只读快照，给 /_debug 与启动日志用。
type debugSnapshot struct {
	Addr      string
	Listening bool
	Requests  uint64
	Uptime    time.Duration
}

func (s *Server) debugSnapshot() debugSnapshot {
	s.debug.mu.Lock()
	addr, listening, at := s.debug.addr, s.debug.ln != nil, s.debug.startedAt
	s.debug.mu.Unlock()
	snap := debugSnapshot{Addr: addr, Listening: listening, Requests: s.debug.served.Load()}
	if !at.IsZero() {
		snap.Uptime = time.Since(at)
	}
	return snap
}

// serveDebug 是调试通道的根 handler：先数一个请求，再交给真正的根 handler。
//
// 计数放在最外层而不是某个接口里：调试模式的价值之一是「页面到底有没有连上来」，
// 而连上来的第一个证据就是这里的数字在涨。
func (s *Server) serveDebug() http.Handler {
	inner := s.DebugHandler()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !originAllowed(r) || !debugHostAllowed(r) {
			writeErr(w, "跨源请求被拒绝", http.StatusForbidden)
			return
		}
		s.debug.served.Add(1)
		// `/_debug` 是这条通道独有的诊断端点：它在 mux **之外**拦下来，所以主入口
		// （unix socket / TCP 端口）上请求同一路径仍然是 SPA 回退，不会多出一个
		// 未鉴权的诊断口。
		//
		// **但它仍然要过令牌校验**：约定 1 的第 ③ 条是「免访问密码，**但仍校验
		// `CCWEB_AUTH_TOKEN`**」。以前这里直接调 handleDebugInfo，于是配了令牌的部署
		// 上同一进程的 `/api/info` 要 401，而 `/_debug` 裸着回 200——NAS 是多用户宿主，
		// 「只绑回环」只挡住局域网，挡不住同机其它 uid 去读宿主路径、工作区、
		// 数据目录与 claude 二进制位置。
		//
		// 走的是 `s.authed` 同一条 Guard.Check：调试通道的 `Required` 只认环境变量
		// 令牌（密码规则按通道判定，`authz.ChannelDebug` 不参与 TCP 的会话表）。
		if r.URL.Path == "/_debug" {
			if !s.d.Guard.Check(channelOf(r), r.Header.Get("Authorization"), r.URL.Query().Get("token")) {
				writeErr(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			s.handleDebugInfo(w, r)
			return
		}
		inner.ServeHTTP(w, r)
	})
}

// logDebugBanner 在调试通道起来之后打一组运行信息。
//
// 这是**唯一**允许的启动横幅：调试模式是用户显式要求的临时入口，它的全部价值就是
// 「告诉我端口是多少、现在有哪几条路是通的」。约定 9（日志只在异常时输出）针对的是
// 常规启动；这里不做例外的话，用户开了 `--debug` 却不知道连哪个端口。
//
// 端口写 0 时内核分配的端口只有这里能知道，所以这一行不是装饰。
func (s *Server) logDebugBanner() {
	snap := s.debugSnapshot()
	s.log.Printf("========== 调试模式 ==========")
	s.log.Printf("地址      http://%s/", snap.Addr)
	s.log.Printf("诊断      http://%s/_debug", snap.Addr)
	s.log.Printf("凭据      免访问密码（仍校验 CCWEB_AUTH_TOKEN）")
	s.log.Printf("绑定      仅回环，局域网不可达")
	s.log.Printf("主入口    unix %s（前缀 %q）", s.d.Cfg.AdminSock, s.d.Cfg.BaseURL)
	if port, listening, errText := s.TCPStatus(); listening {
		s.log.Printf("          TCP 端口 %d 监听中", port)
	} else if errText != "" {
		s.log.Printf("          TCP 端口未监听（%s）", errText)
	} else {
		s.log.Printf("          TCP 端口未开启")
	}
	s.log.Printf("数据目录  %s", s.d.Cfg.DataDir)
	s.log.Printf("claude    %s（%s）", s.d.Manager.Binary(), s.d.ClaudeVersion)
	s.log.Printf("==============================")
}

// handleDebugInfo 是调试通道独有的诊断端点（`GET /_debug`）。
//
// 只挂在调试通道上（`listenDebug` 用的 `serveDebug` 在 mux 之外拦这个路径），
// 所以它**不进**主路由表：主入口（unix socket / TCP 端口）上请求 `/_debug` 仍然是
// SPA 回退，不会多出一个未鉴权的诊断口。
//
// 内容刻意只用「进程自己知道、且不含密钥」的东西：版本、通道的真实绑定地址、
// 请求计数、运行时长、工作区与数据目录的路径。**不回**任何 provider 密钥、
// token、密码摘要——调试模式免的是「访问密码」，不是把凭据摆出来。
func (s *Server) handleDebugInfo(w http.ResponseWriter, r *http.Request) {
	snap := s.debugSnapshot()
	tcpPort, tcpListening, tcpErr := s.TCPStatus()
	body := map[string]any{
		"version":   s.d.Cfg.Version,
		"addr":      snap.Addr,
		"listening": snap.Listening,
		"requests":  snap.Requests,
		"uptime_ms": snap.Uptime.Milliseconds(),
		"started_at": func() string {
			if snap.Uptime == 0 {
				return ""
			}
			return time.Now().Add(-snap.Uptime).UTC().Format(time.RFC3339)
		}(),
		// 两个主入口的状态：调试时常要回答「现在到底有哪几条路是通的」。
		"unix_socket":   s.d.Cfg.AdminSock,
		"base_url":      s.d.Cfg.BaseURL,
		"tcp_port":      tcpPort,
		"tcp_listening": tcpListening,
		"tcp_error":     tcpErr,
		"data_dir":      s.d.Cfg.DataDir,
		"claude_home":   s.d.Cfg.ClaudeHome,
		"claude_bin":    s.d.Manager.Binary(),
		"projects_root": s.d.ProjectsRoot,
		// 当前工作区与在跑的会话数：这两项一变，问题往往就能复现。
		"claude_version": s.d.ClaudeVersion,
		"workspace": func() string {
			if s.d.Workspaces == nil {
				return ""
			}
			return s.d.Workspaces.Current()
		}(),
		"sessions": func() int {
			if s.d.Manager == nil {
				return 0
			}
			return len(s.d.Manager.List())
		}(),
		"goroutines": runtime.NumGoroutine(),
		"memory":     debugMemStats(),
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, body)
}

// ListenDebug 在 addr 上监听调试通道。
//
// addr 必须已经过 `config.NormalizeDebugAddr`（装配层负责）：这里只再核一次主机
// 是不是回环，**不做改写**——到了这一步还拿到非回环地址，说明规范化被绕过了，
// 静默改写会把一个安全缺陷藏起来。所以直接拒绝。
//
// 端口写 0 时由内核分配，真实端口记进 debugState（启动日志会打印）。
func (s *Server) ListenDebug(addr string) error {
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("gateway: 调试监听地址 %q 非法: %w", addr, err)
	}
	if !config.IsLoopbackHost(host) {
		// 免密入口只许落在回环上：暴露到局域网等于把宿主文件系统探测面
		// （/api/fs/list、/api/fs/mkdir、/api/fs/host-file 与 /api/fs/host-* 都不受工作区围栏）
		// 与对话能力一并交出去。见根 AGENTS.md 坑库 docs/pitfalls/fnos-acl.md（4.6.1）。
		return fmt.Errorf("gateway: 调试通道只允许监听回环地址，拒绝 %q", addr)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || !config.ValidPort(port) {
		return fmt.Errorf("gateway: 调试监听端口 %q 非法", portStr)
	}

	ln, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		return fmt.Errorf("gateway: 监听调试通道 %s: %w", addr, err)
	}
	actual := ln.Addr().(*net.TCPAddr).Port
	srv := &http.Server{
		Handler:           s.serveDebug(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	s.debug.mu.Lock()
	old := s.debug.ln
	s.debug.ln = ln
	s.debug.addr = net.JoinHostPort(host, strconv.Itoa(actual))
	s.debug.startedAt = time.Now()
	s.debug.mu.Unlock()
	if old != nil {
		_ = old.Close()
	}

	go func() {
		// 监听失败（连接被关、端口被回收）只记日志：调试入口不该影响主入口。
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			s.log.Printf("调试通道已停止（%s）: %v", s.debugAddrOr(host, actual), err)
		}
	}()
	return nil
}

// debugAddrOr 在 debugState 已经就绪时取记录下来的地址，否则现拼一个。
// 只用于日志，避免并发读写 debugState。
func (s *Server) debugAddrOr(host string, port int) string {
	s.debug.mu.Lock()
	addr := s.debug.addr
	s.debug.mu.Unlock()
	if addr != "" {
		return addr
	}
	return net.JoinHostPort(host, strconv.Itoa(port))
}
