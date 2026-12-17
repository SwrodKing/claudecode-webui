package gateway

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
)

// debugTestReq 造一条调试通道的测试请求：Host 必须是回环地址（防 DNS rebinding
// 的围栏要求），httptest 默认的 example.com 会被 403。
func debugTestReq(method, target string) *http.Request {
	r := httptest.NewRequest(method, target, nil)
	r.Host = "127.0.0.1:18080"
	return r
}

// 调试通道的**核心承诺**：免访问密码，但仍然认环境变量令牌。
//
// 前者是它的用途（本机排障省掉一次登录），后者是它的边界（`CCWEB_AUTH_TOKEN`
// 表达的是「这台部署要求凭据」，与入口无关）。两条都要钉住，否则「加个调试模式」
// 很容易变成「加一个绕过鉴权的口子」。
func TestDebugChannelSkipsPasswordButHonorsToken(t *testing.T) {
	srv, _ := newTestServer(t, "")
	// 先把 TCP 访问密码设上：它**不应该**影响调试通道。
	setTCP(t, srv, true, testTCPPassword, 3141)

	h := srv.DebugHandler()

	// ① 无凭据也能读 /api/info（免密）。
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, debugTestReq(http.MethodGet, "/api/info"))
	if rec.Code != http.StatusOK {
		t.Fatalf("调试通道无凭据应放行，得到 %d（body=%s）", rec.Code, rec.Body.String())
	}
	body := infoBody(t, rec)
	if body["channel"] != "debug" {
		t.Fatalf("channel 应为 debug，得到 %v", body["channel"])
	}
	if body["auth_required"] != false {
		t.Fatalf("调试通道 auth_required 应为 false，得到 %v", body["auth_required"])
	}
	if body["auth_mode"] != "none" {
		t.Fatalf("调试通道 auth_mode 应为 none，得到 %v", body["auth_mode"])
	}

	// ② 同一条调试通道上，带密码也不能当凭据用（密码不是令牌）。
	rec = httptest.NewRecorder()
	req := debugTestReq(http.MethodGet, "/api/settings")
	req.Header.Set("Authorization", "Bearer "+testTCPPassword)
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		// 免密通道本来就不看凭据，所以这里也应当是 200——它证明的不是「密码有效」，
		// 而是「免密通道不会因为带了个错误凭据就拒绝」。
		t.Fatalf("调试通道带任意凭据都应放行，得到 %d", rec.Code)
	}
}

// 环境变量令牌在调试通道上**照常校验**：这条通道免的是访问密码，不是令牌。
func TestDebugChannelStillRequiresEnvToken(t *testing.T) {
	srv, _ := newTestServer(t, "env-token-xyz")
	h := srv.DebugHandler()

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, debugTestReq(http.MethodGet, "/api/info"))
	if rec.Code != http.StatusUnauthorized {
		// /api/info 也挂在 s.authed 上（见 routes），配了环境变量令牌就得带令牌。
		t.Fatalf("缺令牌时 /api/info 应 401，得到 %d", rec.Code)
	}

	// 受保护路由：没令牌 → 401。
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, debugTestReq(http.MethodGet, "/api/settings"))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("缺令牌应 401，得到 %d", rec.Code)
	}
	// 带正确令牌 → 200，并且通道仍然是 debug（令牌不改变通道语义）。
	rec = httptest.NewRecorder()
	req := debugTestReq(http.MethodGet, "/api/info")
	req.Header.Set("Authorization", "Bearer env-token-xyz")
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("带正确令牌应 200，得到 %d（body=%s）", rec.Code, rec.Body.String())
	}
	body := infoBody(t, rec)
	if body["auth_required"] != true || body["auth_mode"] != "token" {
		t.Fatalf("配了环境变量令牌后应要求令牌，得到 %v / %v", body["auth_required"], body["auth_mode"])
	}
	if body["channel"] != "debug" {
		t.Fatalf("与令牌无关：channel 应为 debug，得到 %v", body["channel"])
	}
}

