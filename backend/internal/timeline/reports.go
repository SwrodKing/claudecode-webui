package timeline

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"ccweb/backend/internal/atomicfile"
)

const (
	// ReportHistoryMs 是界面 / 存储保留的报告时间窗口（7 天，与 DSH 一致）。
	ReportHistoryMs = int64(7 * 24 * time.Hour / time.Millisecond)
	// MaxReports 是单个对话保留的报告条数上限。
	MaxReports = 2000
	// DefaultReportIntervalMs 是第 0 层报告的周期（15 分钟）。
	DefaultReportIntervalMs = int64(15 * time.Minute / time.Millisecond)
	// DefaultReportRollupFactors 是更高层的周期倍率（15m → 1h → 4h）。
	DefaultReportRollupFactor1 = 4
	DefaultReportRollupFactor2 = 4
)

// ReportSummary 是报告的结构化摘要（与 DSH 的 progress / uncertainties / userActions 对应）。
type ReportSummary struct {
	Progress      []string `json:"progress"`
	Uncertainties []string `json:"uncertainties"`
	UserActions   []string `json:"user_actions"`
}

// IntervalReport 是一份间隔报告（level 0 为原始报告，更高层为汇总）。
type IntervalReport struct {
	ID        string        `json:"id"`
	Level     int           `json:"level"`
	Start     int64         `json:"start"`
	End       int64         `json:"end"`
	CreatedAt int64         `json:"created_at,omitempty"`
	Policy    string        `json:"policy,omitempty"`
	Children  []string      `json:"children,omitempty"`
	Source    string        `json:"source"` // model | no-activity | error?
	ToolCount int           `json:"tool_count,omitempty"`
	Covered   int           `json:"covered,omitempty"`
	Summary   ReportSummary `json:"summary"`
}

// ReportActivity 是主进程观察到的工作活动（跨重启保留最小状态）。
type ReportActivity struct {
	Start          int64 `json:"start,omitempty"`
	LastActivityAt int64 `json:"last_activity_at,omitempty"`
	ToolCount      int   `json:"tool_count,omitempty"`
	CoveredTool    int   `json:"covered_tool,omitempty"`
}

// ReportState 是单个对话的报告存储（独立文件，避免任务树更新重写报告历史）。
type ReportState struct {
	Version       int              `json:"version"`
	Reports       []IntervalReport `json:"reports,omitempty"`
	LastReportEnd int64            `json:"last_report_end,omitempty"`
	Activity      ReportActivity   `json:"activity,omitempty"`
	Policy        string           `json:"policy,omitempty"`
	LastError     string           `json:"last_error,omitempty"`
	RetryAt       int64            `json:"retry_at,omitempty"`
}

// ReportFilePath 返回某个对话的报告文件路径。
func ReportFilePath(dataDir, key string) string {
	return filepath.Join(Dir(dataDir), FileKey(key)+".reports.json")
}

func loadReportsUnlocked(dataDir, key string) (ReportState, error) {
	path := ReportFilePath(dataDir, key)
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return ReportState{Version: 1, Reports: []IntervalReport{}}, nil
	}
	if err != nil {
		return ReportState{}, fmt.Errorf("timeline: 读取报告 %s: %w", path, err)
	}
	var state ReportState
	if err := json.Unmarshal(b, &state); err != nil {
		return ReportState{}, fmt.Errorf("timeline: 解析报告 %s: %w", path, err)
	}
	state.Version = 1
	if state.Reports == nil {
		state.Reports = []IntervalReport{}
	}
	return state, nil
}

func saveReportsUnlocked(dataDir, key string, state ReportState) error {
	state.Version = 1
	if state.Reports == nil {
		state.Reports = []IntervalReport{}
	}
	if err := atomicfile.WriteJSON(ReportFilePath(dataDir, key), state, atomicfile.Options{
		MkdirPerm: 0o700,
		Perm:      0o600,
		Prefix:    ".timeline-report-",
	}); err != nil {
		return fmt.Errorf("timeline: 写报告: %w", err)
	}
	return nil
}

// LoadReports 读取一个对话的报告状态；不存在时返回空状态。
func LoadReports(dataDir, key string) (ReportState, error) {
	return loadReportsUnlocked(dataDir, key)
}

// UpdateReports 在跨进程锁下读取 → 修改 → 原子写回报告状态。
func UpdateReports(dataDir, key string, fn func(*ReportState) error) (ReportState, error) {
	var updated ReportState
	err := withLock(dataDir, key, func() error {
		state, err := loadReportsUnlocked(dataDir, key)
		if err != nil {
			return err
		}
		if err := fn(&state); err != nil {
			return err
		}
		if err := saveReportsUnlocked(dataDir, key, state); err != nil {
			return err
		}
		updated = state
		return nil
	})
	if err != nil {
		return ReportState{}, err
	}
	return updated, nil
}

// SaveReports 原子写入报告状态（测试 / 导入用）。
func SaveReports(dataDir, key string, state ReportState) error {
	return withLock(dataDir, key, func() error { return saveReportsUnlocked(dataDir, key, state) })
}

