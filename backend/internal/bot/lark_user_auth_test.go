package bot

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// larkHTTPStub 替换 larkHTTP 并在测试结束时还原；同时清掉令牌与去重缓存。
func larkHTTPStub(t *testing.T, fn func(*http.Request) (*http.Response, error)) {
	t.Helper()
	origHTTP := larkHTTP
	t.Cleanup(func() { larkHTTP = origHTTP })
	larkHTTP = &http.Client{Transport: rtFunc(fn)}
	larkTokens.Lock()
	larkTokens.cache = map[string]cachedToken{}
	larkTokens.Unlock()
	larkSentMessages.Lock()
	larkSentMessages.items = map[string]time.Time{}
	larkSentMessages.order = nil
	larkSentMessages.Unlock()
	t.Cleanup(func() {
		larkTokens.Lock()
		larkTokens.cache = map[string]cachedToken{}
		larkTokens.Unlock()
		larkSentMessages.Lock()
		larkSentMessages.items = map[string]time.Time{}
		larkSentMessages.order = nil
		larkSentMessages.Unlock()
	})
}

func larkJSONResponse(status int, body string) *http.Response {
	return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}
}

// 设备流：begin → poll(authorization_pending) → poll(成功) → 读用户信息。
func TestLarkUserAuthDeviceFlow(t *testing.T) {
	var polls int
	larkHTTPStub(t, func(r *http.Request) (*http.Response, error) {
		var raw []byte
		if r.Body != nil {
			raw, _ = io.ReadAll(r.Body)
		}
		switch r.URL.Path {
		case "/oauth/v1/device_authorization":
			want := "Basic " + base64.StdEncoding.EncodeToString([]byte("cli_app:sec"))
			if r.Header.Get("Authorization") != want {
				t.Errorf("设备授权 Basic = %q，期望 %q", r.Header.Get("Authorization"), want)
			}
			vals, _ := parseFormBody(raw)
			if vals.Get("client_id") != "cli_app" {
				t.Errorf("client_id = %q", vals.Get("client_id"))
			}
			for _, s := range []string{"im:message", "im:message.send_as_user", "im:resource", "offline_access"} {
				if !strings.Contains(vals.Get("scope"), s) {
					t.Errorf("scope 缺少 %q: %q", s, vals.Get("scope"))
				}
			}
			return larkJSONResponse(200, `{"device_code":"dc-1","user_code":"U-1","verification_uri_complete":"https://accounts.feishu.cn/oauth/device?code=U-1","expires_in":600,"interval":5}`), nil
		case "/oauth/v3/token":
			polls++
			vals, _ := parseFormBody(raw)
			if vals.Get("grant_type") != "urn:ietf:params:oauth:grant-type:device_code" || vals.Get("device_code") != "dc-1" {
				t.Errorf("poll form = %v", vals)
			}
			if vals.Get("client_id") != "cli_app" || vals.Get("client_secret") != "sec" {
				t.Errorf("poll 凭据 = %v", vals)
			}
			if polls == 1 {
				// 等待中是 HTTP 400 + error=authorization_pending。
				return larkJSONResponse(400, `{"error":"authorization_pending","error_description":"waiting"}`), nil
			}
			return larkJSONResponse(200, `{"code":0,"access_token":"u-at","expires_in":7200,"refresh_token":"u-rt","refresh_token_expires_in":604800,"scope":"im:message offline_access","token_type":"Bearer"}`), nil
		case "/open-apis/authen/v1/user_info":
			if r.Header.Get("Authorization") != "Bearer u-at" {
				t.Errorf("user_info Authorization = %q", r.Header.Get("Authorization"))
			}
			return larkJSONResponse(200, `{"code":0,"msg":"ok","data":{"open_id":"ou_1","name":"张三"}}`), nil
		default:
			return larkJSONResponse(404, "not found"), nil
		}
	})

	b := Bot{ID: "b1", Platform: PlatformLark, Label: "助手", AppID: "cli_app", Secret: "sec"}
	id, qr, code, interval, err := StartLarkUserAuth(context.Background(), b)
	if err != nil || id == "" || !strings.Contains(qr, "code=U-1") || code != "U-1" || interval != 5 {
		t.Fatalf("start: id=%q qr=%q code=%q interval=%d err=%v", id, qr, code, interval, err)
	}
	if iv := LarkUserAuthInterval(id); iv != 5 {
		t.Fatalf("interval = %d，期望 5", iv)
	}
	res, err := PollLarkUserAuth(context.Background(), b, id)
	if err != nil || res.Status != "authorization_pending" || res.Done || res.Auth != nil {
		t.Fatalf("第一次 poll = %+v err=%v", res, err)
	}
	res, err = PollLarkUserAuth(context.Background(), b, id)
	if err != nil || res.Status != "SUCCESS" || !res.Done || res.Auth == nil {
		t.Fatalf("第二次 poll = %+v err=%v", res, err)
	}
	a := res.Auth
	if a.AccessToken != "u-at" || a.RefreshToken != "u-rt" || a.OpenID != "ou_1" || a.Name != "张三" || !a.Enabled || a.NeedsReauth {
		t.Fatalf("auth = %+v", a)
	}
	if time.Until(a.ExpiresAt) < time.Hour || time.Until(a.RefreshExpiresAt) < 24*time.Hour {
		t.Fatalf("有效期不对: %+v", a)
	}
	if _, err := PollLarkUserAuth(context.Background(), b, id); err == nil {
		t.Fatal("SUCCESS 之后会话应被清掉")
	}
}

