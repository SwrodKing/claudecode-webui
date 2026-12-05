package settings

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestGenerateTitleRequestAndParse(t *testing.T) {
	var gotPath, gotAuth, gotVersion string
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("x-api-key")
		gotVersion = r.Header.Get("anthropic-version")
		b, _ := io.ReadAll(r.Body)
		if err := json.Unmarshal(b, &gotBody); err != nil {
			t.Errorf("请求体不是 JSON: %v", err)
		}
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{"content":[{"type":"text","text":"**修复登录崩溃**\n这是解释"}],"stop_reason":"end_turn"}`))
	}))
	defer srv.Close()

	p := Provider{ID: "gw", BaseURL: srv.URL, APIKey: "sk-test", Auth: AuthXAPIKey}
	title, err := GenerateTitle(context.Background(), p, "deepseek-v4-flash", []string{"登录页一提交就崩"}, "")
	if err != nil {
		t.Fatalf("GenerateTitle: %v", err)
	}
	if title != "修复登录崩溃" {
		t.Fatalf("title = %q", title)
	}
	if gotPath != "/v1/messages" {
		t.Fatalf("path = %q", gotPath)
	}
	if gotAuth != "sk-test" || gotVersion != "2023-06-01" {
		t.Fatalf("headers: x-api-key=%q anthropic-version=%q", gotAuth, gotVersion)
	}
	if gotBody["model"] != "deepseek-v4-flash" {
		t.Fatalf("model = %v", gotBody["model"])
	}
	if gotBody["max_tokens"] != float64(TitleMaxOutputTokens) {
		t.Fatalf("max_tokens = %v", gotBody["max_tokens"])
	}
	system, _ := gotBody["system"].(string)
	if !strings.Contains(system, "5 words") || !strings.Contains(system, "10 CJK") {
		t.Fatalf("system prompt 缺少长度目标: %q", system)
	}
	if strings.Contains(system, "currentTitle") {
		t.Fatal("没有当前标题时不应出现 currentTitle 指令")
	}
	assertTitleInputContains(t, gotBody, "登录页一提交就崩")
}

func TestGenerateTitleAnchorsCurrentTitle(t *testing.T) {
	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(b, &gotBody)
		_, _ = w.Write([]byte(`{"content":[{"type":"text","text":"登录崩溃"}],"stop_reason":"end_turn"}`))
	}))
	defer srv.Close()

	p := Provider{BaseURL: srv.URL}
	if _, err := GenerateTitle(context.Background(), p, "m", []string{"继续修一下"}, "登录崩溃"); err != nil {
		t.Fatalf("GenerateTitle: %v", err)
	}
	system, _ := gotBody["system"].(string)
	for _, want := range []string{"currentTitle", "return it exactly unchanged", "materially change"} {
		if !strings.Contains(system, want) {
			t.Fatalf("system prompt 缺少 %q: %q", want, system)
		}
	}
	assertTitleInputContains(t, gotBody, "currentTitle")
	assertTitleInputContains(t, gotBody, "继续修一下")
}

func TestGenerateTitleRejectsBadOutputs(t *testing.T) {
	tests := []struct {
		name string
		body string
	}{
		{name: "max tokens", body: `{"content":[{"type":"text","text":"很长的标题"}],"stop_reason":"max_tokens"}`},
		{name: "tool use", body: `{"content":[{"type":"tool_use","id":"t"}],"stop_reason":"tool_use"}`},
		{name: "empty", body: `{"content":[],"stop_reason":"end_turn"}`},
		{name: "blank text", body: `{"content":[{"type":"text","text":"  \n "}],"stop_reason":"end_turn"}`},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			if _, err := GenerateTitle(context.Background(), Provider{BaseURL: srv.URL}, "m", []string{"hi"}, ""); err == nil {
				t.Fatal("应当报错")
			}
		})
	}
}

func TestGenerateTitleHTTPError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, `{"error":{"message":"boom"}}`, http.StatusBadGateway)
	}))
	defer srv.Close()
	_, err := GenerateTitle(context.Background(), Provider{BaseURL: srv.URL}, "m", []string{"hi"}, "")
	if err == nil || !strings.Contains(err.Error(), "502") {
		t.Fatalf("err = %v", err)
	}
}

func TestGenerateTitleInputTooLarge(t *testing.T) {
	hit := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hit = true
	}))
	defer srv.Close()
	_, err := GenerateTitle(context.Background(), Provider{BaseURL: srv.URL}, "m", []string{strings.Repeat("很长的消息", 1000)}, "")
	if !errors.Is(err, ErrTitleInputTooLarge) {
		t.Fatalf("err = %v, want ErrTitleInputTooLarge", err)
	}
	if hit {
		t.Fatal("超预算时不应该发出请求")
	}
}

func TestTitleFromOutput(t *testing.T) {
	tests := []struct {
		in, want string
	}{
		{"**修复登录崩溃**\n解释", "修复登录崩溃"},
		{"***修复登录崩溃***", "修复登录崩溃"},
		{"*修复登录崩溃*", "修复登录崩溃"},
		{"\n\n  修复登录崩溃  \n第二行", "修复登录崩溃"},
		{"a*b*c", "a*b*c"},
		{"", ""},
		// 模型把标签当标题：这是 every-prompt 下最常见的一类脏输出。
		{"新标题建议：\n修复登录崩溃", "修复登录崩溃"},
		{"**新标题建议：**\n修复登录崩溃", "修复登录崩溃"},
		{"标题：修复登录崩溃", "修复登录崩溃"},
		{"Title: Fix the login crash", "Fix the login crash"},
		{"New title:\nFix the login crash", "Fix the login crash"},
		// 只有标签、没有正文：宁可失败保留旧标题，也不要把「新标题建议：」当标题存下去。
		{"新标题建议：", ""},
		{"标题：", ""},
		// 元描述前缀：模型描述「自己要起名」而不是内容，这是中转模型最常犯的一类。
		{"Claude Code 自动生成会话标题：动态更新实现与设置项调整", "动态更新实现与设置项调整"},
		{"Claude Code session title: Fix the login crash", "Fix the login crash"},
		{"Session title: Fix the login crash", "Fix the login crash"},
		{"会话标题：修复登录崩溃", "修复登录崩溃"},
		{"建议标题：修复登录崩溃", "修复登录崩溃"},
		// 只有标签、没有正文时不能切成空串再被误当成「清洗成功」。
		{"Claude Code 自动生成会话标题：", ""},
		// 真标题里带冒号不能被误切。
		{"标题栏样式：改成深色", "标题栏样式：改成深色"},
		{"修复登录崩溃：正则匹配失败", "修复登录崩溃：正则匹配失败"},
		// 引号是另一类：模型爱把标题包在引号里。
		{`"修复登录崩溃"`, "修复登录崩溃"},
		{"「修复登录崩溃」", "修复登录崩溃"},
		// 模型照输入格式回 JSON：围栏行不是标题，要解析出 title 字段。
		{"```json\n{\"title\":\"修复登录崩溃\"}\n```", "修复登录崩溃"},
		{"{\"title\":\"修复登录崩溃\"}", "修复登录崩溃"},
		{"```json", ""},
		{"```\n{\"title\": \"修复登录崩溃\", \"reason\": \"…\"}\n```", "修复登录崩溃"},
		// JSON 被 max_tokens 截断：从残缺文本里捞 title。
		{"{\"title\": \"修复登录崩溃\", \"explanation\": \"因为", "修复登录崩溃"},
		{"```json\n{\n  \"title\": \"修复登录崩溃\",\n  \"explanation\": \"原本想解释很多", "修复登录崩溃"},
		// 残缺 JSON 里没有 title 字段：不能把 `"reason": …` 当成标题。
		{"```json\n{\"reason\": \"因为登录崩了\"}\n```", ""},
		// 行内标记：标签被局部加粗、标题被反引号包住（实测形态）。
		{"**标题：** `新闻与天气查询`", "新闻与天气查询"},
		{"**标题：**", ""},
		{"**新标题建议：** `修复登录崩溃`", "修复登录崩溃"},
		{"标题：**修复登录崩溃**", "修复登录崩溃"},
		{"`新闻与天气查询`", "新闻与天气查询"},
		{"**新闻与天气查询**", "新闻与天气查询"},
		// 单个星号是通配符不是强调，不能动。
		{"修复 *.go 的匹配", "修复 *.go 的匹配"},
		{"foo_bar 命名风格", "foo_bar 命名风格"},
		// Markdown 块级前缀：模型会把标题写成 heading / 列表 / 引用（实测 `# 会话标题更新`）。
		{"# 会话标题更新", "会话标题更新"},
		{"## 会话标题更新", "会话标题更新"},
		{"### **标题：** 新闻查询", "新闻查询"},
		{"# 会话标题：修复登录崩溃", "修复登录崩溃"},
		{"会话标题更新 #", "会话标题更新"},
		{"- 会话标题更新", "会话标题更新"},
		{"* 会话标题更新", "会话标题更新"},
		{"1. 会话标题更新", "会话标题更新"},
		{"> 会话标题更新", "会话标题更新"},
		// 整行只有标记：洗完为空 → 保留旧标题。
		{"#", ""},
		{"# ", ""},
		{"##", ""},
		{"> ", ""},
		{"* ", ""},
		// 表格行不是标题。
		{"| a | b |", ""},
		// 标记后不跟空白就不是标记：这些是真标题，不能动。
		{"#1 优先级排序", "#1 优先级排序"},
		{"-1 修复偏移", "-1 修复偏移"},
		{"1.5 版本兼容", "1.5 版本兼容"},
		{"C# 项目迁移", "C# 项目迁移"},
		// 终端控制序列与方向性字符不该进标题。
		{"\x1b[31m修复登录崩溃\x1b[0m", "修复登录崩溃"},
		{"修复‮登录崩溃", "修复登录崩溃"},
		{"修复​登录崩溃", "修复登录崩溃"},
	}
	for _, tc := range tests {
		if got := titleFromOutput(tc.in); got != tc.want {
			t.Fatalf("titleFromOutput(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func assertTitleInputContains(t *testing.T, body map[string]any, want string) {
	t.Helper()
	messages, _ := body["messages"].([]any)
	if len(messages) != 1 {
		t.Fatalf("messages = %v", body["messages"])
	}
	msg, _ := messages[0].(map[string]any)
	content, _ := msg["content"].(string)
	if !strings.Contains(content, want) {
		t.Fatalf("title input 缺少 %q: %q", want, content)
	}
}
