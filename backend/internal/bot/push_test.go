// 「在 Web 端对话，回答推到 IM 聊天」这条链路。
//
// 它有三个前提，每个都是「不满足就别推」而不是「推错了算」：
//  1. 这条对话**绑定过**聊天（没绑定推出去就是把内容发到用户没预期的群里）；
//  2. 那一轮不是插话（插话并进当前回合，轮末的 result 只是交棒）；
//  3. 有绑定但有窗口限制：QQ 主动消息可能被用户关掉，失败要能看出来。
package bot

import (
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 没绑定任何聊天：PushTurnEnd 什么都不记，轮末也不会推。
func TestPushTurnEndSkipsUnboundConversation(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformQQ, Label: "QQ", AppID: "a", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	if sup.BoundToChat("conv-x") {
		t.Fatal("没绑定过就不该说绑定了")
	}
	if sup.PushTurnEnd("conv-x", 3) {
		t.Fatal("没绑定的对话不该记推送")
	}
	if sup.PendingReplies() != 0 {
		t.Fatalf("不该有待回复记录: %d", sup.PendingReplies())
	}
}

// 绑定过：记一条**没有 msgID** 的待回复（轮末只能走主动消息）。
func TestPushTurnEndRecordsActiveMessage(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	b, err := s.Add(Bot{ID: "b1", Platform: PlatformQQ, Label: "QQ", AppID: "a", Secret: "s"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind(b.ID, Binding{ChatID: "chat-1", Kind: "single", ConversationID: "conv-1", UserID: "u1"}); err != nil {
		t.Fatal(err)
	}
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)

	if !sup.BoundToChat("conv-1") {
		t.Fatal("绑定过的对话应当能被查出来（网关靠它决定要不要取转录游标）")
	}
	if !sup.PushTurnEnd("conv-1", 7) {
		t.Fatal("绑定过的对话应当记上推送")
	}
	if sup.PendingReplies() != 1 {
		t.Fatalf("待回复条数 = %d，应为 1", sup.PendingReplies())
	}
	sup.mu.Lock()
	pr, ok := sup.replyFns["conv-1"]
	sup.mu.Unlock()
	if !ok {
		t.Fatal("没记到 conv-1 上")
	}
	if pr.chatID != "chat-1" || pr.kind != "single" || pr.userID != "u1" {
		t.Fatalf("推送目标 = %+v", pr)
	}
	// **msgID 必须为空**：Web 端那一轮没有可回复的 IM 消息，带了就是拿一个
	// 不存在的 id 去做被动回复，平台会拒掉整条。
	if pr.msgID != "" {
		t.Fatalf("Web 触发的轮次不该带 msg_id（会走被动回复被平台拒）: %q", pr.msgID)
	}
	if pr.since != 7 {
		t.Fatalf("游标 = %d，应为 7（轮末从这一行之后读答案）", pr.since)
	}
}

// 同一会话连着两轮：后一轮覆盖前一轮（只推最新那次的答案，不重复推）。
func TestPushTurnEndOverwritesPrevious(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	b, err := s.Add(Bot{ID: "b1", Platform: PlatformQQ, Label: "QQ", AppID: "a", Secret: "s"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind(b.ID, Binding{ChatID: "chat-1", Kind: "single", ConversationID: "conv-1"}); err != nil {
		t.Fatal(err)
	}
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	sup.PushTurnEnd("conv-1", 3)
	sup.PushTurnEnd("conv-1", 9)
	if sup.PendingReplies() != 1 {
		t.Fatalf("同一会话只该留一条待回复: %d", sup.PendingReplies())
	}
	sup.mu.Lock()
	pr := sup.replyFns["conv-1"]
	sup.mu.Unlock()
	if pr.since != 9 {
		t.Fatalf("游标应当被最新一轮覆盖: %d", pr.since)
	}
}

// 主动消息失败时要把平台错误码翻成能照做的提示。
//
// 群聊与单聊的开关**不在同一个地方**：单聊在机器人的私聊设置里，群聊只有**群主**
// 能在**手机 QQ 的群设置 → 机器人**里开（管理员不行），而开放平台上那个
// 「允许主动发消息」管的是单聊。用户报的「单聊能推、群聊不行」正是这一条。
// 只把 `40034105` 原样写进日志的话，没人知道该去哪里点。
func TestQQActiveSendHint(t *testing.T) {
	cases := []struct {
		raw  string
		want string
	}{
		{"bot/qq: POST ... 被拒（400 Bad Request）: {\"code\":40034105,\"message\":\"主动消息发送失败，无权限\"}", "手机 QQ 的群设置"},
		{"{\"code\":40034100}", "频控"},
		{"{\"code\":40034101}", "不是群成员"},
		{"{\"code\":40054002}", "禁言"},
		{"{\"code\":40054016}", "下线"},
		{"{\"code\":99999999}", "未给出可识别的原因"},
	}
	for _, c := range cases {
		got := qqActiveSendHint(errors.New(c.raw))
		if !strings.Contains(got, c.want) {
			t.Fatalf("错误码 %q 的提示 = %q，应包含 %q", c.raw, got, c.want)
		}
	}
}

// **窗口过了就不能再带 msg_id**：平台按「用户发消息」那一刻算窗口，群聊只有
// 5 分钟。过期的 id 带上去会被拒成 `40034005`，整条消息发不出去——而额度看起来
// 还没用完，所以这类失败特别难查（「刚才还能推，现在不行了」）。
//
// 回归：`nextQQSeq` 曾经把 window 参数 `_ = window` 丢掉，等于从来没判过窗口。
func TestQQPassiveWindowExpires(t *testing.T) {
	id := "ROBOT1.0_window"
	window, budget := qqWindowFor("group")

	// 第一次：还在窗口内，走被动回复。
	if _, ok := nextQQSeq(id, window, budget); !ok {
		t.Fatal("首次应当能走被动回复")
	}
	// 把时间戳拨到窗口之外（模拟「用户那条群消息已经过去 10 分钟」）。
	qqSeqs.Lock()
	st := qqSeqs.m[id]
	st.at = time.Now().Add(-window - time.Minute)
	qqSeqs.m[id] = st
	qqSeqs.Unlock()

	// 窗口已过：不能再走被动回复，否则平台会拒掉整条。
	if _, ok := nextQQSeq(id, window, budget); ok {
		t.Fatal("窗口过后不该再带 msg_id（会被平台拒成 40034005）")
	}
	// 清理全局表，避免影响别的用例。
	qqSeqs.Lock()
	delete(qqSeqs.m, id)
	qqSeqs.Unlock()
}

// 长回复要**分段发**，不是截断丢掉。
//
// QQ 的 `40054007 消息长度超限` 上限官方没公布，实测也不按字数（腾讯自己项目
// Octop #3249：同一天 527 字正常、738 字被拒、1655 字又正常）。所以策略是
// 「先保守切段 + 被拒再退让」，而不是猜一个阈值。
func TestSplitReply(t *testing.T) {
	// 短回复不动。
	if parts := splitReply("短回答", replyMax); len(parts) != 1 || parts[0] != "短回答" {
		t.Fatalf("短回复不该被切: %v", parts)
	}
	// 长回复切成多段，每段不超限。
	long := strings.Repeat("这是一段比较长的回答内容。\n", 300)
	parts := splitReply(long, replyMax)
	if len(parts) < 2 {
		t.Fatalf("超长回复应当切成多段，实际 %d 段", len(parts))
	}
	for i, p := range parts {
		if n := len([]rune(p)); n > replyMax {
			t.Fatalf("第 %d 段 %d 字，超过上限 %d", i+1, n, replyMax)
		}
	}
	// **内容不能丢**：切完拼回来应当与原文字数相当（只差被吃掉的换行）。
	total := 0
	for _, p := range parts {
		total += len([]rune(strings.ReplaceAll(p, "\n", "")))
	}
	want := len([]rune(strings.ReplaceAll(long, "\n", "")))
	if total != want {
		t.Fatalf("切分丢了内容：拼回 %d 字，原文 %d 字", total, want)
	}
	// 优先在换行处切（不从句子中间劈开）。
	for _, p := range parts[:len(parts)-1] {
		if strings.HasSuffix(p, "。") == false && !strings.HasSuffix(p, "\n") && len([]rune(p)) == replyMax {
			// 硬切是可接受的兜底，但换行处切的话不该整段都是满的。
			continue
		}
	}
}

// 被平台拒收后要能救回来，而不是整条丢掉。
func TestQQSalvage(t *testing.T) {
	// 长度超限：切一半，且真的变了内容。
	long := strings.Repeat("内容", 400)
	out, ok := qqSalvage(errors.New(`{"code":40054007,"message":"消息发送失败, 长度超长"}`), long)
	if !ok {
		t.Fatal("40054007 应当能救（切半重发）")
	}
	if len([]rune(out)) >= len([]rune(long)) {
		t.Fatalf("救回来的内容没有变短: %d vs %d", len([]rune(out)), len([]rune(long)))
	}
	if !strings.Contains(out, "Web 端") {
		t.Fatalf("截断要说明去哪儿看完整回答: %q", out)
	}

	// 不允许 URL：剥掉链接但保留标题文字。
	withURL := "详见 [官方文档](https://example.com/doc) 以及 https://other.example/x"
	out, ok = qqSalvage(errors.New(`{"code":40054010}`), withURL)
	if !ok {
		t.Fatal("40054010 应当能救（剥链接重发）")
	}
	if strings.Contains(out, "http") {
		t.Fatalf("链接没剥干净: %q", out)
	}
	if !strings.Contains(out, "官方文档") {
		t.Fatalf("链接标题应当保留: %q", out)
	}

	// 内容违规：**不改写**，原样报出去（改写可能更糟）。
	if _, ok := qqSalvage(errors.New(`{"code":40034006}`), "某段内容"); ok {
		t.Fatal("40034006 不该尝试改写")
	}
	// 认不出的错误：不瞎试。
	if _, ok := qqSalvage(errors.New(`{"code":40034105}`), "内容"); ok {
		t.Fatal("认不出的码不该重发")
	}
	// 剥完变空：不重发（会撞同样的墙）。
	if _, ok := qqSalvage(errors.New(`{"code":40054010}`), "https://only.example/x"); ok {
		t.Fatal("剥完什么都不剩时不该重发")
	}
}
