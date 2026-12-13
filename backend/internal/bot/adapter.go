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
	// MsgID 是平台消息 id（用于去重与被动回复）。
	MsgID string
	// Text 是去掉 @ 前缀后的正文。
	Text string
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
