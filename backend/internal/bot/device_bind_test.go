package bot

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
)

// 钉钉设备流：init → begin → poll(WAITING) → poll(SUCCESS)，凭据要能拿到。
func TestDingtalkBindFlow(t *testing.T) {
	orig := dingtalkRegHost
	defer func() { dingtalkRegHost = orig }()

	var polls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var req map[string]any
		_ = json.Unmarshal(body, &req)
		switch r.URL.Path {
		case "/app/registration/init":
			if req["source"] != dingtalkRegSource {
				t.Errorf("source = %v，期望 %q", req["source"], dingtalkRegSource)
			}
			_, _ = w.Write([]byte(`{"errcode":0,"errmsg":"ok","nonce":"nonce-1","expires_in":300}`))
		case "/app/registration/begin":
			if req["nonce"] != "nonce-1" {
				t.Errorf("begin 没带 nonce: %v", req)
			}
			_, _ = w.Write([]byte(`{"errcode":0,"errmsg":"ok","device_code":"dc-1","verification_uri_complete":"https://open-dev.dingtalk.com/openapp/registration/openClaw?user_code=ABCD","expires_in":7200,"interval":2}`))
		case "/app/registration/poll":
			if req["device_code"] != "dc-1" {
				t.Errorf("poll 的 device_code = %v", req["device_code"])
			}
			if polls.Add(1) == 1 {
				_, _ = w.Write([]byte(`{"errcode":0,"errmsg":"ok","status":"WAITING"}`))
				return
			}
			_, _ = w.Write([]byte(`{"errcode":0,"errmsg":"ok","status":"SUCCESS","client_id":"ding-client-id","client_secret":"ding-client-secret"}`))
		}
	}))
	defer srv.Close()
	dingtalkRegHost = srv.URL

	id, qr, err := StartDingtalkBind(context.Background())
	if err != nil || id == "" || !strings.Contains(qr, "user_code=ABCD") {
		t.Fatalf("start: id=%q qr=%q err=%v", id, qr, err)
	}
	if iv := DingtalkBindInterval(id); iv != 2 {
		t.Fatalf("interval = %d，期望 2", iv)
	}

	res, err := PollDingtalkBind(context.Background(), id)
	if err != nil || res.Status != "WAITING" || res.Done {
		t.Fatalf("第一次 poll = %+v err=%v", res, err)
	}
	res, err = PollDingtalkBind(context.Background(), id)
	if err != nil || res.Status != "SUCCESS" || !res.Done {
		t.Fatalf("第二次 poll = %+v err=%v", res, err)
	}
	if res.AppID != "ding-client-id" || res.AppSecret != "ding-client-secret" {
		t.Fatalf("凭据 = %+v", res)
	}
	// 会话用掉就没了。
	if _, err := PollDingtalkBind(context.Background(), id); err == nil {
		t.Fatal("SUCCESS 之后会话应被清掉")
	}
}

// FAIL / EXPIRED 都是终态（Done），并带上原因。
func TestDingtalkBindTerminalStates(t *testing.T) {
	orig := dingtalkRegHost
	defer func() { dingtalkRegHost = orig }()

	for _, status := range []string{"FAIL", "EXPIRED"} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/app/registration/init":
				_, _ = w.Write([]byte(`{"errcode":0,"nonce":"n"}`))
			case "/app/registration/begin":
				_, _ = w.Write([]byte(`{"errcode":0,"device_code":"dc","verification_uri_complete":"https://x","expires_in":60,"interval":2}`))
			default:
				_, _ = w.Write([]byte(`{"errcode":0,"status":"` + status + `","fail_reason":"用户拒绝了"}`))
			}
		}))
		dingtalkRegHost = srv.URL
		id, _, err := StartDingtalkBind(context.Background())
		if err != nil {
			srv.Close()
			t.Fatal(err)
		}
		res, err := PollDingtalkBind(context.Background(), id)
		if err != nil || res.Status != status || !res.Done {
			srv.Close()
			t.Fatalf("%s 应是终态: %+v err=%v", status, res, err)
		}
		srv.Close()
	}
}

