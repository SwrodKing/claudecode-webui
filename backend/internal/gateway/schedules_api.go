// 自动化任务：HTTP 接口 + 真正的投递实现。
//
// 调度规则、存储、循环都在 internal/schedule；这一层负责两件只有网关能做的事：
//   - REST：列表 / 创建 / 修改 / 暂停恢复 / 立即执行 / 删除 / 运行记录；
//   - 投递：按任务的 Target 决定投进哪个对话（必要时新建），校验工作区围栏，
//     起会话（已在跑就复用）并把指令写进 stdin。
package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/mcp"
	"ccweb/backend/internal/project"
	"ccweb/backend/internal/schedule"
)

// mcpCcwebServer 是写进 claude 的 mcpServers 的键名。
//
// 这个名字原来叫 `ccweb-schedule`（那时这条服务只有自动化任务的三个工具）。现在它还
// 带着交付文件声明（`present_files`），往后还会有别的通用增强，所以收敛成中性的
// `ccweb`。旧名由 `EnsureCcwebMCP` 在启动时摘掉——留着它会变成一条谁也不知道是什么的
// 僵尸服务，而 claude 每次会话都会去连它。
const mcpCcwebServer = "ccweb"

// ccwebMcpLegacyServer 是改名前的键名。
//
// 迁移只需要「删掉」：内容完全由本应用生成，新名那条下一行就写回去了，没有需要
// 搬迁的用户数据（用户也不能编辑内置服务，见 `isBuiltinMcp`）。
const ccwebMcpLegacyServer = "ccweb-schedule"

// CcwebMCPServer 是对外暴露的服务名（装配层用它判断「ccweb 的内置工具是否已注册」）。
const CcwebMCPServer = mcpCcwebServer

// builtinUserMcpServers 是本应用自己注册、由启动流程维护的用户级 MCP 服务。
//
// 它们的配置由 Ensure*MCP 在每次启动（以及开关变化）时写回，所以「删除」是一件
// 自相矛盾的事：接口上删掉之后模型立刻看不到那些工具，下次启动又被原样写回来。
// 界面不给删除按钮，DELETE /api/mcp 也拒绝（理由见 mcp_api.go）。
//
// 三条都归这里：内置搜索以前是「用户点『注册到 Claude』才写」的，于是同一份配置有了
// 两个入口——MCP 页能删、搜索面板能注册，删完 search_enabled 还是 true、会话规则还放行
// 那两个工具，服务却不存在。现在统一由 EnsureSearchMCP 接管。
var builtinUserMcpServers = map[string]bool{
	mcpCcwebServer:   true,
	BrowserMCPServer: true,
	mcpSearchServer:  true,
	// 内置 Office：与另三条同一档（配置由 EnsureOfficeMCP 维护，界面不给删除），
	// 但它**只在运行时装好后存在**——没装时 EnsureOfficeMCP 会把它摘掉，
	// 所以界面上看不到这一条，直到用户在 MCP 卡里点「下载并启用」。
	OfficeMCPServer: true,
	// 内置生图：由 EnsureImageMCP 按设置里是否选了生图模型决定存在与否
	// （默认停用），界面同样不给删除。
	ImageMCPServer: true,
	// 内置时间线：默认关闭，由 EnsureTimelineMCP 按设置开关注册 / 摘除。
	TimelineMCPServer: true,
	// 内置持久终端：默认关闭，由 EnsureTerminalMCP 按设置开关注册 / 摘除。
	TerminalMCPServer: true,
}

// isBuiltinMcp 报告某条服务是否由 ccweb 自己维护（只有用户级的这几条）。
func isBuiltinMcp(scope, name string) bool {
	return scope == mcp.ScopeUser && builtinUserMcpServers[name]
}

// ccwebAllowedTools 是 `ccweb mcp-ccweb` 暴露的全部模型工具。
//
// 自动化任务三个 + 交付文件声明 + 群聊归档 + 历史会话搜索 + 任务清单（时间线关闭时
// 由 todo_write 替代 CLI 内置任务工具）。**都要预放行**：MCP 工具默认要过
// can_use_tool，每建一条提醒、每交付一次弹一次审批，用户很快就会去切「跳过权限」，
// 那等于把所有工具一起放开。它们的共同点是只写本应用自己的数据（schedules.json）
// 或只读本会话/当前工作区的数据（历史搜索只读转录），都不碰宿主任意文件。
var ccwebAllowedTools = []string{
	"mcp__" + mcpCcwebServer + "__schedule_create",
	"mcp__" + mcpCcwebServer + "__schedule_list",
	"mcp__" + mcpCcwebServer + "__schedule_edit",
	"mcp__" + mcpCcwebServer + "__present_files",
	"mcp__" + mcpCcwebServer + "__group_history",
	"mcp__" + mcpCcwebServer + "__group_file",
	"mcp__" + mcpCcwebServer + "__session_search",
	"mcp__" + mcpCcwebServer + "__session_read",
	"mcp__" + mcpCcwebServer + "__todo_write",
}

// CcwebToolRules 返回注册后该预先放行的工具名。
func CcwebToolRules() []string { return ccwebAllowedTools }

// EnsureCcwebMCP 把 `ccweb mcp-ccweb` 注册成用户级 MCP 服务（幂等），并摘掉旧名那条。
//
// 这样「帮我每天早上 9 点提醒我」「把这张表导成 xlsx」在对话框里都能落地，不用先让
// 用户去设置页点开关。已经是同一份配置时直接跳过，避免每次启动都重写 .claude.json
// （那是 claude 自己的状态文件，写一次就多一次风险）。
func (s *Server) EnsureCcwebMCP() error {
	if s.d.Mcp == nil {
		return nil
	}
	// 旧名先删，且**删不掉就整体失败**：留下旧名那条等于给 claude 多一个连不上的服务
	// （旧子命令 `mcp-schedule` 已经不接受），而新名照常注册的话界面上两条并存、
	// 谁也不知道哪条是真的。这种情况只在配置被外部改坏时出现（符号链接 / 权限），
	// 报错让它进启动日志，比悄悄留下一条僵尸服务好。
	if _, err := s.d.Mcp.Find("", mcp.ScopeUser, ccwebMcpLegacyServer); err == nil {
		if err := s.d.Mcp.Delete("", mcp.ScopeUser, ccwebMcpLegacyServer); err != nil {
			return fmt.Errorf("清理旧服务 %s: %w", ccwebMcpLegacyServer, err)
		}
	}
	exe := selfPath()
	if exe == "" {
		return errors.New("无法确定 ccweb 可执行文件路径")
	}
	env := map[string]string{"CCWEB_DATA_DIR": s.d.Cfg.DataDir}
	if s.d.Cfg.SchedulesFile != "" {
		env["CCWEB_SCHEDULES_FILE"] = s.d.Cfg.SchedulesFile
	}
	want := mcp.Server{
		Name:    mcpCcwebServer,
		Scope:   mcp.ScopeUser,
		Type:    mcp.TypeStdio,
		Command: exe,
		Args:    []string{"mcp-ccweb"},
		Env:     env,
		// 与内置搜索同一处理：延迟加载只把裸名字发给模型，模型认不出这是「建提醒」。
		AlwaysLoad: true,
	}
	if cur, err := s.d.Mcp.Find("", mcp.ScopeUser, mcpCcwebServer); err == nil {
		if cur.Command == want.Command && sameStrings(cur.Args, want.Args) && sameEnv(cur.Env, want.Env) {
			return nil
		}
	}
	_, err := s.d.Mcp.Save("", want)
	return err
}

func sameStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func sameEnv(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if b[k] != v {
			return false
		}
	}
	return true
}

// SetScheduleRunner 接上调度循环（装配层创建后调用）。
//
// runner 只用于「立即执行」：常规投递由它自己的循环驱动，网关不主动 tick。
func (s *Server) SetScheduleRunner(r *schedule.Runner) { s.runner = r }

// scheduleReq 是创建/修改任务的请求体。
type scheduleReq struct {
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Prompt    string          `json:"prompt"`
	Target    schedule.Target `json:"target"`
	Workspace string          `json:"workspace"`
	Rule      schedule.Rule   `json:"rule"`
	// Settings 是逐任务的会话设置（模型 / 推理 / 权限 / 模式）。
	//
	// 指针而不是值：PATCH 时「没带这个字段」与「带了一个空设置」是两件事——
	// 前者是「只改名字」，不该把已存的设置清掉。老前端（或模型的 MCP 路径）
	// 不带它，走的就是「保持原样」。
	Settings          *schedule.TaskSettings `json:"settings,omitempty"`
	ExpectedUpdatedAt string                 `json:"expected_updated_at,omitempty"`
}

func (s *Server) handleListSchedules(w http.ResponseWriter, _ *http.Request) {
	if s.d.Schedules == nil {
		writeErr(w, "自动化任务未启用", http.StatusServiceUnavailable)
		return
	}
	writeJSON(w, map[string]any{
		"tasks": s.d.Schedules.List(),
		"limits": map[string]any{
			"min_gap_seconds": int(schedule.MinDeliveryGap / time.Second),
			"max_deliveries":  schedule.MaxDeliveries,
		},
	})
}

func (s *Server) handleCreateSchedule(w http.ResponseWriter, r *http.Request) {
	if s.d.Schedules == nil {
		writeErr(w, "自动化任务未启用", http.StatusServiceUnavailable)
		return
	}
	var req scheduleReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	task, code, err := s.buildSchedule(req, nil)
	if err != nil {
		writeErr(w, err.Error(), code)
		return
	}
	created, err := s.d.Schedules.Create(task)
	if err != nil {
		// 达到条数上限是「你不能再建了」，不是服务器出错。
		code := http.StatusInternalServerError
		if errors.Is(err, schedule.ErrTooMany) {
			code = http.StatusBadRequest
		}
		writeErr(w, err.Error(), code)
		return
	}
	// 侧栏那一行的「自动化任务」标记是**照 schedules.json 现算**的（见
	// `markConversationOrigins`），所以任何会改动「哪条对话有任务」的写路径都要推
	// 一次列表：不推的话，新建任务之后侧栏里那条对话要等下一次别的刷新才出现标记。
	//
	// 新建时 `Target.ConversationID` 可能还是空的（`new-each` / 首次投递前的
	// `new-reuse`），这时它不改任何一行——但推一次的代价只是一次轻量 GET，而
	// 「有些新建要推、有些不推」这种条件分支正是以后漏推的来源。
	s.BroadcastConversationsChanged()
	writeJSON(w, created)
}

func (s *Server) handleUpdateSchedule(w http.ResponseWriter, r *http.Request) {
	if s.d.Schedules == nil {
		writeErr(w, "自动化任务未启用", http.StatusServiceUnavailable)
		return
	}
	var req scheduleReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	req.ID = strings.TrimSpace(req.ID)
	if req.ID == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	prev, ok := s.d.Schedules.Get(req.ID)
	if !ok {
		writeErr(w, schedule.ErrNotFound.Error(), http.StatusNotFound)
		return
	}
	// 乐观并发：界面上带的是它读到的那一版；对不上说明这条任务在别处改过，
	// 直接覆盖会把对方的修改静默抹掉。
	if req.ExpectedUpdatedAt != "" && !sameInstant(req.ExpectedUpdatedAt, prev.UpdatedAt) {
		writeErr(w, "这条任务已被修改，请刷新后重试", http.StatusConflict)
		return
	}
	updated, code, err := s.buildSchedule(req, &prev)
	if err != nil {
		writeErr(w, err.Error(), code)
		return
	}
	saved, err := s.d.Schedules.Update(req.ID, func(t *schedule.Task) error {
		t.Name = updated.Name
		t.Prompt = updated.Prompt
		t.Target = updated.Target
		t.Workspace = updated.Workspace
		t.Rule = updated.Rule
		t.NextRun = updated.NextRun
		// 设置也必须写回：`buildSchedule` 已经算好整份替换（含「清空」与
		// 「指定对话时清掉设置」），漏了这一行就是接口回 200、任务却继续按
		// 旧权限 / 旧模型跑。
		t.Settings = updated.Settings
		// 改了规则就重新激活：已结束的任务说明旧规则跑完了，新规则要能跑。
		if t.Status == schedule.StatusEnded {
			t.Status = schedule.StatusActive
		}
		if t.Status == schedule.StatusPaused {
			// 暂停中的任务只换规则，不偷偷恢复。
			t.NextRun = updated.NextRun
		}
		t.LastError = ""
		return nil
	})
	if err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	// 可能改了 `Target`：旧对话的标记要撤、新对话的标记要出现，两侧都靠这次重拉。
	s.BroadcastConversationsChanged()
	writeJSON(w, saved)
}

