package bot

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestStoreAddUpdateBindingAndSecretMask(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "bots.json")
	s, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	b, err := s.Add(Bot{ID: "b1", Platform: PlatformDingtalk, Label: "运维群", AppID: "ding123", Secret: "supersecretvalue", Enabled: true})
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	if b.ID != "b1" {
		t.Fatalf("id = %q", b.ID)
	}
	// 同一平台同一 AppID 不能加第二条。
	if _, err := s.Add(Bot{ID: "b2", Platform: PlatformDingtalk, Label: "重复", AppID: "ding123", Secret: "x"}); err == nil {
		t.Fatal("重复 AppID 应当报错")
	}

	// 密钥不回传：Public 只有脱敏串。
	pub := s.List()[0].Public()
	if pub.SecretMask == "supersecretvalue" || pub.SecretMask == "" {
		t.Fatalf("SecretMask = %q，必须脱敏且非空", pub.SecretMask)
	}
	if !pub.SecretSet {
		t.Fatal("SecretSet 应为 true")
	}

	// 改配置：secret 留空表示不覆盖；默认设置一起写进去。
	if _, err := s.Update("b1", Bot{
		Label: "新名字", AppID: "ding123", Enabled: true,
		Defaults: BotDefaults{
			Workspace: "/w/proj", PermissionMode: "readOnly", Provider: "p", Model: "m", Effort: "high", Mode: "minimal",
		},
	}); err != nil {
		t.Fatalf("Update: %v", err)
	}
	got, _ := s.Get("b1")
	if got.Secret != "supersecretvalue" {
		t.Fatalf("留空 secret 不该覆盖，得到 %q", got.Secret)
	}
	if got.Label != "新名字" {
		t.Fatalf("label = %q", got.Label)
	}
	if got.Defaults.Workspace != "/w/proj" || got.Defaults.PermissionMode != "readOnly" ||
		got.Defaults.Model != "m" || got.Defaults.Effort != "high" || got.Defaults.Mode != "minimal" {
		t.Fatalf("默认设置没存下来: %+v", got.Defaults)
	}

	// 绑定。
	bind, err := s.Bind("b1", Binding{ChatID: "cid1", Kind: "group", Title: "测试群", Workspace: "/w/proj"})
	if err != nil {
		t.Fatalf("Bind: %v", err)
	}
	if bind.ID == "" || bind.BotID != "b1" {
		t.Fatalf("绑定 = %+v", bind)
	}
	owner, got2, ok := s.FindByChat("cid1")
	if !ok || owner.ID != "b1" || got2.Workspace != "/w/proj" {
		t.Fatalf("FindByChat = %+v %+v %v", owner, got2, ok)
	}
	// 首次投递后回填对话：同一个工作区重新保存不能把它清掉。
	s.SetBindingConversation("b1", "cid1", "group", "测试群", "/w/proj", "conv-1")
	if _, got3, _ := s.FindByChat("cid1"); got3.ConversationID != "conv-1" {
		t.Fatalf("回填对话 = %+v", got3)
	}
	if _, err := s.Bind("b1", Binding{ChatID: "cid1", Kind: "group", Workspace: "/w/proj"}); err != nil {
		t.Fatalf("重绑: %v", err)
	}
	if n := len(s.List()[0].Bindings); n != 1 {
		t.Fatalf("绑定条数 = %d，应为 1", n)
	}
	if _, got4, _ := s.FindByChat("cid1"); got4.ConversationID != "conv-1" {
		t.Fatalf("同一工作区重新保存不该丢掉对话: %+v", got4)
	}
	// 换工作区：对话要清掉（新项目里那条对话不该继续用）。
	if _, err := s.Bind("b1", Binding{ChatID: "cid1", Kind: "group", Workspace: "/w/other"}); err != nil {
		t.Fatalf("改工作区: %v", err)
	}
	if _, got5, _ := s.FindByChat("cid1"); got5.ConversationID != "" || got5.Workspace != "/w/other" {
		t.Fatalf("换工作区后 = %+v", got5)
	}
	if got := s.ConversationsInUse(); len(got) != 0 {
		t.Fatalf("ConversationsInUse = %v", got)
	}

	// 落盘后重新打开，配置还在、运行态不在。
	s.SetState("b1", StateOnline, "")
	s2, err := Open(path)
	if err != nil {
		t.Fatalf("重新 Open: %v", err)
	}
	list := s2.List()
	if len(list) != 1 || list[0].Label != "新名字" || len(list[0].Bindings) != 1 {
		t.Fatalf("重新读回 = %+v", list)
	}
	if list[0].State != StateOffline {
		t.Fatalf("运行态不该落盘，state = %q", list[0].State)
	}

	// 删除机器人。
	if err := s2.Remove("b1"); err != nil {
		t.Fatalf("Remove: %v", err)
	}
	if _, ok := s2.Get("b1"); ok {
		t.Fatal("删除后不该还能读到")
	}
	if err := s2.Remove("b1"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("删除不存在的应为 ErrNotFound，得到 %v", err)
	}
}

