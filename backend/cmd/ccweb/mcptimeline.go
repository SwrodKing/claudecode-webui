// 实验性时间线的模型入口：`ccweb mcp-timeline`。
//
// 协议与其它 `ccweb mcp-*` 子命令一致：stdio 上换行分隔的 JSON-RPC 2.0，
// stdout 只能放协议帧。真正的数据模型 / 进度计算 / 落盘在 internal/timeline。
//
// 状态文件按对话存放，键是当前对话 id（/clear 之后跟随 superseded_by 链到新 id）。
// 这个子进程是 claude 启动时连上的独立进程，环境里带着 CCWEB_CONVERSATION_ID
// （manager 注入），所以不需要模型知道对话 id。
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"

	"ccweb/backend/internal/config"
	"ccweb/backend/internal/settings"
	"ccweb/backend/internal/timeline"
)

const timelineInstructions = "内置持久任务树（时间线），用于在长程多步任务中替代 Todo / Tasks 工具跟踪进展。" +
	"处理需要多步完成的任务时，先用 timeline_tree 开始一棵任务树，再用 timeline_tasks 把工作拆成可检查的任务与子任务；" +
	"在语义检查点更新叶子任务的状态、完成步数和备注，不要只在最后一次性补记。" +
	"状态、进度、父级或权重发生变化时，必须在 note 里写明结果或原因。" +
	"分组任务的状态和进度由子任务自动派生，不要把分组当叶子去改。" +
	"结束计划中的工作前调用 timeline_pull 检查未完成项，必要时继续处理或记录阻塞。" +
	"简单问答和单步操作不需要建任务树。前端会在输入框上方与右侧栏展示任务树和实时进度。"

// timelineFeatureEnabled 每次调用现读设置：用户刚把开关关掉时，已运行会话里的
// MCP 连接可能还活着，这里拒绝写入，避免界面藏起来后后台仍在改数据。
func timelineFeatureEnabled() bool {
	store, err := settings.Open(config.Load(version).SettingsFile)
	if err != nil {
		return false
	}
	return store.Get().TimelineEnabled
}

func timelineDataDir() string {
	return config.Load(version).DataDir
}

func runMCPTimeline() int {
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 0, 64<<10), 4<<20)
	out := bufio.NewWriter(os.Stdout)
	defer func() { _ = out.Flush() }()

	for in.Scan() {
		line := strings.TrimSpace(in.Text())
		if line == "" {
			continue
		}
		var req rpcRequest
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			writeRPC(out, rpcResponse{JSONRPC: "2.0", Error: &rpcError{Code: -32700, Message: "解析失败: " + err.Error()}})
			continue
		}
		if resp, ok := handleTimelineRPC(req); ok {
			writeRPC(out, resp)
		}
	}
	if err := in.Err(); err != nil {
		fmt.Fprintf(os.Stderr, "ccweb mcp-timeline: 读取 stdin: %v\n", err)
		return 1
	}
	return 0
}

func handleTimelineRPC(req rpcRequest) (rpcResponse, bool) {
	id := req.ID
	isNotification := len(req.ID) == 0
	switch req.Method {
	case "initialize":
		return rpcResponse{ID: id, Result: map[string]any{
			"protocolVersion": "2025-06-18",
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]any{"name": "ccweb-timeline", "version": version},
			"instructions":    timelineInstructions,
		}}, true
	case "notifications/initialized", "initialized", "notifications/cancelled":
		return rpcResponse{}, false
	case "ping":
		if isNotification {
			return rpcResponse{}, false
		}
		return rpcResponse{ID: id, Result: map[string]any{}}, true
	case "tools/list":
		return rpcResponse{ID: id, Result: map[string]any{"tools": timelineToolDefs()}}, true
	case "tools/call":
		var params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return rpcResponse{ID: id, Result: errResult("参数解析失败: " + err.Error())}, true
		}
		return rpcResponse{ID: id, Result: callTimelineTool(params.Name, params.Arguments)}, true
	default:
		if isNotification {
			return rpcResponse{}, false
		}
		return rpcResponse{ID: id, Error: &rpcError{Code: -32601, Message: "未知方法: " + req.Method}}, true
	}
}

