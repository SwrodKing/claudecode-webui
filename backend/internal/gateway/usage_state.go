// Host 侧会话用量投影（对齐 DSH 的 `contextPressure` / `tokenUsage` 投影）。
//
// 口径（与 DSH 的 adapter 结算 + session projection 一致）：
//   - **只认已结算的请求**：把一条流里的 `message_start` 与 `message_delta` usage
//     按字段合并（后出现的字段覆盖先出现的——官方形状输入在 start，自建中转的真实
//     输入在 delta），到 `message_stop` 才落一次。流式中间帧（尤其是 `message_start`
//     那种按字符数/图片 base64 估出来的 input_tokens）绝不进上下文占用或即时累计；
//   - 上下文占用 = 最近一次已结算请求的输入侧（input + cache_creation + cache_read）；
//     会话累计按请求累加（`result`/assistant 行同口径，按 message.id 去重）；
//   - `system/compact_boundary` 用 `post_tokens` 改写上下文占用（压缩不是请求）；
//   - `result` 只补 `modelUsage.contextWindow`；
//   - 投影由 host 维护、落盘到 `conversations.json` 的 `usage` 字段，并经系统通道
//     推 `conversation.usage`（单行更新，不重扫转录）；刷新 / 重连 / 换设备都读同一份。
//
// 为什么不在前端算：前端只看到了流式帧与分页转录，既拿不到整份 fold，也只能靠
// 一堆「这个上游的 start 是估算」的模式位去猜——刷新/重连丢一位就又跳回 80%。
// 这里和 DSH 一样把结算口径收在 host 侧唯一一份。

package gateway

import (
	"bytes"
	"encoding/json"
	"time"

	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/history"
)

type usageTracker struct {
	state history.UsageState
	// seen 是已经计入过的 message.id（从转录预热 + 本进程已结算的请求），
	// 防止同一条消息的多行 / 重放帧被重复计入。
	seen    map[string]struct{}
	pending usagePending
	// lastSaved / lastSent 用来去重：状态没变就不写盘、不广播。
	lastSaved string
	lastSent  string
}

// usagePending 是当前流式请求合并后的 usage 字段。
//
// 用指针区分「这个字段出现了」与「字段是 0」：`message_delta` 里出现
// `cache_read_input_tokens: 0` 是要覆盖 `message_start` 的值，不能当成缺省跳过。
type usagePending struct {
	active bool
	// sawDelta 记录这条流里是否收到过 message_delta：正常请求在 message_stop
	// 结算；缺少 message_stop 时只在见过 delta 才兜底结算，避免把「只有 start
	// 估算值」的中断请求当成真实用量。
	sawDelta    bool
	id          string
	input       *int64
	output      *int64
	cacheRead   *int64
	cacheCreate *int64
}

type wireUsage struct {
	Input       *int64 `json:"input_tokens"`
	Output      *int64 `json:"output_tokens"`
	CacheRead   *int64 `json:"cache_read_input_tokens"`
	CacheCreate *int64 `json:"cache_creation_input_tokens"`
}

func (p *usagePending) merge(u *wireUsage) {
	if u == nil {
		return
	}
	if u.Input != nil {
		p.input = u.Input
	}
	if u.Output != nil {
		p.output = u.Output
	}
	if u.CacheRead != nil {
		p.cacheRead = u.CacheRead
	}
	if u.CacheCreate != nil {
		p.cacheCreate = u.CacheCreate
	}
}

func (p *usagePending) hasUsage() bool {
	return p != nil && (p.input != nil || p.output != nil || p.cacheRead != nil || p.cacheCreate != nil)
}

// 取合并后的四格值；缺省的字段按 0 处理（与 CLI 的 usage 语义一致）。
func (p *usagePending) totals() (input, cacheRead, cacheCreate, output int64) {
	if p == nil {
		return 0, 0, 0, 0
	}
	get := func(v *int64) int64 {
		if v == nil {
			return 0
		}
		return *v
	}
	return get(p.input), get(p.cacheRead), get(p.cacheCreate), get(p.output)
}

