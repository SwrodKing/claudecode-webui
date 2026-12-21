package gateway

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

// 跨源浏览器请求（含 WS）在 TCP 与调试通道必须被挡在鉴权之前；调试通道还要求
// Host 是回环，防 DNS rebinding。unix 通道由前置网关认证，不做这套 Host/Origin 比对。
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
	srv.TCPHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("X-Forwarded-Host 同源应 200，实际 %d (%s)", rec.Code, rec.Body.String())
	}

	// 飞牛 FN Connect：入口 Origin 带端口，nginx 转发时剥掉了 Host 的端口。
	// 只比主机名，不能再按完整 Host 拒掉。
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/api/info", nil)
	req.Host = "office.app.5ddd.com"
	req.Header.Set("Origin", "https://office.app.5ddd.com:40029")
	srv.TCPHandler().ServeHTTP(rec, req)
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
	srv.TCPHandler().ServeHTTP(rec, req)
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

	// unix 通道位于前置网关之后：Host 被网关改写、Origin 是外部域名，不能再按
	// Host/Origin 猜同源——否则 Fn Connect / 反代下连子资源都会被误杀。
	for _, c := range []struct {
		name   string
		host   string
		origin string
		ws     bool
	}{
		{"回环 Host + 外部 Origin", "localhost", "https://office.app.5ddd.com:42579", false},
		{"局域网 IP + 外部 Origin", "192.168.1.10:8080", "https://office.app.5ddd.com:42579", false},
		{"回环 Host + 跨源 WebSocket", "localhost", "https://evil.example", true},
	} {
		rec = httptest.NewRecorder()
		path := "/api/info"
		if c.ws {
			path = "/ws?id=nope"
		}
		req = httptest.NewRequest(http.MethodGet, path, nil)
		req.Host = c.host
		req.Header.Set("Origin", c.origin)
		if c.ws {
			req.Header.Set("Upgrade", "websocket")
			req.Header.Set("Connection", "Upgrade")
		}
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code == http.StatusForbidden {
			t.Fatalf("unix 通道不该被 Origin 围栏拦住（%s）：%d %s", c.name, rec.Code, rec.Body.String())
		}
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
