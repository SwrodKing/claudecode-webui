// Package session 管理一条 claude 子进程会话的生命周期与消息流。
//
// 状态机：starting → ready ⇄ busy → closed
//   - starting：已 spawn，正在等 initialize 回包（CLI 在此之前不产出任何消息）。
//   - ready：握手完成，可以接收用户消息。
//   - busy：已发出一轮用户消息，尚未收到 result。
//   - closed：进程已退出或已被关闭。

package session

import (
	"encoding/json"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"ccweb/backend/internal/agent/protocol"
)

// 会话状态。
const (
	StateStarting = "starting"
	StateReady    = "ready"
	StateBusy     = "busy"
	StateClosed   = "closed"
)

// InitTimeout 是等待 initialize 回包的上限。测试可以调小。
var InitTimeout = 30 * time.Second

// ModeTimeout 是等待 set_permission_mode 回包的上限。CLI 是本机进程、回包立刻到，
// 给小一点的值没坏处；超时不能让界面一直停在「已切换」的错觉里。
var ModeTimeout = 10 * time.Second

// MCPAuthTimeout 是等待 mcp_authenticate 回包的上限。
//
// 比 ModeTimeout 宽松得多：这条请求要先把对方的授权服务器元数据拉下来（RFC 8414
// 的 well-known + 可选的一次动态客户端注册），跨公网、还可能被代理拖慢。实测
// notion / linear 各 1–3 秒，留 30 秒是给慢网络与冷启动的余量。
var MCPAuthTimeout = 30 * time.Second

// MCPReconnectTimeout 是等待 mcp_reconnect 的上限：它要真的去连那个服务。
var MCPReconnectTimeout = 30 * time.Second

// TurnHandoffWindow 是「result 之后多久之内再来 init 算同一批投递」的窗口。
//
// 回合进行中写进 stdin 的用户消息（插话）如果这轮已经收尾，CLI 会先发 result、
// 紧接着再发一条 system/init 把那条消息当成新的一轮跑。窗口取得足够大（正常是几十
// 毫秒），又不至于把「空闲很久之后模型自己起的一轮」也算进来。
var TurnHandoffWindow = 15 * time.Second

// defaultMaxLineBytes 是单行 NDJSON 的默认上限（工具结果可能很长）。
//
// **每个会话各自持有一份**（Session.maxLine），不是包级变量：包级可变量在
// `go test ./...` 下会被同包内的其他测试同时改写——一个测超长行的用例把它调成
// 64KB，另一个测「真故障要报错」的用例就按 64KB 去写 8MB 的行，对端早已关闭，
// 于是拿到 EPIPE 而不是预期的 error 事件（实测偶发失败约 1/5）。
const defaultMaxLineBytes = 8 << 20

