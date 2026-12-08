package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"ccweb/backend/internal/workspace"
)

// setupScheduleFiles 把任务文件与授权目录都指到临时目录。
//
// 授权目录里放当前工作目录：子命令不给 workspace 时会取 cwd，而它必须通过
// 「在用户授权目录内」这一关（否则模型只会得到一句「工作区未授权」）。
func setupScheduleFiles(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "schedules.json")
	t.Setenv("CCWEB_SCHEDULES_FILE", path)
	wsPath := filepath.Join(dir, "workspaces.json")
	t.Setenv("CCWEB_WORKSPACES_FILE", wsPath)
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatalf("Getwd: %v", err)
	}
	if _, err := workspace.Open(wsPath, cwd); err != nil {
		t.Fatalf("workspace.Open: %v", err)
	}
	return path
}

// 调一次工具，返回文本结果与是否 isError。
func callCcwebMCP(t *testing.T, name string, args any) (string, bool) {
	t.Helper()
	raw, err := json.Marshal(args)
	if err != nil {
		t.Fatalf("编参数: %v", err)
	}
	params, err := json.Marshal(map[string]any{"name": name, "arguments": json.RawMessage(raw)})
	if err != nil {
		t.Fatalf("编 params: %v", err)
	}
	resp, ok := handleCcwebRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "tools/call", Params: params})
	if !ok {
		t.Fatalf("%s 没有回包", name)
	}
	content, ok := resp.Result.(toolContent)
	if !ok {
		t.Fatalf("%s 的返回类型不是 toolContent: %#v", name, resp.Result)
	}
	if len(content.Content) == 0 {
		t.Fatalf("%s 没有内容", name)
	}
	text, _ := content.Content[0]["text"].(string)
	return text, content.IsError
}

func TestMCPCcwebCreateListEdit(t *testing.T) {
	setupScheduleFiles(t)

	text, isErr := callCcwebMCP(t, "schedule_create", map[string]any{
		"name":   "每日巡检",
		"prompt": "跑一遍测试并把失败列出来",
		"rule":   map[string]any{"kind": "daily", "time": "09:00", "timezone": "Asia/Shanghai"},
	})
	if isErr {
		t.Fatalf("创建失败: %s", text)
	}
	if !strings.Contains(text, "已创建自动化任务") || !strings.Contains(text, "每天 09:00") {
		t.Fatalf("创建回包不像话: %s", text)
	}
	// id 从回包里抠出来（"id <8 位十六进制>"）。
	id := ""
	if i := strings.Index(text, "id "); i >= 0 {
		rest := text[i+3:]
		if j := strings.IndexAny(rest, "）。"); j > 0 {
			id = rest[:j]
		}
	}
	if id == "" {
		t.Fatalf("回包里没有任务 id: %s", text)
	}

	list, isErr := callCcwebMCP(t, "schedule_list", map[string]any{})
	if isErr {
		t.Fatalf("列表失败: %s", list)
	}
	if !strings.Contains(list, "每日巡检") || !strings.Contains(list, "已开启") {
		t.Fatalf("列表内容不对: %s", list)
	}

	// 暂停 → 列表里状态变「已暂停」。
	if text, isErr := callCcwebMCP(t, "schedule_edit", map[string]any{"id": id, "action": "pause"}); isErr {
		t.Fatalf("暂停失败: %s", text)
	}
	list, _ = callCcwebMCP(t, "schedule_list", map[string]any{})
	if !strings.Contains(list, "已暂停") {
		t.Fatalf("暂停后列表没变: %s", list)
	}

	// 暂停中的任务改规则只换规则，不偷偷恢复（与 DSH 一致）；恢复要显式 resume。
	if text, isErr := callCcwebMCP(t, "schedule_edit", map[string]any{
		"id":   id,
		"rule": map[string]any{"kind": "hours", "interval": 2},
	}); isErr {
		t.Fatalf("改规则失败: %s", text)
	}
	list, _ = callCcwebMCP(t, "schedule_list", map[string]any{})
	if !strings.Contains(list, "已暂停") || !strings.Contains(list, "每 2 小时") {
		t.Fatalf("改规则后状态不对: %s", list)
	}
	if text, isErr := callCcwebMCP(t, "schedule_edit", map[string]any{"id": id, "action": "resume"}); isErr {
		t.Fatalf("恢复失败: %s", text)
	}
	list, _ = callCcwebMCP(t, "schedule_list", map[string]any{})
	if !strings.Contains(list, "已开启") {
		t.Fatalf("恢复后状态不对: %s", list)
	}

	if text, isErr := callCcwebMCP(t, "schedule_edit", map[string]any{"id": id, "action": "delete"}); isErr {
		t.Fatalf("删除失败: %s", text)
	}
	if list, _ := callCcwebMCP(t, "schedule_list", map[string]any{}); !strings.Contains(list, "没有任何自动化任务") {
		t.Fatalf("删除后列表还非空: %s", list)
	}
}