// AppendReport 追加一份报告并按 7 天 / 条数上限裁剪。
func AppendReport(state *ReportState, report IntervalReport) error {
	if strings.TrimSpace(report.ID) == "" {
		return errors.New("报告缺少 id")
	}
	if report.End < report.Start {
		return errors.New("报告结束时间早于开始时间")
	}
	if report.Source == "" {
		report.Source = "model"
	}
	for _, existing := range state.Reports {
		if existing.ID == report.ID {
			return errors.New("报告 id 已存在")
		}
	}
	state.Reports = append(state.Reports, report)
	newestEnd := int64(0)
	for _, r := range state.Reports {
		if r.End > newestEnd {
			newestEnd = r.End
		}
	}
	cutoff := newestEnd - ReportHistoryMs
	kept := state.Reports[:0]
	for _, r := range state.Reports {
		if r.End < cutoff {
			continue
		}
		kept = append(kept, r)
	}
	if len(kept) > MaxReports {
		kept = kept[len(kept)-MaxReports:]
	}
	state.Reports = kept
	if report.Level == 0 && report.End > state.LastReportEnd {
		state.LastReportEnd = report.End
	}
	return nil
}

// ReportPeriods 返回固定层级周期（15m / 1h / 4h）。
func ReportPeriods() []int64 {
	base := DefaultReportIntervalMs
	return []int64{base, base * DefaultReportRollupFactor1, base * DefaultReportRollupFactor1 * DefaultReportRollupFactor2}
}

// ReportPolicy 返回固定周期的稳定标识（保存于报告里，便于以后改周期时识别旧报告）。
func ReportPolicy() string {
	return fmt.Sprintf("%d,%d,%d", DefaultReportIntervalMs, DefaultReportRollupFactor1, DefaultReportRollupFactor2)
}

const (
	summaryLineLimit    = 320
	summaryCompactLimit = 160
	summaryProgressMin  = 1
	summaryProgressMax  = 4
	summaryOtherMax     = 2
)

func validateSummaryLine(value string) error {
	line := strings.TrimSpace(value)
	if line == "" {
		return errors.New("摘要条目不能为空")
	}
	if strings.ContainsAny(line, "\n\r") || strings.Contains(line, "`") {
		return errors.New("摘要条目必须是单行纯文本，不能包含换行或反引号")
	}
	limit := summaryLineLimit
	zhCount := 0
	for _, r := range line {
		if (r >= 0x4E00 && r <= 0x9FFF) || (r >= 0x3040 && r <= 0x30FF) {
			zhCount++
		}
	}
	if zhCount*2 >= len([]rune(line)) {
		limit = summaryCompactLimit
	}
	if len([]rune(line)) > limit {
		return fmt.Errorf("摘要条目最多 %d 个字符", limit)
	}
	return nil
}

// ParseReportSummary 解析并校验报告模型返回的严格 JSON。
func ParseReportSummary(text string) (ReportSummary, error) {
	raw := strings.TrimSpace(text)
	if strings.HasPrefix(raw, "```") {
		lines := strings.Split(raw, "\n")
		if len(lines) >= 2 && strings.HasPrefix(strings.TrimSpace(lines[0]), "```") {
			lines = lines[1:]
			if strings.HasPrefix(strings.TrimSpace(lines[len(lines)-1]), "```") {
				lines = lines[:len(lines)-1]
			}
			raw = strings.TrimSpace(strings.Join(lines, "\n"))
		}
	}
	var decoded struct {
		Progress      []string `json:"progress"`
		Uncertainties []string `json:"uncertainties"`
		UserActions   []string `json:"user_actions"`
	}
	if err := json.Unmarshal([]byte(raw), &decoded); err != nil {
		return ReportSummary{}, fmt.Errorf("报告不是合法 JSON: %w", err)
	}
	if len(decoded.Progress) < summaryProgressMin || len(decoded.Progress) > summaryProgressMax {
		return ReportSummary{}, fmt.Errorf("progress 必须包含 %d–%d 条", summaryProgressMin, summaryProgressMax)
	}
	if len(decoded.Uncertainties) > summaryOtherMax {
		return ReportSummary{}, fmt.Errorf("uncertainties 最多 %d 条", summaryOtherMax)
	}
	if len(decoded.UserActions) > summaryOtherMax {
		return ReportSummary{}, fmt.Errorf("user_actions 最多 %d 条", summaryOtherMax)
	}
	summary := ReportSummary{
		Progress:      make([]string, 0, len(decoded.Progress)),
		Uncertainties: make([]string, 0, len(decoded.Uncertainties)),
		UserActions:   make([]string, 0, len(decoded.UserActions)),
	}
	for _, item := range decoded.Progress {
		if err := validateSummaryLine(item); err != nil {
			return ReportSummary{}, fmt.Errorf("progress: %w", err)
		}
		summary.Progress = append(summary.Progress, strings.TrimSpace(item))
	}
	for _, item := range decoded.Uncertainties {
		if err := validateSummaryLine(item); err != nil {
			return ReportSummary{}, fmt.Errorf("uncertainties: %w", err)
		}
		summary.Uncertainties = append(summary.Uncertainties, strings.TrimSpace(item))
	}
	for _, item := range decoded.UserActions {
		if err := validateSummaryLine(item); err != nil {
			return ReportSummary{}, fmt.Errorf("user_actions: %w", err)
		}
		summary.UserActions = append(summary.UserActions, strings.TrimSpace(item))
	}
	return summary, nil
}

// ReportsView 是 GET /api/timeline 里交给前端的报告列表（按时间倒序）。
func ReportsView(state ReportState) []IntervalReport {
	out := make([]IntervalReport, len(state.Reports))
	copy(out, state.Reports)
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return out
}