func timelineToolDefs() []map[string]any {
	taskProps := map[string]any{
		"id": map[string]any{
			"type":        "string",
			"description": "树内稳定的任务 id（1–80 字符），例如 check-save；更新时复用同一个 id",
		},
		"parent": map[string]any{
			"description": "父任务 id；新任务不传就是顶层，传 null 表示移到顶层，更新时不传表示保持原父级",
			"oneOf":       []any{map[string]any{"type": "string"}, map[string]any{"type": "null"}},
		},
		"title": map[string]any{
			"type":        "string",
			"description": "新任务必填，1–120 字符；更新时可选。用简短、面向结果的名字",
		},
		"description": map[string]any{"type": "string", "description": "任务范围，最多 320 字符"},
		"status": map[string]any{
			"type":        "string",
			"enum":        []string{"pending", "active", "paused", "blocked", "done", "retired"},
			"description": "叶子状态：pending 未开始，active 进行中，paused 暂缓，blocked 等依赖，done 完成，retired 移出计划。分组任务不要传 status",
		},
		"done": map[string]any{
			"type":        "array",
			"items":       map[string]any{"type": "number"},
			"minItems":    2,
			"maxItems":    2,
			"description": "仅叶子：[已完成, 总步数]，0 ≤ 已完成 ≤ 总步数且总步数 > 0。省略 status 时会按完成度推导 pending / active / done",
		},
		"weight": map[string]any{
			"type":        "number",
			"description": "同级任务间的相对工作量（正数，可为小数）；分组权重覆盖整组，子任务再分配该份额。新任务默认 1",
		},
		"note": map[string]any{
			"type":        "string",
			"description": "简短结果或原因（最多 400 字符），写明什么变了。更新已有任务的状态/完成步数/父级/权重，或进入 paused/blocked/retired 时必须填写",
		},
		"details": map[string]any{
			"type":        "string",
			"description": "用 2–4 句自包含的话说明结果、证据、限制及对目标的影响（最多 4000 字符）",
		},
	}
	return []map[string]any{
		{
			"name": "timeline_tree",
			"description": "开始并选中一棵新的持久任务树，或为当前目标选中已有任务树。" +
				"多步任务开始前先调用它（action=start + title）；继续已有目标时用 select + id。" +
				"任务树的增改交给 timeline_tasks。",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"action": map[string]any{
						"type":        "string",
						"enum":        []string{"start", "select"},
						"description": "start 新建并选中；select 选中已有树",
					},
					"id": map[string]any{
						"type":        "string",
						"description": "已有树 id；select 时必填。start 由宿主分配 id",
					},
					"title": map[string]any{
						"type":        "string",
						"description": "仅 start：简短目标标题，通常 2–5 个词，最多 120 字符",
					},
					"description": map[string]any{
						"type":        "string",
						"description": "仅 start：可选的目标说明，最多 320 字符",
					},
				},
				"required":             []string{"action"},
				"additionalProperties": false,
			},
		},
		{
			"name": "timeline_tasks",
			"description": "原子批量更新一棵任务树里的任务（全部成功或全部不改）。" +
				"新增分支时把父任务和子任务放在同一批里。分组任务的状态和进度由子任务自动派生，" +
				"只能改叶子任务的状态/步数（分组可改标题、说明、权重）。" +
				"每次更新已有任务的状态、完成步数、父级或权重时都必须在 note 里说明变化。" +
				"多步任务中每个有意义的检查点都要更新，别等到最后。",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"tree": map[string]any{
						"type":        "string",
						"description": "已有树 id；省略时使用当前选中的树。写入会把该树设为当前树",
					},
					"tasks": map[string]any{
						"type":        "array",
						"minItems":    1,
						"description": "非空任务补丁数组。新任务需要 id 和 title；更新只需 id 与变更字段",
						"items": map[string]any{
							"type":                 "object",
							"additionalProperties": false,
							"required":             []string{"id"},
							"properties":           taskProps,
						},
					},
				},
				"required":             []string{"tasks"},
				"additionalProperties": false,
			},
		},
		{
			"name": "timeline_pull",
			"description": "结束当前目标前检查还剩什么工作。按顺序返回未完成的叶子任务（进行中优先、待开始其次）；" +
				"没有可执行任务时返回 blocked 的叶子。paused 只计数但不建议恢复。",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"tree": map[string]any{
						"type":        "string",
						"description": "要检查的已有树 id；省略时使用当前选中的树。不会切换当前树",
					},
					"limit": map[string]any{
						"type":        "integer",
						"minimum":     1,
						"maximum":     timeline.MaxTasks,
						"description": "最多返回多少条建议，默认 12",
					},
				},
				"additionalProperties": false,
			},
		},
		{
			"name": "timeline_read",
			"description": "读取当前任务树、任务详情或按状态列出叶子任务。" +
				"不带参数返回整棵树；传 task 返回该任务详情；传 status 返回对应状态的叶子列表（unfinished 表示未完成）。",
			"inputSchema": map[string]any{
				"type": "object",
				"properties": map[string]any{
					"tree": map[string]any{
						"type":        "string",
						"description": "要查看的已有树 id；省略时使用当前选中的树。只读，不会切换当前树",
					},
					"task": map[string]any{
						"type":        "string",
						"description": "树内任务 id，返回该任务的详情、进度与备注",
					},
					"status": map[string]any{
						"type":        "string",
						"enum":        []string{"unfinished", "pending", "active", "paused", "blocked", "done", "retired"},
						"description": "按叶子状态过滤（unfinished 含 pending/active/paused/blocked）；不能与 task 同时用",
					},
					"limit": map[string]any{
						"type":        "integer",
						"minimum":     1,
						"maximum":     50,
						"description": "状态过滤最多返回多少条，默认 12",
					},
				},
				"additionalProperties": false,
			},
		},
	}
}

