package gateway

import (
	"strings"

	"ccweb/backend/internal/schedule"
)

// 对话列表的两枚来源标记：这条对话是不是**从某个 IM 聊天投递出来的**、有没有
// **自动化任务在往它里面投**。
//
// 两个标记都是**现算**的，不往 `conversations.json` 里存第二份。理由与取舍：
//   - 判据已经在别处存在且是权威：`bots.json` 的绑定记着「这条聊天用哪条对话」，
//     `schedules.json` 的 `Target` / `Deliveries` 记着「这条任务投给谁」；
//   - 存第二份就要在每一条写路径上同步清（机器人改名、删机器人、换绑工作区、
//     `/clear` 换 id、任务改目标 / 暂停 / 删除 / 结束），漏一条就是一枚对不上的
//     标记，而这两个标记要回答的本来就是「**现在**成不成立」；
//   - 代价是机器人 / 任务被删之后，那条历史对话不再带标记——这恰好是正确答案
//     （来源已经不成立了），与 `conversation.Record.ForkedFrom` 同一条尺子：
//     标记只给界面看，不承担「这条对话是什么」的永久身份。

// markConversationOrigins 给列表里的每一行补上 `Bot` / `Schedule`。
//
// 一次调用只读两份存储各一遍（不是每行一次），代价是 O(绑定数 + 任务数 + 投递记录数)；
// 投递记录每条任务最多留 `schedule.MaxDeliveries` 条，所以它的上界是固定的。
func (s *Server) markConversationOrigins(list []conversationEntry) {
	if len(list) == 0 {
		return
	}
	bots := s.botChatOrigins()
	sched := s.scheduleOrigins()
	for i := range list {
		if label, ok := bots[list[i].ID]; ok {
			list[i].Bot = label
		}
		if name, ok := sched[list[i].ID]; ok {
			list[i].Schedule = name
		}
	}
}

// botChatOrigins 返回「对话 id → 来源聊天」的展示文案。
//
// 文案是 `机器人名称 · 聊天名`（聊天名由平台给，群聊是群名、单聊是对方昵称）。
// **不带平台名**：三个平台的名字在界面上是前端的标签（`PLATFORM_LABEL`），后端
// 再写一份就是第二套中英文对照；侧栏那枚图标本来也不区分平台。
//
// 同一条对话被多个聊天绑着时取**先出现的那一个**（`Store.List` 的顺序固定，
// 所以每次刷新拿到的是同一个答案，不会来回跳）。这在实际数据里很少见：绑定冲突
// 检查挡的是「同一个聊天绑两条机器人」，不挡「一条对话被两个聊天关联」。
func (s *Server) botChatOrigins() map[string]string {
	out := map[string]string{}
	if s.d.Bots == nil {
		return out
	}
	for _, b := range s.d.Bots.List() {
		label := strings.TrimSpace(b.Label)
		for _, bind := range b.Bindings {
			id := strings.TrimSpace(bind.ConversationID)
			if id == "" {
				continue
			}
			if _, seen := out[id]; seen {
				continue
			}
			out[id] = botOriginLabel(label, bind.Title)
		}
	}
	return out
}

// botOriginLabel 拼「机器人名称 · 聊天名」；任一侧为空时只留另一侧。
func botOriginLabel(botLabel, chatTitle string) string {
	botLabel = strings.TrimSpace(botLabel)
	chatTitle = strings.TrimSpace(chatTitle)
	switch {
	case botLabel != "" && chatTitle != "":
		return botLabel + " · " + chatTitle
	case botLabel != "":
		return botLabel
	default:
		return chatTitle
	}
}

// scheduleOrigins 返回「对话 id → 任务名」。
//
// 两个来源合起来才算完整，**缺一个就会漏掉一整类对话**：
//   - `Target`：`conversation`（用户指定的那条）与 `new-reuse`（首次投递后回填）
//     钉在一条固定对话上——这是「之后每一轮都投给它」的那个；
//   - `Deliveries`：`new-each` 每次都新建一条、`Target` 上什么都不留，只有投递
//     记录里认得它。不读这里的话，`new-each` 任务造的对话**永远不会有标记**。
//
// `ended` 的任务不再投递，但它的投递记录仍然说明这些对话是怎么来的——所以
// **不按状态过滤**：一条跑完的一次性任务，它投过的那条对话照样该标着来源。
func (s *Server) scheduleOrigins() map[string]string {
	out := map[string]string{}
	if s.d.Schedules == nil {
		return out
	}
	for _, t := range s.d.Schedules.List() {
		name := strings.TrimSpace(t.Name)
		if name == "" {
			// 名字已被清空的任务不该在侧栏留下一个空标记（Validate 不允许，
			// 但这里不依赖它：标记是只读装饰，缺个名字就不标）。
			continue
		}
		if id := strings.TrimSpace(t.Target.ConversationID); id != "" &&
			(t.Target.Kind == schedule.TargetConversation || t.Target.Kind == schedule.TargetNewReuse) {
			if _, seen := out[id]; !seen {
				out[id] = name
			}
		}
		for _, d := range t.Deliveries {
			id := strings.TrimSpace(d.ConversationID)
			if id == "" {
				continue
			}
			if _, seen := out[id]; !seen {
				out[id] = name
			}
		}
	}
	return out
}