// Session 是一条会话。
type Session struct {
	// ID 是**创建时**用的会话 id，之后不再改变（`/clear` 也不改它，见 CurrentID）。
	//
	// 它是 `--session-id` / `--resume` 传进去的那个值，也是外部按 id 找这条会话的键。
	// 事件的路由 id 用 CurrentID()：`/clear` 之后 CLI 会换 id，那时两者的差异才是
	// 事实，把它写回这个字段就是在跨 goroutine 改一个别人正在读的变量。
	ID        string
	Cwd       string
	CreatedAt time.Time

	tr   Transport
	emit func(Event)

	wmu sync.Mutex // 串行化对 stdin 的写
	// send 是写队列：读循环里要回控制响应（例如未实现的子类型回 unsupported），
	// 但写 stdin 可能被对端不读而阻塞 —— 在读循环里同步写会把「读 stdout」也一起卡死。
	// 所有写都投给 writer goroutine，读循环只做非阻塞入队。
	send    chan writeReq
	pmu     sync.Mutex
	pending map[string]*pendingCall

	closeOnce sync.Once
	done      chan struct{}
	// readLoopDone 在读循环退出时关闭；readLoopStarted 表示 readLoop 已启动。
	// Close 等它退出后再清挂起审批并广播 closed，保证 closed 是最后一条事件。
	readLoopDone    chan struct{}
	readLoopStarted atomic.Bool

	// promptMu 串行化 prompt() 的「置忙 / 插话标记 / 写 stdin」这一段：并发 prompt
	// 不能互相覆盖状态与插话标记，也保证「先置忙再写 stdin」对每条消息都成立。
	promptMu sync.Mutex

	// maxLine 是这条会话单行 NDJSON 的上限（默认 defaultMaxLineBytes）。
	// 挂在实例上而不是包级变量：测试要把它调小来验证超长行，包级的话会同包内
	// 其他测试互相干扰（见 defaultMaxLineBytes 的注释）。
	maxLine int64

	state atomic.Value // string
	// stateMu 让「读当前状态 → 判断 → 写新状态」成为一个原子动作（见 setState）。
	// 只保护状态迁移，不覆盖 emit：emit 会拿 emitMu，两把锁不能嵌套。
	stateMu sync.Mutex
	// stateEmitMu 串行化「状态迁移 + 状态事件广播」：只靠 stateMu 时，A 置 busy、
	// B 置 ready 后可能 B 先广播 ready、A 再广播 busy，订阅者看到的状态与内部相反。
	stateEmitMu sync.Mutex
	idle        atomic.Int64 // unix nano，最近一次活动时间

	// fresh 表示「这个进程是用 `--session-id` 新开的、CLI 那边还没有转录」。
	// 由 manager 在 create 时按 `resumeID == ""` 置位（见 MarkFresh），之后不再变。
	fresh atomic.Bool
	// prompted 表示「这条进程收到过用户消息」。首条消息写成功就置位，之后不再变。
	// 它与 fresh 一起构成「新对话」：见 IsBlank。
	prompted atomic.Bool

	initMu      sync.RWMutex
	initPayload json.RawMessage

	// mode 是 CLI 最近一次报上来的权限模式。界面「当前模式」以它为准：
	// 模型自己 ExitPlanMode、用户在别处切换、重连后进程换了默认模式，都只在这里体现。
	modeMu sync.RWMutex
	mode   string
	// modeReqMu 串行化 SetPermissionMode：并发切换不能互相清空/覆盖意图。
	modeReqMu sync.Mutex
	// requestedMode 是界面**上一次要求**的那一档（折算前的原值）。
	//
	// 为什么需要它：本项目的两个组合档位（仅查看 / 工作区内修改）发给 CLI 时被折算成
	// dontAsk / acceptEdits，CLI 回包里报的也是折算后的名字。若把回包原样当「当前模式」
	// 抛给前端，下拉会在切完之后从「仅查看」变成「不询问」——同一件事被拆成两个名字。
	// 判据是「报回来的原生值正好等于我要的那一档折算值」，这时报意图那一份；其余情况
	// （模型 ExitPlanMode、别处切换）仍然以 CLI 为准，那一份才算新事实。
	requestedMode string

	// cliSID 是 CLI 当前正在用的会话 id（`system/init` 的 session_id）。
	//
	// 它与 New 传进来的 ID 通常相同，但**`/clear` 之后会变成另一个**：CLI 会新开
	// 一份转录，后续轮次都写在那个 id 下。上层要拿它去迁移对话元数据，否则重开对话
	// 时 `--resume 旧 id` 会把用户刚刚清掉的上下文又读回来。
	//
	// 只由读循环写（handleLine），由 CLI sessionID() 读。
	cliMu  sync.RWMutex
	cliSID string

	// titleMu/title 是 CLI 最近报上来的会话名（`system/session_title_changed`）。
	// 只用来去重：CLI 会把同一个名字重复发好几遍，宿主应当把重复当作「没变化」。
	titleMu sync.Mutex
	title   string

	// seq 给「一次性的控制请求」发号：request_id 重复会让 pending 表互相覆盖
	// （set_permission_mode 尤其明显——用户可能在几秒内连点两下档位）。
	seq atomic.Uint64

	// permMu/perms 记录「已下发给前端、还没收到决定」的审批请求。
	// WS 重连时要把它们重放出去：不重放的话刷新页面就再也点不到那个审批，
	// 而 CLI 仍在 can_use_tool 上挂着（进程与内存一直占着）。
	//
	// resolved 记「这个 request_id 已经有过结论」的 id，**只用来挡住第二次回包**：
	// 审批是群发给所有设备的一条会话级事实，两台设备几乎同时点「允许」时都会走到
	// ReplyPermission，而 CLI 只认第一份 control_response。只靠 perms 判不出来
	// ——第一份回包已经把 perms 里那条摘掉了，第二份看起来和「从没挂起过」一样。
	// 用有界集合（见 noteResolvedPermission）避免它随会话寿命无限增长。
	permMu    sync.Mutex
	perms     map[string]json.RawMessage
	permOrder []string
	resolved  map[string]struct{}

	// resultAt 是最近一条 result 的到达时间（unix nano，0 表示还没有）。
	// 只用来判断「result 之后紧跟着的 init 是不是同一批投递」，见 TurnHandoffWindow。
	resultAt atomic.Int64

	// interjected 记录「上一次写 stdin 的是一条插话」，用来识别紧随其后的交棒 result。
	//
	// 插话没赶上当前回合时，CLI 会先把被打断的这一段收尾（发 result）、再开新一轮跑
	// 插话。那条 result 到达时，界面上的会话状态不该立刻回到 ready：前端据此画发送键、
	// 计时行、收起行，还会让待发送队列以为「这一轮完了」而把队首发出去。正常几十毫秒
	// 内就会来 system/init 把状态推回 busy，但那一帧已经够跳一下了。
	//
	// **用计数器而不是布尔**：设标记发生在写 stdin 的 goroutine，清标记在读循环，
	// 两者没有先后保证——普通 prompt 那条路径事后到达的 assistant 帧会把一条刚写下
	// 的插话标记清掉。现在记下写插话那一刻已经处理过的内容序号，result 到达时只要
	// 序号没变，就说明插话之后确实什么都没产出。
	interjectMu sync.Mutex
	interjected bool
	// contentSeq 是读循环已处理的内容帧计数（assistant / stream_event）。
	contentSeq uint64
	// interjectUUIDs 记「这次写 stdin 的插话候选项」：CLI 的回显帧带同一个 uuid 时
	// 就能确认它是插话。只有插话才登记（普通 prompt 不登记，回显时自然忽略）。
	//
	// 为什么要走「先登记、回显确认」而不是写完就认定：写失败会有回滚，而且 transcript
	// 才是权威——没有落进转录的插话不该被回放出来。回显是 CLI 自己的确认。
	interjectUUIDs map[string]struct{}
	// interjectSeq 是写插话那一刻的 contentSeq。
	interjectSeq uint64

	// taskMu/tasks 记录「还没结束的后台任务」的 task_id ↔ tool_use_id。
	// 前端从消息流现算任务列表，但 `task_id` 只出现在实时的 task_started 里：
	// 中途连上来的设备只有转录回放，拿不到它，界面上那些「进行中」的后台操作
	// 就没有 task_id 可以发 stop_task。所以后端按会话记一份，随 session.snapshot
	// 下发（与挂起的审批同一类「重连也要能继续操作」的状态）。
	taskMu sync.Mutex
	tasks  map[string]taskRef
	// taskOrder 保证下发顺序稳定（= 启动顺序），不依赖 map 遍历。
	taskOrder []string

	// busyMu/busy 记「CLI 在自己进程里干活、没在等上游」的状态（压缩中 / hook 在跑）。
	//
	// 为什么要记：「沉默多久算上游不响应」是前端的判断（TurnTimer），它只看「最后一条帧」。
	// 压缩期间 CLI 只发一条 `status: compacting` 就安静二十几秒，压缩途中刷新页面时
	// 前端连那条都拿不到——于是界面上照样报「上游没有响应」，而实际上 CLI 正在写摘要。
	// 随 session.snapshot 下发，重连的连接也能立刻渲染对的状态。
	busyMu sync.Mutex
	busy   protocol.LocalBusy

	// replayMu/replay 是**有界的事件重放缓冲**，只给断线重连补空缺用。
	//
	// WS 断开期间 CLI 不会停：assistant 正文、工具结果、回合结束的 result（本轮用量
	// 与耗时全在它上面）都照常产生，而 hub 只发给当前订阅者。前端重连后只拿到一份
	// session.snapshot（状态/审批/后台任务），消息流是空的——于是"断网期间跑完的那一轮"
	// 只在刷新页面（整份转录回放）之后才出现。这里把最近的事件留着，让网关能按
	// 前端记下的 seq 把空缺补回去（见 Replay）。
	// emitMu 把「分配序号」与「交给上层广播」合成一个原子动作。
	//
	// 只靠 replayMu 不够：那把锁只覆盖「编号 + 入缓冲」，出锁之后再 emit 时，
	// 并发的两条事件可能反过来到达订阅者（读循环 seq 11 先发、网关侧 seq 10 后发）。
	// 前端按到达顺序应用、按 seq 去重排序，顺序一乱消息流就错位。
	emitMu    sync.Mutex
	replayMu  sync.Mutex
	replay    []Event
	replaySeq uint64
	// replayBytes 是缓冲里 Data 的总字节数，用来给 replayMaxBytes 兜底。
	replayBytes int
	// epoch 标识「这条会话对象的身份」。前端把它和 seq 一起记着：进程被重启/回收后
	// 用同一个 UUID 重新 --resume，seq 会从头开始，光比 seq 会把一次"新进程的第 5 条"
	// 当成"老进程的第 5 条"补上去（内容完全对不上）。epoch 变了就整份重放转录。
	epoch string

	// promptEchoes 存最近几条提示词的 echo 载荷（见 prompt_echo.go）。
	// 网关直接 Hub 广播的 prompt.echo 不进事件重放缓冲；进程刚被拉起时前端还要等
	// conversation.state 推送才连 WS，广播可能早于订阅 —— 快照里带上它，迟连上来
	// 的订阅者也能补出用户气泡。
	promptEchoes promptEchoStore
}

