// 存储：IM 机器人配置、聊天绑定、去重记录与消息游标，一份 JSON 原子替换。
//
// 为什么一份文件而不是目录：机器人是**个位数**的量级，绑定是「这个群 ↔ 哪条对话」
// 的几行表；整份读改写最简单，也不必处理目录里出现半截文件。
// 与 schedules.json 同一个取舍（见 internal/schedule/store.go 的包注释）。
//
// **密钥只在这一个文件里**：AppSecret / clientSecret 不写进 settings.json——
// 那份是界面「设置」页住的，里面已经有搜索密钥；机器人配置混进去之后，
// 「删掉一个机器人」与「改一项全局设置」就会写同一份文件，整份替换的粒度也更大。
package bot

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/atomicfile"
)

// 平台 id。
const (
	PlatformDingtalk = "dingtalk"
	PlatformQQ       = "qq"
	// PlatformLark 是飞书 / Lark（同一个平台的两个域名，见 Bot.Domain）。
	PlatformLark = "lark"
	// PlatformTelegram 是 Telegram 官方 Bot API（非 MTProto，见 telegram.go）。
	PlatformTelegram = "telegram"
	// PlatformWeixin 是微信个人号（官方「微信 ClawBot」通道，底层 iLink Bot 协议，见 weixin.go）。
	PlatformWeixin = "weixin"
)

// 平台顺序（界面上的卡片顺序）；未知平台不展示。
var Platforms = []string{PlatformDingtalk, PlatformLark, PlatformQQ, PlatformTelegram, PlatformWeixin}

// State 是一条绑定的连线状态。
const (
	// StateConnecting 正在建连（含刚启动、正在注册连接凭证）。
	StateConnecting = "connecting"
	// StateOnline 长连接在线、可以收消息。
	StateOnline = "online"
	// StateOffline 没在连：未启用、缺凭据、或连接失败等待重试。
	StateOffline = "offline"
	// StateError 最近一次连接出错（保留 last_error 供界面显示）。
	StateError = "error"
)

// 字段上限。密钥与 app id 是用户从平台后台复制的，按常见长度给宽松上限；
// 名称与提示语直接进界面与日志，收紧一点。
const (
	MaxLabelLen    = 60
	MaxAppIDLen    = 128
	MaxSecretLen   = 256
	MaxTitleLen    = 60
	MaxErrorLen    = 400
	MaxBindings    = 50
	MaxSeenRecords = 500
	// MaxWorkspaceLen 是默认工作区路径的长度上限（Linux PATH_MAX 的一半，够用且不会
	// 让整份配置被一行路径撑爆）。
	MaxWorkspaceLen = 2048
)

// ErrNotFound 表示机器人或绑定不存在。
var ErrNotFound = errors.New("bot: 不存在")

// Binding 是一条「某个 IM 聊天 → 某个工作区」的绑定。
//
// ChatID 是平台侧的会话标识（钉钉 conversationId / QQ 的 group_openid 或
// user_openid），kind 区分群聊与单聊。**允许列表**语义：只有这里列出的聊天
// 只是「这个聊天别用机器人默认那套设置」的覆盖——**收消息不依赖它**。
//
// 为什么绑**工作区**而不是绑一条现成的对话：用户在 IM 里说第一句话时，对话还不
// 存在——要绑一条现成的对话，他得先在 Web 端开一条、记住它的名字、再回来从下拉里
// 挑出来。绑工作区则只回答一个问题「这个群归哪个项目」，对话由机器人第一次收到
// 消息时在该工作区里新建，之后一直复用（与自动化任务的 `new-reuse` 同一套语义）。
//
// ConversationID 是**机器人自己建的那条对话**，首次投递后回填；用户不能手填。
// 老记录里可能只有 ConversationID（那时候绑的是对话），Workspace 为空——投递时
// 按对话记录里的 cwd 反推（见 gateway.DeliverBotChat），不必写迁移脚本。
//
// 群聊默认 `ReadOnly`：群里任何人都能说话，而 agent 有工作区读写权限，
// 不挡一下等于把工作区交给发一句话的人。单聊默认不设只读——那是用户自己。
type Binding struct {
	ID    string `json:"id"`
	BotID string `json:"bot_id"`
	// ChatID 是平台侧的会话 id。
	ChatID string `json:"chat_id"`
	// Kind 是 group / single。
	Kind string `json:"kind"`
	// Title 是平台上看到的聊天名（群名 / 对方昵称），只用于界面展示。
	Title string `json:"title,omitempty"`
	// Workspace 是这条聊天归属的工作区（绝对路径，必须已授权）。
	Workspace string `json:"workspace,omitempty"`
	// ConversationID 是机器人在这条聊天上建的那条对话（首次投递后回填）。
	ConversationID string `json:"conversation_id,omitempty"`
	// UserID 是这条聊天里**最后一次说话的人**在平台侧的 id（钉钉 senderStaffId /
	// 飞书 open_id）。钉钉单聊只能按 userId 寻址，而审批通知是「主动发的」——
	// 那时手上没有回调带来的 senderStaffId，只能靠这里记着的那一份。
	UserID string `json:"user_id,omitempty"`
	// LastMsgID 是这条聊天里最后一条用户消息的平台 id。
	//
	// **QQ 的被动回复靠它**：带 msg_id 发出去不占主动消息额度、也不受「用户关了
	// 主动推送」影响；不带就是主动消息，有严格频控，审批通知这种突发消息基本发不出去。
	LastMsgID string `json:"last_msg_id,omitempty"`
	// LastReplyToken 是「回复这条聊天最后一条消息要带回去的门票」。
	//
	// **微信 iLink 的 context_token**：它跟着每条入站消息走，回复时必须原样带回，
	// 而且**不能主动推送**（没有 context_token 就发不出去）。与 QQ 的 LastMsgID 同一个
	// 语义（被动回复凭据），只是微信的凭证与消息 id 不是同一个值，所以单独一列。
	LastReplyToken string `json:"last_reply_token,omitempty"`
	// ReadOnly 是保留字段（界面不暴露）；访问控制在 Access 里。
	ReadOnly bool `json:"read_only,omitempty"`
	// NextTitle 是 /new 指定给「下一条消息新建的那条对话」的标题。
	// 只在下一次投递新建对话时消费一次，随后清空。
	NextTitle string `json:"next_title,omitempty"`
	// CreatedAt 是绑定时间。
	CreatedAt time.Time `json:"created_at"`
}

