package bot

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"
)

// fakeStreamAdapter 实现 Adapter + CardReplyAdapter，记录卡片发送 / 更新 / 撤回
// 以及普通 Send 兜底，用来验证 supervisor 的流式状态机。
type fakeStreamAdapter struct {
	mu           sync.Mutex
	nextID       int
	sentCards    []string
	sentReplyTos []string
	updatedIDs   []string
	updatedTexts []string
	deleted      []string
	fallback     []string
	failSendCard bool
	failUpdate   bool
	delay        time.Duration
	inFlight     int
	maxInFlight  int
}

func (f *fakeStreamAdapter) Run(context.Context, Bot, func(Inbound), func(string, string)) error {
	return nil
}

func (f *fakeStreamAdapter) Send(_ context.Context, _ Bot, _ SendTarget, text, _ string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.fallback = append(f.fallback, text)
	return "msg-fallback", nil
}

func (f *fakeStreamAdapter) SendReplyCard(_ context.Context, _ Bot, _ SendTarget, text, replyTo string) (string, error) {
	f.mu.Lock()
	if f.failSendCard {
		f.mu.Unlock()
		return "", errors.New("card send rejected")
	}
	f.inFlight++
	if f.inFlight > f.maxInFlight {
		f.maxInFlight = f.inFlight
	}
	f.nextID++
	id := fmt.Sprintf("card-%d", f.nextID)
	f.sentCards = append(f.sentCards, text)
	f.sentReplyTos = append(f.sentReplyTos, replyTo)
	delay := f.delay
	f.mu.Unlock()
	if delay > 0 {
		time.Sleep(delay)
	}
	f.mu.Lock()
	f.inFlight--
	f.mu.Unlock()
	return id, nil
}

func (f *fakeStreamAdapter) UpdateReplyCard(_ context.Context, _ Bot, _ SendTarget, messageID, text string) error {
	f.mu.Lock()
	f.inFlight++
	if f.inFlight > f.maxInFlight {
		f.maxInFlight = f.inFlight
	}
	fail := f.failUpdate
	if !fail {
		f.updatedIDs = append(f.updatedIDs, messageID)
		f.updatedTexts = append(f.updatedTexts, text)
	}
	delay := f.delay
	f.mu.Unlock()
	if delay > 0 {
		time.Sleep(delay)
	}
	f.mu.Lock()
	f.inFlight--
	f.mu.Unlock()
	if fail {
		return errors.New("card update rejected")
	}
	return nil
}

func (f *fakeStreamAdapter) DeleteReplyCard(_ context.Context, _ Bot, _ SendTarget, messageID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deleted = append(f.deleted, messageID)
	return nil
}

func (f *fakeStreamAdapter) snapshot() (sent, updated, deleted, fallback []string, maxInFlight int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.sentCards...),
		append([]string(nil), f.updatedTexts...),
		append([]string(nil), f.deleted...),
		append([]string(nil), f.fallback...),
		f.maxInFlight
}