// observeUsageCLI 喂一条主会话 CLI 原始帧，推进 host 侧用量投影。
// 由 `ObserveCLIFrame` 统一调用（与 decode 统计共用同一个观察入口）。
func (s *Server) observeUsageCLI(sid, cliType string, raw json.RawMessage) {
	if sid == "" || len(raw) == 0 {
		return
	}
	switch cliType {
	case "stream_event":
		// 只关心 usage 相关的三帧；逐 token 的 content_block_delta 是最高频的帧，
		// 先靠子串粗筛挡掉，不做 JSON 解码。
		if bytes.Contains(raw, []byte("content_block_delta")) {
			return
		}
		if !bytes.Contains(raw, []byte("message_start")) &&
			!bytes.Contains(raw, []byte("message_delta")) &&
			!bytes.Contains(raw, []byte("message_stop")) {
			return
		}
		s.observeUsageStreamEvent(sid, raw)
	case "system":
		if bytes.Contains(raw, []byte("compact_boundary")) {
			s.observeUsageCompact(sid, raw)
		}
	case "result":
		s.observeUsageResult(sid, raw)
	}
}

func (s *Server) observeUsageStreamEvent(sid string, raw json.RawMessage) {
	var frame struct {
		ParentToolUseID string `json:"parent_tool_use_id"`
		Event           *struct {
			Type    string `json:"type"`
			Message *struct {
				ID    string     `json:"id"`
				Usage *wireUsage `json:"usage"`
			} `json:"message"`
			Usage *wireUsage `json:"usage"`
		} `json:"event"`
	}
	if json.Unmarshal(raw, &frame) != nil || frame.Event == nil {
		return
	}
	// 子代理的帧不混进主会话（与 decode 统计 / 前端 subagentFrame 同一判据）。
	if frame.ParentToolUseID != "" {
		return
	}
	ev := frame.Event
	switch ev.Type {
	case "message_start":
		tr := s.usageTrackerEnsure(sid)
		s.usageStateMu.Lock()
		tr.pending = usagePending{active: true}
		if ev.Message != nil {
			tr.pending.id = ev.Message.ID
			tr.pending.merge(ev.Message.Usage)
		}
		s.usageStateMu.Unlock()
	case "message_delta":
		tr := s.usageTrackerEnsure(sid)
		s.usageStateMu.Lock()
		if !tr.pending.active {
			// 理论上观察者从进程第一帧起就在看；真遇到半截流也把这一笔记进
			// 待结算（没有 id 时不做去重，但至少不丢用量）。
			tr.pending.active = true
		}
		tr.pending.sawDelta = true
		tr.pending.merge(ev.Usage)
		s.usageStateMu.Unlock()
	case "message_stop":
		tr := s.usageTrackerEnsure(sid)
		s.settlePendingUsage(sid, tr, false)
	}
}

// settlePendingUsage 把当前请求合并后的 usage 结算进投影并落盘/广播。
func (s *Server) settlePendingUsage(sid string, tr *usageTracker, requireDelta bool) {
	s.usageStateMu.Lock()
	p := tr.pending
	if !p.active || !p.hasUsage() || (requireDelta && !p.sawDelta) {
		tr.pending = usagePending{}
		s.usageStateMu.Unlock()
		return
	}
	input, cacheRead, cacheCreate, output := p.totals()
	tr.pending = usagePending{}
	inSide := input + cacheRead + cacheCreate
	if inSide == 0 && output == 0 {
		s.usageStateMu.Unlock()
		return
	}
	if p.id != "" {
		if _, dup := tr.seen[p.id]; dup {
			s.usageStateMu.Unlock()
			return
		}
		tr.seen[p.id] = struct{}{}
	}
	applySettledUsage(&tr.state, input, cacheRead, cacheCreate, output)
	state := tr.state
	s.usageStateMu.Unlock()
	s.publishUsageState(sid, tr, state)
}

