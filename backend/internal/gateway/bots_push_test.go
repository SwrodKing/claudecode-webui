// 「在 Web 端对话，回答推到 IM 聊天」的网关侧接线。
//
// 守两件事：
//  1. Web 端发话之后**真的记上了**推送（否则轮末没人读答案、发不回去）；
//  2. 没绑定的对话不记（推错地方比不推更糟）。
package gateway

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/bot"
	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/schedule"
)

// newBotPushServer 造一个带 Bots + Supervisor 的网关（推送这条链路需要它们）。
func newBotPushServer(t *testing.T) (*Server, *fakeMgr, *bot.Supervisor, *testBuffer) {
	t.Helper()
	f := newBotServer(t)
	// newBotServer 的 Deps 里没有 BotsSupervisor：这里补上，装配方式与 main 一致。
	// Deliverer 传 nil 即可：这条链路只记账，轮末读答案走 AnswerProvider（这里不需要）。
	sup := bot.NewSupervisor(f.srv.d.Bots, nil, "", nil)
	f.srv.d.BotsSupervisor = sup
	out := &testBuffer{}
	return f.srv, f.mgr, sup, out
}

// Web 端在**绑定过的对话**里发话：轮末要推回那个聊天。
func TestWebPromptRecordsBotPush(t *testing.T) {
	srv, mgr, sup, out := newBotPushServer(t)
	if _, err := srv.d.Bots.Add(bot.Bot{ID: "b1", Platform: bot.PlatformQQ, Label: "QQ", AppID: "a", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.d.Bots.Bind("b1", bot.Binding{
		ChatID: "chat-1", Kind: "single", ConversationID: "conv-1",
	}); err != nil {
		t.Fatal(err)
	}
	// 对话要存在（dispatch 会查 conversationInfo）。
	if err := srv.d.Conversations.Ensure(conversation.Record{
		ID: "conv-1", Cwd: srv.d.ProjectsRoot,
	}); err != nil {
		t.Fatal(err)
	}
	mgr.sessions = map[string]*session.Session{
		"conv-1": session.New("conv-1", srv.d.ProjectsRoot, out, func(session.Event) {}),
	}
	sess, _ := mgr.Get("conv-1")

	srv.dispatch(&wsClient{out: make(chan []byte, 8), done: make(chan struct{})}, sess, "conv-1", []byte(`{
		"kind":"prompt","text":"跑一遍测试"
	}`))

	if sup.PendingReplies() != 1 {
		t.Fatalf("Web 端发话后应当记一条待推送（轮末读答案发回 IM），实际 %d", sup.PendingReplies())
	}
}

// 没绑定的对话：不记（不能把 Web 端的对话内容推到用户没预期的聊天里）。
func TestWebPromptSkipsUnboundConversation(t *testing.T) {
	srv, mgr, sup, out := newBotPushServer(t)
	if err := srv.d.Conversations.Ensure(conversation.Record{
		ID: "conv-2", Cwd: srv.d.ProjectsRoot,
	}); err != nil {
		t.Fatal(err)
	}
	mgr.sessions = map[string]*session.Session{
		"conv-2": session.New("conv-2", srv.d.ProjectsRoot, out, func(session.Event) {}),
	}
	sess, _ := mgr.Get("conv-2")

	srv.dispatch(&wsClient{out: make(chan []byte, 8), done: make(chan struct{})}, sess, "conv-2", []byte(`{
		"kind":"prompt","text":"随便聊聊"
	}`))

	if sup.PendingReplies() != 0 {
		t.Fatalf("没绑定的对话不该记推送，实际 %d", sup.PendingReplies())
	}
}

// 插话（priority=now）不记推送：它并进当前回合，轮末那条 result 只是交棒，
// 这时候推会把半截答案发出去。
func TestWebInterjectSkipsBotPush(t *testing.T) {
	srv, mgr, sup, out := newBotPushServer(t)
	if _, err := srv.d.Bots.Add(bot.Bot{ID: "b1", Platform: bot.PlatformQQ, Label: "QQ", AppID: "a", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.d.Bots.Bind("b1", bot.Binding{
		ChatID: "chat-1", Kind: "single", ConversationID: "conv-3",
	}); err != nil {
		t.Fatal(err)
	}
	if err := srv.d.Conversations.Ensure(conversation.Record{
		ID: "conv-3", Cwd: srv.d.ProjectsRoot,
	}); err != nil {
		t.Fatal(err)
	}
	mgr.sessions = map[string]*session.Session{
		"conv-3": session.New("conv-3", srv.d.ProjectsRoot, out, func(session.Event) {}),
	}
	sess, _ := mgr.Get("conv-3")

	srv.dispatch(&wsClient{out: make(chan []byte, 8), done: make(chan struct{})}, sess, "conv-3", []byte(`{
		"kind":"prompt","text":"补充一句","priority":"now"
	}`))

	if sup.PendingReplies() != 0 {
		t.Fatalf("插话不该记推送（会把半截答案发出去），实际 %d", sup.PendingReplies())
	}
	// 对照：同一条对话用普通 prompt 就会记上。
	srv.dispatch(&wsClient{out: make(chan []byte, 8), done: make(chan struct{})}, sess, "conv-3", []byte(`{
		"kind":"prompt","text":"正经问一句"
	}`))
	if sup.PendingReplies() != 1 {
		t.Fatalf("普通 prompt 应当记推送，实际 %d", sup.PendingReplies())
	}
}

// 定时任务在**已绑定 IM 的对话**里跑，结果也要推回那个聊天。
//
// 用户的用法：在 QQ 里让机器人建个定时巡检，结果当然该回 QQ——只推 Web 端
// 亲手发的那几轮，定时任务的结果就只在 Web 端躺着。
func TestScheduledTaskRecordsBotPush(t *testing.T) {
	f := newSchedServer(t)
	// 补上 Bots + Supervisor（newSchedServer 默认不带）。
	bs, err := bot.Open(filepath.Join(t.TempDir(), "bots.json"))
	if err != nil {
		t.Fatal(err)
	}
	f.srv.d.Bots = bs
	sup := bot.NewSupervisor(bs, nil, "", nil)
	f.srv.d.BotsSupervisor = sup

	if _, err := bs.Add(bot.Bot{ID: "b1", Platform: bot.PlatformQQ, Label: "QQ", AppID: "a", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	if _, err := bs.Bind("b1", bot.Binding{
		ChatID: "chat-1", Kind: "group", ConversationID: "conv-sched",
	}); err != nil {
		t.Fatal(err)
	}
	if err := f.conv.Ensure(conversation.Record{ID: "conv-sched", Cwd: f.root}); err != nil {
		t.Fatal(err)
	}
	f.mgr.register("conv-sched", f.root)

	task := schedule.Task{
		Name:      "巡检",
		Prompt:    "看下磁盘",
		Workspace: f.root,
		Target:    schedule.Target{Kind: schedule.TargetNewReuse, ConversationID: "conv-sched"},
		Rule:      schedule.Rule{Kind: schedule.KindHours, Interval: 1},
	}
	if _, err := f.srv.DeliverScheduledTask(context.Background(), task, time.Now()); err != nil {
		t.Fatalf("投递失败: %v", err)
	}
	if sup.PendingReplies() != 1 {
		t.Fatalf("定时任务投递后应当记一条推送，实际 %d", sup.PendingReplies())
	}
}

// 没绑定的对话：定时任务不记推送（与 Web 端同一条口径）。
func TestScheduledTaskSkipsUnboundConversation(t *testing.T) {
	f := newSchedServer(t)
	bs, err := bot.Open(filepath.Join(t.TempDir(), "bots.json"))
	if err != nil {
		t.Fatal(err)
	}
	f.srv.d.Bots = bs
	sup := bot.NewSupervisor(bs, nil, "", nil)
	f.srv.d.BotsSupervisor = sup

	if err := f.conv.Ensure(conversation.Record{ID: "conv-free", Cwd: f.root}); err != nil {
		t.Fatal(err)
	}
	f.mgr.register("conv-free", f.root)

	task := schedule.Task{
		Name:      "巡检",
		Prompt:    "看下磁盘",
		Workspace: f.root,
		Target:    schedule.Target{Kind: schedule.TargetNewReuse, ConversationID: "conv-free"},
		Rule:      schedule.Rule{Kind: schedule.KindHours, Interval: 1},
	}
	if _, err := f.srv.DeliverScheduledTask(context.Background(), task, time.Now()); err != nil {
		t.Fatalf("投递失败: %v", err)
	}
	if sup.PendingReplies() != 0 {
		t.Fatalf("没绑定的对话不该记推送，实际 %d", sup.PendingReplies())
	}
}
