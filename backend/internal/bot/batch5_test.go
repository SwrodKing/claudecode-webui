package bot

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"ccweb/backend/internal/history"
)

func TestPendingDeliveryStoreLifecycle(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bots.json")
	s, _ := Open(path)
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "a", Secret: "s", Enabled: true}); err != nil {
		t.Fatal(err)
	}
	p1 := s.PutPendingDelivery(PendingDelivery{
		BotID: "b1", ChatID: "c1", Kind: "group", ConversationID: "conv-1", SessionID: "conv-1",
		Since: 3, At: time.Now(),
	})
	if p1.ID == "" {
		t.Fatal("应生成 pending id")
	}
	if !s.HasPendingDelivery(p1.ID) {
		t.Fatal("刚刚写入的记录应存在")
	}
	// 同一聊天的新消息替换旧记录。
	p2 := s.PutPendingDelivery(PendingDelivery{
		BotID: "b1", ChatID: "c1", Kind: "group", ConversationID: "conv-1", SessionID: "conv-1",
		Since: 7, At: time.Now(),
	})
	if p2.ID == p1.ID {
		t.Fatal("新记录应换新 id（防止恢复方误删）")
	}
	list := s.ListPendingDeliveries()
	if len(list) != 1 || list[0].ID != p2.ID || list[0].Since != 7 {
		t.Fatalf("pending = %+v", list)
	}
	// 重新打开仍能读回。
	s2, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := s2.ListPendingDeliveries(); len(got) != 1 || got[0].ID != p2.ID {
		t.Fatalf("重开 pending = %+v", got)
	}
	if s2.HasPendingDelivery(p1.ID) {
		t.Fatal("被替换的旧 id 不应还在")
	}
	s2.DeletePendingDelivery(p2.ID)
	if len(s2.ListPendingDeliveries()) != 0 {
		t.Fatal("删除后不应再有记录")
	}
}

func TestSupervisorRecoversPendingOnStart(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "a", Secret: "s", Enabled: true,
		Defaults: BotDefaults{Workspace: "/w/proj"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind("b1", Binding{ChatID: "c1", Kind: "group", Workspace: "/w/proj", ConversationID: "conv-1"}); err != nil {
		t.Fatal(err)
	}
	rec := s.PutPendingDelivery(PendingDelivery{
		BotID: "b1", ChatID: "c1", Kind: "group", ConversationID: "conv-1", SessionID: "conv-1",
		MsgID: "m1", Since: 2, At: time.Now(),
	})
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformDingtalk, fa)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})

	sup := NewSupervisor(s, &fakeDeliverer{}, "hist", nil)
	sup.UseAnswerProvider(AnswerProvider{After: func(dir, id string, since int) (string, error) {
		if id != "conv-1" || since != 2 {
			t.Errorf("After 参数 = %q %d", id, since)
		}
		return "重启前那一轮的答案", nil
	}})
	sup.Start()
	waitUntil(t, func() bool {
		fa.mu.Lock()
		defer fa.mu.Unlock()
		return len(fa.sent) == 1 && fa.sent[0] == "重启前那一轮的答案"
	}, "启动后补发答案")
	if s.HasPendingDelivery(rec.ID) {
		t.Fatal("补发成功后应删除待回复记录")
	}
	sup.Stop()
}

