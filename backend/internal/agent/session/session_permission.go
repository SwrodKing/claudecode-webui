// 审批：挂起的 can_use_tool、回包去重、多设备撤卡、归档前的活动检查。
package session

import (
	"encoding/json"
	"errors"
	"fmt"

	"ccweb/backend/internal/agent/protocol"
)

// PermissionReply 是一次审批的完整决定。
type PermissionReply struct {
	Allow              bool
	UpdatedInput       json.RawMessage
	UpdatedPermissions json.RawMessage
	Message            string
}

// ReplyPermission 回写一次工具审批结果。
//
// 一条审批**只能回一次**：CLI 拿到第一份 control_response 就继续往下跑，第二份会被
// 当成另一条请求的回包（或者直接报未知 request_id）。而审批是会话级事实，同一个
// request_id 会群发给所有设备——两台设备几乎同时点「允许」，两边都会走到这里。
// 所以先抢占：抢到的人写 stdin 并广播结论，没抢到的直接回「已经处理过」。
//
// 抢占在写之前（两个并发调用同时检查才可能都通过），但 **resolved 只在写成功之后
// 才记**：写失败说明回包根本没送出去（会话正好关了），此时登记成「已处理」会让
// 重连后的卡片彻底点不动——那条审批在 CLI 那边还在等。
func (s *Session) ReplyPermission(requestID string, r PermissionReply) error {
	if requestID == "" {
		return errors.New("session: request_id 为空")
	}
	if !s.claimPermission(requestID) {
		return fmt.Errorf("session: 审批 %q 已经处理过（可能在别的设备上）", requestID)
	}
	var line []byte
	if r.Allow {
		line = protocol.AllowWith(requestID, r.UpdatedInput, r.UpdatedPermissions)
	} else {
		line = protocol.Deny(requestID, r.Message)
	}
	if err := s.writeLine(line); err != nil {
		// 没送出去就把抢占还回去，让重试还能成功。
		s.unclaimPermission(requestID)
		return err
	}
	s.noteResolvedPermission(requestID)
	// 结论要广播给其他连接，否则他们那边的卡片永远挂着（同 forgetPermission）。
	s.emitData(KindPermissionResolved, map[string]any{"request_id": requestID})
	return nil
}

// PendingPermissions 返回仍在等待用户决定的审批请求（原始载荷，按到达顺序）。
func (s *Session) PendingPermissions() []json.RawMessage {
	s.permMu.Lock()
	defer s.permMu.Unlock()
	if len(s.perms) == 0 {
		return nil
	}
	out := make([]json.RawMessage, 0, len(s.permOrder))
	for _, id := range s.permOrder {
		if raw, ok := s.perms[id]; ok {
			out = append(out, raw)
		}
	}
	return out
}

// ArchiveBlocker 是一条「归档会打断的工作」。
//
// Kind 与 DSH 的 `workspace/session-activity` 同级：`turn` / `subagent` / `job` /
// `permission`。Count 只对能计数的三档有意义（`turn` 恒为 0 = 一条）。
type ArchiveBlocker struct {
	Kind  string `json:"kind"`
	Count int    `json:"count,omitempty"`
}

// ArchiveBlockers 返回「此刻如果归档这条会话，会毁掉哪些还在跑的工作」（对齐 DSH 的
// `workspace/session-activity`）。
//
// 归档在网关里等价于 `Manager.Close`——进程被杀，这一轮连同工具、后台任务一起没了，
// 而且不会自动继续。所以只要还有活在跑，`PATCH /api/conversations {archived:true}`
// 就先把它挡下来（409），由前端把这份清单摆给用户确认；确认之后才带 `force` 再发。
//
// 四类判据（与 DSH 的 provider 一一对应）：
//   - `turn`：状态是 busy。注意**含审批挂起**——审批挂起时状态就是 busy
//     （见 AGENTS 4.2「审批挂起期间进程和内存一直占着」）。`starting` 不算：那一轮
//     还没开始，手里没有任何东西可丢（DSH 的判据也是 `agent.status === 'running'`）。
//   - `subagent` / `job`：还没结束的后台任务（子代理、后台命令、MCP 调用）。
//   - `permission`：挂起等用户决定的审批条数（CLI 正卡在 can_use_tool 上等回包）。
//
// 只读、不加锁顺序要求：三处各自持自己的锁，互不嵌套。
func (s *Session) ArchiveBlockers() []ArchiveBlocker {
	out := []ArchiveBlocker{}
	if s.State() == StateBusy {
		out = append(out, ArchiveBlocker{Kind: "turn"})
	}
	if n := len(s.PendingPermissions()); n > 0 {
		out = append(out, ArchiveBlocker{Kind: "permission", Count: n})
	}
	counts := s.ActivityCounts()
	// 口径只在 `TaskCounts` 一处（`ambient` 不算、`local_agent` 是子代理）：这里与
	// 侧栏那行（`ActivityCounts`）、前端 `lib/conversations.localArchiveBlockers`
	// 读的必须是同一个判断。
	if counts.Agents > 0 {
		out = append(out, ArchiveBlocker{Kind: "subagent", Count: counts.Agents})
	}
	if counts.Jobs > 0 {
		out = append(out, ArchiveBlocker{Kind: "job", Count: counts.Jobs})
	}
	return out
}

