// IM 侧审批：把「某条会话卡在 can_use_tool 上」这件事投到绑定过它的聊天里，
// 再把聊天里点的按钮折回一次正常的审批回包。
//
// 两条约束来自坑库 bots.md 与 protocol-approval.md：
//   - **审批是会话级状态**：回包必须走 `session.ReplyPermission`（它负责抢占、
//     去重、广播 `permission.resolved`），IM 这条路上不能自己写 stdin——那样别的
//     设备上的卡片永远不会被撤掉。
//   - **群聊不审批**：群里任何人点一下就是一次真实授权。群聊只发一句话的提醒，
//     按钮只在单聊里出现（见 bot.Supervisor.NotifyPermission / OnAction）。
package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"strings"

	"ccweb/backend/internal/agent/session"
	"ccweb/backend/internal/bot"
)

// NotifyBotPermission 实现 bot.PermissionNotifier：把一条审批通知投到 IM。
//
// 只做「转发」：谁该收到、发卡片还是发一句话，全部由 bot.Supervisor 决定
// （它才认识绑定表）。这里负责的是把审批载荷翻成人话。
func (s *Server) NotifyBotPermission(ctx context.Context, n bot.PermissionNotice) (bool, error) {
	if s.d.BotsSupervisor == nil {
		return false, nil
	}
	return s.d.BotsSupervisor.NotifyPermission(ctx, n)
}

// ReplyBotPermission 实现 bot.Approver：把一次按钮点击变成审批回包。
//
// **必须走 session.ReplyPermission**：它持有会话级的抢占（同一 request_id 只认
// 第一份回包）与 `permission.resolved` 广播。IM 这条路自己写 stdin 的话，别的
// 设备（浏览器）上的卡片会一直挂着——而 CLI 那边早就继续跑了。
func (s *Server) ReplyBotPermission(_ context.Context, sessionID, requestID string, allow bool, answers map[string]string) error {
	if s.d.Manager == nil {
		return errors.New("会话管理未启用")
	}
	sess, ok := s.d.Manager.Get(sessionID)
	if !ok {
		return errors.New("这条会话已经不在运行了")
	}
	reply := session.PermissionReply{Allow: allow}
	if !allow {
		reply.Message = "用户在 IM 里拒绝了这次调用"
	}
	// 模型提问的作答：**答案必须放在 updatedInput 里**，只回 allow 不带 updatedInput
	// 的话模型拿不到任何选择（等于没答）。形状是 `{questions: 原样, answers: {...}}`，
	// questions 从挂起的请求里取（见 protocol-approval.md 的 4.2.1）。
	if len(answers) > 0 {
		if raw, err := s.permissionUpdatedInput(sessionID, requestID, answers); err == nil {
			reply.UpdatedInput = raw
		}
	}
	return sess.ReplyPermission(requestID, reply)
}

// permissionUpdatedInput 从挂起的审批里取原样的 `questions`，配上答案。
//
// questions 必须**原样回传**：CLI 按问题原文匹配答案，我们重写一遍就匹配不上。
func (s *Server) permissionUpdatedInput(sessionID, requestID string, answers map[string]string) (json.RawMessage, error) {
	sess, ok := s.d.Manager.Get(sessionID)
	if !ok {
		return nil, errors.New("会话不在")
	}
	for _, raw := range sess.PendingPermissions() {
		var p struct {
			RequestID string          `json:"request_id"`
			Input     json.RawMessage `json:"input"`
		}
		if json.Unmarshal(raw, &p) != nil || p.RequestID != requestID {
			continue
		}
		var input struct {
			Questions json.RawMessage `json:"questions"`
		}
		if err := json.Unmarshal(p.Input, &input); err != nil || len(input.Questions) == 0 {
			return nil, errors.New("这条提问没有 questions")
		}
		return json.Marshal(map[string]any{
			"questions": input.Questions,
			"answers":   answers,
		})
	}
	return nil, errors.New("找不到挂起的提问")
}

// permissionNotifier 把 Server 包一层，避免 *Server 的方法名与 bot 包的
// PermissionNotifier 撞名（`NotifyPermission` 在 supervisor 上已有同签名的版本）。
type permissionNotifier struct{ s *Server }