func TestSupervisorRecoveryRetriesUntilAnswer(t *testing.T) {
	origPoll := botRecoveryPoll
	botRecoveryPoll = 10 * time.Millisecond
	t.Cleanup(func() { botRecoveryPoll = origPoll })

	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "a", Secret: "s", Enabled: true,
		Defaults: BotDefaults{Workspace: "/w/proj"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind("b1", Binding{ChatID: "c1", Kind: "group", Workspace: "/w/proj", ConversationID: "conv-1"}); err != nil {
		t.Fatal(err)
	}
	s.PutPendingDelivery(PendingDelivery{
		BotID: "b1", ChatID: "c1", Kind: "group", ConversationID: "conv-1", SessionID: "conv-1", Since: 0, At: time.Now(),
	})
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformDingtalk, fa)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})

	var calls atomic.Int32
	sup := NewSupervisor(s, &fakeDeliverer{}, "hist", nil)
	sup.UseAnswerProvider(AnswerProvider{After: func(string, string, int) (string, error) {
		if calls.Add(1) == 1 {
			return "", history.ErrNoAnswer
		}
		return "晚到的答案", nil
	}})
	sup.Start()
	waitUntil(t, func() bool {
		fa.mu.Lock()
		defer fa.mu.Unlock()
		return len(fa.sent) == 1 && fa.sent[0] == "晚到的答案"
	}, "轮询到答案后补发")
	if calls.Load() < 2 {
		t.Fatalf("应重试过: calls=%d", calls.Load())
	}
	sup.Stop()
}

func TestSupervisorRecoveryDropsStaleAndRebound(t *testing.T) {
	origMax := botRecoveryMaxAge
	botRecoveryMaxAge = time.Minute
	t.Cleanup(func() { botRecoveryMaxAge = origMax })

	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "a", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind("b1", Binding{ChatID: "c1", Kind: "group", Workspace: "/w/proj", ConversationID: "conv-new"}); err != nil {
		t.Fatal(err)
	}
	stale := s.PutPendingDelivery(PendingDelivery{
		BotID: "b1", ChatID: "c1", Kind: "group", ConversationID: "conv-new", SessionID: "conv-new",
		At: time.Now().Add(-2 * time.Hour),
	})
	rebound := s.PutPendingDelivery(PendingDelivery{
		BotID: "b1", ChatID: "c2", Kind: "group", ConversationID: "conv-old", SessionID: "conv-old", At: time.Now(),
	})
	if _, err := s.Bind("b1", Binding{ChatID: "c2", Kind: "group", Workspace: "/w/proj", ConversationID: "conv-new"}); err != nil {
		t.Fatal(err)
	}
	// 改绑工作区会把 ConversationID 清空：旧 pending 同样应该被丢弃。
	if _, err := s.Bind("b1", Binding{ChatID: "c3", Kind: "group", Workspace: "/w/old", ConversationID: "conv-c3"}); err != nil {
		t.Fatal(err)
	}
	workspaceChanged := s.PutPendingDelivery(PendingDelivery{
		BotID: "b1", ChatID: "c3", Kind: "group", ConversationID: "conv-c3", SessionID: "conv-c3", At: time.Now(),
	})
	if _, err := s.Bind("b1", Binding{ChatID: "c3", Kind: "group", Workspace: "/w/new"}); err != nil {
		t.Fatal(err)
	}
	if _, bind, _ := s.FindByBotChat("b1", "c3"); bind.ConversationID != "" {
		t.Fatalf("改绑工作区后 ConversationID 应为空: %+v", bind)
	}
	sup := NewSupervisor(s, &fakeDeliverer{}, "hist", nil)
	sup.UseAnswerProvider(AnswerProvider{After: func(string, string, int) (string, error) {
		t.Error("过期 / 换绑的记录不应去读答案")
		return "", errors.New("unexpected")
	}})
	sup.Start()
	waitUntil(t, func() bool {
		return !s.HasPendingDelivery(stale.ID) && !s.HasPendingDelivery(rebound.ID) && !s.HasPendingDelivery(workspaceChanged.ID)
	}, "过期与换绑记录被丢弃")
	sup.Stop()
}

