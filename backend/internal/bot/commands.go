// 机器人聊天命令：/help /stop /new /status。
//
// 命令在机器人层拦截，**不进模型、不落转录、不消耗 token**。只认这几个精确命令，
// 其余以 `/` 开头的文本（例如 Claude CLI 自己的 `/clear` `/compact`）原样交给对话，
// 避免和 CLI 的斜杠命令打架。
package bot

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// chatCommand 是一条解析后的机器人命令。
type chatCommand struct {
	// Name 是小写命令名，不带斜杠：help / stop / new / status。
	Name string
	// Arg 是 /new 后面的可选标题（其余命令忽略参数）。
	Arg string
}

// parseChatCommand 解析一条精确的机器人命令。
//
// 支持 `/stop@机器人` 这种带 @ 后缀的形态（Telegram 群里的命令菜单会这样发）。
// 认不出（未知命令、边上有别的正文）返回 false，交给普通消息路径。
func parseChatCommand(text string) (chatCommand, bool) {
	trimmed := strings.TrimSpace(text)
	if !strings.HasPrefix(trimmed, "/") {
		return chatCommand{}, false
	}
	token := trimmed
	rest := ""
	if i := strings.IndexAny(trimmed, " \t\r\n"); i >= 0 {
		token = trimmed[:i]
		rest = strings.TrimSpace(trimmed[i+1:])
	}
	if i := strings.IndexByte(token, '@'); i > 0 {
		token = token[:i]
	}
	name := strings.ToLower(strings.TrimPrefix(token, "/"))
	switch name {
	case "help", "stop", "status":
		return chatCommand{Name: name}, true
	case "new":
		return chatCommand{Name: name, Arg: rest}, true
	}
	return chatCommand{}, false
}

func commandHelpText() string {
	return strings.Join([]string{
		"可用命令：",
		"/stop — 停止当前任务",
		"/new [标题] — 新建对话并切换当前聊天",
		"/status — 查看连接、绑定与运行状态",
		"/help — 显示本帮助",
		"",
		"直接发送文字、图片或文件即可继续当前会话。",
	}, "\n")
}

// ChatControlRequest 是机器人命令向网关查询 / 控制会话时带的定位信息。
type ChatControlRequest struct {
	BotID          string
	ChatID         string
	Kind           string
	Workspace      string
	ConversationID string
}

// ChatControlResult 是 /stop 与 /status 需要的会话信息。
type ChatControlResult struct {
	// Stopped 表示确实中断了一条运行中的回合（/stop 用）。
	Stopped bool
	// 以下字段是 /status 展示用；取不到时为空，由 supervisor 回落到机器人默认值。
	ConversationID   string
	Title            string
	Workspace        string
	SessionState     string
	Provider         string
	Model            string
	Effort           string
	PermissionMode   string
	Mode             string
	PendingApprovals int
	// StatusError 是 /status 查询失败时的原因（展示用）。
	StatusError string
}

// ChatController 是可选的网关能力：注入 / 中断某条 IM 绑定对话并读取状态。
//
// 做成可选接口而不是往 Deliverer 里加方法：只做「投递消息」的测试替身和旧调用方
// 不必跟着实现；没接时 /stop /status 只回答本地已知的那部分。
type ChatController interface {
	StopBotChat(ctx context.Context, req ChatControlRequest) (ChatControlResult, error)
	BotChatStatus(ctx context.Context, req ChatControlRequest) (ChatControlResult, error)
}

// commandPlatformName 是 /status 里给用户看的平台名。
func commandPlatformName(platform string) string {
	switch platform {
	case PlatformDingtalk:
		return "钉钉"
	case PlatformLark:
		return "飞书"
	case PlatformQQ:
		return "QQ"
	case PlatformTelegram:
		return "Telegram"
	case PlatformWeixin:
		return "微信"
	}
	return platform
}

// commandConnLabel 把机器人运行态折成一句人话。
func commandConnLabel(b Bot) string {
	if !b.Enabled {
		return "已停用"
	}
	switch b.State {
	case StateOnline:
		return "已连接"
	case StateConnecting:
		return "连接中"
	case StateError:
		if b.LastError != "" {
			return "连接失败：" + b.LastError
		}
		return "连接失败"
	}
	return "未连接"
}

// commandSessionLabel 把会话状态折成 /status 里展示的文字。
func commandSessionLabel(state string, pending int) string {
	var s string
	switch state {
	case "busy":
		s = "运行中"
	case "starting":
		s = "启动中"
	case "ready":
		s = "空闲"
	case "closed":
		s = "已结束"
	default:
		s = "未启动（发消息时自动启动）"
	}
	if pending > 0 {
		s += fmt.Sprintf("，有 %d 个待处理审批 / 提问", pending)
	}
	return s
}

