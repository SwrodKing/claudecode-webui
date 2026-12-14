// 后台任务与「本地在干活」状态：随 session.snapshot 下发给重连的设备。
package session

import (
	"encoding/json"

	"ccweb/backend/internal/agent/protocol"
)

// TaskCounts 是「这条会话此刻还有几个后台活在跑」。
//
// 与 `LiveTasks()` 的区别是**只数、不带身份**：侧栏那一行要知道的是「还要不要转圈」，
// 它没有会话通道、拿不到那份完整清单（见 `ActivityCounts`）。
//
// 口径与 `ArchiveBlockers` 里那两档完全一致（`local_agent` → 子代理，其余 →
// 后台操作，`ambient` 不算），也与前端 `lib/conversations.localArchiveBlockers` 一致：
// 同一个数在三处给出的结论必须相同，否则「归档时提示有 1 个子代理」而「侧栏说空闲」。
type TaskCounts struct {
	// Agents 是子代理（`local_agent`）。
	Agents int `json:"agents"`
	// Jobs 是其余后台任务（后台命令 / MCP 调用）。
	Jobs int `json:"jobs"`
}

// ActivityCounts 返回此刻还在跑的后台活有几项。
//
// **侧栏那一行要用它**（网关随列表下发、变化时推单行 `conversation.agents`）：
// 主任务把活交给后台子代理之后 CLI 会把主会话标回 `ready`——只看 `state` 的话
// 侧栏那一行在子代理还干着活的时候显示「空闲」，运行中的转圈永远不出现。
// 而子代理跑在主会话的进程里，`live` 也回答不了这件事。
func (s *Session) ActivityCounts() TaskCounts {
	s.taskMu.Lock()
	defer s.taskMu.Unlock()
	return s.countsLocked()
}

// countsLocked 是 ActivityCounts 的无锁版本（调用方已持 taskMu）。
func (s *Session) countsLocked() TaskCounts {
	var out TaskCounts
	for _, ref := range s.tasks {
		if ref.Ambient {
			continue
		}
		if ref.TaskType == "local_agent" {
			out.Agents++
			continue
		}
		out.Jobs++
	}
	return out
}

// LiveTasks 返回还没结束的后台任务（task_id ↔ tool_use_id），按启动顺序。
//
// 只给「重连/中途加入的连接」用：前端从消息流现算列表，但 task_id 只在实时的
// task_started 里出现，转录回放里没有——不补这一份，中途进来的设备看到的
// 「进行中」条目就没有 task_id 可发 stop_task，按钮点了也没用。
func (s *Session) LiveTasks() []taskRef {
	s.taskMu.Lock()
	defer s.taskMu.Unlock()
	if len(s.tasks) == 0 {
		return nil
	}
	out := make([]taskRef, 0, len(s.tasks))
	for _, id := range s.taskOrder {
		if ref, ok := s.tasks[id]; ok {
			out = append(out, ref)
		}
	}
	return out
}

// LocalBusy 返回「CLI 在自己进程里干活、没在等上游」的状态，随 session.snapshot 下发。
//
// 前端据此把计时行上的「上游 Ns 没有响应」换成「正在压缩上下文」/「hook 正在跑」。
// 压缩途中刷新页面的连接拿不到那条 `status: compacting`（它只发一次、不进转录），
// 没有这份快照就只能误报。
func (s *Session) LocalBusy() protocol.LocalBusy {
	s.busyMu.Lock()
	defer s.busyMu.Unlock()
	return protocol.LocalBusy{
		Compacting: s.busy.Compacting,
		Hooks:      append([]protocol.HookRef(nil), s.busy.Hooks...),
	}
}

// noteLocalBusy 按 `system/status` 的压缩态、hook 的开始/结束与压缩边界维护上面那份状态。
//
// 判据与前端 lib/localWork.ts 是同一套规则（两边都要改）：
//   - `compacting` 开始，`requesting` / `null` / `compact_boundary` 结束；
//   - `hook_started` 记 id，`hook_response` 摘掉对应的那个。
//
// 没有 hook_id 的帧不记：记下来永远配不上结束，那份状态就再也清不掉。
func (s *Session) noteLocalBusy(raw json.RawMessage) {
	if status, isNull, ok := protocol.CompactStatusOf(raw); ok {
		if status == "compacting" || isNull || status == "requesting" {
			s.busyMu.Lock()
			s.busy.Compacting = status == "compacting"
			s.busyMu.Unlock()
		}
		return
	}
	if id, name, subtype, ok := protocol.HookRefOf(raw); ok {
		// 没有 id 的记录配对不上结束，记下来就清不掉了。
		if id == "" {
			return
		}
		s.busyMu.Lock()
		defer s.busyMu.Unlock()
		switch subtype {
		case "hook_started":
			for _, h := range s.busy.Hooks {
				if h.ID == id {
					return
				}
			}
			s.busy.Hooks = append(s.busy.Hooks, protocol.HookRef{ID: id, Name: name})
		case "hook_response":
			out := s.busy.Hooks[:0]
			for _, h := range s.busy.Hooks {
				if h.ID != id {
					out = append(out, h)
				}
			}
			s.busy.Hooks = out
		}
		return
	}
	// 压缩边界是「压缩真的结束了」的权威信号：CLI 有时只发它、不发收尾的 status。
	var boundary struct {
		Type    string `json:"type"`
		Subtype string `json:"subtype"`
	}
	if json.Unmarshal(raw, &boundary) == nil &&
		boundary.Type == protocol.TypeSystem && boundary.Subtype == "compact_boundary" {
		s.busyMu.Lock()
		s.busy.Compacting = false
		s.busyMu.Unlock()
	}
}