// `/clear` 换了会话 id 之后，绑定要跟着改指：不改的话机器人下一句话会
// `--resume 旧 id`，把用户刚清掉的上下文读回来，而新对话永远收不到消息。
func TestRekeyConversationMovesBindingsAndCursor(t *testing.T) {
	path := filepath.Join(t.TempDir(), "bots.json")
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "ding1", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind("b1", Binding{ChatID: "cid1", Kind: "group", Workspace: "/w/p", ConversationID: "old"}); err != nil {
		t.Fatal(err)
	}
	// 另一条聊天绑的是**别的**对话：迁移不该顺手改它。
	if _, err := s.Bind("b1", Binding{ChatID: "cid2", Kind: "group", Workspace: "/w/p", ConversationID: "other"}); err != nil {
		t.Fatal(err)
	}
	s.SetCursor("old", 42)

	if n := s.RekeyConversation("old", "new"); n != 1 {
		t.Fatalf("改动的绑定条数 = %d，期望 1", n)
	}
	if _, got, _ := s.FindByChat("cid1"); got.ConversationID != "new" {
		t.Fatalf("绑定没改指: %+v", got)
	}
	if _, keep, _ := s.FindByChat("cid2"); keep.ConversationID != "other" {
		t.Fatalf("别的对话被误改: %+v", keep)
	}
	if got := s.Cursor("new"); got != 42 {
		t.Fatalf("游标没搬过去: %d", got)
	}

	// 落盘之后仍在（重启不会指回旧 id）。
	again, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, got, _ := again.FindByChat("cid1"); got.ConversationID != "new" {
		t.Fatalf("重新读回 = %+v", got)
	}
	if _, _, ok := again.FindByConversation("old"); ok {
		t.Fatal("旧 id 不该还反查得到聊天")
	}
	// 同一个 id、空 id 都什么都不做。
	if n := again.RekeyConversation("new", "new"); n != 0 {
		t.Fatalf("同 id 迁移应返回 0，得到 %d", n)
	}
	if n := again.RekeyConversation("", "x"); n != 0 {
		t.Fatalf("空 id 迁移应返回 0，得到 %d", n)
	}
}