// setupStreamTest 建一个绑定了飞书聊天的 supervisor，并把流式节奏调快。
func setupStreamTest(t *testing.T, adapter Adapter, answer func() (string, error)) (*Supervisor, *Store) {
	t.Helper()
	oldFirst, oldInterval, oldFailures := streamFirstDelay, streamInterval, streamMaxFailures
	streamFirstDelay = 10 * time.Millisecond
	streamInterval = 5 * time.Millisecond
	streamMaxFailures = 2
	t.Cleanup(func() {
		streamFirstDelay, streamInterval, streamMaxFailures = oldFirst, oldInterval, oldFailures
	})

	s, err := Open(filepath.Join(t.TempDir(), "bots.json"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "a", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind("b1", Binding{ChatID: "oc_chat", Kind: "single", ConversationID: "conv-1", UserID: "ou_1"}); err != nil {
		t.Fatal(err)
	}
	registerAdapter(PlatformLark, adapter)
	t.Cleanup(func() { registerAdapter(PlatformLark, larkAdapter{}) })

	sup := NewSupervisor(s, &fakeDeliverer{}, t.TempDir(), nil)
	if answer != nil {
		sup.UseAnswerProvider(AnswerProvider{After: func(string, string, int) (string, error) {
			return answer()
		}})
	}
	return sup, s
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("等待超时: %s", what)
}

// 流式回答：先发一张卡片，中间用 PATCH 原地更新同一条消息，轮末用转录里的
// 最终答案收尾——不新发第二条消息、也不走普通 Send。
func TestLarkStreamingReplyUpdatesCardInPlace(t *testing.T) {
	fa := &fakeStreamAdapter{}
	sup, _ := setupStreamTest(t, fa, func() (string, error) { return "最终完整回答", nil })

	if !sup.PushTurnEnd("conv-1", 0) {
		t.Fatal("绑定过的对话应当能记待回复")
	}
	sup.OnSessionStream("conv-1", "第一段")
	waitFor(t, "首条卡片发出", func() bool {
		sent, _, _, _, _ := fa.snapshot()
		return len(sent) == 1 && sent[0] == "第一段"
	})

	sup.OnSessionStream("conv-1", "第一段，继续")
	waitFor(t, "中间卡片更新", func() bool {
		_, updated, _, _, _ := fa.snapshot()
		return len(updated) >= 1 && updated[len(updated)-1] == "第一段，继续"
	})

	sup.OnSessionTurnEnd("conv-1")
	waitFor(t, "终稿更新", func() bool {
		_, updated, _, _, _ := fa.snapshot()
		return len(updated) > 0 && updated[len(updated)-1] == "最终完整回答"
	})

	sent, _, deleted, fallback, maxInFlight := fa.snapshot()
	if len(sent) != 1 {
		t.Fatalf("同一轮应当只有一张卡片消息，实际发送 %d 次: %v", len(sent), sent)
	}
	if len(deleted) != 0 {
		t.Fatalf("正常更新不该撤回卡片: %v", deleted)
	}
	if len(fallback) != 0 {
		t.Fatalf("流式成功不该回退普通 Send: %v", fallback)
	}
	if maxInFlight > 1 {
		t.Fatalf("同一张卡片的请求必须串行，最大并发 = %d", maxInFlight)
	}
}

// 短回答（首条延迟内就结束）：不该先发一张半截卡再补丁，直接把终稿发成一张卡片。
func TestLarkStreamingShortTurnSendsSingleFinalCard(t *testing.T) {
	oldFirst := streamFirstDelay
	streamFirstDelay = 2 * time.Second
	t.Cleanup(func() { streamFirstDelay = oldFirst })

	fa := &fakeStreamAdapter{}
	sup, _ := setupStreamTest(t, fa, func() (string, error) { return "短回答", nil })
	// setupStreamTest 会把 streamFirstDelay 改成 10ms；这里在它之后重新放大。
	streamFirstDelay = 2 * time.Second

	sup.PushTurnEnd("conv-1", 0)
	sup.OnSessionStream("conv-1", "短")
	time.Sleep(20 * time.Millisecond) // 让 worker 进入首条延迟等待
	began := time.Now()
	sup.OnSessionTurnEnd("conv-1")
	waitFor(t, "终稿卡片发出", func() bool {
		sent, _, _, _, _ := fa.snapshot()
		return len(sent) == 1
	})
	if elapsed := time.Since(began); elapsed > time.Second {
		t.Fatalf("轮末不应干等首条延迟，耗时 %v", elapsed)
	}
	sent, updated, _, _, _ := fa.snapshot()
	if len(sent) != 1 || sent[0] != "短回答" {
		t.Fatalf("应当只发一张终稿卡片，实际 %v", sent)
	}
	if len(updated) != 0 {
		t.Fatalf("短回答不该走中间 PATCH: %v", updated)
	}
}

// 没收到任何流式正文（或平台不发 stream_event）：轮末仍然发卡片回复，而不是退回富文本。
func TestLarkReplyWithoutStreamUsesCard(t *testing.T) {
	fa := &fakeStreamAdapter{}
	sup, _ := setupStreamTest(t, fa, func() (string, error) { return "直接回答", nil })
	sup.PushTurnEnd("conv-1", 0)
	sup.OnSessionTurnEnd("conv-1")
	waitFor(t, "卡片回复发出", func() bool {
		sent, _, _, _, _ := fa.snapshot()
		return len(sent) == 1
	})
	sent, _, _, fallback, _ := fa.snapshot()
	if sent[0] != "直接回答" {
		t.Fatalf("卡片正文 = %q", sent[0])
	}
	if len(fallback) != 0 {
		t.Fatalf("卡片成功不该再发普通消息: %v", fallback)
	}
}

// 卡片首条发送失败：轮末回退到普通发送，不能把答案丢掉。
func TestLarkCardFailureFallsBackToText(t *testing.T) {
	fa := &fakeStreamAdapter{failSendCard: true}
	sup, _ := setupStreamTest(t, fa, func() (string, error) { return "兜底回答", nil })
	sup.PushTurnEnd("conv-1", 0)
	sup.OnSessionTurnEnd("conv-1")
	waitFor(t, "回退文本发出", func() bool {
		_, _, _, fallback, _ := fa.snapshot()
		return len(fallback) > 0
	})
	_, _, _, fallback, _ := fa.snapshot()
	if !strings.Contains(strings.Join(fallback, ""), "兜底回答") {
		t.Fatalf("回退文本没带答案: %v", fallback)
	}
}

// 流式中间 / 终稿 PATCH 被平台拒绝（如 230075）：撤回已发出的卡片并重发终稿，
// 不把半截回答留在聊天里，也不出现两份最终答案。
func TestLarkStreamUpdateFailureRecallsAndResendsFinal(t *testing.T) {
	fa := &fakeStreamAdapter{failUpdate: true}
	sup, _ := setupStreamTest(t, fa, func() (string, error) { return "最终答案", nil })
	sup.PushTurnEnd("conv-1", 0)
	sup.OnSessionStream("conv-1", "半截")
	waitFor(t, "首条卡片发出", func() bool {
		sent, _, _, _, _ := fa.snapshot()
		return len(sent) == 1
	})
	sup.OnSessionTurnEnd("conv-1")
	waitFor(t, "撤回并重发终稿", func() bool {
		sent, _, deleted, _, _ := fa.snapshot()
		return len(sent) >= 2 && len(deleted) >= 1 && sent[len(sent)-1] == "最终答案"
	})
	sent, _, deleted, fallback, _ := fa.snapshot()
	if sent[0] != "半截" {
		t.Fatalf("首条卡片 = %q", sent[0])
	}
	if deleted[0] != "card-1" {
		t.Fatalf("应当撤回原来那条卡片，实际 %v", deleted)
	}
	if len(fallback) != 0 {
		t.Fatalf("重发成功不该再走普通 Send: %v", fallback)
	}
}

// 只有实现了 CardReplyAdapter 的平台才流式：其它平台不建流式状态，保持轮末一次发送。
func TestStreamingOnlyForCardPlatforms(t *testing.T) {
	fa := &fakeAdapter{runC: make(chan struct{}, 1)}
	registerAdapter(PlatformDingtalk, fa)
	defer registerAdapter(PlatformDingtalk, dingtalkAdapter{})

	s, _ := Open(filepath.Join(t.TempDir(), "bots.json"))
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformDingtalk, Label: "钉钉", AppID: "a", Secret: "s"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Bind("b1", Binding{ChatID: "cid", Kind: "group", ConversationID: "conv-d"}); err != nil {
		t.Fatal(err)
	}
	sup := NewSupervisor(s, &fakeDeliverer{}, t.TempDir(), nil)
	sup.PushTurnEnd("conv-d", 0)
	if sup.WantsStream("conv-d") {
		t.Fatal("钉钉没有回答卡片能力，不该请求流式正文")
	}
	sup.OnSessionStream("conv-d", "一段文字")
	sup.mu.Lock()
	n := len(sup.streams)
	sup.mu.Unlock()
	if n != 0 {
		t.Fatalf("非卡片平台不该建流式状态，实际 %d 条", n)
	}
}

// --- 飞书卡片本身 -------------------------------------------------------------

func TestLarkReplyCardOf(t *testing.T) {
	card := larkReplyCardOf("**标题**\n\n- 一\n- 二")
	if card["schema"] != "2.0" {
		t.Fatalf("schema = %v（对齐 dsh 的 Card JSON 2.0）", card["schema"])
	}
	cfg, _ := card["config"].(map[string]any)
	if cfg["update_multi"] != true {
		t.Fatalf("config = %v（update_multi 是 PATCH 的前提）", cfg)
	}
	body, _ := card["body"].(map[string]any)
	elems, _ := body["elements"].([]any)
	if len(elems) != 1 {
		t.Fatalf("元素数 = %d", len(elems))
	}
	el, _ := elems[0].(map[string]any)
	if el["tag"] != "markdown" {
		t.Fatalf("正文组件 tag = %v（必须是 markdown）", el["tag"])
	}
	if el["content"] != "**标题**\n\n- 一\n- 二" {
		t.Fatalf("content = %q", el["content"])
	}
	if id, _ := el["element_id"].(string); id == "" {
		t.Fatal("markdown 组件缺少 element_id")
	}
}

// 未闭合的代码围栏要在流式中间态补齐：否则后续文字都被渲染成代码块。
func TestLarkReplyCardClosesOpenFence(t *testing.T) {
	card := larkReplyCardOf("开头\n```go\nfmt.Println(1)")
	el := card["body"].(map[string]any)["elements"].([]any)[0].(map[string]any)
	content, _ := el["content"].(string)
	if strings.Count(content, "```") != 2 {
		t.Fatalf("围栏应当成对出现: %q", content)
	}
	if !strings.HasSuffix(content, "\n```") {
		t.Fatalf("缺少结束围栏: %q", content)
	}
	// 已闭合的围栏不重复补。
	closed := larkReplyCardOf("```go\nx\n```\n完")
	cel := closed["body"].(map[string]any)["elements"].([]any)[0].(map[string]any)
	if strings.Count(cel["content"].(string), "```") != 2 {
		t.Fatalf("已闭合围栏被改了: %q", cel["content"])
	}
	// 行内反引号不是围栏。
	inline := larkReplyCardOf("行内 ``` 不算")
	iel := inline["body"].(map[string]any)["elements"].([]any)[0].(map[string]any)
	if iel["content"] != "行内 ``` 不算" {
		t.Fatalf("行内反引号被误判成围栏: %q", iel["content"])
	}
}

// 超长正文按最终 JSON 字节数截断在 30KB 内，并说明去哪儿看全文。
func TestLarkReplyCardTruncates(t *testing.T) {
	long := strings.Repeat("这是一段很长的回答内容，含\"引号\"与\n换行。", 3000)
	card := larkReplyCardOf(long)
	raw, err := marshalLarkContent(card)
	if err != nil {
		t.Fatal(err)
	}
	if len(raw) > larkReplyCardMaxBytes {
		t.Fatalf("卡片 JSON %d 字节，超过平台上限 %d", len(raw), larkReplyCardMaxBytes)
	}
	el := card["body"].(map[string]any)["elements"].([]any)[0].(map[string]any)
	content := el["content"].(string)
	if !strings.Contains(content, "完整回答见 Web 端") {
		t.Fatalf("截断处缺说明: %q", content[len(content)-80:])
	}
	if !utf8.ValidString(content) {
		t.Fatal("截断切断了 UTF-8 序列")
	}
}

// SendReplyCard / UpdateReplyCard / DeleteReplyCard 的 HTTP 路由与载荷。
func TestLarkReplyCardHTTP(t *testing.T) {
	origHTTP := larkHTTP
	t.Cleanup(func() { larkHTTP = origHTTP })
	larkTokens.Lock()
	larkTokens.cache = map[string]cachedToken{}
	larkTokens.Unlock()
	t.Cleanup(func() {
		larkTokens.Lock()
		larkTokens.cache = map[string]cachedToken{}
		larkTokens.Unlock()
	})

	type call struct {
		method  string
		path    string
		msgType string
		content string
	}
	var calls []call
	larkHTTP = &http.Client{Transport: rtFunc(func(r *http.Request) (*http.Response, error) {
		respond := func(body string) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}, nil
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/open-apis/auth/v3/tenant_access_token/internal"):
			return respond(`{"code":0,"msg":"ok","tenant_access_token":"t-1","expire":7200}`)
		case strings.Contains(r.URL.Path, "/open-apis/im/v1/messages"):
			var body struct {
				MsgType string `json:"msg_type"`
				Content string `json:"content"`
			}
			if r.Body != nil {
				_ = json.NewDecoder(r.Body).Decode(&body)
			}
			calls = append(calls, call{method: r.Method, path: r.URL.Path, msgType: body.MsgType, content: body.Content})
			return respond(`{"code":0,"msg":"ok","data":{"message_id":"om-1"}}`)
		default:
			return &http.Response{StatusCode: 404, Header: make(http.Header), Body: io.NopCloser(strings.NewReader("not found"))}, nil
		}
	})}

	bot := Bot{Platform: PlatformLark, AppID: "cli_app", Secret: "sec"}
	target := SendTarget{ChatID: "oc_chat", Kind: "single"}
	ca, ok := CardReplyAdapterFor(PlatformLark)
	if !ok {
		t.Fatal("飞书适配器应实现 CardReplyAdapter")
	}
	id, err := ca.SendReplyCard(context.Background(), bot, target, "第一版", "om_user")
	if err != nil || id != "om-1" {
		t.Fatalf("SendReplyCard = %q %v", id, err)
	}
	if err := ca.UpdateReplyCard(context.Background(), bot, target, "om-1", "第二版"); err != nil {
		t.Fatalf("UpdateReplyCard: %v", err)
	}
	if err := ca.DeleteReplyCard(context.Background(), bot, target, "om-1"); err != nil {
		t.Fatalf("DeleteReplyCard: %v", err)
	}
	if len(calls) != 3 {
		t.Fatalf("请求数 = %d: %+v", len(calls), calls)
	}
	if calls[0].method != http.MethodPost || calls[0].path != "/open-apis/im/v1/messages/om_user/reply" || calls[0].msgType != "interactive" {
		t.Fatalf("发送卡片请求 = %+v", calls[0])
	}
	var first map[string]any
	if err := json.Unmarshal([]byte(calls[0].content), &first); err != nil {
		t.Fatalf("卡片 content 不是 JSON: %v", err)
	}
	if first["schema"] != "2.0" {
		t.Fatalf("卡片 schema = %v", first["schema"])
	}
	if calls[1].method != http.MethodPatch || calls[1].path != "/open-apis/im/v1/messages/om-1" {
		t.Fatalf("更新卡片请求 = %+v", calls[1])
	}
	if !strings.Contains(calls[1].content, "第二版") {
		t.Fatalf("PATCH content = %q", calls[1].content)
	}
	if calls[2].method != http.MethodDelete || calls[2].path != "/open-apis/im/v1/messages/om-1" {
		t.Fatalf("撤回卡片请求 = %+v", calls[2])
	}
}

