// 平台适配器接口：长连接的生命周期由 supervisor 管，收发由各平台实现。
//
// 约定（两个平台共用的最小契约）：
//   - Run 是**一次**连接的生命周期，返回 nil 表示平台让我们正常断开（例如钉钉的
//     disconnect 推送、连接过期），supervisor 会重新建连；
//   - 返回 error 或 ctx 结束时退出。所有回调都在 Run 的 goroutine 里同步调用，
//     实现不要在里面阻塞太久（supervisor 会按回调耗时判断连接是否还健康）。
//   - 平台要求回 ACK 的，适配器自己回（钉钉的 ping / topic ACK）。
package bot

import (
	"context"
	"time"
)

// Inbound 是一条从聊天里收到的用户消息（已去掉 @机器人 的前缀）。
type Inbound struct {
	BotID  string
	ChatID string
	// Kind 是 group / single。
	Kind string
	// SenderID 是发送人在平台侧的 userId（钉钉 senderStaffId）。
	//
	// **单聊回复离不开它**：钉钉单聊只能走 oToMessages/batchSend，而那个接口认的是
	// userIds，不认 conversationId（拿 conversationId 去发会被拒成 robot 不存在）。
	SenderID string
	// Title 是聊天名（群名或对方昵称），首次见到时会写进绑定，供界面展示。
	Title string
	// MsgID 是平台消息 id（被动回复 / 绑定记录用）。
	//
	// 飞书的被动回复接口路径参数是 message_id（om_…），不是事件 id；
	// 去重另用 EventID（平台重推时事件 id 不变）。
	MsgID string
	// EventID 是平台事件 id（仅用于去重）；为空时回落到 MsgID。
	EventID string
	// ReplyToken 是「回复这条消息要带回去的凭据」。
	//
	// **微信 iLink 的 context_token**：回复时必须原样带回，而且不能主动推送——
	// 没有它 Send 会直接报错。其它平台的被动回复凭据就是 MsgID，这里留空。
	ReplyToken string
	// Text 是去掉 @ 前缀后的正文。
	//
	// **纯图片消息的 Text 是空串**（`Media` 非空）：以前这类消息在解析层就被丢掉了，
	// 用户看到的是「发了张图，机器人一声不吭」。
	Text string
	// Unaddressed 表示群聊里没有 @ 机器人 / 没有回复机器人的消息：只用于群聊记录
	// 归档，**不回复也不投递模型**。默认 false（正常消息）。
	Unaddressed bool
	// Media 是这条消息带的媒体（图片 / 文件），按平台给的顺序。
	//
	// 适配器只填描述（downloadCode / url / fileKey），**字节不在这里**：
	// 取字节要拿凭据、有时还要先换临时链接，由 FetchMedia 在投递时做。
	// 取不到的那几条会在正文后面追加一句原因（见 media.go 的 toAttachment）。
	Media []Media
	// At 是平台给的消息时间。
	At time.Time
}

// SendTarget 是一条要发出去的消息往哪儿发。
type SendTarget struct {
	// ChatID 是平台侧的会话 id（钉钉 conversationId / QQ 的 group_openid 或 user_openid）。
	ChatID string
	// Kind 是 group / single。
	Kind string
	// UserID 是收件人在平台侧的 userId（钉钉 senderStaffId）。QQ 用不上。
	UserID string
}

// Action 是「有人点了我们发的卡片上的按钮」。
//
// 只有支持交互卡片的平台会有它（目前是飞书）。载荷里带的 SessionID / RequestID
// 都是**我们自己填进按钮 value 的**，不是平台给的——所以回包前必须核对
// 「这次点击所在的聊天，确实是投递那条会话的那个聊天」（见 Supervisor.OnAction）。
type Action struct {
	BotID  string
	ChatID string
	// Kind 是卡片所在的聊天类型。**群聊不审批**（见 Supervisor.OnAction）。
	Kind     string
	SenderID string
	// SessionID 是挂起审批的那条会话。
	SessionID string
	// RequestID 是 can_use_tool 的 request_id。
	RequestID string
	// MessageID 是卡片本身的消息 id（点了之后要就地更新它）。
	MessageID string
	// EventID 是这次点击的事件 id（QQ 的 `INTERACTION_CREATE` 外层 id）。
	//
	// **QQ 的结论消息要用它做被动回复**：平台允许用 `event_id` 代替 `msg_id`
	// 回复一次互动事件。不带的话结论就成了主动消息——主动额度极紧（未认证
	// 5/qps 且 30/qpm），「点了没反应」多半是这条被频控吞了。
	EventID string
	Allow   bool
	// Answers 是模型提问（AskUserQuestion）的作答：`{问题原文: label}`。
	//
	// 非空表示这次点击是「回答一个问题」而不是「批准一次操作」：回包要走
	// `updatedInput.answers`，光给 `{behavior:"allow"}` 模型什么答案都拿不到。
	Answers map[string]string
}

