package bot

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAccessPolicyNormalizeAndPublic(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "bots.json"))
	if err != nil {
		t.Fatal(err)
	}
	b, err := s.Add(Bot{
		ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "a", Secret: "s",
		Access: AccessPolicy{
			Mode:         " AllowList ",
			AllowedUsers: []string{" u1 ", "u1", "", "u2"},
			AllowedChats: []string{" c1 "},
		},
	})
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	if b.Access.Mode != AccessModeAllowlist || strings.Join(b.Access.AllowedUsers, ",") != "u1,u2" ||
		strings.Join(b.Access.AllowedChats, ",") != "c1" {
		t.Fatalf("access 未归一: %+v", b.Access)
	}
	pub := b.Public()
	if pub.Access.Mode != "allowlist" || len(pub.Access.AllowedUsers) != 2 || pub.Access.AllowedChats[0] != "c1" {
		t.Fatalf("PublicAccess = %+v", pub.Access)
	}
	// 克隆必须深拷贝名单：外部改切片不能改到 store 里。
	pub.Access.AllowedUsers[0] = "hacked"
	got, _ := s.Get("b1")
	if got.Access.AllowedUsers[0] != "u1" {
		t.Fatalf("Public 与 store 共享了切片: %+v", got.Access)
	}
	// 不支持的访问模式要拒绝。
	if _, err := s.Add(Bot{
		ID: "b2", Platform: PlatformQQ, Label: "QQ", AppID: "q", Secret: "s",
		Access: AccessPolicy{Mode: "everyone"},
	}); err == nil {
		t.Fatal("未知访问模式应报错")
	}
	// 默认 open 在 Public 里显示成 open，空名单序列化为空数组（不是 null）。
	b2, err := s.Add(Bot{ID: "b3", Platform: PlatformQQ, Label: "QQ", AppID: "q2", Secret: "s"})
	if err != nil {
		t.Fatal(err)
	}
	p2 := b2.Public()
	if p2.Access.Mode != "open" || p2.Access.AllowedUsers == nil || p2.Access.AllowedChats == nil {
		t.Fatalf("默认访问控制 = %+v", p2.Access)
	}
}

func TestAccessAllows(t *testing.T) {
	cases := []struct {
		name    string
		p       AccessPolicy
		chatID  string
		sender  string
		allowed bool
	}{
		{"open", AccessPolicy{}, "c1", "u1", true},
		{"allowlist empty denies all", AccessPolicy{Mode: AccessModeAllowlist}, "c1", "u1", false},
		{"users only", AccessPolicy{Mode: AccessModeAllowlist, AllowedUsers: []string{"u1"}}, "c1", "u1", true},
		{"users only miss", AccessPolicy{Mode: AccessModeAllowlist, AllowedUsers: []string{"u1"}}, "c1", "u2", false},
		{"chats only", AccessPolicy{Mode: AccessModeAllowlist, AllowedChats: []string{"c1"}}, "c1", "u2", true},
		{"chats only miss", AccessPolicy{Mode: AccessModeAllowlist, AllowedChats: []string{"c1"}}, "c2", "u1", false},
		{"both match", AccessPolicy{Mode: AccessModeAllowlist, AllowedUsers: []string{"u1"}, AllowedChats: []string{"c1"}}, "c1", "u1", true},
		{"both user miss", AccessPolicy{Mode: AccessModeAllowlist, AllowedUsers: []string{"u1"}, AllowedChats: []string{"c1"}}, "c1", "u2", false},
		{"empty sender in allowlist", AccessPolicy{Mode: AccessModeAllowlist, AllowedUsers: []string{"u1"}}, "c1", "", false},
	}
	for _, tc := range cases {
		if got := accessAllows(tc.p, tc.chatID, tc.sender); got != tc.allowed {
			t.Errorf("%s: accessAllows = %v, want %v", tc.name, got, tc.allowed)
		}
	}
}

func TestParseChatCommand(t *testing.T) {
	cases := []struct {
		text string
		name string
		arg  string
		ok   bool
	}{
		{"/stop", "stop", "", true},
		{"/STOP", "stop", "", true},
		{"/stop@mybot", "stop", "", true},
		{"/help", "help", "", true},
		{"/status", "status", "", true},
		{"/new", "new", "", true},
		{"/new 周报整理", "new", "周报整理", true},
		{"/clear", "", "", false},
		{"帮我看下 /stop", "", "", false},
		{"", "", "", false},
	}
	for _, tc := range cases {
		cmd, ok := parseChatCommand(tc.text)
		if ok != tc.ok || cmd.Name != tc.name || cmd.Arg != tc.arg {
			t.Errorf("parseChatCommand(%q) = %+v %v, want %q %q %v", tc.text, cmd, ok, tc.name, tc.arg, tc.ok)
		}
	}
}