// LarkUserAuth 是飞书用户身份授权的凭据（OAuth 设备流拿到的 user_access_token 家族）。
//
// 启用后，机器人的回答改用 user_access_token 发送——飞书客户端会按「智能体代发」
// 在消息下方展示应用头像与名称（管理员还要把「应用代发消息」设成「随消息展示」）。
// **token 是凭据，绝不回传前端**：Public 只给授权状态、用户名与过期时间。
//
// AccessToken 与 RefreshToken 都落在这份 bots.json 里（文件权限 0600，与 AppSecret
// 同一档）；RefreshToken 是一次性的，每次刷新都会换成新的，所以刷新后必须写回。
type LarkUserAuth struct {
	Enabled          bool      `json:"enabled,omitempty"`
	OpenID           string    `json:"open_id,omitempty"`
	Name             string    `json:"name,omitempty"`
	AccessToken      string    `json:"access_token,omitempty"`
	RefreshToken     string    `json:"refresh_token,omitempty"`
	ExpiresAt        time.Time `json:"expires_at,omitempty"`
	RefreshExpiresAt time.Time `json:"refresh_expires_at,omitempty"`
	Scope            string    `json:"scope,omitempty"`
	// NeedsReauth 表示 refresh_token 已失效/被撤销，需要用户重新授权。
	NeedsReauth bool `json:"needs_reauth,omitempty"`
}

// Bot 是一条机器人配置。
type Bot struct {
	ID       string `json:"id"`
	Platform string `json:"platform"`
	Label    string `json:"label"`
	// AppID 是平台应用 id（钉钉 clientId / QQ AppID / 飞书 App ID）。
	AppID string `json:"app_id"`
	// Domain 只对飞书有意义：feishu（open.feishu.cn）或 lark（open.larksuite.com）。
	//
	// **逐机器人而不是全局设置**：同一个人可能同时接国内版与国际版两个租户，
	// 而两者是两套 AppID / 密钥。其它平台忽略这个字段。
	Domain string `json:"domain,omitempty"`
	// Secret 是平台应用密钥（钉钉 clientSecret / QQ AppSecret / 飞书 App Secret）。**绝不回传前端**。
	Secret string `json:"secret,omitempty"`
	// LarkUser 是飞书用户身份授权（智能体代发）。其它平台忽略这个字段。
	LarkUser LarkUserAuth `json:"lark_user,omitempty"`
	// Enabled 关掉后停止长连接（配置保留）。
	Enabled bool `json:"enabled"`
	// Bindings 是「显式接进来的聊天」列表：给「某个群要单独指定工作区 / 权限」用。
	//
	// **不是收消息的前提**：机器人收到任何聊天（群 / 单聊）的消息都会按 Defaults
	// 起一条对话——chat id 由平台在事件里给出，用户不需要、也没法提前填（QQ 的
	// openid 只能从收到的消息里拿）。这里的绑定只是「这个聊天别用默认那套」的覆盖。
	Bindings []Binding `json:"bindings,omitempty"`

	// Defaults 是这个机器人的默认对话设置：收到消息时按它起对话。
	Defaults BotDefaults `json:"defaults"`
	// Access 是访问控制（发送者 / 聊天白名单与聊天命令开关）。
	Access AccessPolicy `json:"access,omitempty"`

	// 以下是运行态，由 supervisor 回写；不进配置的写路径（Save 会忽略它们）。
	State      string    `json:"state,omitempty"`
	LastError  string    `json:"last_error,omitempty"`
	LastActive time.Time `json:"last_active,omitempty"`
}

// BotDefaults 是「机器人收到消息时，新对话按什么设置起」。
//
// 四项都在配置机器人时填一次，之后不用管：IM 那条路上没有「新对话页」，
// 用户在群里 @ 一下机器人，我们能拿到的只有 chat id 和那句话。
//
// 为什么必须显式给：工作区决定 agent 能在哪个目录里读写（不填就没法起会话）；
// 权限档位决定它问不问人——IM 里**没有人能点审批卡**，所以默认档位要是
// `readOnly` 这类不需要人值守的档，而不是「每步都问」（那样群里永远等不到回答）。
type BotDefaults struct {
	// Workspace 是默认工作区（绝对路径，必须已授权）。空 = 这个机器人还没配好。
	Workspace string `json:"workspace,omitempty"`
	// PermissionMode 是默认权限档位；空 = 沿用设置里的全局默认。
	PermissionMode string `json:"permission_mode,omitempty"`
	// Provider / Model / Effort 是默认模型；Model 空 = 沿用全局默认。
	Provider string `json:"provider,omitempty"`
	Model    string `json:"model,omitempty"`
	Effort   string `json:"effort,omitempty"`
	// Mode 是会话模式（standard / minimal）；空 = standard。
	Mode string `json:"mode,omitempty"`
	// ApproveInChat 表示「单聊里把审批卡发出来，让人在聊天里点允许 / 拒绝」。
	//
	// **默认关闭**，理由与「IM 里没有人能点审批卡」这条默认假设一致：开了之后
	// 一条没人看的单聊会挂住 CLI（进程与内存一直占着），而关着的时候权限档位
	// 本来就该选「仅查看 / 工作区内修改」这种不需要人值守的档。
	//
	// **群聊永远不发审批卡**（见 Supervisor.OnAction）：群里任何人点一下就是一次
	// 真实授权，而 agent 有工作区读写权限。群聊只发一条「去 Web 端处理」的提醒。
	ApproveInChat bool `json:"approve_in_chat,omitempty"`

	// Media 是入站媒体的预算（单个字节上限 / 一条消息最多几个）。
	//
	// 零值用 `NormalizeInboundLimits` 的默认（10 MiB / 9 个，与 dsh 的
	// `media.maxBytes` / `media.maxItems` 同一组数字）。**逐机器人可配**而不是全局
	// 常量：群聊与私聊的媒体体量差得远，而且云端平台自己也有上限（Telegram 20MB）。
	Media InboundLimits `json:"media,omitempty"`
}

// Seen 是一条「这个平台事件已经处理过」的记录，用于去重。
//
// 钉钉的机器人回调是 fire-and-forget（不会因超时重推），但 QQ 明确说「相同
// msg_id 可能重复推送」；而且我们自己断线重连后也会收到平台补发的一批。
type Seen struct {
	Key string    `json:"key"`
	At  time.Time `json:"at"`
}

// ConversationCursor 记录「某条对话最近的答案在第几行」，避免每次轮末都整份回放。
type ConversationCursor struct {
	// Line 是上次读到的转录行数（整份 jsonl 的物理行，含被过滤的行）。
	Line int `json:"line"`
	// UpdatedAt 是这次读的时间。
	UpdatedAt time.Time `json:"updated_at"`
}

// PendingDelivery 是一条「回合已投递、回复还没发出」的持久化记录（崩溃 / 重启补发用）。
//
// 只存路由与游标，不存机器人密钥（按 BotID 回查）；ID 唯一标识这一条待回复，
// 覆盖时生成新 ID，恢复方只能按自己读到的那条 ID 删除，避免误删新消息的记录。
type PendingDelivery struct {
	ID             string    `json:"id"`
	BotID          string    `json:"bot_id"`
	ChatID         string    `json:"chat_id"`
	Kind           string    `json:"kind"`
	UserID         string    `json:"user_id,omitempty"`
	MsgID          string    `json:"msg_id,omitempty"`
	ReplyToken     string    `json:"reply_token,omitempty"`
	ConversationID string    `json:"conversation_id"`
	SessionID      string    `json:"session_id"`
	Since          int       `json:"since"`
	At             time.Time `json:"at"`
}

// MaxPendingDeliveries 是持久化待回复记录的上限（超过时丢掉最旧的）。
const MaxPendingDeliveries = 100