func (p permissionNotifier) NotifyPermission(ctx context.Context, n bot.PermissionNotice) (bool, error) {
	return p.s.NotifyBotPermission(ctx, n)
}

// BotPermissionNotice 把一条 `permission` 事件的载荷折成 IM 通知。
//
// **载荷不是 control_request 信封**：会话已经把 `can_use_tool` 解成扁平的一份
// （`session.permPayload`：request_id / tool_name / display_name / description /
// input …），事件里带的就是它。所以这里按那个形状解，不能走
// `protocol.ParsePermission`——那条路要求 `{type, request:{subtype:"can_use_tool"}}`，
// 对这份载荷永远返回 false，症状是「IM 里一条审批都收不到」。
//
// 标题与正文按**入参形状**取（与前端审批卡同一条规矩，见 protocol-approval.md）：
// 认的是 `command` / `file_path` / `plan` 这些形状，不是工具名——工具名是 CLI 的
// 私有约定，会随版本漂移，而形状稳定。
//
// `AskUserQuestion` 单独处理：它走同一条通道但不是审批，选项要变成按钮。
func BotPermissionNotice(sessionID string, raw json.RawMessage) (bot.PermissionNotice, bool) {
	var p struct {
		RequestID   string          `json:"request_id"`
		ToolName    string          `json:"tool_name"`
		DisplayName string          `json:"display_name"`
		Description string          `json:"description"`
		Input       json.RawMessage `json:"input"`
	}
	if err := json.Unmarshal(raw, &p); err != nil || p.RequestID == "" {
		return bot.PermissionNotice{}, false
	}
	name := firstNonEmptyStr(p.DisplayName, p.ToolName, "工具调用")
	n := bot.PermissionNotice{
		SessionID: sessionID,
		RequestID: p.RequestID,
		Title:     name,
		Body:      permissionBody(p.Description, p.Input),
	}
	if p.ToolName == "AskUserQuestion" {
		questions := parseAskQuestions(p.Input)
		if len(questions) == 0 {
			// 认不出题目结构就不发卡片：发出去点了也没法把答案拼回去。
			return bot.PermissionNotice{}, false
		}
		n.Questions = questions
		n.Title = firstNonEmptyStr(questions[0].Header, "模型提问")
		n.Body = questions[0].Question
	}
	return n, true
}

// AskQuestion 是一道题在 IM 侧的样子。
type AskQuestion = bot.AskQuestion

// parseAskQuestions 解析 `input.questions`。
func parseAskQuestions(input json.RawMessage) []AskQuestion {
	var in struct {
		Questions []struct {
			Question    string `json:"question"`
			Header      string `json:"header"`
			MultiSelect bool   `json:"multiSelect"`
			Options     []struct {
				Label string `json:"label"`
			} `json:"options"`
		} `json:"questions"`
	}
	if err := json.Unmarshal(input, &in); err != nil {
		return nil
	}
	out := make([]AskQuestion, 0, len(in.Questions))
	for _, q := range in.Questions {
		if q.Question == "" {
			continue
		}
		aq := AskQuestion{Question: q.Question, Header: q.Header, MultiSelect: q.MultiSelect}
		for _, o := range q.Options {
			if o.Label != "" {
				aq.Options = append(aq.Options, o.Label)
			}
		}
		out = append(out, aq)
	}
	return out
}

// permissionBody 从入参里取「这次要做什么」。
func permissionBody(description string, input json.RawMessage) string {
	if strings.TrimSpace(description) != "" {
		return strings.TrimSpace(description)
	}
	var in map[string]json.RawMessage
	if err := json.Unmarshal(input, &in); err != nil {
		return ""
	}
	// 按形状取，顺序即优先级：命令 > 路径 > 计划 > 技能。
	for _, key := range []string{"command", "file_path", "path", "notebook_path", "plan", "skill"} {
		if v, ok := in[key]; ok {
			var sv string
			if json.Unmarshal(v, &sv) == nil && strings.TrimSpace(sv) != "" {
				return strings.TrimSpace(sv)
			}
		}
	}
	return ""
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}