// errcode 非 0 要报错（平台拒绝）。
func TestDingtalkBindPlatformError(t *testing.T) {
	orig := dingtalkRegHost
	defer func() { dingtalkRegHost = orig }()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"errcode":40001,"errmsg":"无权限"}`))
	}))
	defer srv.Close()
	dingtalkRegHost = srv.URL
	if _, _, err := StartDingtalkBind(context.Background()); err == nil || !strings.Contains(err.Error(), "无权限") {
		t.Fatalf("平台报错应原样带出: %v", err)
	}
}

// 飞书设备流（RFC 8628）：begin → poll(authorization_pending) → poll(SUCCESS)。
//
// **注意「等待中」是 HTTP 400 + error=authorization_pending**（实测），不能按状态码判失败。
func TestLarkBindFlow(t *testing.T) {
	orig, origLark := larkRegAccountsBase, larkRegLarkAccountsBase
	defer func() { larkRegAccountsBase, larkRegLarkAccountsBase = orig, origLark }()

	var polls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		vals, _ := parseFormBody(raw)
		switch vals.Get("action") {
		case "begin":
			if vals.Get("archetype") != larkRegArchetype {
				t.Errorf("archetype = %q", vals.Get("archetype"))
			}
			if vals.Get("auth_method") != "client_secret" {
				t.Errorf("auth_method = %q", vals.Get("auth_method"))
			}
			_, _ = w.Write([]byte(`{"device_code":"dc-1","user_code":"ABCD-EFGH","verification_uri_complete":"https://open.feishu.cn/page/launcher?user_code=ABCD-EFGH","expires_in":3600,"interval":5}`))
		case "poll":
			if vals.Get("device_code") != "dc-1" {
				t.Errorf("device_code = %q", vals.Get("device_code"))
			}
			if polls.Add(1) == 1 {
				// 等待中：HTTP 400 + error 字段（实测形状）。
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"error":"authorization_pending","error_description":"","code":20094}`))
				return
			}
			_, _ = w.Write([]byte(`{"client_id":"cli_xxx","client_secret":"lark-secret","user_info":{"open_id":"ou_x","tenant_brand":"feishu"}}`))
		}
	}))
	defer srv.Close()
	larkRegAccountsBase = srv.URL
	larkRegLarkAccountsBase = srv.URL

	id, qr, err := StartLarkBind(context.Background(), LarkDomainFeishu, "运维助手")
	if err != nil || id == "" || !strings.Contains(qr, "user_code=ABCD-EFGH") {
		t.Fatalf("start: id=%q qr=%q err=%v", id, qr, err)
	}
	if iv := LarkBindInterval(id); iv != 5 {
		t.Fatalf("interval = %d，期望 5", iv)
	}

	res, err := PollLarkBind(context.Background(), id)
	if err != nil || res.Status != "authorization_pending" || res.Done {
		t.Fatalf("第一次 poll = %+v err=%v", res, err)
	}
	res, err = PollLarkBind(context.Background(), id)
	if err != nil || res.Status != "SUCCESS" || !res.Done {
		t.Fatalf("第二次 poll = %+v err=%v", res, err)
	}
	if res.AppID != "cli_xxx" || res.AppSecret != "lark-secret" || res.Domain != LarkDomainFeishu {
		t.Fatalf("结果 = %+v", res)
	}
	if _, err := PollLarkBind(context.Background(), id); err == nil {
		t.Fatal("SUCCESS 之后会话应被清掉")
	}
}

// slow_down 把轮询间隔加长；access_denied / expired_token 是终态。
func TestLarkBindSlowDownAndTerminalStates(t *testing.T) {
	orig, origLark := larkRegAccountsBase, larkRegLarkAccountsBase
	defer func() { larkRegAccountsBase, larkRegLarkAccountsBase = orig, origLark }()

	var action atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		vals, _ := parseFormBody(raw)
		if vals.Get("action") == "begin" {
			_, _ = w.Write([]byte(`{"device_code":"dc-1","verification_uri_complete":"https://x","expires_in":3600,"interval":5}`))
			return
		}
		switch action.Add(1) {
		case 1:
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"slow_down"}`))
		case 2:
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"access_denied"}`))
		}
	}))
	defer srv.Close()
	larkRegAccountsBase = srv.URL
	larkRegLarkAccountsBase = srv.URL

	id, _, err := StartLarkBind(context.Background(), LarkDomainFeishu, "")
	if err != nil {
		t.Fatal(err)
	}
	res, err := PollLarkBind(context.Background(), id)
	if err != nil || res.Done {
		t.Fatalf("slow_down 应继续等: %+v err=%v", res, err)
	}
	if iv := LarkBindInterval(id); iv != 10 {
		t.Fatalf("slow_down 后间隔 = %d，期望 10（5+5）", iv)
	}
	res, err = PollLarkBind(context.Background(), id)
	if err != nil || res.Status != "FAIL" || !res.Done {
		t.Fatalf("access_denied 应是终态: %+v err=%v", res, err)
	}
}

