// 连通性探测：起一次子进程 / 发一帧 HTTP，回答「这条配置能不能用」。
//
// 为什么单独一个文件：这是整个包里**唯一起进程与发出站请求**的部分，
// 也是安全边界所在——Probe 只接受已保存的服务名（scope+name），绝不接受
// 调用方传命令进来，否则这条接口就成了「免审批执行任意命令」。把它与
// 配置读写放在一起时，这条判据很容易被下一次改动顺手绕过。
package mcp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/envpath"
	"ccweb/backend/internal/netproxy"
)

// probeTimeout 是单次探测的总预算。MCP server 冷启动（npx 拉包）可能很慢，
// 但界面是同步等结果，超过这个时间就让用户自己看命令是否写对。
const probeTimeout = 12 * time.Second

var (
	proxyMu  sync.RWMutex
	proxyNow = func() string { return "" }
)

// SetProxySource 接上「当前代理」的取值函数。
//
// 探测是面板自己发出的出站请求，不会自动继承设置里的代理（Go 的
// http.ProxyFromEnvironment 只读进程启动时的环境变量），必须像 git/模型列表
// 那样由装配层注入，否则「配了代理但探测不走」。
func SetProxySource(f func() string) {
	if f == nil {
		return
	}
	proxyMu.Lock()
	proxyNow = f
	proxyMu.Unlock()
}

func currentProxy() string {
	proxyMu.RLock()
	defer proxyMu.RUnlock()
	return proxyNow()
}

// probeProtocolVersion 是 initialize 里声明的协议版本。
const probeProtocolVersion = "2025-06-18"

// Probe 连一次 MCP server：stdio 走 JSON-RPC initialize，远程走 HTTP/SSE。
//
// 只探测**已经存进配置的服务**（按 scope+name 取），不接受调用方传命令进来——
// 否则这条接口就成了「免审批执行任意命令」。
func (m *Manager) Probe(cwd, scope, name string) (ProbeResult, error) {
	srv, err := m.Find(cwd, scope, name)
	if err != nil {
		return ProbeResult{}, err
	}
	if srv.Disabled {
		return ProbeResult{}, ErrDisabled
	}
	ctx, cancel := context.WithTimeout(context.Background(), probeTimeout)
	defer cancel()
	switch srv.Type {
	case TypeStdio:
		return probeStdio(ctx, srv), nil
	case TypeSSE, TypeHTTP:
		return probeRemote(ctx, srv), nil
	default:
		return ProbeResult{}, fmt.Errorf("%w: 无法探测类型 %q", ErrInvalidSpec, srv.Type)
	}
}