// 终稿由 CardFinalizer 显式定稿时（钉钉 AI Card），不能在定稿前把 ctx 取消掉。
type fakeFinalizeAdapter struct {
	fakeStreamAdapter
	finalized []string
	ctxErrs   []error
}

func (f *fakeFinalizeAdapter) FinalizeReplyCard(ctx context.Context, _ Bot, _ SendTarget, messageID, text string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.ctxErrs = append(f.ctxErrs, ctx.Err())
	f.finalized = append(f.finalized, messageID+":"+text)
	return nil
}

func TestStreamingFinalizeUsesLiveContext(t *testing.T) {
	oldFirst := streamFirstDelay
	t.Cleanup(func() { streamFirstDelay = oldFirst })

	fa := &fakeFinalizeAdapter{}
	sup, _ := setupStreamTest(t, fa, func() (string, error) { return "最终版", nil })
	streamFirstDelay = 2 * time.Second

	sup.PushTurnEnd("conv-1", 0)
	sup.OnSessionStream("conv-1", "半截")
	time.Sleep(20 * time.Millisecond)
	sup.OnSessionTurnEnd("conv-1")
	waitFor(t, "终稿定稿", func() bool {
		fa.mu.Lock()
		defer fa.mu.Unlock()
		return len(fa.finalized) == 1
	})
	fa.mu.Lock()
	defer fa.mu.Unlock()
	if fa.ctxErrs[0] != nil {
		t.Fatalf("定稿拿到已取消的 context: %v", fa.ctxErrs[0])
	}
	if !strings.HasSuffix(fa.finalized[0], ":最终版") {
		t.Fatalf("finalized = %v", fa.finalized)
	}
}
