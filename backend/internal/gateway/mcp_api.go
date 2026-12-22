package gateway

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/mcp"
)

// MCP 管理：读写 claude 的两份配置（用户级 .claude.json / 项目级 .mcp.json）。
//
// 为什么不走 claude CLI：`claude mcp add` 是交互式的，本应用把 claude 当常驻
// 子进程跑（--input-format stream-json），没有终端给它。文件就是唯一真源，
// 改完由用户重开会话生效——MCP server 是会话启动时连接的，不会热加载。
//
// 安全边界：
//   - 项目级的一切操作都必须过 authorizedCwd（工作区之外的文件一律不碰）；
//   - 探测只接受「已保存的服务名」，不接受请求里带命令进来——否则这条接口
//     就等于「免审批执行任意命令」；
//   - 停用是「把配置摘到本应用自己的暂存文件」，不是删配置。

// mcpTarget 解析作用域并校验项目级 cwd。返回解析后的 cwd（用户级为空）。
func (s *Server) mcpTarget(w http.ResponseWriter, scope, cwd string) (string, bool) {
	if s.d.Mcp == nil {
		writeErr(w, "MCP 管理未启用", http.StatusServiceUnavailable)
		return "", false
	}
	switch scope {
	case mcp.ScopeUser:
		return "", true
	case mcp.ScopeProject:
		if cwd == "" {
			writeErr(w, "缺少 cwd", http.StatusBadRequest)
			return "", false
		}
		abs, err := s.authorizedCwd(cwd)
		if err != nil {
			s.writeCwdError(w, err)
			return "", false
		}
		return abs, true
	case "":
		writeErr(w, "缺少 scope", http.StatusBadRequest)
		return "", false
	default:
		writeErr(w, "未知作用域", http.StatusBadRequest)
		return "", false
	}
}

// writeMcpError 把 mcp 包的哨兵错误映射成状态码。
func writeMcpError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, mcp.ErrInvalidName), errors.Is(err, mcp.ErrInvalidSpec), errors.Is(err, mcp.ErrBadScope):
		writeErr(w, err.Error(), http.StatusBadRequest)
	case errors.Is(err, mcp.ErrNotFound):
		writeErr(w, err.Error(), http.StatusNotFound)
	case errors.Is(err, mcp.ErrDisabled):
		writeErr(w, err.Error(), http.StatusConflict)
	case errors.Is(err, mcp.ErrSymlink):
		writeErr(w, err.Error(), http.StatusForbidden)
	default:
		writeErr(w, err.Error(), http.StatusInternalServerError)
	}
}

// handleListMcp 列出用户级与项目级服务（含停用项）。
func (s *Server) handleListMcp(w http.ResponseWriter, r *http.Request) {
	if s.d.Mcp == nil {
		writeErr(w, "MCP 管理未启用", http.StatusServiceUnavailable)
		return
	}
	cwd := ""
	if raw := r.URL.Query().Get("cwd"); raw != "" {
		abs, err := s.authorizedCwd(raw)
		if err != nil {
			s.writeCwdError(w, err)
			return
		}
		cwd = abs
	}
	payload, err := s.d.Mcp.List(cwd)
	if err != nil {
		writeErr(w, "读取 MCP 配置失败: "+err.Error(), http.StatusInternalServerError)
		return
	}
	markBuiltinMcp(&payload)
	maskMcpHeaders(&payload)
	writeJSON(w, payload)
}

// markBuiltinMcp 给 ccweb 自己维护的服务打标（界面据此只留探测与启停）。
//
// 这个标记只在这里算：mcp 包不认识「哪些名字是内置的」，那属于装配/网关的事。
func markBuiltinMcp(payload *mcp.Payload) {
	for i := range payload.User {
		if isBuiltinMcp(payload.User[i].Scope, payload.User[i].Name) {
			payload.User[i].Builtin = true
		}
	}
}