func TestStoreRejectsUnknownPlatformAndLongLabel(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "bots.json"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Add(Bot{ID: "x", Platform: "slack", Label: "t", AppID: "a", Secret: "s"}); err == nil {
		t.Fatal("未知平台应当拒绝")
	}
	long := strings.Repeat("名", MaxLabelLen+1)
	if _, err := s.Add(Bot{ID: "y", Platform: PlatformQQ, Label: long, AppID: "a", Secret: "s"}); err == nil {
		t.Fatal("超长名称应当拒绝")
	}
	if _, err := os.Stat(filepath.Join(t.TempDir(), "bots.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("Open 不该写盘")
	}
}

func TestMarkSeenDeduplicatesWithinRetention(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if !s.MarkSeen("k1", time.Hour) {
		t.Fatal("首次应为新事件")
	}
	if s.MarkSeen("k1", time.Hour) {
		t.Fatal("重复事件应当被挡住")
	}
	if !s.MarkSeen("k1", time.Nanosecond) {
		t.Fatal("超过保留期后应当算新事件")
	}
}

// fakeAdapter 记录 supervisor 是否把消息投进来、有没有回消息。
type fakeAdapter struct {
	mu   sync.Mutex
	runC chan struct{}
	got  []Inbound
	sent []string
	// targets 与 sent 一一对应：断「单聊用 userId 寻址、群聊用 conversationId」。
	targets []SendTarget
}

func (f *fakeAdapter) Run(ctx context.Context, _ Bot, onMsg func(Inbound), onState func(string, string)) error {
	onState(StateOnline, "")
	f.runC <- struct{}{}
	<-ctx.Done()
	return ctx.Err()
}

func (f *fakeAdapter) Send(_ context.Context, _ Bot, target SendTarget, text string, _ string) (string, error) {
	f.mu.Lock()
	f.sent = append(f.sent, text)
	f.targets = append(f.targets, target)
	f.mu.Unlock()
	return "m", nil
}

func TestSupervisorDispatchesAnyChatWithDefaults(t *testing.T) {
	dir := t.TempDir()
	s, _ := Open(filepath.Join(dir, "bots.json"))
	// **不建绑定**：收到消息就该按机器人的默认设置起对话（用户在平台上把机器人
	// 拉进群之后不该再回 Web 端配一遍）。
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "app", Secret: "sec", Enabled: true,
		Defaults: BotDefaults{Workspace: "/w/proj", PermissionMode: "readOnly", Provider: "p", Model: "m", Effort: "high", Mode: "minimal"},
	}); err != nil {
		t.Fatal(err)
	}
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformDingtalk, fa)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})

	gotC := make(chan DeliverRequest, 3)
	deliver := &fakeDeliverer{onDeliver: func(req DeliverRequest) (DeliverResult, error) {
		gotC <- req
		// 模拟网关首次新建对话：回一个 id，supervisor 要把它记回绑定。
		return DeliverResult{SessionID: "conv-9", ConversationID: "conv-9", Since: 7}, nil
	}}
	sup := NewSupervisor(s, deliver, "", nil)

	// 同一条消息重复推送：只投一次。
	sup.handleInbound(s.List()[0], Inbound{ChatID: "g-openid", Kind: "group", Title: "运维群", MsgID: "m1", Text: "把服务重启一下"})
	sup.handleInbound(s.List()[0], Inbound{ChatID: "g-openid", Kind: "group", Title: "运维群", MsgID: "m1", Text: "把服务重启一下"})

	select {
	case d := <-gotC:
		if d.ChatID != "g-openid" || d.Text != "把服务重启一下" {
			t.Fatalf("投递 = %+v", d)
		}
		// 默认设置必须整份传到投递请求里：IM 那条路上没有「新对话页」。
		if d.Workspace != "/w/proj" || d.PermissionMode != "readOnly" || d.Model != "m" || d.Effort != "high" || d.Mode != "minimal" {
			t.Fatalf("默认设置没带过去 = %+v", d)
		}
	case <-time.After(time.Second):
		t.Fatal("任何聊天都应当被投递")
	}
	select {
	case d := <-gotC:
		t.Fatalf("重复消息不该再投一次: %+v", d)
	case <-time.After(50 * time.Millisecond):
	}
	if sup.PendingReplies() != 1 {
		t.Fatalf("待回复条数 = %d，应为 1", sup.PendingReplies())
	}
	// 网关回的对话 id 要记回绑定（没有绑定就现建一条），下一轮直接复用。
	// 工作区留空 = 「跟随机器人默认」（之后改默认，这个群会一起跟过去）。
	_, bind, ok := s.FindByChat("g-openid")
	if !ok || bind.ConversationID != "conv-9" || bind.Workspace != "" || bind.Title != "运维群" {
		t.Fatalf("对话没回填到绑定: %+v %v", bind, ok)
	}
	// 第二轮：带上已有的对话 id 继续用它。
	sup.handleInbound(s.List()[0], Inbound{ChatID: "g-openid", Kind: "group", MsgID: "m2", Text: "再问一句"})
	select {
	case d := <-gotC:
		if d.ConversationID != "conv-9" {
			t.Fatalf("第二轮没用同一条对话: %+v", d)
		}
	case <-time.After(time.Second):
		t.Fatal("第二轮应当被投递")
	}
}

// 绑定只覆盖工作区（「这个群写到另一个项目」），其余默认值仍跟机器人走。
func TestSupervisorBindingOverridesWorkspaceOnly(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformQQ, Label: "QQ", AppID: "a", Secret: "s",
		Defaults: BotDefaults{Workspace: "/w/default", PermissionMode: "readOnly"},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind("b1", Binding{ChatID: "g1", Kind: "group", Workspace: "/w/other"}); err != nil {
		t.Fatal(err)
	}
	gotC := make(chan DeliverRequest, 1)
	sup := NewSupervisor(s, &fakeDeliverer{onDeliver: func(req DeliverRequest) (DeliverResult, error) {
		gotC <- req
		return DeliverResult{SessionID: "c", ConversationID: "c"}, nil
	}}, "", nil)
	sup.handleInbound(s.List()[0], Inbound{ChatID: "g1", Kind: "group", MsgID: "m1", Text: "hi"})
	select {
	case d := <-gotC:
		if d.Workspace != "/w/other" {
			t.Fatalf("绑定的工作区没生效: %+v", d)
		}
		if d.PermissionMode != "readOnly" {
			t.Fatalf("权限档位应当仍跟机器人走: %+v", d)
		}
	case <-time.After(time.Second):
		t.Fatal("应当被投递")
	}
}

