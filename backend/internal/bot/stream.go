// 飞书回答的流式输出与卡片回复（对齐 dsh 的 card mode + stream scheduler）。
//
// 链路：会话的实时 `stream_event` / `assistant` 帧在网关侧折成「当前完整答案」，
// 经 OnSessionStream 喂到 supervisor；这里按 dsh 的节奏（首条 800ms、之后 300ms
// 节流）发第一张卡片、再用 PATCH 原地更新同一条消息；轮末由 OnSessionTurnEnd
// 读转录里的最终答案收尾（并解析出站图片）。
//
// 三个不能省的点：
//   - **只有实现了 CardReplyAdapter 的平台才流式**（目前是飞书与钉钉）。其它平台保持
//     原来的「轮末一次 Send」，不要在 supervisor 里为它们建状态。
//   - **网络 I/O 只在独立 goroutine 里做**：读循环的 stream_event 很密，回调里
//     等 PATCH 会拖慢整条会话的输出。OnSessionStream 只更新 latest 并唤醒 worker。
//   - **一条消息同一时刻只有一个请求在飞**：worker 串行执行 open → update* → close，
//     轮末的最终 PATCH 一定排在中间更新之后，不会出现「旧快照晚到把终稿盖回去」。
package bot

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

// 流式节奏（对齐 dsh core 的 STREAM_INTERVAL_MS / STREAM_EDIT_FIRST_DELAY_MS 与
// 飞书单消息 5 QPS 的限制）。是变量而不是常量，测试可以调小，但别在测试里等真实 800ms。
var (
	streamFirstDelay  = 800 * time.Millisecond
	streamInterval    = 300 * time.Millisecond
	streamMaxFailures = 3
)

// streamRequestTimeout 是单次发卡 / PATCH / 撤回的超时上限（与其它出站请求一致）。
const streamRequestTimeout = 30 * time.Second

// replyStream 是一条正在流式输出的回答：latest 是最新的完整快照，closed 之后
// worker 用 final（轮末从转录读到的答案）收尾。
type replyStream struct {
	pr      pendingReply
	target  SendTarget
	replyTo string
	adapter CardReplyAdapter
	ctx     context.Context
	cancel  context.CancelFunc

	// mu 保护下面的状态字段；网络调用一律不持锁。
	mu     sync.Mutex
	latest string
	closed bool
	final  string
	// stopped 是 Stop() 主动取消（进程退出路径），worker 见到就退出。
	stopped bool
	// failed 表示流式不可用（首条发不出 / 被取消），轮末回退到普通发送。
	failed bool
	err    error
	// opened/msgID/finalSent 由 worker 在退出前写入，finishReply 在 <-done 后读取。
	opened    bool
	msgID     string
	finalSent bool

	updateC chan struct{}
	closeC  chan struct{}
	done    chan struct{}
}

func newReplyStream(pr pendingReply, adapter CardReplyAdapter) *replyStream {
	ctx, cancel := context.WithCancel(context.Background())
	target := SendTarget{ChatID: pr.chatID, Kind: pr.kind, UserID: pr.userID}
	// 与 sendReply 同一口径：微信的 context_token 优先于 msgID；飞书就是 msgID。
	replyTo := pr.msgID
	if pr.replyToken != "" {
		replyTo = pr.replyToken
	}
	return &replyStream{
		pr:      pr,
		target:  target,
		replyTo: replyTo,
		adapter: adapter,
		ctx:     ctx,
		cancel:  cancel,
		updateC: make(chan struct{}, 1),
		closeC:  make(chan struct{}),
		done:    make(chan struct{}),
	}
}

// update 记录最新的完整答案快照并唤醒 worker（不阻塞调用方）。
func (st *replyStream) update(snapshot string) {
	st.mu.Lock()
	if st.closed || st.stopped || st.failed || snapshot == st.latest {
		st.mu.Unlock()
		return
	}
	st.latest = snapshot
	st.mu.Unlock()
	select {
	case st.updateC <- struct{}{}:
	default:
	}
}

// snapshot 返回最近一次收到的快照（轮末没有转录答案时用它兜底收尾）。
func (st *replyStream) snapshot() string {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.latest
}

// close 交给 worker 一个终稿并让它发布后退出；重复调用幂等。
func (st *replyStream) close(final string) {
	st.mu.Lock()
	if !st.closed {
		st.closed = true
		st.final = final
		close(st.closeC)
	}
	st.mu.Unlock()
}

func (st *replyStream) stop() {
	st.mu.Lock()
	st.stopped = true
	st.mu.Unlock()
	st.cancel()
}