// sameInstant 报告客户端带回的时间戳是否就是这一版（乐观并发用）。
//
// 比解析后的时刻而不是字符串：客户端原样带回来时写法本应一致，但 `Z` 与 `+00:00`、
// 带不带纳秒小数、末尾多个空格都会让字符串比较把「同一版」误判成「改过了」，
// 用户看到的是「请刷新后重试」，而其实什么都没变。
func sameInstant(raw string, at time.Time) bool {
	got, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	return got.Equal(at)
}

func (s *Server) handleDeleteSchedule(w http.ResponseWriter, r *http.Request) {
	if s.d.Schedules == nil {
		writeErr(w, "自动化任务未启用", http.StatusServiceUnavailable)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	if _, err := s.d.Schedules.Delete(id); err != nil {
		writeErr(w, err.Error(), http.StatusNotFound)
		return
	}
	// 任务没了，它钉着的那条对话（以及 `Deliveries` 里那几条）的「自动化任务」标记
	// 要跟着消失——标记是现算的，只有重拉列表才会反映出来。
	s.BroadcastConversationsChanged()
	writeJSON(w, map[string]any{"ok": true})
}

// handleScheduleAction 处理暂停 / 恢复 / 立即执行。
func (s *Server) handleScheduleAction(w http.ResponseWriter, r *http.Request) {
	if s.d.Schedules == nil {
		writeErr(w, "自动化任务未启用", http.StatusServiceUnavailable)
		return
	}
	var req struct {
		ID     string `json:"id"`
		Action string `json:"action"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	if _, ok := s.d.Schedules.Get(req.ID); !ok {
		writeErr(w, schedule.ErrNotFound.Error(), http.StatusNotFound)
		return
	}
	switch req.Action {
	case "pause":
		t, err := s.d.Schedules.Update(req.ID, func(t *schedule.Task) error {
			t.Status = schedule.StatusPaused
			return nil
		})
		if err != nil {
			writeErr(w, err.Error(), http.StatusInternalServerError)
			return
		}
		writeJSON(w, t)
	case "resume":
		var noFuture bool
		t, err := s.d.Schedules.Update(req.ID, func(t *schedule.Task) error {
			if t.Status == schedule.StatusActive && t.NextRun != nil {
				return nil
			}
			now := time.Now()
			next, ok := t.Rule.Next(now)
			if !ok {
				noFuture = true
				return errors.New("这条规则已经没有下一次发生时间")
			}
			t.Status = schedule.StatusActive
			t.NextRun = &next
			return nil
		})
		if err != nil {
			code := http.StatusInternalServerError
			if noFuture {
				code = http.StatusBadRequest
			}
			writeErr(w, err.Error(), code)
			return
		}
		writeJSON(w, t)
	case "run":
		if s.runner == nil {
			writeErr(w, "调度器未启动", http.StatusServiceUnavailable)
			return
		}
		// 投递要起会话、写 stdin，不能挂在 HTTP 请求上等——立刻返回，
		// 结果落在任务的投递记录里（界面刷新列表就能看到）。
		go func() {
			if err := s.runner.RunNow(context.Background(), req.ID); err != nil {
				s.log.Printf("立即执行任务 %s 失败: %v", req.ID, err)
			}
		}()
		writeJSON(w, map[string]any{"ok": true, "accepted": true})
	default:
		writeErr(w, "未知操作: "+req.Action, http.StatusBadRequest)
	}
}

func (s *Server) handleScheduleDeliveries(w http.ResponseWriter, r *http.Request) {
	if s.d.Schedules == nil {
		writeErr(w, "自动化任务未启用", http.StatusServiceUnavailable)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	t, ok := s.d.Schedules.Get(id)
	if !ok {
		writeErr(w, schedule.ErrNotFound.Error(), http.StatusNotFound)
		return
	}
	// 新的在前（界面按「最近一次」读），但内部存储保持追加顺序便于裁剪。
	out := make([]schedule.Delivery, 0, len(t.Deliveries))
	for i := len(t.Deliveries) - 1; i >= 0; i-- {
		out = append(out, t.Deliveries[i])
	}
	writeJSON(w, map[string]any{"deliveries": out})
}

// buildSchedule 校验并补齐一条任务（prev 为 nil 表示新建）。
//
// 第二个返回值是给 HTTP 用的状态码：工作区没授权是 403（与 /api/session 一致），
// 其余校验失败都是 400。
//
// 字段级规则（名称/内容长度、投递目标）走 schedule.Task.Validate：模型那条路
// （`ccweb mcp-ccweb`）用的是同一份，两边各写一套必然漂移。
func (s *Server) buildSchedule(req scheduleReq, prev *schedule.Task) (schedule.Task, int, error) {
	task := schedule.Task{}
	if prev != nil {
		task = prev.Clone()
	}
	task.Name = strings.TrimSpace(req.Name)
	task.Prompt = strings.TrimSpace(req.Prompt)
	// 目标：new-reuse 已经绑过对话的（界面只改名字/规则时不会回传 id）要保留。
	target := schedule.Target{Kind: req.Target.Kind, ConversationID: strings.TrimSpace(req.Target.ConversationID)}
	if req.Target.Kind == schedule.TargetNewReuse && target.ConversationID == "" &&
		prev != nil && prev.Target.Kind == schedule.TargetNewReuse {
		target.ConversationID = prev.Target.ConversationID
	}
	if req.Target.Kind == schedule.TargetNewEach {
		target.ConversationID = ""
	}
	task.Target = target
	task.Rule = req.Rule
	// 设置：没带这个字段（PATCH 只改名字 / 模型那条 MCP 路径）= 保持原样；
	// 带了就整份替换（界面上是一个完整表单，清空某一项是用户的显式动作）。
	if req.Settings != nil {
		task.Settings = req.Settings.Normalize()
	}
	// 「指定对话」不存会话设置：那条对话有自己的模型 / 推理等级 / 权限档位 / 模式，
	// 投递时一律沿用对话自己那份（见 DeliverScheduledTask）。留着它们只会让
	// schedule_list 与列表摘要写出一份不生效的设置，用户以为「这条任务按仅查看跑」。
	if task.Target.Kind == schedule.TargetConversation {
		task.Settings = schedule.TaskSettings{}
	}
	if err := task.Validate(); err != nil {
		return task, http.StatusBadRequest, err
	}

	// 「指定对话」要在这里就把话说清楚：归档 / 删除 / 目录对不上这三件事投递时
	// 一定会失败（见 DeliverScheduledTask），而到点失败是一句没人看的投递记录——
	// 用户建任务的那一刻才是能改的时候。
	//
	// **只在目标变了的时候查**：已经绑好的对话事后被归档时，用户可能只想改个名字，
	// 一律拦下等于这条任务再也编辑不了（真要改目标时它自然会重新过一遍这里）。
	prevTargetChanged := prev == nil || prev.Target.Kind != target.Kind ||
		prev.Target.ConversationID != target.ConversationID
	convCwd := ""
	if target.Kind == schedule.TargetConversation {
		rec, ok := s.lookupConversation(target.ConversationID)
		if !ok {
			if prevTargetChanged {
				return task, http.StatusBadRequest, errors.New("找不到这条对话（可能已被删除）")
			}
		} else {
			if prevTargetChanged {
				if rec.Deleted {
					return task, http.StatusBadRequest, errors.New("这条对话已被删除")
				}
				if rec.Archived {
					return task, http.StatusBadRequest, errors.New("这条对话已归档，恢复后才能接收任务")
				}
				if rec.SupersededBy != "" {
					return task, http.StatusBadRequest, fmt.Errorf("这条对话已被 /clear 取代，请改选新对话 %s", rec.SupersededBy)
				}
			}
			// 即使目标没变也要拿它的 cwd 做一致性校验：PATCH 只改 workspace 时
			// 不能把任务存成和对话目录对不上（之后每轮投递都失败）。
			convCwd = rec.Cwd
		}
	}

	cwd := strings.TrimSpace(req.Workspace)
	if cwd == "" && convCwd != "" {
		// 指定了对话却没带工作区：直接用那条对话的目录。界面上选完对话会一起回填，
		// 这一支兜住「老客户端 / 只改了目标的 PATCH」。
		cwd = convCwd
	}
	if cwd == "" {
		return task, http.StatusBadRequest, errors.New("请选择关联工作区")
	}
	abs, err := project.Validate(cwd)
	if err != nil {
		return task, http.StatusBadRequest, err
	}
	if err := s.ensureCwdAuthorizedReal(abs); err != nil {
		return task, http.StatusForbidden, err
	}
	// 对话属于它自己的目录，`--resume` 按 cwd 编码找转录。两边不一致时投递每轮都会
	// 报「No conversation found with session ID」，而原因看不出是目录对不上。
	if convCwd != "" && filepath.Clean(convCwd) != filepath.Clean(abs) {
		return task, http.StatusBadRequest,
			fmt.Errorf("这条对话属于工作目录 %s，请把「关联工作区」改成它", convCwd)
	}
	task.Workspace = abs

	// 一次性任务的绝对时间必须是未来：改成过去的时间点等于「保存后立刻触发」，
	// 用户通常不是这个意思。
	now := time.Now()
	next, ok := req.Rule.Next(now)
	if !ok {
		return task, http.StatusBadRequest, errors.New("这条规则没有下一次发生时间（仅一次任务的时间要在将来）")
	}
	task.NextRun = &next
	if prev == nil {
		task.Status = schedule.StatusActive
	}
	return task, http.StatusOK, nil
}

// lookupConversation 取一条对话的应用记录。
//
// 记录里没有时**现收养一次**（`ensureConversation`）：刚在别的设备上建出来、还没落
// 元数据的对话，转录已经在磁盘上了，这里不认就等于「明明刚建的对话选不了」。
func (s *Server) lookupConversation(id string) (conversation.Record, bool) {
	id = strings.TrimSpace(id)
	if id == "" || s.d.Conversations == nil {
		return conversation.Record{}, false
	}
	if rec, ok := s.d.Conversations.Get(id); ok {
		return rec, true
	}
	return s.ensureConversation(id)
}

// DeliverScheduledTask 把一条任务的指令投进目标对话，返回实际投递到的对话 id。
//
// 目标语义（与 DSH 一致）：
//   - conversation：投给指定对话；
//   - new-reuse：还没绑对话就新建一个并记住，之后一直用它；
//   - new-each：每次都新建（标题带时间，便于在侧栏里区分）。
func (s *Server) DeliverScheduledTask(ctx context.Context, t schedule.Task, fire time.Time) (string, error) {
	if s.d.Manager == nil {
		return "", errors.New("会话管理未启用")
	}
	cwd, err := project.Validate(t.Workspace)
	if err != nil {
		return "", err
	}
	if err := s.ensureCwdAuthorizedReal(cwd); err != nil {
		return "", err
	}

	id := t.Target.ConversationID
	createNew := false
	switch t.Target.Kind {
	case schedule.TargetConversation:
		if id == "" {
			return "", errors.New("这条任务没有关联对话")
		}
	case schedule.TargetNewReuse:
		createNew = id == ""
	case schedule.TargetNewEach:
		createNew = true
	default:
		return "", errors.New("未知的投递目标")
	}

	var info manager.Info
	// schedTitle 是「新建的对话本来该叫什么」：投递那一刻转录往往还没落盘，
	// 落不下元数据，标题要等这一轮结束再补（见 finishPendingTurn）。
	schedTitle := ""
	// turnPerm / turnMode 是轮末补写进对话记录的那两档（见 finishPendingTurn）：
	// 新建的对话按任务自己的设置起，指定对话则按那条对话自己那份（任务里的设置
	// 对它没有意义，界面上也已经不给了）。**必须用实际起进程的那份**，不能写死
	// `t.Settings.*`——否则「指定对话」的任务会把一条正常对话的档位改成任务里的值。
	turnPerm, turnMode := t.Settings.PermissionMode, t.Settings.Mode
	if createNew {
		newID, err := manager.NewUUID()
		if err != nil {
			return "", err
		}
		// 新建的对话按**任务自己的设置**起：模型 / 推理档位 / 权限档位 / 模式。
		// 空字段交给 manager 按全局默认回落（见 createWith 的三级回落），这里不重复
		// 实现一遍——与 DeliverBotChat 同一条路径。
		info, err = s.d.Manager.StartFreshWithModel(newID, cwd, scheduleModelRef(t), t.Settings.PermissionMode, t.Settings.Mode)
		if err != nil {
			return "", err
		}
		id = newID
		// 标题带规则时区下的启动时间：每次新建的对话在侧栏里长得一样时，
		// 只能靠时间区分是哪一次运行。
		schedTitle = t.Name + " · " + fire.In(t.Rule.Location()).Format("01-02 15:04")
	} else {
		// 归档/删除的对话不能投递：消息会落进一个用户打开不了的对话。
		//
		// 同时要核对目录：任务的「关联工作区」是可改的，而对话属于它自己那个目录。
		// 两边不一致时 CLI 的 `--resume` 按 cwd 编码找转录，必然回
		// 「No conversation found with session ID: …」——投递每轮失败一次、原因还看不出
		// 是目录对不上（与 POST /api/session {resume} 的 409 同一条判断）。
		if s.d.Conversations != nil {
			if rec, ok := s.d.Conversations.Get(id); ok {
				if rec.Deleted {
					return "", errors.New("关联对话已删除")
				}
				if rec.Archived {
					return "", errors.New("关联对话已归档，恢复后才能接收任务")
				}
				if rec.Cwd != "" && filepath.Clean(rec.Cwd) != cwd {
					return "", errors.New("关联对话属于其它工作目录（" + rec.Cwd + "），请把任务的关联工作区改成它")
				}
			}
		}
		// 模式 / 权限档位 / 模型：**跟着对话走**。
		//   - 对话那份是「重开进程时该按什么起」的真值（沙箱是启动参数，投递悄悄把它
		//     换回全局默认会让「仅查看」那条对话突然能写文件）；
		//   - `new-reuse` 那条对话是本任务建的、只有它在用，所以任务显式配了的那几项
		//     盖过它——否则用户在任务里改了模型却要等对话重建才生效，等于那个设置是假的；
		//   - 但 `conversation`（指定对话）那条**一律沿用对话自己的设置**：它是用户的
		//     另一条正常对话，任务只是往里投一句话，没有理由按任务里的模型 / 档位 /
		//     模式把它重开成别的样子（界面上也不给这几项，见 SchedulePage 的编辑器）。
		toExisting := t.Target.Kind == schedule.TargetConversation
		mode := s.conversationMode(id, "")
		permMode := s.conversationPermissionMode(id, "")
		ref := s.conversationModelRef(id, manager.ModelRef{})
		if !toExisting {
			if t.Settings.Mode != "" {
				mode = t.Settings.Mode
			}
			if t.Settings.PermissionMode != "" {
				permMode = t.Settings.PermissionMode
			}
			if t.Settings.ModelSet() {
				ref = manager.ModelRef{
					Provider: t.Settings.Provider, Model: t.Settings.Model,
					Effort: t.Settings.Effort, Set: true,
				}
			}
		}
		turnPerm, turnMode = permMode, mode
		if _, ok := s.d.Manager.Get(id); ok {
			// 已经在跑，直接复用。补上会话描述：下面 `touchConversation(info)` 与
			// `noteConversationMessage` 都靠它（空 info 会让列表时间与元数据都不更新）。
			if cur, ok := s.conversationInfo(id); ok {
				info = cur
			}
		} else if s.hasTranscript(id) {
			info, err = s.d.Manager.ResumeWithModel(id, cwd, ref, permMode, mode)
			if err != nil {
				return "", err
			}
		} else {
			info, err = s.d.Manager.StartFreshWithModel(id, cwd, ref, permMode, mode)
			if err != nil {
				return "", err
			}
		}
	}

	sess, ok := s.d.Manager.Get(id)
	if !ok {
		return "", errors.New("会话启动后不可用")
	}
	// 发话**之前**取游标：轮末 IM 推送要从这一行之后读答案。
	//
	// 与 Web 端那条（`ws.go` 的 prompt 分支）同一个理由：只在这条对话绑定过聊天
	// 时才取，否则白扫一遍转录。**定时任务也要推**——用户在 QQ 里让机器人建了个
	// 定时巡检，结果当然该回 QQ，而不是只在 Web 端躺着。
	botSince := 0
	if s.boundToBotChat(id) {
		botSince = s.answerTailFor(id)
	}
	s.NoteTurnStart(sess.CurrentID(), sess.Cwd)
	promptID, err := sess.PromptID(t.Prompt)
	if err != nil {
		return "", err
	}
	// 气泡：任务投递的那句话也要出现在正开着这条对话的界面上。少了它，界面只看到
	// 模型凭空开始回答，而且没有 user 条目就不切轮（见 broadcastPromptEchoText）。
	s.broadcastPromptEchoText(sess, t.Prompt, promptID, nil, false)
	// 轮末把回答推回绑定的 IM 聊天（没绑定就什么都不做）。
	//
	// **必须在 Prompt 之后**：投递失败时不该留下一条待推送（否则下一轮结束会把
	// 这一轮的答案当成本轮的推出去）。
	if s.d.BotsSupervisor != nil {
		s.d.BotsSupervisor.PushTurnEnd(id, botSince)
	}
	// 这条会话的回合结束后要再通知一次面板：它多半没人打开，而标题（转录首条消息）、
	// live/state 都只在 GET /api/conversations 里现算。见 NoteSessionState。
	s.watchPendingTurn(id, pendingTurn{
		title: schedTitle, cwd: cwd,
		permMode: turnPerm, mode: turnMode,
	})

	if createNew && s.d.Conversations != nil {
		// 转录已经落盘的话，标题现在就能写（多数情况写不上：CLI 还没来得及落盘）。
		if s.hasTranscript(id) {
			now := time.Now()
			_ = s.d.Conversations.Ensure(conversation.Record{
				ID: id, Cwd: cwd, Title: schedTitle, CreatedAt: now, LastActive: now,
				LastMessageAt: now,
				// 记下这次投递起的模型：new-reuse 之后每一轮都按这份重开，
				// 全局 Selected 变了也不能把这条定时对话换到别的模型上。
				Provider: info.Provider, Model: info.Model, Effort: info.Effort,
				// 权限档位与会话模式同样是进程启动参数，不记下来的话空闲回收之后
				// 重开会回落全局默认（「仅查看」的定时对话突然能写文件，而界面上
				// 什么都没变）。任务显式配了才写，没配就交给下一层的全局默认。
				PermissionMode: t.Settings.PermissionMode,
				Mode:           t.Settings.Mode,
			})
		}
		s.BroadcastConversationsChanged()
	} else if id != "" {
		// 定时任务投递了一条**用户没在场的消息**：它就是一次真实的对话活动，
		// 列表时间要跟着走（否则这条对话在侧栏里会一直停在旧时间上）。
		//
		// 判据用 `id` 而不是 `info.ID`：进程已经在跑时复用了现有会话，`info` 可能
		// 没从 `Resume`/`StartFresh` 拿回来（假 manager 的 List 也不一定有它）。
		s.touchConversation(info)
		s.noteConversationMessage(id, time.Now())
	}
	s.touchWorkspace(cwd)
	return id, nil
}

// scheduleModelRef 把任务里存的模型设置折成 manager.ModelRef。
//
// 任务没显式选模型时返回零值（`Set` 为 false）：那表示「按投递那一刻的全局默认
// 起」，与新建对话的规矩一致。显式选了就必须带 `Set: true`——manager 靠它决定
// 用这份设置还是用 settings.Selected。
func scheduleModelRef(t schedule.Task) manager.ModelRef {
	if !t.Settings.ModelSet() {
		return manager.ModelRef{}
	}
	return manager.ModelRef{
		Provider: t.Settings.Provider,
		Model:    t.Settings.Model,
		Effort:   t.Settings.Effort,
		Set:      true,
	}
}

// firstTranscriptProbeInterval 是「等首条消息落盘」的轮询间隔（测试里会调小）。
var firstTranscriptProbeInterval = 500 * time.Millisecond

// firstTranscriptProbeTries 是探针的最长等待轮数：20 × 500ms = 10s。
// 超过就放弃——回合结束时的 `pendingTurn` 广播仍然是兜底。
const firstTranscriptProbeTries = 20

// watchFirstTranscript 等转录落盘后**立刻**广播一次对话列表变更。
//
// 为什么不能只靠回合结束（`pendingTurn`）：列表里的标题是「转录首条用户消息」
// （`history.List` 的兜底），而首条消息在 prompt 之后几十毫秒就写进 jsonl 了，
// 比回合结束早得多。长任务一跑几分钟，那期间另一台设备上这一行会一直显示
// 「新对话」——刷新一下、点进去、或者等它跑完才正常，正是这个时间差。
//
// 只给「还没有转录的对话」用（调用方判断），同一 id 同时只跑一个探针；
// 每 500ms 查一次 `TranscriptExists`，文件很小，代价可以忽略。
func (s *Server) watchFirstTranscript(id string) {
	if id == "" || s.d.Hub == nil {
		return
	}
	s.transcriptProbeMu.Lock()
	if s.transcriptProbes == nil {
		s.transcriptProbes = make(map[string]bool)
	}
	if s.transcriptProbes[id] {
		s.transcriptProbeMu.Unlock()
		return
	}
	s.transcriptProbes[id] = true
	s.transcriptProbeMu.Unlock()
	// 间隔在**起协程之前**读一次：这个变量是给测试调小的，探针跑起来之后就不再
	// 读全局——否则 goroutine 与测试收尾时那次写回会撞成数据竞争。
	every := firstTranscriptProbeInterval
	go func() {
		defer func() {
			s.transcriptProbeMu.Lock()
			delete(s.transcriptProbes, id)
			s.transcriptProbeMu.Unlock()
		}()
		for i := 0; i <= firstTranscriptProbeTries; i++ {
			// 先查再睡：转录常常在 prompt 之后几十毫秒就有了，第一轮再等 500ms
			// 等于把「首条消息落盘」这件事人为推迟半秒。
			if i > 0 {
				time.Sleep(every)
			}
			if s.hasTranscript(id) {
				s.BroadcastConversationsChanged()
				return
			}
		}
	}()
}

// pendingTurn 是一条「这一轮还没跑完」的记录：回合结束后要补写标题（如果有）
// 并通知所有面板重拉对话列表。
//
// 两个来源：自动化任务投递（title 是「任务名 · 时间」，投递那一刻转录还没落盘，
// 只能等回合结束再补）与用户新建对话的首条消息（title 为空，只为了在标题与
// live/state 定稿后再刷新一次列表）。
type pendingTurn struct {
	// title 只在「这一轮要负责起名」时非空。
	title string
	cwd   string
	// permMode / mode 是「这一轮按什么设置起的」。
	//
	// 只在自动化任务这条路上非空：投递那一刻转录往往还没落盘，`Ensure` 写不进
	// 权限档位与模式，而它们都是进程启动参数——不在这里补，空闲回收之后重开会
	// 回落全局默认（「仅查看」的定时对话突然能写文件，界面上什么都没变）。
	permMode string
	mode     string
}

// watchPendingTurn 记下「这条会话的回合结束后要再通知一次面板」。
//
// 不记的话只能等用户点开这条对话或刷新页面：投递那一刻列表还是「刚新建、还没转录」，
// 前端拿到的标题是空的（显示「新对话」）、state 是 busy（显示转圈），之后没人再拉列表。
func (s *Server) watchPendingTurn(id string, turn pendingTurn) {
	if id == "" {
		return
	}
	s.pendingMu.Lock()
	defer s.pendingMu.Unlock()
	if s.pendingTurns == nil {
		s.pendingTurns = make(map[string]pendingTurn)
	}
	// 同一轮里又投了一次（例如每分钟一次的 new-reuse 任务，这一轮还没跑完）：
	// 后一次没有待补的标题，别把前一次的抹掉——否则新建的那条对话永远拿不到
	// 「任务名 · 时间」这个标题。
	if prev, ok := s.pendingTurns[id]; ok {
		if turn.title == "" {
			turn.title = prev.title
		}
		if turn.cwd == "" {
			turn.cwd = prev.cwd
		}
		// 同理：这一轮已经按某个档位起来了，后一次投递没带设置不该把它抹掉。
		if turn.permMode == "" {
			turn.permMode = prev.permMode
		}
		if turn.mode == "" {
			turn.mode = prev.mode
		}
	}
	s.pendingTurns[id] = turn
}

// consumePendingTurn 取走这条会话的待通知标记；没有标记返回 false。
func (s *Server) consumePendingTurn(id string) (pendingTurn, bool) {
	s.pendingMu.Lock()
	defer s.pendingMu.Unlock()
	turn, ok := s.pendingTurns[id]
	if !ok {
		return pendingTurn{}, false
	}
	delete(s.pendingTurns, id)
	return turn, true
}

// NoteSessionReplaced 在 CLI 换了会话 id（`/clear`）时把待通知记录搬到新 id 上。
//
// **不搬的话那条记录永远没人消费**：回合结束时的事件按新 id 走（见
// session.CurrentID），`NoteSessionState(newID)` 找不到旧 id 下的记录，
// 于是它既不会被补写标题也不会被推列表——还顺手在表里留了一条永远不删的残项。
func (s *Server) NoteSessionReplaced(from, to string) {
	if from == "" || to == "" || from == to {
		return
	}
	s.moveTurnGit(from, to)
	s.resetDecodeStats(from, to)
	s.resetUsageState(from, to)
	s.resetBotStream(from)
	s.resetBotStream(to)
	s.migrateTimelineActivity(from, to)
	s.terminals.RekeyConversation(from, to)
	s.pendingMu.Lock()
	defer s.pendingMu.Unlock()
	turn, ok := s.pendingTurns[from]
	if !ok {
		return
	}
	delete(s.pendingTurns, from)
	// 新 id 上已经有一条就保留它（同一轮里换了 id 又投递过一次这种边角情况）。
	if _, taken := s.pendingTurns[to]; !taken {
		s.pendingTurns[to] = turn
	}
}

// NoteSessionState 是会话事件的旁路出口（装配层在 manager 的事件回调里调它）。
//
// 一轮结束（`session.state=ready`）时列表里那一行的标题（转录首条消息）与
// live/state 才定稿，而它们都只在 `GET /api/conversations` 里现算。所以这里
// 补写标题并推一条 conversations.changed，让别的设备自己重拉一次——否则新建的
// 对话在那边永远停在「新对话 + 转圈」，任务投递出去的对话更是没人看得到。
//
// 只认记过的会话：没记过的普通对话，用户正看着它，没必要让每个连接都去重扫一遍转录。
//
// **同时收 CLI 报上来的权限模式**（`system/status` / 每回合的 `system/init` 都带
// `permissionMode`）。不接的后果是「批准计划 → 模式变了但记录还是 plan → 空闲回收
// 后重开又变只读」，用户看到的是「明明批准过了它又开始规划」。
func (s *Server) NoteSessionState(sid string, data json.RawMessage) {
	var payload struct {
		State string `json:"state"`
		Mode  string `json:"mode"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return
	}
	// 模式是会话级事实，与「这一轮结束没有」无关：先落它，再判 state。
	if payload.Mode != "" {
		s.noteReportedPermissionMode(sid, payload.Mode)
	}
	if payload.State == "" {
		return
	}
	switch payload.State {
	case session.StateReady:
		// 这一轮结束了：轮末改动卡此刻才允许把结果算出来并冻结（见 turnGitResult；
		// 轮中查询 / 刚发消息时的误判查询不能把空结果缓存下来）。
		s.noteTurnEnded(sid, true)
	case session.StateBusy, session.StateStarting:
		// 新的一轮已经开跑（例如排队 / 定时任务投递时基线刚重置）：
		// 结束之前不允许冻结结果。
		s.noteTurnEnded(sid, false)
	}
	// **每一条状态迁移都要告诉别的设备**：`conversations.changed` 只在新建 / 回合
	// 结束 / 进程起落时推，于是第二轮及以后开始时别的设备一条通知都收不到——它侧栏
	// 那一行停在 `ready`，转圈永远不出现（用户报的就是这个）。这一条只改一行，
	// 载荷是 `{id, live, state}`，不重扫转录。
	//
	// 与 `conversations.changed` 分工：那条负责「标题与 live/state 定稿」，
	// 这条负责「过程中的状态流转」。`finishPendingTurn` 已经推过整份列表时不再说一遍。
	if payload.State != session.StateReady {
		s.BroadcastConversationState(sid, payload.State)
		return
	}
	// **轮末的 IM 推送挂在这里，不能挂在 `finishPendingTurn` 里面**。
	//
	// `finishPendingTurn` 只在「这一轮记过 pendingTurn 标记」时才执行，而标记只有
	// 新建对话 / 定时任务投递才记——Web 端在一条老对话里聊的那一轮**没有标记**，
	// 挂进去就永远不触发（用户要的「在 agent 中对话，回答直接推到机器人」正是这一种）。
	// `NoteSessionState` 是每一轮结束都会走的入口，所以放这里，且放在分支之前。
	s.notifyBotTurnEnd(sid)
	if !s.finishPendingTurn(sid) {
		// 没有待通知的回合：状态变化照样要说一声，否则别的设备上的转圈不会收掉。
		s.BroadcastConversationState(sid, session.StateReady)
	}
}

// noteReportedPermissionMode 把 CLI 报上来的权限模式并进对话记录。
//
// 只在**真的变了**时写盘：`conversations.json` 的每次 mutate 都是「整份复制 +
// 原子替换全部记录」，而 `system/init` 每个回合都带一遍同一个 mode——无条件写就是
// 每轮一次全量落盘。
//
// 只写已有记录：空对话按约定不落元数据（见 AGENTS 4.4），那条路径上冒出一条记录
// 会让「新对话」变成「有记录的对话」，再点「+」就多堆一条同名空行。
//
// 值要过 `manager.IsValidPermissionMode`：认不出的值落盘之后，下一次拉起进程要么被
// 静默折成 default（用户以为自己选了「仅查看」），要么让会话起不来。
//
// **组合档不能被原生值覆盖**（这条是硬要求，`TestComposedModeIsNotOverwrittenByNativeValue`
// 钉着）：`workspaceEdit` 发给 CLI 的是 `acceptEdits`、`readOnly` 是 `dontAsk`，
// CLI 报回来的也是折算后的原生值。原样写回记录的话，下一次重开就按 `acceptEdits`
// 起进程——**沙箱那一半整个丢了**（界面写着「工作区内修改」，进程实际是「接受编辑」
// + 无沙箱，也就是工作区外也能写）。所以记录里是组合档、而报回来的正好是它的折算值时，
// 保留组合档不动。
func (s *Server) noteReportedPermissionMode(sid, mode string) {
	if sid == "" || s.d.Conversations == nil {
		return
	}
	if !manager.IsValidPermissionMode(mode) {
		return
	}
	rec, ok := s.d.Conversations.Get(sid)
	if !ok {
		return
	}
	// 报回来的原生值正好是记录里那一档的折算结果 = 宿主自己发起的那次切换，
	// 记录里的组合档才是真值（沙箱配置挂在它上面）。与 session.resolveReportedMode
	// 同一条判据，只是那边比的是「上一次请求」，这边比的是「记录」——进程按记录
	// 启动时 requestedMode 是空的，那边折不动，只能在这里挡。
	if session.ClaudePermissionMode(rec.PermissionMode) == mode && rec.PermissionMode != mode {
		return
	}
	if rec.PermissionMode == mode {
		return
	}
	if err := s.d.Conversations.SetPermissionMode(sid, mode); err != nil {
		return
	}
	// 别的设备据此把下拉对齐到新模式：不推的话它们那边还停在旧档位，而进程已经换了。
	// 用轻量的 `conversation.mode`（只改一行），不是 `conversations.changed`
	// （会让每个连接重扫全部转录）。
	s.BroadcastConversationMode(sid, mode)
}

// NoteSessionTitle 收的是 CLI 报上来的会话名（`system/session_title_changed`）：
// 终端里的 `/rename`、IDE 插件、`--name`、别的客户端 rename_session 都会产生它。
//
// 不接的后果是双向的：别处改过的名字在这边看不见，而用户在这边再改一次时，
// 旧标题又被写回去，两边永远对不上。
//
// 落库走 Rename（自定义标题），与用户在界面上重命名是同一条路径 —— 列表接口里
// 「元数据标题优先于转录首条消息」的规则因此天然成立，不用另加一套优先级。
// 自动 AI 标题不走这条（`-p` stream-json 模式下 CLI 根本不产生它），所以这里
// 不会把用户手改的标题顶掉。
func (s *Server) NoteSessionTitle(sid string, data json.RawMessage) {
	if s.d.Conversations == nil || sid == "" {
		return
	}
	var payload struct {
		Title string `json:"title"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return
	}
	title, err := normalizeTitle(payload.Title)
	if err != nil || title == "" {
		return
	}
	// 记录可能还没有（首轮还没落元数据就改了名）：先收养，再写标题。
	if _, ok := s.d.Conversations.Get(sid); !ok {
		if _, ok := s.ensureConversation(sid); !ok {
			return
		}
	}
	if cur, ok := s.d.Conversations.Get(sid); ok && cur.Title == title {
		// 同一个名字重复上报：CLI 明确要求当作没变化。但如果这个名字此前是
		// 自动标题，用户又在终端里显式改成了同一个字，仍然要 pin 住——否则
		// 下一次 every-prompt 还能把它改掉。
		if cur.TitleSource == conversation.TitleSourceAuto {
			_ = s.d.Conversations.Rename(sid, title)
		}
		return
	}
	if err := s.d.Conversations.Rename(sid, title); err != nil {
		return
	}
	s.BroadcastConversationsChanged()
}

// NoteSessionClosed 同理：进程没了（崩溃 / 空闲回收）时这一轮不会再有 result，
// 但列表里的 live/state 变了，同样要刷新一次。
//
// **与回合结束不同，这里必须无条件推**：进程结束是「列表里那一行从活跃变灰」，
// 而 `closed` 事件只发给订阅了**该会话 topic** 的连接——别的设备没打开这条对话，
// 就永远收不到，它侧栏里那一行会一直显示「活跃」，直到自己下次刷新列表。
// 触发它的事件全都低频（用户点停止、空闲回收默认 10 分钟一次、删版本），
// 不像 prompt 那样每条都来，所以不需要「只在有标记时推」这层节流。
func (s *Server) NoteSessionClosed(sid string) {
	// 只清内存：落盘的轮末改动基线要留着——空闲回收 / 重启后重开这条对话，
	// 改动卡还得靠它（以前这里连基线一起丢，卡片退回工具推导少一截文件）。
	s.evictTurnGit(sid)
	s.forgetUsageState(sid)
	s.resetBotStream(sid)
	// 先收掉待通知的回合（任务投递的那条要补写标题）。finishPendingTurn 自己
	// 会推一次，没有标记就什么都不做——两种情况都只需要总共一条刷新。
	if !s.finishPendingTurn(sid) {
		s.BroadcastConversationsChanged()
	}
}

// finishPendingTurn 收尾一次待通知的回合：补写标题（这时转录肯定有了）、
// 通知面板重拉列表。没记过的会话什么都不做，返回 false。
func (s *Server) finishPendingTurn(sid string) bool {
	turn, ok := s.consumePendingTurn(sid)
	if !ok {
		return false
	}
	// 「这一轮结束」的 IM 推送**不在这里**：`NoteSessionState` 已经调过
	// （每轮都走那条路，而这条只在记过 pendingTurn 标记时才走）。
	// 有转录才落元数据：空对话落记录会留下 resume 不起来的幽灵条目
	// （这里已经是回合结束，正常情况下转录一定在）。
	if turn.title != "" && s.d.Conversations != nil && s.hasTranscript(sid) {
		now := time.Now()
		// 定时任务刚往这条对话投递过一轮：列表时间跟着走（它确实是最近有过对话的一条）。
		rec := conversation.Record{ID: sid, Cwd: turn.cwd, Title: turn.title, CreatedAt: now, LastActive: now, LastMessageAt: now}
		// 模型 / 权限档位 / 模式都跟着这条对话记下来：new-reuse 的下一轮按它重开，
		// 不会因为用户后来在别处换了全局默认就把这条定时对话换一家、或把「仅查看」
		// 换成可写。
		//
		// 后两项是**进程启动参数**，必须在回合结束这一刻定下来：投递时转录还没落盘，
		// 那次 `Ensure` 什么也没写进去，这里不补的话空闲回收之后重开会回落全局默认
		// （任务写着「仅查看」，重开的进程却能写文件）。
		//
		// 取进程自己报的那份（`info.PermissionMode` 已经是启动时那一档），进程没报
		// 才退回 turn 里那份：进程可能因为「组合档折成原生值」报回来别的值，记录该记
		// 的是真正生效的那个。
		if info, ok := s.conversationInfo(sid); ok {
			rec.Provider, rec.Model, rec.Effort = info.Provider, info.Model, info.Effort
			rec.PermissionMode = info.PermissionMode
			rec.Mode = info.Mode
		}
		if rec.PermissionMode == "" {
			rec.PermissionMode = turn.permMode
		}
		if rec.Mode == "" {
			rec.Mode = turn.mode
		}
		_ = s.d.Conversations.Ensure(rec)
		// **这两个字段要在 Ensure 之后再单独写一遍**：`Ensure` 只补「记录还没有就
		// 填上」的字段（Cwd / 时间），已存在的记录上它**忽略** PermissionMode / Mode。
		// 而 new-reuse 任务从第二轮起记录早就存在了——只靠 Ensure 的话档位永远写不
		// 进去，空闲回收重开就回落全局默认（任务写着「仅查看」，重开的进程却能写文件）。
		//
		// 用各自的 setter 而不是再 Ensure 一次：SetPermissionMode 与 UpdateMetaMode
		// 都是「有值就覆盖」，正好是这里要的语义。
		if rec.PermissionMode != "" {
			_ = s.d.Conversations.SetPermissionMode(sid, rec.PermissionMode)
		}
		if rec.Mode != "" {
			_ = s.d.Conversations.UpdateMetaMode(sid, "", "", "", rec.Mode)
		}
	}
	s.BroadcastConversationsChanged()
	return true
}