type fakeController struct {
	*fakeDeliverer
	status     ChatControlResult
	statusErr  error
	stopResult ChatControlResult
	stopErr    error
	stopCalls  int
	statusReqs []ChatControlRequest
}

func (c *fakeController) StopBotChat(_ context.Context, req ChatControlRequest) (ChatControlResult, error) {
	c.stopCalls++
	if c.stopErr != nil {
		return ChatControlResult{}, c.stopErr
	}
	return c.stopResult, nil
}

func (c *fakeController) BotChatStatus(_ context.Context, req ChatControlRequest) (ChatControlResult, error) {
	c.statusReqs = append(c.statusReqs, req)
	if c.statusErr != nil {
		return ChatControlResult{}, c.statusErr
	}
	res := c.status
	if res.ConversationID == "" {
		res.ConversationID = req.ConversationID
	}
	return res, nil
}

func waitSent(t *testing.T, fa *fakeAdapter, want string) string {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		fa.mu.Lock()
		sent := append([]string(nil), fa.sent...)
		fa.mu.Unlock()
		for _, s := range sent {
			if strings.Contains(s, want) {
				return s
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	fa.mu.Lock()
	defer fa.mu.Unlock()
	t.Fatalf("没有等到包含 %q 的回复，已发送: %v", want, fa.sent)
	return ""
}

func TestSupervisorAccessPolicyFiltersInboundAndCommands(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "a", Secret: "s", Enabled: true,
		Defaults: BotDefaults{Workspace: "/w/proj"},
		Access:   AccessPolicy{Mode: AccessModeAllowlist, AllowedUsers: []string{"u-ok"}},
	}); err != nil {
		t.Fatal(err)
	}
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformDingtalk, fa)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})

	gotC := make(chan DeliverRequest, 2)
	sup := NewSupervisor(s, &fakeDeliverer{onDeliver: func(req DeliverRequest) (DeliverResult, error) {
		gotC <- req
		return DeliverResult{SessionID: "conv-1", ConversationID: "conv-1"}, nil
	}}, "", nil)
	b, _ := s.Get("b1")

	// 白名单外的消息：不投递、不回复、不点状态表情。
	sup.handleInbound(b, Inbound{ChatID: "c1", Kind: "group", SenderID: "u-bad", MsgID: "m0", Text: "/help"})
	select {
	case d := <-gotC:
		t.Fatalf("白名单外不该投递: %+v", d)
	case <-time.After(80 * time.Millisecond):
	}
	fa.mu.Lock()
	if len(fa.sent) != 0 {
		t.Fatalf("白名单外不该回复: %v", fa.sent)
	}
	fa.mu.Unlock()

	// 白名单内：/help 不投递模型，直接回命令清单。
	sup.handleInbound(b, Inbound{ChatID: "c1", Kind: "group", SenderID: "u-ok", MsgID: "m1", Text: "/help"})
	select {
	case d := <-gotC:
		t.Fatalf("/help 不该投递模型: %+v", d)
	case <-time.After(80 * time.Millisecond):
	}
	help := waitSent(t, fa, "/stop")
	if !strings.Contains(help, "/status") {
		t.Fatalf("帮助不完整: %q", help)
	}

	// 白名单内普通消息正常投递。
	sup.handleInbound(b, Inbound{ChatID: "c1", Kind: "group", SenderID: "u-ok", MsgID: "m2", Text: "看下磁盘"})
	select {
	case d := <-gotC:
		if d.Text != "看下磁盘" {
			t.Fatalf("投递 = %+v", d)
		}
	case <-time.After(time.Second):
		t.Fatal("白名单内消息应当投递")
	}
}

