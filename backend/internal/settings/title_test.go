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
	"time"
	"unicode/utf8"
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
	// 第一次尝试固定带 `thinking: {type:"disabled"}`：推理模型据此把整个预算
	// 留给标题（实测输出从 50 token 降到 5）。
	thinking, _ := gotBody["thinking"].(map[string]any)
	if thinking["type"] != "disabled" {
		t.Fatalf("第一次请求应带 thinking.disabled，实际 %v", gotBody["thinking"])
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

// max_tokens 截断是**可重试**的：模型可能忽略了 thinking.disabled，退回一档
// （不带 thinking + 更大预算）就能拿到标题。这正是 `cn:hy4flash-free` 的形态。
func TestGenerateTitleRetriesWhenThinkingIgnored(t *testing.T) {
	var attempts []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(b, &body)
		attempts = append(attempts, body)
		// 第一次：思考吃光 32 token，没有正文。
		if len(attempts) == 1 {
			_, _ = w.Write([]byte(`{"content":[{"type":"thinking"}],"stop_reason":"max_tokens"}`))
			return
		}
		_, _ = w.Write([]byte(`{"content":[{"type":"text","text":"找1篇新闻"}],"stop_reason":"end_turn"}`))
	}))
	defer srv.Close()

	title, err := GenerateTitle(context.Background(), Provider{BaseURL: srv.URL}, "m", []string{"/goal 找1篇新闻"}, "")
	if err != nil {
		t.Fatalf("第二次应成功: %v", err)
	}
	if title != "找1篇新闻" {
		t.Fatalf("title = %q", title)
	}
	if len(attempts) != 2 {
		t.Fatalf("应重试一次，实际请求 %d 次", len(attempts))
	}
	if _, ok := attempts[0]["thinking"]; !ok {
		t.Fatal("第一次应带 thinking")
	}
	if _, ok := attempts[1]["thinking"]; ok {
		t.Fatal("退回的那次必须去掉 thinking，否则同样的参数会再失败一次")
	}
	if attempts[1]["max_tokens"] != float64(TitleRetryOutputTokens) {
		t.Fatalf("退回的预算应为 %d，实际 %v", TitleRetryOutputTokens, attempts[1]["max_tokens"])
	}
}

// 参数被拒（实测 deepseek 对 thinking.type 的非法取值回 422）也要退回重试：
// 那正是「这个端点不认 disabled」的信号。
func TestGenerateTitleRetriesOnRejectedThinking(t *testing.T) {
	var attempts []map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(b, &body)
		attempts = append(attempts, body)
		if len(attempts) == 1 {
			w.WriteHeader(http.StatusUnprocessableEntity)
			_, _ = w.Write([]byte(`{"type":"error","error":{"type":"invalid_request_error","message":"thinking.type: unknown variant"}}`))
			return
		}
		_, _ = w.Write([]byte(`{"content":[{"type":"text","text":"修复登录崩溃"}],"stop_reason":"end_turn"}`))
	}))
	defer srv.Close()

	title, err := GenerateTitle(context.Background(), Provider{BaseURL: srv.URL}, "m", []string{"登录崩了"}, "")
	if err != nil {
		t.Fatalf("第二次应成功: %v", err)
	}
	if title != "修复登录崩溃" {
		t.Fatalf("title = %q", title)
	}
	if len(attempts) != 2 {
		t.Fatalf("应重试一次，实际 %d 次", len(attempts))
	}
}

// 鉴权 / 配额 / 输入超预算重试也是同样的结果：只能白等一个超时，不重试。
func TestGenerateTitleDoesNotRetryHopelessErrors(t *testing.T) {
	tests := []struct {
		name   string
		status int
	}{
		{name: "unauthorized", status: http.StatusUnauthorized},
		{name: "forbidden", status: http.StatusForbidden},
		{name: "rate limited", status: http.StatusTooManyRequests},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(`{"error":{"message":"nope"}}`))
			}))
			defer srv.Close()
			if _, err := GenerateTitle(context.Background(), Provider{BaseURL: srv.URL}, "m", []string{"hi"}, ""); err == nil {
				t.Fatal("应当报错")
			}
			if calls != 1 {
				t.Fatalf("不该重试，实际请求 %d 次", calls)
			}
		})
	}
}

