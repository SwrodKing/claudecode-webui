package bot

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

// 整串 token 要在保存时拆成 AppID + Secret：不拆的话拼出来的是
// `123456:123456:ABC…`，平台一律 401。
func TestTelegramTokenSplitAndJoin(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "bots.json"))
	if err != nil {
		t.Fatal(err)
	}
	b, err := s.Add(Bot{ID: "b1", Platform: PlatformTelegram, Label: "TG", Secret: "123456:ABC-DEF_xyz"})
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	if b.AppID != "123456" || b.Secret != "ABC-DEF_xyz" {
		t.Fatalf("拆出来的凭据 = %q / %q", b.AppID, b.Secret)
	}
	if got := telegramToken(b); got != "123456:ABC-DEF_xyz" {
		t.Fatalf("拼回去的 token = %q", got)
	}
	// 编辑时重新粘整串 token 同样要拆。
	up, err := s.Update("b1", Bot{Label: "TG", Secret: "654321:NEW-SECRET"})
	if err != nil {
		t.Fatalf("Update: %v", err)
	}
	if up.AppID != "654321" || up.Secret != "NEW-SECRET" {
		t.Fatalf("编辑后的凭据 = %q / %q", up.AppID, up.Secret)
	}
}

// 编辑 Telegram 机器人时留空 token 框 = 不改 token：这时 next.AppID 也是空的，
// 不能把已存的 bot id 抹掉（抹掉之后 validateBot 会报「请填写 Bot Token」）。
func TestTelegramUpdateKeepsIDWhenTokenBlank(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformTelegram, Label: "TG", Secret: "123456:ABC"}); err != nil {
		t.Fatal(err)
	}
	up, err := s.Update("b1", Bot{Label: "改名", Secret: ""})
	if err != nil {
		t.Fatalf("留空 token 应当保留原值: %v", err)
	}
	if up.AppID != "123456" || up.Secret != "ABC" {
		t.Fatalf("凭据被改坏了 = %q / %q", up.AppID, up.Secret)
	}
	if up.Label != "改名" {
		t.Fatalf("名称 = %q", up.Label)
	}
}

// 坏 token（没有冒号 / 数字段不对）在保存时就该被拒，而不是等连上之后 401。
func TestTelegramRejectsMalformedToken(t *testing.T) {
	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	for _, bad := range []string{"abc", "123:", ":ABC", "12a:ABC"} {
		if _, err := s.Add(Bot{ID: "b", Platform: PlatformTelegram, Label: "TG", Secret: bad}); err == nil {
			t.Fatalf("坏 token %q 应当被拒", bad)
		}
	}
}

// 群消息里的 `@botname` 是字面量，要剥掉；没有 mention 时原样返回。
func TestStripTelegramMention(t *testing.T) {
	cases := []struct {
		in, user, want string
	}{
		{"@mybot 帮我看下", "mybot", "帮我看下"},
		{"帮我看下 @mybot", "mybot", "帮我看下"},
		{"@MyBot  两个空格", "mybot", "两个空格"},
		{"/clear@mybot", "mybot", "/clear"},
		{"没有提及", "mybot", "没有提及"},
		{"@other 不是机器人", "mybot", "@other 不是机器人"},
		{"@mybot", "mybot", ""},
		{"@mybot 看下", "", "@mybot 看下"}, // username 空：不猜
	}
	for _, c := range cases {
		if got := stripTelegramMention(c.in, c.user); got != c.want {
			t.Fatalf("stripTelegramMention(%q, %q) = %q，期望 %q", c.in, c.user, got, c.want)
		}
	}
}

// chat.type → kind：频道不处理。
func TestTelegramKind(t *testing.T) {
	for in, want := range map[string]string{
		"private":    "single",
		"group":      "group",
		"supergroup": "group",
		"channel":    "",
		"":           "",
	} {
		if got := telegramKind(in); got != want {
			t.Fatalf("telegramKind(%q) = %q，期望 %q", in, got, want)
		}
	}
}