// applySettledUsage 把一次已结算请求折进投影。
func applySettledUsage(st *history.UsageState, input, cacheRead, cacheCreate, output int64) {
	inSide := input + cacheRead + cacheCreate
	if inSide > 0 {
		st.ContextTokens = inSide
		st.InputTokens = input
		st.CacheReadTokens = cacheRead
		st.CacheCreationTokens = cacheCreate
		rate := float64(cacheRead) / float64(inSide)
		st.CacheHitRate = &rate
	}
	st.SessionInputTokens += inSide
	st.SessionOutputTokens += output
}

func (s *Server) observeUsageCompact(sid string, raw json.RawMessage) {
	var frame struct {
		Subtype string `json:"subtype"`
		// 实时帧与转录两种写法都认（snake / camel）。
		CompactMetadata *struct {
			PostTokens      *int64 `json:"post_tokens"`
			PostTokensCamel *int64 `json:"postTokens"`
		} `json:"compact_metadata"`
		CompactMetadataCamel *struct {
			PostTokens *int64 `json:"postTokens"`
		} `json:"compactMetadata"`
	}
	if json.Unmarshal(raw, &frame) != nil || frame.Subtype != "compact_boundary" {
		return
	}
	var post int64
	if frame.CompactMetadata != nil {
		if frame.CompactMetadata.PostTokens != nil {
			post = *frame.CompactMetadata.PostTokens
		} else if frame.CompactMetadata.PostTokensCamel != nil {
			post = *frame.CompactMetadata.PostTokensCamel
		}
	} else if frame.CompactMetadataCamel != nil && frame.CompactMetadataCamel.PostTokens != nil {
		post = *frame.CompactMetadataCamel.PostTokens
	}
	if post <= 0 {
		return
	}
	tr := s.usageTrackerEnsure(sid)
	s.usageStateMu.Lock()
	tr.state.ContextTokens = post
	tr.state.InputTokens = 0
	tr.state.CacheReadTokens = 0
	tr.state.CacheCreationTokens = 0
	tr.state.CacheHitRate = nil
	state := tr.state
	s.usageStateMu.Unlock()
	s.publishUsageState(sid, tr, state)
}

func (s *Server) observeUsageResult(sid string, raw json.RawMessage) {
	// 兜底：个别中转/版本可能不发 message_stop，见过 delta 的请求在 result 处收尾
	// （没见过 delta 的只有 start 估算值，宁可丢掉也不拿估算值污染上下文）。
	tr := s.usageTrackerEnsure(sid)
	s.usageStateMu.Lock()
	pending := tr.pending
	s.usageStateMu.Unlock()
	if pending.active && pending.sawDelta {
		s.settlePendingUsage(sid, tr, true)
	}
	var frame struct {
		ModelUsage map[string]struct {
			ContextWindow *int64 `json:"contextWindow"`
		} `json:"modelUsage"`
	}
	if json.Unmarshal(raw, &frame) != nil {
		return
	}
	var window int64
	for _, entry := range frame.ModelUsage {
		if entry.ContextWindow != nil && *entry.ContextWindow > 0 {
			window = *entry.ContextWindow
		}
	}
	if window <= 0 {
		return
	}
	s.usageStateMu.Lock()
	if tr.state.ContextWindow == window {
		s.usageStateMu.Unlock()
		return
	}
	tr.state.ContextWindow = window
	state := tr.state
	s.usageStateMu.Unlock()
	s.publishUsageState(sid, tr, state)
}

