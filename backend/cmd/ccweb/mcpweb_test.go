package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ccweb/backend/internal/fetch"
	"ccweb/backend/internal/search"
	"ccweb/backend/internal/usagestat"
)

// writeSettingsBody 把任意一份设置写到临时目录，并让 mcp-web 读它。
func writeSettingsBody(t *testing.T, body map[string]any) string {
	t.Helper()
	dir := t.TempDir()
	b, _ := json.Marshal(body)
	path := filepath.Join(dir, "settings.json")
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatalf("写设置: %v", err)
	}
	t.Setenv("CCWEB_SETTINGS_FILE", path)
	return path
}

// writeSettings 造一份基本的搜索配置。有没有密钥就是开没开（没有第二个开关）。
func writeSettings(t *testing.T, base, key string) {
	t.Helper()
	writeSettingsBody(t, map[string]any{
		"search_base_url": base,
		"search_api_key":  key,
		"search_count":    5,
	})
}

func call(t *testing.T, name string, args map[string]any) toolContent {
	t.Helper()
	raw, _ := json.Marshal(args)
	resp, hasResp := handleRPC(rpcRequest{
		JSONRPC: "2.0",
		ID:      json.RawMessage(`1`),
		Method:  "tools/call",
		Params:  mustJSON(map[string]any{"name": name, "arguments": json.RawMessage(raw)}),
	})
	if !hasResp {
		t.Fatalf("tools/call 必须有回包")
	}
	out, ok := resp.Result.(toolContent)
	if !ok {
		t.Fatalf("回包类型 = %T", resp.Result)
	}
	return out
}