func callTimelineTool(name string, rawArgs json.RawMessage) toolContent {
	if !timelineFeatureEnabled() {
		return errResult("时间线功能未开启：请在 ccweb 设置中启用「时间线」并重启当前会话")
	}
	convID := currentConversationID()
	if convID == "" {
		return errResult("无法确定当前对话 id：时间线工具只能在 ccweb 启动的对话里使用")
	}
	key := followSuperseded(convID)
	state, err := timeline.Load(timelineDataDir(), key)
	if err != nil {
		return errResult("读取时间线数据失败: " + err.Error())
	}
	now := time.Now().UnixMilli()
	switch name {
	case "timeline_tree":
		return timelineTreeTool(&state, key, rawArgs, now)
	case "timeline_tasks":
		return timelineTasksTool(&state, key, rawArgs, now)
	case "timeline_pull":
		return timelinePullTool(&state, rawArgs)
	case "timeline_read":
		return timelineReadTool(&state, rawArgs)
	default:
		return errResult("未知工具: " + name)
	}
}

func marshalToolResult(v any) toolContent {
	b, err := json.Marshal(v)
	if err != nil {
		return errResult("序列化结果失败: " + err.Error())
	}
	return toolContent{Content: []map[string]any{{"type": "text", "text": string(b)}}}
}

func treeSummaries(state timeline.State) []timeline.TreeSummary {
	view := timeline.BuildView(state)
	out := make([]timeline.TreeSummary, 0, len(view.Trees))
	for _, tree := range view.Trees {
		out = append(out, timeline.SummaryOf(tree))
	}
	return out
}

func findTreeView(state timeline.State, treeID string) (*timeline.TreeView, error) {
	tree := timeline.FindTree(&state, treeID)
	if tree == nil {
		if strings.TrimSpace(treeID) == "" {
			return nil, nil
		}
		return nil, fmt.Errorf("未知任务树 %q", treeID)
	}
	view := timeline.BuildTreeView(*tree)
	return &view, nil
}