// CardButton 是卡片上的一个按钮。
type CardButton struct {
	Text string
	// Allow 是这个按钮的结论。**模型提问的选项按钮也是 true**：回答一个问题
	// 不是拒绝这次调用。
	Allow bool
	// Danger 标红（拒绝）。
	Danger bool
	// SessionID / RequestID 会被塞进按钮的 value，点回来时原样带回。
	SessionID string
	RequestID string
	// Answers 非空表示这是模型提问的选项：点了要回 `updatedInput.answers`，
	// 而不是单纯的一次允许。
	Answers map[string]string
}

// Card 是一张要发出去的卡片（标题 + 正文 + 一排按钮）。
type Card struct {
	Title   string
	Body    string
	Buttons []CardButton
}

// OutboundMedia 是一条要发出去的媒体（回答内嵌的工作区图片，或本轮
// present_files 声明的交付文件）。
type OutboundMedia struct {
	// Name 是文件名（带扩展名，平台按它展示 / 决定文件类型）。
	Name string
	// MediaType 是嗅探出来的 MIME（`image/png` 等）。
	MediaType string
	// Data 是完整字节；调用方已经按大小/类型闸过。
	Data []byte
	// Kind 是 image / file（空按 image 处理）。只用于失败提示的措辞；真正按
	// 图片还是文件发送仍由各适配器按 MediaType 决定。
	Kind string
}

// OutboundMedia 的两种来源标签。
const (
	OutboundMediaKindImage = "image"
	OutboundMediaKindFile  = "file"
)

// MediaAdapter 是**额外**支持出站媒体的平台适配器（目前 Telegram / 微信 /
// 钉钉 / QQ / 飞书都实现了；其它平台或测试里的假适配器可以只实现 Adapter）。
//
// 与 ActionAdapter 同一思路：做成可选接口，不逼只发文本的平台实现用不到的
// 方法。没有实现它的平台在 supervisor 里只发文本。
type MediaAdapter interface {
	Adapter
	// SendMedia 往一个聊天发一条媒体消息（图片 / 文件），返回平台消息 id。
	// replyTo 与 Send 同义（Telegram 用 reply_parameters，微信是 context_token）。
	SendMedia(ctx context.Context, bot Bot, target SendTarget, media OutboundMedia, replyTo string) (string, error)
}

// MediaAdapterFor 返回支持出站媒体的适配器。
func MediaAdapterFor(platform string) (MediaAdapter, bool) {
	a, ok := AdapterFor(platform)
	if !ok {
		return nil, false
	}
	ma, ok := a.(MediaAdapter)
	return ma, ok
}

// ReactionAdapter 是**额外**支持在消息上加/撤表情反应的平台适配器（目前只有飞书）。
//
// 用来给收到的消息挂状态表情：处理中（OnIt）→ 成功（DONE）/ 失败（ERROR），
// 停止时只撤掉（对齐 xmanrui/dsh-im 的飞书连接器）。做成可选接口：没有这个能力的
// 平台不逼它实现。
type ReactionAdapter interface {
	Adapter
	// AddReaction 给一条消息加表情，返回平台侧的删除凭据（飞书是 reaction_id，
	// 钉钉返回表情名本身——撤回接口按表情名撤）。
	AddReaction(ctx context.Context, bot Bot, target SendTarget, messageID, emojiType string) (string, error)
	// RemoveReaction 撤回表情。
	RemoveReaction(ctx context.Context, bot Bot, target SendTarget, messageID, reactionID string) error
}

// ReactionAdapterFor 返回支持状态表情的平台适配器。
func ReactionAdapterFor(platform string) (ReactionAdapter, bool) {
	a, ok := AdapterFor(platform)
	if !ok {
		return nil, false
	}
	ra, ok := a.(ReactionAdapter)
	return ra, ok
}

// TypingAdapter 是额外支持「正在输入」提示的平台适配器（目前是微信 iLink）。
//
// StartTyping 启动一个后台保活协程（取 typing_ticket → status=1 → 定时续期），
// 返回的 stop 可重复调用：取消保活并尽力发 status=2。所有失败只记日志，绝不阻塞
// 回答链路，也不要把「打字提示失败」变成「机器人不回消息」。
type TypingAdapter interface {
	Adapter
	StartTyping(b Bot, target SendTarget, replyToken, replyTo string) (stop func())
}

// TypingAdapterFor 返回支持「正在输入」提示的平台适配器。
func TypingAdapterFor(platform string) (TypingAdapter, bool) {
	a, ok := AdapterFor(platform)
	if !ok {
		return nil, false
	}
	ta, ok := a.(TypingAdapter)
	return ta, ok
}