func (st *replyStream) markFailed(err error) {
	st.mu.Lock()
	st.failed = true
	st.err = err
	st.mu.Unlock()
}

func (st *replyStream) result() (opened, finalSent, failed bool, err error) {
	st.mu.Lock()
	defer st.mu.Unlock()
	return st.opened, st.finalSent, st.failed, st.err
}

// WantsStream 判断这条会话当前是否值得解析实时正文流（有挂起的回复且平台支持卡片）。
//
// 网关的 ObserveBotStream 每来一帧 `assistant` / `stream_event` 先问这里：
// 没有绑定的普通对话、或 QQ / 微信 / Telegram 这些没有回答卡片能力的平台不解析 JSON，开销归零。
func (s *Supervisor) WantsStream(sessionID string) bool {
	if sessionID == "" {
		return false
	}
	s.mu.Lock()
	pr, ok := s.replyFns[sessionID]
	s.mu.Unlock()
	if !ok {
		return false
	}
	_, ok = CardReplyAdapterFor(pr.bot.Platform)
	return ok
}

// OnSessionStream 接住网关折出来的「当前完整答案」，按节流更新到 IM 卡片。
//
// 第一条正文进到这里才开始建流式状态（纯思考 / 工具调用阶段不发空卡片）；
// 没有待回复记录时直接忽略——用户可能只是在 Web 端跑一条没绑定聊天的对话。
func (s *Supervisor) OnSessionStream(sessionID, snapshot string) {
	if sessionID == "" || strings.TrimSpace(snapshot) == "" {
		return
	}
	s.mu.Lock()
	st := s.streams[sessionID]
	if st == nil {
		pr, ok := s.replyFns[sessionID]
		if !ok {
			s.mu.Unlock()
			return
		}
		adapter, ok := CardReplyAdapterFor(pr.bot.Platform)
		if !ok {
			s.mu.Unlock()
			return
		}
		if s.streams == nil {
			s.streams = map[string]*replyStream{}
		}
		st = newReplyStream(pr, adapter)
		s.streams[sessionID] = st
		go s.runReplyStream(st)
	}
	s.mu.Unlock()
	st.update(snapshot)
}

