package bot

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"
	"time"

	"ccweb/backend/internal/grouphistory"
)

func TestSupervisorArchivesGroupMessages(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformQQ, Label: "QQ", AppID: "app", Secret: "s", Enabled: true,
		Defaults: BotDefaults{Workspace: "/w/proj"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind("b1", Binding{ChatID: "g1", Kind: "group", Workspace: "/w/proj"}); err != nil {
		t.Fatal(err)
	}
	gh := grouphistory.New(filepath.Join(t.TempDir(), "group-history"))
	delivered := make(chan DeliverRequest, 2)
	sup := NewSupervisor(s, &fakeDeliverer{onDeliver: func(req DeliverRequest) (DeliverResult, error) {
		delivered <- req
		return DeliverResult{SessionID: "conv-1", ConversationID: "conv-1"}, nil
	}}, "", nil)
	sup.SetGroupHistory(gh)
	b, _ := s.Get("b1")

	// 未 @ 的群消息：只归档，不投递模型。
	sup.handleInbound(b, Inbound{ChatID: "g1", Kind: "group", SenderID: "u1", MsgID: "m1", Text: "普通群聊消息", Unaddressed: true})
	select {
	case d := <-delivered:
		t.Fatalf("未 @ 的群消息不该投递模型: %+v", d)
	case <-time.After(50 * time.Millisecond):
	}
	// @ 机器人的群消息：正常投递，也会归档。
	sup.handleInbound(b, Inbound{ChatID: "g1", Kind: "group", SenderID: "u2", MsgID: "m2", Text: "@机器人 查一下刚才的代号"})
	select {
	case d := <-delivered:
		if d.ChatID != "g1" {
			t.Fatalf("deliver = %+v", d)
		}
	case <-time.After(time.Second):
		t.Fatal("@ 机器人的消息应当投递")
	}
	key := grouphistory.Key(PlatformQQ, "app", "g1")
	if got := sup.GroupHistoryKey("conv-1"); got != key {
		t.Fatalf("GroupHistoryKey = %q, want %q", got, key)
	}
	// 归档是异步的：等两条都写入。
	waitUntil(t, func() bool {
		res, err := gh.Query(key, grouphistory.QueryOptions{})
		return err == nil && res.Total == 2
	}, "群消息归档")
	res, _ := gh.Query(key, grouphistory.QueryOptions{Keyword: "代号"})
	if res.Total != 1 || res.Messages[0].ID != "m2" {
		t.Fatalf("归档查询 = %+v", res)
	}
}

func TestGroupPlatformUnaddressedDetection(t *testing.T) {
	// QQ 全量群消息事件标记为未 @；@ 事件不是。
	raw, _ := json.Marshal(map[string]any{
		"id": "ev1", "content": "hello <@!bot>", "group_openid": "g1",
		"author": map[string]any{"member_openid": "u1"}, "timestamp": "2026-01-01T00:00:00Z",
	})
	in, ok := qqInboundOf("b1", "GROUP_MESSAGE_CREATE", raw)
	if !ok || !in.Unaddressed || in.Kind != "group" || in.ChatID != "g1" {
		t.Fatalf("GROUP_MESSAGE_CREATE = %+v %v", in, ok)
	}
	in, ok = qqInboundOf("b1", "GROUP_AT_MESSAGE_CREATE", raw)
	if !ok || in.Unaddressed {
		t.Fatalf("GROUP_AT_MESSAGE_CREATE 应正常触发: %+v %v", in, ok)
	}

	// 飞书 mentions 判断。
	ev := json.RawMessage(`{"message":{"mentions":[{"key":"@_user_1","id":{"open_id":"ou_bot"}}]}}`)
	if !larkMessageMentionsBot(ev, "ou_bot") {
		t.Fatal("应识别出 @ 机器人")
	}
	if larkMessageMentionsBot(ev, "ou_other") {
		t.Fatal("别的 open_id 不算 @ 机器人")
	}
	if larkMessageMentionsBot(json.RawMessage(`{"message":{"mentions":[]}}`), "ou_bot") {
		t.Fatal("没有 mentions 不算 @ 机器人")
	}

	// Telegram：群里不 @ 不回复 → Unaddressed。
	me := tgUser{ID: 1, Username: "mybot"}
	group := tgMessage{MessageID: 1, Chat: tgChat{ID: -100, Type: "supergroup"}, From: &tgUser{ID: 7}, Text: "闲聊"}
	in, _ = telegramInboundOf("b1", "mybot", group)
	if in.Kind != "group" {
		t.Fatalf("telegram inbound = %+v", in)
	}
	if telegramShouldHandle(Bot{}, me, group) {
		t.Fatal("未 @ 的 Telegram 群消息不应直接触发")
	}
	// 供 supervisor 归档时标记 Unaddressed 的判据与 telegramShouldHandle 一致。
	group.Text = "@mybot 帮我查"
	if !telegramShouldHandle(Bot{}, me, group) {
		t.Fatal("@ 机器人的群消息应触发")
	}
	_ = context.Background
}