func mustJSON(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

func textOf(res toolContent) string {
	if len(res.Content) == 0 {
		return ""
	}
	s, _ := res.Content[0]["text"].(string)
	return s
}

func TestHandshakeAndToolList(t *testing.T) {
	resp, hasResp := handleRPC(rpcRequest{JSONRPC: "2.0", ID: json.RawMessage(`1`), Method: "initialize"})
	if !hasResp {
		t.Fatalf("initialize 必须有回包")
	}
	res, _ := resp.Result.(map[string]any)
	info, _ := res["serverInfo"].(map[string]any)
	if info["name"] != "ccweb-web" {
		t.Fatalf("serverInfo = %v", info)
	}
	// instructions 会被并进系统提示，是这条服务对模型说话的唯一位置：
	// 少了它，「搜索不可用时用浏览器兜底」这句话就没人说。
	if s, _ := res["instructions"].(string); s != webInstructions {
		t.Fatalf("initialize 必须带 instructions: %q", s)
	}

	resp, _ = handleRPC(rpcRequest{JSONRPC: "2.0", ID: json.RawMessage(`2`), Method: "tools/list"})
	list, _ := resp.Result.(map[string]any)
	tools, _ := list["tools"].([]map[string]any)
	names := make([]string, 0, len(tools))
	for _, tool := range tools {
		names = append(names, tool["name"].(string))
	}
	if len(names) != 2 || names[0] != toolWebSearch || names[1] != toolWebFetch {
		t.Fatalf("工具列表 = %v", names)
	}
}

func TestNotificationsAndUnknownMethods(t *testing.T) {
	// 通知没有 id，不能回包（回了会被 claude 当成未请求的响应）。
	if _, hasResp := handleRPC(rpcRequest{Method: "notifications/initialized"}); hasResp {
		t.Fatalf("初始化通知不应回包")
	}
	resp, hasResp := handleRPC(rpcRequest{JSONRPC: "2.0", ID: json.RawMessage(`3`), Method: "nope"})
	if !hasResp || resp.Error == nil || resp.Error.Code != -32601 {
		t.Fatalf("未知方法应回 -32601: %+v", resp)
	}
}

// stubFreeSearch 替换免费链，返回给定的结果。免费引擎的地址是写死的，
// 单测不能真的联网（慢、且依赖出口 IP 有没有被打标）。
func stubFreeSearch(t *testing.T, out search.FreeOutcome) *[]search.FreeOptions {
	t.Helper()
	var seen []search.FreeOptions
	prev := freeSearch
	freeSearch = func(_ context.Context, _ string, opt search.FreeOptions) search.FreeOutcome {
		seen = append(seen, opt)
		return out
	}
	t.Cleanup(func() { freeSearch = prev })
	return &seen
}

// 没配密钥时**不再报错**，而是走免费引擎兜底——这是这条服务现在还注册着的原因。
// 结果里必须标明来源是免费档，否则模型会把短摘要当成 DeepSeek 那种结构化结果。
func TestMissingKeyFallsBackToFreeEngines(t *testing.T) {
	writeSettings(t, "http://127.0.0.1:1", "")
	stubFreeSearch(t, search.FreeOutcome{
		Engine:  "DuckDuckGo",
		Results: []search.Result{{Title: "示例", URL: "https://example.com/a", Snippet: "摘要"}},
	})
	res := call(t, toolWebSearch, map[string]any{"query": "golang"})
	if res.IsError {
		t.Fatalf("免费兜底不该报错: %+v", res)
	}
	text := textOf(res)
	if !strings.Contains(text, "DuckDuckGo") || !strings.Contains(text, "https://example.com/a") {
		t.Fatalf("结果必须标出来源引擎与链接: %s", text)
	}
	if !strings.Contains(text, "没有配置搜索密钥") {
		t.Fatalf("降级原因要交给模型: %s", text)
	}
}

// DeepSeek 调用失败时同样降级，并把主路的错误原样带上：模型据此决定
// 「换个说法再搜」还是「让用户去查密钥 / 额度」。
func TestDeepSeekFailureFallsBackToFreeEngines(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "quota exceeded", http.StatusPaymentRequired)
	}))
	defer srv.Close()
	writeSettings(t, srv.URL, "secret")
	stubFreeSearch(t, search.FreeOutcome{
		Engine:  "Bing",
		Results: []search.Result{{Title: "示例", URL: "https://www.bing.com/ck/a?!&&p=x", Site: "example.com"}},
	})
	res := call(t, toolWebSearch, map[string]any{"query": "golang"})
	text := textOf(res)
	if res.IsError || !strings.Contains(text, "Bing") {
		t.Fatalf("应降级到免费引擎: %+v", res)
	}
	if !strings.Contains(text, "DeepSeek 调用失败") {
		t.Fatalf("主路失败原因要写出来: %s", text)
	}
	// Bing 的跳转壳解不出真地址时靠 Site 补域名，否则每条结果看起来一模一样。
	if !strings.Contains(text, "站点：example.com") {
		t.Fatalf("Bing 结果要带站点域名: %s", text)
	}
}

// 免费链一条都没拿到：必须把每条路的下场写出来，并明确「别凭记忆补全」。
// 免费引擎最常见的失败是「静默 0 条」，模型很容易把它讲成「网上没有」。
func TestFreeEnginesAllFailExplainsEachAttempt(t *testing.T) {
	writeSettings(t, "http://127.0.0.1:1", "")
	stubFreeSearch(t, search.FreeOutcome{Attempts: []string{
		"DuckDuckGo：反爬校验 HTTP 202",
		"Bing：没有可用结果",
	}})
	res := call(t, toolWebSearch, map[string]any{"query": "golang"})
	if !res.IsError {
		t.Fatalf("全失败应是错误结果: %+v", res)
	}
	text := textOf(res)
	for _, want := range []string{"DuckDuckGo：反爬校验 HTTP 202", "Bing：没有可用结果", "不要凭记忆补全"} {
		if !strings.Contains(text, want) {
			t.Fatalf("缺少 %q：%s", want, text)
		}
	}
}

