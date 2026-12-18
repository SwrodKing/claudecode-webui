// 收到消息的状态表情（对齐 xmanrui/dsh-im 飞书连接器）。
//
// 生命周期：消息通过去重后先给那条用户消息点一个处理中表情（OnIt）；轮末正常结束
// 换成 DONE，投递/读取/发送失败换成 ERROR；运行被停止或中途丢弃时只撤掉当前表情，
// 不换成终态。表情请求是**尽力而为**的：每次 2 秒超时、串行且与正常回复链路解耦，
// 平台没给 `im:message.reactions:write_only` 权限或接口抖动时只是没有表情，绝不影响回答。
package bot

import (
	"context"
	"log"
	"sync"
	"time"
)

// 平台的状态表情名字：飞书用 emoji_type 目录名（OnIt/DONE/ERROR），钉钉用带文字的
// 表情名。语义相同：处理中 → 成功 / 失败。
func statusReactionNames(platform string) (processing, success, failure string) {
	if platform == PlatformDingtalk {
		return "🤔思考中", "✅已完成", "❌处理失败"
	}
	return "OnIt", "DONE", "ERROR"
}

// 每次表情请求的超时上限（对齐 dsh-im 的 2 秒）。
var statusReactionTimeout = 2 * time.Second

// statusReactionMaxWait 是单个状态表情的最长等待：万一 pendingReply 因异常路径丢失
// 终态，超时后撤掉处理中表情并退出 goroutine，避免永远挂着「处理中」。
var statusReactionMaxWait = 2 * time.Hour

type statusReactionOp int

const (
	statusReactionOpSuccess statusReactionOp = iota + 1
	statusReactionOpError
	statusReactionOpClear
)

// statusReaction 是一条用户消息上的状态表情生命周期。
// 后台 goroutine 串行执行：先加处理中，终态到来时先撤旧表情，再按结果加 DONE/ERROR
// （或 clear 只撤不加）。
type statusReaction struct {
	adapter   ReactionAdapter
	bot       Bot
	target    SendTarget
	messageID string
	logger    *log.Logger

	ops  chan statusReactionOp
	once sync.Once
	done chan struct{}
}

// startStatusReaction 启动一条消息的状态表情生命周期；不支持或消息 id 为空时返回 nil。
// 返回后立刻在后台 goroutine 里加处理中表情，不阻塞调用方。
func startStatusReaction(adapter ReactionAdapter, b Bot, target SendTarget, messageID string, logger *log.Logger) *statusReaction {
	if adapter == nil || messageID == "" {
		return nil
	}
	sr := &statusReaction{
		adapter:   adapter,
		bot:       b,
		target:    target,
		messageID: messageID,
		logger:    logger,
		ops:       make(chan statusReactionOp, 1),
		done:      make(chan struct{}),
	}
	go sr.run()
	return sr
}

func (sr *statusReaction) finish(op statusReactionOp) {
	if sr == nil {
		return
	}
	sr.once.Do(func() { sr.ops <- op })
}

// success 把处理中表情换成 DONE。nil 安全。
func (sr *statusReaction) success() { sr.finish(statusReactionOpSuccess) }

// fail 把处理中表情换成 ERROR。nil 安全。
func (sr *statusReaction) fail() { sr.finish(statusReactionOpError) }

// clear 只撤掉当前表情（停止/取消时用，不留终态）。nil 安全。
func (sr *statusReaction) clear() { sr.finish(statusReactionOpClear) }

// wait 等后台表情操作结束（测试用；生产路径不等待，避免拖慢回复）。
func (sr *statusReaction) wait() {
	if sr != nil {
		<-sr.done
	}
}

func (sr *statusReaction) logf(format string, args ...any) {
	if sr.logger != nil {
		sr.logger.Printf(format, args...)
	}
}

func (sr *statusReaction) add(emoji string) string {
	ctx, cancel := context.WithTimeout(context.Background(), statusReactionTimeout)
	defer cancel()
	id, err := sr.adapter.AddReaction(ctx, sr.bot, sr.target, sr.messageID, emoji)
	if err != nil {
		sr.logf("机器人状态表情添加失败（%s，%s）: %v", sr.bot.Label, emoji, err)
		return ""
	}
	return id
}

func (sr *statusReaction) remove(id string) {
	if id == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), statusReactionTimeout)
	defer cancel()
	if err := sr.adapter.RemoveReaction(ctx, sr.bot, sr.target, sr.messageID, id); err != nil {
		sr.logf("机器人状态表情移除失败（%s）: %v", sr.bot.Label, err)
	}
}

func (sr *statusReaction) run() {
	defer close(sr.done)
	processing, success, failure := statusReactionNames(sr.bot.Platform)
	current := sr.add(processing)
	timer := time.NewTimer(statusReactionMaxWait)
	defer timer.Stop()
	select {
	case op := <-sr.ops:
		switch op {
		case statusReactionOpClear:
			sr.remove(current)
		case statusReactionOpSuccess:
			sr.remove(current)
			sr.add(success)
		case statusReactionOpError:
			sr.remove(current)
			sr.add(failure)
		}
	case <-timer.C:
		// 异常路径丢了终态：撤掉处理中表情，别让聊天里永远挂着 OnIt。
		sr.remove(current)
	}
}