// Config 是整份文件的形状（导出给前端的是 Public 视图，见 public.go）。
type Config struct {
	Bots   []Bot                         `json:"bots"`
	Seen   []Seen                        `json:"seen,omitempty"`
	Cursor map[string]ConversationCursor `json:"cursor,omitempty"`
	// Pending 是还没发出回复的轮次（重启后补发用）。
	Pending []PendingDelivery `json:"pending_deliveries,omitempty"`
}

// Store 是机器人与绑定的持久化存储（内存态 + 整份原子落盘）。
type Store struct {
	mu   sync.Mutex
	path string
	cfg  Config
}

// Open 读取配置文件；文件不存在时返回空配置（不是错误）。
func Open(path string) (*Store, error) {
	s := &Store{path: path}
	b, err := os.ReadFile(path)
	switch {
	case err == nil:
		if err := decodeJSON(b, &s.cfg); err != nil {
			return nil, fmt.Errorf("bot: 解析 %s: %w", path, err)
		}
		s.normalize()
	case errors.Is(err, os.ErrNotExist):
		// 首次启动：没有机器人。
	default:
		return nil, fmt.Errorf("bot: 读取 %s: %w", path, err)
	}
	return s, nil
}

// Path 返回配置文件路径。
func (s *Store) Path() string { return s.path }

// normalize 清理从磁盘读回来的东西：平台不认识、id 重复、绑定指向不存在的机器人。
func (s *Store) normalize() {
	known := make(map[string]bool, len(Platforms))
	for _, p := range Platforms {
		known[p] = true
	}
	bots := make([]Bot, 0, len(s.cfg.Bots))
	seenBot := make(map[string]bool)
	for _, b := range s.cfg.Bots {
		if !known[b.Platform] || b.ID == "" || seenBot[b.ID] {
			continue
		}
		seenBot[b.ID] = true
		b.State = StateOffline
		b.LastError = ""
		b.Access = sanitizeAccess(b.Access)
		b.Bindings = normalizeBindings(b.Bindings, b.ID)
		bots = append(bots, b)
	}
	s.cfg.Bots = bots
	if s.cfg.Cursor == nil {
		s.cfg.Cursor = map[string]ConversationCursor{}
	}
	pending := make([]PendingDelivery, 0, len(s.cfg.Pending))
	seenPending := make(map[string]bool, len(s.cfg.Pending))
	for _, p := range s.cfg.Pending {
		if strings.TrimSpace(p.ID) == "" || strings.TrimSpace(p.BotID) == "" ||
			strings.TrimSpace(p.ChatID) == "" || strings.TrimSpace(p.SessionID) == "" || seenPending[p.ID] {
			continue
		}
		seenPending[p.ID] = true
		pending = append(pending, p)
	}
	if len(pending) > MaxPendingDeliveries {
		pending = pending[len(pending)-MaxPendingDeliveries:]
	}
	s.cfg.Pending = pending
}

// normalizeBindings 清理绑定：至少要有工作区或对话其中一个（老记录只有对话）。
func normalizeBindings(in []Binding, botID string) []Binding {
	out := make([]Binding, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, b := range in {
		if b.ChatID == "" || b.ID == "" || seen[b.ChatID] {
			continue
		}
		if b.Workspace == "" && b.ConversationID == "" {
			continue
		}
		seen[b.ChatID] = true
		b.BotID = botID
		out = append(out, b)
	}
	return out
}

// List 返回全部机器人的副本（按创建顺序，界面上新加的排在后面）。
func (s *Store) List() []Bot {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Bot, len(s.cfg.Bots))
	for i, b := range s.cfg.Bots {
		out[i] = cloneBot(b)
	}
	return out
}

// Get 返回一条机器人。
func (s *Store) Get(id string) (Bot, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, b := range s.cfg.Bots {
		if b.ID == id {
			return cloneBot(b), true
		}
	}
	return Bot{}, false
}

// FindByBotChat 在某条机器人自己的绑定里按 chatID 查。
//
// 不同平台的 chat_id 空间互不相干，同平台两条机器人也可能被拉进同一个群：
// 全局只按 chatID 查会让靠后的那条机器人永远命中别人的绑定、每句话都新建对话。
func (s *Store) FindByBotChat(botID, chatID string) (Bot, Binding, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, b := range s.cfg.Bots {
		if b.ID != botID {
			continue
		}
		for _, bind := range b.Bindings {
			if bind.ChatID == chatID {
				return cloneBot(b), bind, true
			}
		}
	}
	return Bot{}, Binding{}, false
}

// FindByChat 找出「某个聊天由哪条机器人、哪个绑定服务」。
//
// 不按启用状态过滤：调用方（supervisor）只会在**已启用的机器人**的连接上收到消息，
// 而这里同时要能回答“这个聊天已经绑给谁了”（界面上判断冲突、显示绑定关系都用它）。
// 只看启用的会让“关掉的机器人占着的聊天”在绑定表里查不到，重复绑定就绕过了冲突检查。
func (s *Store) FindByChat(chatID string) (Bot, Binding, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, b := range s.cfg.Bots {
		for _, bind := range b.Bindings {
			if bind.ChatID == chatID {
				return cloneBot(b), bind, true
			}
		}
	}
	return Bot{}, Binding{}, false
}

// ConversationsInUse 返回所有绑定指向的对话 id（老式「绑对话」的记录）。
func (s *Store) ConversationsInUse() map[string]bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make(map[string]bool)
	for _, b := range s.cfg.Bots {
		for _, bind := range b.Bindings {
			if bind.ConversationID != "" {
				out[bind.ConversationID] = true
			}
		}
	}
	return out
}