// 免密通道只许落在回环上：ListenDebug 对非回环地址必须**拒绝**，
// 而不是悄悄改写（改写会把「规范化被绕过」这件事藏起来）。
func TestListenDebugRejectsNonLoopback(t *testing.T) {
	srv, _ := newTestServer(t, "")
	for _, addr := range []string{"0.0.0.0:0", "192.168.5.222:0", "[::]:0"} {
		if err := srv.ListenDebug(addr); err == nil {
			t.Fatalf("ListenDebug(%q) 应当拒绝非回环地址", addr)
		}
	}
	// 合法地址：真的能监听，且拿到内核分配的实际端口。
	if err := srv.ListenDebug("127.0.0.1:0"); err != nil {
		t.Fatalf("ListenDebug(回环) 失败: %v", err)
	}
	addr, ok := srv.DebugStatus()
	if !ok || addr == "" {
		t.Fatalf("监听成功后应报出地址，得到 %q / %v", addr, ok)
	}
	_, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		t.Fatalf("地址格式 %q: %v", addr, err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port == 0 {
		t.Fatalf("端口 0 应被换成真实端口，得到 %q", portStr)
	}

	// 真的能连上，并且是免密的。
	resp, err := http.Get("http://" + addr + "/api/info")
	if err != nil {
		t.Fatalf("连调试通道失败: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("调试通道 /api/info 应 200，得到 %d", resp.StatusCode)
	}

	// 关掉（测试收尾），并确认状态随之清空。
	srv.debug.mu.Lock()
	ln := srv.debug.ln
	srv.debug.ln = nil
	srv.debug.mu.Unlock()
	if ln != nil {
		_ = ln.Close()
	}
}

// 未开启调试模式时 /api/info 里两个字段都应是「没开」，前端据此不显示横幅。
func TestDebugStatusEmptyWhenDisabled(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := httptest.NewRecorder()
	srv.DebugHandler().ServeHTTP(rec, debugTestReq(http.MethodGet, "/api/info"))
	body := infoBody(t, rec)
	if body["debug_addr"] != "" {
		t.Fatalf("未开启时 debug_addr 应为空串，得到 %v", body["debug_addr"])
	}
	if body["debug_listening"] != false {
		t.Fatalf("未开启时 debug_listening 应为 false，得到 %v", body["debug_listening"])
	}
}

// 通道判定是「哪条入口」，不能靠 addr 猜：DebugHandler 必须把请求标成 ChannelDebug，
// 否则 authz 会按 unix 处理（恰好也是免密），将来改 unix 规则时会一起被改坏。
func TestDebugHandlerMarksChannel(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := httptest.NewRecorder()
	srv.DebugHandler().ServeHTTP(rec, debugTestReq(http.MethodGet, "/api/info"))
	if got := infoBody(t, rec)["channel"]; got != "debug" {
		t.Fatalf("channel = %v，期望 debug", got)
	}
	// 同时确认 TCP 通道没被带偏。
	rec = httptest.NewRecorder()
	srv.TCPHandler().ServeHTTP(rec, debugTestReq(http.MethodGet, "/api/info"))
	if got := infoBody(t, rec)["channel"]; got != "tcp" {
		t.Fatalf("TCP 通道 channel = %v，期望 tcp", got)
	}
}

// `/_debug` 只在调试通道上存在：主入口（TCP / unix）上请求同一路径**不能**拿到诊断数据。
// 这条边界比「有没有这个端点」重要得多——它是「调试模式不扩大攻击面」的具体保证。
func TestDebugInfoOnlyOnDebugChannel(t *testing.T) {
	srv, _ := newTestServer(t, "")

	// 调试通道：200 + 几项只可能来自诊断端点的字段。
	rec := httptest.NewRecorder()
	srv.serveDebug().ServeHTTP(rec, debugTestReq(http.MethodGet, "/_debug"))
	if rec.Code != http.StatusOK {
		t.Fatalf("调试通道 /_debug 应 200，得到 %d", rec.Code)
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("解析 /_debug: %v（body=%s）", err, rec.Body.String())
	}
	for _, key := range []string{"version", "addr", "listening", "requests", "uptime_ms", "unix_socket", "data_dir", "claude_bin"} {
		if _, ok := body[key]; !ok {
			t.Fatalf("/_debug 缺少字段 %q（body=%v）", key, body)
		}
	}
	// 绝不回任何凭据类字段。
	for _, key := range []string{"token", "password", "password_hash", "api_key"} {
		if _, ok := body[key]; ok {
			t.Fatalf("/_debug 不应包含 %q", key)
		}
	}
	// requests 计数至少要数到这一次。
	if n, _ := body["requests"].(float64); n < 1 {
		t.Fatalf("requests 应 ≥1，得到 %v", body["requests"])
	}

	// 主入口上同一路径是 SPA 回退，不是诊断端点。
	for name, h := range map[string]http.Handler{"tcp": srv.TCPHandler(), "unix": srv.Handler()} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, debugTestReq(http.MethodGet, "/_debug"))
		if rec.Code == http.StatusOK {
			var b map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &b); err == nil {
				if _, leaked := b["claude_bin"]; leaked {
					t.Fatalf("%s 通道的 /_debug 泄漏了诊断数据", name)
				}
			}
		}
	}
}

// `/_debug` 在 mux 之外拦截，但**仍要校验环境变量令牌**。
//
// 回归用例（真实缺陷）：serveDebug 以前对 `/_debug` 直接调 handleDebugInfo，完全
// 绕过 Guard.Check。于是配了 CCWEB_AUTH_TOKEN 的部署上，同一进程的 /api/info 要
// 401，而 /_debug 裸着回 200——NAS 是多用户宿主，「只绑回环」挡不住同机其它 uid
// 去读工作区、数据目录与 claude 二进制位置。约定 1 第 ③ 条写的就是「免访问密码，
// 但仍校验 CCWEB_AUTH_TOKEN」。
func TestDebugInfoRequiresEnvToken(t *testing.T) {
	srv, _ := newTestServer(t, "tok-123")

	// 无凭据 → 401
	rec := httptest.NewRecorder()
	srv.serveDebug().ServeHTTP(rec, debugTestReq(http.MethodGet, "/_debug"))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("配了令牌时 /_debug 应 401，得到 %d: %s", rec.Code, rec.Body.String())
	}

	// 带对令牌 → 200（查询参数，浏览器 curl 最常用的形态）
	rec = httptest.NewRecorder()
	srv.serveDebug().ServeHTTP(rec, debugTestReq(http.MethodGet, "/_debug?token=tok-123"))
	if rec.Code != http.StatusOK {
		t.Fatalf("带对令牌应 200，得到 %d: %s", rec.Code, rec.Body.String())
	}

	// Bearer 头同样认
	rec = httptest.NewRecorder()
	req := debugTestReq(http.MethodGet, "/_debug")
	req.Header.Set("Authorization", "Bearer tok-123")
	srv.serveDebug().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("Bearer 令牌应 200，得到 %d", rec.Code)
	}
}
