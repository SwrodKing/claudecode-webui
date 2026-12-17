// 内置 MCP 子进程的工具用量记账辅助。
//
// `ccweb mcp-web` 与 `ccweb mcp-image` 是每个会话一个的独立进程：它们调上游
// API 产生的消耗不在 claude 转录里，所以自己往主进程的用量账本目录追加记录
// （internal/usagestat 的 tools-*.jsonl）。这里只负责拼路径、判断统计开关与
// 把搜索结果里的 usage 折成事件字段；写盘失败只记 stderr，绝不影响工具调用。
package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"ccweb/backend/internal/config"
	"ccweb/backend/internal/search"
	"ccweb/backend/internal/settings"
	"ccweb/backend/internal/usagestat"
)

// toolUsageDir 返回主进程同一个用量账本目录（`CCWEB_DATA_DIR/usage`）。
func toolUsageDir() string {
	return filepath.Join(config.Load(version).DataDir, "usage")
}

// recordToolUsage 在「用量统计」开启时追加一条工具调用记录。
//
// 统计关掉时什么都不写（与扫描循环同一语义：用户关掉统计就不该继续收集）。
// 会话 id 由 manager 注入 claude 子进程、MCP 子进程继承下来；没有就留空。
func recordToolUsage(cur settings.Settings, ev usagestat.ToolEvent) {
	if !cur.UsageStatsEnabled {
		return
	}
	if ev.TS.IsZero() {
		ev.TS = time.Now().UTC()
	}
	if ev.ConversationID == "" {
		ev.ConversationID = strings.TrimSpace(os.Getenv(envConversationID))
	}
	if err := usagestat.AppendToolEvent(toolUsageDir(), ev); err != nil {
		fmt.Fprintf(os.Stderr, "ccweb: 记录工具用量失败: %v\n", err)
	}
}

// searchEndpointKind 区分 DeepSeek 官方默认地址与自建 / 中转网关。
//
// 两者走的是同一套协议，但计费与响应细节可能不同（官方按成功请求计费、通常
// 不返回 usage；中转由网关自己决定）。用量页据此把调用分开显示。
func searchEndpointKind(base string) string {
	norm, err := search.NormalizeBase(base)
	if err == nil && norm == search.DefaultBaseURL {
		return "official"
	}
	return "relay"
}

// applySearchUsage 把搜索 / 抓取响应里的可选 usage 填进事件；没有就保持未上报。
func applySearchUsage(u *search.Usage, ev *usagestat.ToolEvent) {
	if u == nil {
		return
	}
	in, out, total := u.Normalized()
	if in == 0 && out == 0 && total == 0 {
		return
	}
	ev.InputTokens, ev.OutputTokens, ev.TotalTokens = in, out, total
	ev.UsageReported = true
}