// noteTaskEvent 按 system/task_* 维护后台任务表。
//
// 结束的任务要摘掉而不是留着「最后一次状态」：这张表只回答「现在还能中止哪些」，
// 留着的条目会让界面在中止按钮旁边一直挂着早就结束的 task_id。
func (s *Session) noteTaskEvent(raw json.RawMessage) {
	var msg struct {
		Subtype      string `json:"subtype"`
		TaskID       string `json:"task_id"`
		ToolUseID    string `json:"tool_use_id"`
		Status       string `json:"status"`
		Description  string `json:"description"`
		TaskType     string `json:"task_type"`
		SubagentType string `json:"subagent_type"`
		Background   *bool  `json:"is_backgrounded"`
		Ambient      *bool  `json:"ambient"`
		// OwnedBySubagent 表示这个任务**是子代理发起的**（子代理内部跑的 Bash /
		// MCP 调用）。这类任务不能进主会话的任务表：它没有对应的主消息流卡片，
		// 中止入口指向一个用户看不见的东西，归档时的活动清单还会把它算成
		// 「会打断 1 个后台操作」——而那个操作属于子代理，跟这条对话无关。
		//
		// 前端的 `applyTaskEvent` 早就按这个字段过滤（见 normalize/task.ts 的
		// isTaskNotification 那段注释），后端这张表以前没跟上——同一条规则只做了
		// 一半，表现就是「页头说主对话在跑，点开什么都没有」。
		OwnedBySubagent bool   `json:"owned_by_subagent"`
		ParentTaskID    string `json:"parent_task_id"`
		Patch           struct {
			Status     string `json:"status"`
			Background *bool  `json:"is_backgrounded"`
		} `json:"patch"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return
	}
	if msg.TaskID == "" {
		return
	}
	// 子代理内部的任务不进主表（见 OwnedBySubagent 的注释）。`parent_task_id` 非空
	// 是同一件事的另一种写法（CLI 两个都给），认任一即可。
	if msg.OwnedBySubagent || msg.ParentTaskID != "" {
		return
	}
	done := msg.Status != "" && msg.Status != "running" ||
		msg.Patch.Status != "" && msg.Patch.Status != "running"
	if done {
		s.taskMu.Lock()
		before := s.countsLocked()
		delete(s.tasks, msg.TaskID)
		// taskOrder 里那条也要摘掉：留着的话同一个 id 会在下次 task_started 时被
		// 当成「已存在」而不追加、却在 LiveTasks 里被遍历两次（map 查得到就发两份），
		// 界面上的后台操作会凭空多出一条同名条目。
		s.taskOrder = removeTaskID(s.taskOrder, msg.TaskID)
		after := s.countsLocked()
		s.taskMu.Unlock()
		s.noteAgentCountChange(before, after)
		return
	}
	// **已经结束过的任务不能被后续的 task_progress / task_updated 复活**：
	// 结束（task_notification）之后可能还有排队的进度帧在路上，按「见到就记」
	// 会把早就跑完的任务重新列进「进行中」，中止按钮指向一个已经不存在的 task。
	// 表里没有、且这条也不是 task_started 的，一律忽略。
	s.taskMu.Lock()
	if _, known := s.tasks[msg.TaskID]; !known && msg.Subtype != "task_started" {
		s.taskMu.Unlock()
		return
	}
	before := s.countsLocked()
	if _, dup := s.tasks[msg.TaskID]; !dup {
		s.taskOrder = append(s.taskOrder, msg.TaskID)
	}
	ref := s.tasks[msg.TaskID]
	ref.TaskID = msg.TaskID
	// task_updated 不带 tool_use_id：保留先前记下的那个，别把它清空。
	if msg.ToolUseID != "" {
		ref.ToolUseID = msg.ToolUseID
	}
	if msg.Description != "" {
		ref.Description = msg.Description
	}
	if msg.TaskType != "" {
		ref.TaskType = msg.TaskType
	}
	if msg.SubagentType != "" {
		ref.SubagentType = msg.SubagentType
	}
	if msg.Background != nil {
		ref.Background = *msg.Background
	}
	if msg.Ambient != nil {
		ref.Ambient = *msg.Ambient
	}
	// 中途被转到后台（task_updated 的 patch.is_backgrounded）同样要记。
	if msg.Patch.Background != nil {
		ref.Background = *msg.Patch.Background
	}
	s.tasks[msg.TaskID] = ref
	after := s.countsLocked()
	s.taskMu.Unlock()
	s.noteAgentCountChange(before, after)
}

// noteAgentCountChange 在**还在跑的后台活**数量变化时抛一条 `session.agents`。
//
// 侧栏那一行（以及「别的设备上」那一行）靠它把转圈点上 / 收掉：主任务把活交给后台
// 子代理之后 CLI 会把主会话标回 `ready`，这时 `session.state` 一路都是 ready，
// 界面只看状态就会显示「空闲」——而子代理还在干活。
//
// **只在计数真的变了才发**：`task_progress` 与不带状态变化的 `task_updated` 每秒都可能
// 到几条，无条件发等于给所有在线连接刷屏（`state` 那条靠 `setState` 去重，这里同理）。
// 载荷只有计数：身份与可中止入口仍走会话通道的 `session.snapshot`（`LiveTasks`）。
func (s *Session) noteAgentCountChange(before, after TaskCounts) {
	if before == after {
		return
	}
	s.emitData(KindSessionAgents, map[string]any{
		"id":     s.CurrentID(),
		"agents": after.Agents,
		"jobs":   after.Jobs,
	})
}

// removeTaskID 从顺序表里摘掉一个 id（保持其余顺序）。
func removeTaskID(order []string, id string) []string {
	for i, v := range order {
		if v == id {
			return append(order[:i], order[i+1:]...)
		}
	}
	return order
}