func TestTextApprovalOnPlatformWithoutButtons(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformDingtalk, Label: "钉钉", AppID: "a", Secret: "s",
		Defaults: BotDefaults{Workspace: "/w", ApproveInChat: true},
	}); err != nil {
		t.Fatal(err)
	}
	s.SetBindingChat("b1", "dm", "single", "老王", "", "conv-1", "u1")
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformDingtalk, fa)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})

	delivered := make(chan DeliverRequest, 1)
	sup := NewSupervisor(s, &fakeDeliverer{onDeliver: func(req DeliverRequest) (DeliverResult, error) {
		delivered <- req
		return DeliverResult{SessionID: "conv-1", ConversationID: "conv-1"}, nil
	}}, "", nil)
	approver := &fakeApprover{}
	sup.SetApprover(approver)
	if ok, err := sup.NotifyPermission(context.Background(), PermissionNotice{
		SessionID: "conv-1", RequestID: "r-1", Title: "Bash", Body: "rm -rf /tmp/x",
	}); err != nil || !ok {
		t.Fatalf("NotifyPermission = %v %v", ok, err)
	}
	fa.mu.Lock()
	sent := append([]string(nil), fa.sent...)
	fa.mu.Unlock()
	if len(sent) != 1 || !strings.Contains(sent[0], "回复「批准」或「拒绝」") || !strings.Contains(sent[0], "rm -rf /tmp/x") {
		t.Fatalf("应发文字审批提示: %v", sent)
	}
	b, _ := s.Get("b1")
	// 文字回复被审批状态机消费，不投递模型。
	sup.handleInbound(b, Inbound{ChatID: "dm", Kind: "single", SenderID: "u1", MsgID: "m1", Text: "批准"})
	select {
	case d := <-delivered:
		t.Fatalf("审批回复不该投递模型: %+v", d)
	case <-time.After(50 * time.Millisecond):
	}
	calls := approver.callsNow()
	if len(calls) != 1 || !calls[0].allow || calls[0].sessionID != "conv-1" || calls[0].requestID != "r-1" {
		t.Fatalf("审批回包 = %+v", calls)
	}
	fa.mu.Lock()
	last := fa.sent[len(fa.sent)-1]
	fa.mu.Unlock()
	if last != "已批准。" {
		t.Fatalf("回复 = %q", last)
	}
	// 后续普通消息恢复正常投递。
	sup.handleInbound(b, Inbound{ChatID: "dm", Kind: "single", SenderID: "u1", MsgID: "m2", Text: "看下磁盘"})
	select {
	case d := <-delivered:
		if d.Text != "看下磁盘" {
			t.Fatalf("deliver = %+v", d)
		}
	case <-time.After(time.Second):
		t.Fatal("审批完成后应恢复正常投递")
	}
}

func TestTextApprovalStaleInteraction(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformDingtalk, Label: "钉钉", AppID: "a", Secret: "s",
		Defaults: BotDefaults{Workspace: "/w", ApproveInChat: true},
	}); err != nil {
		t.Fatal(err)
	}
	s.SetBindingChat("b1", "dm", "single", "老王", "", "conv-1", "u1")
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformDingtalk, fa)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	approver := &fakeApprover{err: errors.New("already resolved")}
	sup.SetApprover(approver)
	if _, err := sup.NotifyPermission(context.Background(), PermissionNotice{SessionID: "conv-1", RequestID: "r-1", Title: "Bash"}); err != nil {
		t.Fatal(err)
	}
	b, _ := s.Get("b1")
	sup.handleInbound(b, Inbound{ChatID: "dm", Kind: "single", SenderID: "u1", MsgID: "m1", Text: "拒绝"})
	calls := approver.callsNow()
	if len(calls) != 1 || calls[0].allow {
		t.Fatalf("回包 = %+v", calls)
	}
	fa.mu.Lock()
	last := fa.sent[len(fa.sent)-1]
	fa.mu.Unlock()
	if !strings.Contains(last, "已失效或已在其他端处理") {
		t.Fatalf("失效提示 = %q", last)
	}
	// 状态已清理：再发普通消息正常投递（这里没有工作区会在 workspace 检查前返回，不会消费成审批）。
	sup.handleInbound(b, Inbound{ChatID: "dm", Kind: "single", SenderID: "u1", MsgID: "m2", Text: "批准"})
	if len(approver.callsNow()) != 1 {
		t.Fatal("清理后不该再次回包")
	}
}