// 纯图片消息（Text 空、Photo 非空）必须能进对话；图片取最大尺寸那个。
func TestTelegramInboundPhotoOnly(t *testing.T) {
	m := tgMessage{
		MessageID: 7,
		Chat:      tgChat{ID: -100123, Type: "supergroup", Title: "运维群"},
		Date:      1700000000,
		Photo: []tgPhotoSize{
			{FileID: "small", Width: 90, Height: 90},
			{FileID: "large", Width: 1280, Height: 720},
		},
	}
	in, ok := telegramInboundOf("b1", "mybot", m)
	if !ok {
		t.Fatal("纯图片消息应当能进对话")
	}
	if in.Text != "" || len(in.Media) != 1 {
		t.Fatalf("正文/媒体 = %q / %+v", in.Text, in.Media)
	}
	if in.Media[0].FileID != "large" || in.Media[0].Kind != MediaImage {
		t.Fatalf("应当取最大的那张图: %+v", in.Media[0])
	}
	if in.Kind != "group" || in.ChatID != "-100123" || in.Title != "运维群" {
		t.Fatalf("聊天信息 = %+v", in)
	}
}

// 贴纸 / 语音这类没有进对话的路的消息：折成一句人话让这一轮照常跑起来，
// 而不是被当成「没有内容」丢掉（「发了贴纸机器人一声不吭」）。
func TestTelegramUnsupportedTypeStillDelivers(t *testing.T) {
	m := tgMessage{
		MessageID: 9,
		Chat:      tgChat{ID: 42, Type: "private", FirstName: "张三"},
		Date:      1700000000,
		Sticker:   json.RawMessage(`{"file_id":"s1"}`),
	}
	in, ok := telegramInboundOf("b1", "mybot", m)
	if !ok {
		t.Fatal("贴纸消息应当折成占位文案投进对话")
	}
	if !strings.Contains(in.Text, "贴纸") {
		t.Fatalf("占位文案 = %q", in.Text)
	}
	if in.Kind != "single" || in.Title != "张三" {
		t.Fatalf("单聊信息 = %+v", in)
	}
}

// 频道消息不处理（返回 false）。
func TestTelegramIgnoresChannel(t *testing.T) {
	m := tgMessage{MessageID: 1, Chat: tgChat{ID: -1009, Type: "channel", Title: "公告"}, Text: "hi"}
	if _, ok := telegramInboundOf("b1", "mybot", m); ok {
		t.Fatal("频道消息不该被当成聊天")
	}
}

// callback_data 限 64 字节：载荷里带 UUID 的 session 与 request，直接塞必然超，
// 所以按钮上只放一个短 token，真载荷在服务端映射表里。
func TestTelegramCallbackDataFits64Bytes(t *testing.T) {
	btn := CardButton{
		Text:      "允许",
		Allow:     true,
		SessionID: "11111111-2222-3333-4444-555555555555",
		RequestID: "req-abcdefghijklmnopqrstuvwxyz-0123456789",
	}
	data := telegramCallbackData(btn)
	if len(data) > 64 {
		t.Fatalf("callback_data 有 %d 字节，超过 64: %q", len(data), data)
	}
	p, ok := lookupTelegramCallback(data)
	if !ok || p.SessionID != btn.SessionID || p.RequestID != btn.RequestID || !p.Allow {
		t.Fatalf("映射回来的载荷 = %+v（ok=%v）", p, ok)
	}
}

// 认不出的 callback_data（不是我们发的按钮）绝不猜结论。
func TestTelegramActionRejectsUnknownCallback(t *testing.T) {
	cq := tgCallbackQuery{
		ID:      "cq1",
		From:    &tgUser{ID: 7},
		Message: &tgMessage{MessageID: 5, Chat: tgChat{ID: 99, Type: "private"}},
		Data:    "not-our-token",
	}
	if _, ok := telegramActionOf("b1", cq); ok {
		t.Fatal("来历不明的按钮点击不该被当成审批")
	}
}

// 我们发的按钮：点回来要原样带回 session / request / allow / answers。
func TestTelegramActionOfKnownCallback(t *testing.T) {
	data := telegramCallbackData(CardButton{
		Text: "选项 A", Allow: true, SessionID: "sess-1", RequestID: "req-1",
		Answers: map[string]string{"你选哪个？": "选项 A"},
	})
	cq := tgCallbackQuery{
		ID:      "cq1",
		From:    &tgUser{ID: 7},
		Message: &tgMessage{MessageID: 5, Chat: tgChat{ID: 99, Type: "private"}},
		Data:    data,
	}
	act, ok := telegramActionOf("b1", cq)
	if !ok {
		t.Fatal("已知 token 应当认出来")
	}
	if act.SessionID != "sess-1" || act.RequestID != "req-1" || !act.Allow || act.ChatID != "99" {
		t.Fatalf("动作 = %+v", act)
	}
	if act.Answers["你选哪个？"] != "选项 A" {
		t.Fatalf("answers 丢了: %+v", act.Answers)
	}
}

