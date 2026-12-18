// 单聊里的文字交互：审批回复（批准 / 拒绝）与 AskUserQuestion 的多选 / 多题作答。
//
// 卡片按钮只能表达「单题、单选、≤5 个选项」；多选、多题、超过 5 个选项，以及钉钉 /
// 微信这类没有按钮能力的平台，统一走文字状态机：
//   - 通知发出后登记一条 pendingTextInteraction（键是 botID+chatID）；
//   - 下一条来自这个聊天的文本先交给 handleTextInteraction：审批匹配关键词、提问按
//     当前题解析序号 / 选项文字 / 自由文本；
//   - 多题逐题追问（发下一题），最后一题后提交 `updatedInput.answers`；多选支持
//     逗号分隔序号或选项文字，也允许把自由文本作为自定义答案一起带上。
//
// 状态只在单聊、且机器人开了「单聊里审批」时登记；群聊永远只做提醒。状态在收尾
// （提交、/stop、轮末、会话结束、超过 30 分钟）时清理；按钮点击成功也会按 request
// 摘掉对应文字状态，避免同一次审批两个入口重复回包。
package bot

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"
)

var textInteractionMaxAge = 30 * time.Minute

type pendingTextInteraction struct {
	sessionID string
	requestID string
	createdAt time.Time
	// approval 为 true 时是「批准 / 拒绝」审批；否则是模型提问状态机。
	approval  bool
	questions []AskQuestion
	answers   map[string]any
	index     int
}

func textInteractionKey(botID, chatID string) string {
	return botID + "\x00" + chatID
}

func pruneTextInteractions(list []*pendingTextInteraction, now time.Time) []*pendingTextInteraction {
	out := list[:0]
	for _, it := range list {
		if it != nil && now.Sub(it.createdAt) <= textInteractionMaxAge {
			out = append(out, it)
		}
	}
	return out
}

func (s *Supervisor) registerTextInteraction(botID, chatID string, it *pendingTextInteraction) {
	if it == nil {
		return
	}
	it.createdAt = time.Now()
	if it.answers == nil {
		it.answers = map[string]any{}
	}
	key := textInteractionKey(botID, chatID)
	s.mu.Lock()
	list := pruneTextInteractions(s.interactions[key], it.createdAt)
	s.interactions[key] = append(list, it)
	s.mu.Unlock()
}

// removeInteractionLocked 必须在持有 s.mu 时调用。
func (s *Supervisor) removeInteractionLocked(requestID string) {
	if requestID == "" {
		return
	}
	for key, list := range s.interactions {
		kept := list[:0]
		for _, it := range list {
			if it == nil || it.requestID == requestID {
				continue
			}
			kept = append(kept, it)
		}
		if len(kept) == 0 {
			delete(s.interactions, key)
		} else {
			s.interactions[key] = kept
		}
	}
}

func (s *Supervisor) removeTextInteractionByRequest(requestID string) {
	if requestID == "" {
		return
	}
	s.mu.Lock()
	s.removeInteractionLocked(requestID)
	s.mu.Unlock()
}

func (s *Supervisor) removeTextInteractionsForSession(sessionID string) {
	if sessionID == "" {
		return
	}
	s.mu.Lock()
	for key, list := range s.interactions {
		kept := list[:0]
		for _, it := range list {
			if it == nil || it.sessionID == sessionID {
				continue
			}
			kept = append(kept, it)
		}
		if len(kept) == 0 {
			delete(s.interactions, key)
		} else {
			s.interactions[key] = kept
		}
	}
	s.mu.Unlock()
}

func (s *Supervisor) clearTextInteractionsForChat(botID, chatID string) {
	key := textInteractionKey(botID, chatID)
	s.mu.Lock()
	delete(s.interactions, key)
	s.mu.Unlock()
}

func (s *Supervisor) clearAllTextInteractions() {
	s.mu.Lock()
	s.interactions = map[string][]*pendingTextInteraction{}
	s.mu.Unlock()
}