// 没有默认工作区：不投递，并且回一句原因（否则用户在群里干等）。
func TestSupervisorWithoutWorkspaceReplies(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformDingtalk, Label: "运维", AppID: "app", Secret: "sec"}); err != nil {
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
	sup.handleInbound(s.List()[0], Inbound{ChatID: "c1", Kind: "group", MsgID: "m1", Text: "hi"})
	select {
	case <-delivered:
		t.Fatal("没有工作区时不该投递")
	case <-time.After(200 * time.Millisecond):
	}
	// sendError 是异步的：等它把话发出去。
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		fa.mu.Lock()
		n := len(fa.sent)
		fa.mu.Unlock()
		if n > 0 {
			fa.mu.Lock()
			msg := fa.sent[0]
			fa.mu.Unlock()
			if !strings.Contains(msg, "工作区") {
				t.Fatalf("回复没说清原因: %q", msg)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("没有工作区时应当回一句原因")
}

type fakeDeliverer struct {
	onDeliver func(req DeliverRequest) (DeliverResult, error)
}

func (d *fakeDeliverer) DeliverToChat(_ context.Context, req DeliverRequest) (DeliverResult, error) {
	if d.onDeliver != nil {
		return d.onDeliver(req)
	}
	return DeliverResult{SessionID: req.ConversationID, ConversationID: req.ConversationID}, nil
}
func (d *fakeDeliverer) OnTurnEnd(func(string)) {}

func TestQQMessageBodyUsesPassiveReply(t *testing.T) {
	// 被动回复（带 msg_id）与主动消息是两条完全不同的配额：不带 msg_id 时机器人在
	// 群里根本发不出去（没有主动消息额度），而那个错误只会写进日志、界面上什么都
	// 看不到。这条断言就是防它被顺手改掉。
	body := qqMessageBody("答案", "msg-42", "single")
	if body["msg_id"] != "msg-42" {
		t.Fatalf("没带 msg_id（会变成主动消息）: %v", body)
	}
	if body["content"] != "答案" || body["msg_type"] != 0 {
		t.Fatalf("body = %v", body)
	}
	// 没有原消息（例如诊断用的主动推送）时不带 msg_id，而不是带空串。
	if _, ok := qqMessageBody("x", "", "single")["msg_id"]; ok {
		t.Fatal("没有 replyTo 时不该出现 msg_id 字段")
	}
}

func TestQQInboundNormalizesMentions(t *testing.T) {
	raw, _ := json.Marshal(map[string]any{
		"id":           "msg1",
		"content":      "<@!123> 帮我看看日志",
		"timestamp":    "1700000000000",
		"group_openid": "g1",
	})
	in, ok := qqInboundOf("b1", "GROUP_AT_MESSAGE_CREATE", raw)
	if !ok {
		t.Fatal("应当解析出消息")
	}
	if in.ChatID != "g1" || in.Kind != "group" || in.Text != "帮我看看日志" {
		t.Fatalf("in = %+v", in)
	}
	if in.At.UnixMilli() != 1700000000000 {
		t.Fatalf("时间 = %v", in.At)
	}

	raw2, _ := json.Marshal(map[string]any{
		"id":      "msg2",
		"content": "单聊消息",
		"author":  map[string]string{"user_openid": "u1"},
	})
	in2, ok := qqInboundOf("b1", "C2C_MESSAGE_CREATE", raw2)
	if !ok || in2.ChatID != "u1" || in2.Kind != "single" {
		t.Fatalf("单聊 = %+v %v", in2, ok)
	}
}

// 事件解析的边界：这些是「看起来收到了、其实没收到」的几种情况。任何一条漏判都会
// 变成「群里有人 @ 了机器人但它一声不吭」，而日志里什么都看不出来。
func TestQQInboundEdgeCases(t *testing.T) {
	encode := func(v map[string]any) json.RawMessage {
		b, _ := json.Marshal(v)
		return b
	}

	cases := []struct {
		name  string
		event string
		data  json.RawMessage
		want  bool
	}{
		{
			name:  "只 @ 了机器人、正文为空：不投递（没有可回答的话）",
			event: "GROUP_AT_MESSAGE_CREATE",
			data:  encode(map[string]any{"id": "m", "content": "<@!123>", "group_openid": "g1"}),
			want:  false,
		},
		{
			name:  "没有 group_openid：不投递（不知道该回哪个群）",
			event: "GROUP_AT_MESSAGE_CREATE",
			data:  encode(map[string]any{"id": "m", "content": "在吗"}),
			want:  false,
		},
		{
			name:  "没有消息 id：不投递（去重与被动回复都要它）",
			event: "C2C_MESSAGE_CREATE",
			data:  encode(map[string]any{"content": "在吗", "author": map[string]string{"user_openid": "u1"}}),
			want:  false,
		},
		{
			name:  "不认识的事件类型：不投递（例如频道消息，我们没订阅）",
			event: "AT_MESSAGE_CREATE",
			data:  encode(map[string]any{"id": "m", "content": "hi", "channel_id": "c1"}),
			want:  false,
		},
		{
			name:  "正文不是 JSON：不投递而不是 panic",
			event: "GROUP_AT_MESSAGE_CREATE",
			data:  json.RawMessage(`not json`),
			want:  false,
		},
		{
			name:  "多个连续 @：全部去掉",
			event: "GROUP_AT_MESSAGE_CREATE",
			data:  encode(map[string]any{"id": "m", "content": "<@!1> <@!2> 看下磁盘", "group_openid": "g1"}),
			want:  true,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			in, ok := qqInboundOf("b1", c.event, c.data)
			if ok != c.want {
				t.Fatalf("ok = %v，want %v（in = %+v）", ok, c.want, in)
			}
			if ok && c.name == "多个连续 @：全部去掉" && in.Text != "看下磁盘" {
				t.Fatalf("正文 = %q", in.Text)
			}
		})
	}
}

// 钉钉的 conversationType：只有 "2" 是群聊，其余（含空）按单聊。
// 判错会把群消息当成单聊发回去——钉钉那边直接报参数错，用户看到的是「机器人不回复」。
func TestDingtalkConversationType(t *testing.T) {
	if dingtalkKind("2") != "group" {
		t.Fatal("conversationType=2 应当是群聊")
	}
	for _, v := range []string{"1", "", "3"} {
		if dingtalkKind(v) != "single" {
			t.Fatalf("conversationType=%q 应当按单聊", v)
		}
	}
}

// 回复过长要**分段发**，而不是截断丢掉——也不是让平台拒收。
//
// 以前这里是「截断成一条」，现在改成切段：QQ 的 40054007 上限没公布、也不按
// 字数（见 replyMax 的注释），截断会把后半段回答永久丢掉。
func TestReplySplit(t *testing.T) {
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformDingtalk, fa)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})

	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	long := strings.Repeat("答", replyMax+50)
	sup.sendReply(pendingReply{bot: Bot{Platform: PlatformDingtalk}, chatID: "c", kind: "group"}, long)

	fa.mu.Lock()
	defer fa.mu.Unlock()
	if len(fa.sent) < 2 {
		t.Fatalf("超长回复应当分成多条发送，实际 %d 条", len(fa.sent))
	}
	// 每条都不超过上限。
	for i, msg := range fa.sent {
		if n := len([]rune(msg)); n > replyMax+60 {
			t.Fatalf("第 %d 条 %d 字，超过上限 %d", i+1, n, replyMax)
		}
	}
	// **最后一条**要说明这是分段发的（中间几条原样）。
	last := fa.sent[len(fa.sent)-1]
	if !strings.Contains(last, "分") || !strings.Contains(last, "条发送") {
		t.Fatalf("最后一段要说明分段: %q", last)
	}
	// 内容不能丢：所有段加起来要覆盖原文。
	total := 0
	for _, msg := range fa.sent {
		total += strings.Count(msg, "答")
	}
	if total < replyMax+50 {
		t.Fatalf("分段丢了内容：共 %d 字，原文 %d 字", total, replyMax+50)
	}
	if fa.targets[0].Kind != "group" || fa.targets[0].ChatID != "c" {
		t.Fatalf("发送目标 = %+v", fa.targets[0])
	}
}