// 国际版（tenant_brand=lark 且 secret 为空）：切到 larksuite 账号域再 poll 一次拿 secret。
func TestLarkBindLarkTenantFetchesSecretFromLarkDomain(t *testing.T) {
	orig, origLark := larkRegAccountsBase, larkRegLarkAccountsBase
	defer func() { larkRegAccountsBase, larkRegLarkAccountsBase = orig, origLark }()

	var larkPolls atomic.Int32
	feishu := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		vals, _ := parseFormBody(raw)
		if vals.Get("action") == "begin" {
			_, _ = w.Write([]byte(`{"device_code":"dc-1","verification_uri_complete":"https://x","expires_in":3600,"interval":5}`))
			return
		}
		// 国际版：给了 client_id 但 secret 为空。
		_, _ = w.Write([]byte(`{"client_id":"cli_lark","client_secret":"","user_info":{"open_id":"ou_x","tenant_brand":"lark"}}`))
	}))
	defer feishu.Close()
	larksuite := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		larkPolls.Add(1)
		_, _ = w.Write([]byte(`{"client_id":"cli_lark","client_secret":"lark-secret-from-larksuite"}`))
	}))
	defer larksuite.Close()
	larkRegAccountsBase = feishu.URL
	larkRegLarkAccountsBase = larksuite.URL

	id, _, err := StartLarkBind(context.Background(), LarkDomainFeishu, "")
	if err != nil {
		t.Fatal(err)
	}
	res, err := PollLarkBind(context.Background(), id)
	if err != nil || res.Status != "SUCCESS" {
		t.Fatalf("poll = %+v err=%v", res, err)
	}
	if res.Domain != LarkDomainLark {
		t.Fatalf("domain = %q，期望 lark", res.Domain)
	}
	if res.AppSecret != "lark-secret-from-larksuite" {
		t.Fatalf("secret = %q", res.AppSecret)
	}
	if larkPolls.Load() != 1 {
		t.Fatalf("应切到 larksuite 再 poll 一次: %d", larkPolls.Load())
	}
}

