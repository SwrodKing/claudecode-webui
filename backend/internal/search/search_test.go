package search

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestNormalizeBase(t *testing.T) {
	cases := []struct {
		in, want string
		bad      bool
	}{
		{"", DefaultBaseURL, false},
		{"https://api.deepseek.com/v1/tools/", "https://api.deepseek.com/v1/tools", false},
		{"http://gw.local/api/v1/tools", "http://gw.local/api/v1/tools", false},
		{"ftp://x", "", true},
		{"api.deepseek.com", "", true},
	}
	for _, c := range cases {
		got, err := NormalizeBase(c.in)
		if c.bad {
			if err == nil {
				t.Fatalf("%q 应当报错，实际 %q", c.in, got)
			}
			continue
		}
		if err != nil || got != c.want {
			t.Fatalf("%q → %q, %v，期望 %q", c.in, got, err, c.want)
		}
	}
}

func TestSearchSendsBearerAndClampsCount(t *testing.T) {
	var gotAuth, gotPath string
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotPath = r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		_, _ = w.Write([]byte(`{"results":[{"title":"T","url":"https://x","snippet":"S","date":"2026-01-01"}]}`))
	}))
	defer srv.Close()

	res, err := Search(context.Background(), srv.URL, "k-123", "deepseek 搜索", 999)
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if gotAuth != "Bearer k-123" {
		t.Fatalf("Authorization = %q", gotAuth)
	}
	if gotPath != "/search" {
		t.Fatalf("path = %q，期望 /search", gotPath)
	}
	// 结果数会被夹到 50；need_content 必须显式为 false（默认不带正文）。
	if gotBody["count"] != float64(MaxCount) || gotBody["need_content"] != false {
		t.Fatalf("请求体 = %v", gotBody)
	}
	if len(res) != 1 || res[0].Title != "T" || res[0].URL != "https://x" {
		t.Fatalf("结果 = %+v", res)
	}
}

func TestSearchErrors(t *testing.T) {
	if _, err := Search(context.Background(), "", "", "q", 5); err != ErrNoKey {
		t.Fatalf("缺密钥: %v，期望 ErrNoKey", err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "invalid token", http.StatusUnauthorized)
	}))
	defer srv.Close()
	_, err := Search(context.Background(), srv.URL, "bad", "q", 5)
	if err == nil || !strings.Contains(err.Error(), "401") || !strings.Contains(err.Error(), "invalid token") {
		t.Fatalf("401 应带状态码与响应片段: %v", err)
	}
}

func TestFetchReturnsMarkdown(t *testing.T) {
	var gotURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/fetch" {
			t.Errorf("path = %q", r.URL.Path)
		}
		var body map[string]string
		_ = json.NewDecoder(r.Body).Decode(&body)
		gotURL = body["url"]
		w.Header().Set("Content-Type", "text/markdown")
		_, _ = w.Write([]byte("# 标题\n\n正文"))
	}))
	defer srv.Close()

	md, err := Fetch(context.Background(), srv.URL, "k", "https://example.com/a")
	if err != nil {
		t.Fatalf("Fetch: %v", err)
	}
	if gotURL != "https://example.com/a" {
		t.Fatalf("url = %q", gotURL)
	}
	if !strings.Contains(md, "正文") {
		t.Fatalf("markdown = %q", md)
	}
	if _, err := Fetch(context.Background(), srv.URL, "k", "file:///etc/passwd"); err == nil {
		t.Fatalf("非 http(s) 应当被拒")
	}
}