// usageTrackerEnsure 取（必要时预热）某条会话的 host 侧用量 tracker。
//
// 预热从整份主转录的 fold 开始（与 DSH 从持久日志重放投影同一条路）：已经落盘的
// 请求先算进会话累计与「已见 message.id」，实时流只补新结算的请求。转录里拿不到
// 窗口（只有 result/modelUsage 有），从对话元数据里已存的 usage 补上。
func (s *Server) usageTrackerEnsure(sid string) *usageTracker {
	s.usageStateMu.Lock()
	if tr := s.usageStates[sid]; tr != nil {
		s.usageStateMu.Unlock()
		return tr
	}
	s.usageStateMu.Unlock()

	var state history.UsageState
	seen := make(map[string]struct{}, 64)
	if s.d.HistoryDir != "" {
		if loaded, ids, err := history.LoadUsageState(s.d.HistoryDir, sid); err == nil {
			if loaded != nil {
				state = *loaded
			}
			if ids != nil {
				seen = ids
			}
		}
	}
	if s.d.Conversations != nil {
		if rec, ok := s.d.Conversations.Get(sid); ok && len(rec.Usage) > 0 {
			var saved history.UsageState
			if json.Unmarshal(rec.Usage, &saved) == nil {
				// 窗口只存在 result / 对话元数据里，转录 fold 没有。
				if state.ContextWindow == 0 {
					state.ContextWindow = saved.ContextWindow
				}
				// 转录缺失 / 还没有 assistant 行（老对话或刚清空）时，退回上次落盘的投影。
				if state.SessionInputTokens == 0 && state.ContextTokens == 0 && saved.SessionInputTokens > 0 {
					state = saved
				}
			}
		}
	}
	// Decode 由 session_stats 单独维护，投影本体不带它（组装下发时再填）。
	state.DecodeMs = 0
	state.DecodeTokens = 0

	tr := &usageTracker{state: state, seen: seen}
	s.usageStateMu.Lock()
	if cur := s.usageStates[sid]; cur != nil {
		s.usageStateMu.Unlock()
		return cur
	}
	if s.usageStates == nil {
		s.usageStates = make(map[string]*usageTracker)
	}
	s.usageStates[sid] = tr
	s.usageStateMu.Unlock()
	return tr
}

// publishUsageState 把变更后的投影落盘并推给所有设备（单行系统事件）。
func (s *Server) publishUsageState(sid string, tr *usageTracker, state history.UsageState) {
	now := time.Now().UnixMilli()
	state.UpdatedAt = now
	state.DecodeMs = 0
	state.DecodeTokens = 0
	s.usageStateMu.Lock()
	if tr != nil {
		tr.state.UpdatedAt = now
	}
	s.usageStateMu.Unlock()
	raw, err := json.Marshal(state)
	if err != nil {
		return
	}
	rawStr := string(raw)
	if rawStr != tr.lastSaved {
		tr.lastSaved = rawStr
		s.saveUsageState(sid, raw)
	}
	payload := state
	if stats := s.sessionStatsOf(sid); stats != nil {
		payload.DecodeMs = stats.DecodeMs
		payload.DecodeTokens = stats.DecodeTokens
	}
	payloadJSON, err := json.Marshal(payload)
	if err != nil {
		return
	}
	if string(payloadJSON) == tr.lastSent {
		return
	}
	tr.lastSent = string(payloadJSON)
	s.BroadcastConversationUsage(sid, &payload)
}

func (s *Server) saveUsageState(sid string, raw []byte) {
	if s.d.Conversations == nil {
		return
	}
	if _, ok := s.d.Conversations.Get(sid); !ok {
		// 首轮结束前记录可能还没落元数据（空对话的约定）：先按历史 / 存活会话收养。
		if _, ok := s.ensureConversation(sid); !ok {
			return
		}
	}
	if err := s.d.Conversations.SetUsage(sid, raw); err != nil {
		s.log.Printf("写入会话用量投影失败（%s）: %v", sid, err)
	}
}

// BroadcastConversationUsage 推一条「某条对话的用量投影变了」，只带 id 与投影。
//
// 与 `conversation.state` / `conversation.title` 同一条系统通道：只改一行，不重扫
// 转录；所有设备（打开着这条的、没打开的）都收到同一份 host 投影。频率是每条
// 已结算请求一次（与 decode 统计的落盘同频），不是逐 token。
func (s *Server) BroadcastConversationUsage(id string, usage *history.UsageState) {
	if s.d.Hub == nil || id == "" || usage == nil {
		return
	}
	data, err := json.Marshal(map[string]any{"id": id, "usage": usage})
	if err != nil {
		return
	}
	s.d.Hub.Broadcast(systemTopic, WireEvent{Kind: "conversation.usage", Data: data})
}

