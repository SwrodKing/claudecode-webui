// 把会话的实时流式帧折成「这一轮当前的完整答案」，喂给飞书回答卡片。
//
// 为什么在网关而不是 bot 包：CLI 的 `stream_event` / `assistant` 帧形状是协议
// 知识，网关已经在这里解析同一批帧（usage / decode 统计 / 改动捕获）；bot 包只
// 需要收到「当前全文快照」去做节流与 PATCH。
//
// 口径与 `history.LoadAnswerAfter` 对齐：一轮里多条 assistant 消息的正文按
// `\n\n` 拼接，子代理帧（parent_tool_use_id 非空）与合成的空回复不算。
package gateway

import (
	"bytes"
	"encoding/json"
	"strings"
)

// botStreamTracker 累计一条会话当前这一轮已产出的 assistant 正文。
type botStreamTracker struct {
	// blocks 是已完成的 assistant 消息正文（与转录口径一致，逐条 trim）。
	blocks []string
	// cur 是当前正在流式输出的一条 assistant 消息的正文（来自 text_delta）。
	cur string
	// streaming 表示当前消息见过流式帧：此时 assistant 完整帧是「校正并收尾」
	// 同一条消息，而不是又一条新消息（否则同一段话会拼两遍）。
	streaming bool
}

// observe 喂一条 CLI 原帧。只处理 stream_event / assistant；返回当前快照与是否有变化。
func (t *botStreamTracker) observe(cliType string, raw json.RawMessage) (string, bool) {
	switch cliType {
	case "stream_event":
		// 绝大多数帧是 thinking_delta / input_json_delta：字符串粗筛掉，不解析 JSON。
		if !bytes.Contains(raw, []byte(`"text_delta"`)) && !bytes.Contains(raw, []byte(`"message_start"`)) {
			return "", false
		}
		var frame struct {
			ParentToolUseID string `json:"parent_tool_use_id"`
			Event           *struct {
				Type  string `json:"type"`
				Delta *struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"delta"`
			} `json:"event"`
		}
		if json.Unmarshal(raw, &frame) != nil || frame.Event == nil || frame.ParentToolUseID != "" {
			return "", false
		}
		switch frame.Event.Type {
		case "message_start":
			// 上一条消息没等到 assistant 完整帧就开了下一条：把已流出的正文先落进
			// blocks，别把两条消息拼成一整段。
			if t.streaming {
				if text := strings.TrimSpace(t.cur); text != "" {
					t.blocks = append(t.blocks, text)
				}
				t.cur = ""
			}
			t.streaming = true
			return t.snapshot(), true
		case "content_block_delta":
			if frame.Event.Delta == nil || frame.Event.Delta.Type != "text_delta" {
				return "", false
			}
			if frame.Event.Delta.Text == "" {
				return "", false
			}
			if !t.streaming {
				t.streaming = true
				t.cur = ""
			}
			t.cur += frame.Event.Delta.Text
			return t.snapshot(), true
		}
		return "", false

	case "assistant":
		var frame struct {
			ParentToolUseID    string `json:"parent_tool_use_id"`
			LocalCommandSource string `json:"local_command_source"`
			Message            struct {
				Model   string          `json:"model"`
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(raw, &frame) != nil || frame.ParentToolUseID != "" {
			return "", false
		}
		// 本地斜杠命令的回执（`/goal` 之类）不是模型回答，不进卡片。
		if frame.LocalCommandSource != "" {
			return "", false
		}
		text := botAssistantText(frame.Message.Content)
		if frame.Message.Model == "<synthetic>" && text == "No response requested." {
			return "", false
		}
		if t.streaming {
			// 完整消息是权威版本：流式只到了半截（或中转没转发某些增量）时用它校正。
			if text == "" {
				text = strings.TrimSpace(t.cur)
			}
			t.streaming = false
			t.cur = ""
			if text != "" {
				t.blocks = append(t.blocks, text)
			}
			return t.snapshot(), true
		}
		if text == "" {
			return "", false
		}
		t.blocks = append(t.blocks, text)
		return t.snapshot(), true
	}
	return "", false
}

// snapshot 拼出当前完整答案：已完成的块之间用空行分隔，正在流式的那条接在末尾。
func (t *botStreamTracker) snapshot() string {
	parts := make([]string, 0, len(t.blocks)+1)
	parts = append(parts, t.blocks...)
	if strings.TrimSpace(t.cur) != "" {
		parts = append(parts, t.cur)
	}
	return strings.Join(parts, "\n\n")
}

// botAssistantText 从 assistant 消息的 content 里取正文（与 history.extractText
// 同一口径：多个 text 块用空格连接并 trim；字符串形态直接取）。
func botAssistantText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var str string
	if err := json.Unmarshal(raw, &str); err == nil {
		return strings.TrimSpace(str)
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(raw, &blocks); err != nil {
		return ""
	}
	var sb strings.Builder
	for _, b := range blocks {
		if b.Type != "text" || b.Text == "" {
			continue
		}
		if sb.Len() > 0 {
			sb.WriteByte(' ')
		}
		sb.WriteString(b.Text)
	}
	return strings.TrimSpace(sb.String())
}

// ObserveBotStream 是主循环事件回调里的钩子：把 CLI 流式帧转给机器人回答卡片。
//
// 装配层在 manager 的事件回调里对 `KindCLI` 帧调用（与 ObserveCLIFrame /
// ObserveTurnFrame 并列）。没有挂 supervisor、或这条会话没有待回复的飞书聊天时
// 直接返回，不解析 JSON。
func (s *Server) ObserveBotStream(sid, cliType string, raw json.RawMessage) {
	if s.d.BotsSupervisor == nil || sid == "" || len(raw) == 0 {
		return
	}
	switch cliType {
	case "result":
		s.resetBotStream(sid)
		return
	case "stream_event", "assistant":
	default:
		return
	}
	if !s.d.BotsSupervisor.WantsStream(sid) {
		return
	}
	s.botStreamMu.Lock()
	if s.botStreams == nil {
		s.botStreams = map[string]*botStreamTracker{}
	}
	tr := s.botStreams[sid]
	if tr == nil {
		tr = &botStreamTracker{}
		s.botStreams[sid] = tr
	}
	snapshot, changed := tr.observe(cliType, raw)
	s.botStreamMu.Unlock()
	if changed && strings.TrimSpace(snapshot) != "" {
		s.d.BotsSupervisor.OnSessionStream(sid, snapshot)
	}
}

// resetBotStream 清掉一条会话的流式正文累计（轮末 / 进程关闭 / `/clear`）。
func (s *Server) resetBotStream(sid string) {
	if sid == "" {
		return
	}
	s.botStreamMu.Lock()
	delete(s.botStreams, sid)
	s.botStreamMu.Unlock()
}