// 抓取也有免费兜底（直连抓取）。结果里必须标出来源与限制，
// 否则模型会把「静态 HTML 骨架」当成页面全部内容。
func TestFetchFallsBackToDirectFetch(t *testing.T) {
	writeSettings(t, "http://127.0.0.1:1", "")
	stubDirectFetch(t, fetch.Result{
		URL:   "https://example.com/a",
		Title: "示例页",
		Text:  "# 正文\n这是页面内容。",
	}, nil)
	res := call(t, toolWebFetch, map[string]any{"url": "https://example.com/a"})
	if res.IsError {
		t.Fatalf("直连抓取不该报错: %+v", res)
	}
	text := textOf(res)
	for _, want := range []string{"直连抓取", "未执行 JavaScript", "示例页", "https://example.com/a", "这是页面内容"} {
		if !strings.Contains(text, want) {
			t.Fatalf("缺少 %q：%s", want, text)
		}
	}
}

// 两条路都失败时，两条原因都要给：模型据此决定换 URL、还是改用浏览器。
func TestFetchReportsBothPaths(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "quota exceeded", http.StatusPaymentRequired)
	}))
	defer srv.Close()
	writeSettings(t, srv.URL, "secret")
	stubDirectFetch(t, fetch.Result{}, errors.New("fetch: 地址被拒绝: example.com 解析到非公网地址 10.0.0.1"))

	res := call(t, toolWebFetch, map[string]any{"url": "https://example.com/a"})
	if !res.IsError {
		t.Fatalf("两条路都失败应报错: %+v", res)
	}
	text := textOf(res)
	if !strings.Contains(text, "DeepSeek 那一路") || !strings.Contains(text, "直连抓取那一路") {
		t.Fatalf("两条路的原因都要写出来: %s", text)
	}
	// SSRF 的文案要能原样到达模型（它据此改用浏览器，而不是重试同一地址）。
	if !strings.Contains(text, "非公网地址") {
		t.Fatalf("内网拦截原因不该被吞掉: %s", text)
	}
}

// 直连抓取的错误要原样透传（内网拦截、PDF、编码不支持、404 都是不同建议）。
func TestFetchDirectErrorPassthrough(t *testing.T) {
	writeSettings(t, "http://127.0.0.1:1", "")
	stubDirectFetch(t, fetch.Result{}, fmt.Errorf("%w: %s", fetch.ErrUnsupported, "application/pdf"))
	res := call(t, toolWebFetch, map[string]any{"url": "https://example.com/a.pdf"})
	if !res.IsError || !strings.Contains(textOf(res), "application/pdf") {
		t.Fatalf("错误要透传: %+v", res)
	}
}

func stubDirectFetch(t *testing.T, out fetch.Result, err error) {
	t.Helper()
	prev := directFetch
	directFetch = func(context.Context, string, fetch.Options) (fetch.Result, error) {
		return out, err
	}
	t.Cleanup(func() { directFetch = prev })
}

func TestSearchToolSuccess(t *testing.T) {
	var gotPath, gotAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotAuth = r.URL.Path, r.Header.Get("Authorization")
		_, _ = w.Write([]byte(`{"results":[
			{"title":"DeepSeek 发布","url":"https://example.com/a","summary":"摘要一","date":"2026-01-02"},
			{"title":"第二条","url":"https://example.com/b"}
		]}`))
	}))
	defer srv.Close()
	writeSettings(t, srv.URL, "secret")

	res := call(t, toolWebSearch, map[string]any{"query": "deepseek 新闻"})
	if res.IsError {
		t.Fatalf("不该失败: %s", textOf(res))
	}
	if gotPath != "/search" || gotAuth != "Bearer secret" {
		t.Fatalf("请求 path=%q auth=%q", gotPath, gotAuth)
	}
	text := textOf(res)
	for _, want := range []string{"查询：deepseek 新闻", "https://example.com/a", "摘要一", "2026-01-02", "https://example.com/b"} {
		if !strings.Contains(text, want) {
			t.Fatalf("结果里缺少 %q：\n%s", want, text)
		}
	}
}

