package history

import (
	"bytes"
	"encoding/json"
	"os"
)

// 会话用量投影：与回放窗口无关的「整份」用量状态（对齐 DSH 的 host 侧投影）。
//
// 为什么要有它：回放是**分页**的（默认只回最近 8 轮），而「这条对话一共花了多少
// token」必须覆盖整份转录；上下文占用与最近一次请求的缓存明细也必须来自**已结算**
// 的请求（`assistant` 行的 `message.usage`），不能拿流式 `message_start` 的估算值。
// 由后端在**已经要读一遍整份 jsonl** 的时候顺带累积，前端只消费结果。
//
// 口径（与 DSH 的持久投影一致）：
//   - 只数 `assistant` 行的 `message.usage`；
//   - 按 `message.id` 去重——CLI 按内容块一行一行落盘，同一条消息写多行、每行都带
//     整条 message 的 usage（实测 546 条 assistant 行只有 327 个 id）；
//   - 输入侧 = input + cache_creation + cache_read（这就是「消耗」，不是上下文占用）；
//   - 上下文占用 = 最后一条带 usage 的 assistant 的输入侧；
//   - 字段名用前端 `UsageSnapshot` 的驼峰写法，整份 JSON 直接存进对话元数据 / 下发。
type usageFold struct {
	seen   map[string]struct{}
	input  int64
	output int64
	last   usageTotals
	has    bool
	// compacted 是最近一次压缩后的上下文大小（`compact_boundary` 的 post_tokens）；
	// 压缩之后还没发过新请求时，上下文占用按它报。
	compacted int64
}

// usageTotals 是「最近一次请求」的原始四格 usage。
type usageTotals struct {
	input       int64
	cacheRead   int64
	cacheCreate int64
	output      int64
}

func newUsageFold() *usageFold {
	return &usageFold{seen: make(map[string]struct{}, 256)}
}

// observe 喂一行原始 jsonl。非 assistant / 无 usage 的行直接跳过。
//
// 先用两个子串粗筛再解码：绝大多数行是 user / attachment，整行 JSON 解码不便宜
// （与 subagentTotalTokens 同一个理由）。
func (u *usageFold) observe(line []byte) {
	if bytes.Contains(line, []byte(`"compact_boundary"`)) {
		var rec struct {
			Type    string `json:"type"`
			Subtype string `json:"subtype"`
			Meta    *struct {
				Post      *int64 `json:"post_tokens"`
				PostCamel *int64 `json:"postTokens"`
			} `json:"compact_metadata"`
			MetaCamel *struct {
				PostCamel *int64 `json:"postTokens"`
			} `json:"compactMetadata"`
		}
		if json.Unmarshal(line, &rec) == nil && rec.Type == "system" && rec.Subtype == "compact_boundary" {
			var post int64
			if rec.Meta != nil {
				if rec.Meta.Post != nil {
					post = *rec.Meta.Post
				} else if rec.Meta.PostCamel != nil {
					post = *rec.Meta.PostCamel
				}
			} else if rec.MetaCamel != nil && rec.MetaCamel.PostCamel != nil {
				post = *rec.MetaCamel.PostCamel
			}
			if post > 0 {
				u.compacted = post
			}
		}
		return
	}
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
	totals := usageTotals{
		input:       v.Input,
		cacheRead:   v.CacheRead,
		cacheCreate: v.CacheCreate,
		output:      v.Output,
	}
	u.input += usageInputTotal(totals)
	u.output += totals.output
	u.last = totals
	u.has = true
	u.compacted = 0
}

// usageInputTotal 是输入侧总量（新输入 + 命中缓存 + 新建缓存）。
func usageInputTotal(t usageTotals) int64 {
	return t.input + t.cacheRead + t.cacheCreate
}

// result 把累积值折成下发给前端的形状。
//
// 一次请求都没有时返回 nil：让前端走「没有这个字段」的老路（不显示累计），
// 而不是显示一个 0 的假快照。
func (u *usageFold) result() *UsageState {
	if u == nil || !u.has {
		return nil
	}
	ctx := usageInputTotal(u.last)
	state := &UsageState{
		ContextTokens:       ctx,
		InputTokens:         u.last.input,
		CacheReadTokens:     u.last.cacheRead,
		CacheCreationTokens: u.last.cacheCreate,
		SessionInputTokens:  u.input,
		SessionOutputTokens: u.output,
	}
	if u.compacted > 0 {
		// 压缩之后：按压缩后的实际大小报占用；明细与命中率描述的是压缩前的请求，摘掉。
		state.ContextTokens = u.compacted
		state.InputTokens = 0
		state.CacheReadTokens = 0
		state.CacheCreationTokens = 0
		return state
	}
	if ctx > 0 {
		rate := float64(u.last.cacheRead) / float64(ctx)
		state.CacheHitRate = &rate
	}
	return state
}

// UsageState 是一条对话**整份**转录的用量投影（与回放窗口无关）。
//
// 字段与前端 `lib/usage.UsageSnapshot` 同名同义；`DecodeMs` / `DecodeTokens`
// 来自 host 侧 session_stats（转录里没有首字时间），由网关在组装时填入。
type UsageState struct {
	// ContextTokens 是最近一次已结算请求的输入侧（上下文占用）。
	ContextTokens int64 `json:"contextTokens"`
	// ContextWindow 是当前模型上下文窗口（来自 result.modelUsage；前端可再用设置覆盖）。
	ContextWindow int64 `json:"contextWindow,omitempty"`
	// CacheHitRate 是最近一次请求的缓存命中率（0..1）。
	CacheHitRate *float64 `json:"cacheHitRate,omitempty"`
	// InputTokens / CacheReadTokens / CacheCreationTokens 是最近一次请求的输入侧明细。
	InputTokens         int64 `json:"inputTokens,omitempty"`
	CacheReadTokens     int64 `json:"cacheReadTokens,omitempty"`
	CacheCreationTokens int64 `json:"cacheCreationTokens,omitempty"`
	// SessionInputTokens / SessionOutputTokens 是整份转录的累计消耗。
	SessionInputTokens  int64 `json:"sessionInputTokens,omitempty"`
	SessionOutputTokens int64 `json:"sessionOutputTokens,omitempty"`
	// DecodeMs / DecodeTokens 是 host 侧持久化的整会话生成统计（tok/s 的原料）。
	DecodeMs     int64 `json:"decodeMs,omitempty"`
	DecodeTokens int64 `json:"decodeTokens,omitempty"`
	// UpdatedAt 是这份投影最后一次变更的时刻（unix 毫秒）：前端据此忽略迟到的
	// 旧快照（系统通道推送与 HTTP 快照可能交错到达）。
	UpdatedAt int64 `json:"updatedAt,omitempty"`
}

// LoadUsageState 扫描整份主转录，折出用量投影与已见 message.id 集合。
//
// 网关用它给内存里的实时 tracker 做预热（进程重开 / 掉线后重放）：已经写进转录的
// 请求算过的就不再算一遍，后续实时流只补新请求。转录不存在时返回 ErrTranscriptNotFound。
func LoadUsageState(projectsDir, id string) (*UsageState, map[string]struct{}, error) {
	path, err := TranscriptPath(projectsDir, id)
	if err != nil {
		return nil, nil, err
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	fold := newUsageFold()
	if err := scanLines(f, 8<<20, func(line []byte) bool {
		fold.observe(line)
		return true
	}); err != nil {
		return nil, nil, err
	}
	return fold.result(), fold.seen, nil
}
