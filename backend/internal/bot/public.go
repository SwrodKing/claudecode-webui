// 前端视图：机器人配置去掉密钥，只给「有没有密钥」和脱敏串。
//
// 与 MCP 的 maskMcpHeaders 同一条规矩：密钥绝不原样回给浏览器。
// 保存时前端把脱敏串原样交回来，后端识别出来就不覆盖（见 gateway/bots_api.go）。
package bot

import (
	"time"

	"ccweb/backend/internal/settings"
)

// PublicBinding 是绑定的一条（无密钥）。
type PublicBinding struct {
	ID    string `json:"id"`
	BotID string `json:"bot_id"`
	// ChatID 是平台侧聊天 id。**回给前端是为了展示与排障**（用户对不上是哪个群时
	// 要能拿它去平台后台核），它本身不是凭据。
	ChatID string `json:"chat_id"`
	Kind   string `json:"kind"`
	Title  string `json:"title,omitempty"`
	// UserID 是这条聊天里最后说话的人（审批通知的寻址目标）。同样是平台侧 id，
	// 不是凭据；**默认打码展示**，与 ChatID 一致。
	UserID string `json:"user_id,omitempty"`
	// Workspace 是这条聊天归属的工作区。
	Workspace string `json:"workspace,omitempty"`
	// ConversationID 是机器人自己建的那条对话（首次投递后才有）。
	ConversationID string `json:"conversation_id,omitempty"`
	CreatedAt      string `json:"created_at"`
}

// PublicLarkUser 是飞书用户身份授权的前端视图：只给状态与显示名，**token 绝不回传**。
type PublicLarkUser struct {
	Authorized  bool   `json:"authorized"`
	Enabled     bool   `json:"enabled"`
	NeedsReauth bool   `json:"needs_reauth,omitempty"`
	Name        string `json:"name,omitempty"`
	OpenID      string `json:"open_id,omitempty"`
	// RefreshExpiresAt 是 refresh_token 的过期时刻（RFC3339）。
	RefreshExpiresAt string `json:"refresh_expires_at,omitempty"`
}

// PublicAccess 是访问控制的前端视图。
type PublicAccess struct {
	// Mode 是 open / allowlist（旧数据为空时给 open）。
	Mode         string   `json:"mode"`
	AllowedUsers []string `json:"allowed_users"`
	AllowedChats []string `json:"allowed_chats"`
	// GroupMode 是 mention（默认）或 all。
	GroupMode    string `json:"group_mode"`
	DenyCommands bool   `json:"deny_commands"`
}

// PublicDefaults 是机器人收到消息时新对话用的默认设置。
type PublicDefaults struct {
	Workspace      string `json:"workspace,omitempty"`
	PermissionMode string `json:"permission_mode,omitempty"`
	Provider       string `json:"provider,omitempty"`
	Model          string `json:"model,omitempty"`
	Effort         string `json:"effort,omitempty"`
	Mode           string `json:"mode,omitempty"`
	// ApproveInChat 表示单聊里发带按钮的审批卡（群聊永远只提醒，见 bots.md）。
	ApproveInChat bool `json:"approve_in_chat"`
	// Media 是入站媒体的预算（单个字节上限 / 每条最多几个）；零值给默认。
	Media InboundLimits `json:"media"`
}

// PublicBot 是界面上的机器人。
type PublicBot struct {
	ID       string `json:"id"`
	Platform string `json:"platform"`
	// Domain 只对飞书有意义：feishu / lark（两个 OpenAPI 主机）。
	Domain     string          `json:"domain,omitempty"`
	Label      string          `json:"label"`
	AppID      string          `json:"app_id"`
	SecretSet  bool            `json:"secret_set"`
	SecretMask string          `json:"secret_mask,omitempty"`
	Enabled    bool            `json:"enabled"`
	State      string          `json:"state"`
	LastError  string          `json:"last_error,omitempty"`
	LastActive string          `json:"last_active,omitempty"`
	Defaults   PublicDefaults  `json:"defaults"`
	Access     PublicAccess    `json:"access"`
	Bindings   []PublicBinding `json:"bindings"`
	// SupportsActions 报告这个平台的适配器能不能发卡片按钮（前端据此决定是否
	// 渲染「单聊里审批」这个开关）。
	SupportsActions bool `json:"supports_actions"`
	// LarkUser 只对飞书有意义：用户身份授权状态（智能体代发）。
	LarkUser *PublicLarkUser `json:"lark_user,omitempty"`
}

// Public 是一条机器人的前端视图。
func (b Bot) Public() PublicBot {
	out := PublicBot{
		ID:         b.ID,
		Platform:   b.Platform,
		Domain:     b.Domain,
		Label:      b.Label,
		AppID:      b.AppID,
		SecretSet:  b.Secret != "",
		SecretMask: settings.Mask(b.Secret),
		Enabled:    b.Enabled,
		State:      b.State,
		LastError:  b.LastError,
		Defaults: PublicDefaults{
			Workspace:      b.Defaults.Workspace,
			PermissionMode: b.Defaults.PermissionMode,
			Provider:       b.Defaults.Provider,
			Model:          b.Defaults.Model,
			Effort:         b.Defaults.Effort,
			Mode:           b.Defaults.Mode,
			ApproveInChat:  b.Defaults.ApproveInChat,
			Media:          NormalizeInboundLimits(b.Defaults.Media),
		},
		Bindings:        make([]PublicBinding, 0, len(b.Bindings)),
		SupportsActions: SupportsActions(b.Platform),
		Access: PublicAccess{
			Mode:         firstNonEmpty(b.Access.Mode, "open"),
			AllowedUsers: append([]string{}, b.Access.AllowedUsers...),
			AllowedChats: append([]string{}, b.Access.AllowedChats...),
			GroupMode:    firstNonEmpty(b.Access.GroupMode, "mention"),
			DenyCommands: b.Access.DenyCommands,
		},
	}
	if !b.LastActive.IsZero() {
		out.LastActive = b.LastActive.Format(timeFormat)
	}
	if b.Platform == PlatformLark {
		authorized := larkUserAuthUsable(b.LarkUser, time.Now())
		lu := &PublicLarkUser{
			Authorized:  authorized,
			Enabled:     authorized && b.LarkUser.Enabled,
			NeedsReauth: b.LarkUser.NeedsReauth,
			Name:        b.LarkUser.Name,
			OpenID:      b.LarkUser.OpenID,
		}
		if !b.LarkUser.RefreshExpiresAt.IsZero() {
			lu.RefreshExpiresAt = b.LarkUser.RefreshExpiresAt.Format(timeFormat)
		}
		out.LarkUser = lu
	}
	for _, bind := range b.Bindings {
		out.Bindings = append(out.Bindings, PublicBinding{
			ID:             bind.ID,
			BotID:          bind.BotID,
			ChatID:         bind.ChatID,
			Kind:           bind.Kind,
			Title:          bind.Title,
			UserID:         bind.UserID,
			Workspace:      bind.Workspace,
			ConversationID: bind.ConversationID,
			CreatedAt:      bind.CreatedAt.Format(timeFormat),
		})
	}
	return out
}

// SupportsActions 报告平台能否发卡片按钮（= 能不能在聊天里审批）。
func SupportsActions(platform string) bool {
	_, ok := ActionAdapterFor(platform)
	return ok
}

const timeFormat = "2006-01-02T15:04:05Z07:00"
