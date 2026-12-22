package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"ccweb/backend/internal/bot"
	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/schedule"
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
	// 对话元数据也指到临时目录：`resolveTarget` 会读它判断「这条对话还在不在、
	// 归档没有」，不隔离的话测试读到的是**部署里真实的** conversations.json。
	t.Setenv("CCWEB_CONVERSATIONS_FILE", filepath.Join(dir, "conversations.json"))
	// bots.json 同理：`isBotConversation` 会读它，不隔离就会读到部署里真实的机器人，
	// 让「普通对话默认 new-reuse」那条用例随机器状态时红时绿。
	t.Setenv("CCWEB_BOTS_FILE", filepath.Join(dir, "bots.json"))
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

// tools/list 必须把基础工具都摆出来（三个自动化任务 + 交付文件声明 + 历史会话搜索两个）。
func TestMCPCcwebToolDefs(t *testing.T) {
	t.Setenv(envTodoWrite, "")
	resp, ok := handleCcwebRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "tools/list"})
	if !ok {
		t.Fatal("tools/list 没有回包")
	}
	result, _ := resp.Result.(map[string]any)
	tools, _ := result["tools"].([]map[string]any)
	if len(tools) != 6 {
		t.Fatalf("工具数 = %d, want 6", len(tools))
	}
	names := map[string]bool{}
	for _, tool := range tools {
		name, _ := tool["name"].(string)
		names[name] = true
	}
	for _, want := range []string{"schedule_create", "schedule_list", "schedule_edit", "present_files", "session_search", "session_read"} {
		if !names[want] {
			t.Fatalf("缺少工具 %s", want)
		}
	}
}

// 时间线关闭时由 ccweb 的 todo_write 替代 CLI 内置任务工具：它只在主进程注入
// CCWEB_TODO_WRITE=1 时出现，schema 是整份快照，入参不合法要明确报错。
func TestMCPCcwebTodoWriteConditionalAndValidation(t *testing.T) {
	t.Setenv(envTodoWrite, "")
	resp, _ := handleCcwebRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "tools/list"})
	listWith := func(resp rpcResponse) map[string]bool {
		result, _ := resp.Result.(map[string]any)
		tools, _ := result["tools"].([]map[string]any)
		names := map[string]bool{}
		for _, tool := range tools {
			name, _ := tool["name"].(string)
			names[name] = true
		}
		return names
	}
	if listWith(resp)["todo_write"] {
		t.Fatal("没有 CCWEB_TODO_WRITE 时不应暴露 todo_write")
	}
	initResp, _ := handleCcwebRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "initialize"})
	if s, _ := initResp.Result.(map[string]any)["instructions"].(string); strings.Contains(s, "todo_write") {
		t.Fatalf("没有 CCWEB_TODO_WRITE 时 instructions 不应提 todo_write: %q", s)
	}

	t.Setenv(envTodoWrite, "1")
	resp, _ = handleCcwebRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "tools/list"})
	names := listWith(resp)
	if !names["todo_write"] {
		t.Fatal("CCWEB_TODO_WRITE=1 时应暴露 todo_write")
	}
	initResp, _ = handleCcwebRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "initialize"})
	if s, _ := initResp.Result.(map[string]any)["instructions"].(string); !strings.Contains(s, "todo_write") {
		t.Fatalf("CCWEB_TODO_WRITE=1 时 instructions 缺少 todo_write 提示: %q", s)
	}

	text, isErr := callCcwebMCP(t, "todo_write", map[string]any{
		"todos": []map[string]any{
			{"content": "读代码", "status": "completed"},
			{"content": "改实现", "status": "in_progress", "activeForm": "正在改实现"},
			{"content": "跑测试", "status": "pending"},
		},
	})
	if isErr {
		t.Fatalf("合法任务清单应成功: %s", text)
	}
	if !strings.Contains(text, "3 项") || !strings.Contains(text, "1 进行中") {
		t.Fatalf("回执内容不对: %s", text)
	}
	if text, isErr = callCcwebMCP(t, "todo_write", map[string]any{"todos": []map[string]any{}}); isErr || !strings.Contains(text, "已清空") {
		t.Fatalf("空数组应清空清单: isErr=%v text=%s", isErr, text)
	}
	if _, isErr = callCcwebMCP(t, "todo_write", map[string]any{"todos": []map[string]any{{"content": " ", "status": "pending"}}}); !isErr {
		t.Fatal("空 content 应报错")
	}
	if _, isErr = callCcwebMCP(t, "todo_write", map[string]any{"todos": []map[string]any{{"content": "x", "status": "doing"}}}); !isErr {
		t.Fatal("非法 status 应报错")
	}
	if _, isErr = callCcwebMCP(t, "todo_write", map[string]any{}); !isErr {
		t.Fatal("缺少 todos 应报错")
	}
}