// HTML 渲染：转义 + 代码块 / 行内代码 / 加粗，未闭合的围栏要补上。
func TestTelegramHTML(t *testing.T) {
	in := "看下 **重点** 和 `code`\n```go\nif a < b && c > d {}\n```\n结束 <tag>"
	out := telegramHTML(in)
	if !strings.Contains(out, "<b>重点</b>") {
		t.Fatalf("加粗没转出来: %q", out)
	}
	if !strings.Contains(out, "<code>code</code>") {
		t.Fatalf("行内代码没转出来: %q", out)
	}
	if !strings.Contains(out, "<pre>\n") || !strings.Contains(out, "&lt;tag&gt;") {
		t.Fatalf("代码块或转义不对: %q", out)
	}
	if !strings.Contains(out, "a &lt; b &amp;&amp; c &gt; d") {
		t.Fatalf("代码块里的尖括号要转义: %q", out)
	}
	// 围栏没闭合（模型写一半停了）：必须补 </pre>，否则 Telegram 判 HTML 不合法。
	open := telegramHTML("```\ncode only")
	if !strings.HasSuffix(open, "</pre>") {
		t.Fatalf("未闭合的围栏要补 </pre>: %q", open)
	}
}

// 发送：HTML 解析失败时要退回纯文本重发，而不是把整条回答丢掉。
func TestTelegramSendFallsBackToPlainText(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		body, _ := io.ReadAll(r.Body)
		if strings.HasSuffix(r.URL.Path, "/sendMessage") && strings.Contains(string(body), "parse_mode") {
			_, _ = w.Write([]byte(`{"ok":false,"error_code":400,"description":"Bad Request: can't parse entities"}`))
			return
		}
		_, _ = w.Write([]byte(`{"ok":true,"result":{"message_id":77,"chat":{"id":1,"type":"private"}}}`))
		_ = n
	}))
	defer srv.Close()
	origBase := telegramBaseURL
	telegramBaseURL = srv.URL
	t.Cleanup(func() { telegramBaseURL = origBase })

	id, err := telegramAdapter{}.Send(context.Background(), Bot{Platform: PlatformTelegram, AppID: "1", Secret: "tok"}, SendTarget{ChatID: "9", Kind: "single"}, "**加粗**", "")
	if err != nil {
		t.Fatalf("应当退回纯文本成功: %v", err)
	}
	if id != "77" {
		t.Fatalf("消息 id = %q", id)
	}
	if calls.Load() != 2 {
		t.Fatalf("应当先试 HTML 再退回纯文本（2 次），实际 %d 次", calls.Load())
	}
}

// 发送：replyTo 是触发这一轮的那条用户消息，带上 reply_parameters；不是数字就不带。
func TestTelegramSendReplyTo(t *testing.T) {
	var got map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = nil // 每次请求都要一份新的：Decode 进同一个 map 不会清掉旧键
		_ = json.NewDecoder(r.Body).Decode(&got)
		_, _ = w.Write([]byte(`{"ok":true,"result":{"message_id":1,"chat":{"id":1,"type":"private"}}}`))
	}))
	defer srv.Close()
	origBase := telegramBaseURL
	telegramBaseURL = srv.URL
	t.Cleanup(func() { telegramBaseURL = origBase })

	b := Bot{Platform: PlatformTelegram, AppID: "1", Secret: "tok"}
	if _, err := (telegramAdapter{}).Send(context.Background(), b, SendTarget{ChatID: "9", Kind: "single"}, "hi", "55"); err != nil {
		t.Fatal(err)
	}
	rp, ok := got["reply_parameters"].(map[string]any)
	if !ok || rp["message_id"].(float64) != 55 {
		t.Fatalf("reply_parameters = %+v", got["reply_parameters"])
	}
	if _, err := (telegramAdapter{}).Send(context.Background(), b, SendTarget{ChatID: "9", Kind: "single"}, "hi", "not-a-number"); err != nil {
		t.Fatal(err)
	}
	if _, has := got["reply_parameters"]; has {
		t.Fatalf("非数字 replyTo 不该带 reply_parameters: %+v", got)
	}
}

