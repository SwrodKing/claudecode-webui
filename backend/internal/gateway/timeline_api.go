// 实验性时间线：用户级 MCP 服务的按需注册 + 只读查询接口。
//
// 真正的任务树状态与工具实现在 internal/timeline 与 `ccweb mcp-timeline` 子命令里。
// 这一层只负责两件事：
//   - 设置里开启「时间线」时把 `ccweb-timeline` 注册成用户级 MCP 服务，关闭时摘掉；
//   - GET /api/timeline 把某条对话的任务树视图交给右侧栏 / 输入框进度条。
//
// 默认关闭：没开启时既没有 MCP 服务，也没有右侧栏入口，现有会话行为完全不变。
package gateway

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/mcp"
	"ccweb/backend/internal/project"
	"ccweb/backend/internal/timeline"
)

// TimelineMCPServer 是写进 claude 的 mcpServers 的键名（也是工具名前缀）。
const TimelineMCPServer = "ccweb-timeline"

var timelineAllowedTools = []string{
	"mcp__" + TimelineMCPServer + "__timeline_tree",
	"mcp__" + TimelineMCPServer + "__timeline_tasks",
	"mcp__" + TimelineMCPServer + "__timeline_pull",
	"mcp__" + TimelineMCPServer + "__timeline_read",
	"mcp__" + TimelineMCPServer + "__timeline_reply",
}

// timelineDeniedTools 是开启时间线后要挡掉的内置任务清单工具。
//
// 两套任务清单并存会让模型在 Todo 与时间线之间摇摆，也在会话里多出一份
// TaskPanel；时间线的定位就是取代 Todo（对齐 DSH 的「替代待办清单」）。
var timelineDeniedTools = []string{
	"TodoWrite",
	"TodoRead",
	"TaskCreate",
	"TaskGet",
	"TaskList",
	"TaskUpdate",
}

// TimelineToolRules 返回时间线服务注册后该预放行/禁用的工具名。
func TimelineToolRules() (allow, deny []string) {
	return append([]string(nil), timelineAllowedTools...), append([]string(nil), timelineDeniedTools...)
}

// EnsureTimelineMCP 按当前设置同步时间线 MCP 服务（幂等）。
//
// 关闭时把用户级配置与停用暂存里的条目一起摘掉；开启时写入 `ccweb mcp-timeline`。
// 与其它内置服务同一语义：用户在 MCP 页「停用」时保持停用，不被这里重新启用。
func (s *Server) EnsureTimelineMCP() error {
	if s.d.Mcp == nil || s.d.Settings == nil {
		return nil
	}
	if !s.d.Settings.Get().TimelineEnabled {
		if _, err := s.d.Mcp.Find("", mcp.ScopeUser, TimelineMCPServer); err == nil {
			if err := s.d.Mcp.Delete("", mcp.ScopeUser, TimelineMCPServer); err != nil && !errors.Is(err, mcp.ErrNotFound) {
				return fmt.Errorf("清理内置时间线服务: %w", err)
			}
		}
		return nil
	}
	exe := selfPath()
	if exe == "" {
		return errors.New("无法确定 ccweb 可执行文件路径")
	}
	env := map[string]string{"CCWEB_DATA_DIR": s.d.Cfg.DataDir}
	if s.d.Cfg.ConversationsFile != "" {
		env["CCWEB_CONVERSATIONS_FILE"] = s.d.Cfg.ConversationsFile
	}
	if s.d.Cfg.SettingsFile != "" {
		env["CCWEB_SETTINGS_FILE"] = s.d.Cfg.SettingsFile
	}
	want := mcp.Server{
		Name:    TimelineMCPServer,
		Scope:   mcp.ScopeUser,
		Type:    mcp.TypeStdio,
		Command: exe,
		Args:    []string{"mcp-timeline"},
		Env:     env,
		// 延迟加载只把裸名字发给模型，它认不出 timeline_tasks 是任务树工具。
		AlwaysLoad: true,
	}
	if cur, err := s.d.Mcp.Find("", mcp.ScopeUser, TimelineMCPServer); err == nil {
		if cur.Type == want.Type && cur.Command == want.Command &&
			sameStrings(cur.Args, want.Args) && sameEnv(cur.Env, want.Env) && cur.AlwaysLoad {
			return nil
		}
	}
	_, err := s.d.Mcp.Save("", want)
	return err
}

