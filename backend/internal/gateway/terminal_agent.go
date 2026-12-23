package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/authz"
	"ccweb/backend/internal/mcp"
	"ccweb/backend/internal/terminal"
)

// TerminalMCPServer 是写进 claude 的 mcpServers 的键名（也是工具名前缀）。
const TerminalMCPServer = "ccweb-terminal"

var terminalMCPTools = []string{
	"mcp__" + TerminalMCPServer + "__terminal_open",
	"mcp__" + TerminalMCPServer + "__terminal_send",
	"mcp__" + TerminalMCPServer + "__terminal_read",
	"mcp__" + TerminalMCPServer + "__terminal_list",
	"mcp__" + TerminalMCPServer + "__terminal_close",
}

// TerminalToolRules 返回持久终端暴露给模型的全部工具名。
func TerminalToolRules() []string { return append([]string(nil), terminalMCPTools...) }

// TerminalMCPServerRegistered 报告用户级 MCP 配置里是否有可用的 ccweb-terminal。
func TerminalMCPServerRegistered(user []mcp.Server) bool {
	for _, srv := range user {
		if srv.Scope == mcp.ScopeUser && srv.Name == TerminalMCPServer && !srv.Disabled {
			return true
		}
	}
	return false
}

// TerminalToolsPreAllowed 实现决策 2 的混合策略：只有终端确实会在沙箱里运行
// （权限档为 workspaceEdit / readOnly、全局沙箱开启且 bwrap 可用）时才预放行
// terminal_* 工具；其余情况不预放行，由 CLI 走 can_use_tool 逐次审批
// （readOnly/dontAsk 在无沙箱时会直接拒绝，是 fail-closed）。
func TerminalToolsPreAllowed(permissionMode string, sandboxEnabled, bwrapAvailable bool) bool {
	if !sandboxEnabled || !bwrapAvailable {
		return false
	}
	return permissionMode == manager.ModeWorkspaceEdit || permissionMode == manager.ModeReadOnly
}

// EnsureTerminalMCP 按当前设置同步持久终端 MCP 服务（幂等）。
func (s *Server) EnsureTerminalMCP() error {
	if s.d.Mcp == nil || s.d.Settings == nil {
		return nil
	}
	if !s.d.Settings.Get().TerminalEnabled {
		if _, err := s.d.Mcp.Find("", mcp.ScopeUser, TerminalMCPServer); err == nil {
			if err := s.d.Mcp.Delete("", mcp.ScopeUser, TerminalMCPServer); err != nil && !errors.Is(err, mcp.ErrNotFound) {
				return fmt.Errorf("清理内置持久终端服务: %w", err)
			}
		}
		return nil
	}
	exe := selfPath()
	if exe == "" {
		return errors.New("无法确定 ccweb 可执行文件路径")
	}
	env := map[string]string{"CCWEB_DATA_DIR": s.d.Cfg.DataDir}
	if s.d.Cfg.AdminSock != "" {
		env["CCWEB_ADMIN_SOCK"] = s.d.Cfg.AdminSock
	}
	if s.d.Cfg.BaseURL != "" {
		env["CCWEB_BASEURL"] = s.d.Cfg.BaseURL
	}
	if s.d.Cfg.ConversationsFile != "" {
		env["CCWEB_CONVERSATIONS_FILE"] = s.d.Cfg.ConversationsFile
	}
	if s.d.Cfg.SettingsFile != "" {
		env["CCWEB_SETTINGS_FILE"] = s.d.Cfg.SettingsFile
	}
	want := mcp.Server{
		Name:    TerminalMCPServer,
		Scope:   mcp.ScopeUser,
		Type:    mcp.TypeStdio,
		Command: exe,
		Args:    []string{"mcp-terminal"},
		Env:     env,
		// 延迟加载只把裸名字发给模型，它认不出 terminal_* 是终端工具。
		AlwaysLoad: true,
	}
	if cur, err := s.d.Mcp.Find("", mcp.ScopeUser, TerminalMCPServer); err == nil {
		if cur.Type == want.Type && cur.Command == want.Command &&
			sameStrings(cur.Args, want.Args) && sameEnv(cur.Env, want.Env) && cur.AlwaysLoad {
			return nil
		}
	}
	_, err := s.d.Mcp.Save("", want)
	return err
}

// TerminalEnabled 报告持久终端功能当前是否开启（设置未装配时按关闭处理）。
func (s *Server) TerminalEnabled() bool {
	return s.d.Settings != nil && s.d.Settings.Get().TerminalEnabled
}