// handleSaveMcp 新增或覆盖一条服务。
func (s *Server) handleSaveMcp(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Cwd    string     `json:"cwd"`
		Server mcp.Server `json:"server"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	cwd, ok := s.mcpTarget(w, body.Server.Scope, body.Cwd)
	if !ok {
		return
	}
	// 内置服务也不许编辑：改了下次启动被 EnsureCcwebMCP / EnsureBrowserMCP 覆盖回原样，中间那段时间
	// 会话里跑的是「用户以为改过、实际马上会消失」的配置。启停仍然开放（那是暂存语义）。
	if isBuiltinMcp(body.Server.Scope, body.Server.Name) {
		writeErr(w, "内置服务由 ccweb 自动维护（内置增强 / 内置浏览器 / 内置搜索 / 内置生图），不能编辑；需要临时关掉请用「停用」",
			http.StatusConflict)
		return
	}
	body.Server = s.restoreMcpSecrets(cwd, body.Server)
	saved, err := s.d.Mcp.Save(cwd, body.Server)
	if err != nil {
		writeMcpError(w, err)
		return
	}
	// 回包也要掩码：它带着刚写下去的真值，原样回给浏览器等于绕开列表那条限制。
	// 头、Env 与 URL query 三处都要（企业微信的 apikey 在 URL 里，stdio 服务的
	// token 常放在 Env 里）。
	maskHeaders(saved.Headers)
	maskHeaders(saved.Env)
	saved.URL = maskURLSecrets(saved.URL)
	writeJSON(w, saved)
}

// handleDeleteMcp 删除一条服务（停用暂存里的同名条目一并删掉）。
func (s *Server) handleDeleteMcp(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	cwd, ok := s.mcpTarget(w, q.Get("scope"), q.Get("cwd"))
	if !ok {
		return
	}
	// 内置服务（ccweb / ccweb-browser / ccweb-web）删不得：删掉之后模型立刻
	// 没有那些工具，下次启动 Ensure*MCP 又原样写回来——用户看到的是「删了又自己长出来」。
	// 只想暂时关掉就用「停用」（写进暂存文件，重启后仍然保持）。
	if isBuiltinMcp(q.Get("scope"), q.Get("name")) {
		writeErr(w, "内置服务由 ccweb 自动维护（内置增强 / 内置浏览器 / 内置搜索 / 内置生图），不能删除；需要临时关掉请用「停用」",
			http.StatusConflict)
		return
	}
	if err := s.d.Mcp.Delete(cwd, q.Get("scope"), q.Get("name")); err != nil {
		writeMcpError(w, err)
		return
	}
	writeJSON(w, map[string]bool{"ok": true})
}

// handleSetMcpEnabled 停用 / 启用一条服务。
func (s *Server) handleSetMcpEnabled(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Cwd     string `json:"cwd"`
		Scope   string `json:"scope"`
		Name    string `json:"name"`
		Enabled bool   `json:"enabled"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&body); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	cwd, ok := s.mcpTarget(w, body.Scope, body.Cwd)
	if !ok {
		return
	}
	if err := s.d.Mcp.SetEnabled(cwd, body.Scope, body.Name, body.Enabled); err != nil {
		writeMcpError(w, err)
		return
	}
	// 时间线 MCP 的启停会改变 settings.timeline_active（前端据此决定显示时间线
	// 还是回退到原生任务面板），推一次设置变更让所有在线设备重拉。
	if body.Scope == mcp.ScopeUser && body.Name == TimelineMCPServer {
		s.BroadcastSettingsChanged()
	}
	writeJSON(w, map[string]bool{"ok": true})
}

