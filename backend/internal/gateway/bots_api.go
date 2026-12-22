// IM 机器人（钉钉 / QQ）的 HTTP 接口与投递。
//
// 这一层只做三件事：
//   - 配置（平台 / AppID / 密钥 / 启用）与聊天绑定存在 internal/bot 的 bots.json；
//   - 绑定是「聊天 → 工作区」：**对话由机器人在该工作区里自己建**，用户在 IM 里
//     说第一句话时才有那条对话（与自动化任务的 new-reuse 同一套语义）；
//   - 投递按与自动化任务同一套规则起会话（在跑就复用、有转录就 resume、没有就
//     StartFresh），并走 `conversationMode / conversationPermissionMode /
//     conversationModelRef` 取这条对话自己的启动参数——**不能拿全局默认**，
//     否则一条「仅查看」的对话被 IM 一投递就变成可写。
//
// 轮末回复靠 `pendingTurn` 那条链路：投递时记一条 pendingTurn，回合结束时
// finishPendingTurn 统一消费，再交给 supervisor 读答案发回平台。
package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"ccweb/backend/internal/agent/manager"
	"ccweb/backend/internal/agent/protocol"
	"ccweb/backend/internal/bot"
	"ccweb/backend/internal/conversation"
	"ccweb/backend/internal/history"
	"ccweb/backend/internal/project"
)

// botDefaultsReq 是机器人收到消息时「新对话按什么设置起」。
//
// 这几项在配置机器人时填一次，之后 IM 那边来消息就直接用：那条路上没有「新对话页」，
// 能拿到的只有 chat id 和用户那句话。
type botDefaultsReq struct {
	Workspace      string `json:"workspace"`
	PermissionMode string `json:"permission_mode"`
	Provider       string `json:"provider"`
	Model          string `json:"model"`
	Effort         string `json:"effort"`
	Mode           string `json:"mode"`
	// ApproveInChat 是「单聊里发带按钮的审批卡」。群聊永远只提醒（见 bot.Supervisor）。
	ApproveInChat bool `json:"approve_in_chat"`
	// Media 是入站媒体的预算（零值用默认：10 MiB / 9 个，与 dsh 同）。
	Media *botMediaLimitsReq `json:"media"`
}

// botMediaLimitsReq 是入站媒体预算的 JSON 形状。
type botMediaLimitsReq struct {
	MaxBytes int `json:"max_bytes"`
	MaxItems int `json:"max_items"`
}

// botAccessReq 是访问控制的 JSON 形状。
type botAccessReq struct {
	Mode         string   `json:"mode"`
	AllowedUsers []string `json:"allowed_users"`
	AllowedChats []string `json:"allowed_chats"`
	GroupMode    string   `json:"group_mode"`
	DenyCommands bool     `json:"deny_commands"`
}

func botAccessOf(req *botAccessReq) bot.AccessPolicy {
	if req == nil {
		return bot.AccessPolicy{}
	}
	return bot.AccessPolicy{
		Mode:         req.Mode,
		AllowedUsers: req.AllowedUsers,
		AllowedChats: req.AllowedChats,
		GroupMode:    req.GroupMode,
		DenyCommands: req.DenyCommands,
	}
}

func botAccessReqOf(p bot.AccessPolicy) *botAccessReq {
	return &botAccessReq{
		Mode:         p.Mode,
		AllowedUsers: append([]string(nil), p.AllowedUsers...),
		AllowedChats: append([]string(nil), p.AllowedChats...),
		GroupMode:    p.GroupMode,
		DenyCommands: p.DenyCommands,
	}
}

// botCreateReq 是新增机器人。
type botCreateReq struct {
	Platform string `json:"platform"`
	Label    string `json:"label"`
	AppID    string `json:"app_id"`
	Secret   string `json:"secret"`
	// Domain 只对飞书有意义（feishu / lark）。
	Domain   string          `json:"domain"`
	Enabled  bool            `json:"enabled"`
	Defaults *botDefaultsReq `json:"defaults"`
	Access   *botAccessReq   `json:"access"`
}