// **执行位置这件事必须同时出现在工具描述与 instructions 里**。
//
// 只写进 `target` 的枚举是不够的（踩过：用户在界面上问「能不能投进当前对话」，
// 模型答不出来，因为它的请求里那份 schema 是旧的、描述里也压根没提这个场景）。
// 枚举是「想起来要选位置」之后才看的东西，而模型先看到的是 description 与
// instructions 这两段自然语言。所以两条都钉住：任何一条被改掉，
// 「用户说『这个对话里』→ 模型知道用 current」这条链就断了。
func TestMCPCcwebAdvertisesCurrentTarget(t *testing.T) {
	resp, _ := handleCcwebRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "tools/list"})
	result, _ := resp.Result.(map[string]any)
	tools, _ := result["tools"].([]map[string]any)
	var create map[string]any
	for _, tool := range tools {
		if tool["name"] == "schedule_create" {
			create = tool
		}
	}
	if create == nil {
		t.Fatal("没有 schedule_create")
	}
	desc, _ := create["description"].(string)
	if !strings.Contains(desc, "current") {
		t.Fatalf("schedule_create 的描述里没提 current，模型不会想到可以投进当前对话: %q", desc)
	}
	schema, _ := create["inputSchema"].(map[string]any)
	props, _ := schema["properties"].(map[string]any)
	target, _ := props["target"].(map[string]any)
	enum, _ := target["enum"].([]string)
	if len(enum) != 4 || enum[2] != "current" {
		t.Fatalf("target 枚举 = %v，want 含 current 的四个取值", enum)
	}
	if !strings.Contains(ccwebInstructions, "current") {
		t.Fatalf("instructions 里没提 current: %q", ccwebInstructions)
	}
}

// instructions 是这条服务对模型说话的唯一位置（工具描述只说单个工具怎么用）。
// 少了它，「别只在正文里答应提醒」这类跨工具的约定就没人说。
func TestMCPCcwebHandshakeCarriesInstructions(t *testing.T) {
	setupScheduleFiles(t)
	t.Setenv(envTodoWrite, "")
	t.Setenv(envConversationID, "")
	resp, ok := handleCcwebRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "initialize"})
	if !ok {
		t.Fatal("initialize 没有回包")
	}
	result, _ := resp.Result.(map[string]any)
	s, _ := result["instructions"].(string)
	if s != ccwebInstructions {
		t.Fatalf("initialize 必须带 instructions: %q", s)
	}
	// 普通对话里**不能**出现机器人那段追加提示：那正好是宿主刻意不做的
	// （否则「每天早上提醒我喝水」会挤进当前对话）。
	if strings.Contains(s, botConversationHint) {
		t.Fatalf("普通对话不该带机器人那段提示: %q", s)
	}
}

