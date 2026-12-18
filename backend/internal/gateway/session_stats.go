// Host 侧会话 decode 统计（对齐 DSH 的 `sessionStats` 投影）。
//
// DSH 的底栏速度来自 host 折叠的整会话投影 `decodeTokens ÷ decodeMs`，那份投影
// 随投影缓存持久化、也能从带 chunk 时间戳的持久日志重算，所以重启 / 换设备之后
// 还是同一个数。claude 的转录里**没有**首字时间（只有 `api-request` → `assistant`
// 的墙钟耗时，含着首字延迟），所以这里从实时 `stream_event` 帧上量每请求的
// 「首 token → message_delta」，把增量累进 `conversations.json` 的 `session_stats`。
//
// 口径只在 host 这一份（与 `usage_state.go` 看同一批帧；前端已不再自己算用量）：
//   - 分母只算 decode：第一个非空增量（text / thinking / partial_json）→ message_delta；
//   - 中转没转发 thinking_delta（usage 里带 thinking_tokens、首增量却不是 thinking）
//     时退回 message_start，宁可偏低不虚高；
//   - 算出来超过 `maxGenerationTPS`（上游把整段回复合并下发）的样本不记；
//   - 同一次请求可能连发多条 message_delta（output 是累计值）：替换本次请求的
//     贡献，不累加；
//   - 子代理的帧（`parent_tool_use_id` 非空）不混进主会话统计。

package gateway

import (
	"bytes"
	"encoding/json"
	"time"

	"ccweb/backend/internal/conversation"
)

// maxGenerationTPS 是真模型速度的上限（与前端 MAX_GENERATION_TPS 同值）。
const maxGenerationTPS = 1000

// decodeTracker 跟踪**一次会话进程**的整会话 decode 累计。
//
// total 是本进程量到的总量（含当前请求的贡献），flushed 是已经写进对话元数据的
// 部分；每次量到新样本就把 `total - flushed` 的差值落盘——不能等 result 才写，
// 否则回合运行中刷新页面时 `session_stats` 还是空的，底栏速度又消失了（DSH 的
// 投影缓存同样是写回式地随事件推进，不是只在回合末更新）。
type decodeTracker struct {
	startedAt time.Time
	firstAt   time.Time
	firstKind string
	// curMs/curTokens 是当前这次请求的贡献（已包含在 total 里）。同一次请求连发
	// 多条 message_delta 时替换它，而不是累加。
	curMs, curTokens int64
	// totalMs/totalTokens 是本进程累计（含 cur）；flushed* 是已经落盘的部分。
	totalMs, totalTokens     int64
	flushedMs, flushedTokens int64
}

// usageFields 是 stream_event usage 里与 decode 计时有关的字段。
type usageFields struct {
	OutputTokens  int64 `json:"output_tokens"`
	OutputDetails *struct {
		ThinkingTokens int64 `json:"thinking_tokens"`
	} `json:"output_tokens_details"`
}

func (u *usageFields) thinkingTokens() int64 {
	if u == nil || u.OutputDetails == nil || u.OutputDetails.ThinkingTokens <= 0 {
		return 0
	}
	return u.OutputDetails.ThinkingTokens
}

