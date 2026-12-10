package history

import (
	"bytes"
	"encoding/json"
)

// 会话累计用量：与回放窗口无关的「整份」投影。
//
// 为什么要有它：回放是**分页**的（默认只回最近 8 轮），而「这条对话一共花了多少
// token」必须覆盖整份转录。前端 `usageFromTranscript` 只能看到它拿到的那一页，
// 拿它当会话累计会让总用量掉到零头（实测一条真实对话：整份 105.3M，8 轮窗口
// 30.6M）。DSH 的做法是把这类「整份统计」做成 host 侧投影（`sessionStats` /
// `turnOutline`），随快照整值下发、与客户端分了多少页无关——这里对齐它：
// 由后端在**已经要读一遍整份 jsonl** 的时候顺带累积，前端只消费结果。
//
// 口径与前端 `usage.usageFromTranscript` 严格一致（否则同一个对话在两处会给出
// 两个数）：
//   - 只数 `assistant` 行的 `message.usage`；
//   - 按 `message.id` 去重——CLI 按内容块一行一行落盘，同一条消息写多行、每行都带
//     整条 message 的 usage（实测 546 条 assistant 行只有 327 个 id）；
//   - 输入侧 = input + cache_creation + cache_read（这就是「消耗」，不是上下文占用）。
type usageFold struct {
	seen   map[string]struct{}
	input  int64
	output int64
	// last 是最后一条带 usage 的 assistant 的输入侧，用来给「上下文占用」兜底
	// （前端那一页里通常有，但整份给一份更省事）。
	lastInput int64
}

func newUsageFold() *usageFold {
	return &usageFold{seen: make(map[string]struct{}, 256)}
}

// observe 喂一行原始 jsonl。非 assistant / 无 usage 的行直接跳过。
//
// 先用两个子串粗筛再解码：绝大多数行是 user / attachment，整行 JSON 解码不便宜
// （与 subagentTotalTokens 同一个理由）。
func (u *usageFold) observe(line []byte) {
	if !bytes.Contains(line, []byte(`"assistant"`)) || !bytes.Contains(line, []byte(`"usage"`)) {
		return
	}
	var rec struct {
		Type    string `json:"type"`
		Message struct {
			ID    string `json:"id"`
			Usage *struct {
				Input       int64 `json:"input_tokens"`
				CacheCreate int64 `json:"cache_creation_input_tokens"`
				CacheRead   int64 `json:"cache_read_input_tokens"`
				Output      int64 `json:"output_tokens"`
			} `json:"usage"`
		} `json:"message"`
	}
	if json.Unmarshal(line, &rec) != nil || rec.Type != "assistant" || rec.Message.Usage == nil {
		return
	}
	if id := rec.Message.ID; id != "" {
		if _, dup := u.seen[id]; dup {
			return
		}
		u.seen[id] = struct{}{}
	}
	v := rec.Message.Usage
	in := v.Input + v.CacheCreate + v.CacheRead
	u.input += in
	u.output += v.Output
	u.lastInput = in
}

// result 把累积值折成下发给前端的形状。
//
// 一次请求都没有时返回 nil：让前端走「没有这个字段」的老路（不显示累计），
// 而不是显示一个 0。
func (u *usageFold) result() *SessionUsage {
	if u == nil || len(u.seen) == 0 {
		return nil
	}
	return &SessionUsage{
		InputTokens:  u.input,
		OutputTokens: u.output,
		LastInput:    u.lastInput,
	}
}

// SessionUsage 是一条对话**整份**转录的累计用量（与回放窗口无关）。
//
// 只放原始数字，不放派生指标（百分比、tok/s）：那些取决于窗口大小与耗时，
// 前端本来就会自己算，抄一份到这里只会多一处会漂移的副本。
type SessionUsage struct {
	// InputTokens 是整份转录里所有请求的输入侧之和（含缓存读写）。
	InputTokens int64 `json:"input_tokens"`
	// OutputTokens 是整份转录里所有请求的输出之和。
	OutputTokens int64 `json:"output_tokens"`
	// LastInput 是最后一条 assistant 的输入侧——「最近一次请求的上下文有多大」。
	LastInput int64 `json:"last_input,omitempty"`
}