// botUpdateReq 是修改机器人；secret 留空或等于脱敏串表示不修改。
type botUpdateReq struct {
	Label    string          `json:"label"`
	AppID    string          `json:"app_id"`
	Secret   string          `json:"secret"`
	Domain   string          `json:"domain"`
	Enabled  bool            `json:"enabled"`
	Defaults *botDefaultsReq `json:"defaults"`
	Access   *botAccessReq   `json:"access"`
}

// bindingReq 是新增 / 修改一条聊天绑定。
//
// ConversationID 只有前端「把已有对话接上」时才带（老语义），正常路径只给 Workspace。
type bindingReq struct {
	BotID          string `json:"bot_id"`
	ChatID         string `json:"chat_id"`
	Kind           string `json:"kind"`
	Title          string `json:"title"`
	Workspace      string `json:"workspace"`
	ConversationID string `json:"conversation_id"`
}

// handleListBots 返回全部机器人（密钥已脱敏）与待接入聊天。
func (s *Server) handleListBots(w http.ResponseWriter, _ *http.Request) {
	if s.d.Bots == nil {
		writeErr(w, "IM 机器人未启用", http.StatusServiceUnavailable)
		return
	}
	list := s.d.Bots.List()
	out := make([]bot.PublicBot, 0, len(list))
	for _, b := range list {
		out = append(out, b.Public())
	}
	writeJSON(w, map[string]any{
		"bots":      out,
		"platforms": bot.Platforms,
	})
}

// handleCreateBot 新增一条机器人并立即按新配置重连。
func (s *Server) handleCreateBot(w http.ResponseWriter, r *http.Request) {
	if s.d.Bots == nil {
		writeErr(w, "IM 机器人未启用", http.StatusServiceUnavailable)
		return
	}
	var req botCreateReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	if _, ok := bot.AdapterFor(strings.TrimSpace(req.Platform)); !ok {
		writeErr(w, "不支持的平台", http.StatusBadRequest)
		return
	}
	defaults, err := s.botDefaults(req.Defaults)
	if err != nil {
		writeBotDefaultsErr(w, err)
		return
	}
	created, err := s.d.Bots.Add(bot.Bot{
		ID:       mustUUID(),
		Platform: strings.TrimSpace(req.Platform),
		Label:    req.Label,
		AppID:    req.AppID,
		Domain:   strings.TrimSpace(req.Domain),
		Secret:   req.Secret,
		Enabled:  req.Enabled,
		Defaults: defaults,
		Access:   botAccessOf(req.Access),
	})
	if err != nil {
		writeErr(w, err.Error(), http.StatusBadRequest)
		return
	}
	if s.d.BotsSupervisor != nil {
		s.d.BotsSupervisor.Reload(created.ID)
	}
	writeJSON(w, created.Public())
}

