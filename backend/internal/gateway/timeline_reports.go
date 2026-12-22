package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/history"
	"ccweb/backend/internal/settings"
	"ccweb/backend/internal/timeline"
)

// 时间线定时报告：主进程观察会话活动，按固定层级（15m / 1h / 4h）在后台调用
// 当前对话的 Anthropic 兼容端点生成结构化报告。
//
// 与 DSH 的差异：ccweb 的对话请求在 claude CLI 里，拿不到主请求前缀；第 0 层
// 报告用「任务树 + 窗口内任务修订 + 转录尾部摘要」构造上下文，高一层只汇总子报告。

const (
	timelineReportTickInterval = time.Minute
	timelineReportMaxContext   = 16000
	timelineReportMaxTokens    = 1024
)

type timelineActivity struct {
	LastActivityAt int64
	FirstSeenAt    int64
	ToolCount      int
	Running        bool
}

var (
	timelineReportNow    = time.Now
	timelineCallMessages = settings.CallMessages
)

// ObserveTimelineEvent 记录会话活动（轮次状态与 assistant 帧里的工具调用）。
// 由 main.go 的会话事件回调调用；只在时间线 & 报告开关都打开时工作。
func (s *Server) ObserveTimelineEvent(sid string, ev session.Event) {
	if sid == "" || s.d.Settings == nil {
		return
	}
	if ev.Kind != session.KindSessionState && ev.Kind != session.KindCLI && ev.Kind != session.KindClosed {
		return
	}
	if ev.Kind == session.KindCLI && ev.CLIType != "assistant" {
		return
	}
	cur := s.d.Settings.Get()
	if !cur.TimelineEnabled || !cur.TimelineReportsEnabled {
		return
	}
	now := timelineReportNow().UnixMilli()
	s.timelineReportMu.Lock()
	defer s.timelineReportMu.Unlock()
	if s.timelineActivity == nil {
		s.timelineActivity = make(map[string]*timelineActivity)
	}
	act := s.timelineActivity[sid]
	if act == nil {
		act = &timelineActivity{FirstSeenAt: now}
		s.timelineActivity[sid] = act
	}
	switch ev.Kind {
	case session.KindClosed:
		act.Running = false
	case session.KindSessionState:
		var payload struct {
			State string `json:"state"`
		}
		if json.Unmarshal(ev.Data, &payload) != nil {
			return
		}
		switch payload.State {
		case session.StateBusy, session.StateStarting:
			act.Running = true
			act.LastActivityAt = now
		case session.StateReady:
			act.Running = false
			act.LastActivityAt = now
		}
	case session.KindCLI:
		if ev.CLIType != "assistant" || len(ev.Data) == 0 {
			return
		}
		var msg struct {
			Message *struct {
				Content []struct {
					Type string `json:"type"`
				} `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(ev.Data, &msg) != nil || msg.Message == nil {
			return
		}
		tools := 0
		for _, block := range msg.Message.Content {
			if block.Type == "tool_use" {
				tools++
			}
		}
		if tools > 0 {
			act.ToolCount += tools
			act.LastActivityAt = now
		}
	}
}

// migrateTimelineActivity 在 `/clear` 换会话 id 时把活动记录与忙标记搬到新 id。
func (s *Server) migrateTimelineActivity(from, to string) {
	if from == "" || to == "" || from == to {
		return
	}
	s.timelineReportMu.Lock()
	defer s.timelineReportMu.Unlock()
	if act, ok := s.timelineActivity[from]; ok {
		if cur, taken := s.timelineActivity[to]; !taken || act.LastActivityAt > cur.LastActivityAt {
			s.timelineActivity[to] = act
		}
		delete(s.timelineActivity, from)
	}
	delete(s.timelineReportBusy, from)
}

// forgetTimelineActivity 在删除对话时清掉活动记录，避免调度器为已删除对话生成报告。
func (s *Server) forgetTimelineActivity(sid string) {
	if sid == "" {
		return
	}
	s.timelineReportMu.Lock()
	defer s.timelineReportMu.Unlock()
	delete(s.timelineActivity, sid)
	delete(s.timelineReportBusy, sid)
}

func (s *Server) timelineReportsOn() bool {
	if s.d.Settings == nil {
		return false
	}
	cur := s.d.Settings.Get()
	return cur.TimelineEnabled && cur.TimelineReportsEnabled
}

// StartTimelineReportLoop 起后台定时扫描循环，直到 ctx 取消。
func (s *Server) StartTimelineReportLoop(ctx context.Context) {
	ticker := time.NewTicker(timelineReportTickInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.TickTimelineReports(ctx)
		}
	}
}

type reportJob struct {
	sid string
	act timelineActivity
}

// TickTimelineReports 检查一轮活跃对话，返回本轮触发报告生成的会话数（测试用）。
func (s *Server) TickTimelineReports(ctx context.Context) int {
	if !s.timelineReportsOn() || s.d.Cfg.DataDir == "" {
		return 0
	}
	s.timelineReportMu.Lock()
	jobs := make([]reportJob, 0, len(s.timelineActivity))
	for sid, act := range s.timelineActivity {
		if s.timelineReportBusy != nil && s.timelineReportBusy[sid] {
			continue
		}
		jobs = append(jobs, reportJob{sid: sid, act: *act})
	}
	s.timelineReportMu.Unlock()
	count := 0
	for _, job := range jobs {
		if s.maybeGenerateReport(ctx, job.sid, job.act) {
			count++
		}
	}
	return count
}

func (s *Server) maybeGenerateReport(ctx context.Context, sid string, act timelineActivity) bool {
	key := s.resolveTimelineKey(sid)
	now := timelineReportNow().UnixMilli()
	periods := timeline.ReportPeriods()
	state, err := timeline.LoadReports(s.d.Cfg.DataDir, key)
	if err != nil {
		s.log.Printf("读取时间线报告失败（%s）: %v", sid, err)
		return false
	}
	if state.RetryAt > now {
		return false
	}
	start := state.LastReportEnd
	if start == 0 {
		start = act.FirstSeenAt
		if start == 0 {
			start = now - periods[0]
		}
	}
	if now-start < periods[0] {
		return false
	}
	if act.LastActivityAt == 0 || act.LastActivityAt < start {
		return false
	}
	if !s.claimReportJob(sid) {
		return false
	}
	defer s.releaseReportJob(sid)

	s.timelineReportMu.Lock()
	if current, ok := s.timelineActivity[sid]; ok {
		act = *current
	}
	s.timelineReportMu.Unlock()

	// 第 0 层：根据任务树 + 窗口内修订 + 转录尾部写报告。
	reportID, err := timeline.NewID("report")
	if err != nil {
		return false
	}
	toolCount := act.ToolCount - state.Activity.CoveredTool
	if toolCount < 0 {
		toolCount = 0
	}
	treeState, err := timeline.Load(s.d.Cfg.DataDir, key)
	if err != nil {
		s.recordReportFailure(sid, key, err)
		return false
	}
	view := timeline.BuildView(treeState)
	preview, _ := history.LoadPreview(s.d.HistoryDir, sid)
	prompt := buildReportPrompt(view, treeState, preview, start, now, toolCount, nil)
	summary, err := s.generateReportSummary(ctx, sid, prompt)
	if err != nil {
		s.recordReportFailure(sid, key, err)
		return false
	}
	report := timeline.IntervalReport{
		ID:        reportID,
		Level:     0,
		Start:     start,
		End:       now,
		CreatedAt: now,
		Policy:    timeline.ReportPolicy(),
		Source:    "model",
		ToolCount: toolCount,
		Covered:   act.ToolCount,
		Summary:   summary,
	}
	updated, err := timeline.UpdateReports(s.d.Cfg.DataDir, key, func(st *timeline.ReportState) error {
		if err := timeline.AppendReport(st, report); err != nil {
			return err
		}
		st.Policy = timeline.ReportPolicy()
		st.Activity.LastActivityAt = act.LastActivityAt
		st.Activity.ToolCount = act.ToolCount
		st.Activity.CoveredTool = act.ToolCount
		if st.Activity.Start == 0 {
			st.Activity.Start = start
		}
		st.LastError = ""
		st.RetryAt = 0
		return nil
	})
	if err != nil {
		s.log.Printf("保存时间线报告失败（%s）: %v", sid, err)
		return false
	}
	s.maybeRollupReports(ctx, sid, key, updated, now)
	s.BroadcastTimelineChanged(sid)
	return true
}

func (s *Server) claimReportJob(sid string) bool {
	s.timelineReportMu.Lock()
	defer s.timelineReportMu.Unlock()
	if s.timelineReportBusy == nil {
		s.timelineReportBusy = make(map[string]bool)
	}
	if s.timelineReportBusy[sid] {
		return false
	}
	s.timelineReportBusy[sid] = true
	return true
}

func (s *Server) releaseReportJob(sid string) {
	s.timelineReportMu.Lock()
	defer s.timelineReportMu.Unlock()
	delete(s.timelineReportBusy, sid)
}

func (s *Server) recordReportFailure(sid, key string, cause error) {
	now := timelineReportNow().UnixMilli()
	_, _ = timeline.UpdateReports(s.d.Cfg.DataDir, key, func(st *timeline.ReportState) error {
		st.LastError = cause.Error()
		st.RetryAt = now + int64(time.Minute/time.Millisecond)
		return nil
	})
	s.log.Printf("生成时间线报告失败（%s）: %v", sid, cause)
	s.BroadcastTimelineChanged(sid)
}

func (s *Server) generateReportSummary(ctx context.Context, sid, prompt string) (timeline.ReportSummary, error) {
	provider, model, ok := s.reportModelFor(sid)
	if !ok {
		return timeline.ReportSummary{}, errors.New("当前对话没有可用的提供商 / 模型")
	}
	cur := s.d.Settings.Get()
	system := reportSystemPrompt(cur.Locale)
	result, err := timelineCallMessages(ctx, provider, model, system, prompt, timelineReportMaxTokens, 120*time.Second)
	if err != nil {
		return timeline.ReportSummary{}, err
	}
	summary, err := timeline.ParseReportSummary(result.Text)
	if err == nil {
		return summary, nil
	}
	repair := fmt.Sprintf("%s\n\n上一次输出不符合格式要求：%v\n请只返回修复后的 JSON，保留原有事实与结果。\n\n原输出（数据）：\n%s", system, err, result.Text)
	repaired, repairErr := timelineCallMessages(ctx, provider, model, system, repair, timelineReportMaxTokens, 120*time.Second)
	if repairErr != nil {
		return timeline.ReportSummary{}, fmt.Errorf("报告格式修复失败: %w", repairErr)
	}
	return timeline.ParseReportSummary(repaired.Text)
}

func reportSystemPrompt(locale string) string {
	language := "用简体中文写作。"
	if strings.HasPrefix(strings.ToLower(locale), "en") {
		language = "Write in English."
	}
	return "你是时间线报告生成器。根据给定记录写一份简洁的进度报告。" + language +
		"只输出严格 JSON，不要 Markdown 代码块或解释：\n" +
		`{"progress":["..."],"uncertainties":["..."],"user_actions":["..."]}` + "\n" +
		"progress 必须 1–4 条，第一条是独立可读的结论，后续可写证据、限制或下一步；" +
		"uncertainties 与 user_actions 各最多 2 条，没有就给空数组。" +
		"每条为单行纯文本，中文/日文最多 160 字符，其他语言最多 320 字符，不含反引号。" +
		"只使用记录支持的事实，不要编造未发生的进展。"
}

func (s *Server) reportModelFor(sid string) (settings.Provider, string, bool) {
	if s.d.Settings == nil {
		return settings.Provider{}, "", false
	}
	cur := s.d.Settings.Get()
	if s.d.Conversations != nil {
		if rec, ok := s.d.Conversations.Get(sid); ok && rec.Model != "" {
			if p, ok := cur.Provider(rec.Provider); ok {
				return p, rec.Model, true
			}
		}
	}
	if p, model, ok := cur.Active(); ok {
		return p, model, true
	}
	return settings.Provider{}, "", false
}

type reportContextTask struct {
	ID        string              `json:"id"`
	Parent    *string             `json:"parent,omitempty"`
	Title     string              `json:"title"`
	Status    timeline.Status     `json:"status"`
	Progress  float64             `json:"progress"`
	Priority  string              `json:"priority,omitempty"`
	Note      string              `json:"note,omitempty"`
	Details   string              `json:"details,omitempty"`
	Revisions []timeline.Revision `json:"revisions,omitempty"`
}

func buildReportPrompt(view timeline.View, state timeline.State, preview history.Preview, start, end int64, toolCount int, children []timeline.IntervalReport) string {
	var b strings.Builder
	fmt.Fprintf(&b, "请写一份时间线报告，覆盖时间段：%s 至 %s（UTC）。\n", time.UnixMilli(start).UTC().Format(time.RFC3339), time.UnixMilli(end).UTC().Format(time.RFC3339))
	if len(children) > 0 {
		b.WriteString("\n这是高层汇总，请合并以下已完成的下层报告，保留不同发现、合并重复结果：\n")
		childJSON, _ := json.Marshal(children)
		b.WriteString(string(childJSON))
		return b.String()
	}
	fmt.Fprintf(&b, "本时段工具调用次数：%d\n", toolCount)
	if preview.User != "" || preview.Assistant != "" {
		b.WriteString("\n最近对话摘录：\n")
		if preview.User != "" {
			b.WriteString("用户：" + preview.User + "\n")
		}
		if preview.Assistant != "" {
			b.WriteString("助手：" + preview.Assistant + "\n")
		}
	}
	if len(view.Trees) > 0 {
		b.WriteString("\n当前任务树：\n")
		var tasks []reportContextTask
		for _, tree := range view.Trees {
			for _, task := range tree.Tasks {
				item := reportContextTask{
					ID:       task.ID,
					Parent:   task.Parent,
					Title:    task.Title,
					Status:   task.Status,
					Progress: task.Progress,
					Priority: task.EffectivePriority,
					Note:     task.Note,
					Details:  task.Details,
				}
				for _, rev := range task.History {
					if rev.At >= start {
						item.Revisions = append(item.Revisions, rev)
					}
				}
				tasks = append(tasks, item)
			}
		}
		data, _ := json.Marshal(map[string]any{
			"active_tree_id": view.ActiveTreeID,
			"trees":          treeTitles(view),
			"tasks":          tasks,
		})
		text := string(data)
		if len(text) > timelineReportMaxContext {
			text = text[:timelineReportMaxContext]
		}
		b.WriteString(text)
		b.WriteString("\n")
	}
	b.WriteString("\n请严格按要求的 JSON 格式输出报告。")
	return b.String()
}

func treeTitles(view timeline.View) []map[string]any {
	out := make([]map[string]any, 0, len(view.Trees))
	for _, tree := range view.Trees {
		out = append(out, map[string]any{"id": tree.ID, "title": tree.Title, "progress": tree.Progress, "status": tree.Status})
	}
	return out
}

func (s *Server) maybeRollupReports(ctx context.Context, sid, key string, state timeline.ReportState, now int64) {
	periods := timeline.ReportPeriods()
	policy := timeline.ReportPolicy()
	for level := 1; level < len(periods); level++ {
		reports := state.Reports
		used := make(map[string]bool)
		for _, report := range reports {
			for _, child := range report.Children {
				used[child] = true
			}
		}
		var children []timeline.IntervalReport
		for _, report := range reports {
			if report.Level == level-1 && report.Policy == policy && !used[report.ID] && report.End <= now {
				children = append(children, report)
			}
		}
		if len(children) == 0 {
			continue
		}
		start := children[0].Start
		lastParentEnd := int64(0)
		for _, report := range reports {
			if report.Level == level && report.Policy == policy && report.End > lastParentEnd {
				lastParentEnd = report.End
			}
		}
		if lastParentEnd > start {
			start = lastParentEnd
		}
		if now-start < periods[level] {
			continue
		}
		var eligible []timeline.IntervalReport
		for _, child := range children {
			if child.Start >= start {
				eligible = append(eligible, child)
			}
		}
		if len(eligible) == 0 {
			continue
		}
		id, err := timeline.NewID("report")
		if err != nil {
			return
		}
		// 高层汇总只发送子报告摘要。
		childSummaries := make([]timeline.IntervalReport, 0, len(eligible))
		for _, child := range eligible {
			childSummaries = append(childSummaries, timeline.IntervalReport{
				ID: child.ID, Level: child.Level, Start: child.Start, End: child.End, Summary: child.Summary,
			})
		}
		prompt := buildReportPrompt(timeline.View{}, timeline.State{}, history.Preview{}, start, now, 0, childSummaries)
		summary, err := s.generateReportSummary(ctx, sid, prompt)
		if err != nil {
			s.recordReportFailure(sid, key, err)
			return
		}
		ids := make([]string, 0, len(eligible))
		end := eligible[0].End
		toolCount := 0
		source := "no-activity"
		for _, child := range eligible {
			ids = append(ids, child.ID)
			if child.End > end {
				end = child.End
			}
			toolCount += child.ToolCount
			if child.Source == "model" {
				source = "model"
			}
		}
		report := timeline.IntervalReport{
			ID:        id,
			Level:     level,
			Start:     eligible[0].Start,
			End:       end,
			CreatedAt: now,
			Policy:    policy,
			Children:  ids,
			Source:    source,
			ToolCount: toolCount,
			Summary:   summary,
		}
		updated, err := timeline.UpdateReports(s.d.Cfg.DataDir, key, func(st *timeline.ReportState) error {
			return timeline.AppendReport(st, report)
		})
		if err != nil {
			s.log.Printf("保存时间线汇总报告失败（%s）: %v", sid, err)
			return
		}
		state = updated
	}
}

// handleGetTimelineReports 返回某条对话的时间线报告列表（最近在前）。
func (s *Server) handleGetTimelineReports(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("conversation"))
	if id == "" {
		writeErr(w, "缺少 conversation", http.StatusBadRequest)
		return
	}
	if !s.TimelineEnabled() {
		writeJSON(w, map[string]any{"enabled": false, "conversation_id": id, "reports": []timeline.IntervalReport{}})
		return
	}
	if s.d.Cfg.DataDir == "" {
		writeErr(w, "时间线数据目录未配置", http.StatusServiceUnavailable)
		return
	}
	state, err := timeline.LoadReports(s.d.Cfg.DataDir, s.resolveTimelineKey(id))
	if err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]any{
		"enabled":         true,
		"conversation_id": id,
		"reports":         timeline.ReportsView(state),
		"last_report_end": state.LastReportEnd,
		"last_error":      state.LastError,
		"reports_enabled": s.d.Settings != nil && s.d.Settings.Get().TimelineReportsEnabled,
	})
}
