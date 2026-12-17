package gateway

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"ccweb/backend/internal/settings"
	"ccweb/backend/internal/usagestat"
)

// 用量页的接口：只读查询 + 开关。**没有实时记账**——权威数据来自定时扫描转录
// （见 internal/usagestat 的文件头），所以这里没有「上报一条用量」的入口。
//
// 区间一律由前端给绝对时刻（`from` / `to`，RFC3339 或 unix 秒）。后端**不做时区
// 推断**：用户要的「今日」是浏览器所在时区的自然日，只有前端知道那是哪两个时刻。
// 这也让「自定义时间」与预设区间走同一条路径，不用两套代码。

// handleUsage 返回区间内的用量聚合。
//
// 查询参数：
//   - from / to：RFC3339 或 unix 秒。缺省是最近 24 小时。
//   - group：hour（默认）只看总量，或 model 按模型分组。
func (s *Server) handleUsage(w http.ResponseWriter, r *http.Request) {
	store := s.d.Usage
	if store == nil {
		writeErr(w, "用量统计未启用", http.StatusServiceUnavailable)
		return
	}
	q := r.URL.Query()
	now := time.Now()
	from, okFrom := parseUsageTime(q.Get("from"))
	to, okTo := parseUsageTime(q.Get("to"))
	if !okFrom {
		from = now.Add(-24 * time.Hour)
	}
	if !okTo {
		to = now
	}
	if !to.After(from) {
		writeErr(w, "时间区间无效：to 必须晚于 from", http.StatusBadRequest)
		return
	}
	// 区间上限 400 天：再多也不可能有点（账本按小时存，一天最多 24 桶），
	// 但「传 1970 到现在」会让查询去列几万个日文件，那是一个无意义的昂贵请求。
	if to.Sub(from) > 400*24*time.Hour {
		writeErr(w, "时间区间过长（最多 400 天）", http.StatusBadRequest)
		return
	}

	opts := usagestat.RangeOptions{From: from, To: to}
	models := store.SumByModel(opts)
	buckets := store.Query(opts)

	// 总量由桶直接求和，不从 models 再算一遍：两者是同一份数据，
	// 但桶是「事实」，models 是它的一次投影。
	var total usagestat.Usage
	for _, b := range buckets {
		total.Add(b.Usage)
	}

	group := strings.TrimSpace(q.Get("group"))
	payload := usagePayload{
		From:    from.UTC().Format(time.RFC3339),
		To:      to.UTC().Format(time.RFC3339),
		Enabled: store.Enabled(),
		Total:   total,
		Models:  models,
		// Tools 是内置 MCP 工具自己调上游 API 的调用统计（与上方对话 token 分开，
		// 不混进 total / models）。
		Tools: store.ToolUsage(opts),
		// Earliest 是账本里最早的一天：界面据此把「全部」区间的左端落在有数据的地方，
		// 而不是 1970。
		Earliest:  store.EarliestDay(),
		ScannedAt: s.usageScannedAt(),
	}
	if group == "hour" {
		payload.Hours = buckets
	}
	writeJSON(w, payload)
}

// usageScanStatus 是「最近一次扫描」的状态，给界面的「上次统计」一行用。
type usageScanStatus struct {
	// At 是最近一次扫描完成的时刻（零值 = 还没扫过）。
	At time.Time `json:"at,omitzero"`
	// Files / Messages 是那次扫描的规模。
	Files    int `json:"files"`
	Messages int `json:"messages"`
	// Running 表示此刻正在扫（首次全扫要几秒）。
	Running bool `json:"running"`
	// Error 是那次扫描的失败原因（成功时为空）。
	Error string `json:"error,omitempty"`
}

func (s *Server) usageScannedAt() usageScanStatus {
	s.usageMu.Lock()
	defer s.usageMu.Unlock()
	return s.usageStatus
}

// usagePayload 是 `GET /api/usage` 的响应。
type usagePayload struct {
	From    string `json:"from"`
	To      string `json:"to"`
	Enabled bool   `json:"enabled"`
	// Total 是区间合计（不分模型）。
	Total usagestat.Usage `json:"total"`
	// Models 是按模型的合计，降序。
	Models []usagestat.ModelTotals `json:"models"`
	// Tools 是内置 MCP 工具的上游调用统计（搜索 / 抓取 / 生图），与对话 token 分开。
	Tools usagestat.ToolUsage `json:"tools"`
	// Hours 只在 group=hour 时给出（前端画柱状图/折线用）。
	Hours []usagestat.HourBucket `json:"hours,omitempty"`
	// Earliest 是账本里最早的一天（`20060102`），空表示还没有数据。
	Earliest string `json:"earliest,omitempty"`
	// ScannedAt 是最近一次扫描的状态。
	ScannedAt usageScanStatus `json:"scan"`
}

