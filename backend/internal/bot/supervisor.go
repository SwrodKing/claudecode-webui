// Supervisor：按「启用中的机器人」维持长连接，并把收到的消息投给对话。
//
// 一轮对话的完整链路：
//
//	IM 消息 → 命中绑定 → 该聊天的工作区（首次新建对话、之后复用）→ Prompt
//	        → 转录落盘 → 轮末读最近答案 → 平台 Send 回消息
//
// 起会话的规则与自动化任务同一套（已在跑就复用；有转录就 ResumeWithModel；
// 没有就 StartFreshWithModel）。**不在这里直接碰 conversations.json**：那是网关的
// 职责（标题、消息时间、列表广播都是 UI 语义），这里只通过 Deliverer 接口把
// 「往哪个聊天投」这件事交出去。
//
// 没绑定的聊天**不再直接丢掉**：记一条「待接入」（Store.NotePending），用户在 BOT
// 页上能看到「运维群 · 刚刚说了句话」并选个工作区接上。以前要求用户先去平台后台
// 把 chat id 抄回来手填，而 QQ 的 group_openid 只能从收到的消息里拿——等于让他先
// 做一次抓包。
package bot

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"ccweb/backend/internal/agent/protocol"
	"ccweb/backend/internal/grouphistory"
	"ccweb/backend/internal/history"
)

// DeliverRequest 是「把一条 IM 消息投进某条对话」的请求。
//
// ConversationID 为空表示「这条聊天还没有对话」：由网关在 Defaults.Workspace 里
// 新建一条，并回填到绑定上（之后每一轮都复用它）。
//
// **收消息不依赖绑定**：chat id 由平台在事件里给出（QQ 的 openid 只能这么拿），
// 用户没可能提前填。Bindings 只是「这个聊天别用默认那套」的覆盖。
type DeliverRequest struct {
	BotID  string
	ChatID string
	Kind   string
	// Workspace / PermissionMode / Provider / Model / Effort / Mode 是起对话用的设置：
	// 有显式绑定就用绑定里那份工作区，其余取机器人的 Defaults。
	Workspace      string
	PermissionMode string
	Provider       string
	Model          string
	Effort         string
	Mode           string
	// ConversationID 是已经建好的那条对话（可为空）。
	ConversationID string
	// Title 是平台上的聊天名，新建对话时用作标题。
	Title string
	Text  string
	// Attachments 是这条消息带的媒体（图片走原生 image block，文件给只读路径）。
	//
	// 由 supervisor 在投递**之前**取好：取媒体要拿平台凭据、有时还要先换临时链接，
	// 那是 bot 包的知识（见 media.go 的 Fetcher），网关不该认。
	//
	// 取不到的那几条不会让整条消息失败——它们被折成一句「[图片 foo.png]（超过 10MB
	// 未随消息发送）」追加在 Text 后面，用户至少知道发生了什么。
	Attachments []protocol.Attachment
}

// DeliverResult 是投递结果。
type DeliverResult struct {
	// SessionID 是实际在跑的会话 id（可能因 `/clear` 与对话 id 不同）。
	SessionID string
	// ConversationID 是这条消息落进的对话（新建时就是新 id）。
	ConversationID string
	// Since 是投递前该对话转录的行数：轮末从这一行之后读答案。
	//
	// 由网关给而不是这里自己算：只有它知道**最终**投进了哪条对话（绑定的那条可能
	// 已归档 / 已删除，于是当场新建了一条），按绑定时记的 id 去数行数会数到另一份
	// 转录上，答案要么漏发、要么把上一轮的回答再发一遍。
	Since int
}

// Deliverer 由网关实现：起会话 / 投递 prompt，并在回合结束后回调。
type Deliverer interface {
	// DeliverToChat 把一条 IM 消息投进它对应的对话（没有就新建）。
	DeliverToChat(ctx context.Context, req DeliverRequest) (DeliverResult, error)
	// OnTurnEnd 挂一个「一轮正常结束」的监听（由网关接到 session 事件上）。
	OnTurnEnd(fn func(sessionID string))
}

// Approver 由网关实现：把一次卡片按钮的点击折成对某条会话的审批回包。
//
// 抽成接口而不是让 bot 包直接调 manager/session：审批的语义（抢占、去重、广播
// permission.resolved）全在 internal/agent/session，bot 包不该再实现一遍。
type Approver interface {
	// ReplyBotPermission 回写一次审批。返回的错误是「没回成」的原因（已经处理过、
	// 会话没了、写 stdin 失败），由 supervisor 决定要不要在聊天里说一句。
	//
	// answers 非空表示这是模型提问（AskUserQuestion）的作答：要放进
	// `updatedInput.answers`，只回 allow 的话模型拿不到任何答案。值是 string
	// （单选）或 []string（多选 / 多选 + 自定义），网关原样塞进 updatedInput。
	ReplyBotPermission(ctx context.Context, sessionID, requestID string, allow bool, answers map[string]any) error
}

// PermissionNotice 是一条「这条会话卡在审批上」的通知，供 IM 侧发提醒。
type PermissionNotice struct {
	// SessionID 是挂起审批的那条会话。
	SessionID string
	// RequestID 是 can_use_tool 的 request_id（按钮 value 里原样带回）。
	RequestID string
	// Title 是工具名与一句话说明（拼在通知正文里）。
	Title string
	// Body 是要审批的动作本身（命令 / 文件路径 / 计划）。
	Body string
	// Questions 非空表示这是**模型提问**（AskUserQuestion），不是审批：
	// 每个选项变成一个按钮，点了回的是 `answers` 而不是允许 / 拒绝。
	//
	// 单选且选项不超过一行能放下的数量才发卡片；多选或选项太多时**不发**——
	// 按钮表达不了「选多个」，硬发出去用户点了只会得到半份答案。
	Questions []AskQuestion
}

// AskQuestion 是一道题在 IM 侧的样子。
type AskQuestion struct {
	Question string
	Header   string
	// Options 是选项的原始 label（回给模型时必须一字不差）。
	Options     []string
	MultiSelect bool
}

// PermissionNotifier 由网关实现：把审批通知投到绑定过这条会话的聊天里。
//
// 返回 (true, ...) 表示已经有人被通知到（不需要再回退）。错误只写日志：
// 通知发不出去不该影响会话本身。
type PermissionNotifier interface {
	NotifyPermission(ctx context.Context, n PermissionNotice) (bool, error)
}

// replyMax 是一条 IM 回复的**单段**长度上限（按 rune）。
//
// 超出的回复会被 `splitReply` 切成多条发送，而不是截断丢掉。
//
// 取 1200 而不是更大：QQ 的 `40054007 消息长度超限` **官方没有公布上限**，实测
// 也不按字数（腾讯自己项目 Octop 的 #3249：同一天 527 字正常、738 字被拒、
// 1655 字又正常）。1200 落在「多数实测通过」的区间内，且一条长回答通常能装进
// 2–3 段，不浪费被动回复的次数（群聊每个 msg_id 只有 5 次）。
const replyMax = 1200

// Supervisor 管理全部机器人连接。
type Supervisor struct {
	store   *Store
	deliver Deliverer
	history string // 转录根目录（history.LoadAnswerAfter 用）
	log     *log.Logger

	// approver / notifier 由装配层接上（见 SetApprover / SetPermissionNotifier）。
	approver Approver
	notifier PermissionNotifier
	// controller 是 Deliverer 额外实现的会话控制能力（/stop /status）；可以为 nil。
	controller ChatController

	mu      sync.Mutex
	cancel  map[string]context.CancelFunc
	running map[string]bool
	// replyFns 是「某条会话轮末要回哪儿」：按会话 id 记一条待回复。
	replyFns map[string]pendingReply
	// streams 是正在流式输出中的回答卡片（键是会话 id）：只有实现了
	// CardReplyAdapter 的平台会在这里出现，轮末由 finishReply 收尾并摘除。
	streams map[string]*replyStream
	// cards 是「我们发出去的审批卡片」：键是 **request_id**，不是会话 id。
	//
	// 一轮里可能同时挂起好几条审批（两个 Bash 并行），按会话 id 记的话后一张会
	// 顶掉前一张——那张卡上的按钮点了就永远对不上记录，用户只能去 Web 端处理。
	cards map[string]pendingCard
	// interactions 是单聊里用文字回答的审批 / 提问状态（键是 botID+chatID）。
	interactions map[string][]*pendingTextInteraction
	// groupHistory 是群聊记录归档（装配层接入；nil 时不做归档）。
	groupHistory *grouphistory.Store
	// archiveSem 限制同时进行的群消息归档（含附件下载）任务数，满了就只落元数据。
	archiveSem chan struct{}
	refs       map[string]*runRef
	after      func(projectsDir, id string, since int) (string, error)
	// resolveMedia 从轮末回答里解析出要随回复推送的图片（网关提供：按对话 cwd
	// 校验工作区并读字节）。nil 表示只发文本。
	resolveMedia func(conversationID, answer string) (string, []OutboundMedia)
	// resolveDeliveries 取这一轮 present_files 声明并成功落地的交付文件（网关
	// 提供：按转录游标读声明、校验并读字节）。nil 表示不推交付文件。
	resolveDeliveries func(conversationID, sessionID string, since int) (media []OutboundMedia, notes []string)
	// started 在 Stop 之后不会被重新置位：Stop 是退出路径，不做「重启后再 Start」。
	started bool
	// recoverCancel 停掉启动时的待回复补发轮询（Stop 时调用；待回复记录保留到下次启动）。
	recoverCancel context.CancelFunc
	wg            sync.WaitGroup
	// larkAuthMu 串行化飞书用户身份令牌的刷新：refresh_token 一次性，并发刷新
	// 会让后一个拿着已经失效的 refresh_token 失败，还会互相覆盖写回。
	larkAuthMu sync.Mutex

	// inboxMu/inbox 是按聊天串行的收件队列。
	//
	// 适配器的读循环同步调 onMsg 时，媒体下载（几十秒）+ 投递会阻塞读循环，
	// 导致心跳 pong / 钉钉 ACK 来不及回、平台判离线重连。这里把 onMsg 改成
	// 入队即返回：同一聊天内保持顺序（避免并发建对话/写绑定），跨聊天并发。
	inboxMu sync.Mutex
	inbox   map[string]*inboxQueue
}

