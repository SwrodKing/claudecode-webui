package gateway

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"ccweb/backend/internal/bot"
)

// 飞书用户身份授权（智能体代发）的 HTTP 接口：开关 / 清空 / 凭据校验与 token 不回传。
func TestLarkUserAuthAPI(t *testing.T) {
	f := newBotServer(t)
	rec := f.do(t, http.MethodPost, "/api/bots", map[string]any{
		"platform": "lark", "label": "飞书助手", "app_id": "cli_app", "secret": "TOP-SECRET", "domain": "feishu", "enabled": false,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("创建机器人: %d %s", rec.Code, rec.Body.String())
	}
	var created bot.PublicBot
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.LarkUser == nil || created.LarkUser.Authorized || created.LarkUser.Enabled {
		t.Fatalf("新机器人 lark_user = %+v", created.LarkUser)
	}

	// 未授权时不能打开代发开关。
	rec = f.do(t, http.MethodPatch, "/api/bots/lark/user-auth?bot_id="+created.ID, map[string]any{"enabled": true})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("未授权开启应 400: %d %s", rec.Code, rec.Body.String())
	}
	// 不存在的机器人。
	if rec := f.do(t, http.MethodPatch, "/api/bots/lark/user-auth?bot_id=nope", map[string]any{"enabled": false}); rec.Code != http.StatusNotFound {
		t.Fatalf("不存在应 404: %d", rec.Code)
	}
	// 缺 bot_id。
	if rec := f.do(t, http.MethodPost, "/api/bots/lark/user-auth", nil); rec.Code != http.StatusBadRequest {
		t.Fatalf("缺 bot_id 应 400: %d", rec.Code)
	}
	// 未知授权会话。
	if rec := f.do(t, http.MethodGet, "/api/bots/lark/user-auth?session_id=nope&bot_id="+created.ID, nil); rec.Code != http.StatusBadGateway {
		t.Fatalf("未知会话应 502: %d %s", rec.Code, rec.Body.String())
	}

	// 直接写入一份已授权凭据（等价于设备流成功落盘），再走开关接口。
	auth := bot.LarkUserAuth{
		OpenID: "ou_1", Name: "张三", AccessToken: "UAT-SECRET", RefreshToken: "RT-SECRET",
		ExpiresAt: time.Now().Add(time.Hour), RefreshExpiresAt: time.Now().Add(24 * time.Hour),
	}
	if _, err := f.srv.d.Bots.SetLarkUserAuth(created.ID, auth); err != nil {
		t.Fatal(err)
	}
	// 列表里能看到授权状态与用户名，但**任何响应都不能出现 token**。
	rec = f.do(t, http.MethodGet, "/api/bots", nil)
	body := rec.Body.String()
	if rec.Code != http.StatusOK || strings.Contains(body, "UAT-SECRET") || strings.Contains(body, "RT-SECRET") {
		t.Fatalf("列表泄漏 token 或失败: %d %s", rec.Code, body)
	}
	var list struct {
		Bots []bot.PublicBot `json:"bots"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Bots) != 1 || list.Bots[0].LarkUser == nil || !list.Bots[0].LarkUser.Authorized || !list.Bots[0].LarkUser.Enabled || list.Bots[0].LarkUser.Name != "张三" {
		t.Fatalf("列表 lark_user = %+v", list.Bots)
	}

	// 关闭 / 打开：token 保留，状态跟着变。
	rec = f.do(t, http.MethodPatch, "/api/bots/lark/user-auth?bot_id="+created.ID, map[string]any{"enabled": false})
	if rec.Code != http.StatusOK {
		t.Fatalf("关闭代发: %d %s", rec.Code, rec.Body.String())
	}
	var toggled bot.PublicBot
	_ = json.Unmarshal(rec.Body.Bytes(), &toggled)
	if toggled.LarkUser == nil || !toggled.LarkUser.Authorized || toggled.LarkUser.Enabled {
		t.Fatalf("关闭后 = %+v", toggled.LarkUser)
	}
	if rec := f.do(t, http.MethodPatch, "/api/bots/lark/user-auth?bot_id="+created.ID, map[string]any{"enabled": true}); rec.Code != http.StatusOK {
		t.Fatalf("打开代发: %d %s", rec.Code, rec.Body.String())
	}

	// 取消授权：清掉 token（store 里也没了）。
	rec = f.do(t, http.MethodDelete, "/api/bots/lark/user-auth?bot_id="+created.ID, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("取消授权: %d %s", rec.Code, rec.Body.String())
	}
	var cleared bot.PublicBot
	_ = json.Unmarshal(rec.Body.Bytes(), &cleared)
	if cleared.LarkUser == nil || cleared.LarkUser.Authorized {
		t.Fatalf("取消授权后 = %+v", cleared.LarkUser)
	}
	stored, _ := f.srv.d.Bots.Get(created.ID)
	if stored.LarkUser.AccessToken != "" || stored.LarkUser.RefreshToken != "" {
		t.Fatalf("store 里还留着 token: %+v", stored.LarkUser)
	}
}