// 内联键盘排版：≤2 个按钮放一行；更多时一个一行（手机上一行塞 5 个太挤）。
func TestTelegramInlineKeyboardLayout(t *testing.T) {
	two := telegramInlineKeyboard([]CardButton{{Text: "允许", Allow: true}, {Text: "拒绝"}})
	if len(two) != 1 {
		t.Fatalf("两个按钮应当在一行: %+v", two)
	}
	three := telegramInlineKeyboard([]CardButton{{Text: "A"}, {Text: "B"}, {Text: "C"}})
	if len(three) != 3 {
		t.Fatalf("三个选项应当一个一行: %+v", three)
	}
}

// UpdateCard 要就地编辑并清空 inline_keyboard（按钮消失，不能再点）。
func TestTelegramUpdateCardClearsKeyboard(t *testing.T) {
	var got map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&got)
		_, _ = w.Write([]byte(`{"ok":true,"result":true}`))
	}))
	defer srv.Close()
	origBase := telegramBaseURL
	telegramBaseURL = srv.URL
	t.Cleanup(func() { telegramBaseURL = origBase })

	b := Bot{Platform: PlatformTelegram, AppID: "1", Secret: "tok"}
	err := (telegramAdapter{}).UpdateCard(context.Background(), b, SendTarget{ChatID: "9", Kind: "single"}, "77", "", Card{Title: "t", Body: "已允许"})
	if err != nil {
		t.Fatal(err)
	}
	rm, ok := got["reply_markup"].(map[string]any)
	if !ok {
		t.Fatalf("缺少 reply_markup: %+v", got)
	}
	if kb, ok := rm["inline_keyboard"].([]any); !ok || len(kb) != 0 {
		t.Fatalf("inline_keyboard 应当为空数组: %+v", rm)
	}
	if got["message_id"].(float64) != 77 {
		t.Fatalf("message_id = %v", got["message_id"])
	}
}

// 凭据被拒（401）必须显式包 ErrAuth：supervisor 见到它就不再重连。
func TestTelegramAuthErrorIsFatal(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"ok":false,"error_code":401,"description":"Unauthorized"}`))
	}))
	defer srv.Close()
	origBase := telegramBaseURL
	telegramBaseURL = srv.URL
	t.Cleanup(func() { telegramBaseURL = origBase })

	err := telegramCall(context.Background(), telegramHTTP, "1:tok", "getMe", nil, nil)
	if err == nil {
		t.Fatal("401 应当报错")
	}
	if !isFatalAuth(err) {
		t.Fatalf("401 应当包 ErrAuth（isFatalAuth 为真）: %v", err)
	}
}

// 长轮询循环：拿到更新 → 分派 → offset 推进；429 不当作断线。
func TestTelegramRunDispatchesAndAdvancesOffset(t *testing.T) {
	var polled atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/getMe"):
			_, _ = w.Write([]byte(`{"ok":true,"result":{"id":1,"is_bot":true,"first_name":"b","username":"mybot"}}`))
		case strings.HasSuffix(r.URL.Path, "/getUpdates"):
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if polled.Add(1) == 1 {
				_, _ = w.Write([]byte(`{"ok":true,"result":[{"update_id":10,"message":{"message_id":5,"chat":{"id":99,"type":"private","first_name":"张三"},"from":{"id":7},"date":1700000000,"text":"@mybot 你好"}}]}`))
				return
			}
			// 第二轮：确认 offset 已经推进到 11。
			if off, ok := body["offset"].(float64); !ok || off != 11 {
				t.Errorf("offset = %v，期望 11", body["offset"])
			}
			_, _ = w.Write([]byte(`{"ok":true,"result":[]}`))
		default:
			_, _ = w.Write([]byte(`{"ok":true,"result":true}`))
		}
	}))
	defer srv.Close()
	origBase := telegramBaseURL
	telegramBaseURL = srv.URL
	t.Cleanup(func() { telegramBaseURL = origBase })

	ctx, cancel := context.WithCancel(context.Background())
	got := make(chan Inbound, 1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = (telegramAdapter{}).run(ctx, Bot{ID: "b1", Platform: PlatformTelegram, AppID: "1", Secret: "tok"},
			func(in Inbound) { got <- in },
			nil,
			func(string, string) {},
		)
	}()
	select {
	case in := <-got:
		if in.ChatID != "99" || in.Text != "你好" || in.Kind != "single" {
			t.Fatalf("入站消息 = %+v", in)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("没收到消息")
	}
	// 等第二轮轮询把 offset 断言跑完再停。
	time.Sleep(200 * time.Millisecond)
	cancel()
	<-done
}

// 429（retry_after）不是断线：等完接着轮询，不返回错误。
func TestTelegramRunWaitsOn429(t *testing.T) {
	var polls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/getMe") {
			_, _ = w.Write([]byte(`{"ok":true,"result":{"id":1,"is_bot":true,"first_name":"b","username":"mybot"}}`))
			return
		}
		if polls.Add(1) == 1 {
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"ok":false,"error_code":429,"description":"Too Many Requests","parameters":{"retry_after":1}}`))
			return
		}
		_, _ = w.Write([]byte(`{"ok":true,"result":[]}`))
	}))
	defer srv.Close()
	origBase := telegramBaseURL
	telegramBaseURL = srv.URL
	t.Cleanup(func() { telegramBaseURL = origBase })

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- (telegramAdapter{}).run(ctx, Bot{ID: "b1", Platform: PlatformTelegram, AppID: "1", Secret: "tok"},
			func(Inbound) {}, nil, func(string, string) {})
	}()
	select {
	case err := <-done:
		// 只有 ctx 超时（不是 429 本身）才算通过：429 被当作断线返回错误就是失败。
		if err != nil && err.Error() != context.DeadlineExceeded.Error() {
			t.Fatalf("429 不该让轮询退出: %v", err)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("轮询没有退出")
	}
	if polls.Load() < 2 {
		t.Fatalf("429 之后应当继续轮询，实际只轮询了 %d 次", polls.Load())
	}
}