type inboxQueue struct {
	mu      sync.Mutex
	items   []inboundJob
	running bool
}

type inboundJob struct {
	b  Bot
	in Inbound
}

// enqueueInbound 把一条入站消息放进它所属聊天的串行队列（不阻塞调用方）。
func (s *Supervisor) enqueueInbound(b Bot, in Inbound) {
	key := b.ID + "\x00" + in.ChatID
	s.inboxMu.Lock()
	q := s.inbox[key]
	if q == nil {
		q = &inboxQueue{}
		s.inbox[key] = q
	}
	q.mu.Lock()
	q.items = append(q.items, inboundJob{b: b, in: in})
	start := !q.running
	if start {
		q.running = true
	}
	q.mu.Unlock()
	s.inboxMu.Unlock()
	if !start {
		return
	}
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		for {
			s.inboxMu.Lock()
			q.mu.Lock()
			if len(q.items) == 0 {
				q.running = false
				if s.inbox[key] == q {
					delete(s.inbox, key)
				}
				q.mu.Unlock()
				s.inboxMu.Unlock()
				return
			}
			job := q.items[0]
			q.items = q.items[1:]
			q.mu.Unlock()
			s.inboxMu.Unlock()
			s.handleInbound(job.b, job.in)
		}
	}()
}

// pendingCard 是一张已经发出去的审批卡片的定位信息。
type pendingCard struct {
	bot       Bot
	sessionID string
	chatID    string
	kind      string
	userID    string
	msgID     string // 卡片自己的消息 id（UpdateCard 用）
	// question 标记这张卡是模型提问（不是审批），文字回复提交后更新卡片用对应标题。
	question bool
}

type pendingReply struct {
	bot    Bot
	chatID string
	kind   string
	// userID 是发送人的平台 userId（钉钉单聊要用它寻址，见 dingtalk Send）。
	userID string
	// msgID 是**触发这一轮的那条用户消息**，用来做被动回复（QQ 的 msg_id）。
	//
	// **Web 端触发的轮次这里是空的**：那一轮没有对应的 IM 消息，只能走主动消息。
	msgID string
	// replyToken 是「回复要带回去的凭据」（微信的 context_token）。
	//
	// 微信**不能主动推送**：没有 context_token 的 Send 直接报错。与 msgID 同一条路：
	// IM 投递带它，Web 端推送 / 定时任务没有它。
	replyToken string
	// conversationID 是这条对话的 id：读答案用 sessionID（/clear 后可能是新 id），
	// 而解析「回答里内嵌的工作区图片」要按 conversationID 查 cwd。
	conversationID string
	// sessionID 是当前实际在跑的会话 id（转录文件名）：读 present_files 声明要用它。
	sessionID string
	// since 是投递前的转录行数：轮末从这一行之后读答案。
	since int
	// at 是投递时刻。被动回复的窗口从**用户发消息**算起（QQ 单聊 60 分钟 /
	// 群聊 5 分钟），过了窗口再带 msg_id 会被平台拒掉整条消息。
	at time.Time
	// reaction 是这条用户消息上的状态表情（OnIt → DONE/ERROR，停止时撤掉）。
	// Web 端触发的轮次没有入站消息，为 nil；其它平台/适配器不支持时也为 nil。
	reaction *statusReaction
	// stopTyping 关闭「正在输入」提示（目前微信）；为 nil 表示平台不支持或未启动。
	stopTyping func()
	// pendingID 是 bots.json 里那条 PendingDelivery 的 id（崩溃重启补发用）。
	pendingID string
}

// pendingDeliveryOf 把运行时的待回复折成可持久化的形状（不含密钥 / 运行时句柄）。
func pendingDeliveryOf(pr pendingReply) PendingDelivery {
	return PendingDelivery{
		BotID:          pr.bot.ID,
		ChatID:         pr.chatID,
		Kind:           pr.kind,
		UserID:         pr.userID,
		MsgID:          pr.msgID,
		ReplyToken:     pr.replyToken,
		ConversationID: pr.conversationID,
		SessionID:      pr.sessionID,
		Since:          pr.since,
		At:             pr.at,
	}
}

func (s *Supervisor) deletePendingRecord(pr pendingReply) {
	if s.store == nil || pr.pendingID == "" {
		return
	}
	s.store.DeletePendingDelivery(pr.pendingID)
}

// pushPending 记下「这条会话下一轮结束时推回哪个聊天」。
//
// 两个来源都走这里，区别只在 msgID：
//   - IM 投递（`handleInbound`）：带 msgID，轮末走**被动回复**（有窗口与次数上限）；
//   - Web 端发话（`PushTurnEnd`）：不带 msgID，轮末走**主动消息**。
//
// 主动消息有平台限制（用户可在客户端关掉「允许主动发送」，关了之后一律失败），
// 所以它只能是「尽力而为」：失败记日志，不影响 Web 端那一轮本身。
func (s *Supervisor) pushPending(sessionID string, pr pendingReply) {
	if sessionID == "" {
		return
	}
	if s.store != nil {
		rec := s.store.PutPendingDelivery(pendingDeliveryOf(pr))
		if rec.ID != "" {
			pr.pendingID = rec.ID
		}
	}
	s.mu.Lock()
	if s.replyFns == nil {
		s.replyFns = map[string]pendingReply{}
	}
	// 同一会话的待回复被新一条顶掉时，旧消息的状态表情要收尾（对齐 dsh-im 的
	// onSteered：被后来消息接手时按成功结束），否则那张 OnIt 会永远挂着。
	if prev, ok := s.replyFns[sessionID]; ok {
		if prev.reaction != nil {
			prev.reaction.success()
		}
		if prev.stopTyping != nil {
			prev.stopTyping()
		}
	}
	s.replyFns[sessionID] = pr
	s.mu.Unlock()
}

// startInboundTyping 给等待回答的聊天挂上「正在输入」（微信等支持 TypingAdapter 的平台）。
func (s *Supervisor) startInboundTyping(b Bot, in Inbound) func() {
	ta, ok := TypingAdapterFor(b.Platform)
	if !ok {
		return nil
	}
	return ta.StartTyping(b, SendTarget{ChatID: in.ChatID, Kind: in.Kind, UserID: in.SenderID}, in.ReplyToken, in.MsgID)
}

// startInboundReaction 给一条入站消息挂上「处理中」状态表情（只有实现
// ReactionAdapter 的平台才有；其它平台返回 nil，所有终态调用都是 nil 安全）。
func (s *Supervisor) startInboundReaction(b Bot, in Inbound) *statusReaction {
	ra, ok := ReactionAdapterFor(b.Platform)
	if !ok {
		return nil
	}
	return startStatusReaction(ra, b, SendTarget{ChatID: in.ChatID, Kind: in.Kind, UserID: in.SenderID}, in.MsgID, s.log)
}

// BoundToChat 判断这条对话是否绑定过某个 IM 聊天。
//
// 给网关用：它要在「取转录游标」之前先问一句，没绑定就别白扫一遍转录。
// 与 `PushTurnEnd` 用同一个查询，两处不会各说各话。
func (s *Supervisor) BoundToChat(conversationID string) bool {
	if s.store == nil || conversationID == "" {
		return false
	}
	_, _, ok := s.store.FindByConversation(conversationID)
	return ok
}

// PushTurnEnd 是给 Web 端用的：这一轮结束后把答案推回绑定了这条对话的聊天。
//
// 由网关在**用户从 Web 端发话之后**调用（`ws.go` 的 prompt 分支）。没有绑定就不推
// ——把内容推到用户没预期的聊天里比不推更糟。
//
// since 是发话前的转录行数：轮末从这一行之后读答案（与 IM 那条同一条路）。
// 返回是否记上了（false = 这条对话没绑定任何聊天）。
func (s *Supervisor) PushTurnEnd(conversationID string, since int) bool {
	if s.store == nil {
		return false
	}
	owner, bind, ok := s.store.FindByConversation(conversationID)
	if !ok {
		return false
	}
	s.pushPending(conversationID, pendingReply{
		bot:            owner,
		chatID:         bind.ChatID,
		kind:           bind.Kind,
		userID:         bind.UserID,
		conversationID: conversationID,
		sessionID:      conversationID,
		// msgID 留空：Web 端那一轮没有可回复的 IM 消息，只能走主动消息。
		// replyToken 同样留空（微信没有入站消息就没有 context_token，发不出去）。
		since: since,
		at:    time.Now(),
	})
	return true
}