// terminalActive 报告持久终端此刻真正生效：设置开启且内置 MCP 服务未被停用。
func (s *Server) terminalActive() bool {
	if !s.TerminalEnabled() || s.d.Mcp == nil {
		return false
	}
	payload, err := s.d.Mcp.List("")
	if err != nil {
		return false
	}
	for _, srv := range payload.User {
		if srv.Scope == mcp.ScopeUser && srv.Name == TerminalMCPServer && !srv.Disabled {
			return true
		}
	}
	return false
}

// buildBwrapArgv 按 ccweb 的沙箱档位包装 agent 终端 shell。
//
// workspace-write：只读根 + 工作区目录、/tmp、/dev/shm 可写；read-only：只读根，
// 不挂任何可写目录。网络与 CLI 的沙箱策略一致（AllowedDomains ["*"]）。
func buildBwrapArgv(bwrapPath, shell, cwd, mode string) []string {
	args := []string{
		bwrapPath,
		"--die-with-parent",
		"--unshare-all",
		"--share-net",
		"--ro-bind", "/", "/",
		"--dev", "/dev",
		"--bind", "/dev/pts", "/dev/pts",
		"--proc", "/proc",
	}
	if mode == terminal.SandboxWorkspaceWrite {
		args = append(args,
			"--bind", cwd, cwd,
			"--bind", "/tmp", "/tmp",
			"--bind", "/dev/shm", "/dev/shm",
		)
	}
	args = append(args, "--chdir", cwd, "--", shell)
	return args
}

// terminalSandbox 解析一条对话的 agent 终端沙箱策略。
//
// 优先取**当前存活会话启动时的权限档位**（manager.Info.PermissionMode）：沙箱配置
// 是进程启动参数，会话里热切档位（例如审批卡里的 setMode）不会改变这个已经跑着的
// 进程，而 `terminal_*` 是否被预放行也是按启动档位算的——这里必须与预放行时看到
// 的是同一档，否则会出现「预放行过、后来切档后却没套沙箱」的敞口。没有存活会话
// 时才回退对话记录，再回退新建默认档。
//
// workspaceEdit / readOnly 档要求真正套上沙箱；沙箱开关被关掉或 bwrap 不可用时
// **拒绝创建**（fail-closed），绝不能悄悄退回无沙箱启动。其余档位不套沙箱，
// 由 CLI 逐次审批（bypassPermissions 本来就跳过审批）。
func (s *Server) terminalSandbox(ctx context.Context, conversation string) (sandboxMode, bwrapPath string, err error) {
	mode := ""
	if info, ok := s.conversationInfo(conversation); ok && info.PermissionMode != "" {
		mode = info.PermissionMode
	}
	if mode == "" {
		mode = s.conversationPermissionMode(conversation, "")
	}
	sandboxEnabled := s.d.Settings != nil && s.d.Settings.SandboxEnabled()
	if mode == "" && s.d.Settings != nil {
		mode = s.d.Settings.Get().DefaultPermissionModeFor(sandboxEnabled)
	}
	if mode != manager.ModeWorkspaceEdit && mode != manager.ModeReadOnly {
		return "", "", nil
	}
	if !sandboxEnabled || s.d.Sandbox == nil {
		return "", "", errors.New("当前对话的权限档位要求 Agent 终端在命令沙箱里运行，但沙箱未开启或不可用；请在设置中开启命令沙箱（或切换权限档位）后再试")
	}
	st := s.d.Sandbox.Probe(ctx)
	if !st.Available || st.Path == "" {
		note := st.Note
		if note == "" {
			note = "未检测到 bubblewrap"
		}
		return "", "", fmt.Errorf("当前对话的权限档位要求 Agent 终端在命令沙箱里运行，但沙箱依赖不可用：%s", note)
	}
	if mode == manager.ModeReadOnly {
		return terminal.SandboxReadOnly, st.Path, nil
	}
	return terminal.SandboxWorkspaceWrite, st.Path, nil
}

func (s *Server) broadcastTerminalOpened(conversation string, info terminal.Info) {
	if s.d.Hub == nil || conversation == "" {
		return
	}
	data, err := json.Marshal(info)
	if err != nil {
		return
	}
	ev := WireEvent{Kind: "terminal.open", SID: conversation, Data: data}
	s.d.Hub.Broadcast(conversation, ev)
	// 系统通道也推一份：用户正看着别的对话时，会话通道收不到，但切回这条对话时
	// 仍应自动补开标签页。
	s.d.Hub.Broadcast(systemTopic, ev)
}

// internalTerminalAllowed 拒绝 TCP 通道访问内部 RPC：MCP 子进程走本机 unix socket。
func internalTerminalAllowed(w http.ResponseWriter, r *http.Request) bool {
	if channelOf(r) != authz.ChannelUnix {
		writeErr(w, "内部终端接口只接受 unix socket 通道", http.StatusForbidden)
		return false
	}
	return true
}