// 缺 token 要直接报凭据错误（supervisor 不再重连）。
func TestTelegramRunRejectsEmptyToken(t *testing.T) {
	err := (telegramAdapter{}).run(context.Background(), Bot{ID: "b1", Platform: PlatformTelegram},
		func(Inbound) {}, nil, func(string, string) {})
	if !isFatalAuth(err) {
		t.Fatalf("缺 token 应当包 ErrAuth: %v", err)
	}
}

// 出站错误里的 Bot Token 必须被抹掉：token 就写在 URL 里，`*url.Error` 会把整串
// 带出来，而这个错误会进 LastError 并原样显示在 BOT 页（截图里能看到整串 token）。
// 洗完之后错误链还要在（errors.Is 仍要能认出 ErrAuth）。
func TestTelegramErrorScrubsToken(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = w.Write([]byte(`{"ok":false,"error_code":401,"description":"Unauthorized"}`))
	}))
	defer srv.Close()
	origBase := telegramBaseURL
	telegramBaseURL = srv.URL
	t.Cleanup(func() { telegramBaseURL = origBase })

	const token = "123456:SECRET-TOKEN-VALUE"
	err := telegramCall(context.Background(), telegramHTTP, token, "getMe", nil, nil)
	if err == nil {
		t.Fatal("401 应当报错")
	}
	if strings.Contains(err.Error(), "SECRET-TOKEN-VALUE") {
		t.Fatalf("错误里泄露了 token: %v", err)
	}
	if !isFatalAuth(err) {
		t.Fatalf("洗完仍然要能认出 ErrAuth: %v", err)
	}
}

// 传输层错误（连接被代理打断）同样要洗掉 token——截图里那条就是这个形状。
func TestTelegramTransportErrorScrubsToken(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hj, ok := w.(http.Hijacker); ok {
			if conn, _, err := hj.Hijack(); err == nil {
				_, _ = conn.Write([]byte("\x00\x00\x12\x04\x00\x00\x00\x00"))
				conn.Close()
				return
			}
		}
	}))
	defer srv.Close()
	origBase := telegramBaseURL
	telegramBaseURL = srv.URL
	t.Cleanup(func() { telegramBaseURL = origBase })

	const token = "123456:SECRET-TOKEN-VALUE"
	err := telegramCall(context.Background(), telegramHTTP, token, "getMe", nil, nil)
	if err == nil {
		t.Fatal("畸形响应应当报错")
	}
	if strings.Contains(err.Error(), "SECRET-TOKEN-VALUE") {
		t.Fatalf("错误里泄露了 token: %v", err)
	}
}