// NewSupervisor 构造 supervisor。
func NewSupervisor(store *Store, deliver Deliverer, historyDir string, logger *log.Logger) *Supervisor {
	if logger == nil {
		logger = log.Default()
	}
	sup := &Supervisor{
		store:        store,
		deliver:      deliver,
		history:      historyDir,
		log:          logger,
		cancel:       map[string]context.CancelFunc{},
		running:      map[string]bool{},
		refs:         map[string]*runRef{},
		replyFns:     map[string]pendingReply{},
		streams:      map[string]*replyStream{},
		cards:        map[string]pendingCard{},
		interactions: map[string][]*pendingTextInteraction{},
		archiveSem:   make(chan struct{}, maxGroupArchiveWorkers),
		inbox:        map[string]*inboxQueue{},
	}
	if c, ok := deliver.(ChatController); ok {
		sup.controller = c
	}
	return sup
}

// SetApprover 接上审批回包（网关实现）。不接时 IM 审批整条链路关闭。
func (s *Supervisor) SetApprover(a Approver) {
	s.mu.Lock()
	s.approver = a
	s.mu.Unlock()
}

// SetPermissionNotifier 接上「审批挂起了，去提醒绑定过这条会话的聊天」。
func (s *Supervisor) SetPermissionNotifier(n PermissionNotifier) {
	s.mu.Lock()
	s.notifier = n
	s.mu.Unlock()
}

// OnSessionTurnEnd 是 Deliverer 的回合结束回调实现：会话正常结束一轮时读答案并发回去。
func (s *Supervisor) OnSessionTurnEnd(sessionID string) {
	s.mu.Lock()
	pr, ok := s.replyFns[sessionID]
	if ok {
		delete(s.replyFns, sessionID)
	}
	st := s.streams[sessionID]
	if st != nil {
		delete(s.streams, sessionID)
	}
	s.mu.Unlock()
	if !ok {
		if st != nil {
			// 理论上不该出现（流式状态总是伴随待回复记录）：别把 worker 留在 goroutine 里。
			st.close("")
		}
		return
	}
	pr.sessionID = sessionID
	s.removeTextInteractionsForSession(sessionID)
	text, err := s.answerOf(sessionID, pr.since)
	if err != nil {
		if st == nil && s.hasDeliveredFiles(pr) {
			// 模型只调了 present_files、没留正文：仍要把交付文件发出去。
			go s.sendReply(pr, "")
			return
		}
		if st != nil {
			// 流式阶段已经发出过部分内容（例如被中断 / 上游出错、转录里没有完整答案）：
			// 用最后一帧快照收尾，别让聊天里的卡片永远看起来停在半截。
			text = st.snapshot()
			if strings.TrimSpace(text) != "" {
				err = nil
			}
		}
		if err != nil {
			if !errors.Is(err, history.ErrNoAnswer) && !errors.Is(err, history.ErrTranscriptNotFound) {
				s.log.Printf("机器人读取答案失败（%s）: %v", sessionID, err)
			}
			if st != nil {
				st.close("")
			}
			if pr.stopTyping != nil {
				pr.stopTyping()
			}
			s.deletePendingRecord(pr)
			pr.reaction.fail()
			return
		}
	}
	if st != nil {
		go s.finishReply(pr, st, text)
		return
	}
	go s.sendReply(pr, text)
}

// hasDeliveredFiles 判断这一轮有没有可发送的 present_files 交付文件。
func (s *Supervisor) hasDeliveredFiles(pr pendingReply) bool {
	if s.resolveDeliveries == nil || pr.sessionID == "" {
		return false
	}
	media, notes := s.resolveDeliveries(pr.conversationID, pr.sessionID, pr.since)
	return len(media) > 0 || len(notes) > 0
}

// resolveOutboundMedia 解析回答里内嵌的工作区图片 + 本轮 present_files 声明的交付文件
// （只有支持出站媒体的平台才调）。
func (s *Supervisor) resolveOutboundMedia(pr pendingReply, text string) (sendText string, media []OutboundMedia, mediaAdapter MediaAdapter, canSendMedia bool) {
	sendText = text
	mediaAdapter, canSendMedia = MediaAdapterFor(pr.bot.Platform)
	if !canSendMedia {
		return
	}
	if s.resolveMedia != nil && pr.conversationID != "" {
		sendText, media = s.resolveMedia(pr.conversationID, text)
	}
	if s.resolveDeliveries != nil && pr.sessionID != "" {
		files, notes := s.resolveDeliveries(pr.conversationID, pr.sessionID, pr.since)
		media = appendUniqueOutboundMedia(media, files)
		if len(notes) > 0 {
			noteText := strings.Join(notes, "\n")
			if strings.TrimSpace(sendText) == "" {
				sendText = noteText
			} else {
				sendText = strings.TrimRight(sendText, "\n") + "\n\n" + noteText
			}
		}
	}
	return
}

// splitMarkdownReply 是给会按 Markdown 渲染的渠道（QQ）用的分段：按行切，且
// 代码块跨段时在前一段末尾补闭合围栏、下一段开头重新打开，避免每一段都渲染成
// 半截代码块。普通文本与超过上限的单行退回 splitReply 的硬切。
func splitMarkdownReply(text string, limit int) []string {
	if limit <= 0 || len([]rune(text)) <= limit {
		return []string{text}
	}
	rlen := func(s string) int { return len([]rune(s)) }
	var (
		chunks     []string
		cur        []string
		curLen     int
		openMarker string
		openLine   string
	)
	flush := func() {
		if len(cur) == 0 {
			return
		}
		chunk := strings.Join(cur, "\n")
		if openMarker != "" {
			chunk += "\n" + openMarker
		}
		if c := strings.TrimRight(chunk, "\n"); c != "" {
			chunks = append(chunks, c)
		}
		cur = nil
		curLen = 0
	}
	startChunk := func() {
		if openLine != "" {
			cur = []string{openLine}
			curLen = rlen(openLine)
		}
	}
	for _, line := range strings.Split(text, "\n") {
		nextOpen := openMarker
		opening, closing := "", false
		m, _, rest := markdownFenceMarker(line)
		if openMarker == "" {
			if m != "" {
				nextOpen = m
				opening = m
			}
		} else if m != "" && m[0] == openMarker[0] && len(m) >= len(openMarker) && strings.TrimSpace(rest) == "" {
			nextOpen = ""
			closing = true
		}
		extraClose := 0
		if nextOpen != "" {
			extraClose = 1 + rlen(nextOpen)
		}
		sep := 0
		if len(cur) > 0 {
			sep = 1
		}
		need := curLen + sep + rlen(line) + extraClose
		// 单行本身就放不下（加围栏后更放不下）：把当前段收尾，再把这行硬切成
		// 不超过 limit 的小段（有未闭合代码块时每段各自补围栏）。闭围栏行本身
		// 通常很短，不会走到这里。
		if rlen(line)+extraClose+curLen+sep > limit && rlen(line)+extraClose > limit {
			flush()
			if openMarker != "" && openLine != "" {
				// 硬切的长行处在代码块里：每片都带开/闭围栏，之后恢复当前段。
				wrap := 1 + rlen(openLine) + 1 + rlen(openMarker)
				room := limit - wrap
				if room < 1 {
					room = limit
				}
				for _, piece := range splitReply(line, room) {
					chunks = append(chunks, openLine+"\n"+piece+"\n"+openMarker)
				}
				startChunk()
				continue
			}
			chunks = append(chunks, splitReply(line, limit)...)
			continue
		}
		if len(cur) > 0 && need > limit {
			flush()
			startChunk()
			sep = 0
			if len(cur) > 0 {
				sep = 1
			}
			need = curLen + sep + rlen(line) + extraClose
		}
		if len(cur) > 0 {
			curLen++ // newline
		}
		cur = append(cur, line)
		curLen += rlen(line)
		if opening != "" {
			openMarker = opening
			openLine = line
		} else if closing {
			openMarker = ""
			openLine = ""
		}
	}
	flush()
	if len(chunks) == 0 {
		return []string{text}
	}
	return chunks
}

// markdownFenceMarker 识别行首（≤3 空格）的 ``` / ~~~ 围栏，返回标记串与围栏后的文本。
func markdownFenceMarker(line string) (marker string, indent int, rest string) {
	i := 0
	for i < len(line) && i < 4 && line[i] == ' ' {
		i++
	}
	if i > 3 || i >= len(line) {
		return "", 0, ""
	}
	rest = line[i:]
	if !strings.HasPrefix(rest, "```") && !strings.HasPrefix(rest, "~~~") {
		return "", 0, ""
	}
	ch := rest[0]
	n := 0
	for n < len(rest) && rest[n] == ch {
		n++
	}
	if n < 3 {
		return "", 0, ""
	}
	return rest[:n], i, rest[n:]
}

// appendUniqueOutboundMedia 合并两份媒体列表，按「文件名 + 字节内容」去重：同一张
// 图片既在正文里以 Markdown 出现、又被 present_files 声明时只发一次。
func appendUniqueOutboundMedia(dst, src []OutboundMedia) []OutboundMedia {
	for _, m := range src {
		dup := false
		for _, cur := range dst {
			if cur.Name == m.Name && bytes.Equal(cur.Data, m.Data) {
				dup = true
				break
			}
		}
		if !dup {
			dst = append(dst, m)
		}
	}
	return dst
}