// probeStdio 起一个子进程，发 initialize，读回第一帧 JSON-RPC。
func probeStdio(ctx context.Context, srv Server) ProbeResult {
	start := time.Now()
	cmd := exec.CommandContext(ctx, srv.Command, srv.Args...)
	cmd.Env = envpath.Ensure(append(os.Environ(), envPairs(srv.Env)...))
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return ProbeResult{Error: err.Error()}
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return ProbeResult{Error: err.Error()}
	}
	// stderr 只留尾部用于报错（MCP server 常把启动失败写在这里），
	// 且必须持续排空，否则管道写满会把子进程卡住。
	stderr := &limitedWriter{buf: &bytes.Buffer{}, limit: 4 << 10}
	cmd.Stderr = stderr
	setPgid(cmd)
	if err := cmd.Start(); err != nil {
		return ProbeResult{Error: err.Error()}
	}
	defer func() {
		_ = stdin.Close()
		killGroup(cmd.Process.Pid)
		_ = cmd.Wait()
	}()

	line, _ := json.Marshal(initializeRequest())
	if _, err := stdin.Write(append(line, '\n')); err != nil {
		return ProbeResult{Error: err.Error(), LatencyMs: time.Since(start).Milliseconds()}
	}

	// 读循环：MCP server 可能在 initialize 之前先打日志，所以一直读到 JSON-RPC 回包。
	type readResult struct {
		line string
		// noise 是最后一行的非协议输出：进程没回包时，它比「解析失败」有用得多。
		noise string
		err   error
	}
	ch := make(chan readResult, 1)
	go func() {
		sc := bufio.NewScanner(stdout)
		sc.Buffer(make([]byte, 0, 64<<10), 1<<20)
		noise := ""
		for sc.Scan() {
			text := sc.Text()
			trimmed := strings.TrimSpace(text)
			if strings.HasPrefix(trimmed, "{") && strings.Contains(trimmed, `"jsonrpc"`) {
				ch <- readResult{line: trimmed}
				return
			}
			if trimmed != "" {
				noise = trimmed
			}
		}
		ch <- readResult{noise: noise, err: sc.Err()}
	}()

	select {
	case res := <-ch:
		latency := time.Since(start).Milliseconds()
		if res.err != nil {
			return ProbeResult{Error: res.err.Error(), LatencyMs: latency}
		}
		if res.line == "" {
			// 进程在 initialize 之前就退出了（命令不存在、缺依赖、参数写错…），
			// 或者往 stdout 打了一堆非协议内容。真正的原因就在那些输出里，
			// 别拿「JSON 解析失败」糊过去。
			detail := clipTail(stderr.String(), 600)
			if res.noise != "" {
				detail = clipTail(res.noise, 300)
				if errText := clipTail(stderr.String(), 300); errText != "" {
					detail += "\n" + errText
				}
			}
			if detail == "" {
				detail = "服务在 initialize 之前就退出了，且没有任何输出"
			}
			return ProbeResult{Error: detail, LatencyMs: latency}
		}
		return parseProbeLine(res.line, latency, stderr.String())
	case <-ctx.Done():
		msg := stderr.String()
		if msg == "" {
			msg = "探测超时（" + probeTimeout.String() + "）"
		}
		return ProbeResult{Error: msg, LatencyMs: time.Since(start).Milliseconds()}
	}
}