func TestFetchToolReturnsMarkdown(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/fetch" {
			t.Errorf("path = %q", r.URL.Path)
		}
		_, _ = w.Write([]byte("# 标题\n\n正文"))
	}))
	defer srv.Close()
	writeSettings(t, srv.URL, "k")

	res := call(t, toolWebFetch, map[string]any{"url": "https://example.com/a"})
	if res.IsError || !strings.Contains(textOf(res), "正文") {
		t.Fatalf("抓取结果 = %+v", res)
	}
}

// 子进程的 cwd 是用户的工作区：定位 settings.json 绝不能靠相对路径，
// 必须和主进程走同一套 config.Load 规则（只给 DATA_DIR 也要能对上）。
func TestSettingsFileFollowsConfigEnv(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("CCWEB_DATA_DIR", dir)
	t.Setenv("CCWEB_SETTINGS_FILE", "")
	if got, want := settingsFile(), filepath.Join(dir, "settings.json"); got != want {
		t.Fatalf("settingsFile() = %q, want %q", got, want)
	}

	explicit := filepath.Join(dir, "custom.json")
	t.Setenv("CCWEB_SETTINGS_FILE", explicit)
	if got := settingsFile(); got != explicit {
		t.Fatalf("显式 CCWEB_SETTINGS_FILE 应优先，实际 = %q", got)
	}
}

// 子命令是独立进程：主进程那套 SetProxySource 不会继承过来。不在这里接上，
// 就会出现「设置页测试连接通、模型真正调用时连不出去」。
func TestSearchUsesConfiguredProxy(t *testing.T) {
	var gotHost string
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 走 HTTP 代理时请求行是绝对 URI：Host 是目标站点，不是代理自己。
		gotHost = r.Host
		_, _ = w.Write([]byte(`{"results":[{"title":"走的代理","url":"https://example.com/a"}]}`))
	}))
	defer proxy.Close()

	writeSettingsBody(t, map[string]any{
		// .invalid 永远解析不了：只有真的走了代理才可能拿到结果。
		"search_base_url": "http://upstream.invalid/v1/tools",
		"search_api_key":  "k",
		"search_count":    3,
		"proxy_url":       proxy.URL,
	})
	search.SetProxySource(proxySource())
	defer search.SetProxySource(func() string { return "" })

	res := call(t, toolWebSearch, map[string]any{"query": "x"})
	if res.IsError {
		t.Fatalf("没走代理，请求失败了: %s", textOf(res))
	}
	if gotHost != "upstream.invalid" {
		t.Fatalf("代理收到 host = %q", gotHost)
	}
	if !strings.Contains(textOf(res), "走的代理") {
		t.Fatalf("结果 = %s", textOf(res))
	}
}

// 每次调用现读设置：界面上改了代理/密钥不用重开会话。
func TestProxySourceFollowsCurrentSettings(t *testing.T) {
	writeSettingsBody(t, map[string]any{"proxy_url": "http://127.0.0.1:7890"})
	get := proxySource()
	if got := get(); got != "http://127.0.0.1:7890" {
		t.Fatalf("代理 = %q", got)
	}
	writeSettingsBody(t, map[string]any{"proxy_url": ""})
	if got := get(); got != "" {
		t.Fatalf("改回直连后代理应清空，实际 %q", got)
	}
}

