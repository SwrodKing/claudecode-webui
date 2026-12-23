package gateway

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/history"
	"ccweb/backend/internal/project"
	"ccweb/backend/internal/settings"
	"ccweb/backend/internal/translate"
	"ccweb/backend/internal/webui"
)

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, map[string]any{"ok": true})
}

// handleInfo 返回前端启动所需的环境信息。
func (s *Server) handleInfo(w http.ResponseWriter, r *http.Request) {
	// 前端第一屏要判断「有没有装 claude」，这里顺手带一份精简状态，
	// 免得再发一次 /api/claude/status 才能决定弹不弹安装提示。
	//
	// 未装配部署管理时**不带这两个字段**：前端据此区分"确实没装"与"这套部署不
	// 走托管安装"，否则会误弹一个装不了东西的安装提示。
	ch := channelOf(r)
	tcpPort, tcpListening, tcpErr := s.TCPStatus()
	debugAddr, debugListening := s.DebugStatus()
	body := map[string]any{
		"version": s.d.Cfg.Version,
		// base_url 是本次请求的有效前缀：unix 通道是网关前缀，TCP 通道为空。
		"base_url":       s.baseOf(r),
		"socket":         s.d.Cfg.AdminSock,
		"claude_bin":     s.d.Manager.Binary(),
		"claude_version": s.d.ClaudeVersion,
		"projects_root":  s.d.ProjectsRoot,
		// trim_app 是飞牛里的 appname：前端打开授权页（openAppAuth）要带上它，
		// 后端调用 trim API 用的是同一个值，所以只从配置派生一份。
		"trim_app":           s.d.Cfg.TrimAppName,
		"data_dir":           s.d.Cfg.DataDir,
		"claude_home":        s.d.Cfg.ClaudeHome,
		"settings_file":      s.d.Cfg.SettingsFile,
		"workspaces_file":    s.d.Cfg.WorkspacesFile,
		"conversations_file": s.d.Cfg.ConversationsFile,
		"current_workspace": func() string {
			if s.d.Workspaces == nil {
				return ""
			}
			return s.d.Workspaces.Current()
		}(),
		// auth_required / auth_mode 都按「本次请求的通道」回答：同一个进程里
		// unix socket 免密、TCP 端口要密码，不能给一个全局答案。
		"auth_required": s.d.Guard.Required(ch),
		"auth_mode":     s.d.Guard.Mode(ch),
		// channel 让前端区分「本机网关入口」与「TCP 直连入口」：改访问密码后
		// 只有 TCP 入口需要把本地凭据一起换掉。
		"channel": channelName(ch),
		// TCP 直连通道的真实状态，供「设置 → 访问」显示「监听中 / 监听失败」。
		"tcp_port":      tcpPort,
		"tcp_listening": tcpListening,
		"tcp_error":     tcpErr,
		// 调试通道：开启时把实际监听的地址给前端，让「设置 → 访问」与诊断信息
		// 都能如实显示「这条会话走的是免密调试入口」。空串 = 调试模式没开。
		"debug_addr":      debugAddr,
		"debug_listening": debugListening,
		"frontend":        webui.HasIndex(),
		"max_sessions": func() int {
			// 上限是设置项（manager 与设置页共用同一个值）：这里不能回 config 的
			// 启动快照，否则界面上写着 6、实际按 8 拦。
			if s.d.Settings == nil {
				return settings.DefaultMaxSessions
			}
			return s.d.Settings.MaxSessions()
		}(),
		// claude 用户级 settings 的提问超时（never / 60s / 5m / 10m）：提问卡片据此提示
		// 「不回答的话 CLI 到点会自己收尾」。没配就是空串。
		"ask_question_timeout": askQuestionTimeout(s.d.Cfg.ClaudeHome),
		// 思考翻译单次提交的 UTF-16 上限：前端按它切片请求。
		"thinking_translation_max_chars": translate.MaxTextChars,
		"started_at":                     s.d.StartedAt,
	}
	if s.d.Claude != nil {
		st := s.d.Claude.Status()
		body["claude_installed"] = len(st.Installed) > 0
		body["claude_active"] = st.Active
	}
	writeJSON(w, body)
}

func (s *Server) handleListSessions(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, map[string]any{"sessions": s.d.Manager.List()})
}

