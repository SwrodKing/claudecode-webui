package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"testing"

	"ccweb/backend/internal/bot"
)

// 微信的扫码登录接口：参数校验与「没有这个登录会话」的报错要能落到对应的状态码。
func TestWeixinLoginEndpointValidation(t *testing.T) {
	f := newBotServer(t)

	// 缺 session_id。
	rec := f.do(t, http.MethodGet, "/api/bots/weixin/login", nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("缺 session_id code = %d %s", rec.Code, rec.Body.String())
	}

	// 不存在的登录会话：502 + 一句能看懂的报错（不是 500）。
	rec = f.do(t, http.MethodGet, "/api/bots/weixin/login?session_id=nope&bot_id=x", nil)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("不存在的会话 code = %d %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if body.Error == "" {
		t.Fatalf("报错为空: %s", rec.Body.String())
	}
}

// 平台清单里要有 weixin，并且微信机器人可以「不带任何凭据」新建（扫码之后才有）。
func TestWeixinPlatformListedAndCreatable(t *testing.T) {
	f := newBotServer(t)

	rec := f.do(t, http.MethodGet, "/api/bots", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("列表: %d", rec.Code)
	}
	var list struct {
		Platforms []string `json:"platforms"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &list)
	if !hasAllPlatforms(list.Platforms, bot.PlatformWeixin) {
		t.Fatalf("平台清单缺 weixin: %v", list.Platforms)
	}

	// 新建微信机器人：只有名称 + 默认设置，没有 AppID / Secret。
	rec = f.do(t, http.MethodPost, "/api/bots", map[string]any{
		"platform": "weixin", "label": "微信", "enabled": false,
		"defaults": map[string]any{"workspace": f.root, "permission_mode": "readOnly"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("新建微信机器人: %d %s", rec.Code, rec.Body.String())
	}
	var created bot.PublicBot
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.Platform != "weixin" || created.AppID != "" || created.SecretSet {
		t.Fatalf("新建结果 = %+v", created)
	}
	// 没有卡片能力（微信只能文本提醒）。
	if created.SupportsActions {
		t.Fatal("微信不该报告支持卡片按钮")
	}
	// 编辑：不带凭据字段也能保存（凭据留空 = 不改）。
	rec = f.do(t, http.MethodPatch, "/api/bots?id="+created.ID, map[string]any{
		"label": "微信2", "enabled": false,
		"defaults": map[string]any{"workspace": f.root},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("编辑微信机器人: %d %s", rec.Code, rec.Body.String())
	}
	got, _ := f.srv.d.Bots.Get(created.ID)
	if got.Label != "微信2" || got.Defaults.Workspace != f.root {
		t.Fatalf("编辑后 = %+v", got)
	}
}

// 扫码登录写回凭据之后：AppID 是 ilink_bot_id，Secret 是 bot_token，且绝不出现在响应里。
func TestWeixinCredentialsNeverExposed(t *testing.T) {
	f := newBotServer(t)
	rec := f.do(t, http.MethodPost, "/api/bots", map[string]any{
		"platform": "weixin", "label": "微信", "enabled": false,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("新建: %d %s", rec.Code, rec.Body.String())
	}
	var created bot.PublicBot
	_ = json.Unmarshal(rec.Body.Bytes(), &created)

	if _, err := f.srv.d.Bots.SetWeixinCredentials(created.ID, "bot@im.bot", "SUPER-SECRET-TOKEN"); err != nil {
		t.Fatalf("写回凭据: %v", err)
	}
	rec = f.do(t, http.MethodGet, "/api/bots", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("列表: %d", rec.Code)
	}
	if bytes.Contains(rec.Body.Bytes(), []byte("SUPER-SECRET-TOKEN")) {
		t.Fatal("响应里出现了明文 bot_token")
	}
	var list struct {
		Bots []bot.PublicBot `json:"bots"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &list)
	if len(list.Bots) != 1 || list.Bots[0].AppID != "bot@im.bot" || !list.Bots[0].SecretSet {
		t.Fatalf("列表 = %+v", list.Bots)
	}
}

// QQ 扫码绑定接口：参数校验与「没有这个绑定会话」的报错。
func TestQQBindEndpointValidation(t *testing.T) {
	f := newBotServer(t)
	rec := f.do(t, http.MethodGet, "/api/bots/qq/bind", nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("缺 session_id code = %d %s", rec.Code, rec.Body.String())
	}
	rec = f.do(t, http.MethodGet, "/api/bots/qq/bind?session_id=nope&bot_id=x", nil)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("不存在的会话 code = %d %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if body.Error == "" {
		t.Fatalf("报错为空: %s", rec.Body.String())
	}
}

// QQ 扫码拿到的 client_secret 也绝不回传浏览器（与手工填的密钥同一条规矩）。
func TestQQCredentialsNeverExposed(t *testing.T) {
	f := newBotServer(t)
	rec := f.do(t, http.MethodPost, "/api/bots", map[string]any{
		"platform": "qq", "label": "QQ", "app_id": "102", "secret": "old", "enabled": false,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("新建: %d %s", rec.Code, rec.Body.String())
	}
	var created bot.PublicBot
	_ = json.Unmarshal(rec.Body.Bytes(), &created)
	if _, err := f.srv.d.Bots.SetQQCredentials(created.ID, "102999", "SCANNED-CLIENT-SECRET"); err != nil {
		t.Fatalf("写回凭据: %v", err)
	}
	rec = f.do(t, http.MethodGet, "/api/bots", nil)
	if bytes.Contains(rec.Body.Bytes(), []byte("SCANNED-CLIENT-SECRET")) {
		t.Fatal("响应里出现了明文 client_secret")
	}
}

// 钉钉 / 飞书扫码授权接口：参数校验与「没有这个会话」的报错。
func TestDeviceBindEndpointValidation(t *testing.T) {
	f := newBotServer(t)
	for _, path := range []string{"/api/bots/dingtalk/bind", "/api/bots/lark/bind"} {
		rec := f.do(t, http.MethodGet, path, nil)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s 缺 session_id code = %d %s", path, rec.Code, rec.Body.String())
		}
		rec = f.do(t, http.MethodGet, path+"?session_id=nope&bot_id=x", nil)
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("%s 不存在的会话 code = %d %s", path, rec.Code, rec.Body.String())
		}
	}
}

// 钉钉 / 飞书扫码拿到的 client_secret 也绝不回传浏览器。
func TestDeviceBindCredentialsNeverExposed(t *testing.T) {
	f := newBotServer(t)
	rec := f.do(t, http.MethodPost, "/api/bots", map[string]any{
		"platform": "lark", "label": "飞书", "app_id": "cli_old", "secret": "old", "enabled": false,
		"domain": "feishu",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("新建: %d %s", rec.Code, rec.Body.String())
	}
	var created bot.PublicBot
	_ = json.Unmarshal(rec.Body.Bytes(), &created)
	if _, err := f.srv.d.Bots.SetLarkCredentials(created.ID, "cli_new", "LARK-SCANNED-SECRET", bot.LarkDomainLark); err != nil {
		t.Fatalf("写回凭据: %v", err)
	}
	rec = f.do(t, http.MethodGet, "/api/bots", nil)
	if bytes.Contains(rec.Body.Bytes(), []byte("LARK-SCANNED-SECRET")) {
		t.Fatal("响应里出现了明文 client_secret")
	}
	var list struct {
		Bots []bot.PublicBot `json:"bots"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &list)
	if len(list.Bots) != 1 || list.Bots[0].Domain != "lark" || !list.Bots[0].SecretSet {
		t.Fatalf("列表 = %+v", list.Bots)
	}
}