// handleProbeMcp 探一次连通性。只认已保存的服务名。
func (s *Server) handleProbeMcp(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Cwd   string `json:"cwd"`
		Scope string `json:"scope"`
		Name  string `json:"name"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&body); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	cwd, ok := s.mcpTarget(w, body.Scope, body.Cwd)
	if !ok {
		return
	}
	res, err := s.d.Mcp.Probe(cwd, body.Scope, body.Name)
	if err != nil {
		writeMcpError(w, err)
		return
	}
	writeJSON(w, res)
}

// ---- 远程 MCP 的 OAuth 授权 ----
//
// 三条路由（/api/mcp/auth、/api/mcp/auth/callback、/api/mcp/logout）都只是**转发**：
// 真正的 OAuth 在 claude 子进程里（动态客户端注册、PKCE、资源指示器、元数据发现），
// 凭据落在 $HOME/.claude/.credentials.json 的 mcpOAuth 下。我们不读那个文件、也不写它。
//
// 为什么不自己实现：那套东西涉及四个 RFC，且要随各家的授权服务器行为漂移；
// 而 CLI 已经把 `mcp_authenticate` / `mcp_oauth_callback_url` / `mcp_clear_auth` /
// `mcp_reconnect` 四个控制请求做好了（实测 2.1.333 的 notion / linear / 钉钉全线可用）。
//
// **控制请求只能发给活着的会话**：它走的是那个 claude 子进程的 stdin/stdout。所以授权
// 的前提是「有一条会话在跑」——界面上如实说清，不做「临时起一个会话」那种隐藏副作用
// （那会多占一个常驻槽位，还会在侧栏凭空多一条对话）。

// mcpCallbackURL 按本次请求的通道算出 OAuth 回调地址。
//
// 必须是**绝对地址**（授权服务器只认它），且要能真的打开我们的 SPA：unix 通道是
// `<origin><baseurl>/oauth/mcp/callback`，TCP 通道是 `<origin>/oauth/mcp/callback`。
// origin 取自请求的 Host —— 与 `runtimeBase()` 在前端做的事同一个口径，避免
// 「用户从哪个地址进来、就回哪个地址」之外的第三种可能。
//
// 各家授权服务器对回调地址的限制（实测，2026-12）：
//   - Notion / Linear / 钉钉：接受任意 https，也接受 http://localhost；
//   - 飞书 / 腾讯文档：只接受 localhost 或自家域名 —— NAS 部署下走不通，
//     所以界面上对这两家走 Header 凭据（TAT / token）而不是 OAuth。
func (s *Server) mcpCallbackURL(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	// 前置网关注入的协议头优先：反代把 TLS 终结在外面时 r.TLS 是 nil，
	// 而授权服务器拿到的 redirect_uri 必须与浏览器地址栏一致。
	if p := r.Header.Get("X-Forwarded-Proto"); p == "https" || p == "http" {
		scheme = p
	}
	host := r.Host
	if host == "" {
		return ""
	}
	return scheme + "://" + host + s.baseOf(r) + "/oauth/mcp/callback"
}

// mcpSession 取一条活着的会话。没有就回 409 —— 让界面提示「先打开一条对话」，
// 而不是假装授权成功了。
func (s *Server) mcpSession(w http.ResponseWriter, id string) (*session.Session, bool) {
	id = strings.TrimSpace(id)
	if id == "" {
		writeErr(w, "缺少会话 id", http.StatusBadRequest)
		return nil, false
	}
	sess, ok := s.d.Manager.Get(id)
	if !ok {
		writeErr(w, "该对话没有在运行，先打开它再授权", http.StatusConflict)
		return nil, false
	}
	return sess, true
}

// mcpSessionForAuth 是回调路径上的取会话：进程没了就**把它拉起来**。
//
// 为什么不能直接用 mcpSession：授权页开着的时候那条会话可能已经被空闲回收
// （默认 10 分钟，而 mcpAuthTTL 是 15 分钟）——用户在手机上慢慢扫码，回来时
// 进程早没了。这时直接把 409 丢给用户是错的：他刚刚点的「同意」是有效的，
// 只是换 token 的那一步没了收件人。
//
// 重开走的是 `--resume 同一个 id`（`Manager.Resume`），与「切回一条对话」同一条
// 路径：id 不变、转录与上下文都还在，只是多一次冷启动。**不能 StartFresh**：
// 那会把同一条对话当成新的空壳，丢掉它原本的上下文（这里有转录，Resume 一定可行）。
//
// 只给回调路径用：发起授权（handleMcpAuth）仍然要求会话已经在跑，不在跑就如实
// 告诉用户「先打开一条对话」——那一步是用户主动点的，他能立刻重来；而回调落在
// 另一台设备上，他没机会重来。
func (s *Server) mcpSessionForAuth(w http.ResponseWriter, id string) (*session.Session, bool) {
	id = strings.TrimSpace(id)
	if id == "" {
		writeErr(w, "缺少会话 id", http.StatusBadRequest)
		return nil, false
	}
	if sess, ok := s.d.Manager.Get(id); ok {
		return sess, true
	}
	// 进程不在了：cwd 只能从 conversations.json 的元数据取（`Manager.List()` 只反映
	// 活着的进程，回收之后那里已经没有这条了）。有条目才重开——它同时还说明这条对话
	// 本来就存在，`--resume` 才可能成功。
	if s.d.Conversations == nil {
		writeErr(w, "发起授权的那条对话已经不在运行，请重新发起", http.StatusGone)
		return nil, false
	}
	rec, ok := s.d.Conversations.Get(id)
	if !ok || rec.Cwd == "" || rec.Deleted || rec.Archived || rec.SupersededBy != "" {
		// 已删除 / 归档 / 被 /clear 取代的对话不能再被回调顺手拉起来。
		writeErr(w, "发起授权的那条对话已经不在了，请重新发起", http.StatusGone)
		return nil, false
	}
	// 工作区可能已经被撤销授权：那种情况下重开必然失败，这里先挡，给出真正的原因。
	if _, err := s.authorizedCwd(rec.Cwd); err != nil {
		writeErr(w, "那条对话的工作区已不在授权范围内，请重新发起", http.StatusGone)
		return nil, false
	}
	mode := s.conversationMode(id, "")
	// 权限档位与模式同理：漏掉它会让回调拉起的那条对话退回全局默认档位，
	// 而它记录的沙箱配置（例如「仅查看」）本来是用户明确选的。
	permMode := s.conversationPermissionMode(id, "")
	// 模型也按这条对话记录的那份起：全局 Selected 只决定新建会话，回调拉起
	// 一条跑着「DeepSeek」的对话不该顺手把它换成刚在别处选中的那家。
	ref := s.conversationModelRef(id, manager.ModelRef{})
	if _, err := s.d.Manager.ResumeWithModel(id, rec.Cwd, ref, permMode, mode); err != nil {
		writeErr(w, "发起授权的那条对话已结束，重新拉起失败："+err.Error(), http.StatusConflict)
		return nil, false
	}
	sess, ok := s.d.Manager.Get(id)
	if !ok {
		writeErr(w, "发起授权的那条对话已结束，重新拉起后仍不可用", http.StatusConflict)
		return nil, false
	}
	return sess, true
}

// handleMcpAuth 发起一次授权，返回浏览器要打开的地址。
//
// 只接受已保存的服务名：不允许请求里带 URL 进来——那等于给这条路由开了「让 claude
// 去连任意地址并走一遍 OAuth」的口子。先保存、再授权。
func (s *Server) handleMcpAuth(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID     string `json:"id"`
		Scope  string `json:"scope"`
		Name   string `json:"name"`
		Cwd    string `json:"cwd"`
		Origin string `json:"origin"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&body); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	sess, ok := s.mcpSession(w, body.ID)
	if !ok {
		return
	}
	cwd, ok := s.mcpTarget(w, body.Scope, body.Cwd)
	if !ok {
		return
	}
	srv, err := s.d.Mcp.Find(cwd, body.Scope, body.Name)
	if err != nil {
		writeMcpError(w, err)
		return
	}
	if srv.Disabled {
		writeErr(w, "这条服务处于停用状态，先「启用」再授权", http.StatusConflict)
		return
	}
	if srv.Type != mcp.TypeHTTP && srv.Type != mcp.TypeSSE {
		writeErr(w, "只有 http / sse 类型的服务需要授权", http.StatusBadRequest)
		return
	}
	// 回调地址优先用请求里显式给的那一个（前端按 runtimeBase() 拼的更准：反代的
	// X-Forwarded-Proto 不一定有），拿不到才按请求头自己算。
	redirect := strings.TrimSpace(body.Origin)
	if redirect == "" {
		redirect = s.mcpCallbackURL(r)
	}
	auth, err := sess.MCPAuthenticate(srv.Name, redirect)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadGateway)
		return
	}
	// 记下这次授权：回调落在哪台设备上都无所谓，state 会把我们带回这条会话。
	s.mcpAuth.put(auth.State, mcpPendingAuth{ID: sess.ID, Name: srv.Name})
	writeJSON(w, map[string]any{
		"auth_url":        auth.AuthURL,
		"callback_port":   auth.CallbackPort,
		"redirect_scheme": auth.RedirectScheme,
		"redirect_uri":    redirect,
	})
}

