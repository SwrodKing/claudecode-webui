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
	"errors"
	"fmt"
	"net/http"
	"strings"

	"ccweb/backend/internal/mcp"
	"ccweb/backend/internal/timeline"
)

// TimelineMCPServer 是写进 claude 的 mcpServers 的键名（也是工具名前缀）。
const TimelineMCPServer = "ccweb-timeline"

var timelineAllowedTools = []string{
	"mcp__" + TimelineMCPServer + "__timeline_tree",
	"mcp__" + TimelineMCPServer + "__timeline_tasks",
	"mcp__" + TimelineMCPServer + "__timeline_pull",
	"mcp__" + TimelineMCPServer + "__timeline_read",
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
			"active_tree_id":  "",
		})
		return
	}
	if s.d.Cfg.DataDir == "" {
		writeErr(w, "时间线数据目录未配置", http.StatusServiceUnavailable)
		return
	}
	state, err := timeline.Load(s.d.Cfg.DataDir, s.resolveTimelineKey(id))
	if err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	view := timeline.BuildView(state)
	writeJSON(w, map[string]any{
		"enabled":         true,
		"conversation_id": id,
		"trees":           view.Trees,
		"active_tree_id":  view.ActiveTreeID,
		"updated_at":      view.UpdatedAt,
	})
}