// 扫码拿到的凭据写回：钉钉 / 飞书（飞书还带域名）。
func TestDeviceBindSetCredentials(t *testing.T) {
	s, _ := Open(t.TempDir() + "/bots.json")
	if _, err := s.Add(Bot{ID: "d1", Platform: PlatformDingtalk, Label: "钉钉", AppID: "old", Secret: "old"}); err != nil {
		t.Fatal(err)
	}
	got, err := s.SetDingtalkCredentials("d1", "ding-client", "ding-secret")
	if err != nil || got.AppID != "ding-client" || got.Secret != "ding-secret" {
		t.Fatalf("钉钉写回 = %+v err=%v", got, err)
	}
	// 平台不匹配要拒绝。
	if _, err := s.SetLarkCredentials("d1", "cli_x", "s", LarkDomainFeishu); err == nil {
		t.Fatal("钉钉机器人不能写飞书凭据")
	}

	if _, err := s.Add(Bot{ID: "l1", Platform: PlatformLark, Label: "飞书", AppID: "old", Secret: "old", Domain: LarkDomainFeishu}); err != nil {
		t.Fatal(err)
	}
	got, err = s.SetLarkCredentials("l1", "cli_new", "lark-secret", LarkDomainLark)
	if err != nil || got.AppID != "cli_new" || got.Secret != "lark-secret" || got.Domain != LarkDomainLark {
		t.Fatalf("飞书写回 = %+v err=%v", got, err)
	}
	// 重复的 AppID 要拒绝。
	if _, err := s.Add(Bot{ID: "l2", Platform: PlatformLark, Label: "飞书2", AppID: "cli_other", Secret: "s", Domain: LarkDomainFeishu}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetLarkCredentials("l2", "cli_new", "s", LarkDomainFeishu); err == nil {
		t.Fatal("重复 AppID 应拒绝")
	}
}

// parseFormBody 把 form 编码的 body 解成 url.Values（测试用）。
func parseFormBody(raw []byte) (url.Values, error) {
	return url.ParseQuery(string(raw))
}

// 有扫码绑定的平台（钉钉 / QQ / 飞书 / 微信）都允许先空着凭据保存，之后扫码回填。
// Telegram 没有扫码，仍然必须填 Bot Token。
func TestEmptyCredentialsAllowedForScanPlatforms(t *testing.T) {
	s, _ := Open(t.TempDir() + "/bots.json")
	for _, p := range []string{PlatformDingtalk, PlatformQQ, PlatformLark, PlatformWeixin} {
		if _, err := s.Add(Bot{ID: "b-" + p, Platform: p, Label: p}); err != nil {
			t.Fatalf("%s 应该能空凭据保存: %v", p, err)
		}
	}
	if _, err := s.Add(Bot{ID: "tg", Platform: PlatformTelegram, Label: "TG"}); err == nil {
		t.Fatal("Telegram 没有扫码，空凭据应被拒")
	}
	// 两条空凭据的钉钉机器人不能互相撞「AppID 重复」。
	if _, err := s.Add(Bot{ID: "d2", Platform: PlatformDingtalk, Label: "钉钉2"}); err != nil {
		t.Fatalf("第二条空凭据钉钉机器人: %v", err)
	}
}

// 空凭据的机器人在编辑时留空凭据框 = 不改（不会把已存的凭据清掉，也不会报错）。
func TestUpdateKeepsCredentialsWhenBlankForAllPlatforms(t *testing.T) {
	s, _ := Open(t.TempDir() + "/bots.json")
	for _, p := range []string{PlatformDingtalk, PlatformQQ, PlatformLark, PlatformWeixin} {
		id := "b-" + p
		if _, err := s.Add(Bot{ID: id, Platform: p, Label: p, AppID: "app-1", Secret: "sec-1"}); err != nil {
			t.Fatal(err)
		}
		up, err := s.Update(id, Bot{Label: "改名"})
		if err != nil {
			t.Fatalf("%s 编辑: %v", p, err)
		}
		if up.AppID != "app-1" || up.Secret != "sec-1" {
			t.Fatalf("%s 的凭据被清掉了: %+v", p, up)
		}
		if up.Label != "改名" {
			t.Fatalf("%s 名称没改: %q", p, up.Label)
		}
	}
}

// 空凭据时三个适配器的 Run 都要返回 ErrAuth（supervisor 不再重连），
// 而不是拿空 appId 去请求平台被拒后反复重试。
func TestEmptyCredentialsRunReturnsErrAuth(t *testing.T) {
	b := Bot{ID: "b1", Platform: PlatformDingtalk, Label: "x"}
	if err := (dingtalkAdapter{}).Run(context.Background(), b, func(Inbound) {}, func(string, string) {}); !isFatalAuth(err) {
		t.Fatalf("钉钉空凭据应返回 ErrAuth: %v", err)
	}
	if err := (qqAdapter{}).Run(context.Background(), b, func(Inbound) {}, func(string, string) {}); !isFatalAuth(err) {
		t.Fatalf("QQ 空凭据应返回 ErrAuth: %v", err)
	}
	if err := (larkAdapter{}).Run(context.Background(), b, func(Inbound) {}, func(string, string) {}); !isFatalAuth(err) {
		t.Fatalf("飞书空凭据应返回 ErrAuth: %v", err)
	}
	if err := (ilinkAdapter{}).Run(context.Background(), b, func(Inbound) {}, func(string, string) {}); !isFatalAuth(err) {
		t.Fatalf("微信空凭据应返回 ErrAuth: %v", err)
	}
	// 报错要能让人知道下一步做什么（不是一句「失败」）。
	if err := (dingtalkAdapter{}).Run(context.Background(), b, func(Inbound) {}, func(string, string) {}); !strings.Contains(err.Error(), "扫码绑定") {
		t.Fatalf("报错应提示去扫码: %v", err)
	}
}

// 空凭据的报错要是一句「怎么办」：不叠「平台拒绝了这份凭据」那层前缀
// （平台根本没拒，是我们还没拿到凭据），且仍要能 errors.Is 出 ErrAuth。
func TestNoCredentialsErrorMessage(t *testing.T) {
	msg := noCredentials(PlatformDingtalk).Error()
	if strings.Contains(msg, "平台拒绝") {
		t.Fatalf("空凭据不该说「平台拒绝了这份凭据」: %q", msg)
	}
	if !strings.Contains(msg, "扫码绑定") {
		t.Fatalf("报错应直接说怎么办: %q", msg)
	}
	if !errors.Is(noCredentials(PlatformDingtalk), ErrAuth) {
		t.Fatal("空凭据错误仍要 Unwrap 到 ErrAuth")
	}
	if m := noCredentials(PlatformWeixin).Error(); !strings.Contains(m, "扫码登录") {
		t.Fatalf("微信的文案应指向「扫码登录」: %q", m)
	}
	if m := noCredentials(PlatformTelegram).Error(); !strings.Contains(m, "Bot Token") {
		t.Fatalf("Telegram 的文案应指向「Bot Token」: %q", m)
	}
}

// 扫码创建页要预填机器人名称（name）并附带用户身份权限（addons，gzip+base64url）。
func TestLarkBindPrefillsNameAndUserScopes(t *testing.T) {
	orig, origLark := larkRegAccountsBase, larkRegLarkAccountsBase
	defer func() { larkRegAccountsBase, larkRegLarkAccountsBase = orig, origLark }()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		vals, _ := parseFormBody(raw)
		if vals.Get("action") == "begin" {
			_, _ = w.Write([]byte(`{"device_code":"dc-1","user_code":"ABCD","verification_uri_complete":"https://open.feishu.cn/page/launcher?user_code=ABCD&from=sdk","expires_in":3600,"interval":5}`))
		}
	}))
	defer srv.Close()
	larkRegAccountsBase = srv.URL
	larkRegLarkAccountsBase = srv.URL

	_, qr, err := StartLarkBind(context.Background(), LarkDomainFeishu, "运维助手")
	if err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(qr)
	if err != nil {
		t.Fatal(err)
	}
	q := u.Query()
	if q.Get("name") != "运维助手" {
		t.Fatalf("name = %q", q.Get("name"))
	}
	if q.Get("user_code") != "ABCD" || q.Get("from") != "sdk" {
		t.Fatalf("原有参数丢了: %q", q.Encode())
	}
	enc := q.Get("addons")
	raw, err := base64.RawURLEncoding.DecodeString(enc)
	if err != nil {
		t.Fatalf("addons 不是无填充 base64url: %v", err)
	}
	zr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("addons 不是 gzip: %v", err)
	}
	var addons struct {
		Scopes struct {
			Tenant []string `json:"tenant"`
			User   []string `json:"user"`
		} `json:"scopes"`
	}
	if err := json.NewDecoder(zr).Decode(&addons); err != nil {
		t.Fatalf("addons JSON: %v", err)
	}
	_ = zr.Close()
	got := strings.Join(addons.Scopes.User, " ")
	for _, want := range []string{"im:message", "im:message.send_as_user", "im:resource", "offline_access"} {
		if !strings.Contains(got, want) {
			t.Fatalf("addons 缺少用户权限 %q: %q", want, got)
		}
	}
	if tenant := strings.Join(addons.Scopes.Tenant, " "); !strings.Contains(tenant, "im:message.reactions:write_only") {
		t.Fatalf("addons 缺租户权限 im:message.reactions:write_only: %q", tenant)
	}
	// 空名称不传 name 参数（页面用默认名）。
	_, qr2, err := StartLarkBind(context.Background(), LarkDomainFeishu, "  ")
	if err != nil {
		t.Fatal(err)
	}
	u2, _ := url.Parse(qr2)
	if u2.Query().Has("name") {
		t.Fatalf("空名称不该带 name: %q", qr2)
	}
}