// ObserveCLIFrame 喂一条 claude CLI 原始帧，累计 host 侧 decode 统计。
//
// 装配层在 manager 的事件回调里对 `KindCLI` 事件调用它；`at` 传帧到达时刻
// （测试可注入假时钟）。只处理 `stream_event` 与 `result`，别的协议 type 直接返回。
func (s *Server) ObserveCLIFrame(sid, cliType string, raw json.RawMessage, at time.Time) {
	if sid == "" || len(raw) == 0 {
		return
	}
	// 用量投影（对齐 DSH）：只在已结算的请求 / 压缩边界 / result 窗口上推进，
	// 与下面的 decode 统计共用同一个观察入口。
	s.observeUsageCLI(sid, cliType, raw)
	switch cliType {
	case "result":
		s.endDecodeTurn(sid)
		return
	case "stream_event":
	default:
		return
	}
	// 逐 token 的 content_block_delta 是最高频的帧：已经记到首 token 之后直接跳过，
	// 不做 JSON 解码（绝大多数增量帧都走这里）。
	if bytes.Contains(raw, []byte("content_block_delta")) {
		s.statsMu.Lock()
		tr := s.decodeStats[sid]
		need := tr == nil || tr.firstAt.IsZero()
		s.statsMu.Unlock()
		if !need {
			return
		}
	} else if !bytes.Contains(raw, []byte("message_")) {
		return
	}
	var frame struct {
		ParentToolUseID string `json:"parent_tool_use_id"`
		Event           *struct {
			Type    string `json:"type"`
			Message *struct {
				Usage *usageFields `json:"usage"`
			} `json:"message"`
			Delta *struct {
				Type        string  `json:"type"`
				Text        *string `json:"text"`
				Thinking    *string `json:"thinking"`
				PartialJSON *string `json:"partial_json"`
			} `json:"delta"`
			Usage *usageFields `json:"usage"`
		} `json:"event"`
	}
	if json.Unmarshal(raw, &frame) != nil || frame.Event == nil {
		return
	}
	// 子代理的帧跑在同一进程里、parent_tool_use_id 非空；混进来会把子代理的
	// 输出算成主会话的速度（前端 `subagentFrame` 也是同一判据）。
	if frame.ParentToolUseID != "" {
		return
	}
	ev := frame.Event
	measured := false
	s.statsMu.Lock()
	if s.decodeStats == nil {
		s.decodeStats = make(map[string]*decodeTracker)
	}
	tr := s.decodeStats[sid]
	if tr == nil {
		tr = &decodeTracker{}
		s.decodeStats[sid] = tr
	}
	switch ev.Type {
	case "message_start":
		// 新请求：重置首 token 与「当前请求贡献」。上一请求的贡献已经留在 total
		// 里，不能动。
		tr.startedAt = at
		tr.firstAt = time.Time{}
		tr.firstKind = ""
		tr.curMs, tr.curTokens = 0, 0
	case "content_block_delta":
		if !tr.firstAt.IsZero() || tr.startedAt.IsZero() || ev.Delta == nil {
			s.statsMu.Unlock()
			return
		}
		piece := ""
		switch {
		case ev.Delta.Text != nil:
			piece = *ev.Delta.Text
		case ev.Delta.Thinking != nil:
			piece = *ev.Delta.Thinking
		case ev.Delta.PartialJSON != nil:
			piece = *ev.Delta.PartialJSON
		}
		if piece == "" {
			s.statsMu.Unlock()
			return
		}
		tr.firstAt = at
		if ev.Delta.Type == "thinking_delta" {
			tr.firstKind = "thinking"
		} else {
			tr.firstKind = "text"
		}
	case "message_delta":
		if ev.Usage == nil || ev.Usage.OutputTokens <= 0 || tr.startedAt.IsZero() {
			s.statsMu.Unlock()
			return
		}
		from := tr.firstAt
		// 没转发 thinking_delta 的中转：output 含思考 token，而第一个正文增量落在
		// 思考结束之后，拿它当 decode 起点会虚高好几倍；退回 message_start。
		if ev.Usage.thinkingTokens() > 0 && tr.firstKind != "thinking" {
			from = tr.startedAt
		}
		if from.IsZero() {
			from = tr.startedAt
		}
		ms := at.Sub(from).Milliseconds()
		// 先撤掉本次请求之前那条 delta 记的贡献（累计口径替换，不重复加）。
		tr.totalMs -= tr.curMs
		tr.totalTokens -= tr.curTokens
		tr.curMs, tr.curTokens = 0, 0
		if ms > 0 && float64(ev.Usage.OutputTokens)/(float64(ms)/1000) <= maxGenerationTPS {
			tr.curMs = ms
			tr.curTokens = ev.Usage.OutputTokens
			tr.totalMs += ms
			tr.totalTokens += ev.Usage.OutputTokens
		}
		// 已经落盘的量不能倒退（例如先收到有效 delta、随后一条合并下发的
		// delta 让本次贡献作废）：total 不低于 flushed，后续只补增量。
		if tr.totalMs < tr.flushedMs {
			tr.totalMs = tr.flushedMs
		}
		if tr.totalTokens < tr.flushedTokens {
			tr.totalTokens = tr.flushedTokens
		}
		measured = true
	}
	s.statsMu.Unlock()
	if measured {
		// 每次量到样本就把增量落盘：回合还没结束、用户刷新页面时，
		// `session_stats` 已经包含到目前为止的请求（不再等 result）。
		s.FlushDecodeStats(sid)
	}
}