// TimelineEnabled 报告时间线功能当前是否开启（设置未装配时按关闭处理）。
func (s *Server) TimelineEnabled() bool {
	return s.d.Settings != nil && s.d.Settings.Get().TimelineEnabled
}

// timelineActive 报告时间线此刻是否**真正生效**：设置开启，且内置 MCP 服务
// 没有被用户在 MCP 页停用（停用后会话拿不到 timeline 工具、会回退到原生
// Todo/Tasks，前端也必须跟着回退任务面板）。
func (s *Server) timelineActive() bool {
	if !s.TimelineEnabled() || s.d.Mcp == nil {
		return false
	}
	payload, err := s.d.Mcp.List("")
	if err != nil {
		return false
	}
	for _, srv := range payload.User {
		if srv.Scope == mcp.ScopeUser && srv.Name == TimelineMCPServer && !srv.Disabled {
			return true
		}
	}
	return false
}

// MigrateTimeline 在 `/clear` 换会话 id 时迁移时间线数据文件。
func (s *Server) MigrateTimeline(from, to string) {
	if s.d.Cfg.DataDir == "" {
		return
	}
	if err := timeline.Migrate(s.d.Cfg.DataDir, from, to); err != nil {
		s.log.Printf("迁移时间线数据失败（%s → %s）: %v", from, to, err)
	}
}

// resolveTimelineKey 顺着 /clear 留下的 superseded_by 链找到当前 id。
func (s *Server) resolveTimelineKey(id string) string {
	if s.d.Conversations == nil {
		return id
	}
	for i := 0; i < 8; i++ {
		rec, ok := s.d.Conversations.Get(id)
		if !ok || rec.SupersededBy == "" || rec.SupersededBy == id {
			return id
		}
		id = rec.SupersededBy
	}
	return id
}

// handleGetTimeline 返回某条对话的任务树视图。
func (s *Server) handleGetTimeline(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("conversation"))
	if id == "" {
		writeErr(w, "缺少 conversation", http.StatusBadRequest)
		return
	}
	if !s.TimelineEnabled() {
		writeJSON(w, map[string]any{
			"enabled":         false,
			"conversation_id": id,
			"trees":           []timeline.TreeView{},
			"annotations":     []timeline.Annotation{},
			"reports":         []timeline.IntervalReport{},
			"active_tree_id":  "",
		})
		return
	}
	if s.d.Cfg.DataDir == "" {
		writeErr(w, "时间线数据目录未配置", http.StatusServiceUnavailable)
		return
	}
	key := s.resolveTimelineKey(id)
	state, err := timeline.Load(s.d.Cfg.DataDir, key)
	if err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	reports, _ := timeline.LoadReports(s.d.Cfg.DataDir, key)
	view := timeline.BuildView(state)
	writeJSON(w, map[string]any{
		"enabled":         true,
		"conversation_id": id,
		"trees":           view.Trees,
		"annotations":     view.Annotations,
		"reports":         timeline.ReportsView(reports),
		"reports_enabled": s.d.Settings != nil && s.d.Settings.Get().TimelineReportsEnabled,
		"last_report_end": reports.LastReportEnd,
		"last_error":      reports.LastError,
		"active_tree_id":  view.ActiveTreeID,
		"updated_at":      view.UpdatedAt,
	})
}

// BroadcastTimelineChanged 推一条「这条对话的时间线变了」，让各端重拉视图。
func (s *Server) BroadcastTimelineChanged(id string) {
	if s.d.Hub == nil || id == "" {
		return
	}
	s.d.Hub.Broadcast(id, WireEvent{Kind: "timeline.changed", SID: id})
}

