package usagestat

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"time"
)

// 工具用量账本：内置 MCP 子进程（`ccweb mcp-web` / `ccweb mcp-image`）自己调上游
// API 的调用记录。
//
// # 为什么单独记、不混进对话用量
//
// 对话用量（day-*.json）只认转录里的 `assistant.message.usage`，按 message.id
// 去重，删掉账本可以从转录重建。MCP 子进程调搜索 / 生图接口产生的消耗不在转录里，
// 而且计费单位不同（搜索按次、生图可能按 token / 张，模型也与对话模型不同）。
// 混进同一个 bucket 会打乱模型明细、缓存命中率与「转录是权威来源」这个前提；
// 所以这里单独写一份只追加的 JSONL，用量页把它作为独立分区展示。
//
// # 落盘布局
//
//	<dir>/tools-YYYYMM.jsonl    每行一个 ToolEvent（UTC 月份分文件）
//
// 文件由多个常驻会话的 MCP 子进程并发追加：每次只做一次 O_APPEND 的单行 write
// （一行不到 1KB，Linux 上普通文件的 O_APPEND 写不会交错）。主进程查询时逐行读、
// 跳过坏行；查询失败不会影响对话用量的统计页。

// ToolEvent 是一次成功的上游工具调用。
type ToolEvent struct {
	// TS 是调用完成时刻（UTC）。按它归入月份文件与查询区间。
	TS time.Time `json:"ts"`
	// Tool 是工具名：web_search / web_fetch / generate_image / edit_image。
	Tool string `json:"tool"`
	// Source 是实际生效的路径：deepseek / free / direct / provider。
	Source string `json:"source"`
	// Endpoint 只对 DeepSeek 搜索那一路有意义：official（官方默认地址）或 relay（自建 / 中转）。
	Endpoint string `json:"endpoint,omitempty"`
	// Model / Provider 用于生图（搜索为空）。
	Model    string `json:"model,omitempty"`
	Provider string `json:"provider,omitempty"`
	// ConversationID 是调用发生时所在的对话（来自 CCWEB_CONVERSATION_ID），只用于
	// 以后按对话拆分；当前用量页只做全局汇总。
	ConversationID string `json:"conversation_id,omitempty"`
	// Calls 是调用次数（通常为 1；聚合口径按它累加）。
	Calls int `json:"calls,omitempty"`
	// Images 是成功生成 / 编辑的图片张数。
	Images int `json:"images,omitempty"`
	// InputTokens / OutputTokens / TotalTokens 只在上游响应真的返回 usage 时填写。
	// 搜索官方 API 按次计费、通常不返回；部分中转与生图模型会返回。
	InputTokens  int64 `json:"input_tokens,omitempty"`
	OutputTokens int64 `json:"output_tokens,omitempty"`
	TotalTokens  int64 `json:"total_tokens,omitempty"`
	// UsageReported 表示这条记录带有上游上报的 token 数（全 0 时也视为未上报）。
	UsageReported bool `json:"usage_reported,omitempty"`
}

// toolLineLimit 是单行上限：ToolEvent 只有十几个字段，64KB 足够且能挡住被写坏的
// 超大行（与转录扫描同一套 scanLines 行为）。
const toolLineLimit = 64 << 10

// AppendToolEvent 往账本追加一条工具调用记录（幂等性不保证：调用一次写一行）。
//
// 目录不存在时创建；失败只返回错误，由调用方决定是否记录日志——绝不能因为
// 统计写盘失败让工具调用本身失败。
func AppendToolEvent(dir string, ev ToolEvent) error {
	if dir == "" {
		return errors.New("usagestat: 目录为空")
	}
	if ev.Tool == "" {
		return errors.New("usagestat: 工具名为空")
	}
	if ev.TS.IsZero() {
		ev.TS = time.Now().UTC()
	} else {
		ev.TS = ev.TS.UTC()
	}
	if ev.Calls <= 0 {
		ev.Calls = 1
	}
	if ev.TotalTokens == 0 && (ev.InputTokens > 0 || ev.OutputTokens > 0) {
		ev.TotalTokens = ev.InputTokens + ev.OutputTokens
	}
	if ev.InputTokens > 0 || ev.OutputTokens > 0 || ev.TotalTokens > 0 {
		ev.UsageReported = true
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("usagestat: 建目录 %s: %w", dir, err)
	}
	b, err := json.Marshal(ev)
	if err != nil {
		return fmt.Errorf("usagestat: 序列化工具用量: %w", err)
	}
	b = append(b, '\n')
	path := filepath.Join(dir, toolFileName(ev.TS))
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("usagestat: 打开工具账本 %s: %w", path, err)
	}
	if _, err := f.Write(b); err != nil {
		_ = f.Close()
		return fmt.Errorf("usagestat: 写工具账本 %s: %w", path, err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("usagestat: 关闭工具账本 %s: %w", path, err)
	}
	return nil
}

func toolFileName(ts time.Time) string {
	return "tools-" + ts.UTC().Format("200601") + ".jsonl"
}