// FlushDecodeStats 把指定会话还没落盘的 decode 增量写进对话元数据。
//
// 只写 `total - flushed` 的差值，不重置当前请求的计时状态——同一次请求的多条
// `message_delta` 还要用同一个起点重算（真正结束请求的清理在 `endDecodeTurn`）。
// 每次量到样本后会自动调用；result / closed / 测试也可以显式调用。
func (s *Server) FlushDecodeStats(sid string) {
	if sid == "" {
		return
	}
	s.statsMu.Lock()
	tr := s.decodeStats[sid]
	var ms, tokens int64
	if tr != nil {
		ms = tr.totalMs - tr.flushedMs
		tokens = tr.totalTokens - tr.flushedTokens
		if ms < 0 {
			ms = 0
		}
		if tokens < 0 {
			tokens = 0
		}
		tr.flushedMs += ms
		tr.flushedTokens += tokens
	}
	s.statsMu.Unlock()
	if ms <= 0 && tokens <= 0 {
		return
	}
	s.addSessionDecode(sid, ms, tokens)
}

// endDecodeTurn 在 result 帧上收尾：flush 剩余增量并重置当前请求的计时状态。
// total / flushed 保留（它们是整会话累计，跨回合继续累加）。
func (s *Server) endDecodeTurn(sid string) {
	s.FlushDecodeStats(sid)
	s.statsMu.Lock()
	if tr := s.decodeStats[sid]; tr != nil {
		tr.startedAt = time.Time{}
		tr.firstAt = time.Time{}
		tr.firstKind = ""
		tr.curMs, tr.curTokens = 0, 0
	}
	s.statsMu.Unlock()
}

// CloseDecodeStats 在进程关闭时收尾：flush 剩余增量并删掉内存态（会话已不在，
// 下次同 id 拉起时从 0 开始累计增量即可；已落盘的值在对话记录里）。
func (s *Server) CloseDecodeStats(sid string) {
	if sid == "" {
		return
	}
	s.FlushDecodeStats(sid)
	s.statsMu.Lock()
	delete(s.decodeStats, sid)
	s.statsMu.Unlock()
}

// addSessionDecode 把增量累进 conversations.json 的对应记录。
func (s *Server) addSessionDecode(sid string, ms, tokens int64) {
	if s.d.Conversations == nil {
		return
	}
	if _, ok := s.d.Conversations.Get(sid); !ok {
		// 首轮结束前记录可能还没落元数据（空对话的约定）：先按历史 / 存活会话收养。
		if _, ok := s.ensureConversation(sid); !ok {
			return
		}
	}
	if err := s.d.Conversations.AddSessionDecode(sid, ms, tokens); err != nil {
		s.log.Printf("写入会话 decode 统计失败（%s）: %v", sid, err)
	}
}

// resetDecodeStats 在 `/clear` 换了会话 id 时丢掉两边的内存态：新会话的
// 转录与用量从头开始，未落盘的旧增量不该算进新对话（与 `Rekey` 清掉记录里的
// `SessionStats`、前端丢掉 usage 快照同一个口径）。
func (s *Server) resetDecodeStats(from, to string) {
	if from == "" || to == "" || from == to {
		return
	}
	s.statsMu.Lock()
	defer s.statsMu.Unlock()
	delete(s.decodeStats, from)
	delete(s.decodeStats, to)
}

// sessionStatsOf 返回某条对话已落盘的整会话 decode 统计（没有则 nil）。
func (s *Server) sessionStatsOf(id string) *conversation.SessionStats {
	if s.d.Conversations == nil || id == "" {
		return nil
	}
	rec, ok := s.d.Conversations.Get(id)
	if !ok || rec.SessionStats == nil {
		return nil
	}
	cp := *rec.SessionStats
	return &cp
}