func TestTitleRetryable(t *testing.T) {
	if titleRetryable(nil) {
		t.Fatal("nil 不该重试")
	}
	if titleRetryable(ErrTitleInputTooLarge) {
		t.Fatal("输入超预算不该重试")
	}
	if !titleRetryable(&titleHTTPError{status: http.StatusUnprocessableEntity}) {
		t.Fatal("参数被拒应重试")
	}
	if !titleRetryable(errors.New("settings: title output reached max_tokens")) {
		t.Fatal("被 max_tokens 截断应重试")
	}
	if !titleRetryable(context.DeadlineExceeded) {
		t.Fatal("超时应重试")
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

// 自动标题的字节硬上限（`TitleMaxBytes`，对齐 DSH 的 `maxTitleBytes: 80`）。
//
// 回归的是三条真实记录：模型把首条消息原样抄回来（44 字）、把自己的改名理由
// 写进标题（62 字）、把对输入的分析当标题（60 字）。三者都通过了 `titleFromOutput`
// 的清洗，于是「标题没变」或「标题像解释」被当成有效标题存了下来。
func TestTitleFromOutputClampsToByteBudget(t *testing.T) {
	tests := []struct {
		name string
		in   string
		// want 为空表示只校验上限，不校验具体内容（断点位置依赖标点分布）。
		want string
	}{
		{
			name: "原句照抄",
			in:   "目前运行中的对话的排序是会被模型输出最新步骤不断刷新，dsh-npm是怎么设计的？先看看",
			want: "目前运行中的对话的排序是会被模型输出最新步骤不断刷新",
		},
		{
			name: "模型写改名理由",
			in:   "原标题只覆盖了第一条消息；新标题把三项改动（删除状态灯、移动检查更新按钮、支持清除下载记录）都纳入，仍保持在 16 字以内。",
			want: "原标题只覆盖了第一条消息；新标题把三项改动",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := titleFromOutput(tc.in)
			if len(got) > TitleMaxBytes {
				t.Fatalf("超出 %d 字节预算：%d 字节 %q", TitleMaxBytes, len(got), got)
			}
			if tc.want != "" && got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
			if !utf8.ValidString(got) {
				t.Fatalf("截断切坏了 UTF-8：%q", got)
			}
		})
	}
}

// 硬切不能把「（删除状态」这种半个括号留在标题里。
func TestClampTitleDropsUnclosedBracket(t *testing.T) {
	// 80 字节 ≈ 26 个 CJK 字，让开括号正好落在预算内侧。
	in := "把三项改动都纳入：删除状态灯、移动检查更新按钮、支持清除下载记录（也就是这一长串不该被切一半"
	got := clampTitle(in)
	if len(got) > TitleMaxBytes {
		t.Fatalf("超出预算：%d 字节", len(got))
	}
	if strings.Contains(got, "（") && !strings.Contains(got, "）") {
		t.Fatalf("留下了未闭合的开括号：%q", got)
	}
	if !utf8.ValidString(got) {
		t.Fatalf("截断切坏了 UTF-8：%q", got)
	}
}

// 标点断点也可能落在开括号**之后**（`…甲乙（子丑，` 断在逗号上），
// 那时括号同样不闭合——两条路径都要过 `dropUnclosedBracket`。
func TestClampTitleDropsUnclosedBracketAfterPunctuationBreak(t *testing.T) {
	in := "一二三四五六七八九十一二三四五六七八九十甲乙（子丑，寅卯辰巳午未申酉戌亥更多更多更多"
	got := clampTitle(in)
	if len(got) > TitleMaxBytes {
		t.Fatalf("超出预算：%d 字节", len(got))
	}
	if strings.Contains(got, "（") && !strings.Contains(got, "）") {
		t.Fatalf("标点断点之后留下了未闭合的开括号：%q", got)
	}
	if !utf8.ValidString(got) {
		t.Fatalf("截断切坏了 UTF-8：%q", got)
	}
}

// 正常长度（含 10 个 CJK 字的理想输出）一个字都不该动。
func TestClampTitleKeepsShortTitles(t *testing.T) {
	for _, s := range []string{
		"dsh-npm 会话排序设计",
		"修复登录崩溃",
		"修复登录崩溃：正则匹配失败",
		"Fix the login crash on submit",
		"新闻检索：找 1 篇新闻",
	} {
		if got := clampTitle(s); got != s {
			t.Fatalf("clampTitle(%q) = %q，短标题不该被改", s, got)
		}
	}
}

// 纯 ASCII 的长句由 `maxTitleRunes` 兜住，不会因为字节预算宽而放过。
func TestClampTitleCapsAsciiRunes(t *testing.T) {
	in := strings.Repeat("word ", 100) // 500 字节、远超两个上限
	got := clampTitle(in)
	if len([]rune(got)) > maxTitleRunes {
		t.Fatalf("超出 %d 字上限：%d 字", maxTitleRunes, len([]rune(got)))
	}
	if len(got) > TitleMaxBytes {
		t.Fatalf("超出 %d 字节预算：%d 字节", TitleMaxBytes, len(got))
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

// 调用方已经取消（对话被关掉 / 被新 prompt 顶掉）时不再重试：再发一次只是白烧 token。
func TestGenerateTitleStopsRetryingWhenCanceled(t *testing.T) {
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		_, _ = w.Write([]byte(`{"content":[{"type":"thinking"}],"stop_reason":"max_tokens"}`))
	}))
	defer srv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := GenerateTitle(ctx, Provider{BaseURL: srv.URL}, "m", []string{"hi"}, ""); err == nil {
		t.Fatal("应当报错")
	}
	// 取消发生在发请求之前时，第一次请求本身就打不出去（0 次）；打出去了也只会 1 次。
	// 关键是**不能变成 2 次**——那说明退回那一档又白烧了一轮。
	if calls > 1 {
		t.Fatalf("取消后不该重试，实际请求 %d 次", calls)
	}
}

// 单次尝试超时（不是调用方取消）要退回重试——这是最常见的真实失败之一。
func TestGenerateTitleRetriesOnAttemptTimeout(t *testing.T) {
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if calls == 1 {
			// 第一次拖过 TitleTimeout，让这次尝试自己超时。
			time.Sleep(TitleTimeout + 200*time.Millisecond)
			return
		}
		_, _ = w.Write([]byte(`{"content":[{"type":"text","text":"修复登录崩溃"}],"stop_reason":"end_turn"}`))
	}))
	defer srv.Close()

	title, err := GenerateTitle(context.Background(), Provider{BaseURL: srv.URL}, "m", []string{"登录崩了"}, "")
	if err != nil {
		t.Fatalf("超时后退回那次应成功: %v", err)
	}
	if title != "修复登录崩溃" {
		t.Fatalf("title = %q", title)
	}
	if calls != 2 {
		t.Fatalf("应重试一次，实际 %d 次", calls)
	}
}