// ToolGroup 是一组工具调用（同工具 / 来源 / 端点 / 模型 / 提供商）的合计。
type ToolGroup struct {
	Tool         string `json:"tool"`
	Source       string `json:"source"`
	Endpoint     string `json:"endpoint,omitempty"`
	Model        string `json:"model,omitempty"`
	Provider     string `json:"provider,omitempty"`
	Calls        int64  `json:"calls"`
	Images       int64  `json:"images,omitempty"`
	InputTokens  int64  `json:"input_tokens,omitempty"`
	OutputTokens int64  `json:"output_tokens,omitempty"`
	TotalTokens  int64  `json:"total_tokens,omitempty"`
	// UsageCalls 是其中带上游 usage 的调用次数：0 且 Calls>0 时界面显示「上游未上报」。
	UsageCalls int64 `json:"usage_calls,omitempty"`
}

// ToolUsage 是区间内工具调用的合计与分组明细。
type ToolUsage struct {
	Calls        int64       `json:"calls"`
	Images       int64       `json:"images,omitempty"`
	InputTokens  int64       `json:"input_tokens,omitempty"`
	OutputTokens int64       `json:"output_tokens,omitempty"`
	TotalTokens  int64       `json:"total_tokens,omitempty"`
	UsageCalls   int64       `json:"usage_calls,omitempty"`
	Groups       []ToolGroup `json:"groups,omitempty"`
}

// QueryToolUsage 汇总区间内的工具调用记录。
//
// 读取覆盖区间 UTC 月份的所有 tools-*.jsonl；缺失文件与坏行都跳过（账本只是统计，
// 不能因为一行写坏让整个用量页报错）。区间按事件时间戳过滤，两端都含。
func QueryToolUsage(dir string, opts RangeOptions) ToolUsage {
	var out ToolUsage
	if dir == "" || !opts.To.After(opts.From) {
		return out
	}
	type key struct {
		tool, source, endpoint, model, provider string
	}
	agg := map[key]ToolGroup{}
	for _, month := range toolMonths(opts.From, opts.To) {
		path := filepath.Join(dir, "tools-"+month+".jsonl")
		f, err := os.Open(path)
		if err != nil {
			continue
		}
		_ = scanLines(f, toolLineLimit, func(line []byte) bool {
			var ev ToolEvent
			if json.Unmarshal(line, &ev) != nil || ev.Tool == "" || ev.TS.IsZero() {
				return true
			}
			if ev.TS.Before(opts.From) || ev.TS.After(opts.To) {
				return true
			}
			calls := int64(ev.Calls)
			if calls <= 0 {
				calls = 1
			}
			k := key{ev.Tool, ev.Source, ev.Endpoint, ev.Model, ev.Provider}
			g := agg[k]
			if g.Tool == "" {
				g = ToolGroup{
					Tool: ev.Tool, Source: ev.Source, Endpoint: ev.Endpoint,
					Model: ev.Model, Provider: ev.Provider,
				}
			}
			g.Calls += calls
			g.Images += int64(ev.Images)
			g.InputTokens += ev.InputTokens
			g.OutputTokens += ev.OutputTokens
			g.TotalTokens += ev.TotalTokens
			if ev.UsageReported || ev.InputTokens > 0 || ev.OutputTokens > 0 || ev.TotalTokens > 0 {
				g.UsageCalls += calls
			}
			agg[k] = g
			return true
		})
		_ = f.Close()
	}
	if len(agg) == 0 {
		return out
	}
	out.Groups = make([]ToolGroup, 0, len(agg))
	for _, g := range agg {
		out.Groups = append(out.Groups, g)
		out.Calls += g.Calls
		out.Images += g.Images
		out.InputTokens += g.InputTokens
		out.OutputTokens += g.OutputTokens
		out.TotalTokens += g.TotalTokens
		out.UsageCalls += g.UsageCalls
	}
	sort.Slice(out.Groups, func(i, j int) bool {
		a, b := out.Groups[i], out.Groups[j]
		if a.Tool != b.Tool {
			return a.Tool < b.Tool
		}
		if a.Source != b.Source {
			return a.Source < b.Source
		}
		if a.Endpoint != b.Endpoint {
			return a.Endpoint < b.Endpoint
		}
		if a.Model != b.Model {
			return a.Model < b.Model
		}
		return a.Provider < b.Provider
	})
	return out
}

// ToolUsage 汇总账本目录里区间内的工具调用。
func (s *Store) ToolUsage(opts RangeOptions) ToolUsage {
	return QueryToolUsage(s.dir, opts)
}

func toolMonths(from, to time.Time) []string {
	f, t := from.UTC(), to.UTC()
	start := time.Date(f.Year(), f.Month(), 1, 0, 0, 0, 0, time.UTC)
	end := time.Date(t.Year(), t.Month(), 1, 0, 0, 0, 0, time.UTC)
	var out []string
	for m := start; !m.After(end); m = m.AddDate(0, 1, 0) {
		out = append(out, m.Format("200601"))
	}
	return out
}