// sendReply 是「这一轮没有走过流式」时的普通回复：飞书优先发卡片（卡片回复），
// 卡片发不出去才退回既有的分段富文本 / 文本路径；其它平台保持原样。
func (s *Supervisor) sendReply(pr pendingReply, text string) {
	if pr.stopTyping != nil {
		pr.stopTyping()
	}
	defer s.deletePendingRecord(pr)
	delivered := true
	defer func() {
		if delivered {
			pr.reaction.success()
		} else {
			pr.reaction.fail()
		}
	}()
	a, ok := AdapterFor(pr.bot.Platform)
	if !ok {
		delivered = false
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	pr.bot = s.refreshLarkUser(ctx, pr.bot)

	target := SendTarget{ChatID: pr.chatID, Kind: pr.kind, UserID: pr.userID}
	// 回复凭据：微信要 context_token（replyToken），QQ / 飞书要 msg_id（msgID）。
	// 两者都从 pendingReply 传，Send 的实现各取所需。
	replyTo := pr.msgID
	if pr.replyToken != "" {
		replyTo = pr.replyToken
	}
	sendText, media, mediaAdapter, canSendMedia := s.resolveOutboundMedia(pr, text)
	if strings.TrimSpace(sendText) != "" {
		sent := false
		if ca, ok := CardReplyAdapterFor(pr.bot.Platform); ok {
			if id, err := ca.SendReplyCard(ctx, pr.bot, target, sendText, replyTo); err != nil {
				s.log.Printf("机器人发送卡片回复失败（%s），回退为富文本: %v", pr.bot.Label, err)
			} else {
				if ferr := finalizeReplyCardIfSupported(ctx, ca, pr.bot, target, id, sendText); ferr != nil {
					s.log.Printf("机器人卡片定稿失败（%s）: %v", pr.bot.Label, ferr)
				}
				sent = true
			}
		}
		if !sent {
			if !s.sendTextViaAdapter(ctx, a, pr, target, sendText, replyTo) {
				delivered = false
			}
		}
	}
	s.sendReplyMedia(ctx, a, pr, target, replyTo, media, mediaAdapter, canSendMedia)
}

// finishReply 是「走过流式」的轮末收尾：把最终答案交给 worker 发最后一张卡片
// （或回退普通发送），随后再发出站图片。worker 交出的终稿与中间更新严格串行。
func (s *Supervisor) finishReply(pr pendingReply, st *replyStream, text string) {
	if pr.stopTyping != nil {
		pr.stopTyping()
	}
	defer s.deletePendingRecord(pr)
	a, ok := AdapterFor(pr.bot.Platform)
	if !ok {
		st.close("")
		<-st.done
		pr.reaction.fail()
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	pr.bot = s.refreshLarkUser(ctx, pr.bot)

	target := SendTarget{ChatID: pr.chatID, Kind: pr.kind, UserID: pr.userID}
	replyTo := pr.msgID
	if pr.replyToken != "" {
		replyTo = pr.replyToken
	}
	sendText, media, mediaAdapter, canSendMedia := s.resolveOutboundMedia(pr, text)
	cardText := sendText
	if strings.TrimSpace(cardText) == "" && len(media) > 0 {
		// 纯媒体回复：流式阶段可能已经把图片 markdown 推到卡片上了，终稿把正文
		// 摘空后不能留一张空卡片，给一句占位。
		cardText = "（附件见下）"
	}
	st.close(cardText)
	<-st.done
	_, finalSent, failed, err := st.result()
	delivered := finalSent
	if failed || !finalSent {
		if err != nil {
			s.log.Printf("机器人流式卡片发送失败（%s），回退为普通回复: %v", pr.bot.Label, err)
		}
		if strings.TrimSpace(sendText) != "" {
			delivered = s.sendTextViaAdapter(ctx, a, pr, target, sendText, replyTo)
		} else {
			delivered = false
		}
	}
	s.sendReplyMedia(ctx, a, pr, target, replyTo, media, mediaAdapter, canSendMedia)
	if delivered {
		pr.reaction.success()
	} else {
		pr.reaction.fail()
	}
}

// sendTextViaAdapter 把正文按保守长度切段后逐段 Send（非卡片路径 / 卡片失败兜底）。
func (s *Supervisor) sendTextViaAdapter(ctx context.Context, a Adapter, pr pendingReply, target SendTarget, sendText, replyTo string) bool {
	// **先按保守长度切分，别等平台拒**。
	//
	// QQ 的 `40054007 消息长度超限` 上限**官方没有公布**，而且实测不是按字数
	// （同一个人同一天的回复：527 字正常、738 字被拒、1655 字又正常，见腾讯
	// 自己项目 Octop 的 #3249）。所以这里不猜阈值，而是：
	//  1. 超长就先切段（`splitReply`），每段都发得出去；
	//  2. 万一还是被拒成 40054007 / 40054010，由 `qqAdapter.Send` 内部再拆/清洗。
	// 切段要受被动回复次数约束（群聊 5 次 / 单聊 4 次），超出部分提示去 Web 端。
	parts := splitReplyFor(pr.bot.Platform, sendText)
	limit := replyMax
	if pr.bot.Platform == PlatformWeixin {
		limit = weixinReplyMax
	}
	for i, part := range parts {
		// 最后一段才补「已截断」的说明，中间段原样发。微信单条上限卡得死（1800），
		// 说明放不下时宁可不加，也不能让最后一段因为多了一行字被平台拒收。
		if i == len(parts)-1 && len(parts) > 1 {
			suffix := fmt.Sprintf("\n\n…（长回复已分 %d 条发送）", len(parts))
			units, limitUnits := len([]rune(part))+len([]rune(suffix)), limit
			if pr.bot.Platform == PlatformWeixin {
				units, limitUnits = utf16Len(part)+utf16Len(suffix), weixinReplyMax
			}
			if units <= limitUnits {
				part += suffix
			}
		}
		if _, err := a.Send(ctx, pr.bot, target, part, replyTo); err != nil {
			s.log.Printf("机器人回复失败（%s，第 %d/%d 段）: %v", pr.bot.Label, i+1, len(parts), err)
			return false
		}
	}
	return true
}

// sendReplyMedia 把回答里带出来的图片与交付文件逐条发出去；失败时补一句提示。
func (s *Supervisor) sendReplyMedia(ctx context.Context, a Adapter, pr pendingReply, target SendTarget, replyTo string, media []OutboundMedia, mediaAdapter MediaAdapter, canSendMedia bool) {
	if !canSendMedia || len(media) == 0 {
		return
	}
	failedImages := 0
	var failedFiles []string
	for i, m := range media {
		if _, err := mediaAdapter.SendMedia(ctx, pr.bot, target, m, replyTo); err != nil {
			s.log.Printf("机器人发送媒体失败（%s，第 %d/%d 个，%s）: %v", pr.bot.Label, i+1, len(media), m.Name, err)
			if m.Kind == OutboundMediaKindFile {
				name := strings.TrimSpace(m.Name)
				if name == "" {
					name = "文件"
				}
				failedFiles = append(failedFiles, name)
			} else {
				failedImages++
			}
		}
	}
	if failedImages > 0 {
		// 图片没发出去至少告诉用户去哪看，别让一段「已生成」后面什么都没有。
		_, _ = a.Send(ctx, pr.bot, target, "（图片发送失败，请到 Web 端这条对话里查看）", replyTo)
	}
	if len(failedFiles) > 0 {
		_, _ = a.Send(ctx, pr.bot, target, "（文件「"+strings.Join(failedFiles, "」「")+"」发送失败，请到 Web 端这条对话里下载）", replyTo)
	}
}

// weixinReplyMax 是微信单条文本的分段上限（对齐 dsh-im 的 1,800 字符；iLink
// 对单条消息长度有上限，超过会被拒收）。其它平台沿用 replyMax。
const weixinReplyMax = 1800

// splitReplyFor 按平台选择分段方式：微信 1800 字符；QQ 用保留代码围栏的 Markdown
// 分段；其它平台沿用通用 1200 字符切段。
func splitReplyFor(platform, text string) []string {
	switch platform {
	case PlatformWeixin:
		return splitReplyUTF16(text, weixinReplyMax)
	case PlatformQQ:
		return splitMarkdownReply(text, replyMax)
	default:
		return splitReply(text, replyMax)
	}
}

// splitReplyUTF16 按 UTF-16 code unit 计数分段（微信 iLink 单条 1800 与 dsh-im
// 的 JS String.length 同一口径；emoji 按 2 个单元计，避免全用 rune 计算时超限）。
func splitReplyUTF16(text string, limit int) []string {
	if limit <= 0 || utf16Len(text) <= limit {
		return []string{text}
	}
	runes := []rune(text)
	var parts []string
	start := 0
	for start < len(runes) {
		units := 0
		end := start
		for end < len(runes) {
			w := 1
			if runes[end] > 0xFFFF {
				w = 2
			}
			if units+w > limit {
				break
			}
			units += w
			end++
		}
		if end == start {
			end = start + 1 // limit 至少大于单字符宽度的常规情况；极端防死循环
		}
		cut := end
		for i := end - 1; i > start && i > start+(end-start)/3; i-- {
			if runes[i] == '\n' {
				cut = i
				break
			}
		}
		part := strings.TrimRight(string(runes[start:cut]), "\n")
		if part != "" {
			parts = append(parts, part)
		}
		start = cut
		for start < len(runes) && runes[start] == '\n' {
			start++
		}
	}
	if len(parts) == 0 {
		return []string{text}
	}
	return parts
}

// splitReply 把一段回复切成不超过 limit 个字符的若干段。
//
// **在段落/换行处切**，不从句子中间劈开（模型写的是 markdown，切在代码块或表格
// 中间会让两边都渲染坏）。切不出来时（一整段就是超长）才硬切。
//
// limit 按 rune 计：QQ 与钉钉都按字符限，按字节切会把汉字劈成两半。
func splitReply(text string, limit int) []string {
	if limit <= 0 {
		return []string{text}
	}
	runes := []rune(text)
	if len(runes) <= limit {
		return []string{text}
	}
	var parts []string
	rest := text
	for len([]rune(rest)) > limit {
		// 从 limit 往前找最近的换行；找不到就硬切。
		head := []rune(rest)[:limit]
		cut := -1
		for i := len(head) - 1; i > limit/3; i-- {
			if head[i] == '\n' {
				cut = i
				break
			}
		}
		if cut <= 0 {
			cut = limit
		}
		parts = append(parts, strings.TrimRight(string(head[:cut]), "\n"))
		rest = strings.TrimLeft(string([]rune(rest)[cut:]), "\n")
	}
	if strings.TrimSpace(rest) != "" {
		parts = append(parts, rest)
	}
	return parts
}

func (s *Supervisor) answerOf(sessionID string, since int) (string, error) {
	if s.history == "" {
		return "", history.ErrNoAnswer
	}
	if s.after != nil {
		return s.after(s.history, sessionID, since)
	}
	t, err := history.LoadAnswerAfter(s.history, sessionID, since)
	if err != nil {
		return "", err
	}
	return t.Text, nil
}

// Start 启动所有启用中的机器人连接。幂等。
func (s *Supervisor) Start() {
	s.mu.Lock()
	if s.started {
		s.mu.Unlock()
		return
	}
	s.started = true
	recoverCtx, recoverCancel := context.WithCancel(context.Background())
	s.recoverCancel = recoverCancel
	s.mu.Unlock()
	// 上次进程退出时还没发出的回复：**先取快照再启动连接**（新产生的待回复不归恢复
	// 循环管）。反过来的话，连接起来后收到的第一条消息写下的 pending 会进快照，
	// 恢复循环可能在回合进行中读到半截正文就提前发出去并删记录，轮末再发一次。
	pending := s.store.ListPendingDeliveries()
	for _, b := range s.store.List() {
		if b.Enabled {
			s.startBot(b)
		}
	}
	if len(pending) > 0 {
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			s.recoverPendingLoop(recoverCtx, pending)
		}()
	}
}

// 崩溃 / 重启后的待回复补发节奏（变量是为了单测能调小）。
var (
	botRecoveryPoll   = 30 * time.Second
	botRecoveryMaxAge = 24 * time.Hour
)

// recoverPendingLoop 轮询启动时读到的待回复记录：转录里出现这一轮的答案就补发，
// 超过 24 小时或聊天已换绑 / 记录被新消息替换则丢弃。
//
// 只处理启动快照里的 ID：本进程新产生的待回复由 OnSessionTurnEnd 正常发送，不能被这里
// 提前读半截转录发出去；新消息替换记录会生成新 ID，旧记录查不到就自动放弃。
func (s *Supervisor) recoverPendingLoop(ctx context.Context, initial []PendingDelivery) {
	tracked := make(map[string]PendingDelivery, len(initial))
	for _, p := range initial {
		tracked[p.ID] = p
	}
	try := func() {
		for id, p := range tracked {
			if ctx.Err() != nil {
				return
			}
			if !s.store.HasPendingDelivery(id) {
				delete(tracked, id)
				continue
			}
			if time.Since(p.At) > botRecoveryMaxAge {
				s.store.DeletePendingDelivery(id)
				delete(tracked, id)
				continue
			}
			if s.recoverOnePending(p) {
				delete(tracked, id)
			}
		}
	}
	try()
	if len(tracked) == 0 {
		return
	}
	ticker := time.NewTicker(botRecoveryPoll)
	defer ticker.Stop()
	for len(tracked) > 0 {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			try()
		}
	}
}