// FindByConversation 找出「这条会话是从哪个聊天投出去的」。
//
// 审批通知要靠它回答一个问题：「这条会话的审批该发到哪儿」。**不按启用状态过滤**，
// 理由与 FindByChat 相同（关掉的机器人占着的绑定照样要能查到）。
func (s *Store) FindByConversation(convID string) (Bot, Binding, bool) {
	if convID == "" {
		return Bot{}, Binding{}, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, b := range s.cfg.Bots {
		for _, bind := range b.Bindings {
			if bind.ConversationID == convID {
				return cloneBot(b), bind, true
			}
		}
	}
	return Bot{}, Binding{}, false
}

// Add 新增一条机器人（id 由调用方生成）。平台与 app id 组合不允许重复。
func (s *Store) Add(b Bot) (Bot, error) {
	b.Defaults = normalizeDefaults(b.Defaults)
	access, err := normalizeAccess(b.Access)
	if err != nil {
		return Bot{}, err
	}
	b.Access = access
	b.Domain = normalizeDomain(b.Platform, b.Domain)
	// Telegram 的「Bot Token」是一整串 `<bot_id>:<secret>`，保存前拆成 AppID + Secret
	// （见 normalizeTelegramToken）。其它平台原样不动。
	normalizeTelegramToken(&b)
	if err := validateBot(&b); err != nil {
		return Bot{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, cur := range s.cfg.Bots {
		// 微信的 AppID 是扫码之后才有的 ilink_bot_id：没登录之前两边都空，
		// 不能拿空串去判重复（否则第二条微信机器人永远加不进来）。
		if cur.Platform == b.Platform && b.AppID != "" && cur.AppID == b.AppID {
			return Bot{}, fmt.Errorf("bot: 这个平台的 AppID 已经绑定过一条机器人")
		}
	}
	b.Bindings = nil
	b.State = StateOffline
	b.LastError = ""
	s.cfg.Bots = append(s.cfg.Bots, cloneBot(b))
	if err := s.saveLocked(); err != nil {
		s.cfg.Bots = s.cfg.Bots[:len(s.cfg.Bots)-1]
		return Bot{}, err
	}
	return b, nil
}

// Update 改一条机器人的基本字段与默认对话设置（不碰运行态、不碰绑定）。
//
// next 只取「可改的那几项」：ID / Platform 不可变（换平台等于换一条机器人），
// Bindings / State / LastError 由别处维护。
func (s *Store) Update(id string, next Bot) (Bot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := -1
	for i := range s.cfg.Bots {
		if s.cfg.Bots[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		return Bot{}, ErrNotFound
	}
	cur := cloneBot(s.cfg.Bots[idx])
	prevAppID, prevDomain := cur.AppID, cur.Domain
	cur.Label = strings.TrimSpace(next.Label)
	// 编辑时凭据框留空 = **不改**（不是清空）：
	//   - Telegram 只有一个 Bot Token 框，留空时 next.AppID 也是空的——拿它覆盖
	//     会把已存的 bot id 抹掉；
	//   - 有扫码的平台（微信 / QQ / 钉钉 / 飞书）凭据可以是扫码回填的，编辑表单里
	//     用户不会去动那两个框，留空同样表示「不改」。
	// 要换凭据就走扫码，或手工填新的。
	if strings.TrimSpace(next.AppID) != "" {
		cur.AppID = strings.TrimSpace(next.AppID)
	}
	if strings.TrimSpace(next.Secret) != "" {
		cur.Secret = strings.TrimSpace(next.Secret)
	}
	cur.Domain = normalizeDomain(cur.Platform, next.Domain)
	// 换了应用（AppID 或国内/国际域名）：旧应用的用户令牌对新应用无效，必须清掉，
	// 否则发送会拿着旧 UAT 一直失败、也不会触发重新授权。
	if cur.Platform == PlatformLark && (cur.AppID != prevAppID || cur.Domain != prevDomain) {
		cur.LarkUser = LarkUserAuth{}
	}
	cur.Enabled = next.Enabled
	cur.Defaults = normalizeDefaults(next.Defaults)
	access, err := normalizeAccess(next.Access)
	if err != nil {
		return Bot{}, err
	}
	cur.Access = access
	// 编辑时重新粘一整串 token 同样要拆（见 normalizeTelegramToken）。
	normalizeTelegramToken(&cur)
	if err := validateBot(&cur); err != nil {
		return Bot{}, err
	}
	for i, other := range s.cfg.Bots {
		if i != idx && other.Platform == cur.Platform && cur.AppID != "" && other.AppID == cur.AppID {
			return Bot{}, fmt.Errorf("bot: 这个平台的 AppID 已经绑定过一条机器人")
		}
	}
	cur.LastError = ""
	s.cfg.Bots[idx] = cur
	if err := s.saveLocked(); err != nil {
		return Bot{}, err
	}
	return cloneBot(cur), nil
}

// SetWeixinCredentials 把扫码登录拿到的凭据写回机器人（AppID = ilink_bot_id，
// Secret = bot_token）。只动这两个字段，不碰名称 / 默认设置 / 绑定。
//
// 为什么单独一个方法而不是再走一次 Update：Update 要前端交全量表单（名称、默认
// 设置…），而扫码是另一个入口——它只有凭据，拿零值表单去走 Update 会把用户配好
// 的工作区与模型清掉。落盘失败就把内存改动撤回来，否则界面显示「登录成功」而
// 重启后又变回「还没扫码」。
func (s *Store) SetWeixinCredentials(id, appID, secret string) (Bot, error) {
	return s.setCredentials(id, PlatformWeixin, appID, secret)
}

// SetQQCredentials 把扫码绑定拿到的凭据写回 QQ 机器人（AppID = bot_appid，
// Secret = 解密后的 client_secret）。与手工填的凭据完全等价。
//
// QQ 的扫码是「免手工抄 AppID / AppSecret」的捷径，所以它**不是唯一入口**：
// 手工填的那条路（Update）照旧可用，两条路最终都落到同一对字段上。
func (s *Store) SetQQCredentials(id, appID, secret string) (Bot, error) {
	return s.setCredentials(id, PlatformQQ, appID, secret)
}

// SetDingtalkCredentials 把扫码授权拿到的凭据写回钉钉机器人（AppID = client_id，
// Secret = client_secret）。与手工填的完全等价——扫码只是捷径。
func (s *Store) SetDingtalkCredentials(id, appID, secret string) (Bot, error) {
	return s.setCredentials(id, PlatformDingtalk, appID, secret)
}

// SetLarkCredentials 把扫码创建应用拿到的凭据写回飞书机器人（AppID = client_id，
// Secret = client_secret），并把 domain 设成平台给的那个品牌（feishu / lark）。
//
// **domain 跟着扫码结果走**：国际版租户扫出来的应用在 open.larksuite.com 上，
// 不设 domain 的话适配器会拿 open.feishu.cn 去换 token（一定 401）。
func (s *Store) SetLarkCredentials(id, appID, secret, domain string) (Bot, error) {
	b, err := s.setCredentials(id, PlatformLark, appID, secret)
	if err != nil {
		return Bot{}, err
	}
	dom := normalizeDomain(PlatformLark, domain)
	if b.Domain == dom {
		return b, nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.cfg.Bots {
		if s.cfg.Bots[i].ID != id {
			continue
		}
		prev := s.cfg.Bots[i].Domain
		s.cfg.Bots[i].Domain = dom
		if err := s.saveLocked(); err != nil {
			s.cfg.Bots[i].Domain = prev
			return Bot{}, err
		}
		return cloneBot(s.cfg.Bots[i]), nil
	}
	return Bot{}, ErrNotFound
}

// setCredentials 是 SetWeixinCredentials / SetQQCredentials 的共用实现。
//
// `platform` 是调用方期望的机器人平台：扫码入口与机器人平台对不上就直接拒绝
// （别把微信的凭据写进一条 QQ 机器人里）。
func (s *Store) setCredentials(id, platform, appID, secret string) (Bot, error) {
	appID = strings.TrimSpace(appID)
	secret = strings.TrimSpace(secret)
	if appID == "" || secret == "" {
		return Bot{}, errors.New("bot: 凭据不完整")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := -1
	for i := range s.cfg.Bots {
		if s.cfg.Bots[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		return Bot{}, ErrNotFound
	}
	prev := cloneBot(s.cfg.Bots[idx])
	if prev.Platform != platform {
		return Bot{}, fmt.Errorf("bot: 这条机器人不是 %s 平台，不能写这个扫码拿到的凭据", platform)
	}
	for i, other := range s.cfg.Bots {
		if i != idx && other.Platform == platform && other.AppID == appID {
			return Bot{}, errors.New("bot: 这个平台账号已经绑定过另一条机器人")
		}
	}
	// 换绑成另一个飞书应用：旧应用的用户身份令牌对新应用无效，一并清掉。
	if prev.Platform == PlatformLark && prev.AppID != appID {
		s.cfg.Bots[idx].LarkUser = LarkUserAuth{}
	}
	s.cfg.Bots[idx].AppID = appID
	s.cfg.Bots[idx].Secret = secret
	s.cfg.Bots[idx].LastError = ""
	if err := s.saveLocked(); err != nil {
		s.cfg.Bots[idx] = prev
		return Bot{}, err
	}
	return cloneBot(s.cfg.Bots[idx]), nil
}

// SetLarkUserAuth 写入飞书用户身份授权的凭据并启用「智能体代发」。
//
// 只对飞书机器人有效；凭据由 OAuth 设备流拿到（见 lark_user_auth.go），
// **token 绝不回传前端**。写入后下一次发送就会用 user_access_token。
func (s *Store) SetLarkUserAuth(id string, auth LarkUserAuth) (Bot, error) {
	if auth.AccessToken == "" && auth.RefreshToken == "" {
		return Bot{}, errors.New("bot: 用户身份授权凭据为空")
	}
	auth.Enabled = true
	auth.NeedsReauth = false
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.cfg.Bots {
		if s.cfg.Bots[i].ID != id {
			continue
		}
		if s.cfg.Bots[i].Platform != PlatformLark {
			return Bot{}, errors.New("bot: 这条机器人不是飞书平台，不能写入用户身份授权")
		}
		prev := cloneBot(s.cfg.Bots[i])
		s.cfg.Bots[i].LarkUser = auth
		s.cfg.Bots[i].LastError = ""
		if err := s.saveLocked(); err != nil {
			s.cfg.Bots[i] = prev
			return Bot{}, err
		}
		return cloneBot(s.cfg.Bots[i]), nil
	}
	return Bot{}, ErrNotFound
}

// SetLarkUserSendEnabled 开关「回答用授权用户身份发送」。
//
// 没有可用授权时不允许打开：界面会先让用户完成设备流授权，再把这个开关打开。
// 关闭只是停用代发，token 保留，之后还能再打开。
func (s *Store) SetLarkUserSendEnabled(id string, enabled bool) (Bot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.cfg.Bots {
		if s.cfg.Bots[i].ID != id {
			continue
		}
		if s.cfg.Bots[i].Platform != PlatformLark {
			return Bot{}, errors.New("bot: 这条机器人不是飞书平台")
		}
		if enabled && !larkUserAuthUsable(s.cfg.Bots[i].LarkUser, time.Now()) {
			return Bot{}, errors.New("bot: 请先完成用户身份授权")
		}
		prev := cloneBot(s.cfg.Bots[i])
		s.cfg.Bots[i].LarkUser.Enabled = enabled
		if err := s.saveLocked(); err != nil {
			s.cfg.Bots[i] = prev
			return Bot{}, err
		}
		return cloneBot(s.cfg.Bots[i]), nil
	}
	return Bot{}, ErrNotFound
}

// ClearLarkUserAuth 清掉用户身份授权（停用代发并删掉 token）。
func (s *Store) ClearLarkUserAuth(id string) (Bot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.cfg.Bots {
		if s.cfg.Bots[i].ID != id {
			continue
		}
		if s.cfg.Bots[i].Platform != PlatformLark {
			return Bot{}, errors.New("bot: 这条机器人不是飞书平台")
		}
		prev := cloneBot(s.cfg.Bots[i])
		s.cfg.Bots[i].LarkUser = LarkUserAuth{}
		if err := s.saveLocked(); err != nil {
			s.cfg.Bots[i] = prev
			return Bot{}, err
		}
		return cloneBot(s.cfg.Bots[i]), nil
	}
	return Bot{}, ErrNotFound
}

// UpdateLarkUserTokens 在刷新成功后写回新的 user_access_token / refresh_token。
//
// oldRefresh 用来确认这次刷新还是基于当前那份 refresh_token：refresh_token 是一次性的，
// 如果期间用户重新授权过（store 里已经换了新的 refresh_token），就不能拿旧响应覆盖。
// 不匹配时返回当前记录、不报错，由调用方用返回值继续。
func (s *Store) UpdateLarkUserTokens(id, oldRefresh string, next LarkUserAuth) (Bot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.cfg.Bots {
		if s.cfg.Bots[i].ID != id {
			continue
		}
		cur := &s.cfg.Bots[i]
		if cur.Platform != PlatformLark {
			return Bot{}, errors.New("bot: 这条机器人不是飞书平台")
		}
		if cur.LarkUser.RefreshToken != oldRefresh {
			return cloneBot(*cur), nil
		}
		prev := cloneBot(*cur)
		next.Enabled = cur.LarkUser.Enabled
		next.NeedsReauth = false
		cur.LarkUser = next
		if err := s.saveLocked(); err != nil {
			*cur = prev
			return Bot{}, err
		}
		return cloneBot(*cur), nil
	}
	return Bot{}, ErrNotFound
}

// MarkLarkUserNeedsReauth 在 refresh_token 失效/被撤销后标记「需要重新授权」。
//
// 保留 OpenID / Name 供界面显示（「授权已过期：张三」），清掉不能用的 token，
// 并把 Enabled 关掉——否则每次发送都会去撞一个已经死掉的 refresh_token。
func (s *Store) MarkLarkUserNeedsReauth(id, oldRefresh string) (Bot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.cfg.Bots {
		if s.cfg.Bots[i].ID != id {
			continue
		}
		cur := &s.cfg.Bots[i]
		if cur.Platform != PlatformLark || cur.LarkUser.RefreshToken != oldRefresh {
			return cloneBot(*cur), nil
		}
		prev := cloneBot(*cur)
		cur.LarkUser.Enabled = false
		cur.LarkUser.NeedsReauth = true
		cur.LarkUser.AccessToken = ""
		cur.LarkUser.RefreshToken = ""
		cur.LarkUser.ExpiresAt = time.Time{}
		cur.LarkUser.RefreshExpiresAt = time.Time{}
		if err := s.saveLocked(); err != nil {
			*cur = prev
			return Bot{}, err
		}
		return cloneBot(*cur), nil
	}
	return Bot{}, ErrNotFound
}

// Remove 删除一条机器人及其绑定。
func (s *Store) Remove(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.cfg.Bots {
		if s.cfg.Bots[i].ID == id {
			s.cfg.Bots = append(s.cfg.Bots[:i], s.cfg.Bots[i+1:]...)
			kept := s.cfg.Pending[:0]
			for _, p := range s.cfg.Pending {
				if p.BotID != id {
					kept = append(kept, p)
				}
			}
			s.cfg.Pending = kept
			return s.saveLocked()
		}
	}
	return ErrNotFound
}

// Bind 给机器人加一条聊天绑定；同一个聊天已有绑定时改为更新它。
//
// 绑定时**只认工作区**（对话是机器人自己建的，见 Binding 的注释）；但老记录里可能
// 只有 ConversationID，所以两者至少要有一个。
func (s *Store) Bind(botID string, bind Binding) (Binding, error) {
	bind.ChatID = strings.TrimSpace(bind.ChatID)
	bind.Workspace = strings.TrimSpace(bind.Workspace)
	bind.ConversationID = strings.TrimSpace(bind.ConversationID)
	bind.Title = strings.TrimSpace(bind.Title)
	if bind.ChatID == "" {
		return Binding{}, errors.New("bot: 聊天 id 不能为空")
	}
	if bind.Workspace == "" && bind.ConversationID == "" {
		return Binding{}, errors.New("bot: 请选择这条聊天归属的工作区")
	}
	if bind.Kind == "" {
		bind.Kind = "group"
	}
	if len([]rune(bind.Title)) > MaxTitleLen {
		bind.Title = string([]rune(bind.Title)[:MaxTitleLen])
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var target *Bot
	for i := range s.cfg.Bots {
		if s.cfg.Bots[i].ID == botID {
			target = &s.cfg.Bots[i]
			break
		}
	}
	if target == nil {
		return Binding{}, ErrNotFound
	}
	for _, b := range s.cfg.Bots {
		for _, cur := range b.Bindings {
			if cur.ChatID == bind.ChatID && b.ID != botID {
				return Binding{}, fmt.Errorf("bot: 这个聊天已经绑定到另一条机器人")
			}
		}
	}
	now := time.Now()
	for i := range target.Bindings {
		if target.Bindings[i].ChatID != bind.ChatID {
			continue
		}
		// 改绑工作区时**不丢已经建好的那条对话**：用户只是换了个项目才该换对话，
		// 同一个工作区重新保存一次不该把上下文清空。
		prev := target.Bindings[i]
		if prev.Workspace != bind.Workspace {
			target.Bindings[i].ConversationID = bind.ConversationID
			// 换工作区等于放弃旧聊天 /new 标题；留着会挂到新工作区的新对话上。
			target.Bindings[i].NextTitle = ""
		} else if bind.ConversationID != "" {
			target.Bindings[i].ConversationID = bind.ConversationID
		}
		target.Bindings[i].Workspace = bind.Workspace
		target.Bindings[i].Kind = bind.Kind
		if bind.Title != "" {
			target.Bindings[i].Title = bind.Title
		}
		if err := s.saveLocked(); err != nil {
			return Binding{}, err
		}
		return target.Bindings[i], nil
	}
	if len(target.Bindings) >= MaxBindings {
		return Binding{}, fmt.Errorf("bot: 每条机器人最多绑定 %d 个聊天", MaxBindings)
	}
	bind.ID = randomID()
	bind.BotID = botID
	bind.CreatedAt = now
	target.Bindings = append(target.Bindings, bind)
	if err := s.saveLocked(); err != nil {
		target.Bindings = target.Bindings[:len(target.Bindings)-1]
		return Binding{}, err
	}
	return bind, nil
}

// SetBindingConversation 记下「这个聊天现在用哪条对话」（机器人第一次投递后写）。
//
// 没有显式绑定就**现建一条**：这是「接进来之后不用管」的关键——用户在群里说第一句
// 话时就该产生一条绑定，之后每句话都复用同一条对话，而不是每句都开新的。
//
// 单独一个方法而不是再走一次 Bind：Bind 要用户提供工作区、还要跑一遍校验，而这里是
// 运行期事实，失败最坏是下一轮又新建一条对话，不该让它把回复链路带崩。
func (s *Store) SetBindingConversation(botID, chatID, kind, title, workspace, conversationID string) {
	s.SetBindingChat(botID, chatID, kind, title, workspace, conversationID, "")
}

// SetBindingChat 与 SetBindingConversation 相同，但额外记下最后说话的人与那条消息。
//
// userId 是**审批通知唯一的寻址方式**（钉钉单聊只能按 userIds 发，见 dingtalk.Send）；
// msgID 是 QQ **被动回复**的凭据（不带它就成了主动消息，有严格频控）。
// 通知是主动发的，那时手上没有回调带来的这两个值，只能靠这里记着的那一份。
func (s *Store) SetBindingChat(botID, chatID, kind, title, workspace, conversationID, userID string) {
	s.SetBindingChatMsg(botID, chatID, kind, title, workspace, conversationID, userID, "")
}

// SetBindingChatMsg 是完整版：额外记下最后一条用户消息的平台 id。
func (s *Store) SetBindingChatMsg(botID, chatID, kind, title, workspace, conversationID, userID, msgID string) {
	s.SetBindingChatReply(botID, chatID, kind, title, workspace, conversationID, userID, msgID, "")
}

// SetBindingChatReply 是最完整版：额外记下「回复这条消息的凭据」（微信的 context_token）。
func (s *Store) SetBindingChatReply(botID, chatID, kind, title, workspace, conversationID, userID, msgID, replyToken string) {
	if conversationID == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var target *Bot
	for i := range s.cfg.Bots {
		if s.cfg.Bots[i].ID == botID {
			target = &s.cfg.Bots[i]
			break
		}
	}
	if target == nil {
		return
	}
	for j := range target.Bindings {
		if target.Bindings[j].ChatID != chatID {
			continue
		}
		changed := false
		if target.Bindings[j].ConversationID != conversationID {
			target.Bindings[j].ConversationID = conversationID
			// /new 给的标题只对「下一条新建的对话」生效一次；新对话一旦落定就消费掉。
			if target.Bindings[j].NextTitle != "" {
				target.Bindings[j].NextTitle = ""
				changed = true
			}
			changed = true
		}
		if userID != "" && target.Bindings[j].UserID != userID {
			target.Bindings[j].UserID = userID
			changed = true
		}
		if msgID != "" && target.Bindings[j].LastMsgID != msgID {
			target.Bindings[j].LastMsgID = msgID
			changed = true
		}
		if replyToken != "" && target.Bindings[j].LastReplyToken != replyToken {
			target.Bindings[j].LastReplyToken = replyToken
			changed = true
		}
		if changed {
			_ = s.saveLocked()
		}
		return
	}
	if len(target.Bindings) >= MaxBindings {
		return
	}
	if kind == "" {
		kind = "group"
	}
	target.Bindings = append(target.Bindings, Binding{
		ID:             randomID(),
		BotID:          botID,
		ChatID:         chatID,
		Kind:           kind,
		Title:          truncate(strings.TrimSpace(title), MaxTitleLen),
		Workspace:      strings.TrimSpace(workspace),
		ConversationID: conversationID,
		UserID:         strings.TrimSpace(userID),
		LastMsgID:      strings.TrimSpace(msgID),
		LastReplyToken: strings.TrimSpace(replyToken),
		CreatedAt:      time.Now(),
	})
	_ = s.saveLocked()
}

// ResetConversation 断开当前聊天与旧对话的绑定（/new）：下一条消息会在原工作区里
// 新建一条对话。旧对话本身不删、仍在侧栏列表里；nextTitle 非空时作为新对话标题，
// 在下一次投递新建对话时消费一次。
func (s *Store) ResetConversation(botID, chatID, nextTitle string) (Binding, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var target *Bot
	for i := range s.cfg.Bots {
		if s.cfg.Bots[i].ID == botID {
			target = &s.cfg.Bots[i]
			break
		}
	}
	if target == nil {
		return Binding{}, ErrNotFound
	}
	for j := range target.Bindings {
		if target.Bindings[j].ChatID != chatID {
			continue
		}
		target.Bindings[j].ConversationID = ""
		target.Bindings[j].NextTitle = truncate(strings.TrimSpace(nextTitle), MaxTitleLen)
		target.Bindings[j].LastMsgID = ""
		target.Bindings[j].LastReplyToken = ""
		if err := s.saveLocked(); err != nil {
			return Binding{}, err
		}
		return target.Bindings[j], nil
	}
	return Binding{}, ErrNotFound
}

// PutPendingDelivery 记录一条待回复；同一会话 / 同一聊天已有记录时被新记录替换。
func (s *Store) PutPendingDelivery(p PendingDelivery) PendingDelivery {
	p.BotID = strings.TrimSpace(p.BotID)
	p.ChatID = strings.TrimSpace(p.ChatID)
	p.Kind = strings.TrimSpace(p.Kind)
	p.SessionID = strings.TrimSpace(p.SessionID)
	p.ConversationID = strings.TrimSpace(p.ConversationID)
	if p.BotID == "" || p.ChatID == "" || p.SessionID == "" {
		return PendingDelivery{}
	}
	if p.ID == "" {
		p.ID = randomID()
	}
	if p.At.IsZero() {
		p.At = time.Now()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]PendingDelivery, 0, len(s.cfg.Pending)+1)
	for _, cur := range s.cfg.Pending {
		if cur.ID == p.ID || cur.SessionID == p.SessionID || (cur.BotID == p.BotID && cur.ChatID == p.ChatID) {
			continue
		}
		out = append(out, cur)
	}
	out = append(out, p)
	if len(out) > MaxPendingDeliveries {
		out = out[len(out)-MaxPendingDeliveries:]
	}
	s.cfg.Pending = out
	_ = s.saveLocked()
	return p
}

// DeletePendingDelivery 按 ID 删除一条待回复记录。
func (s *Store) DeletePendingDelivery(id string) {
	if strings.TrimSpace(id) == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	out := s.cfg.Pending[:0]
	removed := false
	for _, p := range s.cfg.Pending {
		if p.ID == id {
			removed = true
			continue
		}
		out = append(out, p)
	}
	s.cfg.Pending = out
	if removed {
		_ = s.saveLocked()
	}
}

// DeletePendingDeliveryByChat 删除某个聊天的待回复记录（/stop 或换绑时用），返回是否删到。
func (s *Store) DeletePendingDeliveryByChat(botID, chatID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := s.cfg.Pending[:0]
	removed := false
	for _, p := range s.cfg.Pending {
		if p.BotID == botID && p.ChatID == chatID {
			removed = true
			continue
		}
		out = append(out, p)
	}
	s.cfg.Pending = out
	if removed {
		_ = s.saveLocked()
	}
	return removed
}

// ListPendingDeliveries 返回待回复记录副本。
func (s *Store) ListPendingDeliveries() []PendingDelivery {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]PendingDelivery(nil), s.cfg.Pending...)
}

// HasPendingDelivery 判断某条待回复记录是否还在（被新消息 / /stop 替换后就没了）。
func (s *Store) HasPendingDelivery(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, p := range s.cfg.Pending {
		if p.ID == id {
			return true
		}
	}
	return false
}

// Unbind 删除一条绑定。
func (s *Store) Unbind(botID, bindingID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.cfg.Bots {
		if s.cfg.Bots[i].ID != botID {
			continue
		}
		list := s.cfg.Bots[i].Bindings
		for j := range list {
			if list[j].ID == bindingID {
				chatID := list[j].ChatID
				s.cfg.Bots[i].Bindings = append(list[:j], list[j+1:]...)
				kept := s.cfg.Pending[:0]
				for _, p := range s.cfg.Pending {
					if p.BotID != botID || p.ChatID != chatID {
						kept = append(kept, p)
					}
				}
				s.cfg.Pending = kept
				return s.saveLocked()
			}
		}
		return ErrNotFound
	}
	return ErrNotFound
}

// RekeyConversation 把所有「绑在 oldID 这条对话上」的聊天改指到 newID
// （`/clear` 让 CLI 换了会话 id）。返回改动的绑定条数。
//
// **不迁就是一条真的会丢上下文的路**：绑定记的还是旧 id，机器人下一句话会
// `--resume 旧 id`——那份转录停在 clear 之前，等于把用户刚刚清掉的上下文读回来，
// 而新 id 上真正的对话永远收不到投递。同时审批通知（`NotifyPermission`）也按绑定
// 反查聊天，绑定指着旧 id 就再也发不出去。
//
// 与 `schedule.Store.RekeyConversation` 同一个时机、同一条理由（见 main.go 的
// `session.replaced`）。两者都**只改指针、不碰转录**：转录本来就已经在新 id 下。
//
// 落盘失败就把改动撤回来：内存里改对了文件里还是旧的，重启之后又指回旧 id，
// 而界面此刻显示的是「迁好了」。
func (s *Store) RekeyConversation(oldID, newID string) int {
	oldID = strings.TrimSpace(oldID)
	newID = strings.TrimSpace(newID)
	if oldID == "" || newID == "" || oldID == newID {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cfg.Cursor == nil {
		s.cfg.Cursor = map[string]ConversationCursor{}
	}
	// 游标（「上一轮的答案读到第几行」）也要搬：留着旧 id 那份没有读者，
	// 新 id 从 0 开始读会把上一轮的答复再推一遍。
	prevCursor, hadCursor := s.cfg.Cursor[oldID]
	if hadCursor {
		s.cfg.Cursor[newID] = prevCursor
		delete(s.cfg.Cursor, oldID)
	}
	type moved struct{ bot, bind int }
	var changed []moved
	for i := range s.cfg.Bots {
		for j := range s.cfg.Bots[i].Bindings {
			if s.cfg.Bots[i].Bindings[j].ConversationID != oldID {
				continue
			}
			s.cfg.Bots[i].Bindings[j].ConversationID = newID
			changed = append(changed, moved{i, j})
		}
	}
	save := func() bool { return s.saveLocked() == nil }
	if len(changed) == 0 {
		// 游标搬过也要落盘：只放内存里的话，重启之后旧游标又回来，
		// 下一轮会从那个位置重读一遍答案推回去。
		if !hadCursor {
			return 0
		}
		if !save() {
			return 0
		}
		return 0
	}
	if !save() {
		for _, m := range changed {
			s.cfg.Bots[m.bot].Bindings[m.bind].ConversationID = oldID
		}
		if hadCursor {
			delete(s.cfg.Cursor, newID)
			s.cfg.Cursor[oldID] = prevCursor
		}
		return 0
	}
	return len(changed)
}

// SetState 由 supervisor 回写运行态（不落盘：那是「此刻连没连上」，重启后重新算）。
func (s *Store) SetState(id, state, lastErr string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.cfg.Bots {
		if s.cfg.Bots[i].ID != id {
			continue
		}
		s.cfg.Bots[i].State = state
		if len([]rune(lastErr)) > MaxErrorLen {
			lastErr = string([]rune(lastErr)[:MaxErrorLen])
		}
		s.cfg.Bots[i].LastError = lastErr
		if state == StateOnline {
			s.cfg.Bots[i].LastActive = time.Now()
		}
		return
	}
}

// MarkSeen 记一个已处理的事件；重复返回 false。
func (s *Store) MarkSeen(key string, retain time.Duration) bool {
	if key == "" {
		return true
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for _, rec := range s.cfg.Seen {
		if rec.Key == key && now.Sub(rec.At) < retain {
			return false
		}
	}
	s.cfg.Seen = append(s.cfg.Seen, Seen{Key: key, At: now})
	// 裁剪：先按时间，再按条数。掉一条去重记录的代价是「同一条消息可能再回一次」，
	// 比整份文件无限增长要好。
	if len(s.cfg.Seen) > MaxSeenRecords {
		s.cfg.Seen = s.cfg.Seen[len(s.cfg.Seen)-MaxSeenRecords:]
	}
	_ = s.saveLocked()
	return true
}

// Cursor 返回某条对话的读取游标。
func (s *Store) Cursor(id string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cfg.Cursor[id].Line
}

// SetCursor 记住某条对话读到第几行（落盘；丢了最多重发一次，是可接受的降级）。
func (s *Store) SetCursor(id string, line int) {
	if id == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cfg.Cursor == nil {
		s.cfg.Cursor = map[string]ConversationCursor{}
	}
	s.cfg.Cursor[id] = ConversationCursor{Line: line, UpdatedAt: time.Now()}
	_ = s.saveLocked()
}

// 运行中的状态不落盘：它们由 supervisor 在内存里回写，重启后重新连。
// Save 只写配置部分（配置在内存里本来就只有配置），这里无需特殊处理。

func (s *Store) saveLocked() error {
	cfg := Config{
		Bots:    make([]Bot, len(s.cfg.Bots)),
		Seen:    s.cfg.Seen,
		Cursor:  s.cfg.Cursor,
		Pending: append([]PendingDelivery(nil), s.cfg.Pending...),
	}
	for i, b := range s.cfg.Bots {
		cfg.Bots[i] = cloneBot(b)
		// 运行态不进文件：重启后 Supervisor 会把它们重算。
		cfg.Bots[i].State = ""
		cfg.Bots[i].LastError = ""
	}
	b, err := marshalJSON(cfg)
	if err != nil {
		return fmt.Errorf("bot: 序列化 %s: %w", s.path, err)
	}
	if err := atomicfile.Write(s.path, b, atomicfile.Options{MkdirPerm: 0o700, Perm: 0o600}); err != nil {
		return fmt.Errorf("bot: 写入 %s: %w", s.path, err)
	}
	return nil
}

func validateBot(b *Bot) error {
	if strings.TrimSpace(b.ID) == "" {
		return errors.New("bot: 生成 id 失败")
	}
	b.Label = strings.TrimSpace(b.Label)
	b.AppID = strings.TrimSpace(b.AppID)
	if b.Label == "" {
		return errors.New("bot: 请填写名称")
	}
	if len([]rune(b.Label)) > MaxLabelLen {
		return fmt.Errorf("bot: 名称最多 %d 个字符", MaxLabelLen)
	}
	switch b.Platform {
	case PlatformDingtalk, PlatformQQ, PlatformLark, PlatformTelegram, PlatformWeixin:
	default:
		return fmt.Errorf("bot: 不支持的平台 %q", b.Platform)
	}
	// 有扫码绑定的平台（钉钉 / QQ / 飞书 / 微信）都允许**先空着凭据保存**，
	// 之后再在卡片上点「扫码绑定」回填——扫码是官方给的主路径，不该逼用户先抄一遍
	// AppID / Secret 才能把机器人建出来。Telegram 没有扫码（只能 @BotFather），
	// 所以仍然要求填 Bot Token。
	if b.Platform != PlatformTelegram {
		if len(b.AppID) > MaxAppIDLen {
			return errors.New("bot: AppID 太长")
		}
		if len(b.Secret) > MaxSecretLen {
			return errors.New("bot: 密钥太长")
		}
		if b.Defaults.Workspace != "" {
			if !filepath.IsAbs(b.Defaults.Workspace) {
				return errors.New("bot: 默认工作区必须是绝对路径")
			}
			if len(b.Defaults.Workspace) > MaxWorkspaceLen {
				return errors.New("bot: 默认工作区路径太长")
			}
		}
		return nil
	}
	if b.AppID == "" || b.Secret == "" {
		return errors.New("bot: 请填写 Bot Token（@BotFather 给的整串 123456:ABC…）")
	}
	if len(b.AppID) > MaxAppIDLen {
		return errors.New("bot: AppID 太长")
	}
	if len(b.Secret) > MaxSecretLen {
		return errors.New("bot: 密钥太长")
	}
	if b.Defaults.Workspace != "" {
		if !filepath.IsAbs(b.Defaults.Workspace) {
			return errors.New("bot: 默认工作区必须是绝对路径")
		}
		if len(b.Defaults.Workspace) > MaxWorkspaceLen {
			return errors.New("bot: 默认工作区路径太长")
		}
	}
	return nil
}

// normalizeDefaults 清掉两端的空白并收敛取值：档位与模式认不出的按「沿用全局默认」
// 处理（空串），而不是报错——那是配置里手改出来的脏值，界面还有机会改回来。
func normalizeDefaults(d BotDefaults) BotDefaults {
	d.Workspace = strings.TrimSpace(d.Workspace)
	d.PermissionMode = strings.TrimSpace(d.PermissionMode)
	d.Provider = strings.TrimSpace(d.Provider)
	d.Model = strings.TrimSpace(d.Model)
	d.Effort = strings.TrimSpace(d.Effort)
	d.Mode = strings.TrimSpace(d.Mode)
	if d.Mode != "minimal" && d.Mode != "chat" {
		d.Mode = ""
	}
	if d.Model == "" {
		// 没有模型就谈不上「哪一家」「哪一档推理」：留着它们只会让下一次改配置时
		// 界面上出现一个没有模型的悬空 provider。
		d.Provider = ""
		d.Effort = ""
	}
	return d
}

// normalizeDomain 收敛飞书的域名；其它平台一律清空（留着只会让界面上多一个
// 对钉钉 / QQ 毫无意义的字段）。
func normalizeDomain(platform, domain string) string {
	if platform != PlatformLark {
		return ""
	}
	if strings.TrimSpace(domain) == LarkDomainLark {
		return LarkDomainLark
	}
	return LarkDomainFeishu
}

func cloneBot(b Bot) Bot {
	out := b
	out.Bindings = append([]Binding(nil), b.Bindings...)
	out.Access = cloneAccess(b.Access)
	return out
}
