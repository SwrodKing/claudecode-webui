package gateway

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

// 跨源浏览器请求（含 WS）必须被挡在鉴权之前：免密的调试通道与未配 token 的
// unix 通道没有别的防线；调试通道还要求 Host 是回环，防 DNS rebinding。
func TestOriginAndDebugHostFence(t *testing.T) {
	srv, _ := newTestServer(t, "")

	// 调试通道：回环 Host 放行。
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "127.0.0.1:18080"
	srv.DebugHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("回环 Host 应 200，实际 %d (%s)", rec.Code, rec.Body.String())
	}

	// 非回环 Host（DNS rebinding 形态）拒绝。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "evil.example:18080"
	srv.DebugHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("非回环 Host 应 403，实际 %d", rec.Code)
	}

	// 跨源 Origin 拒绝（即使 Host 是回环）。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/workspaces", nil)
	req.Host = "127.0.0.1:18080"
	req.Header.Set("Origin", "http://evil.example")
	srv.DebugHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("跨源 Origin 应 403，实际 %d", rec.Code)
	}

	// 同源 Origin 放行（TCP 通道的普通域名）。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "nas.local:3141"
	req.Header.Set("Origin", "http://nas.local:3141")
	srv.TCPHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("同源 Origin 应 200，实际 %d (%s)", rec.Code, rec.Body.String())
	}

	// 反代改写 Host 时认 X-Forwarded-Host。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "127.0.0.1:9000"
	req.Header.Set("X-Forwarded-Host", "nas.example")
	req.Header.Set("Origin", "https://nas.example")
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("X-Forwarded-Host 同源应 200，实际 %d (%s)", rec.Code, rec.Body.String())
	}

	// 飞牛 FN Connect：入口 Origin 带端口，nginx 转发时剥掉了 Host 的端口。
	// 只比主机名，不能再按完整 Host 拒掉。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "office.app.5ddd.com"
	req.Header.Set("Origin", "https://office.app.5ddd.com:40029")
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("FN Connect 带端口 Origin / 无端口 Host 应 200，实际 %d (%s)", rec.Code, rec.Body.String())
	}

	// 飞牛真实网关头：Host 被改写成 localhost，外部域名只在 X-Forwarded-Host；
	// 且 Origin 与 X-Forwarded-Host 可能是同一注册域下的不同子域。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "localhost"
	req.Header.Set("X-Forwarded-Host", "app.5ddd.com")
	req.Header.Set("Origin", "https://office.app.5ddd.com:40029")
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("飞牛网关同注册域应 200，实际 %d (%s)", rec.Code, rec.Body.String())
	}

	// 不同注册域（即便二级后缀相同）仍然拒绝。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "bank.co.uk"
	req.Header.Set("Origin", "https://evil.co.uk")
	srv.TCPHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("cross registrable domain should 403, got %d", rec.Code)
	}

	// 不同主机名（即便端口相同）仍然拒绝。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "nas.local:3141"
	req.Header.Set("Origin", "https://evil.example:3141")
	srv.TCPHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("不同主机名应 403，实际 %d", rec.Code)
	}

	// `Origin: null`（sandboxed iframe / file://）一律拒绝。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "nas.local:3141"
	req.Header.Set("Origin", "null")
	srv.TCPHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("Origin: null 应 403，实际 %d", rec.Code)
	}

	// WebSocket 升级同样过这层：跨源连接在升级前就被拒。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/ws", nil)
	req.Host = "nas.local:3141"
	req.Header.Set("Origin", "http://evil.example")
	srv.TCPHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("跨源 /ws 应 403，实际 %d", rec.Code)
	}
}

func TestRegistrableDomainAndNormalizeHost(t *testing.T) {
	hosts := []struct {
		in   string
		host string
		reg  string
	}{
		{"https://office.app.5ddd.com:40029", "office.app.5ddd.com", "5ddd.com"},
		{"office.app.5ddd.com:40029", "office.app.5ddd.com", "5ddd.com"},
		{"APP.5DDD.COM.", "app.5ddd.com", "5ddd.com"},
		{"[::1]:3141", "::1", ""},
		{"localhost:3141", "localhost", ""},
		{"bank.co.uk", "bank.co.uk", "bank.co.uk"},
		{"evil.co.uk", "evil.co.uk", "evil.co.uk"},
		{"co.uk", "co.uk", ""},
	}
	for _, tc := range hosts {
		if got := normalizeHost(tc.in); got != tc.host {
			t.Errorf("normalizeHost(%q) = %q, want %q", tc.in, got, tc.host)
		}
		if got := registrableDomain(tc.in); got != tc.reg {
			t.Errorf("registrableDomain(%q) = %q, want %q", tc.in, got, tc.reg)
		}
	}
}

