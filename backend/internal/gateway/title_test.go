package gateway

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/settings"
)

func TestMaybeGenerateTitleFirstPrompt(t *testing.T) {
	var requests int32
	modelSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&requests, 1)
		b, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(b, &body)
		if body["model"] != "m" {
			t.Errorf("model = %v", body["model"])
		}
		_, _ = w.Write([]byte(`{"content":[{"type":"text","text":"登录崩溃"}],"stop_reason":"end_turn"}`))
	}))
	defer modelSrv.Close()

	srv, _ := newTestServer(t, "")
	cadence := settings.TitleCadenceFirstPrompt
	if _, err := srv.d.Settings.Apply(settings.Patch{
		Providers: &[]settings.ProviderPatch{{
			ID: "p", Name: "P", BaseURL: modelSrv.URL, APIKey: "k", Models: []string{"m"},
		}},
		Selected:     &settings.Selection{Provider: "p", Model: "m"},
		TitleCadence: &cadence,
	}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	conv, err := conversation.Open(filepath.Join(t.TempDir(), "conversations.json"))
	if err != nil {
		t.Fatalf("conversation.Open: %v", err)
	}
	srv.d.Conversations = conv
	if err := conv.Touch("c1", "/w"); err != nil {
		t.Fatalf("Touch: %v", err)
	}

	srv.maybeGenerateTitle("c1", "p", "m", "登录页一提交就崩", true)
	rec := waitTitle(t, conv, "c1", "登录崩溃")
	if rec.TitleSource != conversation.TitleSourceAuto {
		t.Fatalf("标题来源 = %q", rec.TitleSource)
	}
	if got := atomic.LoadInt32(&requests); got != 1 {
		t.Fatalf("请求次数 = %d", got)
	}

	// 用户改名后 pin 住：再次触发不应发请求，也不能覆盖。
	if err := conv.Rename("c1", "用户标题"); err != nil {
		t.Fatalf("Rename: %v", err)
	}
	srv.maybeGenerateTitle("c1", "p", "m", "再改一次", true)
	time.Sleep(100 * time.Millisecond)
	if got := atomic.LoadInt32(&requests); got != 1 {
		t.Fatalf("pinned 后仍发了 %d 次请求", got)
	}
	if rec, _ := conv.Get("c1"); rec.Title != "用户标题" {
		t.Fatalf("用户标题被覆盖: %q", rec.Title)
	}
}

func TestMaybeGenerateTitleHonorsCadence(t *testing.T) {
	var requests int32
	modelSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&requests, 1)
		_, _ = w.Write([]byte(`{"content":[{"type":"text","text":"新标题"}],"stop_reason":"end_turn"}`))
	}))
	defer modelSrv.Close()

	srv, _ := newTestServer(t, "")
	if _, err := srv.d.Settings.Apply(settings.Patch{
		Providers: &[]settings.ProviderPatch{{
			ID: "p", Name: "P", BaseURL: modelSrv.URL, Models: []string{"m"},
		}},
	}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	conv, err := conversation.Open(filepath.Join(t.TempDir(), "conversations.json"))
	if err != nil {
		t.Fatalf("conversation.Open: %v", err)
	}
	srv.d.Conversations = conv
	if err := conv.Touch("c1", "/w"); err != nil {
		t.Fatalf("Touch: %v", err)
	}

	// 默认 first-prompt：非首条消息不触发。
	srv.maybeGenerateTitle("c1", "p", "m", "第二条", false)
	time.Sleep(100 * time.Millisecond)
	if got := atomic.LoadInt32(&requests); got != 0 {
		t.Fatalf("first-prompt 对非首条消息发了 %d 次请求", got)
	}

	cadence := settings.TitleCadenceEveryPrompt
	if _, err := srv.d.Settings.Apply(settings.Patch{TitleCadence: &cadence}); err != nil {
		t.Fatalf("Apply every-prompt: %v", err)
	}
	srv.maybeGenerateTitle("c1", "p", "m", "第二条", false)
	waitTitle(t, conv, "c1", "新标题")
	if got := atomic.LoadInt32(&requests); got != 1 {
		t.Fatalf("every-prompt 请求次数 = %d", got)
	}
}

func waitTitle(t *testing.T, conv *conversation.Store, id, want string) conversation.Record {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if rec, ok := conv.Get(id); ok && rec.Title == want {
			return rec
		}
		time.Sleep(10 * time.Millisecond)
	}
	rec, _ := conv.Get(id)
	t.Fatalf("等待标题 %q 超时，当前 %+v", want, rec)
	return rec
}

func TestIsSlashCommandText(t *testing.T) {
	for _, text := range []string{"/model", " /clear ", "/compact"} {
		if !isSlashCommandText(text) {
			t.Fatalf("%q 应识别为斜杠命令", text)
		}
	}
	for _, text := range []string{"帮我看看 /etc/passwd", "/tmp 是什么", "第一行\n第二行"} {
		if isSlashCommandText(text) {
			t.Fatalf("%q 不应识别为斜杠命令", text)
		}
	}
}