// handleUpdateBot 修改一条机器人；改了启用状态或密钥就重连。
func (s *Server) handleUpdateBot(w http.ResponseWriter, r *http.Request) {
	if s.d.Bots == nil {
		writeErr(w, "IM 机器人未启用", http.StatusServiceUnavailable)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "缺少 id", http.StatusBadRequest)
		return
	}
	var req botUpdateReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	// 脱敏串原样交回来 = 用户没动密钥框。
	secret := strings.TrimSpace(req.Secret)
	prev, hasPrev := s.d.Bots.Get(id)
	if hasPrev && (secret == "" || secret == maskFor(prev)) {
		secret = ""
	}
	// **没带 defaults 时沿用已存的那份**，不是清空。
	//
	// 这条接口同时被界面（每次都交全量）和脚本 / 旧客户端（只改 label 或 enabled）
	// 调用。零值 BotDefaults 在这里意味着「把默认工作区、权限、模型全抹掉」——
	// 那会让机器人下一次收到消息时回一句「还没配置默认工作区」，而调用方只改了名字。
	rawDefaults := req.Defaults
	if rawDefaults == nil && hasPrev {
		rawDefaults = &botDefaultsReq{
			Workspace:      prev.Defaults.Workspace,
			PermissionMode: prev.Defaults.PermissionMode,
			Provider:       prev.Defaults.Provider,
			Model:          prev.Defaults.Model,
			Effort:         prev.Defaults.Effort,
			Mode:           prev.Defaults.Mode,
			ApproveInChat:  prev.Defaults.ApproveInChat,
			Media: &botMediaLimitsReq{
				MaxBytes: prev.Defaults.Media.MaxBytes,
				MaxItems: prev.Defaults.Media.MaxItems,
			},
		}
	}
	rawAccess := req.Access
	if rawAccess == nil && hasPrev {
		// 与 defaults 同一条：只改 label / enabled 的旧客户端不该把访问控制清回开放。
		rawAccess = botAccessReqOf(prev.Access)
	}
	defaults, err := s.botDefaults(rawDefaults)
	if err != nil {
		writeBotDefaultsErr(w, err)
		return
	}
	updated, err := s.d.Bots.Update(id, bot.Bot{
		Label:    req.Label,
		AppID:    req.AppID,
		Secret:   secret,
		Domain:   req.Domain,
		Enabled:  req.Enabled,
		Defaults: defaults,
		Access:   botAccessOf(rawAccess),
	})
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, bot.ErrNotFound) {
			code = http.StatusNotFound
		}
		writeErr(w, err.Error(), code)
		return
	}
	if s.d.BotsSupervisor != nil {
		s.d.BotsSupervisor.Reload(id)
	}
	writeJSON(w, updated.Public())
}

// botDefaults 校验并折算机器人默认设置。
//
// 工作区必须**已授权**：它就是 agent 之后能读写的那棵树，不校验等于给 IM 入口开了
// 一个绕过工作区围栏的后门（约定 11）。
//
// 权限档位与模型不在这里校验取值是否「在当前那套集合里」：沙箱开关一改集合就变，
// 用户配好的 `workspaceEdit` 在沙箱关掉时会由 manager 收敛成原生档（那是既有行为），
// 在这里拒绝反而会让「改了沙箱开关」连带把机器人配置变成存不进去。
func (s *Server) botDefaults(req *botDefaultsReq) (bot.BotDefaults, error) {
	var out bot.BotDefaults
	if req == nil {
		return out, nil
	}
	out = bot.BotDefaults{
		PermissionMode: strings.TrimSpace(req.PermissionMode),
		Provider:       strings.TrimSpace(req.Provider),
		Model:          strings.TrimSpace(req.Model),
		Effort:         strings.TrimSpace(req.Effort),
		Mode:           strings.TrimSpace(req.Mode),
		ApproveInChat:  req.ApproveInChat,
		Media:          botMediaLimitsOf(req.Media),
	}
	ws := strings.TrimSpace(req.Workspace)
	if ws == "" {
		return out, nil
	}
	abs, err := project.Validate(ws)
	if err != nil {
		return bot.BotDefaults{}, err
	}
	if err := s.ensureCwdAuthorizedReal(abs); err != nil {
		// 只借 errCwdForbidden 做「该回 403」的标记，正文用底层原因原样（它自己已经
		// 说了「目录未授权：请先在左侧「工作区」里添加该目录」）。拼进 fmt.Errorf
		// 会变成「目录未授权: 目录未授权：…」。
		return bot.BotDefaults{}, cwdForbidden{err}
	}
	out.Workspace = abs
	return out, nil
}

// botMediaLimitsOf 把请求里的媒体预算折成 bot.InboundLimits；nil 表示用默认。
func botMediaLimitsOf(req *botMediaLimitsReq) bot.InboundLimits {
	if req == nil {
		return bot.InboundLimits{}
	}
	return bot.InboundLimits{MaxBytes: req.MaxBytes, MaxItems: req.MaxItems}
}

// cwdForbidden 把「目录未授权」包成可判定的错误，正文仍是底层原因（不重复文案）。
type cwdForbidden struct{ err error }

func (e cwdForbidden) Error() string { return e.err.Error() }
func (e cwdForbidden) Unwrap() error { return errCwdForbidden }