// handleMcpAuthCallback 把浏览器的回调地址交给 CLI 换 token，然后重连。
//
// 重连是必须的：状态是连接时算的，拿到新 token 不会自动重连（实测授权后
// mcp_status 仍是 needs-auth）。重连失败不影响授权本身（token 已经存下了），
// 所以把它降级成一句 note 而不是整体报错。
func (s *Server) handleMcpAuthCallback(w http.ResponseWriter, r *http.Request) {
	var body struct {
		// **只接受 callback_url，不接受调用方自带的 id / name**。
		//
		// 这两条曾经被接受（「同一个浏览器里完成的授权，发起方自己知道 id」），但那
		// 让整条路由的鉴权前提失效：它不挂 `s.authed`（手机扫码那台设备没有我们的
		// 登录令牌），安全性本来全靠 state——而「请求里有 id 就不查 state」等于把
		// state 绕过去了。于是任何人无需密码即可 `POST {id: <已知 UUID>, name: x,
		// callback_url: ...}`，让 mcpSessionForAuth 按 `--resume` 把那条对话的
		// claude 进程拉起来（每个约 176MB），既能耗尽常驻会话槽，也能把别人没在看
		// 的对话唤醒。**前端从来只发 callback_url**（见 McpCallbackPage），所以这条
		// 分支没有任何生产调用方，纯攻击面。
		CallbackURL string `json:"callback_url"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10)).Decode(&body); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	callback := strings.TrimSpace(body.CallbackURL)
	if callback == "" {
		writeErr(w, "缺少 callback_url", http.StatusBadRequest)
		return
	}
	// 一律拿 state 反查发起授权的会话：这是这条路由唯一的身份来源。
	state := oauthStateOf(callback)
	p, ok := s.mcpAuth.peek(state)
	if !ok {
		writeErr(w, "这次授权已过期或无法识别（请回到设置里重新发起）", http.StatusGone)
		return
	}
	// 服务名来自 state 表（服务端自己记的），不是请求体——先校验再碰会话，
	// 顺序与「先算会话再验名字」相反：注定要被拒的请求不该去起进程。
	if !mcp.ValidName(p.Name) {
		writeErr(w, "非法的服务名", http.StatusBadRequest)
		return
	}
	sess, ok := s.mcpSessionForAuth(w, p.ID)
	if !ok {
		return
	}
	if err := sess.MCPSubmitOAuthCallback(p.Name, callback); err != nil {
		// state 对不上时 CLI 会说「belongs to a different sign-in attempt」，
		// 这条表里的那一条还留着——用户可以再点一次授权。
		writeErr(w, err.Error(), http.StatusBadGateway)
		return
	}
	// 兑现了才删：失败的那次留着还能重试。
	s.mcpAuth.take(state)
	out := map[string]any{"ok": true}
	if err := sess.MCPReconnect(p.Name); err != nil {
		out["note"] = "授权已完成，但重连失败：" + err.Error()
	}
	writeJSON(w, out)
}

// oauthStateOf 从回调地址里取 state。取不到返回空串（CLI 那边会报错，这里不猜）。
func oauthStateOf(callbackURL string) string {
	u, err := url.Parse(callbackURL)
	if err != nil {
		return ""
	}
	return u.Query().Get("state")
}

// handleMcpLogout 清除某个服务的授权。
//
// **必须有活着的会话**：`mcp_clear_auth` 是控制请求，走的是那个 claude 子进程的
// stdin——没有进程就没有收件人。与回调路径不同，这里是用户在界面上主动点的，
// 回 409「先打开那条对话」是他能立刻照做的动作，所以不做「自动重开」。
func (s *Server) handleMcpLogout(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&body); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	if !mcp.ValidName(body.Name) {
		writeErr(w, "非法的服务名", http.StatusBadRequest)
		return
	}
	sess, ok := s.mcpSession(w, body.ID)
	if !ok {
		return
	}
	if err := sess.MCPClearAuth(body.Name); err != nil {
		writeErr(w, err.Error(), http.StatusBadGateway)
		return
	}
	if err := sess.MCPReconnect(body.Name); err != nil {
		// 断开之后重连失败很正常（现在它需要授权了），不是错误。
		writeJSON(w, map[string]any{"ok": true, "note": "已断开"})
		return
	}
	writeJSON(w, map[string]any{"ok": true})
}

// handleMcpStatus 返回这个会话里各 MCP 服务的连接状态。
//
// 这是「授权过没有」的唯一权威答案：设置页自己的 POST initialize 探测只能说明地址
// 通不通，`connected` / `needs-auth` 只有会话里的 CLI 知道。
func (s *Server) handleMcpStatus(w http.ResponseWriter, r *http.Request) {
	sess, ok := s.mcpSession(w, r.URL.Query().Get("id"))
	if !ok {
		return
	}
	list, err := sess.MCPStatus()
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadGateway)
		return
	}
	if list == nil {
		list = []session.MCPStatusEntry{}
	}
	writeJSON(w, map[string]any{"servers": list})
}

// ---- 请求头里的凭据 ----
//
// `headers` 里装的就是凭据：企业微信的 apikey、腾讯会议的 token、飞书的 TAT。
// 它写在 `.claude.json` 里是明文（claude 自己就按明文读），但**不能原样回给浏览器**：
// 这一页在局域网里，任何拿到访问密码的人一拉 `GET /api/mcp` 就能看见全部 token。
// 与 settings 的「密钥只回是否设置」是同一条规矩。
//
// 掩码是**双向**约定：
//   - 列表回来时值变成 mcpSecretMask，前端原样回填；
//   - 保存时值仍等于 mcpSecretMask 的项，沿用它原来的真值；值被清空（`KEY=`）表示删掉这一项。
// 所以「不动它」= 沿用，「留空」= 删除，两个动作都能表达，也不需要第二个接口。

// mcpSecretMask 是凭据的占位。用一串固定字符而不是空串：空串在「沿用旧值」
// 与「删掉这一项」之间分不清。
//
// **必须是 URL 安全的纯字母**：它也会出现在 URL 的 query 里（企业微信的 `?apikey=`），
// 而那一段会被 `url.Values.Encode` 编码——圆点变成 `%E2%80%A2…`、星号变成 `%2A%2A…`，
// 用户看到的是一串转义而不是「这里有个被藏起来的值」。只留字母数字就没有这个问题。
const mcpSecretMask = "redacted"

// maskMcpHeaders 把 payload 里所有凭据替换成掩码：请求头的值 + URL 里的敏感 query。
func maskMcpHeaders(payload *mcp.Payload) {
	maskServerSecrets(&payload.User)
	maskServerSecrets(&payload.Project)
}

func maskServerSecrets(list *[]mcp.Server) {
	for i := range *list {
		maskHeaders((*list)[i].Headers)
		// **env 也是凭据**：stdio 服务的密钥惯例就是放环境变量（`GITHUB_TOKEN`
		// 这类），而 `mcp.Server.Env` 是正常配置项。只掩 headers 的话，任何拿到
		// 访问密码的人一拉 `GET /api/mcp` 就能看见全部 token——这正是 headers
		// 那条规矩要挡的事，只是换了个位置。
		maskHeaders((*list)[i].Env)
		(*list)[i].URL = maskURLSecrets((*list)[i].URL)
	}
}

func maskHeaders(h map[string]string) {
	for k, v := range h {
		if v != "" {
			h[k] = mcpSecretMask
		}
	}
}

// urlSecretKeys 是「放在 query 里的凭据」的参数名。
//
// 企业微信就是这种形态：`…/bot/msg?apikey=xxx`（官方给的配置就是整条 URL）。
// 只掩请求头的话，这条 apikey 会原样出现在 `GET /api/mcp` 的响应里 —— 那和
// 把 token 放在 header 里泄漏是同一件事，只是换了个位置。
//
// **按名字白名单，不按「看起来像密码」猜**：query 里还有很多无害参数
// （`?transport=sse`、`?mcpId=1050`），掩掉它们会让用户认不出这是哪个服务。
var urlSecretKeys = map[string]bool{
	"apikey":       true,
	"api_key":      true,
	"key":          true,
	"token":        true,
	"access_token": true,
	"secret":       true,
	"password":     true,
}

// rawQueryReplace 逐段改原始 query，**只替换命中的键的值**，其余一个字节都不动。
//
// 为什么不用 `url.Values` 读改写：`Encode()` 会重排参数顺序、还会把 `%20` 改写成
// `+`（实测 `?apikey=k&z=%20a` → `?apikey=MASK&z=+a`）。而这条 URL 会被前端原样
// 回填进编辑框、下一次保存再原样写回配置——用户只是看了一眼列表，他自己填的那段
// query 就被改写了。所以按 `&` 切开逐段判断，命中的只换值。
//
// `want` 是「值得改」的判据（键名 + 解码后的值）；`next` 给出新值。
func rawQueryReplace(raw string, want func(key, val string) bool, next func(key, val string) string) (string, bool) {
	parts := strings.Split(raw, "&")
	changed := false
	for i, part := range parts {
		if part == "" {
			continue
		}
		eq := strings.IndexByte(part, '=')
		if eq < 0 {
			continue
		}
		rawKey, rawVal := part[:eq], part[eq+1:]
		key, err := url.QueryUnescape(rawKey)
		if err != nil {
			continue
		}
		val, err := url.QueryUnescape(rawVal)
		if err != nil {
			continue
		}
		if !want(key, val) {
			continue
		}
		v := next(key, val)
		if v == val {
			continue
		}
		parts[i] = rawKey + "=" + url.QueryEscape(v)
		changed = true
	}
	return strings.Join(parts, "&"), changed
}

// maskURLSecrets 把 URL 里敏感 query 的值换成掩码；其余**逐字节原样保留**。
func maskURLSecrets(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.RawQuery == "" {
		return raw
	}
	masked, changed := rawQueryReplace(u.RawQuery,
		func(k, v string) bool { return urlSecretKeys[strings.ToLower(k)] && v != "" },
		func(_, _ string) string { return mcpSecretMask },
	)
	if !changed {
		return raw
	}
	// 重新拼回原样的 URL（只换 RawQuery，其余字段照抄解析结果）。
	out := *u
	out.RawQuery = masked
	out.ForceQuery = false
	return out.String()
}

// mergeURLSecrets 把前端提交的 URL 与磁盘上的旧 URL 合并：query 里的掩码换回真值。
//
// 与 mergeMcpHeaders 同一套语义：掩码 = 沿用旧值；旧记录里也没有这个键时**整段删掉**
// （凭空写一串掩码或者留一个 `apikey=` 进配置都更糟——claude 会真的拿它去连）。
func mergeURLSecrets(inURL, oldURL string) string {
	if !strings.Contains(inURL, mcpSecretMask) {
		return inURL
	}
	newU, err := url.Parse(inURL)
	if err != nil {
		return inURL
	}
	oldU, _ := url.Parse(oldURL)
	var oldQ url.Values
	if oldU != nil {
		oldQ = oldU.Query()
	}

	parts := strings.Split(newU.RawQuery, "&")
	out := parts[:0]
	for _, part := range parts {
		if part == "" {
			continue
		}
		eq := strings.IndexByte(part, '=')
		if eq < 0 {
			out = append(out, part)
			continue
		}
		rawKey, rawVal := part[:eq], part[eq+1:]
		key, err := url.QueryUnescape(rawKey)
		if err != nil {
			out = append(out, part)
			continue
		}
		val, err := url.QueryUnescape(rawVal)
		if err != nil || val != mcpSecretMask {
			out = append(out, part)
			continue
		}
		// 这一段是掩码：换回旧值，旧记录里没有就整段丢掉。
		if prev := oldQ.Get(key); prev != "" {
			out = append(out, rawKey+"="+url.QueryEscape(prev))
		}
	}
	newU.RawQuery = strings.Join(out, "&")
	newU.ForceQuery = false
	return newU.String()
}

// mergeMcpHeaders 把请求里的 headers 与旧记录合并。
//
// 入参 in 是前端提交的（值可能是掩码），old 是磁盘上那条（真值）。
// 返回合并结果与「是否需要提示用户」——不需要提示，直接返回结果即可。
func mergeMcpHeaders(in, old map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]string, len(in))
	for k, v := range in {
		v = strings.TrimSpace(v)
		switch {
		case v == mcpSecretMask:
			// 掩码 = 沿用旧值。旧记录里没有这个键时留空，交给下面的分支丢掉——
			// 凭空写一串掩码进配置比没有更糟（claude 会真的把它发出去）。
			if prev, ok := old[k]; ok && prev != "" {
				out[k] = prev
			}
		case v == "":
			// 空值 = 删掉这一项（不写 key）。
		default:
			out[k] = v
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// restoreMcpSecrets 把一条待保存的服务里的掩码换成磁盘上的真值。
//
// 在 mcp.Manager.Save 之前调用：Save 只认识「这一份就是最终内容」，把掩码留在里面
// 会真的写成六个圆点，下一次会话就用这个假 token 去连。
func (s *Server) restoreMcpSecrets(cwd string, in mcp.Server) mcp.Server {
	if len(in.Headers) == 0 && len(in.Env) == 0 && !strings.Contains(in.URL, mcpSecretMask) {
		return in
	}
	var oldHeaders, oldEnv map[string]string
	var oldURL string
	if prev, err := s.d.Mcp.Find(cwd, in.Scope, in.Name); err == nil {
		oldHeaders = prev.Headers
		oldEnv = prev.Env
		oldURL = prev.URL
	}
	if strings.Contains(in.URL, mcpSecretMask) {
		in.URL = mergeURLSecrets(in.URL, oldURL)
	}
	in.Headers = mergeMcpHeaders(in.Headers, oldHeaders)
	// env 与 headers 同一套双向语义（`redacted` = 沿用旧值、空值 = 删除这项）。
	in.Env = mergeMcpHeaders(in.Env, oldEnv)
	return in
}
