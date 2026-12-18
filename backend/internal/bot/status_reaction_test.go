package bot

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeReactionAdapter 实现 Adapter + ReactionAdapter，记录消息与表情调用。
type fakeReactionAdapter struct {
	mu      sync.Mutex
	added   []string // "messageID:emoji"
	removed []string // "messageID:reactionID"
	sent    []string
	// failAdd 非空时让 AddReaction 立刻报错（测试 best-effort）。
	failAdd bool
	// blockAdd 非空时让 AddReaction 阻塞到 ctx 超时（测试超时/不阻塞）。
	blockAdd bool
	// nextID 控制返回的 reaction_id；为空按 "r-"+emoji 生成。
	nextID string
}

func (f *fakeReactionAdapter) Run(context.Context, Bot, func(Inbound), func(string, string)) error {
	return nil
}

func (f *fakeReactionAdapter) Send(_ context.Context, _ Bot, _ SendTarget, text, _ string) (string, error) {
	f.mu.Lock()
	f.sent = append(f.sent, text)
	f.mu.Unlock()
	return "om_reply", nil
}

func (f *fakeReactionAdapter) AddReaction(ctx context.Context, _ Bot, _ SendTarget, messageID, emoji string) (string, error) {
	f.mu.Lock()
	block, fail, next := f.blockAdd, f.failAdd, f.nextID
	f.added = append(f.added, messageID+":"+emoji)
	f.mu.Unlock()
	if block {
		<-ctx.Done()
		return "", ctx.Err()
	}
	if fail {
		return "", fmt.Errorf("reaction unavailable")
	}
	id := next
	if id == "" {
		id = "r-" + emoji
	}
	return id, nil
}

func (f *fakeReactionAdapter) RemoveReaction(_ context.Context, _ Bot, _ SendTarget, messageID, reactionID string) error {
	f.mu.Lock()
	f.removed = append(f.removed, messageID+":"+reactionID)
	f.mu.Unlock()
	return nil
}

func (f *fakeReactionAdapter) snapshot() (added, removed, sent []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.added...), append([]string(nil), f.removed...), append([]string(nil), f.sent...)
}