// parseProbeLine 解析 initialize 的回包；报错帧也算「连上了但握手失败」。
func parseProbeLine(line string, latency int64, stderr string) ProbeResult {
	var env struct {
		Result *struct {
			ProtocolVersion string `json:"protocolVersion"`
			ServerInfo      struct {
				Name    string `json:"name"`
				Version string `json:"version"`
			} `json:"serverInfo"`
		} `json:"result"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal([]byte(line), &env); err != nil {
		return ProbeResult{Error: "无法解析 initialize 回包: " + err.Error(), LatencyMs: latency}
	}
	if env.Error != nil && env.Error.Message != "" {
		return ProbeResult{Error: env.Error.Message, LatencyMs: latency}
	}
	out := ProbeResult{OK: true, LatencyMs: latency}
	if env.Result != nil {
		out.Protocol = env.Result.ProtocolVersion
		out.ServerName = env.Result.ServerInfo.Name
		out.ServerVersion = env.Result.ServerInfo.Version
	}
	return out
}

// initializeRequest 是探测用的 MCP 握手帧（客户端实现的固定部分）。
func initializeRequest() map[string]any {
	return map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion": probeProtocolVersion,
			"capabilities":    map[string]any{},
			"clientInfo":      map[string]any{"name": "ccweb", "version": "1"},
		},
	}
}

// probeClient 带代理与超时的 HTTP 客户端。
func probeClient() *http.Client {
	return &http.Client{
		Timeout:   probeTimeout,
		Transport: &http.Transport{Proxy: netproxy.Func(currentProxy())},
	}
}

// probeRemote 探测 http / sse 类型的远端 server。
//
// http：POST 一帧 initialize，看是否回 JSON-RPC（能解析就带出 serverInfo）。
// sse：GET 打开事件流，只看握手是否成功——流会一直开着，读完就是超时。
func probeRemote(ctx context.Context, srv Server) ProbeResult {
	start := time.Now()
	var req *http.Request
	var err error
	if srv.Type == TypeSSE {
		req, err = http.NewRequestWithContext(ctx, http.MethodGet, srv.URL, nil)
	} else {
		body, _ := json.Marshal(initializeRequest())
		req, err = http.NewRequestWithContext(ctx, http.MethodPost, srv.URL, bytes.NewReader(body))
		if err == nil {
			req.Header.Set("Content-Type", "application/json")
		}
	}
	if err != nil {
		return ProbeResult{Error: err.Error()}
	}
	req.Header.Set("Accept", "application/json, text/event-stream")
	for k, v := range srv.Headers {
		req.Header.Set(k, v)
	}

	client := probeClient()
	defer client.CloseIdleConnections()
	resp, err := client.Do(req)
	latency := time.Since(start).Milliseconds()
	if err != nil {
		return ProbeResult{Error: err.Error(), LatencyMs: latency}
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		msg := strings.TrimSpace(string(snippet))
		if msg == "" {
			msg = http.StatusText(resp.StatusCode)
		}
		return ProbeResult{Error: fmt.Sprintf("HTTP %d: %s", resp.StatusCode, msg), LatencyMs: latency}
	}
	if srv.Type == TypeSSE {
		// 事件流不会自己结束，握手成功就算连通；serverInfo 只在 initialize 里有。
		return ProbeResult{OK: true, LatencyMs: latency}
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
	if len(bytes.TrimSpace(body)) == 0 {
		// 有些实现在 initialize 上只回 202/空体：没有内容可判，按「连上了」处理。
		return ProbeResult{OK: true, LatencyMs: latency}
	}
	if !bytes.Contains(body, []byte(`"jsonrpc"`)) {
		// 200 但不是 JSON-RPC：多半是地址填成了普通网页或首页。
		// 以前这里会返回 OK，用户以为配好了，直到会话里工具全不可用。
		return ProbeResult{
			Error:     "响应不是 MCP 的 JSON-RPC（可能地址填错）：" + clipTail(string(body), 200),
			LatencyMs: latency,
		}
	}
	return parseServerInfo(body, latency)
}

// parseServerInfo 从 JSON（或 SSE 的 data: 行）里尽力取出 serverInfo。
func parseServerInfo(body []byte, latency int64) ProbeResult {
	for _, line := range strings.Split(string(body), "\n") {
		line = strings.TrimSpace(line)
		line = strings.TrimPrefix(line, "data:")
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "{") || !strings.Contains(line, `"jsonrpc"`) {
			continue
		}
		// 只有可能是 initialize 的回包 / 错误帧才值得解析，其余帧（notifications）
		// 不该被当成「握手成功」。
		if !strings.Contains(line, "serverInfo") && !strings.Contains(line, `"error"`) {
			continue
		}
		parsed := parseProbeLine(line, latency, "")
		if parsed.OK || parsed.Error != "" {
			return parsed
		}
	}
	return ProbeResult{OK: true, LatencyMs: latency}
}

// clipTail 取尾部最多 n 个 rune（stderr / 响应片段更适合从尾部看），
// 并按 rune 截断，避免把 UTF-8 切坏。
func clipTail(s string, n int) string {
	s = strings.TrimSpace(s)
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return "…" + string(r[len(r)-n:])
}

// envPairs 把 map 展平成 KEY=VALUE。
func envPairs(env map[string]string) []string {
	if len(env) == 0 {
		return nil
	}
	keys := make([]string, 0, len(env))
	for k := range env {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, k+"="+env[k])
	}
	return out
}

// limitedWriter 只保留前 limit 字节，后续写入丢弃：stderr 可能刷屏。
//
// **自带锁**：写入发生在子进程的 stderr 管道 goroutine 里，读取发生在探测主流程
// （`String()`）。不加锁时 `bytes.Buffer` 会同时被读写，`go test -race` 直接报数据
// 竞争，真实场景下还可能读到写了一半的切片。
type limitedWriter struct {
	mu    sync.Mutex
	buf   *bytes.Buffer
	limit int
}

func (w *limitedWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if room := w.limit - w.buf.Len(); room > 0 {
		if len(p) > room {
			w.buf.Write(p[:room])
		} else {
			w.buf.Write(p)
		}
	}
	return len(p), nil
}

// String 返回已经收下的内容（并发安全）。
func (w *limitedWriter) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.String()
}
