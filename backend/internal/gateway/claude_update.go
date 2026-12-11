package gateway

import (
	"encoding/json"
)

// systemTopic 是应用级事件的保留 topic。
//
// 会话 id 都是 claude 生成的 UUID，不可能等于这个名字；不带 ?id 的 /ws 连接
// 订阅它，因此「没有打开任何对话」的标签页也能收到更新提示。
const systemTopic = "__system__"

// BroadcastConversationsChanged 推一条「对话列表变了」，让各端重拉列表。
//
// 与 `claude.update` 同一条系统通道：这条事件跟「打开了哪条对话」无关，
// 没有会话连接的标签页也要收到（`/clear` 会把一条对话的 id 换掉，侧栏必须跟着变）。
//
// 收到就重拉一次的代价是 `GET /api/conversations` 要重扫全部转录，所以只在
// 「列表里真会多一行/少一行/换个顺序」的地方推：新建对话的首条消息、这一轮结束
// （标题与 live/state 此时才定稿）、重命名/置顶/归档/删除/分叉、自动化任务投递。
// 不要按 prompt 逐条推——每条消息都改 last_active，但为它让所有连接重扫一遍
// 全部转录，在 NAS 上随对话数量线性变贵，换来的只有排序抖动。
func (s *Server) BroadcastConversationsChanged() {
	if s.d.Hub == nil {
		return
	}
	s.d.Hub.Broadcast(systemTopic, WireEvent{Kind: "conversations.changed"})
}

// BroadcastConversationMode 推一条「某条对话的权限模式变了」，只带 id 与模式。
//
// 与 `conversation.title` 同一条理由：走 `conversations.changed` 会让每个连接重扫
// 一遍全部转录，而这里只需要改一行。触发源是 CLI 自己报的模式变化（模型调
// EnterPlanMode / ExitPlanMode、别处切的档），前端据此把下拉对齐到进程的真值。
//
// **必须去重**（调用方在落盘前已经判过「真的变了」）：`system/init` 每个回合都带
// 一遍同一个 mode，无条件推就是每轮一次全量刷新。
func (s *Server) BroadcastConversationMode(id, mode string) {
	if s.d.Hub == nil || id == "" || mode == "" {
		return
	}
	data, err := json.Marshal(map[string]string{"id": id, "permission_mode": mode})
	if err != nil {
		return
	}
	s.d.Hub.Broadcast(systemTopic, WireEvent{Kind: "conversation.mode", Data: data})
}

// BroadcastConversationTitle 推一条「某条对话的标题变了」，只带 id 与标题。
//
// 自动标题在 every-prompt 下可能每条消息都变；走 `conversations.changed` 会让
// 每个连接重扫一遍全部转录（NAS 上随对话数线性变贵），而这里只需要改一行。
// 与 `session.title` 的分工：那条走会话 topic、由 CLI 的改名事件触发；这条走
// 系统通道，让没打开该对话的标签页也能就地更新侧栏那一行。
func (s *Server) BroadcastConversationTitle(id, title string) {
	if s.d.Hub == nil || id == "" || title == "" {
		return
	}
	data, err := json.Marshal(map[string]string{"id": id, "title": title})
	if err != nil {
		return
	}
	s.d.Hub.Broadcast(systemTopic, WireEvent{Kind: "conversation.title", Data: data})
}

// BroadcastConversationState 推一条「某条对话的进程状态变了」（busy / ready / starting / closed）。
//
// 与 `conversation.title` / `conversation.mode` 同一条理由：走 `conversations.changed`
// 会让每个连接重扫一遍全部转录，而这里只需要改一行。
//
// **为什么必须有这一条**：`conversations.changed` 只在「新建 / 回合结束 / 进程起落 /
// 改名归档」时推，于是**第二轮及以后**的回合开始时别的设备一条通知都收不到——它侧栏
// 那一行停在 `ready`，转圈永远不出现，用户要手动刷新才看得到「在跑」。对齐 DSH 的
// `api-session/status`（`agent/status` 变化时发射，载荷只有一个 running 布尔）。
//
// 频率：状态迁移本身只在**变化时**发射（`session.setState` 会去重），一轮两次
// （busy → ready），与「按 prompt 逐条推」不是一回事——后者每回合还要重扫转录。
//
// `live` 由**状态本身**决定，不接受调用方传：进程没了才 `false`（`closed`），
// 其余都是 `true`。让调用方自己算的话，「ready 但传了 live:false」这种组合一旦出现，
// 别的设备侧栏那一行就会在「活跃」与「未运行」之间反复横跳。
func (s *Server) BroadcastConversationState(id, state string) {
	if s.d.Hub == nil || id == "" || state == "" {
		return
	}
	data, err := json.Marshal(map[string]any{
		"id":    id,
		"live":  state != "closed",
		"state": state,
	})
	if err != nil {
		return
	}
	s.d.Hub.Broadcast(systemTopic, WireEvent{Kind: "conversation.state", Data: data})
}

// BroadcastSessionAttention 推一条「这条对话现在有几条审批挂起」。
//
// 与 `permission` / `permission.resolved` 那两条分开：它们走会话 topic，只发给
// 订阅了这条对话的连接；而「另一条对话卡在审批上」恰好要告诉**没打开它**的标签页
// ——定时任务投递的、别的设备上新建的对话，本机一条会话事件都收不到，用户要等到
// 某次刷新列表才发现，而 CLI 那边已经挂了几十分钟。
//
// 载荷只有 `{id, pending}`：标题与元数据前端本来就有（对话列表），把审批内容再抄
// 一份只会让两条通道各存一份会漂移的状态。`pending` 为 0 表示「没有挂起的了」
// （审批被别的设备做掉、整轮被中断、进程结束），前端据此收掉提示。
//
// 频率天然很低（人点一次审批才变一次），不必像 claude.update 那样去重。
func (s *Server) BroadcastSessionAttention(id string, pending int) {
	if s.d.Hub == nil || id == "" {
		return
	}
	data, err := json.Marshal(map[string]any{"id": id, "pending": pending})
	if err != nil {
		return
	}
	s.d.Hub.Broadcast(systemTopic, WireEvent{Kind: "session.attention", Data: data})
}

// 推送只带版本号，前端收到后照旧调 /api/claude/status 拿完整快照：状态里还有
// 已安装列表、生效版本与安装进度，重复实现一份解析只会两边不一致。
//
// 同一个最新版本只推一次：每小时检查都推一遍的话，每个标签页每小时都会多发一次
// status 请求，而内容一字未变。装上或切到该版本后 UpdateAvailable 变 false，
// 这里顺手清掉去重标记，同一个版本号以后再出现仍然会推。
func (s *Server) BroadcastClaudeUpdate() {
	if s.d.Claude == nil {
		return
	}
	st := s.d.Claude.Status()
	if st.Active == "" || !st.UpdateAvailable {
		s.notifiedMu.Lock()
		s.notifiedLatest = ""
		s.notifiedMu.Unlock()
		return
	}

	s.notifiedMu.Lock()
	if s.notifiedLatest == st.Latest {
		s.notifiedMu.Unlock()
		return
	}
	s.notifiedLatest = st.Latest
	s.notifiedMu.Unlock()

	data, err := json.Marshal(map[string]string{"active": st.Active, "latest": st.Latest})
	if err != nil {
		return
	}
	s.d.Hub.Broadcast(systemTopic, WireEvent{Kind: "claude.update", Data: data})
}
