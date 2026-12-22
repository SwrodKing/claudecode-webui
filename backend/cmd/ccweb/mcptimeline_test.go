package main

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"

	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/settings"
	"ccweb/backend/internal/timeline"
)

func setupTimelineFiles(t *testing.T, enabled bool) string {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("CCWEB_DATA_DIR", dir)
	t.Setenv("CCWEB_CONVERSATIONS_FILE", filepath.Join(dir, "conversations.json"))
	t.Setenv("CCWEB_SETTINGS_FILE", filepath.Join(dir, "settings.json"))
	t.Setenv("CCWEB_CONVERSATION_ID", "11111111-2222-3333-4444-555555555555")
	store, err := settings.Open(filepath.Join(dir, "settings.json"))
	if err != nil {
		t.Fatalf("settings.Open: %v", err)
	}
	if enabled {
		v := true
		if _, err := store.Apply(settings.Patch{TimelineEnabled: &v}); err != nil {
			t.Fatalf("开启时间线: %v", err)
		}
	}
	return dir
}

func callTimelineMCP(t *testing.T, name string, args any) (map[string]any, bool) {
	t.Helper()
	rawArgs, err := json.Marshal(args)
	if err != nil {
		t.Fatalf("编参数: %v", err)
	}
	params, err := json.Marshal(map[string]any{"name": name, "arguments": json.RawMessage(rawArgs)})
	if err != nil {
		t.Fatalf("编 params: %v", err)
	}
	resp, ok := handleTimelineRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "tools/call", Params: params})
	if !ok {
		t.Fatalf("%s 没有回包", name)
	}
	content, ok := resp.Result.(toolContent)
	if !ok {
		t.Fatalf("%s 的返回类型不是 toolContent: %#v", name, resp.Result)
	}
	text := ""
	if len(content.Content) > 0 {
		text, _ = content.Content[0]["text"].(string)
	}
	if content.IsError {
		return map[string]any{"error": text}, true
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(text), &parsed); err != nil {
		t.Fatalf("%s 返回不是 JSON: %q (%v)", name, text, err)
	}
	return parsed, false
}

func TestTimelineMCPDisabledByDefault(t *testing.T) {
	setupTimelineFiles(t, false)
	_, isErr := callTimelineMCP(t, "timeline_tree", map[string]any{"action": "start", "title": "测试"})
	if !isErr {
		t.Fatal("关闭时间线时工具应返回错误")
	}
}

func TestTimelineMCPToolsRoundTrip(t *testing.T) {
	dir := setupTimelineFiles(t, true)

	// initialize 的 instructions 要明确告诉模型用它替代 Todo。
	resp, ok := handleTimelineRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "initialize"})
	if !ok {
		t.Fatal("initialize 没有回包")
	}
	result := resp.Result.(map[string]any)
	if instructions, _ := result["instructions"].(string); !strings.Contains(instructions, "时间线") || !strings.Contains(instructions, "timeline_tasks") {
		t.Fatalf("instructions = %q", instructions)
	}
	listResp, _ := handleTimelineRPC(rpcRequest{ID: json.RawMessage(`1`), Method: "tools/list"})
	tools := listResp.Result.(map[string]any)["tools"].([]map[string]any)
	if len(tools) != 5 {
		t.Fatalf("工具数 = %d", len(tools))
	}

	treeResult, isErr := callTimelineMCP(t, "timeline_tree", map[string]any{"action": "start", "title": "发布评审", "description": "上线前检查"})
	if isErr {
		t.Fatalf("timeline_tree: %v", treeResult)
	}
	treeID, _ := treeResult["active_tree_id"].(string)
	if treeID == "" {
		t.Fatalf("没有拿到 active_tree_id: %v", treeResult)
	}

	tasksResult, isErr := callTimelineMCP(t, "timeline_tasks", map[string]any{
		"tasks": []map[string]any{
			{"id": "review", "title": "评审"},
			{"id": "check", "parent": "review", "title": "检查变更", "status": "done", "note": "已检查", "weight": 1},
			{"id": "verify", "parent": "review", "title": "运行验证", "status": "active", "done": []int{1, 2}, "note": "进行中", "weight": 1},
		},
	})
	if isErr {
		t.Fatalf("timeline_tasks: %v", tasksResult)
	}
	receipt, _ := tasksResult["receipt"].(map[string]any)
	if receipt == nil {
		t.Fatalf("缺少回执: %v", tasksResult)
	}
	if after, _ := receipt["after"].(float64); after < 0.74 || after > 0.76 {
		t.Fatalf("回执进度 = %v", receipt)
	}

	readResult, isErr := callTimelineMCP(t, "timeline_read", map[string]any{})
	if isErr {
		t.Fatalf("timeline_read: %v", readResult)
	}
	tree := readResult["tree"].(map[string]any)
	if progress, _ := tree["progress"].(float64); progress < 0.74 || progress > 0.76 {
		t.Fatalf("树进度 = %v", tree["progress"])
	}

	pullResult, isErr := callTimelineMCP(t, "timeline_pull", map[string]any{})
	if isErr {
		t.Fatalf("timeline_pull: %v", pullResult)
	}
	if pullResult["next"] != "work" {
		t.Fatalf("next = %v", pullResult["next"])
	}

	// 落盘文件按对话 id 存在，重开对话后右侧栏能读到同一份。
	if _, err := timeline.Load(dir, "11111111-2222-3333-4444-555555555555"); err != nil {
		t.Fatalf("Load: %v", err)
	}
}