func TestMCPCcwebRejectsBadRule(t *testing.T) {
	setupScheduleFiles(t)
	cases := []struct {
		name string
		args map[string]any
		want string
	}{
		{
			name: "仅一次的时间在过去",
			args: map[string]any{
				"name": "过去", "prompt": "x",
				"rule": map[string]any{"kind": "once", "at": "2020-01-01T09:00:00+08:00"},
			},
			want: "没有下一次发生时间",
		},
		{
			name: "名称为空",
			args: map[string]any{"name": " ", "prompt": "x", "rule": map[string]any{"kind": "daily", "time": "09:00"}},
			want: "不能为空",
		},
		{
			name: "cron 字段数不对",
			args: map[string]any{"name": "c", "prompt": "x", "rule": map[string]any{"kind": "cron", "cron": "* * * *"}},
			want: "5 个字段",
		},
		{
			name: "修改不存在的任务",
			args: map[string]any{"id": "nope", "action": "pause"},
			want: "",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			tool := "schedule_create"
			if _, has := c.args["id"]; has {
				tool = "schedule_edit"
			}
			text, isErr := callCcwebMCP(t, tool, c.args)
			if !isErr {
				t.Fatalf("应当报错，得到: %s", text)
			}
			if c.want != "" && !strings.Contains(text, c.want) {
				t.Fatalf("错误文案 = %q, want 含 %q", text, c.want)
			}
		})
	}
}

// tools/list 必须把四个工具都摆出来（三个自动化任务 + 交付文件声明）。
func TestMCPCcwebToolDefs(t *testing.T) {
	resp, ok := handleCcwebRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "tools/list"})
	if !ok {
		t.Fatal("tools/list 没有回包")
	}
	result, _ := resp.Result.(map[string]any)
	tools, _ := result["tools"].([]map[string]any)
	if len(tools) != 4 {
		t.Fatalf("工具数 = %d, want 4", len(tools))
	}
	names := map[string]bool{}
	for _, tool := range tools {
		name, _ := tool["name"].(string)
		names[name] = true
	}
	for _, want := range []string{"schedule_create", "schedule_list", "schedule_edit", "present_files"} {
		if !names[want] {
			t.Fatalf("缺少工具 %s", want)
		}
	}
}

// instructions 是这条服务对模型说话的唯一位置（工具描述只说单个工具怎么用）。
// 少了它，「别只在正文里答应提醒」这类跨工具的约定就没人说。
func TestMCPCcwebHandshakeCarriesInstructions(t *testing.T) {
	resp, ok := handleCcwebRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "initialize"})
	if !ok {
		t.Fatal("initialize 没有回包")
	}
	result, _ := resp.Result.(map[string]any)
	if s, _ := result["instructions"].(string); s != ccwebInstructions {
		t.Fatalf("initialize 必须带 instructions: %q", s)
	}
}

// present_files 只做三件校验：非空 / 存在 / 是普通文件。工作区外的文件也放行
// （交付物可以落在 /tmp 或 Downloads，卡片点开时前端按「在工作区内 → 右侧栏，
// 否则 → 宿主文件管理器」分流）。
func TestMCPCcwebPresentFiles(t *testing.T) {
	setupScheduleFiles(t)
	dir := t.TempDir()
	report := filepath.Join(dir, "账单.xlsx")
	if err := os.WriteFile(report, []byte("PK\x03\x04xlsx"), 0o600); err != nil {
		t.Fatal(err)
	}

	text, isErr := callCcwebMCP(t, "present_files", map[string]any{
		"files": []map[string]any{{"path": report, "description": "本月账单汇总"}},
	})
	if isErr {
		t.Fatalf("交付声明的调用失败了: %s", text)
	}
	if !strings.Contains(text, report) || !strings.Contains(text, "本月账单汇总") {
		t.Fatalf("回执里要带上路径与说明: %q", text)
	}

	// 不存在的路径：整体失败，且原因要说清是「文件不存在」。
	text, isErr = callCcwebMCP(t, "present_files", map[string]any{
		"files": []map[string]any{{"path": filepath.Join(dir, "没有这个.docx")}},
	})
	if !isErr || !strings.Contains(text, "文件不存在") {
		t.Fatalf("不存在的文件应报错: isErr=%v %q", isErr, text)
	}

	// 目录不是交付物。
	if text, isErr := callCcwebMCP(t, "present_files", map[string]any{
		"files": []map[string]any{{"path": dir}},
	}); !isErr || !strings.Contains(text, "目录") {
		t.Fatalf("目录应报错: isErr=%v %q", isErr, text)
	}

	// 一份坏、一份好：**整批作废**。卡片画的是入参，不是回执——部分成功时坏路径
	// 已经在回执里被剔掉，但它还在入参里，于是卡片上会出现一个点了必然 404 的条目。
	// 与 DSH 的 `present` 同一个口径（一个文件不合格就整个调用失败）。
	ok := filepath.Join(dir, "ok.pdf")
	if err := os.WriteFile(ok, []byte("%PDF"), 0o600); err != nil {
		t.Fatal(err)
	}
	text, isErr = callCcwebMCP(t, "present_files", map[string]any{
		"files": []map[string]any{{"path": ok}, {"path": filepath.Join(dir, "缺失.png")}},
	})
	if !isErr || !strings.Contains(text, "缺失.png") || !strings.Contains(text, "整体作废") {
		t.Fatalf("有坏项时整批应失败并点名: isErr=%v %q", isErr, text)
	}

	// 空清单与超上限都是参数错误。
	if text, isErr := callCcwebMCP(t, "present_files", map[string]any{"files": []any{}}); !isErr {
		t.Fatalf("空清单应报错: %q", text)
	}
}
