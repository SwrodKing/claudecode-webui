package bot

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestTelegramTopicIsolatesChatID(t *testing.T) {
	m := tgMessage{
		MessageID: 7,
		ThreadID:  42,
		Chat:      tgChat{ID: -100123, Type: "supergroup", Title: "运维群"},
		From:      &tgUser{ID: 9},
		Text:      "hi",
	}
	in, ok := telegramInboundOf("b1", "mybot", m)
	if !ok {
		t.Fatal("话题消息应当能进对话")
	}
	if in.ChatID != "-100123:42" || in.Kind != "group" {
		t.Fatalf("ChatID = %q kind = %q", in.ChatID, in.Kind)
	}
	// 没有话题 id 的普通群消息保持原 chat id。
	m.ThreadID = 0
	in, _ = telegramInboundOf("b1", "mybot", m)
	if in.ChatID != "-100123" {
		t.Fatalf("普通群 ChatID = %q", in.ChatID)
	}
}

func TestTelegramGroupGating(t *testing.T) {
	me := tgUser{ID: 1, Username: "mybot"}
	group := tgChat{ID: -1001, Type: "supergroup", Title: "g"}
	msg := func(text string, from *tgUser, reply *tgMessage) tgMessage {
		return tgMessage{MessageID: 1, Chat: group, From: from, Text: text, ReplyTo: reply}
	}
	user := &tgUser{ID: 7}
	botMsg := &tgMessage{MessageID: 2, From: &tgUser{ID: 1, IsBot: true}}

	// 默认 mention：不 @、不回复机器人 → 不处理。
	if telegramShouldHandle(Bot{}, me, msg("大家好", user, nil)) {
		t.Fatal("默认群聊不应处理未 @ 的消息")
	}
	if !telegramShouldHandle(Bot{}, me, msg("@mybot 看下", user, nil)) {
		t.Fatal("@ 机器人应处理")
	}
	if !telegramShouldHandle(Bot{}, me, msg("继续", user, botMsg)) {
		t.Fatal("回复机器人消息应处理")
	}
	// 配置 all：群里所有消息都处理；但其他机器人的消息仍跳过。
	all := Bot{Access: AccessPolicy{GroupMode: GroupModeAll}}
	if !telegramShouldHandle(all, me, msg("随便说", user, nil)) {
		t.Fatal("all 模式应处理所有群消息")
	}
	if telegramShouldHandle(all, me, msg("bot says", &tgUser{ID: 9, IsBot: true}, nil)) {
		t.Fatal("其他机器人的消息不应触发")
	}
	// 私聊不受群聊规则限制。
	priv := tgMessage{MessageID: 3, Chat: tgChat{ID: 9, Type: "private"}, From: user, Text: "hi"}
	if !telegramShouldHandle(Bot{}, me, priv) {
		t.Fatal("私聊应处理")
	}
}

func TestTelegramSendTopicThread(t *testing.T) {
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/sendMessage") {
			_ = json.NewDecoder(r.Body).Decode(&body)
			_, _ = w.Write([]byte(`{"ok":true,"result":{"message_id":88}}`))
			return
		}
		_, _ = w.Write([]byte(`{"ok":true,"result":true}`))
	}))
	defer srv.Close()
	origBase := telegramBaseURL
	telegramBaseURL = srv.URL
	t.Cleanup(func() { telegramBaseURL = origBase })

	id, err := (telegramAdapter{}).Send(context.Background(),
		Bot{Platform: PlatformTelegram, AppID: "1", Secret: "tok"},
		SendTarget{ChatID: "-100123:42", Kind: "group"}, "答案", "")
	if err != nil || id != "88" {
		t.Fatalf("Send = %q %v", id, err)
	}
	if body["chat_id"] != "-100123" {
		t.Fatalf("chat_id = %v", body["chat_id"])
	}
	if tid, ok := body["message_thread_id"].(float64); !ok || tid != 42 {
		t.Fatalf("message_thread_id = %v", body["message_thread_id"])
	}
}

var typingStatuses chan int