func timelineTreeTool(state *timeline.State, key string, rawArgs json.RawMessage, now int64) toolContent {
	var args struct {
		Action      string `json:"action"`
		ID          string `json:"id"`
		Title       string `json:"title"`
		Description string `json:"description"`
	}
	if len(rawArgs) > 0 {
		if err := json.Unmarshal(rawArgs, &args); err != nil {
			return errResult("参数解析失败: " + err.Error())
		}
	}
	switch args.Action {
	case "start":
		if strings.TrimSpace(args.ID) != "" {
			return errResult("start 时不要传 id，新树 id 由宿主分配")
		}
		id, err := timeline.NewID("tree")
		if err != nil {
			return errResult(err.Error())
		}
		if _, err := timeline.NewTree(state, id, args.Title, args.Description, now); err != nil {
			return errResult(err.Error())
		}
		if err := timeline.Save(timelineDataDir(), key, *state); err != nil {
			return errResult(err.Error())
		}
		view := timeline.BuildView(*state)
		tree := timeline.BuildTreeView(*timeline.FindTree(state, id))
		return marshalToolResult(map[string]any{
			"active_tree_id": state.ActiveTreeID,
			"tree":           timeline.SummaryOf(tree),
			"trees":          treeSummariesOf(view),
		})
	case "select":
		if args.Title != "" || args.Description != "" {
			return errResult("select 不接受 title / description")
		}
		if _, err := timeline.SelectTree(state, args.ID, now); err != nil {
			return errResult(err.Error())
		}
		if err := timeline.Save(timelineDataDir(), key, *state); err != nil {
			return errResult(err.Error())
		}
		view := timeline.BuildView(*state)
		tree := timeline.BuildTreeView(*timeline.FindTree(state, args.ID))
		return marshalToolResult(map[string]any{
			"active_tree_id": state.ActiveTreeID,
			"tree":           timeline.SummaryOf(tree),
			"trees":          treeSummariesOf(view),
		})
	default:
		return errResult("action 必须是 start 或 select")
	}
}

func treeSummariesOf(view timeline.View) []timeline.TreeSummary {
	out := make([]timeline.TreeSummary, 0, len(view.Trees))
	for _, tree := range view.Trees {
		out = append(out, timeline.SummaryOf(tree))
	}
	return out
}

func timelineTasksTool(state *timeline.State, key string, rawArgs json.RawMessage, now int64) toolContent {
	var args struct {
		Tree  string          `json:"tree"`
		Tasks json.RawMessage `json:"tasks"`
	}
	if err := json.Unmarshal(rawArgs, &args); err != nil {
		return errResult("参数解析失败: " + err.Error())
	}
	if len(args.Tasks) == 0 || strings.TrimSpace(string(args.Tasks)) == "null" {
		return errResult("tasks 不能为空")
	}
	var patches []timeline.TaskPatch
	if err := json.Unmarshal(args.Tasks, &patches); err != nil {
		return errResult(err.Error())
	}
	receipt, tree, err := timeline.ApplyTaskPatches(state, args.Tree, patches, now)
	if err != nil {
		return errResult(err.Error())
	}
	if err := timeline.Save(timelineDataDir(), key, *state); err != nil {
		return errResult(err.Error())
	}
	view := timeline.BuildTreeView(*tree)
	result := map[string]any{
		"tree":    timeline.SummaryOf(view),
		"receipt": receipt,
		"trees":   treeSummaries(*state),
	}
	return marshalToolResult(result)
}