func TestTimelineMCPFollowsClearRename(t *testing.T) {
	dir := setupTimelineFiles(t, true)
	store, err := conversation.Open(filepath.Join(dir, "conversations.json"))
	if err != nil {
		t.Fatalf("conversation.Open: %v", err)
	}
	oldID := "11111111-2222-3333-4444-555555555555"
	newID := "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
	if err := store.Ensure(conversation.Record{ID: oldID}); err != nil {
		t.Fatalf("Ensure: %v", err)
	}
	if err := store.Rekey(oldID, newID); err != nil {
		t.Fatalf("Rekey: %v", err)
	}
	// /clear 后主进程把时间线文件搬到了新 id；MCP 进程的 env 仍是旧 id，
	// 但 followSuperseded 会把它解析到新 id。
	state := timeline.State{Version: 1}
	if _, err := timeline.NewTree(&state, "tree-old", "旧计划", "", 1); err != nil {
		t.Fatalf("NewTree: %v", err)
	}
	if err := timeline.Save(dir, newID, state); err != nil {
		t.Fatalf("Save: %v", err)
	}
	readResult, isErr := callTimelineMCP(t, "timeline_read", map[string]any{})
	if isErr {
		t.Fatalf("timeline_read: %v", readResult)
	}
	if tree, _ := readResult["tree"].(map[string]any); tree == nil || tree["id"] != "tree-old" {
		t.Fatalf("应读取 /clear 后的新 id 文件: %v", readResult)
	}
}