func TestWeixinTypingLifecycle(t *testing.T) {
	origBase := ilinkBaseURL
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
		switch {
		case strings.HasSuffix(r.URL.Path, "/getconfig"):
			if body["ilink_user_id"] != "u1" || body["context_token"] != "ctx-1" {
				t.Errorf("getconfig body = %v", body)
			}
			_, _ = w.Write([]byte(`{"ret":0,"typing_ticket":"ticket-1"}`))
		case strings.HasSuffix(r.URL.Path, "/sendtyping"):
			if body["ilink_user_id"] != "u1" || body["typing_ticket"] != "ticket-1" {
				t.Errorf("sendtyping body = %v", body)
			}
			status, _ := body["status"].(float64)
			typingStatuses <- int(status)
			_, _ = w.Write([]byte(`{"ret":0}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	ilinkBaseURL = srv.URL
	t.Cleanup(func() { ilinkBaseURL = origBase })
	typingStatuses = make(chan int, 8)
	ilinkTypingKeepalive = 5 * time.Second // 保持默认值；本测试在首个 status=1 后立刻 stop

	stop := (ilinkAdapter{}).StartTyping(Bot{Label: "微信", Secret: "tok"}, SendTarget{ChatID: "u1", Kind: "single"}, "ctx-1", "m1")
	if stop == nil {
		t.Fatal("StartTyping 返回 nil")
	}
	select {
	case s := <-typingStatuses:
		if s != 1 {
			t.Fatalf("首个 typing 状态 = %d", s)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("没有收到 typing status=1")
	}
	stop()
	stop() // 幂等
	select {
	case s := <-typingStatuses:
		if s != 2 {
			t.Fatalf("结束 typing 状态 = %d", s)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("没有收到 typing status=2")
	}
}

func TestSplitReplyForWeixin1800(t *testing.T) {
	text := strings.Repeat("微", 1900)
	parts := splitReplyFor(PlatformWeixin, text)
	if len(parts) < 2 {
		t.Fatalf("应分成至少 2 段: %d", len(parts))
	}
	for i, p := range parts {
		if n := utf16Len(p); n > weixinReplyMax {
			t.Fatalf("第 %d 段 %d UTF-16 单元超过 %d", i+1, n, weixinReplyMax)
		}
	}
	// emoji 占 2 个 UTF-16 单元：950 个 emoji 是 1900 单元，必须分 2 段。
	emoji := strings.Repeat("😀", 950)
	eparts := splitReplyFor(PlatformWeixin, emoji)
	if len(eparts) != 2 {
		t.Fatalf("emoji 分段数 = %d", len(eparts))
	}
	for _, p := range eparts {
		if utf16Len(p) > weixinReplyMax {
			t.Fatalf("emoji 段超限: %d", utf16Len(p))
		}
	}
	// 其它平台仍是 1200 上限。
	others := splitReplyFor(PlatformDingtalk, strings.Repeat("钉", 1300))
	if len(others) != 2 || len([]rune(others[0])) > replyMax {
		t.Fatalf("钉钉分段 = %d 段", len(others))
	}
}

func TestSplitMarkdownReplyKeepsFences(t *testing.T) {
	var b strings.Builder
	b.WriteString("看下面的代码：\n\n```go\n")
	for i := 0; i < 12; i++ {
		b.WriteString("fmt.Println(\"hello world\")\n")
	}
	b.WriteString("```\n\n结束。")
	text := b.String()
	limit := 80
	parts := splitMarkdownReply(text, limit)
	if len(parts) < 2 {
		t.Fatalf("应当分段，实际 %d 段", len(parts))
	}
	for i, p := range parts {
		if n := len([]rune(p)); n > limit {
			t.Fatalf("第 %d 段 %d 字超过上限 %d:\n%s", i+1, n, limit, p)
		}
		if n := strings.Count(p, "```"); n%2 != 0 {
			t.Fatalf("第 %d 段代码围栏未闭合（%d 个）:\n%s", i+1, n, p)
		}
	}
	// 每段都应保留原文里的关键内容（拼起来不丢行）。
	joined := strings.Join(parts, "\n")
	if strings.Count(joined, "fmt.Println") != 12 {
		t.Fatalf("分段后丢了代码行: %d", strings.Count(joined, "fmt.Println"))
	}
}

func TestQQSendMarkdownAndFallback(t *testing.T) {
	origToken, origAPI := qqTokenURL, qqAPIBase
	t.Cleanup(func() { qqTokenURL, qqAPIBase = origToken, origAPI })
	qqTokens.Lock()
	qqTokens.cache = map[string]cachedToken{}
	qqTokens.Unlock()
	t.Cleanup(func() {
		qqTokens.Lock()
		qqTokens.cache = map[string]cachedToken{}
		qqTokens.Unlock()
	})

	var mu sync.Mutex
	var bodies []map[string]any
	failMarkdown := true
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/app/getAppAccessToken"):
			_, _ = w.Write([]byte(`{"access_token":"tok","expires_in":"7200"}`))
		case strings.HasSuffix(r.URL.Path, "/v2/users/u1/messages"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			bodies = append(bodies, body)
			fail := failMarkdown && body["msg_type"].(float64) == 2
			mu.Unlock()
			if fail {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = w.Write([]byte(`{"code":40034090,"message":"markdown not supported"}`))
				return
			}
			_, _ = w.Write([]byte(`{"id":"m-1"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	qqTokenURL = srv.URL + "/app/getAppAccessToken"
	qqAPIBase = srv.URL

	id, err := (qqAdapter{}).Send(context.Background(),
		Bot{Platform: PlatformQQ, AppID: "app", Secret: "sec"},
		SendTarget{ChatID: "u1", Kind: "single"}, "**答案**", "in-1")
	if err != nil || id != "m-1" {
		t.Fatalf("Send = %q %v", id, err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(bodies) != 2 {
		t.Fatalf("请求数 = %d: %v", len(bodies), bodies)
	}
	if bodies[0]["msg_type"].(float64) != 2 {
		t.Fatalf("第一次应发 Markdown: %v", bodies[0])
	}
	md := bodies[0]["markdown"].(map[string]any)
	if md["content"] != "**答案**" {
		t.Fatalf("markdown content = %v", md["content"])
	}
	if bodies[1]["msg_type"].(float64) != 0 || bodies[1]["content"] != "**答案**" {
		t.Fatalf("Markdown 被拒后应回退纯文本: %v", bodies[1])
	}
	// 连续两次请求不能复用同一个 msg_seq（会被平台判重）。
	if bodies[0]["msg_seq"] == bodies[1]["msg_seq"] {
		t.Fatalf("msg_seq 被复用了: %v", bodies[0]["msg_seq"])
	}
}

// fakeTypingAdapter 实现 Adapter + TypingAdapter，记录 StartTyping 的启动 / 结束次数。
type fakeTypingAdapter struct {
	fakeAdapter
	started atomic.Int32
	stopped atomic.Int32
}

func (f *fakeTypingAdapter) StartTyping(Bot, SendTarget, string, string) func() {
	f.started.Add(1)
	var once sync.Once
	return func() { once.Do(func() { f.stopped.Add(1) }) }
}

func TestSupervisorStartsAndStopsTyping(t *testing.T) {
	fa := &fakeTypingAdapter{fakeAdapter: fakeAdapter{runC: make(chan struct{}, 1)}}
	registerAdapter(PlatformWeixin, fa)
	defer registerAdapter(PlatformWeixin, ilinkAdapter{})

	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{
		ID: "w1", Platform: PlatformWeixin, Label: "微信", Secret: "tok", Enabled: true,
		Defaults: BotDefaults{Workspace: "/w/proj"},
	}); err != nil {
		t.Fatal(err)
	}
	sup := NewSupervisor(s, &fakeDeliverer{onDeliver: func(req DeliverRequest) (DeliverResult, error) {
		return DeliverResult{SessionID: "conv-1", ConversationID: "conv-1"}, nil
	}}, "", nil)
	b, _ := s.Get("w1")
	sup.handleInbound(b, Inbound{
		ChatID: "u1", Kind: "single", SenderID: "u1", MsgID: "m1", ReplyToken: "ctx-1", Text: "你好",
	})
	if fa.started.Load() != 1 {
		t.Fatalf("started = %d，应为 1", fa.started.Load())
	}
	sup.mu.Lock()
	pr, ok := sup.replyFns["conv-1"]
	sup.mu.Unlock()
	if !ok {
		t.Fatal("没有待回复记录")
	}
	sup.sendReply(pr, "答案")
	if fa.stopped.Load() != 1 {
		t.Fatalf("stopped = %d，应为 1", fa.stopped.Load())
	}
}

func TestSplitMarkdownReplyLongFenceLine(t *testing.T) {
	text := "```\n" + strings.Repeat("a", 150) + "\n```\n后文"
	parts := splitMarkdownReply(text, 60)
	if len(parts) < 3 {
		t.Fatalf("应当切成多段: %d", len(parts))
	}
	for i, p := range parts {
		if n := len([]rune(p)); n > 60 {
			t.Fatalf("第 %d 段 %d 字超过 60:\n%s", i+1, n, p)
		}
		if strings.Count(p, "```")%2 != 0 {
			t.Fatalf("第 %d 段围栏不成对:\n%s", i+1, p)
		}
	}
	joined := strings.Join(parts, "")
	if strings.Count(joined, "a") != 150 || !strings.Contains(joined, "后文") {
		t.Fatalf("内容丢失: %q", joined)
	}
}

func TestWeixinSendQuotaQueuesAndFlushesOnNextMessage(t *testing.T) {
	origBase := ilinkBaseURL
	defer func() { ilinkBaseURL = origBase }()
	ilinkOutbox.mu.Lock()
	ilinkOutbox.sent = map[string]ilinkSlot{}
	ilinkOutbox.pending = map[string][]ilinkOutboxItem{}
	ilinkOutbox.mu.Unlock()
	defer func() {
		ilinkOutbox.mu.Lock()
		ilinkOutbox.sent = map[string]ilinkSlot{}
		ilinkOutbox.pending = map[string][]ilinkOutboxItem{}
		ilinkOutbox.mu.Unlock()
	}()

	var texts []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
		if msg, ok := body["msg"].(map[string]any); ok {
			if items, ok := msg["item_list"].([]any); ok && len(items) > 0 {
				if it, ok := items[0].(map[string]any); ok {
					if ti, ok := it["text_item"].(map[string]any); ok {
						texts = append(texts, ti["text"].(string))
					}
				}
			}
		}
		_, _ = w.Write([]byte(`{"ret":0,"message_id":"1"}`))
	}))
	defer srv.Close()
	ilinkBaseURL = srv.URL

	b := Bot{ID: "w1", Platform: PlatformWeixin, Secret: "tok"}
	user := "quota-user"
	ctxToken := "ctx-quota-1"
	for i := 0; i < 10; i++ {
		if _, err := (ilinkAdapter{}).Send(context.Background(), b, SendTarget{ChatID: user, Kind: "single"}, "m"+strconv.Itoa(i), ctxToken); err != nil {
			t.Fatalf("第 %d 条发送失败: %v", i, err)
		}
	}
	id, err := (ilinkAdapter{}).Send(context.Background(), b, SendTarget{ChatID: user, Kind: "single"}, "m10-queued", ctxToken)
	if err != nil || !strings.HasPrefix(id, "queued-") {
		t.Fatalf("第 11 条应入队: id=%q err=%v", id, err)
	}
	if len(texts) != 10 {
		t.Fatalf("首次额度内只该发 10 条请求: %d", len(texts))
	}
	// 用户下一条消息带来新 context_token：补发排队的那条。
	if err := ilinkFlushPending(context.Background(), b, user, "ctx-quota-2"); err != nil {
		t.Fatalf("flush: %v", err)
	}
	if len(texts) != 11 || texts[10] != "m10-queued" {
		t.Fatalf("补发结果 = %v", texts)
	}
	// 队列已空。
	ilinkOutbox.mu.Lock()
	left := len(ilinkOutbox.pending[ilinkOutboxKey(b, user)])
	ilinkOutbox.mu.Unlock()
	if left != 0 {
		t.Fatalf("队列应清空: %d", left)
	}
}
