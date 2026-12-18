package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/bot"
	"ccweb/backend/internal/conversation"
)

func TestBotsAccessControlCRUD(t *testing.T) {
	f := newBotServer(t)
	rec := f.do(t, http.MethodPost, "/api/bots", map[string]any{
		"platform": "qq", "label": "QQ", "app_id": "app", "secret": "s", "enabled": false,
		"access": map[string]any{
			"mode":          "allowlist",
			"allowed_users": []string{" u1 ", "u1", ""},
			"allowed_chats": []string{"g1"},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("新增: %d %s", rec.Code, rec.Body.String())
	}
	var created bot.PublicBot
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.Access.Mode != "allowlist" || len(created.Access.AllowedUsers) != 1 || created.Access.AllowedUsers[0] != "u1" ||
		len(created.Access.AllowedChats) != 1 || created.Access.AllowedChats[0] != "g1" || created.Access.DenyCommands {
		t.Fatalf("access 没存下来: %+v", created.Access)
	}

	// 只改名称、不带 access：访问控制必须保留，不能被零值清回开放。
	rec = f.do(t, http.MethodPatch, "/api/bots?id="+created.ID, map[string]any{
		"label": "改名", "app_id": "app", "secret": created.SecretMask, "enabled": false,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("修改: %d %s", rec.Code, rec.Body.String())
	}
	got, _ := f.srv.d.Bots.Get(created.ID)
	if got.Access.Mode != bot.AccessModeAllowlist || got.Access.AllowedUsers[0] != "u1" {
		t.Fatalf("省略 access 时被清掉了: %+v", got.Access)
	}

	// 显式改成开放并关闭命令。
	rec = f.do(t, http.MethodPatch, "/api/bots?id="+created.ID, map[string]any{
		"label": "改名", "app_id": "app", "secret": created.SecretMask, "enabled": false,
		"access": map[string]any{"mode": "open", "deny_commands": true},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("修改 access: %d %s", rec.Code, rec.Body.String())
	}
	_, _ = f.srv.d.Bots.Get(created.ID)
	got, _ = f.srv.d.Bots.Get(created.ID)
	if got.Access.Mode != bot.AccessModeOpen || !got.Access.DenyCommands {
		t.Fatalf("access 更新失败: %+v", got.Access)
	}

	// 非法模式 → 400。
	rec = f.do(t, http.MethodPatch, "/api/bots?id="+created.ID, map[string]any{
		"label": "改名", "app_id": "app", "secret": created.SecretMask, "enabled": false,
		"access": map[string]any{"mode": "everyone"},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("非法访问模式 code = %d %s", rec.Code, rec.Body.String())
	}
}

func TestBotChatStatusCommand(t *testing.T) {
	f := newBotServer(t)
	b, err := f.srv.d.Bots.Add(bot.Bot{
		ID: "b1", Platform: bot.PlatformQQ, Label: "QQ", AppID: "app", Secret: "s", Enabled: true,
		Defaults: bot.BotDefaults{Workspace: f.root, Provider: "p-default", Model: "m-default", PermissionMode: "readOnly", Mode: "minimal"},
	})
	if err != nil {
		t.Fatal(err)
	}
	// 绑定对话 + 元数据；manager.List 提供活跃会话的描述。
	if err := f.conv.Ensure(conversation.Record{ID: "conv-1", Cwd: f.root, Title: "旧对话"}); err != nil {
		t.Fatal(err)
	}
	f.mgr.listed = []manager.Info{{
		ID: "conv-1", Cwd: f.root, State: "ready", Provider: "p1", Model: "m1", Effort: "high",
		PermissionMode: "workspaceEdit", Mode: "minimal",
	}}
	st, err := f.srv.BotChatStatus(context.Background(), bot.ChatControlRequest{
		BotID: b.ID, ChatID: "c1", Kind: "group", Workspace: f.root, ConversationID: "conv-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	if st.Title != "旧对话" || st.Workspace != f.root || st.Model != "m1" || st.Provider != "p1" ||
		st.Effort != "high" || st.PermissionMode != "workspaceEdit" || st.Mode != "minimal" {
		t.Fatalf("status = %+v", st)
	}

	// 没有绑定对话时回落到机器人默认设置，不启动会话。
	st, err = f.srv.BotChatStatus(context.Background(), bot.ChatControlRequest{
		BotID: b.ID, ChatID: "c2", Kind: "single", Workspace: f.root,
	})
	if err != nil {
		t.Fatal(err)
	}
	if st.ConversationID != "" || st.Model != "m-default" || st.Provider != "p-default" ||
		st.PermissionMode != "readOnly" || st.Mode != "minimal" || st.SessionState != "" {
		t.Fatalf("空绑定 status = %+v", st)
	}
	// 没有在跑的会话：/stop 返回未停止而不是报错。
	stop, err := f.srv.StopBotChat(context.Background(), bot.ChatControlRequest{BotID: b.ID, ConversationID: "nope"})
	if err != nil || stop.Stopped {
		t.Fatalf("StopBotChat = %+v %v", stop, err)
	}
}

// 保证未使用的 time 导入不会因后续调整报错（测试里用于超时保护的占位）。
var _ = time.Second