// DeepSeek 的 `/fetch` 回的是 **JSON 信封**（实测 2026-12，109 条真实结果全是）：
// 以前 `Fetch` 直接 `return string(b)`，模型与卡片拿到的就是一整串 `{"content":"…"}`。
// 夹具是实测响应（https://example.com 的原文只留前两行）。
func TestFetchUnwrapsDeepSeekEnvelope(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"content": "**标题**: Example Domain\n\nThis domain is for use in documentation examples.",
			"content_length": 74,
			"content_type": "text/markdown",
			"status_code": 200,
			"title": "Example Domain",
			"truncated": false,
			"url": "https://example.com"
		}`))
	}))
	defer srv.Close()

	md, err := Fetch(context.Background(), srv.URL, "k", "https://example.com")
	if err != nil {
		t.Fatalf("Fetch: %v", err)
	}
	if strings.Contains(md, `"content"`) {
		t.Fatalf("信封没解开：%q", md)
	}
	if !strings.Contains(md, "Example Domain") || !strings.Contains(md, "documentation examples") {
		t.Fatalf("正文丢了：%q", md)
	}
}

// `truncated: true` 要带一句说明：与直连那一路的「已截断」同一口径。
func TestFetchEnvelopeTruncatedNote(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"content":"正文片段","truncated":true}`))
	}))
	defer srv.Close()

	md, err := Fetch(context.Background(), srv.URL, "k", "https://example.com")
	if err != nil {
		t.Fatalf("Fetch: %v", err)
	}
	if !strings.Contains(md, "正文片段") || !strings.Contains(md, "已截断") {
		t.Fatalf("截断说明 = %q", md)
	}
}

// 不是 JSON 信封（老网关 / 别家兼容端点回裸 Markdown）时原样返回，不丢内容。
func TestFetchPassesThroughBareMarkdown(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("# 标题\n\n正文"))
	}))
	defer srv.Close()

	md, err := Fetch(context.Background(), srv.URL, "k", "https://example.com")
	if err != nil {
		t.Fatalf("Fetch: %v", err)
	}
	if !strings.Contains(md, "# 标题") || !strings.Contains(md, "正文") {
		t.Fatalf("markdown = %q", md)
	}
}

// JSON 解析失败（响应体以 `{` 开头但其实是坏的 / 截断的）：原样返回而不是丢掉。
func TestFetchBrokenJSONNotDropped(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"content":"被截断的响应`))
	}))
	defer srv.Close()

	md, err := Fetch(context.Background(), srv.URL, "k", "https://example.com")
	if err != nil {
		t.Fatalf("Fetch: %v", err)
	}
	if !strings.Contains(md, "被截断的响应") {
		t.Fatalf("内容被丢掉了：%q", md)
	}
}

// 响应带 usage 时（部分自建中转会带）要能解析出来给工具用量统计；官方不返回时保持 nil。
func TestSearchDetailedParsesOptionalUsage(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"results":[{"title":"T","url":"https://x"}],"usage":{"input_tokens":12,"output_tokens":3,"total_tokens":15}}`))
	}))
	defer srv.Close()

	out, err := SearchDetailed(context.Background(), srv.URL, "k", "q", 5)
	if err != nil {
		t.Fatalf("SearchDetailed: %v", err)
	}
	if len(out.Results) != 1 || out.Usage == nil {
		t.Fatalf("结果或 usage 丢了: %+v", out)
	}
	in, o, total := out.Usage.Normalized()
	if in != 12 || o != 3 || total != 15 {
		t.Fatalf("usage = %d/%d/%d", in, o, total)
	}
}

func TestFetchDetailedParsesEnvelopeUsage(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"content":"正文","usage":{"prompt_tokens":7,"completion_tokens":2}}`))
	}))
	defer srv.Close()

	md, usage, err := FetchDetailed(context.Background(), srv.URL, "k", "https://example.com")
	if err != nil {
		t.Fatalf("FetchDetailed: %v", err)
	}
	if md != "正文" {
		t.Fatalf("正文 = %q", md)
	}
	if usage == nil {
		t.Fatal("信封里的 usage 丢了")
	}
	// prompt/completion 命名也要认；缺 total 时用两者之和。
	in, out, total := usage.Normalized()
	if in != 7 || out != 2 || total != 9 {
		t.Fatalf("usage = %d/%d/%d", in, out, total)
	}
}

func TestFetchDetailedNoUsageWhenBareMarkdown(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("# 裸 Markdown"))
	}))
	defer srv.Close()
	md, usage, err := FetchDetailed(context.Background(), srv.URL, "k", "https://example.com")
	if err != nil || md != "# 裸 Markdown" || usage != nil {
		t.Fatalf("md=%q usage=%v err=%v", md, usage, err)
	}
}