type createSessionReq struct {
	Cwd            string `json:"cwd"`
	Model          string `json:"model"`
	PermissionMode string `json:"permission_mode"`
	// Provider / Effort 与 Model 一起构成「按哪一套模型设置起进程」。
	//
	// 它们只在两种情况下有意义：① 新建会话时显式指定（新对话页选的那一档）；
	// ② 恢复一条**记录里还没有模型**的对话（老对话、还没落元数据的空对话）。
	// 已有记录的对话一律读 conversations.json 里那份——全局 Selected 只决定新建，
	// 不能拿来改已有对话（否则列表里每一条的模型都会被一次切换带走）。
	Provider string `json:"provider,omitempty"`
	Effort   string `json:"effort,omitempty"`
	// Resume 非空时恢复该 id 对应的 claude 对话，而不是新建。
	Resume string `json:"resume,omitempty"`
	// Mode 是会话模式（standard / minimal）。空 = standard。
	//
	// 它只在**新建**时生效：模式是 `--bare` 这种启动参数，CLI 没有能改它的控制请求。
	// 恢复时以 conversations.json 里记的那份为准（见 handleCreateSession 的 resume
	// 分支），请求里带的值会被忽略——否则同一台设备上换个页面重开对话，模式就变了。
	Mode string `json:"mode,omitempty"`
}

func (s *Server) handleCreateSession(w http.ResponseWriter, r *http.Request) {
	var req createSessionReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	abs, err := project.Validate(req.Cwd)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	if err := s.ensureCwdAuthorizedReal(abs); err != nil {
		writeErr(w, err.Error(), http.StatusForbidden)
		return
	}
	// resume 的两种走法：claude 那边有转录才真 `--resume`；没有（还没发过消息的
	// 空对话、转录被删）就同 id 新建，否则 CLI 直接退出
	// （stderr: No conversation found with session ID: …），界面上就是一个永远
	// 起不来的对话，而 id 又不能换。
	resume := strings.TrimSpace(req.Resume)
	// 这次调用会不会**把一条已有对话的进程拉起来**：拉起来之后列表里那一行的
	// live/state 从「未运行」变成「活跃」，进程结束也有一次广播
	// （`NoteSessionClosed`），可「起来」这一次原来一条都没有——别的设备要等自己
	// 下次刷新列表才看得到，侧栏里那一行一直显示「未运行」。
	//
	// 只认「本来不在跑」：已经在跑的会话被再打开一次（切回同一条对话很常见）不该
	// 广播——每次推送都让所有连接重扫一遍全部转录（见 BroadcastConversationsChanged）。
	wasLive := false
	if resume != "" {
		_, wasLive = s.conversationInfo(resume)
	}
	hasTranscript := resume == "" || s.hasTranscript(resume)
	hasRecord := false
	// 恢复时的模式**只认 conversations.json 里记的那份**，不认请求里带的：
	// 模式是进程启动参数，用户选定之后就该跟着这条对话走到底。按请求来的话，
	// 同一台设备换个页面重开对话（bootstrap 的 resume 不带 mode）就会退回标准模式，
	// 界面上写着「极简」而模型突然能调 MCP 了。
	mode := manager.NormalizeMode(req.Mode)
	// 权限档位同理：记录里有就用记录里的。
	//
	// 这一条比会话模式更要紧——**沙箱配置是进程启动参数**（`--settings`），按哪个
	// 档位起决定了 denyWrite / allowUnsandboxed 会不会跟着回来。只看请求的话，
	// 「用户切了仅查看 → 空闲回收 → 重开」会退回全局默认，中间那一步静默失效，
	// 而界面上什么都没变。
	//
	// 记录为空（老对话 / 草稿态空对话）才用请求里的值，与 mode 那段同一条规则。
	//
	// 请求里那份要**先校验**：它现在真的会被前端用上（新对话页上临时选的那一档，
	// 见 store.newChatPermission）。认不出的值交给 manager 会被静默折成 `default`
	// ——用户以为自己选了「仅查看」，进程却在另一档上跑。挡在这里，界面还能收到 400。
	if req.PermissionMode != "" && !manager.IsValidPermissionMode(req.PermissionMode) {
		writeErr(w, "未知的权限档位: "+req.PermissionMode, http.StatusBadRequest)
		return
	}
	permissionMode := req.PermissionMode
	// 模型选择的优先级与模式 / 权限档位同一条：
	//   ① 记录里有的（conversations.json 的 provider/model/effort）——这是这条对话
	//      自己的选择，**必须原样沿用**；
	//   ② 记录里没有时，才用请求里带的那份（新对话页的选择、老对话）；
	//   ③ 都没有就交给 manager 回落设置里的全局默认（只该发生在新建会话上）。
	//
	// 全局 Selected 是**新建对话的默认值**，不是「当前模型」：拿它重开已有对话，
	// 用户在新对话里换一次模型，列表里每一条的模型都会跟着换（踩过）。
	ref := manager.ModelRef{Provider: req.Provider, Model: req.Model, Effort: req.Effort, Set: req.Model != ""}
	if resume != "" && s.d.Conversations != nil {
		if rec, ok := s.d.Conversations.Get(resume); ok {
			if rec.Deleted {
				writeErr(w, "该对话已删除", http.StatusConflict)
				return
			}
			if rec.Cwd != "" && filepath.Clean(rec.Cwd) != abs {
				writeErr(w, "该对话属于其它工作目录", http.StatusConflict)
				return
			}
			hasRecord = true
			// **只有记录里真的写了模式才覆盖**：`rec.Mode` 为空说明这是老对话
			// （或记录先于 mode 字段建立），此时请求里带的那份才是有信息量的——
			// 无条件覆盖会把前端传上来的 `conv.mode` 抹成 standard。
			if rec.Mode != "" {
				mode = manager.NormalizeMode(rec.Mode)
			}
			if rec.PermissionMode != "" {
				permissionMode = rec.PermissionMode
			}
			// 记录里有模型就覆盖请求：切换模型时前端会先把新选择 PATCH 进记录，
			// 所以这里读到的就是新的那份；没有记录的请求（bootstrap 的 resume）
			// 也只会沿用记录，不会把全局默认顺手写上来。
			if rec.Model != "" {
				ref = manager.ModelRef{Provider: rec.Provider, Model: rec.Model, Effort: rec.Effort, Set: true}
			}
		}
	}
	var info manager.Info
	switch {
	case resume == "":
		info, err = s.d.Manager.CreateWithModel(abs, ref, permissionMode, mode)
	case hasTranscript:
		info, err = s.d.Manager.ResumeWithModel(resume, abs, ref, permissionMode, mode)
	default:
		info, err = s.d.Manager.StartFreshWithModel(resume, abs, ref, permissionMode, mode)
	}
	if err != nil {
		writeErr(w, err.Error(), http.StatusConflict)
		return
	}
	if resume != "" && (hasTranscript || hasRecord) {
		// 打开已有对话 = 一次「最近活跃」。**没转录又没有记录的**就是「刚点完
		// 新对话」：那一步绝不能落元数据，落下去就是一条没有转录、重启后
		// --resume 不起来的幽灵条目（见根 AGENTS.md「空对话不要落元数据」）。
		s.touchConversation(info)
	}
	s.touchWorkspace(abs)
	// 进程刚被拉起来：别的设备上那一行得从「未运行」变「活跃」。
	// **只在这条对话确实是由这次调用起出来的才推**（wasLive=false）——已经在跑的
	// 会话被反复打开不该推到每个连接上去重扫转录。
	//
	// 空对话（没有转录、走 StartFresh 同 id 新建）也走这里且必须推：进程同样真的
	// 起来了，而且它此前根本不在别人的列表里。
	if resume != "" && !wasLive {
		s.BroadcastConversationsChanged()
	}
	writeJSON(w, info)
}