// taskRef 是一个后台任务的标识与展示信息。
//
// 带 description / task_type 而不只是 id：中途连上来的设备拿不到 task_started，
// 只回 id 的话它那边只能显示一串 agent id，与一直在线的设备对不上。
type taskRef struct {
	TaskID    string `json:"task_id"`
	ToolUseID string `json:"tool_use_id,omitempty"`
	// Description 是 task_started 给的「这件事在做什么」。
	Description string `json:"description,omitempty"`
	// TaskType 区分 local_agent（子代理）/ local_bash（后台命令）/ mcp_task 等。
	TaskType string `json:"task_type,omitempty"`
	// SubagentType 只有子代理任务才有。
	SubagentType string `json:"subagent_type,omitempty"`
	// Background 对应 task_started 的 is_backgrounded。
	Background bool `json:"background,omitempty"`
	// Ambient 是「不算活动」的后台任务（观察者之类），界面不该列出来。
	Ambient bool `json:"ambient,omitempty"`
}

// New 构造一个尚未握手的会话。调用方随后必须调用 Handshake。
func New(id, cwd string, tr Transport, emit func(Event)) *Session {
	s := &Session{
		ID:           id,
		Cwd:          cwd,
		CreatedAt:    time.Now(),
		tr:           tr,
		emit:         emit,
		maxLine:      defaultMaxLineBytes,
		send:         make(chan writeReq, 64),
		pending:      make(map[string]*pendingCall),
		perms:        make(map[string]json.RawMessage),
		resolved:     make(map[string]struct{}),
		tasks:        make(map[string]taskRef),
		done:         make(chan struct{}),
		readLoopDone: make(chan struct{}),
		epoch:        newEpoch(),
		// 初值取我们启动/恢复用的那个 id（`--session-id` / `--resume` 传进去的）。
		//
		// **不能留空等第一个 system/init 来填**：那样第一个 init 会走「首次记录、
		// 不算变」的分支，而 `/clear` 之后紧跟的那条 init 恰恰可能就是它——新会话
		// 第一次进 handleLine 时就已经换了 id，`session.replaced` 永远发不出去
		// （实测踩过：链路全对，就是不触发）。
		cliSID: id,
	}
	s.state.Store(StateStarting)
	s.idle.Store(time.Now().UnixNano())
	go s.writeLoop()
	return s
}