// 单聊的回复必须把发送人的 userId 一路带到适配器：拿不到就等于「钉钉收不到回复」。
func TestSendReplyCarriesSenderIDForSingle(t *testing.T) {
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformDingtalk, fa)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})

	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	sup := NewSupervisor(s, &fakeDeliverer{}, "", nil)
	sup.sendReply(pendingReply{
		bot:    Bot{Platform: PlatformDingtalk},
		chatID: "cidSingle",
		kind:   "single",
		userID: "staff-1",
	}, "答案")

	fa.mu.Lock()
	defer fa.mu.Unlock()
	if len(fa.targets) != 1 {
		t.Fatalf("应当发出一条，实际 %d", len(fa.targets))
	}
	if got := fa.targets[0]; got.Kind != "single" || got.ChatID != "cidSingle" || got.UserID != "staff-1" {
		t.Fatalf("发送目标 = %+v", got)
	}
}

// 钉钉回调里要留下发送人的 userId：单聊回复只能靠它寻址（见 Send）。
func TestDingtalkMessageParsing(t *testing.T) {
	data := map[string]any{
		"conversationId":    "cidA",
		"conversationType":  "2",
		"conversationTitle": "运维群",
		"msgId":             "msgX",
		"senderStaffId":     "manager7675",
		"msgtype":           "text",
		"text":              map[string]string{"content": "@机器人 看下磁盘"},
		"createAt":          1700000000000,
	}
	raw, _ := json.Marshal(data)
	var m dingtalkMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if m.ConversationType != "2" || m.MsgID != "msgX" || m.Text.Content != "@机器人 看下磁盘" {
		t.Fatalf("m = %+v", m)
	}
	if m.SenderStaffID != "manager7675" {
		t.Fatalf("没解析出 senderStaffId（单聊回复会发不出去）: %+v", m)
	}
	if got := trimLeadingAt(m.Text.Content); got != "看下磁盘" {
		t.Fatalf("trimLeadingAt = %q", got)
	}
}