func TestSupervisorCommandsStatusNewStop(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "a", Secret: "s", Enabled: true,
		Defaults: BotDefaults{Workspace: "/w/default", Model: "m1", Provider: "p1", PermissionMode: "readOnly"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind("b1", Binding{ChatID: "c1", Kind: "group", Title: "运维群", Workspace: "/w/other", ConversationID: "conv-1"}); err != nil {
		t.Fatal(err)
	}
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformDingtalk, fa)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})

	deliver := &fakeDeliverer{onDeliver: func(req DeliverRequest) (DeliverResult, error) {
		next := req.ConversationID
		if next == "" {
			next = "conv-2"
		}
		return DeliverResult{SessionID: next, ConversationID: next, Since: 1}, nil
	}}
	ctrl := &fakeController{
		fakeDeliverer: deliver,
		status: ChatControlResult{
			Title: "旧对话", SessionState: "busy", PendingApprovals: 1,
			Provider: "p1", Model: "m1", Effort: "high", PermissionMode: "workspaceEdit", Mode: "minimal",
		},
		stopResult: ChatControlResult{Stopped: true},
	}
	sup := NewSupervisor(s, ctrl, "", nil)
	s.SetState("b1", StateOnline, "")
	b, _ := s.Get("b1")
	setState := func(bot Bot) Bot { return bot }

	// /status 展示绑定工作区、对话、运行状态、模型与待处理审批。
	sup.handleInbound(setState(b), Inbound{ChatID: "c1", Kind: "group", SenderID: "u1", MsgID: "s1", Text: "/status"})
	status := waitSent(t, fa, "运行状态")
	for _, want := range []string{"已连接", "/w/other", "旧对话", "运行中", "1 个待处理审批", "p1/m1", "workspaceEdit", "极简模式"} {
		if !strings.Contains(status, want) {
			t.Fatalf("/status 缺 %q:\n%s", want, status)
		}
	}

	// /new 在任务运行中要拒绝，不能把正在跑的任务悄悄丢掉。
	fa.mu.Lock()
	before := len(fa.sent)
	fa.mu.Unlock()
	sup.handleInbound(setState(b), Inbound{ChatID: "c1", Kind: "group", SenderID: "u1", MsgID: "s2", Text: "/new 新标题"})
	waitSent(t, fa, "请先发送 /stop")
	if _, bind, _ := s.FindByBotChat("b1", "c1"); bind.ConversationID != "conv-1" {
		t.Fatalf("拒绝 /new 时不该清掉绑定: %+v", bind)
	}
	_ = before

	// 空闲时 /new 清掉旧对话并记住一次性标题，下一条消息用它新建对话。
	ctrl.status.SessionState = "ready"
	sup.handleInbound(setState(b), Inbound{ChatID: "c1", Kind: "group", SenderID: "u1", MsgID: "s3", Text: "/new 新标题"})
	waitSent(t, fa, "已新建对话")
	_, bind, _ := s.FindByBotChat("b1", "c1")
	if bind.ConversationID != "" || bind.NextTitle != "新标题" {
		t.Fatalf("ResetConversation 后绑定 = %+v", bind)
	}
	// 下一条普通消息：投递必须带新标题，新对话落定后 NextTitle 被消费掉。
	sup.handleInbound(setState(b), Inbound{ChatID: "c1", Kind: "group", SenderID: "u1", Title: "运维群", MsgID: "s4", Text: "开始"})
	waitUntil(t, func() bool {
		_, bind, _ := s.FindByBotChat("b1", "c1")
		return bind.ConversationID == "conv-2"
	}, "新对话回填")
	_, bind, _ = s.FindByBotChat("b1", "c1")
	if bind.NextTitle != "" {
		t.Fatalf("NextTitle 应在新建后清空: %+v", bind)
	}

	// /stop：有在跑的回合 → 中断并摘掉待回复，回「已停止当前任务」。
	sup.handleInbound(setState(b), Inbound{ChatID: "c1", Kind: "group", SenderID: "u1", MsgID: "s5", Text: "跑个长任务"})
	waitUntil(t, func() bool { return sup.PendingReplies() == 1 }, "产生待回复")
	sup.handleInbound(setState(b), Inbound{ChatID: "c1", Kind: "group", SenderID: "u1", MsgID: "s6", Text: "/stop"})
	waitSent(t, fa, "已停止当前任务")
	if ctrl.stopCalls != 1 || sup.PendingReplies() != 0 {
		t.Fatalf("stopCalls=%d pending=%d", ctrl.stopCalls, sup.PendingReplies())
	}

	// 没有任务时 /stop 如实回答。
	ctrl.stopResult.Stopped = false
	sup.handleInbound(setState(b), Inbound{ChatID: "c1", Kind: "group", SenderID: "u1", MsgID: "s7", Text: "/stop"})
	waitSent(t, fa, "当前没有在运行的任务")
}

func TestSupervisorCommandsDisabledAndHelp(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "a", Secret: "s", Enabled: true,
		Access: AccessPolicy{DenyCommands: true},
	}); err != nil {
		t.Fatal(err)
	}
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformDingtalk, fa)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})
	delivered := make(chan struct{}, 1)
	sup := NewSupervisor(s, &fakeDeliverer{onDeliver: func(DeliverRequest) (DeliverResult, error) {
		delivered <- struct{}{}
		return DeliverResult{}, nil
	}}, "", nil)
	b, _ := s.Get("b1")
	sup.handleInbound(b, Inbound{ChatID: "c1", Kind: "group", SenderID: "u1", MsgID: "m1", Text: "/stop"})
	waitSent(t, fa, "聊天命令已关闭")
	select {
	case <-delivered:
		t.Fatal("关闭命令后也不该把命令交给模型")
	case <-time.After(50 * time.Millisecond):
	}
}

func waitUntil(t *testing.T, cond func() bool, what string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("等待超时: %s", what)
}