// recoverOnePending 尝试补发一条待回复；返回 true 表示这条记录已经结束（发出或丢弃），
// false 表示暂时没答案 / 机器人暂未启用，等下一轮再试。
func (s *Supervisor) recoverOnePending(p PendingDelivery) bool {
	b, ok := s.store.Get(p.BotID)
	if !ok {
		s.store.DeletePendingDelivery(p.ID)
		return true
	}
	_, bind, ok := s.store.FindByBotChat(p.BotID, p.ChatID)
	if !ok {
		s.store.DeletePendingDelivery(p.ID)
		return true
	}
	// 聊天被换绑到别的对话（/new、改绑工作区、/clear 后未同步）：旧回复不再属于这个聊天。
	// 改绑工作区会把 ConversationID 清空——空也算「不匹配」，不能跳过检查。
	if bind.ConversationID != p.ConversationID && bind.ConversationID != p.SessionID {
		s.store.DeletePendingDelivery(p.ID)
		return true
	}
	if !b.Enabled {
		return false
	}
	pr := pendingReply{
		bot:            b,
		chatID:         p.ChatID,
		kind:           p.Kind,
		userID:         p.UserID,
		msgID:          p.MsgID,
		replyToken:     p.ReplyToken,
		conversationID: p.ConversationID,
		sessionID:      p.SessionID,
		since:          p.Since,
		at:             p.At,
		pendingID:      p.ID,
	}
	text, err := s.answerOf(p.SessionID, p.Since)
	if err != nil {
		if errors.Is(err, history.ErrNoAnswer) || errors.Is(err, history.ErrTranscriptNotFound) {
			if s.hasDeliveredFiles(pr) {
				s.sendReply(pr, "")
				return true
			}
			return false
		}
		s.log.Printf("机器人补发读取答案失败（%s）: %v", p.SessionID, err)
		return false
	}
	if !s.store.HasPendingDelivery(p.ID) {
		return true
	}
	s.sendReply(pr, text)
	return true
}

// Stop 停止全部连接并等待退出。
func (s *Supervisor) Stop() {
	s.mu.Lock()
	s.started = false
	cancels := make([]context.CancelFunc, 0, len(s.cancel))
	for _, c := range s.cancel {
		cancels = append(cancels, c)
	}
	s.cancel = map[string]context.CancelFunc{}
	s.running = map[string]bool{}
	s.refs = map[string]*runRef{}
	streams := make([]*replyStream, 0, len(s.streams))
	for _, st := range s.streams {
		streams = append(streams, st)
	}
	s.streams = map[string]*replyStream{}
	reactions := make([]*statusReaction, 0, len(s.replyFns))
	typings := make([]func(), 0, len(s.replyFns))
	for _, pr := range s.replyFns {
		if pr.reaction != nil {
			reactions = append(reactions, pr.reaction)
		}
		if pr.stopTyping != nil {
			typings = append(typings, pr.stopTyping)
		}
	}
	recoverCancel := s.recoverCancel
	s.recoverCancel = nil
	s.mu.Unlock()
	if recoverCancel != nil {
		recoverCancel()
	}
	for _, c := range cancels {
		c()
	}
	for _, st := range streams {
		st.stop()
	}
	for _, stop := range typings {
		stop()
	}
	// 运行停止时还没等到终态的轮次只撤掉处理中表情，不留 DONE/ERROR（对齐 dsh-im 的取消语义）。
	for _, sr := range reactions {
		sr.clear()
	}
	s.clearAllTextInteractions()
	s.wg.Wait()
}

// Reload 在某条机器人被改 / 删之后调用：停掉旧连接、按新配置重连。
func (s *Supervisor) Reload(id string) {
	s.stopBot(id)
	s.mu.Lock()
	started := s.started
	s.mu.Unlock()
	if !started {
		return
	}
	if b, ok := s.store.Get(id); ok && b.Enabled {
		s.startBot(b)
	}
}

// StopBot 停掉一条机器人的连接（删除时用；已经不在 store 里了）。
func (s *Supervisor) StopBot(id string) { s.stopBot(id) }

func (s *Supervisor) stopBot(id string) {
	s.mu.Lock()
	c := s.cancel[id]
	delete(s.cancel, id)
	delete(s.refs, id)
	delete(s.running, id)
	s.mu.Unlock()
	if c != nil {
		c()
	}
	s.store.SetState(id, StateOffline, "")
}

// runRef 是一条连接的「代次」：Reload 换掉旧连接时，旧 goroutine 退出不能把新
// 连接从 cancel 表里删掉（func 只能与 nil 比较，所以要一个可比较的句柄）。
type runRef struct{ id uint64 }

var runSeq atomic.Uint64