// 工具用量：成功的 DeepSeek 搜索 / 抓取写一条 source=deepseek 的记录，响应里带
// usage 就一并记下；自建地址标 endpoint=relay（官方默认地址才是 official）。
func TestWebSearchAndFetchRecordToolUsage(t *testing.T) {
	dataDir := t.TempDir()
	t.Setenv("CCWEB_DATA_DIR", dataDir)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/search":
			_, _ = w.Write([]byte(`{"results":[{"title":"T","url":"https://e.com","summary":"S"}],"usage":{"input_tokens":12,"output_tokens":3}}`))
		case "/fetch":
			_, _ = w.Write([]byte(`{"content":"页面正文"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	writeSettingsBody(t, map[string]any{
		"search_base_url":     srv.URL,
		"search_api_key":      "k-1",
		"search_count":        5,
		"usage_stats_enabled": true,
	})

	if res := call(t, toolWebSearch, map[string]any{"query": "golang"}); res.IsError {
		t.Fatalf("搜索失败: %+v", res)
	}
	if res := call(t, toolWebFetch, map[string]any{"url": "https://e.com/a"}); res.IsError {
		t.Fatalf("抓取失败: %+v", res)
	}

	now := time.Now().UTC()
	out := usagestat.QueryToolUsage(filepath.Join(dataDir, "usage"), usagestat.RangeOptions{
		From: now.Add(-time.Minute), To: now.Add(time.Minute),
	})
	if out.Calls != 2 || len(out.Groups) != 2 {
		t.Fatalf("工具用量 = %+v", out)
	}
	byTool := map[string]usagestat.ToolGroup{}
	for _, g := range out.Groups {
		byTool[g.Tool] = g
	}
	if g := byTool[toolWebSearch]; g.Source != "deepseek" || g.Endpoint != "relay" || g.Calls != 1 ||
		g.InputTokens != 12 || g.OutputTokens != 3 || g.TotalTokens != 15 || g.UsageCalls != 1 {
		t.Fatalf("搜索记录不对: %+v", g)
	}
	if g := byTool[toolWebFetch]; g.Source != "deepseek" || g.Endpoint != "relay" || g.Calls != 1 || g.TotalTokens != 0 {
		t.Fatalf("抓取记录不对: %+v", g)
	}
}

// 免费兜底记 source=free；统计关掉时不写记录。
func TestFreeSearchRecordsUsageAndDisabledWritesNothing(t *testing.T) {
	dataDir := t.TempDir()
	t.Setenv("CCWEB_DATA_DIR", dataDir)
	stubFreeSearch(t, search.FreeOutcome{
		Engine:  "DuckDuckGo",
		Results: []search.Result{{Title: "示例", URL: "https://example.com/a"}},
	})
	writeSettingsBody(t, map[string]any{
		"search_base_url":     "http://127.0.0.1:1",
		"search_api_key":      "",
		"search_count":        5,
		"usage_stats_enabled": true,
	})
	if res := call(t, toolWebSearch, map[string]any{"query": "golang"}); res.IsError {
		t.Fatalf("免费搜索失败: %+v", res)
	}
	now := time.Now().UTC()
	usageDir := filepath.Join(dataDir, "usage")
	out := usagestat.QueryToolUsage(usageDir, usagestat.RangeOptions{
		From: now.Add(-time.Minute), To: now.Add(time.Minute),
	})
	if out.Calls != 1 || len(out.Groups) != 1 || out.Groups[0].Source != "free" {
		t.Fatalf("免费搜索记录不对: %+v", out)
	}

	// 关掉统计后不再追加。
	writeSettingsBody(t, map[string]any{
		"search_base_url":     "http://127.0.0.1:1",
		"search_api_key":      "",
		"search_count":        5,
		"usage_stats_enabled": false,
	})
	if res := call(t, toolWebSearch, map[string]any{"query": "golang"}); res.IsError {
		t.Fatalf("免费搜索失败: %+v", res)
	}
	after := usagestat.QueryToolUsage(usageDir, usagestat.RangeOptions{
		From: now.Add(-time.Minute), To: now.Add(time.Minute),
	})
	if after.Calls != 1 {
		t.Fatalf("统计关闭后不该再写: %+v", after)
	}
}

func TestSearchEndpointKind(t *testing.T) {
	if got := searchEndpointKind(search.DefaultBaseURL); got != "official" {
		t.Fatalf("官方默认地址 = %q", got)
	}
	if got := searchEndpointKind("https://gw.example.com/v1/tools"); got != "relay" {
		t.Fatalf("自建地址 = %q", got)
	}
}