// deliverTimelinePrompt 把用户讨论 / 暂停继续请求作为一条用户消息投进对应对话。
// 进程不在时按对话自己的模型 / 权限 / 模式恢复或新建，再做与网页发消息相同的
// 回显与时间记账。
func (s *Server) deliverTimelinePrompt(id, text string) error {
	if s.d.Manager == nil {
		return errors.New("会话管理未启用")
	}
	rec, ok := s.ensureConversation(id)
	if !ok {
		return errors.New("对话不存在")
	}
	if rec.Cwd == "" {
		return errors.New("这条对话没有工作目录")
	}
	cwd, err := project.Validate(rec.Cwd)
	if err != nil {
		return err
	}
	if err := s.ensureCwdAuthorizedReal(cwd); err != nil {
		return err
	}
	if _, ok := s.d.Manager.Get(id); !ok {
		permMode := s.conversationPermissionMode(id, "")
		ref := s.conversationModelRef(id, manager.ModelRef{})
		mode := s.conversationMode(id, rec.Mode)
		if s.hasTranscript(id) {
			if _, err := s.d.Manager.ResumeWithModel(id, cwd, ref, permMode, mode); err != nil {
				return err
			}
		} else {
			if _, err := s.d.Manager.StartFreshWithModel(id, cwd, ref, permMode, mode); err != nil {
				return err
			}
		}
	}
	sess, ok := s.d.Manager.Get(id)
	if !ok {
		return errors.New("会话启动后不可用")
	}
	s.NoteTurnStart(sess.CurrentID(), sess.Cwd)
	var promptID string
	interjected := sess.State() == session.StateBusy
	if interjected {
		promptID, err = sess.PromptInterjectID(text, nil)
	} else {
		promptID, err = sess.PromptID(text)
	}
	if err != nil {
		return err
	}
	s.broadcastPromptEchoText(sess, text, promptID, nil, interjected)
	if info, ok := s.conversationInfo(id); ok {
		s.touchConversation(info)
	}
	s.noteConversationMessage(id, time.Now())
	return nil
}

func timelineAnnotationTargetLabel(view timeline.View, target timeline.AnnotationTarget) string {
	if target.Kind == "report" {
		return "报告 " + target.Report
	}
	for _, tree := range view.Trees {
		if tree.ID != target.Tree {
			continue
		}
		if target.Kind == "task" {
			for _, task := range tree.Tasks {
				if task.ID == target.Task {
					return fmt.Sprintf("任务「%s」（%s）· 计划「%s」（%s）", task.Title, task.ID, tree.Title, tree.ID)
				}
			}
			return fmt.Sprintf("任务 %s · 计划「%s」（%s）", target.Task, tree.Title, tree.ID)
		}
		return fmt.Sprintf("计划「%s」（%s）", tree.Title, tree.ID)
	}
	return target.Tree
}

func timelineAnnotationPrompt(ann timeline.Annotation, view timeline.View) string {
	label := timelineAnnotationTargetLabel(view, ann.Target)
	lines := []string{
		"时间线 · 用户留言",
		"目标：" + label,
		"回复引用：" + ann.ID,
	}
	if ann.Control != nil {
		action := "暂停"
		if ann.Control.Action == "resume" {
			action = "继续"
		}
		lines = append(lines, "请求："+action)
	}
	lines = append(lines,
		"内容："+ann.Text,
		"请在安全节点处理这条用户留言：需要修改任务树时用 timeline_tasks（暂停/继续要改到对应叶子状态），处理完用 timeline_reply 保存结果或阻碍说明。",
	)
	return strings.Join(lines, "\n")
}

func (s *Server) handleTimelinePriority(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Conversation string  `json:"conversation"`
		Tree         string  `json:"tree"`
		Task         string  `json:"task"`
		Priority     *string `json:"priority"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	id := strings.TrimSpace(req.Conversation)
	if id == "" {
		writeErr(w, "缺少 conversation", http.StatusBadRequest)
		return
	}
	if !s.timelineActive() {
		writeErr(w, "时间线功能未启用", http.StatusServiceUnavailable)
		return
	}
	now := time.Now().UnixMilli()
	updated, err := timeline.Update(s.d.Cfg.DataDir, s.resolveTimelineKey(id), func(state *timeline.State) error {
		_, err := timeline.SetPriority(state, req.Tree, req.Task, req.Priority, now)
		return err
	})
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	s.BroadcastTimelineChanged(id)
	view := timeline.BuildView(updated)
	writeJSON(w, map[string]any{
		"enabled":         true,
		"conversation_id": id,
		"trees":           view.Trees,
		"annotations":     view.Annotations,
		"active_tree_id":  view.ActiveTreeID,
		"updated_at":      view.UpdatedAt,
	})
}

func (s *Server) handleTimelineAnnotate(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Conversation string                    `json:"conversation"`
		ID           string                    `json:"id"`
		Target       timeline.AnnotationTarget `json:"target"`
		Text         string                    `json:"text"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	id := strings.TrimSpace(req.Conversation)
	if id == "" {
		writeErr(w, "缺少 conversation", http.StatusBadRequest)
		return
	}
	if !s.timelineActive() {
		writeErr(w, "时间线功能未启用", http.StatusServiceUnavailable)
		return
	}
	noteID := strings.TrimSpace(req.ID)
	if noteID == "" {
		generated, err := timeline.NewID("note")
		if err != nil {
			writeErr(w, err.Error(), http.StatusInternalServerError)
			return
		}
		noteID = generated
	}
	now := time.Now().UnixMilli()
	var saved *timeline.Annotation
	var view timeline.View
	updated, err := timeline.Update(s.d.Cfg.DataDir, s.resolveTimelineKey(id), func(state *timeline.State) error {
		ann, err := timeline.AppendAnnotation(state, noteID, req.Target, req.Text, nil, now)
		if err != nil {
			return err
		}
		saved = ann
		view = timeline.BuildView(*state)
		return nil
	})
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	notified := true
	if err := s.deliverTimelinePrompt(id, timelineAnnotationPrompt(*saved, view)); err != nil {
		notified = false
		s.log.Printf("投递时间线讨论到对话 %s 失败: %v", id, err)
	}
	s.BroadcastTimelineChanged(id)
	writeJSON(w, map[string]any{
		"annotation":     saved,
		"notified":       notified,
		"enabled":        true,
		"trees":          timeline.BuildView(updated).Trees,
		"active_tree_id": updated.ActiveTreeID,
	})
}

