package gateway

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ccweb/backend/internal/agent/protocol"
	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/authz"
	"ccweb/backend/internal/bot"
	"ccweb/backend/internal/config"
	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/hub"
	"ccweb/backend/internal/settings"
	"ccweb/backend/internal/workspace"
)

type botFixture struct {
	srv  *Server
	mgr  *fakeMgr
	conv *conversation.Store
	root string
	out  *syncBuffer
}

func newBotServer(t *testing.T) *botFixture {
	t.Helper()
	mgr := &fakeMgr{}
	out := &syncBuffer{}
	mgr.newSession = func(id, cwd string) *session.Session {
		return session.New(id, cwd, out, func(session.Event) {})
	}
	setStore, err := settings.Open(filepath.Join(t.TempDir(), "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	ws, err := workspace.Open(filepath.Join(t.TempDir(), "workspaces.json"), root)
	if err != nil {
		t.Fatal(err)
	}
	conv, err := conversation.Open(filepath.Join(t.TempDir(), "conversations.json"))
	if err != nil {
		t.Fatal(err)
	}
	bs, err := bot.Open(filepath.Join(t.TempDir(), "bots.json"))
	if err != nil {
		t.Fatal(err)
	}
	deps := Deps{
		Cfg:           config.Config{Version: "test-1"},
		Guard:         authz.New(""),
		Hub:           hub.New(),
		Manager:       mgr,
		HistoryDir:    t.TempDir(),
		ProjectsRoot:  root,
		Settings:      setStore,
		Workspaces:    ws,
		Conversations: conv,
		Bots:          bs,
		StartedAt:     time.Now(),
	}
	return &botFixture{srv: New(deps, nil), mgr: mgr, conv: conv, root: root, out: out}
}

func (f *botFixture) do(t *testing.T, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var rdr *bytes.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		rdr = bytes.NewReader(raw)
	} else {
		rdr = bytes.NewReader(nil)
	}
	rec := httptest.NewRecorder()
	f.srv.Handler().ServeHTTP(rec, httptest.NewRequest(method, path, rdr))
	return rec
}

func TestBotsCRUD(t *testing.T) {
	f := newBotServer(t)

	// 列表为空。
	rec := f.do(t, http.MethodGet, "/api/bots", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("列表: %d %s", rec.Code, rec.Body.String())
	}
	var list struct {
		Bots      []bot.PublicBot `json:"bots"`
		Platforms []string        `json:"platforms"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Bots) != 0 || !hasAllPlatforms(list.Platforms, bot.PlatformDingtalk, bot.PlatformLark, bot.PlatformQQ) {
		t.Fatalf("初始 = %+v", list)
	}

	// 新增：密钥绝不出现在响应里。
	rec = f.do(t, http.MethodPost, "/api/bots", map[string]any{
		"platform": "dingtalk", "label": "运维群", "app_id": "ding-app", "secret": "TOP-SECRET-VALUE", "enabled": false,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("新增: %d %s", rec.Code, rec.Body.String())
	}
	if bytes.Contains(rec.Body.Bytes(), []byte("TOP-SECRET-VALUE")) {
		t.Fatal("响应里出现了明文密钥")
	}
	var created bot.PublicBot
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if !created.SecretSet || created.SecretMask == "" {
		t.Fatalf("脱敏字段 = %+v", created)
	}

	// 平台不认识。
	if rec := f.do(t, http.MethodPost, "/api/bots", map[string]any{"platform": "slack", "label": "x", "app_id": "a", "secret": "s"}); rec.Code != http.StatusBadRequest {
		t.Fatalf("未知平台 code = %d", rec.Code)
	}

	// 修改：把脱敏串原样交回来不能覆盖成脱敏串。
	rec = f.do(t, http.MethodPatch, "/api/bots?id="+created.ID, map[string]any{
		"label": "改名", "app_id": "ding-app", "secret": created.SecretMask, "enabled": false,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("修改: %d %s", rec.Code, rec.Body.String())
	}
	got, _ := f.srv.d.Bots.Get(created.ID)
	if got.Secret != "TOP-SECRET-VALUE" {
		t.Fatalf("密钥被脱敏串覆盖了: %q", got.Secret)
	}
	if got.Label != "改名" {
		t.Fatalf("label = %q", got.Label)
	}

	// 删除。
	if rec := f.do(t, http.MethodDelete, "/api/bots?id="+created.ID, nil); rec.Code != http.StatusOK {
		t.Fatalf("删除: %d %s", rec.Code, rec.Body.String())
	}
	if _, ok := f.srv.d.Bots.Get(created.ID); ok {
		t.Fatal("删除后还能读到")
	}
}

func TestBindRequiresAuthorizedConversation(t *testing.T) {
	f := newBotServer(t)
	rec := f.do(t, http.MethodPost, "/api/bots", map[string]any{
		"platform": "qq", "label": "QQ", "app_id": "app", "secret": "s", "enabled": false,
	})
	var b bot.PublicBot
	_ = json.Unmarshal(rec.Body.Bytes(), &b)

	// 目录未授权的工作区：/etc 不在授权目录里。
	rec = f.do(t, http.MethodPost, "/api/bots/bind", map[string]any{
		"bot_id": b.ID, "chat_id": "cid", "kind": "group", "workspace": "/etc",
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权工作区 code = %d %s", rec.Code, rec.Body.String())
	}

	// 不存在的对话（老语义：直接绑一条现成对话）。
	rec = f.do(t, http.MethodPost, "/api/bots/bind", map[string]any{
		"bot_id": b.ID, "chat_id": "cid", "kind": "group", "conversation_id": "nope",
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("不存在的对话 code = %d %s", rec.Code, rec.Body.String())
	}

	// 合法：绑工作区。
	rec = f.do(t, http.MethodPost, "/api/bots/bind", map[string]any{
		"bot_id": b.ID, "chat_id": "cid", "kind": "group", "title": "运维群", "workspace": f.root,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("绑定: %d %s", rec.Code, rec.Body.String())
	}
	_, bind, ok := f.srv.d.Bots.FindByChat("cid")
	if !ok || bind.Workspace != f.root {
		t.Fatalf("绑定没落进存储: %+v %v", bind, ok)
	}
	if bind.ConversationID != "" {
		t.Fatalf("绑定时不该有对话: %+v", bind)
	}

}

// 默认设置（工作区 / 权限 / 模型）在配置机器人时一起存下来，并且必须校验工作区授权。
func TestCreateBotDefaults(t *testing.T) {
	f := newBotServer(t)

	// 未授权的工作区：/etc 不在授权目录里。
	rec := f.do(t, http.MethodPost, "/api/bots", map[string]any{
		"platform": "qq", "label": "QQ", "app_id": "app", "secret": "s", "enabled": false,
		"defaults": map[string]any{"workspace": "/etc"},
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("未授权工作区 code = %d %s", rec.Code, rec.Body.String())
	}

	rec = f.do(t, http.MethodPost, "/api/bots", map[string]any{
		"platform": "qq", "label": "QQ", "app_id": "app", "secret": "s", "enabled": true,
		"defaults": map[string]any{
			"workspace": f.root, "permission_mode": "readOnly",
			"provider": "p", "model": "m", "effort": "high", "mode": "minimal",
			"media": map[string]any{"max_bytes": 1024, "max_items": 3},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("新增: %d %s", rec.Code, rec.Body.String())
	}
	var created bot.PublicBot
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	d := created.Defaults
	if d.Workspace != f.root || d.PermissionMode != "readOnly" || d.Model != "m" || d.Effort != "high" || d.Mode != "minimal" {
		t.Fatalf("默认设置没存下来: %+v", d)
	}
	if d.Media.MaxBytes != 1024 || d.Media.MaxItems != 3 {
		t.Fatalf("媒体预算没存下来: %+v", d.Media)
	}

	// 改：不传 defaults 就等于清空（表单每次都交全量），这里验证能改。
	rec = f.do(t, http.MethodPatch, "/api/bots?id="+created.ID, map[string]any{
		"label": "QQ", "app_id": "app", "secret": "", "enabled": true,
		"defaults": map[string]any{"workspace": f.root, "permission_mode": "workspaceEdit"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("修改: %d %s", rec.Code, rec.Body.String())
	}
	got, _ := f.srv.d.Bots.Get(created.ID)
	if got.Defaults.PermissionMode != "workspaceEdit" || got.Defaults.Model != "" {
		t.Fatalf("默认设置没改过来: %+v", got.Defaults)
	}
}

// 不带 defaults 的 PATCH（脚本 / 旧客户端只改名字或启停）**不能把已配好的默认设置清空**：
// 清空之后机器人下一次收到消息只会回一句「还没配置默认工作区」。
func TestUpdateBotWithoutDefaultsKeepsThem(t *testing.T) {
	f := newBotServer(t)
	rec := f.do(t, http.MethodPost, "/api/bots", map[string]any{
		"platform": "qq", "label": "QQ", "app_id": "app", "secret": "s", "enabled": true,
		"defaults": map[string]any{
			"workspace": f.root, "permission_mode": "readOnly", "provider": "p", "model": "m", "effort": "high",
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("新增: %d %s", rec.Code, rec.Body.String())
	}
	var created bot.PublicBot
	_ = json.Unmarshal(rec.Body.Bytes(), &created)

	rec = f.do(t, http.MethodPatch, "/api/bots?id="+created.ID, map[string]any{
		"label": "改了名字", "app_id": "app", "secret": "", "enabled": true,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("修改: %d %s", rec.Code, rec.Body.String())
	}
	got, _ := f.srv.d.Bots.Get(created.ID)
	if got.Label != "改了名字" {
		t.Fatalf("label = %q", got.Label)
	}
	d := got.Defaults
	if d.Workspace != f.root || d.PermissionMode != "readOnly" || d.Model != "m" || d.Effort != "high" {
		t.Fatalf("默认设置被清空了: %+v", d)
	}
}

// 未授权工作区的报错正文不能出现重复的「目录未授权：目录未授权」。
func TestBotDefaultsForbiddenMessageNotDoubled(t *testing.T) {
	f := newBotServer(t)
	rec := f.do(t, http.MethodPost, "/api/bots", map[string]any{
		"platform": "qq", "label": "QQ", "app_id": "app", "secret": "s",
		"defaults": map[string]any{"workspace": "/etc"},
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("code = %d %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if strings.Count(body.Error, "目录未授权") != 1 {
		t.Fatalf("文案重复了: %q", body.Error)
	}
}

// 投递要按这条对话自己的启动参数起会话，并且真的往 stdin 写一行。
func TestDeliverBotChatUsesConversationSettings(t *testing.T) {
	f := newBotServer(t)
	now := time.Now()
	if err := f.conv.Ensure(conversation.Record{
		ID: "conv-1", Cwd: f.root, CreatedAt: now, LastActive: now,
		Provider: "prov", Model: "model-x", Effort: "high", PermissionMode: "readOnly", Mode: "minimal",
	}); err != nil {
		t.Fatal(err)
	}
	// 没有转录文件时 hasTranscript 为假 → StartFreshWithModel；两种路径记录的参数相同。
	res, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid", Kind: "group", Workspace: f.root, ConversationID: "conv-1", Text: "把磁盘占用发我",
	})
	if err != nil {
		t.Fatalf("投递: %v", err)
	}
	if res.ConversationID != "conv-1" || res.SessionID != "conv-1" {
		t.Fatalf("投递结果 = %+v", res)
	}
	if f.mgr.lastModelRef.Model != "model-x" || f.mgr.lastModelRef.Provider != "prov" {
		t.Fatalf("模型没跟对话走: %+v", f.mgr.lastModelRef)
	}
	if f.mgr.lastPermissionMode != "readOnly" {
		t.Fatalf("权限档位没跟对话走: %q", f.mgr.lastPermissionMode)
	}
	if f.mgr.lastMode != "minimal" {
		t.Fatalf("会话模式没跟对话走: %q", f.mgr.lastMode)
	}
	lines := f.out.lines()
	found := false
	for _, l := range lines {
		if bytes.Contains([]byte(l), []byte("把磁盘占用发我")) {
			found = true
		}
	}
	if !found {
		t.Fatalf("prompt 没写进 stdin: %v", lines)
	}
}

// 续聊一条已有对话（IM 里接着聊）时要推单行 `conversation.activity`：侧栏那一行
// 立刻按新的 `last_message_at` 重排，折叠在「展开其余 N 个会话」里也能当场跳到顶部，
// 不用等本轮结束的整份列表刷新。
func TestDeliverBotChatExistingBroadcastsConversationActivity(t *testing.T) {
	f := newBotServer(t)
	old := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	if err := f.conv.Ensure(conversation.Record{
		ID: "conv-1", Cwd: f.root, CreatedAt: old, LastActive: old, LastMessageAt: old,
	}); err != nil {
		t.Fatal(err)
	}
	// 对话正开着（进程已在跑）：这是最常见的续聊路径，也走复用分支（以前这个分支
	// 不回填 info，`touchConversation` 会落空）。
	f.mgr.register("conv-1", f.root)
	rec := &recClient{}
	f.srv.d.Hub.Subscribe(systemTopic, rec)

	if _, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid", Kind: "group", Workspace: f.root, ConversationID: "conv-1", Text: "继续聊",
	}); err != nil {
		t.Fatalf("投递: %v", err)
	}
	events := rec.take()
	if n := countKind(events, "conversation.activity"); n != 1 {
		t.Fatalf("应推 1 条 conversation.activity，得到 %+v", events)
	}
	if n := countKind(events, "conversations.changed"); n != 0 {
		t.Fatalf("续聊已有对话不该推整份列表，得到 %+v", events)
	}
	var ev *WireEvent
	for i := range events {
		if events[i].Kind == "conversation.activity" {
			ev = &events[i]
		}
	}
	var payload struct {
		ID            string    `json:"id"`
		LastMessageAt time.Time `json:"last_message_at"`
	}
	if err := json.Unmarshal(ev.Data, &payload); err != nil {
		t.Fatal(err)
	}
	if payload.ID != "conv-1" || !payload.LastMessageAt.After(old) {
		t.Fatalf("载荷 = %+v，应带新 id 与推进后的时间", payload)
	}
}

// 没有对话时按工作区新建一条，并把 id 回给调用方（supervisor 会记回绑定）。
func TestDeliverBotChatCreatesConversationInWorkspace(t *testing.T) {
	f := newBotServer(t)
	res, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid", Kind: "group", Workspace: f.root, Title: "运维群", Text: "第一次说话",
	})
	if err != nil {
		t.Fatalf("投递: %v", err)
	}
	if res.ConversationID == "" || res.ConversationID != res.SessionID {
		t.Fatalf("新建对话结果 = %+v", res)
	}
	if f.mgr.lastCwd != f.root {
		t.Fatalf("新建对话的 cwd = %q，应为 %q", f.mgr.lastCwd, f.root)
	}
	// 第二次带同一个对话 id：复用，不再新建。
	res2, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid", Kind: "group", Workspace: f.root, ConversationID: res.ConversationID, Text: "第二次说话",
	})
	if err != nil {
		t.Fatalf("第二次投递: %v", err)
	}
	if res2.ConversationID != res.ConversationID {
		t.Fatalf("第二次换了对话: %+v vs %+v", res2, res)
	}
	// 没有工作区也没有对话：明确报错（不是静默丢弃）。
	if _, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{BotID: "b1", ChatID: "cid2", Text: "hi"}); err == nil {
		t.Fatal("没有工作区时应当报错")
	}
}

// IM 里发来的图片要真的进 stdin 帧（原生 image block），不是只拼进正文。
//
// 这条守的是「图片收不到」的另一半：解析层认了、字节也取回来了，最后投递时
// 又退回 `sess.Prompt(text)` 的话，模型仍然看不到图。
func TestDeliverBotChatCarriesImageAttachment(t *testing.T) {
	f := newBotServer(t)
	// 一张最小 PNG（够让 image block 成立，内容是什么不重要）。
	png := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("x", 32))
	res, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid", Kind: "single", Workspace: f.root,
		Text:        "这张图里的报错是什么",
		Attachments: []protocol.Attachment{{Name: "shot.png", MediaType: "image/png", Data: png}},
	})
	if err != nil {
		t.Fatalf("投递: %v", err)
	}
	if res.ConversationID == "" {
		t.Fatalf("投递结果 = %+v", res)
	}
	var frame struct {
		Message struct {
			Content []struct {
				Type   string `json:"type"`
				Source struct {
					MediaType string `json:"media_type"`
				} `json:"source"`
				Text string `json:"text"`
			} `json:"content"`
		} `json:"message"`
	}
	found := false
	for _, l := range f.out.lines() {
		if !strings.Contains(l, `"type":"image"`) {
			continue
		}
		if err := json.Unmarshal([]byte(l), &frame); err != nil {
			t.Fatalf("stdin 行不是 JSON: %v（%s）", err, l)
		}
		found = true
	}
	if !found {
		t.Fatalf("图片没有进 stdin 帧: %v", f.out.lines())
	}
	if len(frame.Message.Content) < 2 || frame.Message.Content[1].Type != "image" {
		t.Fatalf("帧内容 = %+v", frame.Message.Content)
	}
	if frame.Message.Content[1].Source.MediaType != "image/png" {
		t.Fatalf("图片类型丢了: %+v", frame.Message.Content[1])
	}
}

// 只有附件、没有正文是合法的（用户在 IM 里只发一张图）。
func TestDeliverBotChatAllowsAttachmentOnly(t *testing.T) {
	f := newBotServer(t)
	png := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("x", 8))
	if _, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid", Kind: "single", Workspace: f.root,
		Attachments: []protocol.Attachment{{Name: "a.png", MediaType: "image/png", Data: png}},
	}); err != nil {
		t.Fatalf("纯图片消息应当能投递: %v", err)
	}
	// 两者都空才是空消息。
	if _, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid2", Kind: "single", Workspace: f.root,
	}); err == nil {
		t.Fatal("正文与附件都空时应当报错")
	}
}

// 新建对话时用的是机器人配置里的默认设置（IM 那条路上没有「新对话页」）。
func TestDeliverBotChatUsesDefaultsOnCreate(t *testing.T) {
	f := newBotServer(t)
	res, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid", Kind: "group", Workspace: f.root, Title: "运维群",
		PermissionMode: "readOnly", Provider: "prov", Model: "model-x", Effort: "high", Mode: "minimal",
		Text: "第一次说话",
	})
	if err != nil {
		t.Fatalf("投递: %v", err)
	}
	if f.mgr.lastPermissionMode != "readOnly" {
		t.Fatalf("权限档位没按默认起: %q", f.mgr.lastPermissionMode)
	}
	if f.mgr.lastModelRef.Model != "model-x" || f.mgr.lastModelRef.Provider != "prov" || f.mgr.lastModelRef.Effort != "high" {
		t.Fatalf("模型没按默认起: %+v", f.mgr.lastModelRef)
	}
	if f.mgr.lastMode != "minimal" {
		t.Fatalf("会话模式没按默认起: %q", f.mgr.lastMode)
	}
	if !f.mgr.lastModelRef.Set {
		t.Fatal("给了模型时 ModelRef.Set 应为 true")
	}
	if res.ConversationID == "" {
		t.Fatal("应当新建对话")
	}
	// 没给模型时不能伪造 ModelRef.Set=true（那会让 manager 跳过全局默认）。
	if _, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid2", Kind: "group", Workspace: f.root, Text: "hi",
	}); err != nil {
		t.Fatalf("投递: %v", err)
	}
	if f.mgr.lastModelRef.Set {
		t.Fatal("没给模型时 ModelRef.Set 应当为 false（跟随全局默认）")
	}
}

// 已归档的对话要明确报错，而不是偷偷新建一条把上下文丢掉。
func TestDeliverBotChatRejectsArchived(t *testing.T) {
	f := newBotServer(t)
	now := time.Now()
	if err := f.conv.Ensure(conversation.Record{
		ID: "conv-arch", Cwd: f.root, CreatedAt: now, LastActive: now, Archived: true,
	}); err != nil {
		t.Fatal(err)
	}
	_, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid", Kind: "group", Workspace: f.root, ConversationID: "conv-arch", Text: "hi",
	})
	if err == nil || !strings.Contains(err.Error(), "归档") {
		t.Fatalf("应当报「已归档」，得到 %v", err)
	}
}

// 已删除 / 记录已不存在的对话：退回「按默认工作区新建」，不让这个聊天永久失败。
func TestDeliverBotChatFallsBackWhenConversationGone(t *testing.T) {
	f := newBotServer(t)
	now := time.Now()
	if err := f.conv.Ensure(conversation.Record{
		ID: "conv-del", Cwd: f.root, CreatedAt: now, LastActive: now, Deleted: true,
	}); err != nil {
		t.Fatal(err)
	}
	res, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid", Kind: "group", Workspace: f.root, ConversationID: "conv-del", Text: "hi",
	})
	if err != nil {
		t.Fatalf("应当退化为新建: %v", err)
	}
	if res.ConversationID == "conv-del" || res.ConversationID == "" {
		t.Fatalf("应当换成新对话，得到 %+v", res)
	}
}

// 默认工作区不在授权目录里：投递要拒绝（IM 入口不能绕过工作区围栏）。
func TestDeliverBotChatRejectsUnauthorizedWorkspace(t *testing.T) {
	f := newBotServer(t)
	if _, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid", Kind: "group", Workspace: "/etc", Text: "hi",
	}); err == nil {
		t.Fatal("未授权工作区应当报错")
	}
}

// 空消息不投递（平台上偶尔会推来只有 @ 没有正文的消息）。
func TestDeliverBotChatRejectsEmptyText(t *testing.T) {
	f := newBotServer(t)
	if _, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid", Kind: "group", Workspace: f.root, Text: "   ",
	}); err == nil {
		t.Fatal("空消息应当报错")
	}
}

// 投递必须广播一条 prompt.echo：IM 里那句话要出现在正开着这条对话的界面上。
//
// 少了它，界面只看到模型凭空开始回答（用户报的「有些信息不会被渲染成气泡」），
// 而且没有 user 条目就不切轮（`isTurnHead` 只认 kind=user），新一轮的正文被并进
// 上一轮——看起来就是「有些消息不会开新轮」。
func TestDeliverBotChatBroadcastsPromptEcho(t *testing.T) {
	f := newBotServer(t)
	// 先建一条对话（第一次投递会 StartFresh 并登记进 fakeMgr 的 sessions）。
	res, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid", Kind: "group", Workspace: f.root, Text: "第一句",
	})
	if err != nil {
		t.Fatalf("首次投递: %v", err)
	}
	sub := &fakeHubClient{}
	f.srv.d.Hub.Subscribe(res.SessionID, sub)

	if _, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid", Kind: "group", Workspace: f.root,
		ConversationID: res.ConversationID, Text: "第二句",
	}); err != nil {
		t.Fatalf("再次投递: %v", err)
	}

	var echo *promptEcho
	for _, ev := range sub.events {
		if ev.Kind != "prompt.echo" {
			continue
		}
		if ev.SID != res.SessionID {
			t.Fatalf("sid = %q，want %q", ev.SID, res.SessionID)
		}
		var payload promptEcho
		if err := json.Unmarshal(ev.Data, &payload); err != nil {
			t.Fatalf("解析载荷: %v", err)
		}
		echo = &payload
	}
	if echo == nil {
		t.Fatalf("没有广播 prompt.echo，收到 %+v", sub.events)
	}
	if echo.Text != "第二句" {
		t.Fatalf("text = %q，want 第二句", echo.Text)
	}
}

// IM 里发的图片也要出现在 prompt.echo 里。
//
// 只广播文字的话，另一台设备上就只剩一句「这张图里的报错是什么」——而模型显然
// 看到了图。用户会以为图丢了，然后去重发一遍。
func TestDeliverBotChatEchoesImage(t *testing.T) {
	f := newBotServer(t)
	res, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid", Kind: "single", Workspace: f.root, Text: "第一句",
	})
	if err != nil {
		t.Fatalf("首次投递: %v", err)
	}
	sub := &fakeHubClient{}
	f.srv.d.Hub.Subscribe(res.SessionID, sub)

	png := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("x", 8))
	if _, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid", Kind: "single", Workspace: f.root,
		ConversationID: res.ConversationID, Text: "看图",
		Attachments: []protocol.Attachment{
			{Name: "shot.png", MediaType: "image/png", Data: png},
			{Name: "log.txt", MediaType: "text/plain", Data: []byte("hi")},
		},
	}); err != nil {
		t.Fatalf("再次投递: %v", err)
	}

	var echo *promptEcho
	for _, ev := range sub.events {
		if ev.Kind != "prompt.echo" {
			continue
		}
		var payload promptEcho
		if err := json.Unmarshal(ev.Data, &payload); err != nil {
			t.Fatalf("解析载荷: %v", err)
		}
		echo = &payload
	}
	if echo == nil {
		t.Fatalf("没有广播 prompt.echo，收到 %+v", sub.events)
	}
	if len(echo.Image) != 1 || echo.Image[0].Name != "shot.png" {
		t.Fatalf("图片没进 echo: %+v", echo.Image)
	}
	// 非图片只报名字（前端按名字画「附件：xxx」，与浏览器发送那条同一口径）。
	if len(echo.Files) != 1 || echo.Files[0] != "log.txt" {
		t.Fatalf("文件名单 = %+v", echo.Files)
	}
	if len(echo.Image) == 1 && echo.Image[0].Data == "" {
		t.Fatal("echo 里的图片没有字节（另一台设备会画出一张破图）")
	}
}

// hasAllPlatforms 断言平台清单包含这几个（而不是钉死总数：加平台不该改测试）。
func hasAllPlatforms(got []string, want ...string) bool {
	set := make(map[string]bool, len(got))
	for _, p := range got {
		set[p] = true
	}
	for _, w := range want {
		if !set[w] {
			return false
		}
	}
	return true
}

// 迟连上来的订阅者必须能从 session.snapshot 拿到刚投递的 prompt.echo。
//
// 用户报的：在 bot 对话里（页面开着、进程被空闲回收后）IM 发来一条带图和引用的
// 消息，界面上只看到模型开始思考 / 调工具，红框里的用户气泡刷新之后（转录回放）
// 才出现。根因是 prompt.echo 走 Hub 直发：进程刚被拉起时前端收到 conversation.state
// 推送才去连 WS，广播早于订阅建立就没人收；转录重读又赶在 CLI 落盘 user 行之前。
// 快照带上最近几条 prompt.echo 即可补齐。
func TestLateSubscriberGetsPromptEchoFromSnapshot(t *testing.T) {
	f := newBotServer(t)
	png := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("x", 8))
	res, err := f.srv.DeliverBotChat(t.Context(), bot.DeliverRequest{
		BotID: "b1", ChatID: "cid", Kind: "single", Workspace: f.root, Text: "高清修复一下",
		Attachments: []protocol.Attachment{{Name: "shot.png", MediaType: "image/png", Data: png}},
	})
	if err != nil {
		t.Fatalf("投递: %v", err)
	}

	ts := httptest.NewServer(f.srv.Handler())
	defer ts.Close()
	conn, r := dialWS(t, ts.Listener.Addr().String(), "/ws?id="+res.SessionID)
	defer conn.Close()
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	snap := readEvent(t, r)
	if snap.Kind != "session.snapshot" {
		t.Fatalf("第一帧 = %q，want session.snapshot", snap.Kind)
	}
	var payload struct {
		PromptEchoes []promptEcho `json:"prompt_echoes"`
	}
	if err := json.Unmarshal(snap.Data, &payload); err != nil {
		t.Fatalf("解析快照: %v", err)
	}
	if len(payload.PromptEchoes) != 1 {
		t.Fatalf("prompt_echoes = %+v，want 1 条", payload.PromptEchoes)
	}
	echo := payload.PromptEchoes[0]
	if echo.Text != "高清修复一下" {
		t.Fatalf("text = %q", echo.Text)
	}
	if echo.ID == "" {
		t.Fatal("echo.id 为空（前端要靠它跟转录行去重）")
	}
	if echo.At <= 0 {
		t.Fatalf("echo.at = %d，want 毫秒时间戳", echo.At)
	}
	if len(echo.Image) != 1 || echo.Image[0].Name != "shot.png" || echo.Image[0].Data == "" {
		t.Fatalf("图片没随快照补上: %+v", echo.Image)
	}
}
