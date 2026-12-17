package gateway

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"ccweb/backend/internal/conversation"
)

// 授权路由的前提是「有一条会话在跑」：没有就 409，别假装开始授权了。
func TestMcpAuthNeedsLiveSession(t *testing.T) {
	srv, _ := newTestServer(t, "")
	withMcp(t, srv)

	body := `{"id":"no-such","scope":"user","name":"notion"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/mcp/auth", strings.NewReader(body)))
	if rec.Code != http.StatusConflict {
		t.Fatalf("code = %d, body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "没有在运行") {
		t.Fatalf("应说清是会话没在跑: %s", rec.Body.String())
	}
}

// 没有保存过的服务不能发起授权：这条路由不接受请求里带 URL（否则等于让它
// 替任何人去连任意地址并走一遍 OAuth）。
func TestMcpAuthRejectsUnknownServer(t *testing.T) {
	srv, _ := newTestServer(t, "")
	withMcp(t, srv)

	body := `{"id":"sess-1","scope":"user","name":"not-on-disk"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/mcp/auth", strings.NewReader(body)))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("code = %d, body=%s", rec.Code, rec.Body.String())
	}
}

// stdio 类型的服务不需要授权：直接说清，别走一遍必然失败的 OAuth。
func TestMcpAuthRejectsStdio(t *testing.T) {
	srv, _ := newTestServer(t, "")
	user := withMcp(t, srv)
	// 写一条 stdio 配置进用户级文件。
	cfg := map[string]any{"mcpServers": map[string]any{
		"local": map[string]any{"command": "npx", "args": []string{"-y", "x"}},
	}}
	b, _ := json.Marshal(cfg)
	// 用户级配置文件在一个还不存在的目录里（claude 自己会建它）。
	if err := os.MkdirAll(filepath.Dir(user), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(user, b, 0o600); err != nil {
		t.Fatal(err)
	}

	body := `{"id":"sess-1","scope":"user","name":"local"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/mcp/auth", strings.NewReader(body)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("code = %d, body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "授权") {
		t.Fatalf("原因不清楚: %s", rec.Body.String())
	}
}

// 回调页没有会话 id 时，靠 state 反查；查不到就是 410（表过期 / 不是这次授权）。
func TestMcpAuthCallbackWithoutKnownState(t *testing.T) {
	srv, _ := newTestServer(t, "")
	withMcp(t, srv)

	body := `{"callback_url":"https://nas/oauth/mcp/callback?code=abc&state=unknown"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/mcp/auth/callback", strings.NewReader(body)))
	if rec.Code != http.StatusGone {
		t.Fatalf("code = %d, body=%s", rec.Code, rec.Body.String())
	}
}

// 列表接口不能把请求头里的凭据原样回给浏览器。
func TestMcpListMasksHeaders(t *testing.T) {
	srv, _ := newTestServer(t, "")
	user := withMcp(t, srv)
	cfg := map[string]any{"mcpServers": map[string]any{
		"feishu": map[string]any{
			"type":    "http",
			"url":     "https://mcp.feishu.cn/mcp",
			"headers": map[string]string{"X-Lark-MCP-TAT": "t-super-secret"},
		},
	}}
	b, _ := json.Marshal(cfg)
	// 用户级配置文件在一个还不存在的目录里（claude 自己会建它）。
	if err := os.MkdirAll(filepath.Dir(user), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(user, b, 0o600); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/mcp", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d", rec.Code)
	}
	if strings.Contains(rec.Body.String(), "t-super-secret") {
		t.Fatalf("token 泄漏到响应里: %s", rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), mcpSecretMask) {
		t.Fatalf("应回掩码: %s", rec.Body.String())
	}
}

// 保存时把掩码换回真值：否则会话拿六个圆点去连，下一次就 401。
func TestMcpSaveRestoresMaskedHeader(t *testing.T) {
	srv, _ := newTestServer(t, "")
	user := withMcp(t, srv)
	cfg := map[string]any{"mcpServers": map[string]any{
		"feishu": map[string]any{
			"type":    "http",
			"url":     "https://mcp.feishu.cn/v1",
			"headers": map[string]string{"X-Lark-MCP-TAT": "t-real", "Keep": "1"},
		},
	}}
	b, _ := json.Marshal(cfg)
	// 用户级配置文件在一个还不存在的目录里（claude 自己会建它）。
	if err := os.MkdirAll(filepath.Dir(user), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(user, b, 0o600); err != nil {
		t.Fatal(err)
	}

	// 前端把掩码原样回填 + 改了 url。
	body := `{"server":{"name":"feishu","scope":"user","type":"http","url":"https://mcp.feishu.cn/v2",
		"headers":{"X-Lark-MCP-TAT":"` + mcpSecretMask + `"},"config_path":"","disabled":false}}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/mcp", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d, body=%s", rec.Code, rec.Body.String())
	}

	raw, err := os.ReadFile(user)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "t-real") {
		t.Fatalf("真值被覆盖成掩码了: %s", raw)
	}
	if strings.Contains(string(raw), mcpSecretMask) {
		t.Fatalf("掩码被写进配置了: %s", raw)
	}
}

// 状态路由同样要会话；没有就 409。
func TestMcpStatusNeedsSession(t *testing.T) {
	srv, _ := newTestServer(t, "")
	withMcp(t, srv)

	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/mcp/status?id=ghost", nil))
	if rec.Code != http.StatusConflict {
		t.Fatalf("code = %d, body=%s", rec.Code, rec.Body.String())
	}
}

// 保存的回包同样不能带明文：前端拿它就地更新列表，泄漏路径与列表接口一样。
func TestMcpSaveResponseMasksURLSecret(t *testing.T) {
	srv, _ := newTestServer(t, "")
	withMcp(t, srv)

	body := `{"server":{"name":"wecom","scope":"user","type":"http",
		"url":"https://qyapi.weixin.qq.com/mcp/v2/bot/msg?apikey=super-secret",
		"config_path":"","disabled":false}}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/mcp", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d, body=%s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "super-secret") {
		t.Fatalf("回包泄漏了 apikey: %s", rec.Body.String())
	}
}

// 回调路由**故意不挂 s.authed**：授权常常在另一台设备（手机）上完成，那边的浏览器
// 没有我们的登录令牌。但安全性不能因此丢失 —— 它只认自己在内存里记过的 state。
func TestMcpAuthCallbackIsPublicButStateBound(t *testing.T) {
	srv, _ := newTestServer(t, "secret-token")
	withMcp(t, srv)

	// 不带令牌也能到达处理器（不是 401）。
	body := `{"callback_url":"https://nas/oauth/mcp/callback?code=abc&state=never-issued"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/mcp/auth/callback", strings.NewReader(body)))
	if rec.Code == http.StatusUnauthorized {
		t.Fatal("回调不该要求登录令牌（手机上的浏览器没有）")
	}
	if rec.Code != http.StatusGone {
		t.Fatalf("未登记过的 state 应 410，实际 %d: %s", rec.Code, rec.Body.String())
	}

	// 伪造一个登记过的 state，但服务器给那条会话下发不了控制请求（没有活会话）→ 也要拒。
	srv.mcpAuth.put("known-state", mcpPendingAuth{ID: "ghost-session", Name: "notion"})
	body = `{"callback_url":"https://nas/oauth/mcp/callback?code=abc&state=known-state"}`
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/mcp/auth/callback", strings.NewReader(body)))
	if rec.Code == http.StatusOK {
		t.Fatalf("会话不存在却回成功: %s", rec.Body.String())
	}
}

// 回调**不接受调用方自带的 id**：它不挂 s.authed，state 是唯一的身份来源。
//
// 回归用例（真实缺陷）：这条路由曾经在「请求里有 id」时完全跳过 state 表，于是任何人
// 不需要访问密码就能 `POST {id: <已知 UUID>, name: x, callback_url: ...}`，让
// mcpSessionForAuth 按 `--resume` 把那条对话的进程拉起来——既是未鉴权的进程拉起入口，
// 也能靠并发占满常驻会话槽。判据是「带 id 也当没带」：一律回 410（state 未登记），
// 绝不能因为请求里多了一个 id 就走得更远。
func TestMcpAuthCallbackIgnoresCallerSuppliedID(t *testing.T) {
	srv, _ := newTestServer(t, "secret-token")
	withMcp(t, srv)

	// 库里放一条真实对话记录：旧实现会因为「Conversations 非 nil」而走到 ResumeWithModel。
	// 这里只要有记录就够了，进程能不能起来不重要——重要的是它**不该被走到**。
	srv.d.Conversations = nil // 生产装配非 nil；置 nil 让旧实现停在这一步也照样能区分

	body := `{"id":"11111111-1111-4111-8111-111111111111","name":"notion","callback_url":"https://nas/oauth/mcp/callback?code=abc&state=never-issued"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/mcp/auth/callback", strings.NewReader(body)))
	if rec.Code != http.StatusGone {
		t.Fatalf("自带 id 的请求必须按未登记 state 拒绝（410），实际 %d: %s", rec.Code, rec.Body.String())
	}

	// 服务名不合法时也必须在「碰会话之前」就拒：旧实现是先 mcpSessionForAuth 再验名字，
	// 于是非法名字也会先把进程拉起来、再回 400。
	srv.mcpAuth.put("st", mcpPendingAuth{ID: "ghost", Name: "非法?名字"})
	body = `{"callback_url":"https://nas/oauth/mcp/callback?code=abc&state=st"}`
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/mcp/auth/callback", strings.NewReader(body)))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("state 表里是非法服务名时应 400，实际 %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "非法") && !strings.Contains(rec.Body.String(), "服务名") {
		t.Fatalf("应说清是服务名的问题: %s", rec.Body.String())
	}
}

// 其余 MCP 路由仍然要求鉴权（只有回调那一条是公开的）。
func TestMcpRoutesExceptCallbackRequireAuth(t *testing.T) {
	srv, _ := newTestServer(t, "secret-token")
	withMcp(t, srv)
	cases := []struct{ method, target string }{
		{http.MethodGet, "/api/mcp"},
		{http.MethodPost, "/api/mcp/auth"},
		{http.MethodPost, "/api/mcp/logout"},
		{http.MethodGet, "/api/mcp/status?id=x"},
	}
	for _, c := range cases {
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, httptest.NewRequest(c.method, c.target, strings.NewReader("{}")))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s = %d, want 401", c.method, c.target, rec.Code)
		}
	}
}