// **IM 机器人对话里要明说「默认投回当前对话」**。
//
// 宿主 `resolveTarget` 在模型没给 target 时会兜住这一条，但模型若自己「按规矩」
// 选了 new-reuse，那句话就白写了：到点新建一条用户看不见的对话，上下文全断。
// 所以这段提示必须真的出现在那条会话的 initialize 里，而不只是写在注释里。
func TestMCPCcwebInstructionsBotConversationDefaultsToCurrent(t *testing.T) {
	setupScheduleFiles(t)
	store, err := bot.Open(os.Getenv("CCWEB_BOTS_FILE"))
	if err != nil {
		t.Fatal(err)
	}
	b, err := store.Add(bot.Bot{ID: "bot-1", Platform: "dingtalk", Label: "测试", AppID: "app-1", Secret: "s", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	const convID = "3f1c2a4b-5d6e-4f70-8a91-b2c3d4e5f631"
	if _, err := store.Bind(b.ID, bot.Binding{ChatID: "chat-1", Kind: "group", Workspace: os.TempDir(), ConversationID: convID}); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envConversationID, convID)

	resp, _ := handleCcwebRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "initialize"})
	result, _ := resp.Result.(map[string]any)
	s, _ := result["instructions"].(string)
	if !strings.HasPrefix(s, ccwebInstructions) {
		t.Fatalf("机器人对话的 instructions 应当包含公共那一段: %q", s)
	}
	for _, want := range []string{"IM 机器人", "target=current", "一律 target=current"} {
		if !strings.Contains(s, want) {
			t.Fatalf("机器人对话的 instructions 缺少 %q:\n%s", want, s)
		}
	}

	// 同一条对话**没有**绑定机器人时（比如用户手工在 Web 端建的），不追加这一段。
	t.Setenv(envConversationID, "3f1c2a4b-5d6e-4f70-8a91-b2c3d4e5f632")
	resp, _ = handleCcwebRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "initialize"})
	result, _ = resp.Result.(map[string]any)
	if s, _ := result["instructions"].(string); strings.Contains(s, botConversationHint) {
		t.Fatalf("非机器人对话不该带那段提示: %q", s)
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

// 「当前对话」当执行位置：id 由 manager 注入的环境变量给（`CCWEB_CONVERSATION_ID`），
// 模型不需要知道它、也不该知道。target=current 时直接折成 conversation 目标。
func TestMCPCcwebTargetCurrent(t *testing.T) {
	setupScheduleFiles(t)
	const convID = "3f1c2a4b-5d6e-4f70-8a91-b2c3d4e5f601"
	t.Setenv(envConversationID, convID)

	text, isErr := callCcwebMCP(t, "schedule_create", map[string]any{
		"name":   "当前对话里的巡检",
		"prompt": "跑一遍测试",
		"rule":   map[string]any{"kind": "daily", "time": "09:00"},
		"target": "current",
	})
	if isErr {
		t.Fatalf("创建失败: %s", text)
	}
	if !strings.Contains(text, convID) {
		t.Fatalf("回包应当写明投到哪条对话: %s", text)
	}

	store, err := openScheduleStore()
	if err != nil {
		t.Fatal(err)
	}
	tasks := store.List()
	if len(tasks) != 1 {
		t.Fatalf("任务数 = %d，want 1", len(tasks))
	}
	if tasks[0].Target.Kind != schedule.TargetConversation || tasks[0].Target.ConversationID != convID {
		t.Fatalf("投递目标 = %+v，want conversation/%s", tasks[0].Target, convID)
	}

	// schedule_list 要带执行位置：模型改任务时得知道它投在哪。
	list, _ := callCcwebMCP(t, "schedule_list", map[string]any{})
	if !strings.Contains(list, convID) {
		t.Fatalf("列表里应当带出执行位置: %s", list)
	}
}

// 没有注入对话 id 时 target=current 要**明确拒绝**，而不是悄悄退回 new-reuse：
// 用户说的是「在这个对话里」，退回去等于把任务建到了另一条对话上。
func TestMCPCcwebTargetCurrentWithoutID(t *testing.T) {
	setupScheduleFiles(t)
	t.Setenv(envConversationID, "")

	text, isErr := callCcwebMCP(t, "schedule_create", map[string]any{
		"name":   "当前对话里的巡检",
		"prompt": "跑一遍测试",
		"rule":   map[string]any{"kind": "daily", "time": "09:00"},
		"target": "current",
	})
	if !isErr || !strings.Contains(text, "无法确定当前对话") {
		t.Fatalf("没有对话 id 时应报错: isErr=%v %q", isErr, text)
	}
	if tasks, _ := openScheduleStore(); tasks != nil {
		if got := tasks.List(); len(got) != 0 {
			t.Fatalf("失败时不该建出任务: %+v", got)
		}
	}
}

// 投进已归档 / 已删除的对话要当场拒绝：那种任务建得成功、到点每轮失败一次，
// 而失败原因只留在投递记录里（没人看）。
func TestMCPCcwebTargetRejectsArchived(t *testing.T) {
	setupScheduleFiles(t)
	conv, err := conversation.Open(os.Getenv("CCWEB_CONVERSATIONS_FILE"))
	if err != nil {
		t.Fatal(err)
	}
	const convID = "3f1c2a4b-5d6e-4f70-8a91-b2c3d4e5f602"
	if err := conv.Ensure(conversation.Record{ID: convID, Cwd: os.TempDir(), Archived: true}); err != nil {
		t.Fatal(err)
	}

	text, isErr := callCcwebMCP(t, "schedule_create", map[string]any{
		"name":            "投归档对话",
		"prompt":          "跑一遍测试",
		"rule":            map[string]any{"kind": "daily", "time": "09:00"},
		"target":          "conversation",
		"conversation_id": convID,
	})
	if !isErr || !strings.Contains(text, "已归档") {
		t.Fatalf("归档对话应被拒绝: isErr=%v %q", isErr, text)
	}
}

// `/clear` 之后进程里那份对话 id 是旧的（spawn 时注入的），旧 id 上只剩一条
// `superseded_by` 墓碑。target=current 要跟着墓碑走到新 id——否则「投进当前对话」
// 会投进一份用户刚刚清空的上下文。
func TestMCPCcwebTargetCurrentFollowsClear(t *testing.T) {
	setupScheduleFiles(t)
	conv, err := conversation.Open(os.Getenv("CCWEB_CONVERSATIONS_FILE"))
	if err != nil {
		t.Fatal(err)
	}
	const oldID = "3f1c2a4b-5d6e-4f70-8a91-b2c3d4e5f611"
	const newID = "3f1c2a4b-5d6e-4f70-8a91-b2c3d4e5f612"
	cwd, _ := os.Getwd()
	if err := conv.Ensure(conversation.Record{ID: oldID, Cwd: cwd, Title: "清空前"}); err != nil {
		t.Fatal(err)
	}
	if err := conv.Rekey(oldID, newID); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envConversationID, oldID)

	text, isErr := callCcwebMCP(t, "schedule_create", map[string]any{
		"name":   "清空后仍投当前对话",
		"prompt": "跑一遍测试",
		"rule":   map[string]any{"kind": "daily", "time": "09:00"},
		"target": "current",
	})
	if isErr {
		t.Fatalf("创建失败: %s", text)
	}
	store, err := openScheduleStore()
	if err != nil {
		t.Fatal(err)
	}
	got := store.List()
	if len(got) != 1 {
		t.Fatalf("任务数 = %d，want 1", len(got))
	}
	if got[0].Target.ConversationID != newID {
		t.Fatalf("目标对话 = %q，want %q（跟着 superseded_by 走到新 id）", got[0].Target.ConversationID, newID)
	}
}