// 旧判据（「带 X-Trim-Userid 也不该放行跨源」）已被真机数据推翻：
// 网关注入这个头正是「请求已过网关认证」的证明，必须据此放行。
// 这一条只保留反例：**没有**该头时仍按严格比对拒绝。
func TestOriginRejectsWithoutGatewayProof(t *testing.T) {
	srv, _ := newTestServer(t, "")
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "localhost:5666"
	req.Header.Set("Origin", "https://evil.example")
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("没有网关证明时应拒绝，实际 %d", rec.Code)
	}
}

// Fn Connect 中继的实测形态（2026-12-20 请求探针取到）：
//
//	Host="localhost"  X-Forwarded-Host=""  X-Trim-Userid=""
//	Origin="https://office.app.5ddd.com:37773"
//
// 中继既不注入 X-Trim-Userid、也不传 X-Forwarded-Host，所以旧判据全部落空，
// 子资源（旧 HTML 里 <link crossorigin> 必带 Origin）全 403，手机整页打不开。
//
// 新判据：回环 Host + Sec-Fetch-Site: same-origin。后者是浏览器按「发起页与目标
// 同源」自己设的，页面 JS 改不了（forbidden header），所以跨站页面打不进来。
func TestOriginAllowsFnConnectRelay(t *testing.T) {
	srv, _ := newTestServer(t, "")

	// ① 中继直传形态：Host 回环 + 外部 Origin + same-origin → 放行。
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "localhost"
	req.Header.Set("Origin", "https://office.app.5ddd.com:37773")
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("Fn Connect 同源子资源应 200，实际 %d (%s)", rec.Code, rec.Body.String())
	}

	// ② 同样的回环 Host，但跨站发起 → 仍拒。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "localhost"
	req.Header.Set("Origin", "https://evil.example")
	req.Header.Set("Sec-Fetch-Site", "cross-site")
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("跨站发起应 403，实际 %d", rec.Code)
	}

	// ③ 回环 Host 但缺 Sec-Fetch-Site（老客户端 / curl）→ 回落严格比对，仍拒。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "localhost"
	req.Header.Set("Origin", "https://evil.example")
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("缺 Sec-Fetch-Site 时不该豁免，实际 %d", rec.Code)
	}

	// ④ 非回环 Host + same-origin → 不因这条豁免放行（直连端口通道不能被绕过）。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "nas.example:5666"
	req.Header.Set("Origin", "https://evil.example")
	req.Header.Set("Sec-Fetch-Site", "same-origin")
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("非回环 Host 不该豁免，实际 %d", rec.Code)
	}
}

// isStaticAssetPath 判定：只有 assets/ 下的静态文件豁免 Origin 校验。
func TestIsStaticAssetPath(t *testing.T) {
	yes := []string{"/app/ccweb/assets/a.js", "/app/ccweb/assets/sub/b.css", "/assets/x.svg", "/app/ClaudeCode/assets/index-a.js"}
	no := []string{"/app/ccweb/api/info", "/app/ccweb/ws", "/app/ccweb/", "/app/ccweb/assetsfoo", "/app/ccweb/api/assets/x"}
	for _, p := range yes {
		if !isStaticAssetPath(p) {
			t.Errorf("%q 应算静态资源", p)
		}
	}
	for _, p := range no {
		if isStaticAssetPath(p) {
			t.Errorf("%q 不该算静态资源", p)
		}
	}
}

// 静态资源在 Fn Connect 中继形态下必须放行（中继把 Host 改成 localhost、
// 不带 XFH 与 X-Trim-Userid，且旧 HTML 的 <link crossorigin> 会带外部 Origin）。
// 数据接口不豁免：跨源调用仍要 403。
func TestStaticAssetsBypassOriginButApiDoesNot(t *testing.T) {
	useSPAFS(t, "<html><head></head><body>app</body></html>")
	srv, _ := newTestServer(t, "")
	srv.d.Cfg.BaseURL = "/app/ccweb"

	// 静态资源：中继形态 + 外部 Origin + 无任何认证头 → 放行。
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/app/ccweb/assets/app.js", nil)
	req.Host = "localhost"
	req.Header.Set("Origin", "https://office.app.5ddd.com:42579")
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("静态资源应豁免 Origin，实际 %d (%s)", rec.Code, rec.Body.String())
	}

	// 数据接口：同样形态 → 仍拒。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/app/ccweb/api/info", nil)
	req.Host = "localhost"
	req.Header.Set("Origin", "https://office.app.5ddd.com:42579")
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("数据接口不该豁免，实际 %d", rec.Code)
	}
}