func TestTimelineMCPMultiTreeSelectAndFilters(t *testing.T) {
	setupTimelineFiles(t, true)

	first, isErr := callTimelineMCP(t, "timeline_tree", map[string]any{"action": "start", "title": "第一棵树"})
	if isErr {
		t.Fatalf("start 1: %v", first)
	}
	firstID := first["active_tree_id"].(string)
	second, isErr := callTimelineMCP(t, "timeline_tree", map[string]any{"action": "start", "title": "第二棵树"})
	if isErr {
		t.Fatalf("start 2: %v", second)
	}
	secondID := second["active_tree_id"].(string)
	if firstID == secondID {
		t.Fatal("两棵树 id 不应相同")
	}
	if _, isErr := callTimelineMCP(t, "timeline_tree", map[string]any{"action": "select", "id": firstID}); isErr {
		t.Fatal("select 第一棵树失败")
	}
	if _, isErr := callTimelineMCP(t, "timeline_tasks", map[string]any{
		"tasks": []map[string]any{
			{"id": "g", "title": "分组"},
			{"id": "a", "parent": "g", "title": "待开始项"},
			{"id": "b", "parent": "g", "title": "阻塞项", "status": "blocked", "note": "等接口"},
			{"id": "c", "parent": "g", "title": "完成项", "status": "done", "note": "完成"},
		},
	}); isErr {
		t.Fatal("写任务失败")
	}

	// 按状态过滤 + limit：unfinished 只含 pending/blocked，limit=1 截断。
	read, isErr := callTimelineMCP(t, "timeline_read", map[string]any{"status": "unfinished", "limit": 1})
	if isErr {
		t.Fatalf("read unfinished: %v", read)
	}
	if total, _ := read["total"].(float64); total != 2 {
		t.Fatalf("unfinished total = %v, want 2", read["total"])
	}
	if hasMore, _ := read["has_more"].(bool); !hasMore {
		t.Fatalf("limit=1 时 has_more 应为 true: %v", read)
	}
	if tasks, _ := read["tasks"].([]any); len(tasks) != 1 {
		t.Fatalf("limit 未生效: %v", read["tasks"])
	}

	// 没有可执行项时 pull 返回 blocked：把待开始项做完。
	if _, isErr := callTimelineMCP(t, "timeline_tasks", map[string]any{
		"tasks": []map[string]any{{"id": "a", "status": "done", "note": "做完"}},
	}); isErr {
		t.Fatal("完成待开始项失败")
	}
	pull, isErr := callTimelineMCP(t, "timeline_pull", map[string]any{})
	if isErr {
		t.Fatalf("pull: %v", pull)
	}
	if pull["next"] != "recheck-blocked" {
		t.Fatalf("next = %v, want recheck-blocked", pull["next"])
	}
	if tasks, _ := pull["tasks"].([]any); len(tasks) != 1 {
		t.Fatalf("pull 应只返回 blocked 项: %v", pull["tasks"])
	}

	// select 后 read 读到的是第一棵树的计划，而不是第二棵。
	if _, isErr := callTimelineMCP(t, "timeline_tree", map[string]any{"action": "select", "id": secondID}); isErr {
		t.Fatal("select 第二棵树失败")
	}
	readSecond, _ := callTimelineMCP(t, "timeline_read", map[string]any{})
	if tree, _ := readSecond["tree"].(map[string]any); tree == nil || tree["title"] != "第二棵树" {
		t.Fatalf("select 后读到 = %v", readSecond["tree"])
	}
}

func TestTimelineMCPReadAnnotationAndReply(t *testing.T) {
	dir := setupTimelineFiles(t, true)
	convID := "11111111-2222-3333-4444-555555555555"
	treeResult, isErr := callTimelineMCP(t, "timeline_tree", map[string]any{"action": "start", "title": "讨论测试"})
	if isErr {
		t.Fatalf("start: %v", treeResult)
	}
	if res, isErr := callTimelineMCP(t, "timeline_tasks", map[string]any{
		"tasks": []map[string]any{{"id": "a", "title": "任务"}},
	}); isErr {
		t.Fatalf("建任务失败: %v", res)
	}
	if _, err := timeline.Update(dir, convID, func(state *timeline.State) error {
		_, err := timeline.AppendAnnotation(state, "note-1", timeline.AnnotationTarget{Kind: "task", Tree: state.ActiveTreeID, Task: "a"}, "请解释一下", nil, 10)
		return err
	}); err != nil {
		t.Fatalf("AppendAnnotation: %v", err)
	}
	read, isErr := callTimelineMCP(t, "timeline_read", map[string]any{"task": "a"})
	if isErr {
		t.Fatalf("read task: %v", read)
	}
	annotations, _ := read["annotations"].([]any)
	if len(annotations) != 1 {
		t.Fatalf("read 应包含开放讨论: %v", read)
	}
	reply, isErr := callTimelineMCP(t, "timeline_reply", map[string]any{"id": "note-1", "text": "因为旧实现会丢更新"})
	if isErr {
		t.Fatalf("timeline_reply: %v", reply)
	}
	if reply["resolved"] != true {
		t.Fatalf("reply 结果 = %v", reply)
	}
	state, err := timeline.Load(dir, convID)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if len(state.Annotations) != 1 || state.Annotations[0].Reply == nil || state.Annotations[0].Reply.Text != "因为旧实现会丢更新" {
		t.Fatalf("回复未保存: %+v", state.Annotations)
	}
}