// 机器人对话里建任务：**默认就投回这条对话**，不用模型判断、也不用它问。
//
// 模型若按默认的 new-reuse 建任务，到点会新建一条用户看不见的对话——机器人只会
// 把结果推回聊天，但那份上下文与用户刚才聊的那条断开了，接着问「刚才那个再改改」
// 就对不上。所以这条默认由宿主替他定，而不是交给模型猜。
func TestMCPCcwebBotConversationDefaultsToItself(t *testing.T) {
	setupScheduleFiles(t)
	dir := t.TempDir()
	botsFile := filepath.Join(dir, "bots.json")
	t.Setenv("CCWEB_BOTS_FILE", botsFile)
	store, err := bot.Open(botsFile)
	if err != nil {
		t.Fatal(err)
	}
	b, err := store.Add(bot.Bot{ID: "bot-1", Platform: "dingtalk", Label: "测试", AppID: "app-1", Secret: "s", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	const convID = "3f1c2a4b-5d6e-4f70-8a91-b2c3d4e5f621"
	cwd, _ := os.Getwd()
	if _, err := store.Bind(b.ID, bot.Binding{ChatID: "chat-1", Kind: "group", Workspace: cwd, ConversationID: convID}); err != nil {
		t.Fatal(err)
	}
	conv, err := conversation.Open(os.Getenv("CCWEB_CONVERSATIONS_FILE"))
	if err != nil {
		t.Fatal(err)
	}
	if err := conv.Ensure(conversation.Record{ID: convID, Cwd: cwd, Title: "群聊"}); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envConversationID, convID)

	// **不传 target**：默认值就该是「这条对话」。
	text, isErr := callCcwebMCP(t, "schedule_create", map[string]any{
		"name":   "群里的每日提醒",
		"prompt": "把今天的待办列出来",
		"rule":   map[string]any{"kind": "daily", "time": "09:00"},
	})
	if isErr {
		t.Fatalf("创建失败: %s", text)
	}
	tasks, err := openScheduleStore()
	if err != nil {
		t.Fatal(err)
	}
	got := tasks.List()
	if len(got) != 1 {
		t.Fatalf("任务数 = %d，want 1", len(got))
	}
	if got[0].Target.Kind != schedule.TargetConversation || got[0].Target.ConversationID != convID {
		t.Fatalf("机器人对话里默认应投回本对话，得到 %+v", got[0].Target)
	}

	// 模型**显式**要每次新建时照它说的来（这是用户的明确选择，不该被默认值盖掉）。
	if text, isErr := callCcwebMCP(t, "schedule_create", map[string]any{
		"name":   "每次都新建",
		"prompt": "x",
		"rule":   map[string]any{"kind": "daily", "time": "09:00"},
		"target": "new-each",
	}); isErr {
		t.Fatalf("创建失败: %s", text)
	}
	all := tasks.List()
	var each *schedule.Task
	for i := range all {
		if all[i].Name == "每次都新建" {
			each = &all[i]
		}
	}
	if each == nil || each.Target.Kind != schedule.TargetNewEach {
		t.Fatalf("显式 new-each 应被尊重: %+v", each)
	}
}

// 普通（非机器人）对话里不套这条默认：那里「投回本对话」要靠模型按 instructions
// 判断，宿主不替他决定（否则「每天早上提醒我喝水」也会挤进当前对话）。
func TestMCPCcwebNonBotConversationKeepsDefault(t *testing.T) {
	setupScheduleFiles(t)
	t.Setenv("CCWEB_BOTS_FILE", filepath.Join(t.TempDir(), "bots.json"))
	const convID = "3f1c2a4b-5d6e-4f70-8a91-b2c3d4e5f622"
	conv, err := conversation.Open(os.Getenv("CCWEB_CONVERSATIONS_FILE"))
	if err != nil {
		t.Fatal(err)
	}
	if err := conv.Ensure(conversation.Record{ID: convID, Cwd: os.TempDir()}); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envConversationID, convID)

	if text, isErr := callCcwebMCP(t, "schedule_create", map[string]any{
		"name":   "喝水提醒",
		"prompt": "提醒我喝水",
		"rule":   map[string]any{"kind": "daily", "time": "09:00"},
	}); isErr {
		t.Fatalf("创建失败: %s", text)
	}
	store, err := openScheduleStore()
	if err != nil {
		t.Fatal(err)
	}
	got := store.List()
	if len(got) != 1 || got[0].Target.Kind != schedule.TargetNewReuse {
		t.Fatalf("普通对话的默认应是 new-reuse: %+v", got)
	}
}