// 截断按 UTF-16 code unit 算，不是 rune：Telegram 的 4096 上限按 UTF-16 算，
// 一个 emoji 占 2 个单元。按 rune 数会少算一半——emoji 多的长回复被平台拒成
// MESSAGE_TOO_LONG，整条发不出去。
func TestTelegramClipCountsUTF16(t *testing.T) {
	// 3000 个 emoji = 3000 rune 但 6000 个 UTF-16 单元 → 超过 4096，必须截断。
	emoji := strings.Repeat("😀", 3000)
	got := telegramClip(emoji)
	if utf16Len(got) > telegramMaxText {
		t.Fatalf("截断后仍有 %d 个 UTF-16 单元，超过 %d", utf16Len(got), telegramMaxText)
	}
	// 截断不能把代理对劈成两半（半个 emoji 是无效 UTF-8）。
	if !utf8.ValidString(got) {
		t.Fatal("截断切在代理对中间，产生了无效 UTF-8")
	}
	// 短消息原样返回（不截断）。
	short := strings.Repeat("😀", 100)
	if telegramClip(short) != short {
		t.Fatal("没超限的文本不该被截断")
	}
	// 恰好 4096 个 UTF-16 单元（2048 个 emoji）不截断。
	exact := strings.Repeat("😀", 2048)
	if telegramClip(exact) != exact {
		t.Fatal("恰好 4096 单元不该被截断")
	}
}

// 发送被 429 限流时：等 retry_after 后重试，最终成功（不是直接失败丢段）。
func TestTelegramSendRetriesOn429(t *testing.T) {
	origBackoff := retryBackoff
	retryBackoff = 0
	t.Cleanup(func() { retryBackoff = origBackoff })

	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"ok":false,"error_code":429,"description":"Too Many Requests","parameters":{"retry_after":0}}`))
			return
		}
		_, _ = w.Write([]byte(`{"ok":true,"result":{"message_id":88,"chat":{"id":1,"type":"private"}}}`))
	}))
	defer srv.Close()
	origBase := telegramBaseURL
	telegramBaseURL = srv.URL
	t.Cleanup(func() { telegramBaseURL = origBase })

	b := Bot{Platform: PlatformTelegram, AppID: "1", Secret: "tok"}
	id, err := (telegramAdapter{}).Send(context.Background(), b, SendTarget{ChatID: "9", Kind: "single"}, "hi", "")
	if err != nil {
		t.Fatalf("429 之后应当重试成功: %v", err)
	}
	if id != "88" {
		t.Fatalf("消息 id = %q", id)
	}
	if calls.Load() != 2 {
		t.Fatalf("应当尝试 2 次（首次 429 + 重试），实际 %d 次", calls.Load())
	}
}

// 429 重试次数用尽：把 429 交回去（不无限重试）。
func TestTelegramSendGivesUpAfterRetries(t *testing.T) {
	origBackoff := retryBackoff
	retryBackoff = 0
	t.Cleanup(func() { retryBackoff = origBackoff })

	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"ok":false,"error_code":429,"description":"Too Many Requests","parameters":{"retry_after":0}}`))
	}))
	defer srv.Close()
	origBase := telegramBaseURL
	telegramBaseURL = srv.URL
	t.Cleanup(func() { telegramBaseURL = origBase })

	b := Bot{Platform: PlatformTelegram, AppID: "1", Secret: "tok"}
	if _, err := (telegramAdapter{}).Send(context.Background(), b, SendTarget{ChatID: "9", Kind: "single"}, "hi", ""); err == nil {
		t.Fatal("一直 429 应当最终报错")
	}
	if got := calls.Load(); got != telegramRetryAttempts {
		t.Fatalf("应当尝试 %d 次，实际 %d 次", telegramRetryAttempts, got)
	}
}