// Fn Connect 中继的 WebSocket 握手不带 Sec-Fetch-Site（Chrome 只给 fetch/XHR 设这组头），
// 所以握手要单独认「回环 Host + Upgrade: websocket」。本应用的 socket 只在本机监听
// （tcp_listening:false），外部浏览器够不到，而 handleWS 里另有一道 ?token= 鉴权。
func TestOriginAllowsWebSocketUpgradeFromRelay(t *testing.T) {
	srv, _ := newTestServer(t, "")

	// 中继形态的 WS 握手 → 不被 origin 拦（后续 404 是会话不存在，不是 403）。
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/ws?id=nope&token=x", nil)
	req.Host = "localhost"
	req.Header.Set("Origin", "https://office.app.5ddd.com:42579")
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Connection", "Upgrade")
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code == http.StatusForbidden {
		t.Fatalf("中继 WS 握手不该被 origin 拦：%d %s", rec.Code, rec.Body.String())
	}

	// 非 WebSocket 的普通请求，中继形态 + 外部 Origin，且不在 assets/ 下 → 仍拒。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "localhost"
	req.Header.Set("Origin", "https://office.app.5ddd.com:42579")
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("普通接口不该因 WS 豁免放行，实际 %d", rec.Code)
	}

	// 非回环 Host 的 WS 握手 → 不豁免。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/ws?id=nope&token=x", nil)
	req.Host = "nas.example:5666"
	req.Header.Set("Origin", "https://evil.example")
	req.Header.Set("Upgrade", "websocket")
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("非回环 Host 的 WS 不该豁免，实际 %d", rec.Code)
	}
}

// 飞牛网关 / Fn Connect 的第三种实测形态（2026-12-20 真手机探针）：
//
//	Host=<局域网IP>   Origin="https://office.app.5ddd.com:<临时端口>"  X-Trim-Userid="1000"
//
// Host 是局域网 IP、Origin 是外部域名，回环豁免与同源比对都不适用。
// X-Trim-Userid 是网关校验登录态后自己注入的，请求方伪造不出来（自定义头要过预检）。
func TestOriginAllowsGatewayWithTrimUserid(t *testing.T) {
	srv, _ := newTestServer(t, "")

	cases := []struct {
		name     string
		method   string
		path     string
		upgrade  string
		origin   string
		trimUID  string
		wantCode int
	}{
		{"WS 升级（真机形态）", http.MethodGet, "/ws?id=x&token=t", "websocket", "https://office.app.5ddd.com:37177", "1000", 0},
		{"POST 建会话（真机形态）", http.MethodPost, "/api/session", "", "https://office.app.5ddd.com:37177", "1000", 0},
		{"PATCH 改对话（真机形态）", http.MethodPatch, "/api/conversations", "", "https://office.app.5ddd.com:37177", "1000", 0},
		{"无 X-Trim-Userid 仍拒", http.MethodGet, "/ws?id=x", "websocket", "https://office.app.5ddd.com:37177", "", http.StatusForbidden},
	}
	for _, c := range cases {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(c.method, c.path, nil)
		req.Host = "nas.lan"
		req.Header.Set("Origin", c.origin)
		if c.upgrade != "" {
			req.Header.Set("Upgrade", c.upgrade)
			req.Header.Set("Connection", "Upgrade")
		}
		if c.trimUID != "" {
			req.Header.Set("X-Trim-Userid", c.trimUID)
		}
		srv.Handler().ServeHTTP(rec, req)
		if c.wantCode == 0 {
			if rec.Code == http.StatusForbidden {
				t.Errorf("%s：不该被 origin 拦，实际 403", c.name)
			}
			continue
		}
		if rec.Code != c.wantCode {
			t.Errorf("%s：want %d, got %d (%s)", c.name, c.wantCode, rec.Code, rec.Body.String())
		}
	}
}