func writeAgentTerminalError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, terminal.ErrForeign), errors.Is(err, terminal.ErrNotFound):
		writeErr(w, "终端不存在或不属于当前对话", http.StatusNotFound)
	case errors.Is(err, terminal.ErrTakenOver):
		writeErr(w, "用户已接管该终端，只能读取（terminal_read）", http.StatusConflict)
	case errors.Is(err, terminal.ErrNotRunning):
		writeErr(w, "终端已退出", http.StatusConflict)
	case errors.Is(err, terminal.ErrSendActive):
		writeErr(w, "终端正在处理上一次发送", http.StatusConflict)
	case errors.Is(err, terminal.ErrLimit):
		writeErr(w, fmt.Sprintf("内置终端数量已达上限（%d），请先关闭不再使用的终端", maxTerminals), http.StatusTooManyRequests)
	case errors.Is(err, terminal.ErrManagerClosed):
		writeErr(w, err.Error(), http.StatusServiceUnavailable)
	case errors.Is(err, terminal.ErrUnsupported):
		writeErr(w, err.Error(), http.StatusServiceUnavailable)
	default:
		writeErr(w, err.Error(), http.StatusInternalServerError)
	}
}

type internalTerminalOpenReq struct {
	Conversation string `json:"conversation"`
	Cwd          string `json:"cwd"`
	Title        string `json:"title"`
}