func commandModeLabel(mode string) string {
	switch lowerTrim(mode) {
	case "minimal":
		return "极简模式"
	case "chat":
		return "聊天模式"
	}
	return "标准模式"
}

func lowerTrim(s string) string {
	return strings.ToLower(strings.TrimSpace(s))
}

func shortConversationID(id string) string {
	runes := []rune(strings.TrimSpace(id))
	if len(runes) <= 8 {
		return string(runes)
	}
	return string(runes[:8]) + "…"
}

// runCommand 执行一条已解析的机器人命令并直接回一条消息。
func (s *Supervisor) runCommand(b Bot, in Inbound, cmd chatCommand, bind Binding, hasBind bool) {
	if b.Access.DenyCommands {
		s.sendCommandReply(b, in, "聊天命令已关闭（可在 Web 端 BOT 页的「访问控制」里开启）。")
		return
	}
	workspace := b.Defaults.Workspace
	convID := ""
	if hasBind {
		if strings.TrimSpace(bind.Workspace) != "" {
			workspace = bind.Workspace
		}
		convID = strings.TrimSpace(bind.ConversationID)
	}
	req := ChatControlRequest{BotID: b.ID, ChatID: in.ChatID, Kind: in.Kind, Workspace: workspace, ConversationID: convID}
	switch cmd.Name {
	case "help":
		s.sendCommandReply(b, in, commandHelpText())
	case "stop":
		s.commandStop(b, in, req)
	case "new":
		s.commandNew(b, in, cmd.Arg, req, hasBind)
	case "status":
		s.commandStatus(b, in, bind, hasBind, req)
	}
}

func (s *Supervisor) commandStop(b Bot, in Inbound, req ChatControlRequest) {
	stoppedSession := false
	if req.ConversationID != "" && s.controller != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		res, err := s.controller.StopBotChat(ctx, req)
		if err != nil {
			// 中断没发出去：保留待回复记录，别把这一轮的回包资格先丢掉。
			s.sendCommandReply(b, in, "停止失败："+err.Error())
			return
		}
		stoppedSession = res.Stopped
	}
	// 再摘掉这一聊天在本进程里记的待回复（以及流式卡片 / 状态表情）：interrupt 之后
	// CLI 还会把这一轮收尾，不摘的话轮末会再给用户发一份「半截答案」。
	clearedPending := s.clearPendingForChat(b.ID, in.ChatID)
	if stoppedSession || clearedPending {
		s.sendCommandReply(b, in, "已停止当前任务。")
		return
	}
	s.sendCommandReply(b, in, "当前没有在运行的任务。")
}

func (s *Supervisor) commandNew(b Bot, in Inbound, titleArg string, req ChatControlRequest, hasBind bool) {
	if s.chatBusy(b.ID, in.ChatID, req) {
		s.sendCommandReply(b, in, "当前有任务在运行，请先发送 /stop 再新建对话。")
		return
	}
	if strings.TrimSpace(req.Workspace) == "" {
		s.sendCommandReply(b, in, "机器人还没有配置默认工作区，请先在 Web 端 BOT 页补上。")
		return
	}
	title := strings.TrimSpace(titleArg)
	if !hasBind {
		s.sendCommandReply(b, in, fmt.Sprintf("当前聊天还没有历史对话，下一条消息会在工作区「%s」里自动新建一条对话。", req.Workspace))
		return
	}
	if _, err := s.store.ResetConversation(b.ID, in.ChatID, title); err != nil {
		s.sendCommandReply(b, in, "新建对话失败："+err.Error())
		return
	}
	// 旧对话上的文字审批 / 提问状态不能带到新对话。
	s.clearTextInteractionsForChat(b.ID, in.ChatID)
	if title != "" {
		s.sendCommandReply(b, in, fmt.Sprintf("已新建对话「%s」，下一条消息会在工作区「%s」里开始一条新对话。", truncate(title, MaxTitleLen), req.Workspace))
		return
	}
	s.sendCommandReply(b, in, fmt.Sprintf("已新建对话，下一条消息会在工作区「%s」里开始一条新对话。", req.Workspace))
}

