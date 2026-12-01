package session

import (
	"encoding/json"
	"strings"
	"testing"
)

// 抽出子类型与 request id。
//
// **request_id 在顶层，不在 request 里**（control_response 才把它放进 response）——
// 这是 4.1 记的那个不对称。这里一并返回，免得每个用例都要自己去顶层取。
func subtypeOf(t *testing.T, msg map[string]any) (string, string, map[string]any) {
	t.Helper()
	if msg["type"] != "control_request" {
		t.Fatalf("类型 = %v", msg["type"])
	}
	id, _ := msg["request_id"].(string)
	if id == "" {
		t.Fatalf("缺少 request_id: %v", msg)
	}
	req, _ := msg["request"].(map[string]any)
	sub, _ := req["subtype"].(string)
	return sub, id, req
}

// mcp_authenticate：必须带 redirectUri + redirectUriOnly，回包里取出 authUrl / state。
func TestMCPAuthenticateSendsRedirect(t *testing.T) {
	sess, fc, _ := startSession(t)
	defer sess.Close()

	var auth MCPAuth
	var err error
	done := make(chan struct{})
	go func() {
		auth, err = sess.MCPAuthenticate("notion", "https://nas.example.com/app/ClaudeCode/oauth/mcp/callback")
		close(done)
	}()

	sub, rid, req := subtypeOf(t, fc.next())
	if sub != "mcp_authenticate" {
		t.Fatalf("subtype = %q", sub)
	}
	if req["serverName"] != "notion" {
		t.Fatalf("serverName = %v", req["serverName"])
	}
	// redirectUriOnly 不能省：不给它时 CLI 会自己监听 localhost，NAS 上收不到回调。
	if req["redirectUri"] != "https://nas.example.com/app/ClaudeCode/oauth/mcp/callback" || req["redirectUriOnly"] != true {
		t.Fatalf("redirect 参数不对: %v", req)
	}
	fc.send(map[string]any{
		"type": "control_response",
		"response": map[string]any{
			"subtype": "success", "request_id": rid,
			"response": map[string]any{
				"authUrl": "https://mcp.notion.com/authorize?x=1", "state": "st-1",
				"callbackExpected": true, "redirectScheme": "custom",
			},
		},
	})
	<-done
	if err != nil {
		t.Fatalf("err = %v", err)
	}
	if auth.AuthURL == "" || auth.State != "st-1" || auth.RedirectScheme != "custom" {
		t.Fatalf("auth = %+v", auth)
	}
}

// 没给 redirectURI 时不该塞那两个字段（老行为：让 CLI 自己起 localhost）。
func TestMCPAuthenticateWithoutRedirectOmitsFields(t *testing.T) {
	sess, fc, _ := startSession(t)
	defer sess.Close()

	done := make(chan struct{})
	go func() {
		_, _ = sess.MCPAuthenticate("notion", "")
		close(done)
	}()
	_, rid, req := subtypeOf(t, fc.next())
	if _, ok := req["redirectUri"]; ok {
		t.Fatalf("空 redirectUri 不该写进请求: %v", req)
	}
	if _, ok := req["redirectUriOnly"]; ok {
		t.Fatalf("空 redirectUri 不该带 redirectUriOnly: %v", req)
	}
	fc.send(map[string]any{
		"type": "control_response",
		"response": map[string]any{
			"subtype": "success", "request_id": rid,
			"response": map[string]any{"authUrl": "http://localhost:1/authorize", "callbackPort": 54321},
		},
	})
	<-done
}

// 回包错误必须把原因带出来：界面要让用户看见「哪一步不行」。
func TestMCPAuthenticateReportsError(t *testing.T) {
	sess, fc, _ := startSession(t)
	defer sess.Close()

	var err error
	done := make(chan struct{})
	go func() {
		_, err = sess.MCPAuthenticate("notion", "https://x/cb")
		close(done)
	}()
	_, rid, _ := subtypeOf(t, fc.next())
	fc.send(map[string]any{
		"type": "control_response",
		"response": map[string]any{
			"subtype": "error", "request_id": rid,
			"error": "Dynamic Client Registration rejected (HTTP 400): redirect_uri is invalid",
		},
	})
	<-done
	if err == nil || !strings.Contains(err.Error(), "redirect_uri is invalid") {
		t.Fatalf("err = %v", err)
	}
}