func (s *Supervisor) startBot(b Bot) {
	if _, ok := AdapterFor(b.Platform); !ok {
		s.store.SetState(b.ID, StateError, "没有这个平台的适配器")
		return
	}
	s.mu.Lock()
	if s.running[b.ID] {
		s.mu.Unlock()
		return
	}
	s.running[b.ID] = true
	ref := &runRef{id: runSeq.Add(1)}
	ctx, cancel := context.WithCancel(context.Background())
	s.cancel[b.ID] = cancel
	s.refs[b.ID] = ref
	s.mu.Unlock()

	s.store.SetState(b.ID, StateConnecting, "")
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer func() {
			s.mu.Lock()
			// 只有仍是「这次启动」的那个 cancel 才算退出：被 Reload 换掉的那条已在
			// stopBot 里摘走，这里再摘会误删新连接。
			if s.refs[b.ID] == ref {
				delete(s.cancel, b.ID)
				delete(s.refs, b.ID)
				delete(s.running, b.ID)
				cancel()
			}
			s.mu.Unlock()
		}()

		// 重连循环（指数退避，顶到 5 分钟）：
		//   - 凭据被拒（401/403/InvalidSession）不重试，标记错误等用户去改；
		//   - 其它错误（网络抖动、连接过期、平台断连）重试。
		//
		// **一次连得够久就把退避重置**：以前它只涨不落，一条稳定跑了几小时的连接
		// 被平台正常踢下线（钉钉的 disconnect / 连接过期，都是预期内的）之后，
		// 退避已经涨到 5 分钟——界面上看起来就是「动不动要等五分钟才恢复」。
		// 判据用「这一轮活了多久」而不是「错误类型」：能不能连上由结果说话。
		backoff := 5 * time.Second
		for {
			if ctx.Err() != nil {
				return
			}
			began := time.Now()
			// 支持卡片按钮的平台（目前是飞书）走 RunWithActions：多接一个「按钮被点了」
			// 的回调。用可选接口而不是给 Adapter 加方法，见 ActionAdapter 的注释。
			var runErr error
			if aa, ok := AdapterFor(b.Platform); ok {
				if act, canAct := aa.(ActionAdapter); canAct {
					runErr = act.RunWithActions(ctx, b, func(in Inbound) {
						in.BotID = b.ID
						s.enqueueInbound(b, in)
					}, func(a Action) {
						a.BotID = b.ID
						s.OnAction(a)
					}, func(state, lastErr string) {
						s.store.SetState(b.ID, state, lastErr)
					})
				} else {
					runErr = aa.Run(ctx, b, func(in Inbound) {
						in.BotID = b.ID
						s.enqueueInbound(b, in)
					}, func(state, lastErr string) {
						s.store.SetState(b.ID, state, lastErr)
					})
				}
			} else {
				runErr = errors.New("没有这个平台的适配器")
			}
			err := runErr
			if ctx.Err() != nil {
				return
			}
			if err != nil && isFatalAuth(err) {
				s.store.SetState(b.ID, StateError, err.Error())
				return
			}
			if time.Since(began) >= healthyConn {
				backoff = 5 * time.Second
			}
			reason := "连接断开"
			if err != nil {
				reason = err.Error()
			}
			s.store.SetState(b.ID, StateConnecting, reason)
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			if backoff < 5*time.Minute {
				backoff *= 2
			}
		}
	}()
}

// healthyConn 是「这次连接算成功过」的时长门槛：超过它就重置退避。
//
// 一分钟足够跨过握手 + 一次探活，又短到不会让「连上就断」的抖动被当成健康连接。
const healthyConn = time.Minute

// isFatalAuth 判断错误是不是「凭据本身不对，重试也没用」。
//
// **只能认哨兵错误，不能拿错误文本做子串匹配**：以前这里 `strings.Contains(msg, "401")`，
// 而网络错误里带着本地端口号——`read tcp 192.168.5.222:40148->39.99.148.111:443: i/o timeout`
// 里的 `40148` 就命中了 401。后果不是「多试一次」而是**再也不重试**：supervisor 直接
// 标成 error 并退出重连循环，界面上一直挂着「连接失败」，只能重启或手动改一次配置。
func isFatalAuth(err error) bool {
	return errors.Is(err, ErrAuth)
}

