package gateway

import (
	"encoding/json"
	"testing"
)

// `permission` 事件的载荷是会话解好的**扁平**一份（session.permPayload），
// 不是 control_request 信封。按信封解的话永远拿不到 request_id——症状是
// 「IM 里一条审批通知都收不到」，而日志里一片安静。
func TestBotPermissionNoticeParsesFlatPayload(t *testing.T) {
	raw := json.RawMessage(`{
		"request_id":"req-1",
		"tool_name":"Bash",
		"display_name":"Bash",
		"description":"跑一次构建",
		"input":{"command":"npm run build","timeout":300000},
		"permission_suggestions":[]
	}`)
	n, ok := BotPermissionNotice("conv-1", raw)
	if !ok {
		t.Fatal("应当能解析出一条审批通知")
	}
	if n.SessionID != "conv-1" || n.RequestID != "req-1" {
		t.Fatalf("通知 = %+v", n)
	}
	if n.Title != "Bash" {
		t.Fatalf("标题 = %q", n.Title)
	}
	// description 优先于入参里的 command。
	if n.Body != "跑一次构建" {
		t.Fatalf("正文 = %q", n.Body)
	}
}

// 没有 description 时按**入参形状**取（不按工具名）。
func TestBotPermissionNoticeBodyByShape(t *testing.T) {
	for _, tc := range []struct {
		name string
		in   string
		want string
	}{
		{"命令", `{"command":"rm -rf /x"}`, "rm -rf /x"},
		{"路径", `{"file_path":"/w/a.go"}`, "/w/a.go"},
		{"notebook", `{"notebook_path":"/w/a.ipynb"}`, "/w/a.ipynb"},
		{"计划", `{"plan":"## 计划\n1. 改 A"}`, "## 计划\n1. 改 A"},
		{"技能", `{"skill":"claude-api","args":"x"}`, "claude-api"},
		// 命令优先于路径：两个都有时取「真正要执行的动作」。
		{"命令优先", `{"file_path":"/w/a","command":"cat /w/a"}`, "cat /w/a"},
		// 认不出的形状：正文留空（卡片上就只有一个标题），不要摊 JSON。
		{"认不出", `{"foo":"bar"}`, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			n, ok := BotPermissionNotice("s", json.RawMessage(`{"request_id":"r","tool_name":"T","input":`+tc.in+`}`))
			if !ok {
				t.Fatal("应当解析成功")
			}
			if n.Body != tc.want {
				t.Fatalf("正文 = %q，want %q", n.Body, tc.want)
			}
		})
	}
}

// 没有 request_id 的载荷不是一条可审批的请求：不能回包，也不能发卡片
// （发出去点了也没用，只会让用户以为批准了）。
func TestBotPermissionNoticeRejectsMissingRequestID(t *testing.T) {
	if _, ok := BotPermissionNotice("s", json.RawMessage(`{"tool_name":"Bash"}`)); ok {
		t.Fatal("没有 request_id 不该被当成审批")
	}
	if _, ok := BotPermissionNotice("s", json.RawMessage(`不是 JSON`)); ok {
		t.Fatal("解不开的载荷不该被当成审批")
	}
}

// 模型提问（AskUserQuestion）走同一条 can_use_tool，但**不是审批**：
// 它要变成「选项按钮」，点了回 `answers` 而不是允许 / 拒绝。
func TestBotPermissionNoticeTurnsAskIntoOptions(t *testing.T) {
	raw := json.RawMessage(`{
		"request_id":"req-q",
		"tool_name":"AskUserQuestion",
		"display_name":"AskUserQuestion",
		"input":{"questions":[{
			"question":"用哪个分支？",
			"header":"分支",
			"multiSelect":false,
			"options":[{"label":"main"},{"label":"dev"}]
		}]}
	}`)
	n, ok := BotPermissionNotice("conv-1", raw)
	if !ok {
		t.Fatal("应当能解析成一条提问通知")
	}
	if len(n.Questions) != 1 {
		t.Fatalf("题目数 = %d", len(n.Questions))
	}
	q := n.Questions[0]
	if q.Question != "用哪个分支？" || q.Header != "分支" {
		t.Fatalf("题目 = %+v", q)
	}
	// 选项的 label 必须原样保留：回给模型时要一字不差。
	if len(q.Options) != 2 || q.Options[0] != "main" || q.Options[1] != "dev" {
		t.Fatalf("选项 = %+v", q.Options)
	}
	if q.MultiSelect {
		t.Fatal("单选题不该被标成多选")
	}
	// 标题用 header，正文用题目原文。
	if n.Title != "分支" || n.Body != "用哪个分支？" {
		t.Fatalf("标题 / 正文 = %q / %q", n.Title, n.Body)
	}
}

// 认不出题目结构（没有 questions / 选项全空）时不发通知：发出去也没法把答案拼回去。
func TestBotPermissionNoticeSkipsUnparseableAsk(t *testing.T) {
	for _, in := range []string{`{}`, `{"questions":[]}`, `{"questions":[{"question":""}]}`} {
		raw := json.RawMessage(`{"request_id":"r","tool_name":"AskUserQuestion","input":` + in + `}`)
		if n, ok := BotPermissionNotice("s", raw); ok {
			t.Fatalf("%s 不该被当成提问通知: %+v", in, n)
		}
	}
}