// handleInternalTerminalOpen 为某个对话的 agent 创建一个可见终端。
func (s *Server) handleInternalTerminalOpen(w http.ResponseWriter, r *http.Request) {
	if !internalTerminalAllowed(w, r) {
		return
	}
	if !s.TerminalEnabled() {
		writeErr(w, "持久终端未开启", http.StatusForbidden)
		return
	}
	var req internalTerminalOpenReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	conv := strings.TrimSpace(req.Conversation)
	if conv == "" || !terminalConversationPattern.MatchString(conv) {
		writeErr(w, "conversation 不合法", http.StatusBadRequest)
		return
	}
	if s.d.Conversations != nil {
		if rec, ok := s.d.Conversations.Get(conv); ok {
			if rec.Deleted {
				writeErr(w, "对话已删除", http.StatusNotFound)
				return
			}
			if rec.Archived {
				writeErr(w, "对话已归档", http.StatusConflict)
				return
			}
		}
	}
	cwdRaw := strings.TrimSpace(req.Cwd)
	if cwdRaw == "" && s.d.Conversations != nil {
		if rec, ok := s.d.Conversations.Get(conv); ok {
			cwdRaw = rec.Cwd
		}
	}
	if cwdRaw == "" {
		writeErr(w, "缺少工作目录", http.StatusBadRequest)
		return
	}
	cwd, err := s.authorizedCwd(cwdRaw)
	if err != nil {
		s.writeCwdError(w, err)
		return
	}
	title := strings.TrimSpace(req.Title)
	if len(title) > 120 {
		writeErr(w, "终端名称不能超过 120 个字符", http.StatusBadRequest)
		return
	}
	shell, err := terminal.FindShell(s.d.TerminalShell)
	if err != nil {
		writeErr(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	sandboxMode, bwrap, err := s.terminalSandbox(r.Context(), conv)
	if err != nil {
		writeErr(w, err.Error(), http.StatusConflict)
		return
	}
	argv := []string{shell}
	wrapped := false
	if sandboxMode != "" {
		argv = buildBwrapArgv(bwrap, shell, cwd, sandboxMode)
		wrapped = true
	}
	info, err := s.terminals.Spawn(terminal.CreateRequest{
		Shell:        shell,
		Cwd:          cwd,
		Cols:         160,
		Rows:         40,
		Conversation: conv,
		Title:        title,
		Origin:       terminal.OriginAgent,
		Control:      terminal.ControlAgent,
		SandboxMode:  sandboxMode,
		Argv:         argv,
		Env:          terminal.AgentEnv(cwd),
		Wrapped:      wrapped,
	})
	if err != nil {
		writeAgentTerminalError(w, err)
		return
	}
	s.broadcastTerminalOpened(conv, info)
	writeJSON(w, info)
}

type internalTerminalSendReq struct {
	Conversation string `json:"conversation"`
	ID           string `json:"id"`
	Text         string `json:"text"`
	Submit       *bool  `json:"submit"`
}

// handleInternalTerminalSend 供 MCP 的 terminal_send 调用。
func (s *Server) handleInternalTerminalSend(w http.ResponseWriter, r *http.Request) {
	if !internalTerminalAllowed(w, r) {
		return
	}
	if !s.TerminalEnabled() {
		writeErr(w, "持久终端未开启", http.StatusForbidden)
		return
	}
	var req internalTerminalSendReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	conv := strings.TrimSpace(req.Conversation)
	if conv == "" || !terminalConversationPattern.MatchString(conv) {
		writeErr(w, "conversation 不合法", http.StatusBadRequest)
		return
	}
	id := strings.TrimSpace(req.ID)
	if id == "" {
		writeErr(w, "缺少终端 id", http.StatusBadRequest)
		return
	}
	submit := true
	if req.Submit != nil {
		submit = *req.Submit
	}
	result, err := s.terminals.AgentSend(r.Context(), conv, id, req.Text, submit)
	if err != nil {
		writeAgentTerminalError(w, err)
		return
	}
	writeJSON(w, result)
}

type internalTerminalReadReq struct {
	Conversation string `json:"conversation"`
	ID           string `json:"id"`
	Offset       int    `json:"offset"`
	Count        int    `json:"count"`
}

// handleInternalTerminalRead 供 MCP 的 terminal_read 调用。
func (s *Server) handleInternalTerminalRead(w http.ResponseWriter, r *http.Request) {
	if !internalTerminalAllowed(w, r) {
		return
	}
	if !s.TerminalEnabled() {
		writeErr(w, "持久终端未开启", http.StatusForbidden)
		return
	}
	var req internalTerminalReadReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	conv := strings.TrimSpace(req.Conversation)
	if conv == "" || !terminalConversationPattern.MatchString(conv) {
		writeErr(w, "conversation 不合法", http.StatusBadRequest)
		return
	}
	id := strings.TrimSpace(req.ID)
	if id == "" {
		writeErr(w, "缺少终端 id", http.StatusBadRequest)
		return
	}
	if req.Offset < 0 || req.Count < 0 {
		writeErr(w, "offset / count 不能为负", http.StatusBadRequest)
		return
	}
	page, err := s.terminals.AgentRead(conv, id, req.Offset, req.Count, 0)
	if err != nil {
		writeAgentTerminalError(w, err)
		return
	}
	writeJSON(w, page)
}

// handleInternalTerminalList 供 MCP 的 terminal_list 调用。
func (s *Server) handleInternalTerminalList(w http.ResponseWriter, r *http.Request) {
	if !internalTerminalAllowed(w, r) {
		return
	}
	if !s.TerminalEnabled() {
		writeErr(w, "持久终端未开启", http.StatusForbidden)
		return
	}
	var req struct {
		Conversation string `json:"conversation"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	conv := strings.TrimSpace(req.Conversation)
	if conv == "" || !terminalConversationPattern.MatchString(conv) {
		writeErr(w, "conversation 不合法", http.StatusBadRequest)
		return
	}
	writeJSON(w, s.terminals.AgentList(conv))
}

// handleInternalTerminalClose 供 MCP 的 terminal_close 调用。
func (s *Server) handleInternalTerminalClose(w http.ResponseWriter, r *http.Request) {
	if !internalTerminalAllowed(w, r) {
		return
	}
	if !s.TerminalEnabled() {
		writeErr(w, "持久终端未开启", http.StatusForbidden)
		return
	}
	var req struct {
		Conversation string `json:"conversation"`
		ID           string `json:"id"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	conv := strings.TrimSpace(req.Conversation)
	if conv == "" || !terminalConversationPattern.MatchString(conv) {
		writeErr(w, "conversation 不合法", http.StatusBadRequest)
		return
	}
	id := strings.TrimSpace(req.ID)
	if id == "" {
		writeErr(w, "缺少终端 id", http.StatusBadRequest)
		return
	}
	outcome, err := s.terminals.AgentClose(conv, id)
	if err != nil {
		writeAgentTerminalError(w, err)
		return
	}
	writeJSON(w, map[string]any{"outcome": outcome})
}

// handleTerminalHandBack 供侧栏把已接管的 agent 终端交还。
func (s *Server) handleTerminalHandBack(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	info, ok := s.terminals.Get(id)
	if !ok {
		writeErr(w, "终端不存在", http.StatusNotFound)
		return
	}
	if _, err := s.authorizedCwd(info.Cwd); err != nil {
		s.writeCwdError(w, err)
		return
	}
	var body struct {
		Confirmed bool `json:"confirmed"`
	}
	if r.Body != nil {
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<10)).Decode(&body); err != nil && !errors.Is(err, io.EOF) {
			writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
			return
		}
	}
	outcome, err := s.terminals.HandBack(id, body.Confirmed)
	if err != nil {
		if errors.Is(err, terminal.ErrNotFound) {
			writeErr(w, "终端不存在", http.StatusNotFound)
			return
		}
		writeAgentTerminalError(w, err)
		return
	}
	writeJSON(w, map[string]any{"outcome": outcome})
}