// HandleInbound 处理一条消息：去重 → 找绑定（可选）→ 投递 → 记「轮末回哪儿」。
//
// **任何聊天都会投递**，不再有「未绑定就丢弃」：用户在平台上把机器人拉进群的那一刻
// 就开始生效，chat id 由事件带进来。绑定只用来覆盖工作区（「这个群写到另一个项目」）。
func (s *Supervisor) handleInbound(b Bot, in Inbound) {
	// 连接是在启动时用当时的 Bot 快照拉起来的；这期间用户可能在 BOT 页改了名称 /
	// 默认设置 / 用户身份授权。从 store 取最新的一份，别用旧快照回复。
	if fresh, ok := s.store.Get(b.ID); ok {
		b = fresh
	}
	// 去重键必须带**聊天**：飞书的 event_id 与 QQ 的 msg_id 都是平台级 id，
	// 但钉钉的 msgId 与其它平台的 id 空间完全无关，而两个机器人（甚至同一个
	// 平台的两次连接）收到同一个 id 时不该互相顶掉——只按「平台+机器人+msgID」
	// 记的话，第二个聊天里那条会被静默丢掉。
	dedupeID := firstNonEmpty(in.EventID, in.MsgID)
	if dedupeID != "" && !s.store.MarkSeen(b.Platform+"|"+b.ID+"|"+in.ChatID+"|"+dedupeID, 24*time.Hour) {
		return
	}
	// 群聊消息先归档（含未 @ 机器人 / 白名单外的消息，只记录不回模型）。
	if in.Kind == "group" {
		s.archiveGroupMessage(b, in)
	}
	if in.Unaddressed {
		return
	}
	// 访问控制：不在白名单里的消息静默忽略（不回复、不点表情、不建绑定）。
	// 默认 open 时这里直接放行，升级后的既有机器人行为不变。
	if !accessAllows(b.Access, in.ChatID, in.SenderID) {
		return
	}
	// 先查绑定（命令与后面的投递都要用）；绑定只覆盖工作区，其余设置仍跟机器人默认。
	bind, hasBind := Binding{}, false
	if _, bnd, ok := s.store.FindByBotChat(b.ID, in.ChatID); ok {
		bind, hasBind = bnd, true
	}
	// 聊天命令在进模型之前拦截：/help /stop /new /status 不消耗 token、不落转录。
	if cmd, ok := parseChatCommand(in.Text); ok {
		s.runCommand(b, in, cmd, bind, hasBind)
		return
	}
	// 正在用文字回答审批 / 模型提问的单聊：先让交互状态机消费这一句。
	if s.handleTextInteraction(b, in) {
		return
	}
	// 通过去重后给用户那条消息点「处理中」状态表情（对齐 xmanrui/dsh-im）：
	// 取附件、投递、等回合结束可能很久，先让聊天里看到已经在干活。重复消息不会再走到这里。
	reaction := s.startInboundReaction(b, in)
	workspace := b.Defaults.Workspace
	convID := ""
	if hasBind {
		if bind.Workspace != "" {
			workspace = bind.Workspace
		}
		convID = bind.ConversationID
	}
	if workspace == "" {
		// 机器人还没配默认工作区：**说清楚原因**，别让用户在群里干等。
		// 这条消息也不进待接入表——那不是「接哪个聊天」的问题，是配置没做完。
		s.log.Printf("机器人收到消息但没有默认工作区（%s），已忽略", b.Label)
		reaction.fail()
		go s.sendError(b, in, errors.New("这个机器人还没配置默认工作区，请在 Web 端的 BOT 页补上"))
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	// 取媒体放在投递之前：附件要跟正文一起进同一条消息帧。取不到的那几条已经折成
	// 一句提示追加在 text 后面（见 fetchAttachments），所以这里永远不因媒体失败而
	// 放弃整条消息——「机器人一声不吭」是最难查的那类故障。
	text, attachments := s.fetchAttachments(ctx, b, in)
	// **正文为空但有附件是合法的**（用户只发了一张图，而且取成功了）。
	// 判成「没有内容」的话，最常见的那种用法恰好会被拒——所以两个都要看。
	if strings.TrimSpace(text) == "" && len(attachments) == 0 {
		reaction.fail()
		go s.sendError(b, in, errors.New("这条消息里没有可以投进对话的内容"))
		return
	}
	res, err := s.deliver.DeliverToChat(ctx, DeliverRequest{
		BotID:          b.ID,
		ChatID:         in.ChatID,
		Kind:           in.Kind,
		Workspace:      workspace,
		PermissionMode: b.Defaults.PermissionMode,
		Provider:       b.Defaults.Provider,
		Model:          b.Defaults.Model,
		Effort:         b.Defaults.Effort,
		Mode:           b.Defaults.Mode,
		ConversationID: convID,
		Title:          firstNonEmpty(bind.NextTitle, bindTitleFor(s.store, b.ID, in.ChatID), in.Title),
		Text:           text,
		Attachments:    attachments,
	})
	if err != nil {
		s.log.Printf("机器人投递失败（%s）: %v", b.Label, err)
		reaction.fail()
		go s.sendError(b, in, err)
		return
	}
	// 首次投递时网关新建了对话：记回绑定（没有显式绑定就现建一条），下一轮直接复用
	// ——否则每句话都会开一条新对话。
	//
	// **工作区只在「不是默认那个」时才记进绑定**：记成空表示「跟随机器人默认」，
	// 这样之后在机器人上改默认工作区，没单独指定过的群会一起跟过去；指定过的
	// 群留在自己那个项目里。
	if res.ConversationID != "" && res.ConversationID != convID {
		bindWorkspace := workspace
		if bindWorkspace == b.Defaults.Workspace {
			bindWorkspace = ""
		}
		s.store.SetBindingChatReply(b.ID, in.ChatID, in.Kind, in.Title, bindWorkspace, res.ConversationID, in.SenderID, in.MsgID, in.ReplyToken)
	} else if in.SenderID != "" || in.MsgID != "" || in.ReplyToken != "" {
		// 已经有绑定：只补上「最后说话的人」与「那条消息的 id」。审批通知靠它们
		// 寻址（钉钉单聊只能按 userId 发，QQ 的被动回复要 msg_id），而通知是主动发的，
		// 那时没有回调带来的这两个值。
		s.store.SetBindingChatReply(b.ID, in.ChatID, in.Kind, in.Title, "", res.ConversationID, in.SenderID, in.MsgID, in.ReplyToken)
	}
	pr := pendingReply{bot: b, chatID: in.ChatID, kind: in.Kind, userID: in.SenderID, msgID: in.MsgID, replyToken: in.ReplyToken, conversationID: firstNonEmpty(res.ConversationID, res.SessionID), sessionID: res.SessionID, since: res.Since, at: time.Now(), reaction: reaction}
	if s.store != nil {
		if rec := s.store.PutPendingDelivery(pendingDeliveryOf(pr)); rec.ID != "" {
			pr.pendingID = rec.ID
		}
	}
	s.mu.Lock()
	// 同一会话同时只留最后一条：用户在群里连发两句时只回最后一条的答案，
	// 逐条对应反而像刷屏。被顶掉的那条把状态表情按成功收尾（对齐 dsh-im 的 onSteered）。
	if prev, ok := s.replyFns[res.SessionID]; ok {
		if prev.reaction != nil {
			prev.reaction.success()
		}
		if prev.stopTyping != nil {
			prev.stopTyping()
		}
	}
	pr.stopTyping = s.startInboundTyping(b, in)
	s.replyFns[res.SessionID] = pr
	s.mu.Unlock()
}

// fetchAttachments 把一条消息带的媒体取成附件，并把取不到的原因折进正文。
//
// 三件事都是刻意的：
//  1. **逐条取、逐条判**：一张图失败不该拖垮同一句里的另外两张。
//  2. **失败说人话**：折成 `[图片 foo.png]（超过 10MB 未随消息发送）` 追加在正文后。
//     以前非文本消息在解析层就被丢掉，用户看到的是「发了图没反应」——排障时
//     没有任何线索。
//  3. **超量只提示不静默**：超过 limits.MaxItems 的媒体同样折成一句话，
//     而不是悄悄少几样东西。
//
// 取媒体在**投递上下文里**做（90 秒），所以单条的下载超时（inboundHTTP 30 秒）
// 是上限而不是期望值；链接失效时最多耗掉一次超时，后面的消息照常投递。
//
// **上限是机器的配置（`b.Defaults.Media`），不是写死的常量**（对齐 dsh 的
// `media.maxBytes` / `media.maxItems`）。
func (s *Supervisor) fetchAttachments(ctx context.Context, b Bot, in Inbound) (string, []protocol.Attachment) {
	text := in.Text
	if len(in.Media) == 0 {
		return text, nil
	}
	fetcher, ok := FetcherFor(b.Platform)
	if !ok {
		// 适配器没实现 Fetcher（老版本、或测试里的假适配器）：说一句原因而不是
		// 假装消息里什么都没有。
		return text + "\n\n（这个平台暂不支持把图片 / 文件带进对话）", nil
	}
	limits := NormalizeInboundLimits(b.Defaults.Media)
	var (
		attachments []protocol.Attachment
		notes       []string
	)
	for i, m := range in.Media {
		if i >= limits.MaxItems {
			notes = append(notes, fmt.Sprintf("（这条消息还有 %d 个附件没有随消息发送：一条最多取 %d 个）", len(in.Media)-i, limits.MaxItems))
			break
		}
		data, mediaType, err := fetcher.FetchMedia(ctx, b, m, limits.MaxBytes)
		if err != nil {
			// 错误文本直接进提示：它是我们自己的中文描述（「超过 10MB」「下载失败（404）」），
			// 比「取附件失败」有信息量。
			notes = append(notes, fmt.Sprintf("[%s]（%s，未随消息发送）", mediaName(m), err.Error()))
			continue
		}
		att, note := toAttachment(m, data, mediaType, limits)
		if note != "" {
			notes = append(notes, note)
			continue
		}
		attachments = append(attachments, att)
	}
	if len(notes) > 0 {
		if text == "" {
			// 纯媒体消息：提示本身就是正文，否则这条消息没法投递（CLI 不收空消息）。
			text = strings.Join(notes, "\n")
		} else {
			text += "\n\n" + strings.Join(notes, "\n")
		}
	}
	return text, attachments
}

// mediaName 给一条媒体一个能认出来的显示名（提示里要写它）。
func mediaName(m Media) string {
	if n := strings.TrimSpace(m.Name); n != "" {
		return n
	}
	if m.Kind == MediaImage {
		return "图片"
	}
	return "文件"
}

// OnAction 处理一次卡片按钮点击（目前只有飞书的审批卡会走到这里）。
//
// 三道校验，缺一不可：
//  1. **群聊不审批**。群里任何人点一下就是一次真实授权，而 agent 有工作区读写
//     权限——所以群聊里我们根本不发带按钮的卡片（见 NotifyPermission），
//     这里再挡一次是防「别人把自己发的卡片转发进群」这类路径。
//  2. **这张卡确实是为这个聊天发的**（按 request_id 查我们记的那张）。按钮 value
//     里的 session / request 都是我们自己填的，但一张卡片可能被转发到别的聊天里，
//     那份 value 跟着走了。
//  3. **审批结论由网关独占**（session.ReplyPermission 的抢占）：重复点击、
//     两台设备同时点，只有第一次生效，其余会拿到「已经处理过」。
func (s *Supervisor) OnAction(a Action) {
	s.mu.Lock()
	approver := s.approver
	pc, hasCard := s.cards[a.RequestID]
	s.mu.Unlock()

	if approver == nil {
		return
	}
	// 访问控制同样适用于卡片按钮：白名单外的用户点批准不能算数。
	owner := pc.bot
	if fresh, ok := s.store.Get(a.BotID); ok {
		owner = fresh
	}
	if !accessAllows(owner.Access, a.ChatID, a.SenderID) {
		s.log.Printf("机器人审批：点击者不在访问白名单里，已忽略（chat=%s）", a.ChatID)
		return
	}
	if !hasCard || pc.chatID != a.ChatID || pc.sessionID != a.SessionID {
		// 不是我们为这个聊天发出的那张卡片：不回包。静默丢弃而不是「默认拒绝」，
		// 因为这不是一次有效的审批请求，回包只会让 CLI 拿到一个来历不明的结论。
		s.log.Printf("机器人审批：卡片与聊天 / 会话对不上，已忽略（chat=%s req=%s）", a.ChatID, a.RequestID)
		return
	}
	// **群聊不审批**。聊天类型以**我们说这张卡发到哪个聊天**（pc.kind）为准，
	// 不用平台回调里的值——飞书的回调根本不带 chat_type，而群/单聊的 chat id
	// 前缀也相同，猜不出来。卡片是我们发的，绑定里记着的 kind 就是真相。
	if pc.kind != "single" {
		s.log.Printf("机器人审批：忽略群聊里的按钮点击（%s）", a.ChatID)
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var answers map[string]any
	if len(a.Answers) > 0 {
		answers = make(map[string]any, len(a.Answers))
		for k, v := range a.Answers {
			answers[k] = v
		}
	}
	err := approver.ReplyBotPermission(ctx, pc.sessionID, a.RequestID, a.Allow, answers)
	verdict := "已拒绝"
	if a.Allow {
		verdict = "已允许"
	}
	if err != nil {
		s.log.Printf("机器人审批回包失败（%s）: %v", a.RequestID, err)
		verdict = "处理失败：" + err.Error()
	}
	s.removeTextInteractionByRequest(a.RequestID)

	// 卡片就地更新成结论：按钮必须消失，否则同一个人（或看到这张卡的另一个人）
	// 还能再点一次，而 CLI 那边早就继续跑了。
	//
	// 只摘**这一条** request 的记录：同一会话上可能还挂着别的审批（见 cards 的注释）。
	s.mu.Lock()
	delete(s.cards, a.RequestID)
	s.mu.Unlock()
	// **不要求 msgID 非空**：QQ 没有「编辑消息」，它的 UpdateCard 是「撤回 + 发一条
	// 结论」，后者不依赖原消息 id；飞书那边拿到空 id 会自己返回（PATCH 不了）。
	if aa, ok := ActionAdapterFor(pc.bot.Platform); ok {
		card := Card{
			Title: pc.bot.Label + " · 审批",
			Body:  verdict + "\n\n请求 " + a.RequestID,
		}
		_ = aa.UpdateCard(ctx, pc.bot, SendTarget{ChatID: pc.chatID, Kind: pc.kind, UserID: pc.userID}, pc.msgID, a.EventID, card)
	}
}

// NotifyPermission 把一条审批通知投到绑定过这条会话的聊天里。
//
// 单聊且机器人开了 ApproveInChat 时发**带按钮的卡片**；群聊一律只发一句话的提醒
// （群聊不审批，见 OnAction）。没有绑定过这条会话的聊天就不发——审批是会话级
// 事实，用户可能只是在 Web 端点了一下，那不该惊动任何聊天。
func (s *Supervisor) NotifyPermission(parent context.Context, n PermissionNotice) (bool, error) {
	owner, bind, ok := s.store.FindByConversation(n.SessionID)
	if !ok {
		return false, nil
	}
	ctx, cancel := context.WithTimeout(parent, 30*time.Second)
	defer cancel()
	owner = s.refreshLarkUser(ctx, owner)

	target := SendTarget{ChatID: bind.ChatID, Kind: bind.Kind, UserID: bind.UserID}
	text := "需要审批：" + n.Title
	if n.Body != "" {
		text += "\n\n" + truncate(n.Body, 1200)
	}
	// 回复凭据优先用 LastReplyToken（微信的 context_token），否则用 LastMsgID
	// （QQ 被动回复 / Telegram/Lark 的消息引用）；都没有就发新消息。
	replyTo := bind.LastReplyToken
	if replyTo == "" {
		replyTo = bind.LastMsgID
	}

	// 群聊：只提醒，不给按钮、也不接受文字审批。
	if bind.Kind != "single" {
		text += "\n\n群里不做审批，请到 Web 端处理（这条会话在那边打开着）。"
		if _, err := s.sendTo(ctx, owner, target, text, replyTo); err != nil {
			return false, err
		}
		return true, nil
	}
	if !owner.Defaults.ApproveInChat {
		text += "\n\n请到 Web 端处理（在 BOT 页打开「单聊里审批」之后可以直接在聊天里处理）。"
		if _, err := s.sendTo(ctx, owner, target, text, replyTo); err != nil {
			return false, err
		}
		return true, nil
	}

	// 能发按钮就优先发卡片（飞书 / QQ / Telegram）；发不出去或表达不了
	// （多选、多题、选项过多）时退回文字交互。无论哪条路都登记文字状态，
	// 用户也可以直接打字回复「批准 / 拒绝」或选项序号。
	aa, capable := ActionAdapterFor(owner.Platform)
	if len(n.Questions) > 0 {
		if card, ok := s.cardFor(n, owner); ok && capable {
			if msgID, err := aa.SendCard(ctx, owner, target, card, bind.LastMsgID); err == nil {
				s.mu.Lock()
				s.cards[n.RequestID] = pendingCard{
					bot: owner, sessionID: n.SessionID, chatID: bind.ChatID, kind: bind.Kind, userID: bind.UserID,
					msgID: msgID, question: true,
				}
				s.mu.Unlock()
				s.registerTextInteraction(owner.ID, bind.ChatID, &pendingTextInteraction{
					sessionID: n.SessionID, requestID: n.RequestID, questions: n.Questions,
				})
				return true, nil
			}
		}
		prompt := questionPrompt(n.Questions[0], 0, len(n.Questions))
		if _, err := s.sendTo(ctx, owner, target, prompt, replyTo); err != nil {
			return false, err
		}
		s.registerTextInteraction(owner.ID, bind.ChatID, &pendingTextInteraction{
			sessionID: n.SessionID, requestID: n.RequestID, questions: n.Questions,
		})
		return true, nil
	}

	if card, ok := s.cardFor(n, owner); ok && capable {
		if msgID, err := aa.SendCard(ctx, owner, target, card, bind.LastMsgID); err == nil {
			s.mu.Lock()
			s.cards[n.RequestID] = pendingCard{
				bot: owner, sessionID: n.SessionID, chatID: bind.ChatID, kind: bind.Kind, userID: bind.UserID,
				msgID: msgID,
			}
			s.mu.Unlock()
			s.registerTextInteraction(owner.ID, bind.ChatID, &pendingTextInteraction{
				sessionID: n.SessionID, requestID: n.RequestID, approval: true,
			})
			return true, nil
		}
	}
	prompt := approvalPromptText(n)
	if _, err := s.sendTo(ctx, owner, target, prompt, replyTo); err != nil {
		return false, err
	}
	s.registerTextInteraction(owner.ID, bind.ChatID, &pendingTextInteraction{
		sessionID: n.SessionID, requestID: n.RequestID, approval: true,
	})
	return true, nil
}

// maxOptionButtons 是一条消息上最多放几个选项按钮。
//
// QQ 的上限是 5 行 × 5 个，但一行塞满 5 个短按钮在手机上就已经挤了；
// 飞书没有硬上限却一样难读。取 5 个：一屏放得下、也够覆盖绝大多数提问
// （claude 的 AskUserQuestion 每题 2–4 个选项）。
const maxOptionButtons = 5

// cardFor 按通知的种类拼卡片：模型提问是「选项按钮」，审批是「允许 / 拒绝」。
//
// 返回 false 表示这张卡表达不了这个请求（多选题、选项太多、没有选项）。
func (s *Supervisor) cardFor(n PermissionNotice, owner Bot) (Card, bool) {
	if len(n.Questions) == 0 {
		return Card{
			Title: owner.Label + " · 需要审批",
			Body:  n.Title + bodySuffix(n.Body),
			Buttons: []CardButton{
				{Text: "允许", Allow: true, SessionID: n.SessionID, RequestID: n.RequestID},
				{Text: "拒绝", Allow: false, Danger: true, SessionID: n.SessionID, RequestID: n.RequestID},
			},
		}, true
	}
	q := n.Questions[0]
	// 多选题按钮表达不了（点一下只能表达一个选项），多题也不做——一道一道问
	// 会把一个回合拆成好几次交互，用户不知道还剩几道。
	if q.MultiSelect || len(q.Options) == 0 || len(q.Options) > maxOptionButtons || len(n.Questions) > 1 {
		return Card{}, false
	}
	buttons := make([]CardButton, 0, len(q.Options))
	for _, opt := range q.Options {
		buttons = append(buttons, CardButton{
			Text: opt,
			// Allow 必须为 true：回答一个问题不是拒绝这次调用。
			Allow:     true,
			SessionID: n.SessionID,
			RequestID: n.RequestID,
			// Answers 让回包带上 `updatedInput.answers`（只回 allow 模型拿不到答案）。
			Answers: map[string]string{q.Question: opt},
		})
	}
	return Card{
		Title:   owner.Label + " · 模型提问",
		Body:    firstNonEmpty(q.Header, "模型在问你") + "\n\n" + q.Question,
		Buttons: buttons,
	}, true
}

// bodySuffix 把审批正文折成卡片里的一段（飞书卡片正文是 markdown）。
func bodySuffix(body string) string {
	if strings.TrimSpace(body) == "" {
		return ""
	}
	return "\n\n```\n" + truncate(body, 1200) + "\n```"
}

// sendTo 用一条机器人身份往聊天发一句话。
func (s *Supervisor) sendTo(ctx context.Context, b Bot, target SendTarget, text, replyTo string) (string, error) {
	a, ok := AdapterFor(b.Platform)
	if !ok {
		return "", errors.New("没有这个平台的适配器")
	}
	return a.Send(ctx, b, target, text, replyTo)
}

func bindTitleFor(store *Store, botID, chatID string) string {
	_, bind, ok := store.FindByBotChat(botID, chatID)
	if !ok {
		return ""
	}
	return bind.Title
}

// sendError 在投递失败时回一句原因，免得用户以为消息丢了。
func (s *Supervisor) sendError(b Bot, in Inbound, err error) {
	a, ok := AdapterFor(b.Platform)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	b = s.refreshLarkUser(ctx, b)
	// 回复凭据优先用 ReplyToken（微信的 context_token）：in.MsgID 对微信是去重键
	// （client_id），不是回复门票。
	replyTo := in.MsgID
	if in.ReplyToken != "" {
		replyTo = in.ReplyToken
	}
	_, _ = a.Send(ctx, b, SendTarget{ChatID: in.ChatID, Kind: in.Kind, UserID: in.SenderID}, "没能把这条消息投进对话："+err.Error(), replyTo)
}

// UseAnswerProvider 接上转录读取（装配层在网关里调）。
type AnswerProvider struct {
	// After 返回第 since 行之后**最近一轮**的 assistant 正文。
	After func(projectsDir, id string, since int) (string, error)
}

// MediaProvider 从一轮回答里解析要随回复推送的媒体（网关实现：按对话 cwd 校验
// 工作区路径并读取图片字节，同时把正文里的本地图片 Markdown 摘掉）；Deliveries
// 返回本轮 present_files 声明并成功落地的交付文件（按转录游标读取）。
type MediaProvider struct {
	Resolve    func(conversationID, answer string) (text string, media []OutboundMedia)
	Deliveries func(conversationID, sessionID string, since int) (media []OutboundMedia, notes []string)
}

// UseMediaProvider 接上出站媒体解析。Resolve / Deliveries 为 nil 时保持默认。
func (s *Supervisor) UseMediaProvider(p MediaProvider) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p.Resolve != nil {
		s.resolveMedia = p.Resolve
	}
	if p.Deliveries != nil {
		s.resolveDeliveries = p.Deliveries
	}
}

// UseAnswerProvider 接上转录读取。After 为 nil 时保持默认（读不到答案、不发回复）。
//
// 投递前那个「读到第几行」的游标**不在这里取**：它跟着投递结果一起回来（见
// DeliverResult.Since），因为只有网关知道消息最终落进了哪条对话。
func (s *Supervisor) UseAnswerProvider(p AnswerProvider) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p.After != nil {
		s.after = p.After
	}
}

// PendingReplies 返回当前待回复的会话数（测试与诊断用）。
func (s *Supervisor) PendingReplies() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.replyFns)
}
