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
	"context"
	"errors"
	"log"
	"sync"
	"sync/atomic"
	"time"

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

// replyMax 是一条 IM 回复的长度上限。超出时截断并标一行说明，而不是让发送失败。
const replyMax = 3500

// Supervisor 管理全部机器人连接。
type Supervisor struct {
	store   *Store
	deliver Deliverer
	history string // 转录根目录（history.LoadAnswerAfter 用）
	log     *log.Logger

	mu      sync.Mutex
	cancel  map[string]context.CancelFunc
	running map[string]bool
	// replyFns 是「某条会话轮末要回哪儿」：按会话 id 记一条待回复。
	replyFns map[string]pendingReply
	refs     map[string]*runRef
	after    func(projectsDir, id string, since int) (string, error)
	started  bool
	wg       sync.WaitGroup
}

type pendingReply struct {
	bot    Bot
	chatID string
	kind   string
	// userID 是发送人的平台 userId（钉钉单聊要用它寻址，见 dingtalk Send）。
	userID string
	msgID  string
	// since 是投递前的转录行数：轮末从这一行之后读答案。
	since int
	at    time.Time
}

// NewSupervisor 构造 supervisor。
func NewSupervisor(store *Store, deliver Deliverer, historyDir string, logger *log.Logger) *Supervisor {
	if logger == nil {
		logger = log.Default()
	}
	return &Supervisor{
		store:    store,
		deliver:  deliver,
		history:  historyDir,
		log:      logger,
		cancel:   map[string]context.CancelFunc{},
		running:  map[string]bool{},
		refs:     map[string]*runRef{},
		replyFns: map[string]pendingReply{},
	}
}

// OnSessionTurnEnd 是 Deliverer 的回合结束回调实现：会话正常结束一轮时读答案并发回去。
func (s *Supervisor) OnSessionTurnEnd(sessionID string) {
	s.mu.Lock()
	pr, ok := s.replyFns[sessionID]
	if ok {
		delete(s.replyFns, sessionID)
	}
	s.mu.Unlock()
	if !ok {
		return
	}
	text, err := s.answerOf(sessionID, pr.since)
	if err != nil {
		if !errors.Is(err, history.ErrNoAnswer) && !errors.Is(err, history.ErrTranscriptNotFound) {
			s.log.Printf("机器人读取答案失败（%s）: %v", sessionID, err)
		}
		return
	}
	go s.sendReply(pr, text)
}

func (s *Supervisor) sendReply(pr pendingReply, text string) {
	a, ok := AdapterFor(pr.bot.Platform)
	if !ok {
		return
	}
	if r := []rune(text); len(r) > replyMax {
		text = string(r[:replyMax]) + "\n\n…（内容过长，已截断，完整回答见 Web 端）"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, err := a.Send(ctx, pr.bot, SendTarget{ChatID: pr.chatID, Kind: pr.kind, UserID: pr.userID}, text, pr.msgID); err != nil {
		s.log.Printf("机器人回复失败（%s）: %v", pr.bot.Label, err)
	}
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
	s.mu.Unlock()
	for _, b := range s.store.List() {
		if b.Enabled {
			s.startBot(b)
		}
	}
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
	s.mu.Unlock()
	for _, c := range cancels {
		c()
	}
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
	a, ok := AdapterFor(b.Platform)
	if !ok {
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
			err := a.Run(ctx, b, func(in Inbound) {
				in.BotID = b.ID
				s.handleInbound(b, in)
			}, func(state, lastErr string) {
				s.store.SetState(b.ID, state, lastErr)
			})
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
	if in.MsgID != "" && !s.store.MarkSeen(b.Platform+"|"+b.ID+"|"+in.MsgID, 24*time.Hour) {
		return
	}
	// 绑定只覆盖工作区：权限 / 模型 / 模式这些跟着机器人走，不给每个群单独配一遍。
	workspace := b.Defaults.Workspace
	convID := ""
	if owner, bind, ok := s.store.FindByChat(in.ChatID); ok && owner.ID == b.ID {
		if bind.Workspace != "" {
			workspace = bind.Workspace
		}
		convID = bind.ConversationID
	}
	if workspace == "" {
		// 机器人还没配默认工作区：**说清楚原因**，别让用户在群里干等。
		// 这条消息也不进待接入表——那不是「接哪个聊天」的问题，是配置没做完。
		s.log.Printf("机器人收到消息但没有默认工作区（%s），已忽略", b.Label)
		go s.sendError(b, in, errors.New("这个机器人还没配置默认工作区，请在 Web 端的 BOT 页补上"))
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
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
		Title:          firstNonEmpty(bindTitleFor(s.store, b.ID, in.ChatID), in.Title),
		Text:           in.Text,
	})
	if err != nil {
		s.log.Printf("机器人投递失败（%s）: %v", b.Label, err)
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
		s.store.SetBindingConversation(b.ID, in.ChatID, in.Kind, in.Title, bindWorkspace, res.ConversationID)
	}
	s.mu.Lock()
	// 同一会话同时只留最后一条：用户在群里连发两句时只回最后一条的答案，
	// 逐条对应反而像刷屏。
	s.replyFns[res.SessionID] = pendingReply{bot: b, chatID: in.ChatID, kind: in.Kind, userID: in.SenderID, msgID: in.MsgID, since: res.Since, at: time.Now()}
	s.mu.Unlock()
}

// bindTitleFor 取绑定里记的聊天名（可能为空）。
func bindTitleFor(store *Store, botID, chatID string) string {
	owner, bind, ok := store.FindByChat(chatID)
	if !ok || owner.ID != botID {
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
	_, _ = a.Send(ctx, b, SendTarget{ChatID: in.ChatID, Kind: in.Kind, UserID: in.SenderID}, "没能把这条消息投进对话："+err.Error(), in.MsgID)
}

// UseAnswerProvider 接上转录读取（装配层在网关里调）。
type AnswerProvider struct {
	// After 返回第 since 行之后**最近一轮**的 assistant 正文。
	After func(projectsDir, id string, since int) (string, error)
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