// runReplyStream 是流式卡片的唯一网络出口：串行执行 open → update* → close。
func (s *Supervisor) runReplyStream(st *replyStream) {
	defer close(st.done)
	// 在独立 goroutine 里刷新令牌：这里不占会话读循环。流式卡片一路都用同一个
	// 身份（发卡与 PATCH 必须同身份），过期时回落到机器人身份，本轮不发代发标识。
	st.pr.bot = s.refreshLarkUser(st.ctx, st.pr.bot)
	var (
		opened   bool
		msgID    string
		lastSent string
		firstAt  time.Time
		lastReq  time.Time
		failures int
		paused   bool
	)
	saveResult := func(finalSent bool) {
		st.mu.Lock()
		st.opened = opened
		st.msgID = msgID
		st.finalSent = finalSent
		st.mu.Unlock()
	}
	callCtx := func() (context.Context, context.CancelFunc) {
		return context.WithTimeout(st.ctx, streamRequestTimeout)
	}

	for {
		if st.ctx.Err() != nil {
			st.markFailed(st.ctx.Err())
			saveResult(false)
			return
		}
		st.mu.Lock()
		closed, final, latest, stopped := st.closed, st.final, st.latest, st.stopped
		st.mu.Unlock()
		if stopped {
			st.markFailed(errors.New("流式回复已停止"))
			saveResult(false)
			return
		}

		if closed {
			desired := final
			if strings.TrimSpace(desired) == "" {
				// 轮末没读到转录答案（例如被中断且没有 assistant 行）：用最后一帧
				// 快照收尾，别让卡片永远停在半截。
				desired = latest
			}
			if strings.TrimSpace(desired) == "" {
				saveResult(opened)
				return
			}
			if !opened {
				ctx, cancel := callCtx()
				id, err := st.adapter.SendReplyCard(ctx, st.pr.bot, st.target, desired, st.replyTo)
				if err != nil {
					cancel()
					st.markFailed(err)
					saveResult(false)
					return
				}
				opened, msgID = true, id
				// 定稿必须复用尚未取消的 ctx（钉钉 FinalizeReplyCard 还要发两次请求）。
				if err := finalizeReplyCardIfSupported(ctx, st.adapter, st.pr.bot, st.target, msgID, desired); err != nil {
					// 卡片正文已经可见；定稿失败只影响流式控件态，别回退成纯文本再发一份。
					s.log.Printf("机器人流式卡片定稿失败（%s）: %v", st.pr.bot.Label, err)
				}
				cancel()
				saveResult(true)
				return
			}
			if desired != lastSent {
				ctx, cancel := callCtx()
				err := finalizeReplyCard(ctx, st.adapter, st.pr.bot, st.target, msgID, desired)
				cancel()
				if err != nil {
					// 对齐 dsh：平台拒绝编辑（如 230075 编辑窗口关闭 / 租户策略）时
					// **撤回已发出的卡片再发终稿**，不把半截回答留在聊天里，
					// 也不让同一条回答出现两份。撤回失败不致命，终稿仍要发。
					s.log.Printf("机器人流式卡片最终更新失败（%s），改为撤回重发: %v", st.pr.bot.Label, err)
					delCtx, delCancel := callCtx()
					_ = st.adapter.DeleteReplyCard(delCtx, st.pr.bot, st.target, msgID)
					delCancel()
					sendCtx, sendCancel := callCtx()
					newID, err2 := st.adapter.SendReplyCard(sendCtx, st.pr.bot, st.target, desired, st.replyTo)
					if err2 != nil {
						sendCancel()
						st.markFailed(fmt.Errorf("更新失败（%v）；重发也失败: %w", err, err2))
						saveResult(false)
						return
					}
					// 同样要在 sendCancel 之前定稿，否则重发的钉钉卡停在流式态。
					if err2 := finalizeReplyCardIfSupported(sendCtx, st.adapter, st.pr.bot, st.target, newID, desired); err2 != nil {
						s.log.Printf("机器人重发卡片定稿失败（%s）: %v", st.pr.bot.Label, err2)
					}
					sendCancel()
					msgID = newID
					saveResult(true)
					return
				}
			} else if f, ok := st.adapter.(CardFinalizer); ok && desired == lastSent {
				// 流式内容已经和终稿一致，但钉钉这类平台还需要显式定稿（停掉流式控件）。
				ctx, cancel := callCtx()
				err := f.FinalizeReplyCard(ctx, st.pr.bot, st.target, msgID, desired)
				cancel()
				if err != nil {
					st.markFailed(err)
					saveResult(false)
					return
				}
			}
			saveResult(true)
			return
		}

		if paused {
			// 中间更新连续失败（或平台拒绝编辑）：停止中间发布，等终稿再试一次。
			select {
			case <-st.closeC:
			case <-st.ctx.Done():
			}
			continue
		}
		if strings.TrimSpace(latest) == "" || latest == lastSent {
			select {
			case <-st.updateC:
			case <-st.closeC:
			case <-st.ctx.Done():
			}
			continue
		}

		if !opened {
			if firstAt.IsZero() {
				firstAt = time.Now()
			}
			// 首条延迟对齐 dsh 的 STREAM_EDIT_FIRST_DELAY_MS：太早发卡片会让短回答
			// 先出现一张只写了几个字的卡、马上又被整体替换。
			if wait := streamFirstDelay - time.Since(firstAt); wait > 0 {
				waitReplyStream(st, wait)
				continue
			}
			ctx, cancel := callCtx()
			id, err := st.adapter.SendReplyCard(ctx, st.pr.bot, st.target, latest, st.replyTo)
			cancel()
			if err != nil {
				s.log.Printf("机器人流式回复首条卡片发送失败（%s）: %v", st.pr.bot.Label, err)
				st.markFailed(err)
				saveResult(false)
				return
			}
			opened, msgID, lastSent, failures = true, id, latest, 0
			firstAt = time.Time{}
			lastReq = time.Now()
			continue
		}

		if wait := streamInterval - time.Since(lastReq); wait > 0 {
			waitReplyStream(st, wait)
			continue
		}
		ctx, cancel := callCtx()
		err := st.adapter.UpdateReplyCard(ctx, st.pr.bot, st.target, msgID, latest)
		cancel()
		lastReq = time.Now()
		if err != nil {
			failures++
			s.log.Printf("机器人更新流式卡片失败（%s，第 %d 次）: %v", st.pr.bot.Label, failures, err)
			// 状态不确定：清掉 lastSent，下一次（或终稿）把完整内容重新写一遍。
			lastSent = ""
			if failures >= streamMaxFailures {
				paused = true
			}
			continue
		}
		lastSent = latest
		failures = 0
	}
}

// waitReplyStream 等一段时间，但终稿到达（closeC）或 Stop（ctx）可以立刻打断——
// 轮末不该干等首条延迟或节流间隔。
func waitReplyStream(st *replyStream, wait time.Duration) {
	t := time.NewTimer(wait)
	defer t.Stop()
	select {
	case <-t.C:
	case <-st.closeC:
	case <-st.ctx.Done():
	}
}