// 单聊与群聊是**两个不同的发送接口**：单聊走 oToMessages/batchSend 且只认 userId，
// 群聊走 groupMessages/send 且只认 openConversationId。
//
// 这条最容易踩的地方是「写错了不报参数错」：单聊的 conversationId 发给群接口，
// 平台回的是 `resource.not.found: robot 不存在`——看着像凭据问题，实际是路由错了。
// 回归：线上单聊「面板能收到、钉钉收不到回复」就是它（见坑库 bots.md）。
func TestDingtalkSendRoutesSingleAndGroup(t *testing.T) {
	b := Bot{Platform: PlatformDingtalk, AppID: "dingAppKey"}

	url, body, err := dingtalkSendRequest(b, SendTarget{ChatID: "cidSingle", Kind: "single", UserID: "staff-1"}, `{"text":"x"}`)
	if err != nil {
		t.Fatal(err)
	}
	if url != dingtalkOTOSend {
		t.Fatalf("单聊应当走 oToMessages/batchSend，实际 %s", url)
	}
	if ids, ok := body["userIds"].([]string); !ok || len(ids) != 1 || ids[0] != "staff-1" {
		t.Fatalf("单聊必须按 userId 寻址: %v", body)
	}
	if _, ok := body["openConversationId"]; ok {
		t.Fatalf("单聊请求里不该有 openConversationId: %v", body)
	}

	url, body, err = dingtalkSendRequest(b, SendTarget{ChatID: "cidGroup", Kind: "group"}, `{"text":"x"}`)
	if err != nil {
		t.Fatal(err)
	}
	if url != dingtalkGroupSend {
		t.Fatalf("群聊应当走 groupMessages/send，实际 %s", url)
	}
	if body["openConversationId"] != "cidGroup" || body["robotCode"] != "dingAppKey" {
		t.Fatalf("群聊请求体 = %v", body)
	}
	if _, ok := body["userIds"]; ok {
		t.Fatalf("群聊请求里不该有 userIds: %v", body)
	}

	// 单聊却没有 userId：明确说清原因（钉钉只在机器人发布上线后下发 senderStaffId），
	// 而不是把空 userIds 发出去等平台回一句看不懂的错。
	if _, _, err := dingtalkSendRequest(b, SendTarget{ChatID: "c", Kind: "single"}, `{}`); err == nil {
		t.Fatal("单聊缺 userId 时应当直接报错")
	}
}

// 200 也可能一条都没发出去：无效 userId / 被限流的要报出来，否则日志一片安静。
func TestDingtalkCheckOTOSurfacesSoftFailures(t *testing.T) {
	if err := dingtalkCheckOTO(dingtalkSendResult{ProcessQueryKey: "k", InvalidStaffIDList: []string{"me"}}, "me"); err == nil {
		t.Fatal("无效 userId 应当报错")
	}
	if err := dingtalkCheckOTO(dingtalkSendResult{FlowControlledStaffIDList: []string{"me"}}, "me"); err == nil {
		t.Fatal("被限流应当报错")
	}
	// 别的用户的无效不关我的事（批量接口的场景）。
	if err := dingtalkCheckOTO(dingtalkSendResult{InvalidStaffIDList: []string{"other"}}, "me"); err != nil {
		t.Fatalf("不该误报: %v", err)
	}
	if err := dingtalkCheckOTO(dingtalkSendResult{ProcessQueryKey: "k"}, "me"); err != nil {
		t.Fatalf("正常发送不该报错: %v", err)
	}
}