// Start 启动读循环并完成 initialize 握手。
func (s *Session) Start() error {
	s.readLoopStarted.Store(true)
	go s.readLoop()

	resp, err := s.request(protocol.Initialize(""), protocol.InitializeRequestID, InitTimeout)
	if err != nil {
		s.Close()
		return fmt.Errorf("session: initialize 失败: %w", err)
	}
	// subtype=error 时载荷是空的。不认这个分支，握手失败会被当成成功：
	// 会话进入假 ready，用户发消息后 CLI 一个字节都不回，也永远没有 result。
	if resp.subtype == "error" || len(resp.payload) == 0 {
		s.Close()
		reason := resp.errText
		if reason == "" {
			reason = "CLI 没有返回 initialize 载荷"
		}
		return fmt.Errorf("session: initialize 被 claude 拒绝: %s", reason)
	}
	s.initMu.Lock()
	s.initPayload = resp.payload
	s.initMu.Unlock()
	if mode := protocol.InitPermissionMode(resp.payload); mode != "" {
		// 与 handleLine 的 system 分支同一条折算：组合档位（readOnly / workspaceEdit）
		// 启动时 CLI 报的是原生值，这里不折的话首个 system/init 之前快照与界面都是错的。
		s.setMode(s.resolveReportedMode(mode))
	}

	s.setState(StateReady)
	s.emitData(KindSessionReady, map[string]any{
		"id":      s.CurrentID(),
		"cwd":     s.Cwd,
		"init":    json.RawMessage(resp.payload),
		"mode":    s.Mode(),
		"version": protocolVersion(resp.payload),
	})
	return nil
}

