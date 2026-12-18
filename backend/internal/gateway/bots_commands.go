// IM 机器人聊天命令（/stop /status）在网关侧的会话控制。
//
// bot.Supervisor 只认接口（bot.ChatController），不直接碰 manager / conversations；
// 这里复用网关既有的会话对象与对话元数据：
//   - /stop 走 session.Interrupt()——与 Web 端点「停止」同一条路（会清挂起审批并广播
//     permission.resolved）；
//   - /status 只读，不启动进程、不改任何状态：会话没在跑就如实说「未启动」。
package gateway

import (
	"context"
	"strings"

	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/bot"
)

// StopBotChat 实现 bot.ChatController：中断这条绑定对话当前运行中的回合。
func (s *Server) StopBotChat(_ context.Context, req bot.ChatControlRequest) (bot.ChatControlResult, error) {
	convID := strings.TrimSpace(req.ConversationID)
	res := bot.ChatControlResult{ConversationID: convID, Workspace: strings.TrimSpace(req.Workspace)}
	if convID == "" || s.d.Manager == nil {
		return res, nil
	}
	sess, ok := s.d.Manager.Get(convID)
	if !ok {
		return res, nil
	}
	res.SessionState = sess.State()
	if sess.State() != session.StateBusy {
		return res, nil
	}
	if err := sess.Interrupt(); err != nil {
		return res, err
	}
	res.Stopped = true
	return res, nil
}

// BotChatStatus 实现 bot.ChatController：汇总这条聊天当前的连接 / 绑定 / 会话信息。
func (s *Server) BotChatStatus(_ context.Context, req bot.ChatControlRequest) (bot.ChatControlResult, error) {
	res := bot.ChatControlResult{
		ConversationID: strings.TrimSpace(req.ConversationID),
		Workspace:      strings.TrimSpace(req.Workspace),
	}
	var (
		b      bot.Bot
		hasBot bool
	)
	if s.d.Bots != nil && req.BotID != "" {
		b, hasBot = s.d.Bots.Get(req.BotID)
	}
	if res.ConversationID != "" && s.d.Conversations != nil {
		if rec, ok := s.d.Conversations.Get(res.ConversationID); ok {
			res.Title = rec.Title
			if res.Workspace == "" && rec.Cwd != "" {
				res.Workspace = rec.Cwd
			}
			if rec.Model != "" {
				res.Provider = rec.Provider
				res.Model = rec.Model
				res.Effort = rec.Effort
			}
			res.PermissionMode = rec.PermissionMode
			res.Mode = rec.Mode
		}
	}
	if res.ConversationID != "" && s.d.Manager != nil {
		if sess, ok := s.d.Manager.Get(res.ConversationID); ok {
			res.SessionState = sess.State()
			res.PendingApprovals = len(sess.PendingPermissions())
			if info, ok := s.conversationInfo(res.ConversationID); ok {
				if res.Workspace == "" {
					res.Workspace = info.Cwd
				}
				if res.Model == "" && info.Model != "" {
					res.Provider = info.Provider
					res.Model = info.Model
					res.Effort = info.Effort
				}
				if res.PermissionMode == "" {
					res.PermissionMode = info.PermissionMode
				}
				if res.Mode == "" {
					res.Mode = info.Mode
				}
			}
		}
	}
	if hasBot {
		if res.Workspace == "" {
			res.Workspace = b.Defaults.Workspace
		}
		if res.Model == "" && b.Defaults.Model != "" {
			res.Provider = b.Defaults.Provider
			res.Model = b.Defaults.Model
			res.Effort = b.Defaults.Effort
		}
		if res.PermissionMode == "" {
			res.PermissionMode = b.Defaults.PermissionMode
		}
		if res.Mode == "" {
			res.Mode = b.Defaults.Mode
		}
	}
	return res, nil
}