// usageSnapshotForSession 返回某条存活会话当前的用量投影（给 session.snapshot 用）。
func (s *Server) usageSnapshotForSession(id string) *history.UsageState {
	tr := s.usageTrackerEnsure(id)
	s.usageStateMu.Lock()
	state := tr.state
	s.usageStateMu.Unlock()
	state.DecodeMs = 0
	state.DecodeTokens = 0
	if stats := s.sessionStatsOf(id); stats != nil {
		state.DecodeMs = stats.DecodeMs
		state.DecodeTokens = stats.DecodeTokens
	}
	return &state
}

// hostUsageState 组装某条会话对外下发的用量投影。
//
// `fallback` 是转录 fold 刚算出来的投影（transcript 路由有）；内存里的实时 tracker
// 更新（包含当前进程还没落进转录的请求），优先用它。窗口只存在 result / 对话元数据
// 里，从持久化记录补；decode 从 host 的 session_stats 补。
func (s *Server) hostUsageState(id string, fallback *history.UsageState, persisted json.RawMessage) *history.UsageState {
	var state *history.UsageState
	s.usageStateMu.Lock()
	if tr := s.usageStates[id]; tr != nil {
		st := tr.state
		state = &st
	}
	s.usageStateMu.Unlock()
	if state == nil && fallback != nil {
		st := *fallback
		state = &st
	}
	var saved history.UsageState
	hasSaved := len(persisted) > 0 && json.Unmarshal(persisted, &saved) == nil
	if state == nil && hasSaved {
		state = &saved
	}
	if state == nil {
		if stats := s.sessionStatsOf(id); stats != nil {
			state = &history.UsageState{}
		} else {
			return nil
		}
	}
	if state.ContextWindow == 0 && hasSaved {
		state.ContextWindow = saved.ContextWindow
	}
	if state.UpdatedAt == 0 && hasSaved {
		state.UpdatedAt = saved.UpdatedAt
	}
	state.DecodeMs = 0
	state.DecodeTokens = 0
	if stats := s.sessionStatsOf(id); stats != nil {
		state.DecodeMs = stats.DecodeMs
		state.DecodeTokens = stats.DecodeTokens
	}
	return state
}

// usageJSONOfRecord 把对话记录里存的用量投影与 session_stats 合成前端要的 JSON。
func (s *Server) usageJSONOfRecord(usage json.RawMessage, stats *conversation.SessionStats) json.RawMessage {
	var state history.UsageState
	hasUsage := len(usage) > 0 && json.Unmarshal(usage, &state) == nil
	if !hasUsage && stats == nil {
		return nil
	}
	if hasUsage && stats == nil && len(usage) > 0 {
		// 保持老快照里可能存在的额外字段（如旧前端写的 decode）原样可用。
		return usage
	}
	if stats != nil {
		state.DecodeMs = stats.DecodeMs
		state.DecodeTokens = stats.DecodeTokens
	}
	b, err := json.Marshal(state)
	if err != nil {
		return nil
	}
	return b
}

// resetUsageState 在 `/clear` 换 id 或进程关闭时清掉内存态。
func (s *Server) resetUsageState(from, to string) {
	s.usageStateMu.Lock()
	defer s.usageStateMu.Unlock()
	if from != "" {
		delete(s.usageStates, from)
	}
	if to != "" {
		delete(s.usageStates, to)
	}
}

// forgetUsageState 在进程关闭时丢掉内存态（已落盘的投影留在对话记录里；
// 下次同 id 拉起会从转录 fold 重新预热）。
func (s *Server) forgetUsageState(sid string) {
	if sid == "" {
		return
	}
	s.resetUsageState(sid, "")
}