// 同一条「服务 + 会话」重复发起授权时，旧 state 要被清掉：CLI 只认最后一次，
// 留着旧条目会让回调命中旧 state 时出现「表里明明有、CLI 却说对不上」。
func TestMcpAuthTableReplacesSameTarget(t *testing.T) {
	var tbl mcpAuthTable
	tbl.put("old-state", mcpPendingAuth{ID: "s1", Name: "notion"})
	tbl.put("new-state", mcpPendingAuth{ID: "s1", Name: "notion"})

	if _, ok := tbl.peek("old-state"); ok {
		t.Fatal("同一目标的新授权应清掉旧的 state")
	}
	if _, ok := tbl.peek("new-state"); !ok {
		t.Fatal("新 state 应保留")
	}

	// 别的服务不受影响。
	tbl.put("linear-state", mcpPendingAuth{ID: "s1", Name: "linear"})
	if _, ok := tbl.peek("new-state"); !ok {
		t.Fatal("不同服务的授权不该被清掉")
	}
	if _, ok := tbl.peek("linear-state"); !ok {
		t.Fatal("linear 的授权应保留")
	}
}

// 回调路径上进程已经不在（被空闲回收）时，要**用元数据里的 cwd 重新拉起**同一条
// 会话，而不是直接 409。用户在手机上扫码用了十几分钟，回来时进程早没了——他刚点的
// 「同意」是有效的，不该因为回收而丢掉。
func TestMcpAuthCallbackRevivesReclaimedSession(t *testing.T) {
	srv, mgr := newTestServer(t, "")
	withMcp(t, srv)
	cwd := t.TempDir()
	// 元数据里有这条对话（进程不在跑：fakeMgr 的 sessions/listed 都没有它）。
	conv, err := conversation.Open(filepath.Join(t.TempDir(), "conversations.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := conv.Ensure(conversation.Record{ID: "gone-1", Cwd: cwd, Title: "t"}); err != nil {
		t.Fatal(err)
	}
	srv.d.Conversations = conv
	if _, err := srv.d.Workspaces.Add(cwd); err != nil { // 让 authorizedCwd 放行
		t.Fatal(err)
	}
	srv.mcpAuth.put("st-1", mcpPendingAuth{ID: "gone-1", Name: "notion"})

	body := `{"callback_url":"https://nas/oauth/mcp/callback?code=abc&state=st-1"}`
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/mcp/auth/callback", strings.NewReader(body)))

	// fakeMgr 的 ResumeWithMode 会成功（它不真的起进程），但随后的 Get 必须能拿到会话。
	// 这里只断言「没有直接 410/409 掉」——真正的换 token 需要活进程，单测不覆盖。
	if rec.Code == http.StatusGone {
		t.Fatalf("进程被回收后不该直接放弃: %s", rec.Body.String())
	}
	if len(mgr.resumed) == 0 {
		t.Fatalf("应该尝试用元数据重新拉起这条会话, code=%d body=%s", rec.Code, rec.Body.String())
	}
}

// stdio 服务的凭据惯例放 env，同样不能明文回给浏览器。
//
// 回归用例（真实缺陷）：maskServerSecrets 以前只掩 Headers 与 URL，Env 原样回。
// 任何拿到访问密码的人一拉 GET /api/mcp 就能看见 GITHUB_TOKEN 这类真值——
// 而 headers 那条规矩（「这个页面在局域网里」）对 env 完全一样。
func TestMcpEnvIsMaskedButRestored(t *testing.T) {
	srv, _ := newTestServer(t, "")
	user := withMcp(t, srv)
	cfg := map[string]any{"mcpServers": map[string]any{
		"github": map[string]any{
			"type":    "stdio",
			"command": "npx",
			"args":    []string{"-y", "@x/mcp"},
			"env":     map[string]string{"GITHUB_TOKEN": "ghp_realvalue"},
		},
	}}
	b, _ := json.Marshal(cfg)
	if err := os.MkdirAll(filepath.Dir(user), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(user, b, 0o600); err != nil {
		t.Fatal(err)
	}

	// 列表：不得出现真值，应出现掩码。
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/mcp", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d", rec.Code)
	}
	if strings.Contains(rec.Body.String(), "ghp_realvalue") {
		t.Fatalf("env 凭据泄漏到响应里: %s", rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), mcpSecretMask) {
		t.Fatalf("env 应回掩码: %s", rec.Body.String())
	}

	// 保存时把掩码换回真值，否则会话拿六个字母去连、下一次就 401。
	body := `{"server":{"name":"github","scope":"user","type":"stdio","command":"npx",
		"args":["-y","@x/mcp"],"env":{"GITHUB_TOKEN":"` + mcpSecretMask + `"},"config_path":"","disabled":false}}`
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/mcp", strings.NewReader(body)))
	if rec.Code != http.StatusOK {
		t.Fatalf("保存失败 code=%d body=%s", rec.Code, rec.Body.String())
	}
	// 保存回包也不能带真值：restoreMcpSecrets 已经把掩码还原成旧值，原样回给
	// 浏览器等于把 GET 那条掩码规则绕过去。
	if strings.Contains(rec.Body.String(), "ghp_realvalue") {
		t.Fatalf("保存响应泄漏了 env 真值: %s", rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), mcpSecretMask) {
		t.Fatalf("保存响应应回掩码: %s", rec.Body.String())
	}
	// 落盘的必须还是真值。
	raw, err := os.ReadFile(user)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "ghp_realvalue") {
		t.Fatalf("落盘的 env 应被还原成真值: %s", raw)
	}
	if strings.Contains(string(raw), mcpSecretMask) {
		t.Fatalf("掩码被当成真值写盘了: %s", raw)
	}
}