// parseApprovalReply 识别文字审批回复。只认明确的批准 / 拒绝词，其它文本照常当普通消息。
func parseApprovalReply(text string) (allow, ok bool) {
	t := strings.ToLower(strings.TrimSpace(text))
	t = strings.TrimRight(t, "。.!！?？ ")
	switch t {
	case "批准", "同意", "允许", "可以", "确认", "是", "好", "好的", "approve", "approved", "allow", "yes", "y", "ok":
		return true, true
	case "拒绝", "不同意", "不允许", "不行", "不", "取消", "reject", "rejected", "deny", "no", "n":
		return false, true
	}
	return false, false
}

// parseQuestionAnswer 把一条文字回复折成 AskUserQuestion 的答案值：
// 单选是 string，多选是 []string。序号从 1 开始；匹配不到选项时按自定义文本处理。
func parseQuestionAnswer(q AskQuestion, text string) any {
	raw := strings.TrimSpace(text)
	if q.MultiSelect {
		tokens := splitAnswerTokens(raw)
		out := make([]string, 0, len(tokens))
		seen := map[string]bool{}
		add := func(v string) {
			v = strings.TrimSpace(v)
			if v == "" || seen[v] {
				return
			}
			seen[v] = true
			out = append(out, v)
		}
		for _, tok := range tokens {
			if label, ok := matchQuestionOption(q, tok); ok {
				add(label)
			} else if tok != "" {
				add(tok) // 自定义答案与选项混选：原样追加
			}
		}
		if len(out) == 0 {
			add(raw)
		}
		return out
	}
	if label, ok := matchQuestionOption(q, raw); ok {
		return label
	}
	return raw
}

func splitAnswerTokens(s string) []string {
	return strings.FieldsFunc(s, func(r rune) bool {
		switch r {
		case ',', '，', '、', ';', '；', '\n':
			return true
		}
		return false
	})
}

func matchQuestionOption(q AskQuestion, token string) (string, bool) {
	tok := strings.TrimSpace(token)
	if tok == "" {
		return "", false
	}
	if n, err := strconv.Atoi(tok); err == nil {
		if n >= 1 && n <= len(q.Options) {
			return q.Options[n-1], true
		}
		return "", false
	}
	for _, opt := range q.Options {
		if strings.EqualFold(strings.TrimSpace(opt), tok) {
			return opt, true
		}
	}
	return "", false
}

func questionPrompt(q AskQuestion, index, total int) string {
	var b strings.Builder
	title := strings.TrimSpace(q.Header)
	if title == "" {
		title = "模型提问"
	}
	if total > 1 {
		fmt.Fprintf(&b, "%s（%d/%d）\n%s\n", title, index+1, total, q.Question)
	} else {
		fmt.Fprintf(&b, "%s\n%s\n", title, q.Question)
	}
	if len(q.Options) > 0 {
		b.WriteString("\n")
		for i, opt := range q.Options {
			fmt.Fprintf(&b, "%d. %s\n", i+1, opt)
		}
		if q.MultiSelect {
			b.WriteString("\n可多选：用逗号分隔序号或选项文字，也可以直接回复文字作为自定义答案。")
		} else {
			b.WriteString("\n请回复序号、选项文字，或直接输入自定义回答。")
		}
	} else {
		b.WriteString("\n请直接回复文字回答。")
	}
	if total > 1 {
		b.WriteString(fmt.Sprintf("（还剩 %d 题）", total-index-1))
	}
	return b.String()
}

func approvalPromptText(n PermissionNotice) string {
	text := "需要审批：" + n.Title
	if strings.TrimSpace(n.Body) != "" {
		text += "\n\n" + truncate(n.Body, 1200)
	}
	return text + "\n\n回复「批准」或「拒绝」来处理（也可在 Web 端处理）。"
}