func TestTextQuestionMultiSelectAndMultiQuestion(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "a", Secret: "s",
		Defaults: BotDefaults{Workspace: "/w", ApproveInChat: true},
	}); err != nil {
		t.Fatal(err)
	}
	s.SetBindingChat("b1", "oc_dm", "single", "老王", "", "conv-1", "ou")
	fc := &fakeCardAdapter{fakeAdapter: fakeAdapter{runC: make(chan struct{}, 1)}}
	registerAdapter(PlatformLark, fc)
	defer registerAdapter(PlatformLark, larkAdapter{})

	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	approver := &fakeApprover{}
	sup.SetApprover(approver)
	questions := []AskQuestion{
		{Question: "选颜色", Header: "颜色", MultiSelect: true, Options: []string{"红", "蓝", "绿"}},
		{Question: "确认?", Header: "确认", Options: []string{"是", "否"}},
	}
	if ok, err := sup.NotifyPermission(context.Background(), PermissionNotice{
		SessionID: "conv-1", RequestID: "r-q", Title: "模型提问", Questions: questions,
	}); err != nil || !ok {
		t.Fatalf("NotifyPermission = %v %v", ok, err)
	}
	if cards := fc.cardsNow(); len(cards) != 0 {
		t.Fatalf("多选 / 多题不该发卡片: %+v", cards)
	}
	fc.mu.Lock()
	first := fc.sent[len(fc.sent)-1]
	fc.mu.Unlock()
	if !strings.Contains(first, "颜色（1/2）") || !strings.Contains(first, "可多选") {
		t.Fatalf("第一题提示 = %q", first)
	}
	b, _ := s.Get("b1")
	sup.handleInbound(b, Inbound{ChatID: "oc_dm", Kind: "single", SenderID: "ou", MsgID: "m1", Text: "1, 绿"})
	if len(approver.callsNow()) != 0 {
		t.Fatal("还没答完第二题不该提交")
	}
	fc.mu.Lock()
	second := fc.sent[len(fc.sent)-1]
	fc.mu.Unlock()
	if !strings.Contains(second, "确认（2/2）") {
		t.Fatalf("第二题提示 = %q", second)
	}
	sup.handleInbound(b, Inbound{ChatID: "oc_dm", Kind: "single", SenderID: "ou", MsgID: "m2", Text: "是"})
	calls := approver.callsNow()
	if len(calls) != 1 || !calls[0].allow || calls[0].requestID != "r-q" {
		t.Fatalf("提交回包 = %+v", calls)
	}
	multi, ok := calls[0].answers["选颜色"].([]string)
	if !ok || strings.Join(multi, ",") != "红,绿" {
		t.Fatalf("多选答案 = %#v", calls[0].answers["选颜色"])
	}
	if calls[0].answers["确认?"] != "是" {
		t.Fatalf("单选答案 = %#v", calls[0].answers["确认?"])
	}
}

func TestParseInteractionReplies(t *testing.T) {
	for _, s := range []string{"批准", "同意", "yes", "OK。"} {
		if allow, ok := parseApprovalReply(s); !ok || !allow {
			t.Errorf("parseApprovalReply(%q) = %v %v", s, allow, ok)
		}
	}
	for _, s := range []string{"拒绝", "不同意", "no", "取消"} {
		if allow, ok := parseApprovalReply(s); !ok || allow {
			t.Errorf("parseApprovalReply(%q) = %v %v", s, allow, ok)
		}
	}
	if _, ok := parseApprovalReply("帮我看看日志"); ok {
		t.Fatal("普通文本不该被当成审批回复")
	}
	q := AskQuestion{Question: "颜色", MultiSelect: true, Options: []string{"红", "蓝"}}
	got := parseQuestionAnswer(q, "1, 自定义").([]string)
	if strings.Join(got, ",") != "红,自定义" {
		t.Fatalf("多选+自定义 = %v", got)
	}
	single := AskQuestion{Question: "确认", Options: []string{"是", "否"}}
	if v := parseQuestionAnswer(single, "2"); v != "否" {
		t.Fatalf("序号单选 = %v", v)
	}
	if v := parseQuestionAnswer(single, "否"); v != "否" {
		t.Fatalf("文字单选 = %v", v)
	}
	if v := parseQuestionAnswer(single, "再想想"); v != "再想想" {
		t.Fatalf("自定义单选 = %v", v)
	}
}