// slow_down 把轮询间隔加 5 秒；access_denied / expired_token 是终态。
func TestLarkUserAuthSlowDownAndTerminalStates(t *testing.T) {
	var step int
	var mu sync.Mutex
	larkHTTPStub(t, func(r *http.Request) (*http.Response, error) {
		var raw []byte
		if r.Body != nil {
			raw, _ = io.ReadAll(r.Body)
		}
		switch r.URL.Path {
		case "/oauth/v1/device_authorization":
			return larkJSONResponse(200, `{"device_code":"dc-1","user_code":"U-1","verification_uri":"https://accounts.feishu.cn/oauth/device","expires_in":60,"interval":5}`), nil
		case "/oauth/v3/token":
			mu.Lock()
			step++
			n := step
			mu.Unlock()
			_ = raw
			switch n {
			case 1:
				return larkJSONResponse(400, `{"error":"slow_down"}`), nil
			case 2:
				return larkJSONResponse(400, `{"error":"access_denied"}`), nil
			default:
				return larkJSONResponse(400, `{"error":"expired_token"}`), nil
			}
		default:
			return larkJSONResponse(404, "not found"), nil
		}
	})
	b := Bot{ID: "b1", Platform: PlatformLark, AppID: "cli_app", Secret: "sec"}
	id, _, _, _, err := StartLarkUserAuth(context.Background(), b)
	if err != nil {
		t.Fatal(err)
	}
	res, err := PollLarkUserAuth(context.Background(), b, id)
	if err != nil || res.Done {
		t.Fatalf("slow_down 应继续等: %+v err=%v", res, err)
	}
	if iv := LarkUserAuthInterval(id); iv != 10 {
		t.Fatalf("slow_down 后间隔 = %d，期望 10", iv)
	}
	res, err = PollLarkUserAuth(context.Background(), b, id)
	if err != nil || res.Status != "FAIL" || !res.Done {
		t.Fatalf("access_denied 应是终态: %+v err=%v", res, err)
	}
	// 另一个会话测 expired_token。
	step = 20
	id2, _, _, _, err := StartLarkUserAuth(context.Background(), b)
	if err != nil {
		t.Fatal(err)
	}
	res, err = PollLarkUserAuth(context.Background(), b, id2)
	if err != nil || res.Status != "EXPIRED" || !res.Done {
		t.Fatalf("expired_token 应是终态: %+v err=%v", res, err)
	}
	// 不属于这条机器人的会话不能拿来轮询。
	id3, _, _, _, err := StartLarkUserAuth(context.Background(), Bot{ID: "b2", Platform: PlatformLark, AppID: "cli_app", Secret: "sec"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := PollLarkUserAuth(context.Background(), b, id3); err == nil {
		t.Fatal("别的机器人的授权会话应当被拒绝")
	}
}

// 刷新：JSON 体、新 token 写回；永久错误要能识别成「需要重新授权」。
func TestLarkUserRefresh(t *testing.T) {
	var seen map[string]string
	larkHTTPStub(t, func(r *http.Request) (*http.Response, error) {
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		seen = body
		if r.URL.Path != "/oauth/v3/token" {
			return larkJSONResponse(404, "not found"), nil
		}
		return larkJSONResponse(200, `{"code":0,"access_token":"u-new","expires_in":7200,"refresh_token":"rt-2","refresh_token_expires_in":604800,"scope":"im:message offline_access"}`), nil
	})
	b := Bot{
		ID: "b1", Platform: PlatformLark, AppID: "cli_app", Secret: "sec",
		LarkUser: LarkUserAuth{
			Enabled: true, OpenID: "ou_1", Name: "张三",
			AccessToken: "u-old", RefreshToken: "rt-1",
			ExpiresAt:        time.Now().Add(time.Minute),
			RefreshExpiresAt: time.Now().Add(24 * time.Hour),
			Scope:            "im:message",
		},
	}
	next, err := larkUserRefreshAuth(context.Background(), b)
	if err != nil {
		t.Fatalf("refresh: %v", err)
	}
	if seen["grant_type"] != "refresh_token" || seen["refresh_token"] != "rt-1" || seen["client_id"] != "cli_app" || seen["client_secret"] != "sec" {
		t.Fatalf("刷新请求体 = %v", seen)
	}
	if next.AccessToken != "u-new" || next.RefreshToken != "rt-2" || !next.Enabled || next.Name != "张三" || next.NeedsReauth {
		t.Fatalf("刷新结果 = %+v", next)
	}
	if time.Until(next.ExpiresAt) < time.Hour || time.Until(next.RefreshExpiresAt) < 24*time.Hour {
		t.Fatalf("刷新后的有效期不对: %+v", next)
	}

	// refresh_token 过期（20037）→ errLarkUserAuthExpired。
	larkHTTPStub(t, func(r *http.Request) (*http.Response, error) {
		return larkJSONResponse(400, `{"code":20037,"msg":"refresh token expired"}`), nil
	})
	if _, err := larkUserRefreshAuth(context.Background(), b); !errors.Is(err, errLarkUserAuthExpired) {
		t.Fatalf("20037 应识别成需要重新授权: %v", err)
	}
	// 没有 refresh_token → 同样是需要重新授权。
	empty := b
	empty.LarkUser.RefreshToken = ""
	if _, err := larkUserRefreshAuth(context.Background(), empty); !errors.Is(err, errLarkUserAuthExpired) {
		t.Fatalf("无 refresh_token 应识别成需要重新授权: %v", err)
	}
}

// Store 的授权生命周期：写入 / 开关 / 刷新写回 / 失效标记 / 清空；Public 不带 token。
func TestLarkUserAuthStoreLifecycle(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "bots.json"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformLark, Label: "飞书助手", AppID: "cli_app", Secret: "sec"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetLarkUserSendEnabled("b1", true); err == nil {
		t.Fatal("没授权时不能打开用户身份发送")
	}
	auth := LarkUserAuth{
		Enabled: true, OpenID: "ou_1", Name: "张三",
		AccessToken: "u-at", RefreshToken: "rt-1", ExpiresAt: time.Now().Add(time.Hour),
		RefreshExpiresAt: time.Now().Add(24 * time.Hour),
	}
	updated, err := s.SetLarkUserAuth("b1", auth)
	if err != nil {
		t.Fatal(err)
	}
	if !updated.LarkUser.Enabled || updated.LarkUser.AccessToken != "u-at" {
		t.Fatalf("写入后 = %+v", updated.LarkUser)
	}
	pub := updated.Public()
	if pub.LarkUser == nil || !pub.LarkUser.Authorized || !pub.LarkUser.Enabled || pub.LarkUser.Name != "张三" {
		t.Fatalf("Public.LarkUser = %+v", pub.LarkUser)
	}
	raw, _ := json.Marshal(pub)
	if strings.Contains(string(raw), "u-at") || strings.Contains(string(raw), "rt-1") {
		t.Fatalf("Public 里泄露了 token: %s", raw)
	}

	// 刷新写回：oldRefresh 匹配才写。
	next := updated.LarkUser
	next.AccessToken = "u-at2"
	next.RefreshToken = "rt-2"
	got, err := s.UpdateLarkUserTokens("b1", "stale-rt", next)
	if err != nil || got.LarkUser.RefreshToken != "rt-1" {
		t.Fatalf("旧 refresh 不该覆盖: %+v err=%v", got.LarkUser, err)
	}
	got, err = s.UpdateLarkUserTokens("b1", "rt-1", next)
	if err != nil || got.LarkUser.RefreshToken != "rt-2" || got.LarkUser.AccessToken != "u-at2" {
		t.Fatalf("刷新写回 = %+v err=%v", got.LarkUser, err)
	}

	// 开关：关掉保留 token，再开回来。
	if _, err := s.SetLarkUserSendEnabled("b1", false); err != nil {
		t.Fatal(err)
	}
	got, _ = s.Get("b1")
	if got.LarkUser.Enabled || got.LarkUser.RefreshToken != "rt-2" {
		t.Fatalf("关闭后 = %+v", got.LarkUser)
	}
	if _, err := s.SetLarkUserSendEnabled("b1", true); err != nil {
		t.Fatalf("重新打开: %v", err)
	}

	// 刷新永久失效：清 token、停用、标记需要重新授权，名字留着。
	got, err = s.MarkLarkUserNeedsReauth("b1", "rt-2")
	if err != nil {
		t.Fatal(err)
	}
	if got.LarkUser.Enabled || !got.LarkUser.NeedsReauth || got.LarkUser.RefreshToken != "" || got.LarkUser.AccessToken != "" || got.LarkUser.Name != "张三" {
		t.Fatalf("标记失效后 = %+v", got.LarkUser)
	}
	if pub := got.Public(); pub.LarkUser == nil || pub.LarkUser.Authorized || !pub.LarkUser.NeedsReauth {
		t.Fatalf("Public.LarkUser = %+v", pub.LarkUser)
	}
	if _, err := s.SetLarkUserSendEnabled("b1", true); err == nil {
		t.Fatal("授权失效后不能直接打开用户身份发送")
	}

	// 重新授权后换绑成另一个飞书应用：旧应用的用户令牌必须清掉。
	got, err = s.SetLarkUserAuth("b1", auth)
	if err != nil {
		t.Fatal(err)
	}
	if got, err = s.SetLarkCredentials("b1", "cli_app", "sec2", LarkDomainFeishu); err != nil || got.LarkUser.AccessToken != "u-at" {
		t.Fatalf("同应用换密钥不该清用户授权: %+v err=%v", got.LarkUser, err)
	}
	if got, err = s.SetLarkCredentials("b1", "cli_other", "sec3", LarkDomainFeishu); err != nil || got.LarkUser != (LarkUserAuth{}) {
		t.Fatalf("换应用后用户授权应清空: %+v err=%v", got.LarkUser, err)
	}
	// 编辑表单里改 AppID 同样要清掉。
	if _, err := s.SetLarkUserAuth("b1", auth); err != nil {
		t.Fatal(err)
	}
	if got, err = s.Update("b1", Bot{Label: "飞书助手", AppID: "cli_third", Enabled: true}); err != nil || got.LarkUser != (LarkUserAuth{}) {
		t.Fatalf("改 AppID 后用户授权应清空: %+v err=%v", got.LarkUser, err)
	}

	// 清空授权。
	got, err = s.SetLarkUserAuth("b1", auth)
	if err != nil {
		t.Fatal(err)
	}
	got, err = s.ClearLarkUserAuth("b1")
	if err != nil || got.LarkUser != (LarkUserAuth{}) {
		t.Fatalf("清空后 = %+v err=%v", got.LarkUser, err)
	}
}

// 开启代发后：回答 / 卡片更新 / 撤回 / 图片上传发送都用 UAT，且直接发到会话不走 reply 路由；
// 审批卡固定用机器人身份；自己发出的 message_id 会被记住（防代发回环）。
func TestLarkUserIdentitySendRouting(t *testing.T) {
	type call struct {
		method string
		path   string
		auth   string
		body   map[string]any
	}
	var calls []call
	larkHTTPStub(t, func(r *http.Request) (*http.Response, error) {
		c := call{method: r.Method, path: r.URL.Path, auth: r.Header.Get("Authorization")}
		if r.Body != nil {
			raw, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(raw, &c.body)
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/open-apis/auth/v3/tenant_access_token/internal"):
			return larkJSONResponse(200, `{"code":0,"msg":"ok","tenant_access_token":"t-1","expire":7200}`), nil
		case strings.Contains(r.URL.Path, "/open-apis/im/v1/"):
			calls = append(calls, c)
			if strings.HasSuffix(r.URL.Path, "/open-apis/im/v1/images") {
				return larkJSONResponse(200, `{"code":0,"msg":"ok","data":{"image_key":"img_k"}}`), nil
			}
			return larkJSONResponse(200, `{"code":0,"msg":"ok","data":{"message_id":"om_out_`+c.method+`"}}`), nil
		default:
			return larkJSONResponse(404, "not found"), nil
		}
	})
	b := Bot{
		ID: "b1", Platform: PlatformLark, Label: "助手", AppID: "cli_app", Secret: "sec",
		LarkUser: LarkUserAuth{
			Enabled: true, AccessToken: "u-at", RefreshToken: "rt-1",
			ExpiresAt: time.Now().Add(time.Hour), RefreshExpiresAt: time.Now().Add(24 * time.Hour),
		},
	}
	target := SendTarget{ChatID: "oc_chat", Kind: "single"}
	a := larkAdapter{}

	// 普通回答（文本兜底 / 富文本第一条就成功）→ create 路由 + UAT，不走 reply。
	id, err := a.Send(context.Background(), b, target, "你好", "om_user")
	if err != nil || id == "" {
		t.Fatalf("Send = %q %v", id, err)
	}
	if len(calls) == 0 {
		t.Fatal("Send 没有发请求")
	}
	if calls[0].auth != "Bearer u-at" || calls[0].path != "/open-apis/im/v1/messages" {
		t.Fatalf("Send 路由/身份 = %+v", calls[0])
	}
	if calls[0].body["receive_id"] != "oc_chat" {
		t.Fatalf("代发消息应直接发到会话: %+v", calls[0].body)
	}
	if !larkOwnEcho(Inbound{MsgID: id}) {
		t.Fatalf("发出的消息 %q 应被记为回环", id)
	}

	// 回答卡片：create + UAT；更新 / 撤回同身份 UAT。
	calls = nil
	if _, err := a.SendReplyCard(context.Background(), b, target, "正文", "om_user"); err != nil {
		t.Fatal(err)
	}
	if err := a.UpdateReplyCard(context.Background(), b, target, "om_card", "新正文"); err != nil {
		t.Fatal(err)
	}
	if err := a.DeleteReplyCard(context.Background(), b, target, "om_card"); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 3 {
		t.Fatalf("卡片请求数 = %d: %+v", len(calls), calls)
	}
	if calls[0].path != "/open-apis/im/v1/messages" || calls[0].auth != "Bearer u-at" || calls[0].body["msg_type"] != "interactive" {
		t.Fatalf("SendReplyCard = %+v", calls[0])
	}
	if calls[1].method != http.MethodPatch || calls[1].auth != "Bearer u-at" {
		t.Fatalf("UpdateReplyCard = %+v", calls[1])
	}
	if calls[2].method != http.MethodDelete || calls[2].auth != "Bearer u-at" {
		t.Fatalf("DeleteReplyCard = %+v", calls[2])
	}

	// 审批 / 提问卡片：固定机器人身份（TAT），照旧走 reply 路由。
	calls = nil
	if _, err := a.SendCard(context.Background(), b, target, Card{Title: "审批", Body: "允许吗"}, "om_user"); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 1 || calls[0].auth != "Bearer t-1" || !strings.HasSuffix(calls[0].path, "/messages/om_user/reply") {
		t.Fatalf("SendCard = %+v", calls)
	}

	// 图片：上传与发送都用 UAT。
	calls = nil
	if _, err := a.SendMedia(context.Background(), b, target, OutboundMedia{Name: "a.png", MediaType: "image/png", Data: []byte("PNG")}, ""); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 2 || calls[0].auth != "Bearer u-at" || calls[0].path != "/open-apis/im/v1/images" || calls[1].auth != "Bearer u-at" || calls[1].body["msg_type"] != "image" {
		t.Fatalf("SendMedia = %+v", calls)
	}
}

// 用户身份上传图片被拒（如缺 im:resource 用户权限）时退回机器人身份把图发出去。
func TestLarkUserMediaUploadFallsBackToBot(t *testing.T) {
	var (
		mu       sync.Mutex
		uploaded []string
		auths    []string
	)
	larkHTTPStub(t, func(r *http.Request) (*http.Response, error) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/open-apis/auth/v3/tenant_access_token/internal"):
			return larkJSONResponse(200, `{"code":0,"msg":"ok","tenant_access_token":"t-1","expire":7200}`), nil
		case strings.HasSuffix(r.URL.Path, "/open-apis/im/v1/images"):
			mu.Lock()
			uploaded = append(uploaded, r.Header.Get("Authorization"))
			mu.Unlock()
			if r.Header.Get("Authorization") == "Bearer u-at" {
				return larkJSONResponse(200, `{"code":230027,"msg":"permission denied"}`), nil
			}
			return larkJSONResponse(200, `{"code":0,"msg":"ok","data":{"image_key":"img_bot"}}`), nil
		case strings.Contains(r.URL.Path, "/open-apis/im/v1/messages"):
			mu.Lock()
			auths = append(auths, r.Header.Get("Authorization"))
			mu.Unlock()
			return larkJSONResponse(200, `{"code":0,"msg":"ok","data":{"message_id":"om_img"}}`), nil
		default:
			return larkJSONResponse(404, "not found"), nil
		}
	})
	b := Bot{
		ID: "b1", Platform: PlatformLark, AppID: "cli_app", Secret: "sec",
		LarkUser: LarkUserAuth{
			Enabled: true, AccessToken: "u-at", RefreshToken: "rt-1",
			ExpiresAt: time.Now().Add(time.Hour), RefreshExpiresAt: time.Now().Add(24 * time.Hour),
		},
	}
	if _, err := (larkAdapter{}).SendMedia(context.Background(), b, SendTarget{ChatID: "oc_chat"}, OutboundMedia{MediaType: "image/png", Data: []byte("PNG")}, ""); err != nil {
		t.Fatalf("SendMedia 应回退成功: %v", err)
	}
	if len(uploaded) != 2 || uploaded[0] != "Bearer u-at" || uploaded[1] != "Bearer t-1" {
		t.Fatalf("上传身份 = %v", uploaded)
	}
	if len(auths) != 1 || auths[0] != "Bearer t-1" {
		t.Fatalf("发送身份 = %v", auths)
	}
}