// 默认设置的收敛规则：脏值不该让整条配置存不进去，但也不能原样留着。
func TestNormalizeDefaults(t *testing.T) {
	cases := []struct {
		name string
		in   BotDefaults
		want BotDefaults
	}{
		{
			name: "两端空白去掉",
			in:   BotDefaults{Workspace: "  /w/a  ", PermissionMode: " readOnly ", Model: " m ", Provider: " p ", Effort: " high "},
			want: BotDefaults{Workspace: "/w/a", PermissionMode: "readOnly", Model: "m", Provider: "p", Effort: "high"},
		},
		{
			// 只认 minimal，其余（含 standard）一律记空 = 标准模式。
			name: "未知会话模式记空",
			in:   BotDefaults{Mode: "standard"},
			want: BotDefaults{},
		},
		{
			name: "minimal 保留",
			in:   BotDefaults{Mode: "minimal"},
			want: BotDefaults{Mode: "minimal"},
		},
		{
			// 没有模型就谈不上「哪一家 / 哪一档推理」：留着会变成悬空 provider。
			name: "没有模型时清掉 provider 与 effort",
			in:   BotDefaults{Provider: "p", Effort: "high"},
			want: BotDefaults{},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := normalizeDefaults(c.in); got != c.want {
				t.Fatalf("normalizeDefaults(%+v) = %+v，want %+v", c.in, got, c.want)
			}
		})
	}
}

// 默认工作区必须是绝对路径：相对路径会在起会话时按 ccweb 自己的 cwd 解析，
// 变成「机器人写进了意料之外的目录」。
func TestAddRejectsRelativeWorkspace(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "b1", Platform: PlatformQQ, Label: "QQ", AppID: "a", Secret: "s",
		Defaults: BotDefaults{Workspace: "relative/dir"},
	}); err == nil {
		t.Fatal("相对路径的默认工作区应当拒绝")
	}
	// 绝对路径正常存下来。
	if _, err := s.Add(Bot{
		ID: "b2", Platform: PlatformQQ, Label: "QQ2", AppID: "b", Secret: "s",
		Defaults: BotDefaults{Workspace: "/w/abs"},
	}); err != nil {
		t.Fatalf("绝对路径应当接受: %v", err)
	}
}