// protocolVersion 从 initialize 回包里取 claude_code_version，取不到返回空。
func protocolVersion(resp json.RawMessage) string {
	var v struct {
		Version string `json:"claude_code_version"`
	}
	_ = json.Unmarshal(resp, &v)
	return v.Version
}

// InitPayload 返回 initialize 回包原文。
func (s *Session) InitPayload() json.RawMessage {
	s.initMu.RLock()
	defer s.initMu.RUnlock()
	return s.initPayload
}

// State 返回当前状态。
func (s *Session) State() string {
	if v, ok := s.state.Load().(string); ok {
		return v
	}
	return StateClosed
}

// LastActive 返回最近一次活动时间。
func (s *Session) LastActive() time.Time {
	return time.Unix(0, s.idle.Load())
}

// MarkFresh 标记这条会话是用 `--session-id` 新开的（CLI 那边还没有转录）。
//
// 只由 manager 在启动参数里没有 `--resume` 时调用一次。
func (s *Session) MarkFresh() { s.fresh.Store(true) }

// IsBlank 表示「新建之后还没发过第一条消息的对话」。
//
// 两个条件都要：进程是 `--session-id` 新开的（fresh）、且我们还没往 stdin 写过
// 任何用户消息（prompted）。`--resume` 起来的会话即使这一程还没收到新消息，也
// 早就带着一整段历史，重开确实接得上——所以不能只看 prompted。
func (s *Session) IsBlank() bool { return s.fresh.Load() && !s.prompted.Load() }