// Supervisor 在令牌临近过期时刷新并写回 store；刷新失败改成机器人身份发送。
func TestSupervisorRefreshesLarkUserToken(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "bots.json"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformLark, Label: "助手", AppID: "cli_app", Secret: "sec",
		LarkUser: LarkUserAuth{
			Enabled: true, OpenID: "ou_1", Name: "张三",
			AccessToken: "u-old", RefreshToken: "rt-1",
			ExpiresAt:        time.Now().Add(time.Minute),
			RefreshExpiresAt: time.Now().Add(24 * time.Hour),
		},
	}); err != nil {
		t.Fatal(err)
	}
	sup := NewSupervisor(s, nil, "", nil)
	larkHTTPStub(t, func(r *http.Request) (*http.Response, error) {
		if r.URL.Path == "/oauth/v3/token" {
			return larkJSONResponse(200, `{"code":0,"access_token":"u-new","expires_in":7200,"refresh_token":"rt-2","refresh_token_expires_in":604800}`), nil
		}
		return larkJSONResponse(404, "not found"), nil
	})
	b, _ := s.Get("b1")
	got := sup.refreshLarkUser(context.Background(), b)
	if got.LarkUser.AccessToken != "u-new" || got.LarkUser.RefreshToken != "rt-2" {
		t.Fatalf("刷新后的 bot = %+v", got.LarkUser)
	}
	stored, _ := s.Get("b1")
	if stored.LarkUser.AccessToken != "u-new" || stored.LarkUser.RefreshToken != "rt-2" {
		t.Fatalf("刷新结果没写回 store: %+v", stored.LarkUser)
	}

	// 刷新永久失败：标记需要重新授权，本次回落机器人身份。
	stored.LarkUser.AccessToken = "u-expired"
	stored.LarkUser.ExpiresAt = time.Now().Add(-time.Minute)
	stored.LarkUser.RefreshToken = "rt-2"
	s.mu.Lock()
	s.cfg.Bots[0].LarkUser = stored.LarkUser
	_ = s.saveLocked()
	s.mu.Unlock()
	larkHTTPStub(t, func(r *http.Request) (*http.Response, error) {
		return larkJSONResponse(400, `{"code":20037,"msg":"refresh token expired"}`), nil
	})
	got = sup.refreshLarkUser(context.Background(), stored)
	if larkUserSendUsable(got) {
		t.Fatalf("刷新失效后不应继续代发: %+v", got.LarkUser)
	}
	stored, _ = s.Get("b1")
	if !stored.LarkUser.NeedsReauth || stored.LarkUser.Enabled || stored.LarkUser.RefreshToken != "" {
		t.Fatalf("store 应标记需要重新授权: %+v", stored.LarkUser)
	}
}
