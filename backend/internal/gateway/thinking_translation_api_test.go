package gateway

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"ccweb/backend/internal/settings"
	"ccweb/backend/internal/translate"
)

func doTranslationRequest(t *testing.T, srv *Server, token, sessionID, text string) *httptest.ResponseRecorder {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"session_id": sessionID, "text": text})
	req := httptest.NewRequest(http.MethodPost, "/api/thinking-translation", bytes.NewReader(body))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	return rec
}

func TestThinkingTranslationAuthAndValidation(t *testing.T) {
	srv, _ := newTestServer(t, "secret")
	if rec := doTranslationRequest(t, srv, "", "s1", "hello"); rec.Code != http.StatusUnauthorized {
		t.Fatalf("无 token 应 401，实际 %d", rec.Code)
	}
	if rec := doTranslationRequest(t, srv, "secret", "s1", "hello"); rec.Code != http.StatusBadRequest {
		t.Fatalf("关闭时应 400，实际 %d %s", rec.Code, rec.Body.String())
	}
	if _, err := srv.d.Settings.Apply(settings.Patch{ThinkingTranslation: &settings.ThinkingTranslation{Mode: settings.ThinkingTranslationModeBing}}); err != nil {
		t.Fatalf("开启翻译: %v", err)
	}
	if rec := doTranslationRequest(t, srv, "secret", "s1", string(bytes.Repeat([]byte("a"), translate.MaxTextChars+1))); rec.Code != http.StatusBadRequest {
		t.Fatalf("超长片段应 400，实际 %d", rec.Code)
	}
	if rec := doTranslationRequest(t, srv, "secret", "", "hello"); rec.Code != http.StatusBadRequest {
		t.Fatalf("缺对话 id 应 400，实际 %d", rec.Code)
	}
}

func TestThinkingTranslationBingUsesCache(t *testing.T) {
	var calls atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("content-type", "application/json")
		_, _ = io.WriteString(w, `[{"translations":[{"text":"你好"}]}]`)
	}))
	defer ts.Close()
	srv, _ := newTestServer(t, "secret")
	srv.translation = translate.New(translate.Config{CacheDir: t.TempDir(), BingEndpoint: ts.URL})
	if _, err := srv.d.Settings.Apply(settings.Patch{ThinkingTranslation: &settings.ThinkingTranslation{Mode: settings.ThinkingTranslationModeBing}}); err != nil {
		t.Fatalf("开启翻译: %v", err)
	}
	rec := doTranslationRequest(t, srv, "secret", "s1", "Hello")
	if rec.Code != http.StatusOK {
		t.Fatalf("code=%d body=%s", rec.Code, rec.Body.String())
	}
	var out map[string]string
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil || out["text"] != "你好" {
		t.Fatalf("响应=%s err=%v", rec.Body.String(), err)
	}
	if rec := doTranslationRequest(t, srv, "secret", "s1", "Hello"); rec.Code != http.StatusOK {
		t.Fatalf("缓存命中失败: %d", rec.Code)
	}
	if calls.Load() != 1 {
		t.Fatalf("应命中缓存，calls=%d", calls.Load())
	}
}

func TestThinkingTranslationModelRoutes(t *testing.T) {
	settings.SetProxySource(func() string { return "" })
	var calls atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/messages" {
			t.Errorf("path = %s", r.URL.Path)
		}
		calls.Add(1)
		var payload map[string]any
		data, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(data, &payload)
		w.Header().Set("content-type", "application/json")
		_, _ = fmt.Fprintf(w, `{"content":[{"type":"text","text":"模型译文-%v"}],"stop_reason":"end_turn"}`, payload["model"])
	}))
	defer ts.Close()
	srv, _ := newTestServer(t, "secret")
	providers := []settings.ProviderPatch{{ID: "p1", Name: "P1", BaseURL: ts.URL, APIKey: "k", Models: []string{"m1"}}}
	if _, err := srv.d.Settings.Apply(settings.Patch{
		Providers: &providers,
		Selected:  &settings.Selection{Provider: "p1", Model: "m1"},
		ThinkingTranslation: &settings.ThinkingTranslation{
			Mode: settings.ThinkingTranslationModeCustom, Provider: "p1", Model: "m1",
		},
	}); err != nil {
		t.Fatalf("保存设置: %v", err)
	}
	rec := doTranslationRequest(t, srv, "secret", "s1", "Hello")
	if rec.Code != http.StatusOK {
		t.Fatalf("自定义模型 code=%d body=%s", rec.Code, rec.Body.String())
	}
	var out map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if out["text"] != "模型译文-m1" {
		t.Fatalf("响应=%s", rec.Body.String())
	}

	// 跟随对话模型：没有对话记录时退回当前选中模型。
	if _, err := srv.d.Settings.Apply(settings.Patch{ThinkingTranslation: &settings.ThinkingTranslation{Mode: settings.ThinkingTranslationModeFollow}}); err != nil {
		t.Fatalf("切到 follow: %v", err)
	}
	rec = doTranslationRequest(t, srv, "secret", "s1", "Hello again")
	if rec.Code != http.StatusOK {
		t.Fatalf("follow code=%d body=%s", rec.Code, rec.Body.String())
	}
	if calls.Load() != 2 {
		t.Fatalf("模型请求次数 = %d", calls.Load())
	}
}