// ActionAdapter 是**额外**支持卡片按钮的平台适配器（目前只有飞书）。
//
// 做成可选接口而不是往 Adapter 里加方法：钉钉与 QQ 的卡片按钮要么不支持、
// 要么需要单独申请权限，硬加进来等于逼它们实现三个用不到的方法。
type ActionAdapter interface {
	Adapter
	// RunWithActions 与 Run 相同，但额外把卡片按钮的点击交给 onAction。
	//
	// **onAction 在独立 goroutine 里被调用**（回包要写 stdin，不能卡住读循环）。
	RunWithActions(ctx context.Context, bot Bot, onMsg func(Inbound), onAction func(Action), onState func(state, lastErr string)) error
	// SendCard 发一张卡片，返回平台消息 id（之后 UpdateCard 要用）。
	SendCard(ctx context.Context, bot Bot, target SendTarget, card Card, replyTo string) (string, error)
	// UpdateCard 把一张已经点过的卡片换成结论（撤掉按钮）。
	//
	// messageID 是卡片自己的消息 id；eventID 是**这次点击**的事件 id（QQ 需要它
	// 做被动回复，飞书用不上）。两个都可能为空：实现方各自决定能做什么。
	UpdateCard(ctx context.Context, bot Bot, target SendTarget, messageID, eventID string, card Card) error
}

// ActionAdapterFor 返回支持卡片按钮的适配器。
func ActionAdapterFor(platform string) (ActionAdapter, bool) {
	a, ok := AdapterFor(platform)
	if !ok {
		return nil, false
	}
	aa, ok := a.(ActionAdapter)
	return aa, ok
}

// CardReplyAdapter 是支持「回答用卡片发 + 流式就地更新」的平台适配器（目前只有飞书）。
//
// 与 ActionAdapter 同一思路做成可选接口：没有实现它的平台继续走 Send（文字 /
// 富文本），supervisor 那边也就不会为它建流式状态。
type CardReplyAdapter interface {
	Adapter
	// SendReplyCard 发一张回答卡片（整段 markdown），返回平台消息 id。
	//
	// replyTo 与 Send 同义：非空走回复路由，空则新建一条。
	SendReplyCard(ctx context.Context, bot Bot, target SendTarget, text, replyTo string) (string, error)
	// UpdateReplyCard 就地替换同一条卡片的内容（流式输出用）。
	UpdateReplyCard(ctx context.Context, bot Bot, target SendTarget, messageID, text string) error
	// DeleteReplyCard 撤回一条回答卡片，给「编辑被拒 / 最终更新失败」时的
	// 撤回并重发兜底（对齐 dsh 的 recall-and-resend）。失败不致命。
	DeleteReplyCard(ctx context.Context, bot Bot, target SendTarget, messageID string) error
}

// CardReplyAdapterFor 返回支持卡片回答的平台适配器。
func CardReplyAdapterFor(platform string) (CardReplyAdapter, bool) {
	a, ok := AdapterFor(platform)
	if !ok {
		return nil, false
	}
	ca, ok := a.(CardReplyAdapter)
	return ca, ok
}

// CardFinalizer 是「流式回答卡需要显式定稿」的可选能力（钉钉 AI Card）：
// 飞书的卡片 PATCH 到终稿就是最终态；钉钉还需要 isFinalize=true 与 flowStatus=3
// 才能停止流式控件。实现方同时实现 CardReplyAdapter。
type CardFinalizer interface {
	CardReplyAdapter
	FinalizeReplyCard(ctx context.Context, bot Bot, target SendTarget, messageID, text string) error
}

// finalizeReplyCard 把卡片写成终稿：平台若需要显式定稿就走 FinalizeReplyCard，
// 否则退回普通 UpdateReplyCard（飞书）。
func finalizeReplyCard(ctx context.Context, adapter CardReplyAdapter, b Bot, target SendTarget, messageID, text string) error {
	if f, ok := adapter.(CardFinalizer); ok {
		return f.FinalizeReplyCard(ctx, b, target, messageID, text)
	}
	return adapter.UpdateReplyCard(ctx, b, target, messageID, text)
}

// finalizeReplyCardIfSupported 用于非流式路径：SendReplyCard 直接把整段正文发成卡片，
// 只有需要显式定稿的平台才补一次 FinalizeReplyCard（飞书卡发出即最终态）。
func finalizeReplyCardIfSupported(ctx context.Context, adapter CardReplyAdapter, b Bot, target SendTarget, messageID, text string) error {
	if f, ok := adapter.(CardFinalizer); ok {
		return f.FinalizeReplyCard(ctx, b, target, messageID, text)
	}
	return nil
}

// Adapter 是一个平台连接。
type Adapter interface {
	// Run 建立长连接并阻塞到断开。onMsg 收到一条需要处理的消息；onState 报连线状态
	// （connecting / online / error）。
	Run(ctx context.Context, bot Bot, onMsg func(Inbound), onState func(state, lastErr string)) error
	// Send 往一个聊天发消息，返回平台消息 id。ctx 取消即放弃发送。
	//
	// replyTo 是「要回的那条消息的平台 id」（可为空）：QQ 拿它做**被动回复**
	// （60 分钟窗口、每条消息 4/5 次），不带就是主动消息——那需要单独申请配额，
	// 而且用户能关掉。钉钉不需要它（回调是 fire-and-forget，发消息按会话定位）。
	Send(ctx context.Context, bot Bot, target SendTarget, text, replyTo string) (string, error)
}
