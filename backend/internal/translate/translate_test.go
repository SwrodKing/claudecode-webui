package translate

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"ccweb/backend/internal/settings"
)

func TestUTF16LengthAndTargetLanguage(t *testing.T) {
	if got := UTF16Length("a中😀"); got != 4 {
		t.Fatalf("UTF16Length = %d，期望 4", got)
	}
	if got := TargetLanguage("zh", "bing"); got != "zh-Hans" {
		t.Fatalf("Bing 中文目标 = %q", got)
	}
	if got := TargetLanguage("zh", "google"); got != "zh-CN" {
		t.Fatalf("Google 中文目标 = %q", got)
	}
	if got := TargetLanguage("en", "bing"); got != "en" {
		t.Fatalf("英文目标 = %q", got)
	}
}

func TestAnonymousTranslationCacheAndPurge(t *testing.T) {
	var calls atomic.Int32
	var gotQuery string
	var gotBody string
	var gotContentType string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		gotQuery = r.URL.RawQuery
		gotContentType = r.Header.Get("Content-Type")
		data, _ := io.ReadAll(r.Body)
		gotBody = string(data)
		w.Header().Set("content-type", "application/json")
		_, _ = io.WriteString(w, `[{"translations":[{"text":"你好"}]}]`)
	}))
	defer ts.Close()

	cacheDir := t.TempDir()
	cfg := Config{CacheDir: cacheDir, BingEndpoint: ts.URL + "/bing"}
	svc := New(cfg)
	ctx := context.Background()
	out, err := svc.TranslateAnonymous(ctx, "session-1", "bing", "Hello", "zh-Hans")
	if err != nil {
		t.Fatalf("TranslateAnonymous: %v", err)
	}
	if out != "你好" || calls.Load() != 1 {
		t.Fatalf("out=%q calls=%d", out, calls.Load())
	}
	if !strings.Contains(gotQuery, "to=zh-Hans") || !strings.Contains(gotQuery, "isEnterpriseClient=false") {
		t.Fatalf("query = %q", gotQuery)
	}
	if !strings.Contains(gotContentType, "application/json") || gotBody != `["Hello"]` {
		t.Fatalf("content-type=%q body=%q", gotContentType, gotBody)
	}
	if _, err := svc.TranslateAnonymous(ctx, "session-1", "bing", "Hello", "zh-Hans"); err != nil {
		t.Fatalf("缓存命中失败: %v", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("相同片段应命中缓存，calls=%d", calls.Load())
	}

	// 新进程（新 Service）应能从磁盘缓存命中。
	reopened := New(cfg)
	if out, err := reopened.TranslateAnonymous(ctx, "session-1", "bing", "Hello", "zh-Hans"); err != nil || out != "你好" {
		t.Fatalf("重启后缓存命中失败: out=%q err=%v", out, err)
	}
	if calls.Load() != 1 {
		t.Fatalf("重启后不应重新请求，calls=%d", calls.Load())
	}
	entries, err := os.ReadDir(cacheDir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("缓存目录 = %v err=%v", entries, err)
	}
	if strings.Contains(entries[0].Name(), "session-1") {
		t.Fatalf("缓存文件名不应暴露会话 id: %s", entries[0].Name())
	}

	reopened.Purge("session-1")
	if _, err := os.Stat(cacheDir + "/" + entries[0].Name()); !os.IsNotExist(err) {
		t.Fatalf("Purge 后缓存文件应删除: %v", err)
	}
	if _, err := reopened.TranslateAnonymous(ctx, "session-1", "bing", "Hello", "zh-Hans"); err != nil {
		t.Fatalf("重翻失败: %v", err)
	}
	if calls.Load() != 2 {
		t.Fatalf("Purge 后应重新请求，calls=%d", calls.Load())
	}
}

func TestGoogleAnonymousTranslation(t *testing.T) {
	var form map[string]string
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, _ := io.ReadAll(r.Body)
		values := parseForm(string(data))
		form = values
		if r.URL.Query().Has("q") {
			t.Errorf("原文不应出现在 query: %s", r.URL.RawQuery)
		}
		w.Header().Set("content-type", "application/json")
		_, _ = io.WriteString(w, `[[["你好","Hello",null,null]],null,"en"]`)
	}))
	defer ts.Close()
	svc := New(Config{GoogleEndpoint: ts.URL + "/google"})
	out, err := svc.TranslateAnonymous(context.Background(), "s", "google", "Hello", "zh-CN")
	if err != nil || out != "你好" {
		t.Fatalf("out=%q err=%v", out, err)
	}
	if form["client"] != "gtx" || form["sl"] != "auto" || form["tl"] != "zh-CN" || form["dt"] != "t" || form["q"] != "Hello" {
		t.Fatalf("form = %+v", form)
	}
}

func parseForm(body string) map[string]string {
	out := map[string]string{}
	for _, pair := range strings.Split(body, "&") {
		parts := strings.SplitN(pair, "=", 2)
		if len(parts) == 2 {
			out[parts[0]] = parts[1]
		}
	}
	return out
}

func TestModelTranslationCacheSeparatesModels(t *testing.T) {
	settings.SetProxySource(func() string { return "" })
	var calls atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		data, _ := io.ReadAll(r.Body)
		var payload map[string]any
		_ = json.Unmarshal(data, &payload)
		w.Header().Set("content-type", "application/json")
		_, _ = fmt.Fprintf(w, `{"content":[{"type":"text","text":"译文-%v"}],"stop_reason":"end_turn"}`, payload["model"])
	}))
	defer ts.Close()
	svc := New(Config{CacheDir: t.TempDir()})
	provider := settings.Provider{ID: "p", BaseURL: ts.URL, Auth: settings.AuthXAPIKey}
	ctx := context.Background()
	out, err := svc.TranslateModel(ctx, "s", provider, "m1", "Hello", "zh-Hans")
	if err != nil || out != "译文-m1" {
		t.Fatalf("out=%q err=%v", out, err)
	}
	if _, err := svc.TranslateModel(ctx, "s", provider, "m1", "Hello", "zh-Hans"); err != nil {
		t.Fatalf("缓存命中: %v", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("同模型应命中缓存，calls=%d", calls.Load())
	}
	out, err = svc.TranslateModel(ctx, "s", provider, "m2", "Hello", "zh-Hans")
	if err != nil || out != "译文-m2" {
		t.Fatalf("换模型 out=%q err=%v", out, err)
	}
	if calls.Load() != 2 {
		t.Fatalf("换模型应重新请求，calls=%d", calls.Load())
	}
}

func TestAnonymousFailureIsNotCached(t *testing.T) {
	var calls atomic.Int32
	var fail atomic.Bool
	fail.Store(true)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if fail.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, `{"error":"down"}`)
			return
		}
		_, _ = io.WriteString(w, `[{"translations":[{"text":"ok"}]}]`)
	}))
	defer ts.Close()
	svc := New(Config{CacheDir: t.TempDir(), BingEndpoint: ts.URL})
	if _, err := svc.TranslateAnonymous(context.Background(), "s", "bing", "Hello", "zh-Hans"); err == nil {
		t.Fatal("503 应失败")
	}
	fail.Store(false)
	out, err := svc.TranslateAnonymous(context.Background(), "s", "bing", "Hello", "zh-Hans")
	if err != nil || out != "ok" || calls.Load() != 2 {
		t.Fatalf("失败不应缓存: out=%q err=%v calls=%d", out, err, calls.Load())
	}
}
