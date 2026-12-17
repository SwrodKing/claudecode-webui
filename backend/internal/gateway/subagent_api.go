package gateway

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"ccweb/backend/internal/history"
)

// handleHistorySubagent 返回一个子代理的对话回放。
//
// 子代理的转录不在主 jsonl 里（主转录没有 sidechain 行），必须按 agent id 读
// <project>/<session>/subagents/agent-<id>.jsonl 这条旁路。
func (s *Server) handleHistorySubagent(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	agent := strings.TrimSpace(r.URL.Query().Get("agent"))
	if id == "" || agent == "" {
		writeErr(w, "missing id or agent", http.StatusBadRequest)
		return
	}
	tr, err := history.LoadSubagentTranscript(s.d.HistoryDir, id, agent)
	if err != nil {
		if errors.Is(err, history.ErrTranscriptNotFound) {
			writeErr(w, err.Error(), http.StatusNotFound)
			return
		}
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, tr)
}

// handleSessionTask 控制会话里的任务：停止子代理 / 把前台任务转到后台。
//
// 走 HTTP 而不是 WS 上行命令：这是「对某个具体任务的一次动作」，不需要和消息流
// 共享顺序；失败也能直接回一个状态码。
func (s *Server) handleSessionTask(w http.ResponseWriter, r *http.Request) {
	var req struct {
		ID        string `json:"id"`
		Action    string `json:"action"`
		TaskID    string `json:"task_id"`
		ToolUseID string `json:"tool_use_id"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil {
		writeErr(w, "invalid json", http.StatusBadRequest)
		return
	}
	req.ID = strings.TrimSpace(req.ID)
	if req.ID == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	sess, ok := s.d.Manager.Get(req.ID)
	if !ok {
		// 进程已被空闲回收：没有可控制的任务，让前端提示重连。
		writeErr(w, "会话未在运行", http.StatusConflict)
		return
	}
	switch req.Action {
	case "stop":
		if strings.TrimSpace(req.TaskID) == "" {
			writeErr(w, "missing task_id", http.StatusBadRequest)
			return
		}
		if err := sess.StopTask(req.TaskID); err != nil {
			writeErr(w, err.Error(), http.StatusBadGateway)
			return
		}
	case "background":
		if err := sess.BackgroundTasks(req.ToolUseID); err != nil {
			writeErr(w, err.Error(), http.StatusBadGateway)
			return
		}
	default:
		writeErr(w, "unknown action", http.StatusBadRequest)
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}

// handleSubagentUsage 返回本会话各子代理的累计消耗与收尾状态。
//
// 前端在一轮结束时拉一次：实时流里 CLI 只给「最后一次请求的上下文」，累计值必须
// 扫子代理转录。为了几个 token 数去重读整份主转录（几 MB）太重，这条只扫
// `subagents/` 目录（`subagentTotalTokens` 还按 mtime + size 缓存）。
func (s *Server) handleSubagentUsage(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	states, err := history.LoadSubagentUsage(s.d.HistoryDir, id)
	if err != nil {
		if errors.Is(err, history.ErrTranscriptNotFound) {
			// 转录还没落盘（刚建的空对话）：没有子代理可报，不是错误。
			writeJSON(w, map[string]any{"subagents": []history.SubagentState{}})
			return
		}
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	states = s.withLiveSubagents(id, states)
	writeJSON(w, map[string]any{"subagents": states})
}

// withLiveSubagents 用运行中会话的实时任务表补齐子代理状态。
//
// 为什么不能只靠 `subagents/` 目录：`context: fork` 的技能由 CLI 跑成一个真正的
// `local_agent` 子代理（task_started 的 tool_use_id 就是那次 Skill 调用），但它的
// meta.json **不带 toolUseId / description**，主转录在跑完前也没有 tool_result。
// 中途刷新页面时，磁盘上没有任何东西能把 `agent-<id>.jsonl` 对回那张 `Skill`
// 卡片——前端的 `seedMissingSubagents` 于是补出一张「创建子智能体 子代理」的假卡。
// 会话进程还在跑时，`LiveTasks()` 里一直有 task_id ↔ tool_use_id / description
// （`noteTaskEvent` 记的），这是那一刻唯一的身份来源。
//
// 只收 `task_type == "local_agent"`：后台命令 / MCP 调用不是子代理，不能混进
// `subagents[]`（前端 `settleSubagents` 会把它们当成能「查看对话」的子代理）。
func (s *Server) withLiveSubagents(id string, states []history.SubagentState) []history.SubagentState {
	if s.d.Manager == nil {
		return states
	}
	sess, ok := s.d.Manager.Get(id)
	if !ok {
		return states
	}
	for _, t := range sess.LiveTasks() {
		if t.TaskType != "local_agent" {
			continue
		}
		idx := -1
		for i := range states {
			if states[i].AgentID == t.TaskID || (t.ToolUseID != "" && states[i].ToolUseID == t.ToolUseID) {
				idx = i
				break
			}
		}
		if idx < 0 {
			states = append(states, history.SubagentState{
				AgentID:     t.TaskID,
				ToolUseID:   t.ToolUseID,
				Description: t.Description,
				Finished:    false,
				AgentCall:   true,
				Status:      "running",
			})
			continue
		}
		if states[idx].ToolUseID == "" {
			states[idx].ToolUseID = t.ToolUseID
		}
		if states[idx].Description == "" {
			states[idx].Description = t.Description
		}
		states[idx].AgentCall = true
		// 只在磁盘那份还没给结论时标 running：避免极短的竞态里把已经写好的
		// completed 覆盖回 running（task_notification 与转录落盘不是同一时刻）。
		if states[idx].Status == "" {
			states[idx].Status = "running"
			states[idx].Finished = false
		}
	}
	return states
}