// blankIdleGrace 是「新对话」在**没人看着**时的额外宽限。
//
// 空对话有「不该回收」的硬理由（见 Reclaimable），但那个理由只在有人看着它时成立。
// 直接关标签页 / 浏览器崩掉 / 断网都不会走 `DELETE /api/session`，留下的空壳是一条
// 既没有转录、也没有上下文、还没有任何管理入口的行（见 frontend 的 blank 行），
// 却一直占着「常驻会话数」的一个槽位（`manager.createWith` 到上限就回 409）。
// 攒满之后用户既新建不了对话、也没有地方关掉它们——比回收掉更糟。
//
// 所以宽限按**小时**算而不是按 idle 阈值：手机锁屏、切后台、断网一会儿再回来的
// 人不该看到一页死的（他马上要打字的就是那一页），而真正被丢弃的空壳照常被收掉。
// 取值比 idle 阈值的上限（60 分钟）大一倍，保证「按最大阈值也没等到回收」的情形。
const blankIdleGrace = 2 * time.Hour

// Reclaimable 判断这条会话现在能不能被空闲回收。
//
// 前提是 ready（busy / starting 一律不动）且确实闲置够了。之后分两种：
//
//   - **普通对话**：闲置超过 timeout 就收。它带着转录，重开用 `--resume` 接得上，
//     收掉只是下次打开要等一次冷启动。
//   - **新对话**（`IsBlank`，见上）：在 CLI 那边没有转录也没有上下文，「下次打开
//     重新接上」对它根本不成立——收掉之后用户回到那一页只会看到「连接已关闭」。
//     所以**有人看着就永不回收**（watched），没人看时给一段 blankIdleGrace 的宽限：
//     页面掉线（锁屏 / 切后台 / 断网）回来的用户仍然接得上，而关掉标签页留下的
//     空壳不会永远占着常驻槽位。
func (s *Session) Reclaimable(now time.Time, timeout time.Duration, watched bool) bool {
	if timeout <= 0 {
		return false
	}
	if s.State() != StateReady {
		return false
	}
	if s.IsBlank() {
		if watched {
			return false
		}
		return s.LastActive().Before(now.Add(-blankIdleGrace))
	}
	return s.LastActive().Before(now.Add(-timeout))
}

// setMode 记录 CLI 报上来的权限模式。
func (s *Session) setMode(mode string) {
	s.modeMu.Lock()
	s.mode = mode
	s.modeMu.Unlock()
}

// Mode 返回 CLI 最近一次报上来的权限模式；还没拿到时为空。
func (s *Session) Mode() string {
	s.modeMu.RLock()
	defer s.modeMu.RUnlock()
	return s.mode
}

// CLISessionID 返回 CLI 当前实际在用的会话 id（最近一条 `system/init` 的 session_id）。
//
// 正常情况下等于 s.ID；**`/clear` 之后会变成另一个**（CLI 新开一份转录）。
// 还没收到任何 init 时回退到 s.ID，调用方不用判空。
func (s *Session) CLISessionID() string {
	s.cliMu.RLock()
	defer s.cliMu.RUnlock()
	if s.cliSID != "" {
		return s.cliSID
	}
	return s.ID
}

// CurrentID 是**这条会话此刻该用哪个 id 对外**：换过就是新 id，没换就是 s.ID。
//
// 事件路由（hub 的 topic）、快照里的 `id`、`closed` 载荷都走它。`/clear` 之后
// CLI 换了 id，界面与订阅都已经跟到新 id 上，事件再按旧 id 发就没人收得到。
func (s *Session) CurrentID() string { return s.CLISessionID() }

// noteCLISession 记下 CLI 报上来的 session_id；**真的变了才返回 changed=true**，
// 同时把**更新前**的 id 作为 prev 带出来。
//
// 首次记录（空 → 值）**不算变**：那是会话正常启动时的第一个 init。之后每次 init
// 都带 session_id（每个回合都有一条），与已记下的相同就是正常一轮；不同才是
// `/clear` 那种「CLI 换了会话」。
//
// prev 必须在同一把锁里取：拿 s.ID 或事后再读 CLISessionID() 都会漏掉「连续换两次」
// 的中间那个 id——第一次已经把它覆盖掉了。
func (s *Session) noteCLISession(id string) (changed bool, prev string) {
	if id == "" {
		return false, ""
	}
	s.cliMu.Lock()
	defer s.cliMu.Unlock()
	if s.cliSID == id {
		return false, ""
	}
	prev = s.cliSID
	s.cliSID = id
	// 空 → 值 是正常启动的第一个 init，不是「换了会话」。
	return prev != "", prev
}