// handleTextInteraction 尝试把一条入站文本当成审批 / 提问的回答；返回 true 表示已消费，
// 不要再投给模型。
func (s *Supervisor) handleTextInteraction(b Bot, in Inbound) bool {
	text := strings.TrimSpace(in.Text)
	if text == "" || len(in.Media) > 0 {
		return false
	}
	key := textInteractionKey(b.ID, in.ChatID)
	now := time.Now()
	s.mu.Lock()
	list := pruneTextInteractions(s.interactions[key], now)
	if len(list) == 0 {
		delete(s.interactions, key)
		s.mu.Unlock()
		return false
	}
	s.interactions[key] = list
	// 最新登记的那条优先（同聊天并行多条审批时，先回答最近收到的那条）。
	var item *pendingTextInteraction
	for i := len(list) - 1; i >= 0; i-- {
		if list[i] != nil {
			item = list[i]
			break
		}
	}
	approver := s.approver
	if item == nil {
		s.mu.Unlock()
		return false
	}
	if item.approval {
		allow, ok := parseApprovalReply(text)
		if !ok {
			s.mu.Unlock()
			return false
		}
		if approver == nil {
			// 没有审批回包能力（装配层没接 approver）：保留状态，不吞消息。
			s.mu.Unlock()
			return false
		}
		sessionID, requestID := item.sessionID, item.requestID
		s.removeInteractionLocked(requestID)
		s.mu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := approver.ReplyBotPermission(ctx, sessionID, requestID, allow, nil); err != nil {
			s.finishPendingCard(requestID, "这条审批已失效或已在其他端处理。")
			s.sendCommandReply(b, in, "这条审批已失效或已在其他端处理。")
			return true
		}
		verdict := "已拒绝"
		if allow {
			verdict = "已批准"
		}
		s.finishPendingCard(requestID, verdict)
		if allow {
			s.sendCommandReply(b, in, "已批准。")
		} else {
			s.sendCommandReply(b, in, "已拒绝。")
		}
		return true
	}

	if item.index >= len(item.questions) {
		s.removeInteractionLocked(item.requestID)
		s.mu.Unlock()
		return false
	}
	q := item.questions[item.index]
	item.answers[q.Question] = parseQuestionAnswer(q, text)
	item.index++
	if item.index < len(item.questions) {
		next := item.questions[item.index]
		prompt := questionPrompt(next, item.index, len(item.questions))
		s.mu.Unlock()
		s.sendCommandReply(b, in, prompt)
		return true
	}
	answers := item.answers
	sessionID, requestID := item.sessionID, item.requestID
	s.removeInteractionLocked(requestID)
	s.mu.Unlock()
	if approver == nil {
		return true
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := approver.ReplyBotPermission(ctx, sessionID, requestID, true, answers); err != nil {
		s.finishPendingCard(requestID, "回答提交失败或这条提问已失效。")
		s.sendCommandReply(b, in, "回答提交失败或这条提问已失效。")
		return true
	}
	s.finishPendingCard(requestID, "已提交回答。")
	s.sendCommandReply(b, in, "已提交回答。")
	return true
}

// finishPendingCard 在文字回复处理完审批 / 提问后，把已经发出的卡片就地更新成结论
// （摘掉还能再点的按钮）；没有发过卡片（文字提示路径）时是 no-op。
func (s *Supervisor) finishPendingCard(requestID, verdict string) {
	if requestID == "" {
		return
	}
	s.mu.Lock()
	pc, ok := s.cards[requestID]
	if ok {
		delete(s.cards, requestID)
	}
	s.mu.Unlock()
	if !ok {
		return
	}
	aa, ok := ActionAdapterFor(pc.bot.Platform)
	if !ok {
		return
	}
	title := pc.bot.Label + " · 审批"
	if pc.question {
		title = pc.bot.Label + " · 模型提问"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	card := Card{Title: title, Body: verdict + "\n\n请求 " + requestID}
	if err := aa.UpdateCard(ctx, pc.bot, SendTarget{ChatID: pc.chatID, Kind: pc.kind, UserID: pc.userID}, pc.msgID, "", card); err != nil {
		s.log.Printf("机器人更新文字回复后的卡片失败（%s）: %v", pc.bot.Label, err)
	}
}
