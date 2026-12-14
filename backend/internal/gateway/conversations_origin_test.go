package gateway

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"ccweb/backend/internal/bot"
	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/schedule"
)

// conversationRecord 造一条「列表里不该被当成幽灵条目」的最小元数据。
func conversationRecord(id, cwd string) conversation.Record {
	return conversation.Record{ID: id, Cwd: cwd, Title: "测试对话"}
}

// botDingtalk 造一条可绑定的钉钉机器人（AppID 每条测试都不同，避免撞「同一个
// AppID 已经绑过」那道闸）。
func botDingtalk(label string) bot.Bot {
	return bot.Bot{ID: "b-" + label, Platform: bot.PlatformDingtalk, Label: label, AppID: "ding-" + label, Secret: "s"}
}

// bindToConversation 造一条「把某个聊天接到一条已有对话上」的绑定。
func bindToConversation(convID string) bot.Binding {
	return bot.Binding{ChatID: "cid-" + convID, Kind: "group", Title: "测试群", ConversationID: convID}
}

// 侧栏那两枚来源标记是**现算**的：后端反查 `bots.json` 的绑定与 `schedules.json`
// 的目标 / 投递记录，不往 `conversations.json` 里存第二份。
//
// 这一组测的是「反查本身」，界面拿到的是列表接口里的 `bot` / `schedule` 两个字段。

// listOrigin 拉一次列表，返回指定对话 id 上的来源标记。
func listOrigin(t *testing.T, srv *Server, id string) (string, string, bool) {
	t.Helper()
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/conversations", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("code = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Conversations []struct {
			ID       string `json:"id"`
			Bot      string `json:"bot"`
			Schedule string `json:"schedule"`
		} `json:"conversations"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	for _, c := range body.Conversations {
		if c.ID == id {
			return c.Bot, c.Schedule, true
		}
	}
	return "", "", false
}

// 机器人投递出来的对话：列表里带 `bot`，值是「机器人名称 · 聊天名」。
func TestListConversationsMarksBotOrigin(t *testing.T) {
	f := newBotServer(t)
	id := "11111111-2222-4333-8444-555555555555"
	// 列表里要先有这一条（幽灵条目会被过滤：没转录、没标题、没进程）。
	writeTranscript(t, f.srv.d.HistoryDir, id, f.root)
	if err := f.conv.Ensure(conversationRecord(id, f.root)); err != nil {
		t.Fatal(err)
	}
	bot, err := f.srv.d.Bots.Add(botDingtalk("运维助手"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.srv.d.Bots.Bind(bot.ID, bindToConversation(id)); err != nil {
		t.Fatal(err)
	}

	got, sched, ok := listOrigin(t, f.srv, id)
	if !ok {
		t.Fatalf("对话 %s 不在列表里", id)
	}
	if got != "运维助手 · 测试群" {
		t.Fatalf("bot 标记 = %q，期望「运维助手 · 测试群」", got)
	}
	if sched != "" {
		t.Fatalf("没有任务时该为空，得到 %q", sched)
	}
}

// 自动化任务：`conversation` 与 `new-reuse` 钉在一条对话上，两者都要标；
// `new-each` 不钉任何一条，只能靠投递记录认出来。
func TestListConversationsMarksScheduleOrigin(t *testing.T) {
	f := newSchedServer(t)
	pinned := "11111111-2222-4333-8444-555555555555"
	reused := "22222222-3333-4444-8555-666666666666"
	each := "33333333-4444-4555-8666-777777777777"
	plain := "44444444-5555-4666-8777-888888888888"
	for _, id := range []string{pinned, reused, each, plain} {
		writeTranscript(t, f.srv.d.HistoryDir, id, f.root)
		if err := f.conv.Ensure(conversationRecord(id, f.root)); err != nil {
			t.Fatal(err)
		}
	}

	must := func(task schedule.Task) {
		t.Helper()
		if _, err := f.store.Create(task); err != nil {
			t.Fatal(err)
		}
	}
	must(schedule.Task{
		Name: "每日巡检", Prompt: "查磁盘", Workspace: f.root,
		Target: schedule.Target{Kind: schedule.TargetConversation, ConversationID: pinned},
		Rule:   schedule.Rule{Kind: schedule.KindDaily, Time: "09:00"},
	})
	must(schedule.Task{
		Name: "周报", Prompt: "写周报", Workspace: f.root,
		Target: schedule.Target{Kind: schedule.TargetNewReuse, ConversationID: reused},
		Rule:   schedule.Rule{Kind: schedule.KindDaily, Time: "10:00"},
	})
	eachTask, err := f.store.Create(schedule.Task{
		Name: "每次新建", Prompt: "跑一次", Workspace: f.root,
		Target: schedule.Target{Kind: schedule.TargetNewEach},
		Rule:   schedule.Rule{Kind: schedule.KindDaily, Time: "11:00"},
	})
	if err != nil {
		t.Fatal(err)
	}
	// `new-each` 的对话只有投递记录认得（`Target.ConversationID` 永远是空的）。
	if _, err := f.store.UpdateRun(eachTask.ID, func(x *schedule.Task) error {
		x.Deliveries = append(x.Deliveries, schedule.Delivery{ConversationID: each, Prompt: "跑一次"})
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	for id, want := range map[string]string{
		pinned: "每日巡检",
		reused: "周报",
		each:   "每次新建",
		plain:  "",
	} {
		_, got, ok := listOrigin(t, f.srv, id)
		if !ok {
			t.Fatalf("对话 %s 不在列表里", id)
		}
		if got != want {
			t.Fatalf("对话 %s 的 schedule 标记 = %q，期望 %q", id, got, want)
		}
	}
}

// 两者可以同时成立：任务投给一条绑过聊天的对话（`DeliverScheduledTask` 那条路
// 既会投递、也会把答复推回聊天）。两个标记必须**一起**出现，不能取其一。
func TestListConversationsMarksBotAndScheduleTogether(t *testing.T) {
	f := newBotServer(t)
	sch, err := schedule.Open(t.TempDir() + "/schedules.json")
	if err != nil {
		t.Fatal(err)
	}
	f.srv.d.Schedules = sch

	id := "11111111-2222-4333-8444-555555555555"
	writeTranscript(t, f.srv.d.HistoryDir, id, f.root)
	if err := f.conv.Ensure(conversationRecord(id, f.root)); err != nil {
		t.Fatal(err)
	}
	bot, err := f.srv.d.Bots.Add(botDingtalk("运维助手"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.srv.d.Bots.Bind(bot.ID, bindToConversation(id)); err != nil {
		t.Fatal(err)
	}
	if _, err := sch.Create(schedule.Task{
		Name: "每日巡检", Prompt: "查磁盘", Workspace: f.root,
		Target: schedule.Target{Kind: schedule.TargetConversation, ConversationID: id},
		Rule:   schedule.Rule{Kind: schedule.KindDaily, Time: "09:00"},
	}); err != nil {
		t.Fatal(err)
	}

	gotBot, gotSched, ok := listOrigin(t, f.srv, id)
	if !ok {
		t.Fatalf("对话 %s 不在列表里", id)
	}
	if gotBot == "" || gotSched != "每日巡检" {
		t.Fatalf("两个标记应同时出现，得到 bot=%q schedule=%q", gotBot, gotSched)
	}
}