func TestTextQuestionCardUpdatedAfterTextReply(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "a", Secret: "s",
		Defaults: BotDefaults{Workspace: "/w", ApproveInChat: true},
	}); err != nil {
		t.Fatal(err)
	}
	s.SetBindingChat("b1", "oc_dm", "single", "老王", "", "conv-1", "ou")
	fc := &fakeCardAdapter{fakeAdapter: fakeAdapter{runC: make(chan struct{}, 1)}}
	registerAdapter(PlatformLark, fc)
	defer registerAdapter(PlatformLark, larkAdapter{})
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	approver := &fakeApprover{}
	sup.SetApprover(approver)
	if _, err := sup.NotifyPermission(context.Background(), PermissionNotice{
		SessionID: "conv-1", RequestID: "r-q", Title: "模型提问",
		Questions: []AskQuestion{{Question: "确认?", Options: []string{"是", "否"}}},
	}); err != nil {
		t.Fatal(err)
	}
	cards := fc.cardsNow()
	if len(cards) != 1 {
		t.Fatalf("应先发一张选项卡片: %d", len(cards))
	}
	b, _ := s.Get("b1")
	sup.handleInbound(b, Inbound{ChatID: "oc_dm", Kind: "single", SenderID: "ou", MsgID: "m1", Text: "2"})
	if calls := approver.callsNow(); len(calls) != 1 || calls[0].answers["确认?"] != "否" {
		t.Fatalf("回包 = %+v", calls)
	}
	fc.mu.Lock()
	updated := append([]string(nil), fc.updated...)
	fc.mu.Unlock()
	if len(updated) != 1 || updated[0] != "om_card_1" {
		t.Fatalf("文字回答后应更新原卡片摘掉按钮: %v", updated)
	}
	sup.mu.Lock()
	_, still := sup.cards["r-q"]
	sup.mu.Unlock()
	if still {
		t.Fatal("卡片记录应已删除")
	}
}

func TestNewCommandClearsTextInteraction(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformDingtalk, Label: "钉钉", AppID: "a", Secret: "s",
		Defaults: BotDefaults{Workspace: "/w", ApproveInChat: true},
	}); err != nil {
		t.Fatal(err)
	}
	s.SetBindingChat("b1", "dm", "single", "老王", "", "conv-1", "u1")
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformDingtalk, fa)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})

	delivered := make(chan DeliverRequest, 2)
	sup := NewSupervisor(s, &fakeDeliverer{onDeliver: func(req DeliverRequest) (DeliverResult, error) {
		delivered <- req
		return DeliverResult{SessionID: "conv-2", ConversationID: "conv-2"}, nil
	}}, "", nil)
	approver := &fakeApprover{}
	sup.SetApprover(approver)
	if _, err := sup.NotifyPermission(context.Background(), PermissionNotice{SessionID: "conv-1", RequestID: "r-1", Title: "Bash"}); err != nil {
		t.Fatal(err)
	}
	b, _ := s.Get("b1")
	sup.handleInbound(b, Inbound{ChatID: "dm", Kind: "single", SenderID: "u1", MsgID: "m1", Text: "/new"})
	// 旧审批文字状态已清：下一条「批准」应作为新对话普通消息投递，而不是回包。
	sup.handleInbound(b, Inbound{ChatID: "dm", Kind: "single", SenderID: "u1", MsgID: "m2", Text: "批准"})
	select {
	case d := <-delivered:
		if d.Text != "批准" || d.ConversationID != "" {
			t.Fatalf("deliver = %+v", d)
		}
	case <-time.After(time.Second):
		t.Fatal("/new 之后普通消息应投递")
	}
	if len(approver.callsNow()) != 0 {
		t.Fatalf("旧审批状态不该再回包: %+v", approver.callsNow())
	}
}