func defaultControlText(action string) string {
	if action == "resume" {
		return "继续所选范围内的任务，保留进度。先检查阻塞依赖，再将可执行叶任务设为进行中。"
	}
	return "请在安全节点暂停此范围内进行中或待开始的任务，并记录原因。保留已保存的进度和现有阻塞状态。如果还有用户要求的其他工作，请继续处理，否则结束本轮。"
}

func (s *Server) handleTimelineControl(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Conversation string                    `json:"conversation"`
		ID           string                    `json:"id"`
		Target       timeline.AnnotationTarget `json:"target"`
		Action       string                    `json:"action"`
		Text         string                    `json:"text"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	id := strings.TrimSpace(req.Conversation)
	if id == "" {
		writeErr(w, "缺少 conversation", http.StatusBadRequest)
		return
	}
	if !s.timelineActive() {
		writeErr(w, "时间线功能未启用", http.StatusServiceUnavailable)
		return
	}
	action := strings.TrimSpace(req.Action)
	if action != "pause" && action != "resume" {
		writeErr(w, "action 必须是 pause 或 resume", http.StatusBadRequest)
		return
	}
	text := strings.TrimSpace(req.Text)
	if text == "" {
		text = defaultControlText(action)
	}
	noteID := strings.TrimSpace(req.ID)
	if noteID == "" {
		generated, err := timeline.NewID("note")
		if err != nil {
			writeErr(w, err.Error(), http.StatusInternalServerError)
			return
		}
		noteID = generated
	}
	now := time.Now().UnixMilli()
	control := &timeline.ControlState{Action: action, Delivery: "sending"}
	var saved *timeline.Annotation
	var view timeline.View
	updated, err := timeline.Update(s.d.Cfg.DataDir, s.resolveTimelineKey(id), func(state *timeline.State) error {
		ann, err := timeline.AppendAnnotation(state, noteID, req.Target, text, control, now)
		if err != nil {
			return err
		}
		saved = ann
		view = timeline.BuildView(*state)
		return nil
	})
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	notified := true
	if err := s.deliverTimelinePrompt(id, timelineAnnotationPrompt(*saved, view)); err != nil {
		notified = false
		s.log.Printf("投递时间线工作请求到对话 %s 失败: %v", id, err)
	}
	delivery := "accepted"
	if !notified {
		delivery = "unknown"
	}
	updated, err = timeline.Update(s.d.Cfg.DataDir, s.resolveTimelineKey(id), func(state *timeline.State) error {
		return timeline.SetAnnotationDelivery(state, saved.ID, delivery, time.Now().UnixMilli())
	})
	if err != nil {
		s.log.Printf("记录时间线请求投递状态失败: %v", err)
	}
	s.BroadcastTimelineChanged(id)
	writeJSON(w, map[string]any{
		"annotation":     saved,
		"notified":       notified,
		"enabled":        true,
		"trees":          timeline.BuildView(updated).Trees,
		"active_tree_id": updated.ActiveTreeID,
	})
}