func (s *Supervisor) commandStatus(b Bot, in Inbound, bind Binding, hasBind bool, req ChatControlRequest) {
	var info ChatControlResult
	info.ConversationID = req.ConversationID
	info.Workspace = req.Workspace
	if req.ConversationID != "" && s.controller != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if got, err := s.controller.BotChatStatus(ctx, req); err == nil {
			info = got
		} else {
			info.StatusError = err.Error()
		}
	}
	workspace := firstNonEmpty(info.Workspace, req.Workspace)
	if workspace == "" {
		workspace = "未配置"
	}
	conv := "未绑定（下一条消息自动新建）"
	if info.ConversationID != "" {
		label := shortConversationID(info.ConversationID)
		if strings.TrimSpace(info.Title) != "" {
			label = fmt.Sprintf("%s（%s）", strings.TrimSpace(info.Title), label)
		}
		conv = label
	} else if hasBind && strings.TrimSpace(bind.NextTitle) != "" {
		conv = fmt.Sprintf("未绑定（下一条消息将新建「%s」）", bind.NextTitle)
	}
	model := "跟随设置里的默认"
	if strings.TrimSpace(info.Model) != "" {
		model = strings.TrimSpace(info.Model)
		if strings.TrimSpace(info.Provider) != "" {
			model = info.Provider + "/" + model
		}
		if strings.TrimSpace(info.Effort) != "" && info.Effort != "default" {
			model += "（推理：" + info.Effort + "）"
		}
	}
	perm := firstNonEmpty(strings.TrimSpace(info.PermissionMode), strings.TrimSpace(b.Defaults.PermissionMode))
	if perm == "" {
		perm = "跟随设置里的默认"
	}
	lines := []string{
		fmt.Sprintf("机器人：%s（%s）", b.Label, commandPlatformName(b.Platform)),
		"连接：" + commandConnLabel(b),
		"工作区：" + workspace,
		"对话：" + conv,
	}
	if info.StatusError != "" {
		lines = append(lines, "运行状态：读取失败（"+info.StatusError+"）")
	} else {
		lines = append(lines, "运行状态："+commandSessionLabel(info.SessionState, info.PendingApprovals))
	}
	lines = append(lines,
		"模型："+model,
		"权限："+perm+" · 模式："+commandModeLabel(firstNonEmpty(info.Mode, b.Defaults.Mode)),
	)
	s.sendCommandReply(b, in, strings.Join(lines, "\n"))
}

// chatBusy 判断这条聊天当前是否有任务在跑（/new 拒绝切换）。
func (s *Supervisor) chatBusy(botID, chatID string, req ChatControlRequest) bool {
	s.mu.Lock()
	for _, pr := range s.replyFns {
		if pr.bot.ID == botID && pr.chatID == chatID {
			s.mu.Unlock()
			return true
		}
	}
	s.mu.Unlock()
	if req.ConversationID != "" && s.controller != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if st, err := s.controller.BotChatStatus(ctx, req); err == nil {
			return st.SessionState == "busy" || st.SessionState == "starting"
		}
	}
	return false
}

// clearPendingForChat 摘掉某个聊天的待回复记录，并停掉流式卡片、清掉状态表情。
func (s *Supervisor) clearPendingForChat(botID, chatID string) bool {
	s.mu.Lock()
	var streams []*replyStream
	found := false
	for sid, pr := range s.replyFns {
		if pr.bot.ID != botID || pr.chatID != chatID {
			continue
		}
		found = true
		delete(s.replyFns, sid)
		if st := s.streams[sid]; st != nil {
			streams = append(streams, st)
			delete(s.streams, sid)
		}
		if pr.reaction != nil {
			pr.reaction.clear()
		}
		if pr.stopTyping != nil {
			pr.stopTyping()
		}
	}
	s.mu.Unlock()
	for _, st := range streams {
		st.stop()
	}
	if s.store != nil && s.store.DeletePendingDeliveryByChat(botID, chatID) {
		// 重启前留下、恢复循环还没补发的记录也算「有待处理任务」。
		found = true
	}
	s.clearTextInteractionsForChat(botID, chatID)
	return found
}

// sendCommandReply 直接给触发命令的聊天回一条文本（不进会话、不挂状态表情）。
func (s *Supervisor) sendCommandReply(b Bot, in Inbound, text string) {
	a, ok := AdapterFor(b.Platform)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	replyTo := in.MsgID
	if in.ReplyToken != "" {
		replyTo = in.ReplyToken
	}
	target := SendTarget{ChatID: in.ChatID, Kind: in.Kind, UserID: in.SenderID}
	for _, part := range splitReplyFor(b.Platform, text) {
		if _, err := a.Send(ctx, b, target, part, replyTo); err != nil {
			s.log.Printf("机器人命令回复失败（%s）: %v", b.Label, err)
			return
		}
	}
}