func waitForReaction(t *testing.T, what string, cond func() bool) {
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

// 飞书表情 API 的路由、请求体与认证（应用身份）。
func TestLarkReactionHTTP(t *testing.T) {
	var calls []struct {
		method string
		path   string
		auth   string
		body   map[string]any
	}
	larkHTTPStub(t, func(r *http.Request) (*http.Response, error) {
		if strings.HasSuffix(r.URL.Path, "/open-apis/auth/v3/tenant_access_token/internal") {
			return larkJSONResponse(200, `{"code":0,"msg":"ok","tenant_access_token":"t-1","expire":7200}`), nil
		}
		c := struct {
			method string
			path   string
			auth   string
			body   map[string]any
		}{method: r.Method, path: r.URL.Path, auth: r.Header.Get("Authorization")}
		if r.Body != nil {
			raw, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(raw, &c.body)
		}
		calls = append(calls, c)
		switch r.Method {
		case http.MethodPost:
			return larkJSONResponse(200, `{"code":0,"msg":"ok","data":{"reaction_id":"r-1"}}`), nil
		case http.MethodDelete:
			return larkJSONResponse(200, `{"code":0,"msg":"ok"}`), nil
		default:
			return larkJSONResponse(404, "not found"), nil
		}
	})
	b := Bot{Platform: PlatformLark, AppID: "cli_app", Secret: "sec"}
	id, err := (larkAdapter{}).AddReaction(context.Background(), b, SendTarget{}, "om_user", "OnIt")
	if err != nil || id != "r-1" {
		t.Fatalf("AddReaction = %q %v", id, err)
	}
	if err := (larkAdapter{}).RemoveReaction(context.Background(), b, SendTarget{}, "om_user", "r-1"); err != nil {
		t.Fatalf("RemoveReaction: %v", err)
	}
	if len(calls) != 2 {
		t.Fatalf("请求数 = %d: %+v", len(calls), calls)
	}
	post := calls[0]
	if post.method != http.MethodPost || post.path != "/open-apis/im/v1/messages/om_user/reactions" || post.auth != "Bearer t-1" {
		t.Fatalf("添加表情请求 = %+v", post)
	}
	rt, _ := post.body["reaction_type"].(map[string]any)
	if rt["emoji_type"] != "OnIt" {
		t.Fatalf("reaction_type = %v", post.body["reaction_type"])
	}
	del := calls[1]
	if del.method != http.MethodDelete || del.path != "/open-apis/im/v1/messages/om_user/reactions/r-1" || del.auth != "Bearer t-1" {
		t.Fatalf("删除表情请求 = %+v", del)
	}
	// 空 id / 空表情直接报错，不发请求。
	if _, err := (larkAdapter{}).AddReaction(context.Background(), b, SendTarget{}, "", "OnIt"); err == nil {
		t.Fatal("空消息 id 应报错")
	}
}

// 成功/失败/清除三种转换：先撤 OnIt，再按结果加 DONE/ERROR（clear 只撤）。
func TestStatusReactionTransitions(t *testing.T) {
	// success
	fa := &fakeReactionAdapter{}
	sr := startStatusReaction(fa, Bot{Label: "飞书"}, SendTarget{}, "om_1", nil)
	waitForReaction(t, "加 OnIt", func() bool {
		a, _, _ := fa.snapshot()
		return len(a) == 1 && a[0] == "om_1:OnIt"
	})
	sr.success()
	sr.wait()
	a, r, _ := fa.snapshot()
	if strings.Join(a, ",") != "om_1:OnIt,om_1:DONE" {
		t.Fatalf("success added = %v", a)
	}
	if strings.Join(r, ",") != "om_1:r-OnIt" {
		t.Fatalf("success removed = %v", r)
	}

	// error
	fe := &fakeReactionAdapter{}
	sr = startStatusReaction(fe, Bot{Label: "飞书"}, SendTarget{}, "om_2", nil)
	waitForReaction(t, "加 OnIt", func() bool {
		a, _, _ := fe.snapshot()
		return len(a) == 1
	})
	sr.fail()
	sr.wait()
	a, r, _ = fe.snapshot()
	if strings.Join(a, ",") != "om_2:OnIt,om_2:ERROR" {
		t.Fatalf("fail added = %v", a)
	}
	if strings.Join(r, ",") != "om_2:r-OnIt" {
		t.Fatalf("fail removed = %v", r)
	}

	// clear：只撤 OnIt，不加终态
	fc := &fakeReactionAdapter{}
	sr = startStatusReaction(fc, Bot{Label: "飞书"}, SendTarget{}, "om_3", nil)
	waitForReaction(t, "加 OnIt", func() bool {
		a, _, _ := fc.snapshot()
		return len(a) == 1
	})
	sr.clear()
	sr.wait()
	a, r, _ = fc.snapshot()
	if len(a) != 1 || a[0] != "om_3:OnIt" {
		t.Fatalf("clear added = %v", a)
	}
	if len(r) != 1 || r[0] != "om_3:r-OnIt" {
		t.Fatalf("clear removed = %v", r)
	}

	// 终态只认第一次：success 之后的 fail/clear 不能把 DONE 再改掉。
	fd := &fakeReactionAdapter{}
	sr = startStatusReaction(fd, Bot{Label: "飞书"}, SendTarget{}, "om_4", nil)
	waitForReaction(t, "加 OnIt", func() bool {
		a, _, _ := fd.snapshot()
		return len(a) == 1
	})
	sr.success()
	sr.fail()
	sr.clear()
	sr.wait()
	a, _, _ = fd.snapshot()
	if strings.Join(a, ",") != "om_4:OnIt,om_4:DONE" {
		t.Fatalf("重复终态改坏了结果: %v", a)
	}

	// nil / 空消息 id：不启动、调用不 panic。
	if sr := startStatusReaction(fa, Bot{}, SendTarget{}, "", nil); sr != nil {
		t.Fatal("空消息 id 不该启动状态表情")
	}
	var nilSR *statusReaction
	nilSR.success()
	nilSR.fail()
	nilSR.clear()
	nilSR.wait()
}

// 表情请求失败或挂住都不能拖慢主流程：超时后结束，且会继续尝试加终态（与 dsh-im 一致）。
func TestStatusReactionBestEffortTimeout(t *testing.T) {
	old := statusReactionTimeout
	statusReactionTimeout = 20 * time.Millisecond
	t.Cleanup(func() { statusReactionTimeout = old })

	fa := &fakeReactionAdapter{blockAdd: true}
	discard := log.New(io.Discard, "", 0)
	start := time.Now()
	sr := startStatusReaction(fa, Bot{Label: "飞书"}, SendTarget{}, "om_1", discard)
	// startStatusReaction 立刻返回（不等待 20ms 的 AddReaction）；finish 也只是入队。
	sr.success()
	if time.Since(start) > time.Second {
		t.Fatalf("状态表情阻塞了调用方: %v", time.Since(start))
	}
	sr.wait()
	if time.Since(start) > time.Second {
		t.Fatalf("状态表情超时收尾太慢: %v", time.Since(start))
	}
	a, _, _ := fa.snapshot()
	if len(a) != 2 || a[0] != "om_1:OnIt" || a[1] != "om_1:DONE" {
		t.Fatalf("超时后应继续尝试终态: %v", a)
	}
}

// Supervisor 集成：收到消息点 OnIt、轮末成功换 DONE；早期失败换 ERROR；重复消息不加表情；
// 同一会话被新消息顶掉时旧消息按成功收尾；Stop 时只撤处理中表情。
func TestSupervisorStatusReactionLifecycle(t *testing.T) {
	setup := func(t *testing.T, adapter *fakeReactionAdapter, workspace string) (*Supervisor, *Store, Bot) {
		t.Helper()
		s, err := Open(filepath.Join(t.TempDir(), "bots.json"))
		if err != nil {
			t.Fatal(err)
		}
		b := Bot{ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "cli", Secret: "sec", Enabled: true,
			Defaults: BotDefaults{Workspace: workspace}}
		if _, err := s.Add(b); err != nil {
			t.Fatal(err)
		}
		registerAdapter(PlatformLark, adapter)
		t.Cleanup(func() { registerAdapter(PlatformLark, larkAdapter{}) })
		deliver := &fakeDeliverer{onDeliver: func(req DeliverRequest) (DeliverResult, error) {
			return DeliverResult{SessionID: "s1", ConversationID: "conv-1", Since: 0}, nil
		}}
		sup := NewSupervisor(s, deliver, t.TempDir(), log.New(io.Discard, "", 0))
		sup.UseAnswerProvider(AnswerProvider{After: func(string, string, int) (string, error) {
			return "回答", nil
		}})
		got, _ := s.Get("b1")
		return sup, s, got
	}

	// 正常一轮：OnIt → 回复 → DONE。
	fa := &fakeReactionAdapter{}
	sup, _, b := setup(t, fa, "/w")
	sup.handleInbound(b, Inbound{ChatID: "oc_1", Kind: "single", MsgID: "om_1", EventID: "ev_1", Text: "你好"})
	waitForReaction(t, "入站加 OnIt", func() bool {
		a, _, _ := fa.snapshot()
		return len(a) == 1 && a[0] == "om_1:OnIt"
	})
	// 重复事件不重复加表情。
	sup.handleInbound(b, Inbound{ChatID: "oc_1", Kind: "single", MsgID: "om_1", EventID: "ev_1", Text: "你好"})
	sup.OnSessionTurnEnd("s1")
	waitForReaction(t, "回复并换 DONE", func() bool {
		a, r, sent := fa.snapshot()
		return strings.Join(a, ",") == "om_1:OnIt,om_1:DONE" &&
			strings.Join(r, ",") == "om_1:r-OnIt" && len(sent) == 1 && sent[0] == "回答"
	})
	// 轮末之后再来一条，旧待回复已摘除，不会重复收尾。
	a, _, _ := fa.snapshot()
	if len(a) != 2 {
		t.Fatalf("重复消息不该多出表情: %v", a)
	}

	// 没有默认工作区：投递前失败，换成 ERROR。
	fe := &fakeReactionAdapter{}
	supE, _, bE := setup(t, fe, "")
	supE.handleInbound(bE, Inbound{ChatID: "oc_1", Kind: "single", MsgID: "om_2", EventID: "ev_2", Text: "你好"})
	waitForReaction(t, "早期失败换 ERROR", func() bool {
		a, r, _ := fe.snapshot()
		return strings.Join(a, ",") == "om_2:OnIt,om_2:ERROR" && len(r) == 1
	})

	// 同一会话的待回复被新消息顶掉：旧消息按成功收尾，新消息自己挂 OnIt。
	fs := &fakeReactionAdapter{}
	supS, _, bS := setup(t, fs, "/w")
	supS.handleInbound(bS, Inbound{ChatID: "oc_1", Kind: "single", MsgID: "om_a", EventID: "ev_a", Text: "第一句"})
	waitForReaction(t, "第一条 OnIt", func() bool {
		a, _, _ := fs.snapshot()
		return len(a) >= 1 && a[0] == "om_a:OnIt"
	})
	supS.handleInbound(bS, Inbound{ChatID: "oc_1", Kind: "single", MsgID: "om_b", EventID: "ev_b", Text: "第二句"})
	waitForReaction(t, "第一条收尾 + 第二条 OnIt", func() bool {
		a, r, _ := fs.snapshot()
		joined := strings.Join(a, ",")
		return strings.Contains(joined, "om_a:DONE") && strings.Contains(joined, "om_b:OnIt") && len(r) == 1
	})
	// Stop 时未结束的第二条只撤掉 OnIt，不追加终态。
	supS.Stop()
	waitForReaction(t, "Stop 撤掉处理中表情", func() bool {
		_, r, _ := fs.snapshot()
		return len(r) == 2
	})
	a2, _, _ := fs.snapshot()
	if strings.Contains(strings.Join(a2, ","), "om_b:DONE") || strings.Contains(strings.Join(a2, ","), "om_b:ERROR") {
		t.Fatalf("Stop 不该给未完成消息加终态: %v", a2)
	}
}

// 表情 API 失败不影响正常回复。
func TestSupervisorStatusReactionFailureDoesNotBlockReply(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "bots.json"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Add(Bot{ID: "b1", Platform: PlatformLark, Label: "飞书", AppID: "cli", Secret: "sec",
		Defaults: BotDefaults{Workspace: "/w"}}); err != nil {
		t.Fatal(err)
	}
	fa := &fakeReactionAdapter{failAdd: true}
	registerAdapter(PlatformLark, fa)
	t.Cleanup(func() { registerAdapter(PlatformLark, larkAdapter{}) })
	sup := NewSupervisor(s, &fakeDeliverer{onDeliver: func(req DeliverRequest) (DeliverResult, error) {
		return DeliverResult{SessionID: "s1", ConversationID: "conv-1"}, nil
	}}, t.TempDir(), log.New(io.Discard, "", 0))
	sup.UseAnswerProvider(AnswerProvider{After: func(string, string, int) (string, error) { return "照常回答", nil }})
	b, _ := s.Get("b1")
	sup.handleInbound(b, Inbound{ChatID: "oc_1", Kind: "single", MsgID: "om_x", EventID: "ev_x", Text: "hi"})
	sup.OnSessionTurnEnd("s1")
	waitForReaction(t, "回复照常发出", func() bool {
		_, _, sent := fa.snapshot()
		return len(sent) == 1 && sent[0] == "照常回答"
	})
}