// hasTranscript 报告 claude 是否已经为这条对话写过转录。
//
// HistoryDir 未配置（或 id 为空）时按「有」处理：宁可让 --resume 按老行为报错，
// 也不要把一条有历史的对话当新的起（那会丢掉上下文）。
func (s *Server) hasTranscript(id string) bool {
	if id == "" || s.d.HistoryDir == "" {
		return true
	}
	return history.TranscriptExists(s.d.HistoryDir, id)
}

// handleEnsureSession 兼容旧客户端：同目录已有存活会话则返回，没有则新建。
// 新版前端按对话 id 走 /api/session {resume}，不再用这个按目录 ensure 的入口。
func (s *Server) handleEnsureSession(w http.ResponseWriter, r *http.Request) {
	var req createSessionReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	abs, err := project.Validate(req.Cwd)
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	if err := s.ensureCwdAuthorizedReal(abs); err != nil {
		writeErr(w, err.Error(), http.StatusForbidden)
		return
	}
	info, err := s.d.Manager.Ensure(abs, req.Model, req.PermissionMode)
	if err != nil {
		writeErr(w, err.Error(), http.StatusConflict)
		return
	}
	s.touchWorkspace(abs)
	writeJSON(w, info)
}

func (s *Server) touchWorkspace(abs string) {
	if s.d.Workspaces != nil {
		s.d.Workspaces.Touch(abs)
	}
}

func (s *Server) handleCloseSession(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	if id == "" {
		writeErr(w, "missing id", http.StatusBadRequest)
		return
	}
	if err := s.d.Manager.Close(id); err != nil {
		writeErr(w, err.Error(), http.StatusNotFound)
		return
	}
	writeJSON(w, map[string]any{"ok": true, "id": id})
}

func (s *Server) handleListProjects(w http.ResponseWriter, r *http.Request) {
	entries, err := project.List(s.d.ProjectsRoot, project.DefaultLimit)
	if err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]any{"root": s.d.ProjectsRoot, "projects": entries})
}

func (s *Server) handleListHistory(w http.ResponseWriter, r *http.Request) {
	sessions, err := history.List(s.d.HistoryDir)
	if err != nil {
		writeErr(w, err.Error(), http.StatusInternalServerError)
		return
	}
	writeJSON(w, map[string]any{"history": sessions})
}

// managerInfo 便于测试断言。
func managerInfo(m []manager.Info) []manager.Info { return m }