// noteTitle 记下 CLI 报上来的会话名；**真的变了才返回 true**。
//
// CLI 会重复发同一个名字（它自己的注释要求宿主把重复当「没变化」），第一次拿到
// 也照常算「变了」——那是这条会话的第一个名字，上层需要它。
func (s *Session) noteTitle(title string) bool {
	if title == "" {
		return false
	}
	s.titleMu.Lock()
	defer s.titleMu.Unlock()
	if s.title == title {
		return false
	}
	s.title = title
	return true
}

// justFinishedTurn 表示最近一条 result 还在 TurnHandoffWindow 之内。
func (s *Session) justFinishedTurn() bool {
	at := s.resultAt.Load()
	if at == 0 {
		return false
	}
	return time.Since(time.Unix(0, at)) <= TurnHandoffWindow
}

// stateMu 串行化状态迁移：`setState` 的「读当前值 → 判断 → 写新值」必须是一个原子动作。
//
// 没有它时有一条能复现的交错：prompt() 在写 stdin 成功后调 setState(busy)，而同一瞬间
// Close() 已经把它置成 closed。两边各自读到的旧值都不是对方刚写下的那个，于是
// **closed 被覆盖回 busy**。busy 那一支不自愈：Reclaimable 要求 StateReady，busy 永远
// 不会被空闲回收；infoByID 只把 closed 当死，`Resume` 会返回这个死壳、不再重新 spawn。
// 结果是界面上那颗转圈环一直转、发消息永远写不进去，只有重启进程才能恢复。
func (s *Session) setState(st string) {
	// 迁移与广播一起串行化，避免并发迁移的广播顺序与状态相反。
	s.stateEmitMu.Lock()
	defer s.stateEmitMu.Unlock()

	s.stateMu.Lock()
	cur := s.State()
	// **closed 是终态**：进程已经没了，任何迟到的迁移（写 stdin 的成功回执、读循环里
	// 的半条消息、收尾的 result）都不该把它复活。
	if cur == st || cur == StateClosed {
		s.stateMu.Unlock()
		return
	}
	s.state.Store(st)
	s.stateMu.Unlock()
	s.emitData(KindSessionState, map[string]any{"id": s.CurrentID(), "state": st})
}

// Close 关闭会话（幂等）。
func (s *Session) Close() error {
	s.closeOnce.Do(func() {
		close(s.done)
		s.setState(StateClosed)
		_ = s.tr.Close()
		// 等读循环退出再清审批并广播 closed：否则 Scanner 缓冲里剩下的行还会继续
		// 产出事件，甚至把刚清空的挂起审批重新写回去。上限 2 秒避免回调卡住拖死关闭。
		if s.readLoopStarted.Load() {
			select {
			case <-s.readLoopDone:
			case <-time.After(2 * time.Second):
			}
		}
		s.pmu.Lock()
		for k, call := range s.pending {
			close(call.done)
			delete(s.pending, k)
		}
		s.pmu.Unlock()
		s.permMu.Lock()
		s.perms = make(map[string]json.RawMessage)
		s.permOrder = nil
		s.permMu.Unlock()
		s.emitData(KindClosed, map[string]any{"id": s.CurrentID()})
	})
	return nil
}

// Done 在会话关闭时关闭。
func (s *Session) Done() <-chan struct{} { return s.done }

// lineLimit 返回这条会话的单行上限；未设置时回落到默认值。
func (s *Session) lineLimit() int64 {
	if s.maxLine > 0 {
		return s.maxLine
	}
	return defaultMaxLineBytes
}

// SetLineLimit 调小单行上限（只给测试用：生产上一直用默认值）。
//
// 必须在 Start 之前调用——readLoop 一启动就把这个值读进 Scanner 了。
func (s *Session) SetLineLimit(n int64) {
	if n > 0 {
		s.maxLine = n
	}
}