func timelinePullTool(state *timeline.State, rawArgs json.RawMessage) toolContent {
	var args struct {
		Tree  string `json:"tree"`
		Limit int    `json:"limit"`
	}
	if len(rawArgs) > 0 {
		if err := json.Unmarshal(rawArgs, &args); err != nil {
			return errResult("参数解析失败: " + err.Error())
		}
	}
	limit := args.Limit
	if limit <= 0 {
		limit = 12
	}
	if limit > timeline.MaxTasks {
		limit = timeline.MaxTasks
	}
	tree, err := findTreeView(*state, args.Tree)
	if err != nil {
		return errResult(err.Error())
	}
	type pullTask struct {
		ID       string          `json:"id"`
		Parent   *string         `json:"parent,omitempty"`
		Title    string          `json:"title"`
		Status   timeline.Status `json:"status"`
		Done     [2]float64      `json:"done"`
		Note     string          `json:"note,omitempty"`
		Progress float64         `json:"progress"`
	}
	result := map[string]any{
		"tree":     nil,
		"next":     "plan",
		"counts":   timeline.TreeCounts{},
		"tasks":    []pullTask{},
		"total":    0,
		"has_more": false,
	}
	if tree == nil {
		return marshalToolResult(result)
	}
	var leaves []timeline.TaskView
	for _, task := range tree.Tasks {
		if !task.Group {
			leaves = append(leaves, task)
		}
	}
	active := make([]timeline.TaskView, 0)
	pending := make([]timeline.TaskView, 0)
	blocked := make([]timeline.TaskView, 0)
	for _, task := range leaves {
		switch task.Status {
		case timeline.StatusActive:
			active = append(active, task)
		case timeline.StatusPending:
			pending = append(pending, task)
		case timeline.StatusBlocked:
			blocked = append(blocked, task)
		}
	}
	work := append(active, pending...)
	candidates := work
	if len(work) == 0 {
		candidates = blocked
	}
	next := "plan"
	switch {
	case len(work) > 0:
		next = "work"
	case len(blocked) > 0:
		next = "recheck-blocked"
	case tree.Counts.Paused > 0:
		next = "paused"
	case len(leaves) > 0:
		next = "done"
	}
	total := len(candidates)
	if len(candidates) > limit {
		candidates = candidates[:limit]
	}
	outTasks := make([]pullTask, 0, len(candidates))
	for _, task := range candidates {
		outTasks = append(outTasks, pullTask{
			ID:       task.ID,
			Parent:   task.Parent,
			Title:    task.Title,
			Status:   task.Status,
			Done:     task.Done,
			Note:     task.Note,
			Progress: task.Progress,
		})
	}
	summary := timeline.SummaryOf(*tree)
	return marshalToolResult(map[string]any{
		"tree":     summary,
		"next":     next,
		"counts":   tree.Counts,
		"tasks":    outTasks,
		"total":    total,
		"has_more": total > limit,
	})
}

func timelineReadTool(state *timeline.State, rawArgs json.RawMessage) toolContent {
	var args struct {
		Tree   string `json:"tree"`
		Task   string `json:"task"`
		Status string `json:"status"`
		Limit  int    `json:"limit"`
	}
	if len(rawArgs) > 0 && strings.TrimSpace(string(rawArgs)) != "null" {
		if err := json.Unmarshal(rawArgs, &args); err != nil {
			return errResult("参数解析失败: " + err.Error())
		}
	}
	tree, err := findTreeView(*state, args.Tree)
	if err != nil {
		return errResult(err.Error())
	}
	if args.Task != "" {
		if tree == nil {
			return errResult("未知任务")
		}
		for _, task := range tree.Tasks {
			if task.ID == strings.TrimSpace(args.Task) {
				return marshalToolResult(map[string]any{
					"tree":  timeline.SummaryOf(*tree),
					"task":  task,
					"trees": treeSummaries(*state),
				})
			}
		}
		return errResult("未知任务")
	}
	if args.Status != "" || args.Limit > 0 {
		status := strings.TrimSpace(args.Status)
		if status == "" {
			status = "unfinished"
		}
		limit := args.Limit
		if limit <= 0 {
			limit = 12
		}
		if limit > 50 {
			limit = 50
		}
		if tree == nil {
			return marshalToolResult(map[string]any{
				"tree": nil, "tasks": []timeline.TaskView{}, "total": 0, "has_more": false,
			})
		}
		filtered := make([]timeline.TaskView, 0)
		for _, task := range tree.Tasks {
			if task.Group {
				continue
			}
			match := false
			if status == "unfinished" {
				match = task.Status != timeline.StatusDone && task.Status != timeline.StatusRetired
			} else {
				match = string(task.Status) == status
			}
			if match {
				filtered = append(filtered, task)
			}
		}
		total := len(filtered)
		if len(filtered) > limit {
			filtered = filtered[:limit]
		}
		return marshalToolResult(map[string]any{
			"tree":     timeline.SummaryOf(*tree),
			"tasks":    filtered,
			"total":    total,
			"has_more": total > limit,
		})
	}
	result := map[string]any{
		"active_tree_id": state.ActiveTreeID,
		"trees":          treeSummaries(*state),
	}
	if tree != nil {
		result["tree"] = *tree
	} else {
		result["tree"] = nil
	}
	return marshalToolResult(result)
}