// 没有 authUrl 时不能当成成功：界面没有可打开的地址。
func TestMCPAuthenticateRequiresAuthURL(t *testing.T) {
	sess, fc, _ := startSession(t)
	defer sess.Close()

	var err error
	done := make(chan struct{})
	go func() {
		_, err = sess.MCPAuthenticate("notion", "https://x/cb")
		close(done)
	}()
	_, rid, _ := subtypeOf(t, fc.next())
	fc.respond(rid, map[string]any{})
	<-done
	if err == nil {
		t.Fatal("没有 authUrl 时应报错")
	}
}

// mcp_oauth_callback_url 与 mcp_reconnect 的字段名。
func TestMCPCallbackAndReconnectFields(t *testing.T) {
	sess, fc, _ := startSession(t)
	defer sess.Close()

	done := make(chan struct{})
	go func() {
		_ = sess.MCPSubmitOAuthCallback("notion", "https://nas/cb?code=abc&state=st-1")
		close(done)
	}()
	sub, rid, req := subtypeOf(t, fc.next())
	if sub != "mcp_oauth_callback_url" || req["callbackUrl"] != "https://nas/cb?code=abc&state=st-1" || req["serverName"] != "notion" {
		t.Fatalf("sub=%q req=%v", sub, req)
	}
	fc.respond(rid, map[string]any{})
	<-done

	done2 := make(chan struct{})
	go func() {
		_ = sess.MCPReconnect("notion")
		close(done2)
	}()
	sub2, rid2, req2 := subtypeOf(t, fc.next())
	if sub2 != "mcp_reconnect" || req2["serverName"] != "notion" {
		t.Fatalf("sub=%q req=%v", sub2, req2)
	}
	fc.respond(rid2, map[string]any{})
	<-done2
}

// mcp_status：解析出状态与工具数（这是「授权过没有」的唯一权威答案）。
func TestMCPStatusParsesServers(t *testing.T) {
	sess, fc, _ := startSession(t)
	defer sess.Close()

	var got []MCPStatusEntry
	var err error
	done := make(chan struct{})
	go func() {
		got, err = sess.MCPStatus()
		close(done)
	}()
	sub, rid, _ := subtypeOf(t, fc.next())
	if sub != "mcp_status" {
		t.Fatalf("subtype = %q", sub)
	}
	payload := map[string]any{
		"mcpServers": []any{
			map[string]any{
				"name": "notion", "status": "connected", "source": "user",
				"serverInfo": map[string]any{"name": "Notion", "version": "1.0"},
				"tools":      []any{map[string]any{"name": "search"}, map[string]any{"name": "fetch"}},
			},
			map[string]any{"name": "linear", "status": "needs-auth"},
		},
	}
	b, _ := json.Marshal(payload)
	fc.send(map[string]any{
		"type": "control_response",
		"response": map[string]any{
			"subtype": "success", "request_id": rid, "response": json.RawMessage(b),
		},
	})
	<-done
	if err != nil {
		t.Fatalf("err = %v", err)
	}
	if len(got) != 2 || got[0].Status != MCPStatusConnected || len(got[0].Tools) != 2 || got[1].Status != MCPStatusNeedsAuth {
		t.Fatalf("got = %+v", got)
	}
}

// 空参数要被挡在本地：发给 CLI 只会得到一句它自己的报错。
func TestMCPAuthRejectsEmptyServerName(t *testing.T) {
	sess, _, _ := startSession(t)
	defer sess.Close()
	if _, err := sess.MCPAuthenticate("", "https://x/cb"); err == nil {
		t.Fatal("空 serverName 应报错")
	}
	if err := sess.MCPClearAuth(""); err == nil {
		t.Fatal("空 serverName 应报错")
	}
	if err := sess.MCPSubmitOAuthCallback("notion", ""); err == nil {
		t.Fatal("空 callbackUrl 应报错")
	}
}
