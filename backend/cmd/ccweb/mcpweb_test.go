package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"ccweb/backend/internal/search"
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

// 没有密钥就是没启用（内置搜索没有第二个开关）：服务理论上已被 EnsureSearchMCP
// 摘掉，但子进程可能比摘除动作活得久（会话启动时就连上了），所以仍要给可读原因。
func TestMissingKeyExplainsItself(t *testing.T) {
	writeSettings(t, "http://127.0.0.1:1", "")
	res := call(t, toolWebSearch, map[string]any{"query": "x"})
	if !res.IsError || !strings.Contains(textOf(res), "密钥") {
		t.Fatalf("缺密钥应说明: %+v", res)
	}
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