// 同一个聊天不能同时绑到两条机器人（两个机器人抢一个群，回哪边都不对）。
func TestBindRejectsChatOwnedByAnotherBot(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	for _, id := range []string{"b1", "b2"} {
		if _, err := s.Add(Bot{ID: id, Platform: PlatformQQ, Label: id, AppID: id, Secret: "s"}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.Bind("b1", Binding{ChatID: "g1", Kind: "group", Workspace: "/w/a"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind("b2", Binding{ChatID: "g1", Kind: "group", Workspace: "/w/a"}); err == nil {
		t.Fatal("跨机器人抢同一个聊天应当拒绝")
	}
}

// 绑定上限：这个表能被平台事件自动写（SetBindingConversation），没有上限就是
// 「被拉进很多群之后配置无限增长」。
func TestSetBindingConversationStopsAtLimit(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformQQ, Label: "QQ", AppID: "a", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < MaxBindings+5; i++ {
		s.SetBindingConversation("b1", "chat-"+string(rune('a'+i%26))+string(rune('0'+i/26)), "group", "t", "", "conv-"+string(rune('a'+i%26))+string(rune('0'+i/26)))
	}
	if n := len(s.List()[0].Bindings); n > MaxBindings {
		t.Fatalf("绑定条数 = %d，超过上限 %d", n, MaxBindings)
	}
}

// 「凭据被拒」只认显式错误，绝不认错误文本里的数字。
//
// 用户报的症状是「钉钉经常断开，状态一直停在连接失败」：那条错误是
// `read tcp 192.168.5.222:40148->39.99.148.111:443: i/o timeout`——本地端口
// 40148 里有 "401"，按子串匹配就判成凭据被拒，supervisor 直接退出重连循环，
// 网络恢复也不会自己好。这条断言就是钉住那个判据。
func TestIsFatalAuthIgnoresPortNumbers(t *testing.T) {
	networkErr := errors.New("bot/dingtalk: 读推送: read tcp 192.168.5.222:40148->39.99.148.111:443: i/o timeout")
	if isFatalAuth(networkErr) {
		t.Fatal("网络错误里的端口号不该被当成 401")
	}
	// 适配器要把 ErrAuth 真的包进错误链里（走 withAuth / %w）。
	if !isFatalAuth(withAuth(errors.New("bot/dingtalk: 注册连接被拒（401 Unauthorized）: bad secret"), 401)) {
		t.Fatal("401 是凭据错误，应当停止重连")
	}
	if !isFatalAuth(withAuth(errors.New("被拒（403）"), 403)) {
		t.Fatal("403 应当被折成 ErrAuth")
	}
	if isFatalAuth(withAuth(errors.New("被拒（500）"), 500)) {
		t.Fatal("500 是平台侧故障，应当重试")
	}
	// QQ 的会话无效走的是 %w 包 ErrAuth（见 qq.go 的 qqOpInvalidSession）。
	if !isFatalAuth(fmt.Errorf("%w: bot/qq: 会话无效（token 或 intents 被拒）", ErrAuth)) {
		t.Fatal("QQ 的 InvalidSession 应当停止重连")
	}
	// 只写了文本、没挂 ErrAuth 的错误**不算**：判据必须来自错误链，不是文本。
	if isFatalAuth(errors.New("bot/dingtalk: 注册连接被拒（401 Unauthorized）: bad secret")) {
		t.Fatal("没有挂 ErrAuth 的错误不该被判成凭据错误（文本匹配会误伤端口号）")
	}
}

// keepAlive：收到 pong 就继续，收不到就在 wait 之后报错（否则连接会被永久当成活着）。
func TestKeepAliveTimesOutWithoutPong(t *testing.T) {
	ws := &wsConn{conn: &deadConn{}}
	pong := make(chan struct{}, 1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	start := time.Now()
	err := keepAlive(ctx, ws, 10*time.Millisecond, 30*time.Millisecond, pong)
	if err == nil {
		t.Fatal("没有 pong 应当超时报错")
	}
	if d := time.Since(start); d < 30*time.Millisecond {
		t.Fatalf("报错太早（%v）：wait 是 30ms", d)
	}

	// 有 pong 回应时不该报错，ctx 取消才退出。
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-time.After(5 * time.Millisecond):
				select {
				case pong <- struct{}{}:
				default:
				}
			}
		}
	}()
	ctx2, cancel2 := context.WithTimeout(context.Background(), 80*time.Millisecond)
	defer cancel2()
	if err := keepAlive(ctx2, ws, 10*time.Millisecond, 30*time.Millisecond, pong); err != nil {
		t.Fatalf("一直有 pong 时不该报错: %v", err)
	}
}

// deadConn 是只满足 net.Conn 接口的空壳：keepAlive 只写控制帧，写进去丢掉即可。
type deadConn struct{}

func (deadConn) Read([]byte) (int, error)         { return 0, io.EOF }
func (deadConn) Write(b []byte) (int, error)      { return len(b), nil }
func (deadConn) Close() error                     { return nil }
func (deadConn) LocalAddr() net.Addr              { return &net.TCPAddr{} }
func (deadConn) RemoteAddr() net.Addr             { return &net.TCPAddr{} }
func (deadConn) SetDeadline(time.Time) error      { return nil }
func (deadConn) SetReadDeadline(time.Time) error  { return nil }
func (deadConn) SetWriteDeadline(time.Time) error { return nil }

// 同平台两条机器人被拉进同一个群（chatID 相同）时，绑定查找必须按机器人隔离：
// 否则靠后的那条机器人永远命中别人的绑定、每句话都新建对话。
func TestFindByBotChatIsolatesBots(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "bots.json"))
	if err != nil {
		t.Fatal(err)
	}
	for i, id := range []string{"b1", "b2"} {
		if _, err := s.Add(Bot{ID: id, Platform: PlatformTelegram, Label: id, AppID: "100" + string(rune('1'+i)), Secret: "tok-" + id, Enabled: true}); err != nil {
			t.Fatal(err)
		}
	}
	s.SetBindingChatReply("b1", "same-chat", "group", "群", "", "conv-b1", "u1", "m1", "")
	s.SetBindingChatReply("b2", "same-chat", "group", "群", "", "conv-b2", "u2", "m2", "")

	if _, bind, ok := s.FindByBotChat("b1", "same-chat"); !ok || bind.ConversationID != "conv-b1" {
		t.Fatalf("b1 绑定 = %+v %v", bind, ok)
	}
	if _, bind, ok := s.FindByBotChat("b2", "same-chat"); !ok || bind.ConversationID != "conv-b2" {
		t.Fatalf("b2 绑定 = %+v %v", bind, ok)
	}
	if _, _, ok := s.FindByBotChat("b3", "same-chat"); ok {
		t.Fatal("不存在的机器人不该命中别人的绑定")
	}
}