// writeBotDefaultsErr 把 botDefaults 的错误映射成状态码。
func writeBotDefaultsErr(w http.ResponseWriter, err error) {
	code := http.StatusBadRequest
	if errors.Is(err, errCwdForbidden) {
		code = http.StatusForbidden
	}
	writeErr(w, err.Error(), code)
}

// handleDeleteBot 删除机器人（停止连接）。
func (s *Server) handleDeleteBot(w http.ResponseWriter, r *http.Request) {
	if s.d.Bots == nil {
		writeErr(w, "IM 机器人未启用", http.StatusServiceUnavailable)
		return
	}
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		writeErr(w, "缺少 id", http.StatusBadRequest)
		return
	}
	if s.d.BotsSupervisor != nil {
		s.d.BotsSupervisor.StopBot(id)
	}
	if err := s.d.Bots.Remove(id); err != nil {
		code := http.StatusInternalServerError
		if errors.Is(err, bot.ErrNotFound) {
			code = http.StatusNotFound
		}
		writeErr(w, err.Error(), code)
		return
	}
	// 机器人没了，它名下所有绑定的标记都要消失（那几条对话的来源已不成立）。
	s.BroadcastConversationsChanged()
	writeJSON(w, map[string]bool{"ok": true})
}

// handleBindChat 新增 / 更新一条聊天绑定（聊天 → 工作区）。
func (s *Server) handleBindChat(w http.ResponseWriter, r *http.Request) {
	if s.d.Bots == nil {
		writeErr(w, "IM 机器人未启用", http.StatusServiceUnavailable)
		return
	}
	var req bindingReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&req); err != nil {
		writeErr(w, "请求体解析失败: "+err.Error(), http.StatusBadRequest)
		return
	}
	botID := strings.TrimSpace(req.BotID)
	if botID == "" {
		writeErr(w, "缺少 bot_id", http.StatusBadRequest)
		return
	}
	workspace := strings.TrimSpace(req.Workspace)
	convID := strings.TrimSpace(req.ConversationID)
	// 绑定目标必须已授权：IM 入口不能成为绕过工作区围栏的后门（约定 11）。
	//
	// 两条路都要校验：
	//   - workspace：机器人之后在这个目录里新建对话，等于把「能在哪儿写文件」交给它；
	//   - conversation_id：老语义（直接绑一条现成对话），cwd 从 conversations.json 读。
	if workspace != "" {
		abs, err := project.Validate(workspace)
		if err != nil {
			writeErr(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := s.ensureCwdAuthorizedReal(abs); err != nil {
			writeErr(w, err.Error(), http.StatusForbidden)
			return
		}
		workspace = abs
	}
	if convID != "" && s.d.Conversations != nil {
		rec, ok := s.d.Conversations.Get(convID)
		if !ok {
			writeErr(w, "要绑定的对话不存在", http.StatusBadRequest)
			return
		}
		if rec.Archived || rec.Deleted {
			writeErr(w, "要绑定的对话已归档或已删除", http.StatusBadRequest)
			return
		}
		if rec.Cwd == "" {
			writeErr(w, "要绑定的对话没有工作目录", http.StatusBadRequest)
			return
		}
		abs, err := project.Validate(rec.Cwd)
		if err != nil {
			writeErr(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := s.ensureCwdAuthorizedReal(abs); err != nil {
			writeErr(w, err.Error(), http.StatusForbidden)
			return
		}
		if workspace == "" {
			workspace = abs
		}
	}
	bind, err := s.d.Bots.Bind(botID, bot.Binding{
		ChatID:         req.ChatID,
		Kind:           req.Kind,
		Title:          req.Title,
		Workspace:      workspace,
		ConversationID: convID,
	})
	if err != nil {
		code := http.StatusBadRequest
		if errors.Is(err, bot.ErrNotFound) {
			code = http.StatusNotFound
		}
		writeErr(w, err.Error(), code)
		return
	}
	// 侧栏那一行的「机器人对话」标记是**反查绑定现算**的（见 markConversationOrigins），
	// 所以绑定 / 换绑之后要推一次列表：不推的话那条对话的标记要等下一次别的刷新才出现
	// （换绑时旧对话上的标记也同样清不掉）。
	s.BroadcastConversationsChanged()
	writeJSON(w, bind)
}

// handleUnbindChat 删除一条绑定。
func (s *Server) handleUnbindChat(w http.ResponseWriter, r *http.Request) {
	if s.d.Bots == nil {
		writeErr(w, "IM 机器人未启用", http.StatusServiceUnavailable)
		return
	}
	botID := strings.TrimSpace(r.URL.Query().Get("bot_id"))
	bindID := strings.TrimSpace(r.URL.Query().Get("id"))
	if botID == "" || bindID == "" {
		writeErr(w, "缺少 bot_id 或 id", http.StatusBadRequest)
		return
	}
	if err := s.d.Bots.Unbind(botID, bindID); err != nil {
		code := http.StatusInternalServerError
		if errors.Is(err, bot.ErrNotFound) {
			code = http.StatusNotFound
		}
		writeErr(w, err.Error(), code)
		return
	}
	// 解绑之后那条对话不再是「从聊天来的」，标记要跟着消失（现算，只有重拉才反映）。
	s.BroadcastConversationsChanged()
	writeJSON(w, map[string]bool{"ok": true})
}

// DeliverBotChat 实现 bot.Deliverer：把一条 IM 消息投进它对应的对话。
//
// 起会话的规则与 DeliverScheduledTask 完全一致（那边是「没人看着的投递」的模板）：
// 已在跑复用；有转录 ResumeWithModel；没有转录 StartFreshWithModel。
//
// **没有对话就当场新建一条**（在机器人的默认工作区里）：IM 那条路上没有「新对话页」，
// 用户在群里 @ 一下，我们能拿到的只有 chat id 和那句话——工作区、权限档位、模型全部
// 来自机器人配置里的默认值（req 的那几项）。新建出来的对话与自动化任务 new-reuse
// 造的一样：首条消息就是 IM 里那句话，标题先给聊天名（转录落盘后会被首条消息顶掉）。
func (s *Server) DeliverBotChat(ctx context.Context, req bot.DeliverRequest) (bot.DeliverResult, error) {
	if s.d.Manager == nil {
		return bot.DeliverResult{}, errors.New("会话管理未启用")
	}
	text := strings.TrimSpace(req.Text)
	// 正文为空但有附件是合法的（只发了一张图）；两者都空才是空消息。
	if text == "" && len(req.Attachments) == 0 {
		return bot.DeliverResult{}, errors.New("消息为空")
	}

	// 群聊绑定可能还没写回（首次消息 / /new）：提前算出群记录键，给这次 spawn 的
	// claude 子进程带上，mcp-ccweb 才能在同一次会话里就提供 group_history / group_file。
	var groupEnv []string
	if req.Kind == "group" && s.d.Bots != nil {
		if owner, ok := s.d.Bots.Get(req.BotID); ok {
			if key := bot.GroupHistoryKeyFor(owner, req.ChatID); key != "" {
				groupEnv = []string{"CCWEB_GROUP_HISTORY_KEY=" + key}
			}
		}
	}
	setSessionEnv := func(id string) {
		if len(groupEnv) == 0 || id == "" || s.d.Manager == nil {
			return
		}
		if setter, ok := s.d.Manager.(interface{ SetSessionEnv(string, []string) }); ok {
			setter.SetSessionEnv(id, groupEnv)
		}
	}

	id := strings.TrimSpace(req.ConversationID)
	cwd := ""
	if id != "" {
		// 已绑定的对话：存在、未归档、目录已授权，三者都要过。
		if s.d.Conversations != nil {
			rec, ok := s.d.Conversations.Get(id)
			switch {
			case !ok:
				// 记录还没落盘（机器人刚建的那条、这一轮还没结束）或已经被清理。
				// **不能一律当成「没有对话」**：记录要等轮末才由 finishPendingTurn 写，
				// 而群里连发两句时第二条就落在这个窗口里——那样会再开一条新对话，
				// 同一段对话被劈成两条。还活着（进程在跑 / 转录已落盘）就继续用它。
				info, live := s.d.Manager.Get(id)
				switch {
				case live:
					cwd = info.Cwd
				case s.hasTranscript(id):
					// 转录在、进程不在：目录按默认工作区起（下面那段算 abs）。
				default:
					id = ""
				}
			case rec.Deleted:
				id = ""
			case rec.Archived:
				// 归档是用户显式的动作：说清楚原因，不要偷偷换一条新对话把上下文丢掉。
				return bot.DeliverResult{}, errors.New("这条聊天对应的对话已归档，恢复后才能接收消息")
			default:
				cwd = rec.Cwd
			}
		}
	}

	// 目录以**对话自己的 cwd** 为准（`--resume` 按 cwd 编码找转录，对不上必然回
	// 「No conversation found with session ID」）；没有对话时才用默认工作区。
	workspace := strings.TrimSpace(req.Workspace)
	if cwd != "" {
		workspace = cwd
	}
	if workspace == "" {
		return bot.DeliverResult{}, errors.New("这个机器人还没配置默认工作区")
	}
	abs, err := project.Validate(workspace)
	if err != nil {
		return bot.DeliverResult{}, err
	}
	if err := s.ensureCwdAuthorizedReal(abs); err != nil {
		return bot.DeliverResult{}, err
	}

	var info manager.Info
	created := false
	if id == "" {
		// 首次：在这个工作区里按机器人的默认设置新建一条对话，之后一直复用
		// （见 SetBindingConversation）。权限档位是进程启动参数——IM 里没有人能点
		// 审批卡，所以它必须是用户在 BOT 页显式选过的那一档（默认「仅查看」）。
		newID, err := manager.NewUUID()
		if err != nil {
			return bot.DeliverResult{}, err
		}
		setSessionEnv(newID)
		ref := manager.ModelRef{Provider: req.Provider, Model: req.Model, Effort: req.Effort, Set: req.Model != ""}
		// 权限档位空串交给 manager：它会按沙箱开关取设置里那一份默认
		// （见 manager.createWith 的那三级回落）。这里不重复实现一遍。
		info, err = s.d.Manager.StartFreshWithModel(newID, abs, ref, req.PermissionMode, req.Mode)
		if err != nil {
			return bot.DeliverResult{}, err
		}
		id = newID
		created = true
	} else {
		// 模式 / 权限档位 / 模型都跟着对话走：IM 投递不能把用户选好的档位换回全局默认
		// （沙箱是进程启动参数，静默换掉就是「仅查看」突然能写文件）。
		mode := s.conversationMode(id, "")
		permMode := s.conversationPermissionMode(id, "")
		ref := s.conversationModelRef(id, manager.ModelRef{})
		if _, ok := s.d.Manager.Get(id); ok {
			// 已经在跑，直接复用。补上会话描述：后面 `touchConversation(info)` 要用
			// 它（空 info 会让元数据不刷新，Provider/Model 等也写不回去）。
			if cur, ok := s.conversationInfo(id); ok {
				info = cur
			}
		} else {
			setSessionEnv(id)
			if s.hasTranscript(id) {
				info, err = s.d.Manager.ResumeWithModel(id, abs, ref, permMode, mode)
			} else {
				info, err = s.d.Manager.StartFreshWithModel(id, abs, ref, permMode, mode)
			}
		}
		if err != nil {
			return bot.DeliverResult{}, err
		}
	}

	sess, ok := s.d.Manager.Get(id)
	if !ok {
		return bot.DeliverResult{}, errors.New("会话启动后不可用")
	}
	// **投递之前**记下游标：投完之后转录里已经有这一轮的用户消息与部分回答，
	// 从那时再数行数会把本轮的答案漏在窗口之外。
	since := s.answerTailFor(id)
	// 媒体（IM 里发来的图片 / 文件）走与 Web 端发送同一条路：图片进原生 image block
	// （模型直接看到），文件落成只读副本、消息里给路径让模型自己 Read。
	//
	// **路径必须在这里建**（而不是在 bot 包里）：可读副本的硬链接由 attachstore 管，
	// 而它挂在网关的 Deps 上（见 `readableAttachmentPath`）。不建路径也能跑，只是
	// 文本文件会被整份内联进上下文、图片没有可供改图 / 交给子代理的磁盘位置。
	atts := s.botAttachments(id, req.Attachments)
	s.NoteTurnStart(sess.CurrentID(), sess.Cwd)
	promptID, err := sess.PromptWithAttachmentsID(text, atts)
	if err != nil {
		return bot.DeliverResult{}, err
	}
	// 气泡：IM 那边说的话也要出现在正开着这条对话的界面上（写 stdin 之后立刻广播，
	// 理由与 ws 那条 prompt 一样——见 broadcastPromptEchoText）。
	//
	// topic 用**会话当前 id**：`/clear` 之后 CLI 换了 id，订阅早就搬到新 topic 上，
	// 按对话 id 广播会没人收。
	s.broadcastPromptEchoText(sess, text, promptID, atts, false)

	// 新建的对话标题先给聊天名（转录落盘后会被首条消息顶掉，那是正常结果）；
	// 已有对话不需要补标题，只把「有人在等答案」记下来。
	title := ""
	if created {
		title = strings.TrimSpace(req.Title)
	}
	s.watchPendingTurn(id, pendingTurn{title: title, cwd: abs})
	if created {
		// 与 DeliverScheduledTask 同一条分支：新建的对话**不 touch**——它还没有
		// 转录，落一条记录会留下 `--resume` 不起来的幽灵条目（见 AGENTS 4.4）。
		// 转录已经落盘的话标题现在就能写（多数情况写不上，等轮末由
		// finishPendingTurn 补）。
		if s.d.Conversations != nil && s.hasTranscript(id) {
			now := time.Now()
			_ = s.d.Conversations.Ensure(conversation.Record{
				ID: id, Cwd: abs, Title: title, CreatedAt: now, LastActive: now, LastMessageAt: now,
				Provider: info.Provider, Model: info.Model, Effort: info.Effort,
			})
		}
		s.BroadcastConversationsChanged()
	} else {
		// 投递的是一条**用户没在场的消息**，但它确实是这条对话的新活动：
		// 列表时间要跟着走，否则侧栏里那一行会一直停在旧时间上。
		s.touchConversation(info)
		s.noteConversationMessage(id, time.Now())
	}
	s.touchWorkspace(abs)
	return bot.DeliverResult{SessionID: id, ConversationID: id, Since: since}, nil
}

// botAttachments 把 IM 投递带来的媒体钉成可读副本，折成对话附件。
//
// 与 Web 端 `decodeAttachments` 走同一个落点（`readableAttachmentPath` → attachstore
// 的 `Pin`），理由也相同：**路径一旦进了消息正文就与转录同寿**，所以必须登记
// `sent:` 永久引用，否则草稿引用一消失，历史对话里那条路径就永远 404。
//
// 这里**不再校验类型与体积**：那些在 bot 包里已经做过（`toAttachment`，与前端
// `decodeAttachments` 同一组数字），而 `Attachments` 只可能来自那条路——IM 的上行
// 载荷是我们自己折出来的，不是浏览器直传的。
func (s *Server) botAttachments(sessionID string, in []protocol.Attachment) []protocol.Attachment {
	if len(in) == 0 {
		return nil
	}
	out := make([]protocol.Attachment, 0, len(in))
	for _, a := range in {
		// 复制一份再补 Path：in 是调用方的切片，就地改会让「同一条消息被重投」
		// 这类路径拿到上一次的路径。
		att := a
		att.Path = s.readableAttachmentPath(sessionID, a.Name, a.MediaType, a.Data)
		out = append(out, att)
	}
	return out
}

// boundToBotChat 判断这条对话是否绑定过某个 IM 聊天。
//
// 只有绑定过的对话才值得做「轮末推回 IM」那套记账（取游标要扫转录）。
// 与 `PushTurnEnd` 里的判断同源，这里只是让调用方能在取游标之前就跳过。
func (s *Server) boundToBotChat(conversationID string) bool {
	if s.d.BotsSupervisor == nil || conversationID == "" {
		return false
	}
	return s.d.BotsSupervisor.BoundToChat(conversationID)
}

// OnBotTurnEnd 挂一个「一轮正常结束」的监听（bot.Deliverer 的 OnTurnEnd）。
func (s *Server) OnBotTurnEnd(fn func(sessionID string)) {
	s.botTurnEndMu.Lock()
	s.botTurnEnds = append(s.botTurnEnds, fn)
	s.botTurnEndMu.Unlock()
}

// SetBotTurnEnd 是 OnBotTurnEnd 的别名（装配层按 bot.Deliverer.OnTurnEnd 调用）。
func (s *Server) SetBotTurnEnd(fn func(string)) { s.OnBotTurnEnd(fn) }

// SetBotSupervisor 在 supervisor 建好之后回填（两者互相依赖，只能分两步：
// supervisor 要拿网关当 Deliverer，而网关的「新增/改/删机器人就重连」要拿 supervisor）。
//
// 回填到 Deps.BotsSupervisor 而不是另存一个字段：处理函数（create/update/delete）
// 读的就是那一份，两处各存一个只会出现「一边有、一边空」的半接线状态——症状是
// 改了机器人配置但长连接一直不重连。
func (s *Server) SetBotSupervisor(sup *bot.Supervisor) {
	s.d.BotsSupervisor = sup
	// 读答案的函数在网关这一侧：转录格式的知识全部在 internal/history。
	sup.UseAnswerProvider(s.AnswerProvider())
	// 出站图片解析也在网关这一侧：按对话 cwd 做工作区围栏并读字节。
	sup.UseMediaProvider(s.MediaProvider())
	s.OnBotTurnEnd(sup.OnSessionTurnEnd)
	// IM 审批：回包走会话的 ReplyPermission（它持有抢占与广播），
	// 通知由 supervisor 按绑定表决定发到哪个聊天。
	sup.SetApprover(s)
	sup.SetPermissionNotifier(permissionNotifier{s})
}

func (s *Server) notifyBotTurnEnd(sid string) {
	s.botTurnEndMu.Lock()
	fns := append([]func(string){}, s.botTurnEnds...)
	s.botTurnEndMu.Unlock()
	for _, fn := range fns {
		fn(sid)
	}
}

// answerTailFor 返回转录当前行数（投递前记游标）。
//
// 读不出来时回 0：那等于「从第一行读答案」，最坏是把上一轮的回答再发一遍，
// 比一个数字都不发要好（用户至少知道机器人在回话）。
func (s *Server) answerTailFor(id string) int {
	if s.d.HistoryDir == "" || id == "" {
		return 0
	}
	t, err := history.LoadAnswerAfter(s.d.HistoryDir, id, 0)
	if err != nil {
		return 0
	}
	return t.Lines
}

// AnswerProvider 返回 supervisor 读答案要用的函数（装配层接上）。
//
// 放在网关里而不是 bot 包直接读：转录格式的知识全部在 internal/history，
// bot 包不该再解析一遍 jsonl——那会变成第二份「哪些行算用户消息」的镜像。
func (s *Server) AnswerProvider() bot.AnswerProvider {
	return bot.AnswerProvider{
		After: func(dir, id string, since int) (string, error) {
			t, err := history.LoadAnswerAfter(dir, id, since)
			return t.Text, err
		},
	}
}

// maskFor 返回一条机器人密钥的脱敏串（与前端拿到的同一个值）。
func maskFor(b bot.Bot) string { return b.Public().SecretMask }

// mustUUID 生成一个新 id；随机数不可用时返回空串，由调用方报错。
// 这里不复用 manager.NewUUID：那个返回 error，而机器人 id 不合法只会在 Add
// 里撞上「平台 + AppID 唯一」之前的空 id 校验，没必要多一条错误路径。
func mustUUID() string {
	id, err := manager.NewUUID()
	if err != nil {
		return ""
	}
	return id
}
