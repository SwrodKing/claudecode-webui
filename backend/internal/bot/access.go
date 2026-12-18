// 访问控制：哪些聊天 / 发送者可以和机器人说话、能不能用聊天命令。
//
// 默认（Mode 为空）是**完全开放**——与升级前的行为一致，已有机器人不会因为多出
// 这一层而在升级后突然不回消息。管理员可以在 BOT 页切到 allowlist：
//   - AllowedUsers 非空 → 发送者在名单里；
//   - AllowedChats 非空 → 聊天在名单里；
//   - 两个列表都非空 → 同时满足；
//   - 两个列表都空 → 谁都不允许（避免「切了白名单却忘了填」变成继续全开放）。
//
// 拒绝是静默的（不回复、不建绑定、不点状态表情）：未授权的人不该知道机器人存不存在，
// 也免得一条群消息触发一串「你没权限」的刷屏。
package bot

import (
	"fmt"
	"strings"
)

// 访问模式。
const (
	// AccessModeOpen 允许所有人（默认，空串同上）。
	AccessModeOpen = ""
	// AccessModeAllowlist 只允许白名单里的用户 / 聊天。
	AccessModeAllowlist = "allowlist"
)

// 访问控制的条数 / 长度上限：防止一份 bots.json 被粘贴进来的巨大白名单撑爆。
const (
	MaxAccessEntries = 200
	MaxAccessIDLen   = 128
)

// GroupMode 群聊触发方式。
const (
	// GroupModeMention（默认，空串同上）：群里必须 @ 机器人或回复机器人消息。
	GroupModeMention = ""
	// GroupModeAll：群里所有消息都触发（Telegram 需关闭隐私模式或设为管理员）。
	GroupModeAll = "all"
)

// AccessPolicy 是一条机器人的访问控制配置。
type AccessPolicy struct {
	// Mode 是访问模式：空（open）或 allowlist。
	Mode string `json:"mode,omitempty"`
	// AllowedUsers 是允许的发送者平台 id（飞书 open_id / 钉钉 userId / Telegram 数字 id…）。
	AllowedUsers []string `json:"allowed_users,omitempty"`
	// AllowedChats 是允许的聊天 id（群聊 / 单聊）。
	AllowedChats []string `json:"allowed_chats,omitempty"`
	// GroupMode 是群聊触发方式：空/mention（默认）只在 @ 或回复机器人时响应；
	// all 响应群里所有消息。目前由 Telegram 适配器执行。
	GroupMode string `json:"group_mode,omitempty"`
	// DenyCommands 关闭聊天命令（/stop /help /new /status）。
	//
	// 用否定字段是为了向后兼容：旧客户端 / 脚本不带 access 时零值 = 允许命令，
	// 不会在升级后突然把命令关掉。
	DenyCommands bool `json:"deny_commands,omitempty"`
}

// normalizeAccess 收敛并校验访问控制：模式归一、去空白、去重、限长。
func normalizeAccess(p AccessPolicy) (AccessPolicy, error) {
	p.Mode = strings.ToLower(strings.TrimSpace(p.Mode))
	if p.Mode == "open" {
		p.Mode = AccessModeOpen
	}
	if p.Mode != AccessModeOpen && p.Mode != AccessModeAllowlist {
		return AccessPolicy{}, fmt.Errorf("bot: 不支持的访问模式 %q", p.Mode)
	}
	p.GroupMode = strings.ToLower(strings.TrimSpace(p.GroupMode))
	switch p.GroupMode {
	case "", "mention":
		p.GroupMode = GroupModeMention
	case GroupModeAll:
	default:
		return AccessPolicy{}, fmt.Errorf("bot: 不支持的群聊触发方式 %q", p.GroupMode)
	}
	var err error
	if p.AllowedUsers, err = cleanAccessIDs("允许的用户", p.AllowedUsers); err != nil {
		return AccessPolicy{}, err
	}
	if p.AllowedChats, err = cleanAccessIDs("允许的聊天", p.AllowedChats); err != nil {
		return AccessPolicy{}, err
	}
	return p, nil
}

// sanitizeAccess 用于读盘：遇到坏配置**不拒绝启动**，按最保守的可用形态收敛
// （模式认不出就回 open？不——回落到「不可用」更糟；这里保持原模式为空，清掉
// 非法条目，让服务照常起来，用户回界面重配即可）。
func sanitizeAccess(p AccessPolicy) AccessPolicy {
	p.Mode = strings.ToLower(strings.TrimSpace(p.Mode))
	if p.Mode != AccessModeAllowlist {
		p.Mode = AccessModeOpen
	}
	if strings.ToLower(strings.TrimSpace(p.GroupMode)) != GroupModeAll {
		p.GroupMode = GroupModeMention
	}
	p.AllowedUsers = trimAccessIDs(p.AllowedUsers)
	p.AllowedChats = trimAccessIDs(p.AllowedChats)
	return p
}

func trimAccessIDs(in []string) []string {
	out := make([]string, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, raw := range in {
		id := strings.TrimSpace(raw)
		if id == "" || len(id) > MaxAccessIDLen || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
		if len(out) >= MaxAccessEntries {
			break
		}
	}
	return out
}

func cleanAccessIDs(label string, in []string) ([]string, error) {
	out := make([]string, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, raw := range in {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if len(id) > MaxAccessIDLen {
			return nil, fmt.Errorf("bot: %s id 太长（最多 %d 个字符）", label, MaxAccessIDLen)
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
		if len(out) > MaxAccessEntries {
			return nil, fmt.Errorf("bot: %s最多 %d 个", label, MaxAccessEntries)
		}
	}
	return out, nil
}

// accessAllows 判断一条入站消息 / 一次卡片点击是否放行。
func accessAllows(p AccessPolicy, chatID, senderID string) bool {
	if p.Mode != AccessModeAllowlist {
		return true
	}
	if len(p.AllowedChats) == 0 && len(p.AllowedUsers) == 0 {
		return false
	}
	chatID = strings.TrimSpace(chatID)
	senderID = strings.TrimSpace(senderID)
	if len(p.AllowedChats) > 0 && !accessChatContains(p.AllowedChats, chatID) {
		return false
	}
	if len(p.AllowedUsers) > 0 && !accessContains(p.AllowedUsers, senderID) {
		return false
	}
	return true
}

// accessChatContains 匹配聊天白名单：Telegram 话题群的绑定键是 `chatID:threadID`，
// 白名单里写群 id 时应当覆盖它下面的所有话题。
func accessChatContains(list []string, chatID string) bool {
	if accessContains(list, chatID) {
		return true
	}
	if i := strings.LastIndexByte(chatID, ':'); i > 0 {
		return accessContains(list, chatID[:i])
	}
	return false
}

func accessContains(list []string, id string) bool {
	if id == "" {
		return false
	}
	for _, v := range list {
		if strings.TrimSpace(v) == id {
			return true
		}
	}
	return false
}

func cloneAccess(p AccessPolicy) AccessPolicy {
	out := p
	out.AllowedUsers = append([]string(nil), p.AllowedUsers...)
	out.AllowedChats = append([]string(nil), p.AllowedChats...)
	return out
}