// handleUsageSettings 读/写「启用统计」。走设置还是独立接口？
//
// 独立接口：它是 usagestat 自己的运行期开关（决定要不要扫描），而不是 claude
// 子进程的配置。塞进 /api/settings 会让「保存设置」这条路径多一次「改了开关要不要
// 立刻扫一轮」的分支，而那条路径已经背着 TCP 监听、密钥等一堆副作用了。
func (s *Server) handleUsageSettings(w http.ResponseWriter, r *http.Request) {
	store := s.d.Usage
	if store == nil {
		writeErr(w, "用量统计未启用", http.StatusServiceUnavailable)
		return
	}
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, usageSettingsPayload{
			Enabled:       store.Enabled(),
			TrackingSince: formatOptionalTime(store.TrackingSince()),
			Scan:          s.usageScannedAt(),
			Dir:           store.Dir(),
		})
	case http.MethodPost:
		var body struct {
			Enabled *bool `json:"enabled"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&body); err != nil {
			writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
			return
		}
		if body.Enabled == nil {
			writeErr(w, "缺少 enabled", http.StatusBadRequest)
			return
		}
		// **必须同时写 settings.json**：开关是「服务端持久化、所有设备共享」的配置，
		// 而 usagestat.Store 只在进程启动时从 settings 读一次初值。只改 store 的话，
		// 用户点「开启统计」→ 界面立刻有数 → 重启之后又变回关闭，且没有任何提示
		// （实测踩过：`/api/usage/settings` 报 enabled=false，而账本里数据还在）。
		//
		// 走 applySettings（而不是直接 Settings.Apply）是为了复用它的广播：
		// 别的设备上开着设置页时也要跟着变。applySettings 内部会再调一次
		// store.SetEnabled——两次调用是幂等的（SetEnabled 只是写一个字段 + 落 meta）。
		if _, err := s.applySettings(settings.Patch{UsageStatsEnabled: body.Enabled}); err != nil {
			writeErr(w, err.Error(), http.StatusInternalServerError)
			return
		}
		// 刚打开就立刻扫一轮（后台）：否则用户要等到下一个定时周期才看到数，
		// 而那一轮在界面上什么都不会发生，看着就像没生效。
		if *body.Enabled {
			s.ScanUsageAsync()
		}
		writeJSON(w, usageSettingsPayload{
			Enabled:       store.Enabled(),
			TrackingSince: formatOptionalTime(store.TrackingSince()),
			Scan:          s.usageScannedAt(),
			Dir:           store.Dir(),
		})
	default:
		writeErr(w, "方法不允许", http.StatusMethodNotAllowed)
	}
}

// handleUsageRescan 立刻扫一轮（用户手动点「立即统计」）。
func (s *Server) handleUsageRescan(w http.ResponseWriter, r *http.Request) {
	store := s.d.Usage
	if store == nil {
		writeErr(w, "用量统计未启用", http.StatusServiceUnavailable)
		return
	}
	s.ScanUsageAsync()
	writeJSON(w, s.usageScannedAt())
}

type usageSettingsPayload struct {
	Enabled bool `json:"enabled"`
	// TrackingSince 是第一次启用统计的时刻（空串 = 还没启用过）。
	TrackingSince string          `json:"tracking_since,omitempty"`
	Scan          usageScanStatus `json:"scan"`
	// Dir 是账本目录，方便用户在 NAS 上备份/清理。
	Dir string `json:"dir,omitempty"`
}

func formatOptionalTime(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339)
}

// parseUsageTime 接受 RFC3339 或 unix 秒；空串返回 (零值, false)。
func parseUsageTime(raw string) (time.Time, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}, false
	}
	if t, err := time.Parse(time.RFC3339, raw); err == nil {
		return t, true
	}
	if n, err := strconv.ParseInt(raw, 10, 64); err == nil {
		// 13 位当毫秒（JS 的 Date.now()），10 位当秒。
		if n > 1e12 {
			return time.UnixMilli(n), true
		}
		return time.Unix(n, 0), true
	}
	return time.Time{}, false
}