func (s *Session) rememberPermission(requestID string, raw json.RawMessage) {
	if requestID == "" {
		return
	}
	s.permMu.Lock()
	if _, dup := s.perms[requestID]; !dup {
		s.permOrder = append(s.permOrder, requestID)
	}
	s.perms[requestID] = raw
	s.permMu.Unlock()
}

// forgetPermission 把一条审批从挂起表里摘掉，并把结论广播给所有观察该会话的连接。
//
// 广播不能省：审批发出时是群发的（多设备/多标签各收到一份同一个 request_id），
// 但决定是某一条连接做的，CLI 拿到回包后只会继续往下跑，不会再发任何东西暗示
// 「这条已经处理完」。少了这条事件，其他设备上的卡片就永远消不掉、一直累积。
func (s *Session) forgetPermission(requestID string) {
	if !s.dropPermission(requestID) {
		return
	}
	s.noteResolvedPermission(requestID)
	s.emitData(KindPermissionResolved, map[string]any{"request_id": requestID})
}

// dropPermission 只动挂起表，不发事件；返回是否真的摘掉了一条。
// emit 必须留在锁外：订阅者写帧有超时，持锁广播会让读循环跟着等。
func (s *Session) dropPermission(requestID string) bool {
	s.permMu.Lock()
	defer s.permMu.Unlock()
	if _, ok := s.perms[requestID]; !ok {
		return false
	}
	delete(s.perms, requestID)
	for i, id := range s.permOrder {
		if id == requestID {
			s.permOrder = append(s.permOrder[:i], s.permOrder[i+1:]...)
			break
		}
	}
	return true
}

// permResolvedMax 是「已有结论」集合的上限。
//
// 它只用来挡第二次回包，而一条审批的回包窗口只有几秒，留最近这么多条足够。
// 超了整表清空而不是逐条淘汰：这里没有「最旧」的语义（id 是随机的），
// 一次清空的代价是极老的 id 上再来一次重复回包能穿过去，那本来就不会发生。
const permResolvedMax = 1024

// claimPermission 为一次回包占位：返回 false 表示这条审批已经有结论了。
//
// 没在挂起表里、也从没结论过（消息流由转录回放时挂起表本来就是空的）要放行：
// 回包本身写进 stdin 也不会错，缺的只是「重放出来的卡片」那份记录。
func (s *Session) claimPermission(requestID string) bool {
	s.permMu.Lock()
	defer s.permMu.Unlock()
	if _, done := s.resolved[requestID]; done {
		return false
	}
	// 顺手把挂起表里那条摘掉：回包之后它就不该再出现在快照里。
	delete(s.perms, requestID)
	for i, id := range s.permOrder {
		if id == requestID {
			s.permOrder = append(s.permOrder[:i], s.permOrder[i+1:]...)
			break
		}
	}
	return true
}

// unclaimPermission 在回包没能送出去时把占位还回去（见 ReplyPermission）。
func (s *Session) unclaimPermission(requestID string) {
	s.permMu.Lock()
	delete(s.resolved, requestID)
	s.permMu.Unlock()
}

// noteResolvedPermission 记下「这条审批已经有结论」，挡住之后的第二次回包。
//
// CLI 自己撤回（control_cancel_request）、中断整轮、进程结束时都走这里：那些情形
// 下卡片已经从所有界面上消失，之后再来的回包只能是迟到的重复。
func (s *Session) noteResolvedPermission(requestID string) {
	if requestID == "" {
		return
	}
	s.permMu.Lock()
	defer s.permMu.Unlock()
	s.markResolvedLocked(requestID)
}

// markResolvedLocked 记一条「已有结论」；调用方必须持 permMu。
func (s *Session) markResolvedLocked(requestID string) {
	if s.resolved == nil || len(s.resolved) >= permResolvedMax {
		s.resolved = make(map[string]struct{}, 8)
	}
	s.resolved[requestID] = struct{}{}
}

// clearPermissions 清空全部挂起审批并逐条广播结论（中断时整轮作废）。
func (s *Session) clearPermissions() {
	s.permMu.Lock()
	ids := append([]string(nil), s.permOrder...)
	s.perms = make(map[string]json.RawMessage)
	s.permOrder = nil
	// 这些 id 也算「有结论了」：整轮作废之后还到达的回包只能是迟到的重复，
	// 放行的话会往 stdin 写一条 CLI 早已不再等待的回包。
	for _, id := range ids {
		s.markResolvedLocked(id)
	}
	s.permMu.Unlock()
	for _, id := range ids {
		s.emitData(KindPermissionResolved, map[string]any{"request_id": id})
	}
}

func permPayload(p protocol.PermissionRequest) any {
	base := map[string]any{
		"request_id":             p.RequestID,
		"tool_name":              p.ToolName,
		"display_name":           p.DisplayName,
		"description":            p.Description,
		"input":                  json.RawMessage(p.Input),
		"blocked_path":           p.BlockedPath,
		"tool_use_id":            p.ToolUseID,
		"agent_id":               p.AgentID,
		"permission_suggestions": json.RawMessage(p.PermissionSuggestions),
	}
	// 未知字段一律不丢：CLI 以后新增的审批字段（前端不认也能忽略）照样透传，
	// 而不是只在 protocol 结构体里漏成空。
	if len(p.Raw) > 0 {
		var raw map[string]json.RawMessage
		if json.Unmarshal(p.Raw, &raw) == nil {
			for k, v := range raw {
				if k == "subtype" || k == "request_id" {
					continue
				}
				if _, known := base[k]; !known {
					base[k] = v
				}
			}
		}
	}
	return base
}