// ctx 取消要能打断 429 的等待（不能干等 retry_after）。
func TestTelegramCall429RespectsContext(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"ok":false,"error_code":429,"description":"Too Many Requests","parameters":{"retry_after":30}}`))
	}))
	defer srv.Close()
	origBase := telegramBaseURL
	telegramBaseURL = srv.URL
	t.Cleanup(func() { telegramBaseURL = origBase })

	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	start := time.Now()
	err := telegramCall(ctx, telegramHTTP, "1:tok", "sendMessage", map[string]any{"chat_id": "1", "text": "x"}, nil)
	if err == nil {
		t.Fatal("ctx 取消应当报错")
	}
	if time.Since(start) > 2*time.Second {
		t.Fatalf("等待没有被 ctx 打断（耗时 %s）", time.Since(start))
	}
}

// 出站媒体：PNG 走 sendPhoto、其余 / 大图走 sendDocument，multipart 字段与
// reply_parameters 都要带对，返回平台消息 id。
func TestTelegramSendMediaMultipart(t *testing.T) {
	type gotReq struct {
		path       string
		chatID     string
		replyParam string
		filename   string
		mediaType  string
		data       []byte
	}
	var reqs []gotReq
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseMultipartForm(8 << 20); err != nil {
			t.Errorf("ParseMultipartForm: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		field := "photo"
		if strings.HasSuffix(r.URL.Path, "/sendDocument") {
			field = "document"
		}
		f, h, err := r.FormFile(field)
		if err != nil {
			t.Errorf("缺少 %s: %v", field, err)
			_, _ = w.Write([]byte(`{"ok":false,"error_code":400,"description":"no file"}`))
			return
		}
		data, _ := io.ReadAll(f)
		_ = f.Close()
		reqs = append(reqs, gotReq{
			path:       r.URL.Path,
			chatID:     r.FormValue("chat_id"),
			replyParam: r.FormValue("reply_parameters"),
			filename:   h.Filename,
			mediaType:  h.Header.Get("Content-Type"),
			data:       data,
		})
		_, _ = w.Write([]byte(`{"ok":true,"result":{"message_id":99}}`))
	}))
	defer srv.Close()
	origBase := telegramBaseURL
	telegramBaseURL = srv.URL
	t.Cleanup(func() { telegramBaseURL = origBase })

	adapter := telegramAdapter{}
	bot := Bot{Platform: PlatformTelegram, AppID: "123", Secret: "tok"}
	target := SendTarget{ChatID: "42", Kind: "single"}
	id, err := adapter.SendMedia(context.Background(), bot, target, OutboundMedia{
		Name: "cat.png", MediaType: "image/png", Data: []byte("PNGDATA"),
	}, "7")
	if err != nil {
		t.Fatalf("SendMedia png: %v", err)
	}
	if id != "99" {
		t.Fatalf("message id = %q", id)
	}
	id, err = adapter.SendMedia(context.Background(), bot, target, OutboundMedia{
		Name: "anim.gif", MediaType: "image/gif", Data: []byte("GIFDATA"),
	}, "")
	if err != nil {
		t.Fatalf("SendMedia gif: %v", err)
	}
	if len(reqs) != 2 {
		t.Fatalf("请求数 = %d", len(reqs))
	}
	if reqs[0].path != "/bot123:tok/sendPhoto" || reqs[0].chatID != "42" || reqs[0].filename != "cat.png" || reqs[0].mediaType != "image/png" || string(reqs[0].data) != "PNGDATA" {
		t.Fatalf("sendPhoto 请求 = %+v", reqs[0])
	}
	if !strings.Contains(reqs[0].replyParam, `"message_id":7`) {
		t.Fatalf("reply_parameters = %q", reqs[0].replyParam)
	}
	if reqs[1].path != "/bot123:tok/sendDocument" || reqs[1].filename != "anim.gif" || reqs[1].replyParam != "" {
		t.Fatalf("sendDocument 请求 = %+v", reqs[1])
	}
}

// 媒体下载 URL 里带着 Bot Token：网络错误会被拼进对话正文与转录，必须脱敏。
func TestFetchMediaErrorScrubsBotToken(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "/getFile") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true,"result":{"file_path":"photos/a.jpg"}}`)
			return
		}
		// 直接断开连接：制造一条带完整 URL 的 *url.Error。
		if hj, ok := w.(http.Hijacker); ok {
			if conn, _, err := hj.Hijack(); err == nil {
				_ = conn.Close()
				return
			}
		}
		http.Error(w, "boom", http.StatusInternalServerError)
	}))
	defer srv.Close()

	oldBase, oldHTTP := telegramBaseURL, telegramHTTP
	telegramBaseURL = srv.URL
	telegramHTTP = srv.Client()
	defer func() {
		telegramBaseURL = oldBase
		telegramHTTP = oldHTTP
	}()

	var a telegramAdapter
	b := Bot{AppID: "12345", Secret: "secret-token"}
	_, _, err := a.FetchMedia(context.Background(), b, Media{Kind: MediaImage, FileID: "f1"}, 1024)
	if err == nil {
		t.Fatal("断开的连接应报错")
	}
	if strings.Contains(err.Error(), "secret-token") {
		t.Fatalf("错误文本泄漏了 Bot Token: %v", err)
	}
}
