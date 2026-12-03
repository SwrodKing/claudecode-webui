// Package session 管理一条 claude 子进程会话的生命周期与消息流。
//
// 状态机：starting → ready ⇄ busy → closed
//   - starting：已 spawn，正在等 initialize 回包（CLI 在此之前不产出任何消息）。
//   - ready：握手完成，可以接收用户消息。
//   - busy：已发出一轮用户消息，尚未收到 result。
//   - closed：进程已退出或已被关闭。
package session

import (
	"bufio"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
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
// notion / linear / 钉钉各 1–3 秒，留 30 秒是给慢网络与冷启动的余量。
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

// Transport 是与会话后端通信的双工通道。
// 真实实现是子进程管道，测试用 net.Pipe 即可，无需真的拉起 claude。
type Transport interface {
	io.Reader
	io.Writer
	io.Closer
}

// Event 是会话向上层抛出的事件。
//
// Seq 是这条事件在**本会话**里的单调序号，供断线重连补发使用（见 Replay）：
// 前端记住处理过的最大 Seq，重连时带上它，后端把这段空缺按原顺序补回去。
// 只有会话自己产生的事件有 Seq；网关直发的错误回包之类不需要。
type Event struct {
	Kind string          `json:"kind"`
	Data json.RawMessage `json:"data"`
	Seq  uint64          `json:"seq,omitempty"`
	// Topic 是**这条事件该投给哪个会话 topic**；空表示由上层按 CurrentID() 决定。
	//
	// 目前只有 `session.replaced` 会自己指定：它正是「id 要换了」的通知本身，
	// 而收到它的那一刻订阅者还都在**旧** topic 上（搬订阅是上层处理完这条之后的
	// 事）。按新 id 发就没人收得到，前端永远不知道该换，界面停在旧 id 上、
	// 后续事件一条也收不到——症状是「/clear 之后会话像冻结了」。
	Topic string `json:"-"`
}

// 事件重放缓冲的下限。
//
// 断线期间 CLI 照样在跑，一轮长任务能产出上百条事件（流式增量、工具调用与结果）。
// 缓冲只回答一个问题：「刚才断的那一小会儿漏了什么」。超出上限就说明缺得太多，
// 由调用方退回整份转录回放（Replay 返回 ok=false）——宁可重画一遍，也不要给出
// 一段中间有空缺的消息流。
//
// 变量而非常量：测试要把它调小来验证淘汰行为。
var (
	replayMaxEvents = 4096
	replayMaxBytes  = 4 << 20
)

// 事件类型。
const (
	KindSessionReady = "session.ready"
	KindSessionState = "session.state"
	KindCLI          = "cli"
	KindPermission   = "permission"
	// KindPermissionResolved 通知所有观察该会话的连接：这条审批已经有结论了。
	// 审批是**会话级**事实而不是浏览器本地状态——同一时刻可能有好几台设备/
	// 好几个标签页都收到了同一个 can_use_tool，其中一台批准之后，CLI 只会
	// 继续往下跑，不会再发任何东西暗示「这条已经处理完」，所以必须由后端广播。
	KindPermissionResolved = "permission.resolved"
	// KindSessionReplaced 表示 CLI 换了会话 id（`/clear` 之后它会新开一份转录，
	// 之后的轮次都写在新 id 下）。
	//
	// 上层必须据此把对话元数据迁到新 id：否则重开对话时按旧 id `--resume`，
	// 用户会拿回**自己刚刚清掉**的上下文。`data` 是 `{from, to}`。
	KindSessionReplaced = "session.replaced"
	// KindSessionTitle 表示 CLI 报上来了一个新的会话名
	// （`system/session_title_changed`）。
	//
	// 它是**别处改的名字**：终端里的 `/rename`、IDE 插件、`--name`，或者别的客户端
	// 发的 rename_session。自动 AI 标题不在这条流上（见 protocol.SessionTitleOf）。
	// `data` 是 `{title, session_id}`。
	//
	// 上层要把它并进 conversations.json：那边没有这条链路的话，在终端里改过的名字
	// 到这边看不见、下一次重命名还会被这边的旧标题盖回去。
	KindSessionTitle = "session.title"
	KindError        = "error"
	KindClosed       = "closed"
	// KindInterjection 标记 CLI 回显了一条**我们写过**的消息，且那条是插话。
	//
	// 转录回放没法从 jsonl 判断插话（实测 2.1.330：`priority=now` 的消息与排队投递
	// 的消息在转录里字段完全相同，连 `queue-operation` 与 `turnPosition` 都一样）。
	// 所以这个事实只能在写 stdin 的那一刻、靠 `--replay-user-messages` 的回显拿到。
	// `data` 是 `{uuid}`——uuid 与转录里那条 user 行的 `uuid` 是同一个值（实测），
	// 上层据此落到 `<session>/interjections.jsonl`，回放时再取回。
	// 前端不认识这个 kind（落到 applyEvent 的 default 分支忽略），它只给装配层用。
	KindInterjection = "session.interjection"
)

// writeReq 是一条待写入 stdin 的行；ack 非空时调用方等待写入结果。
type writeReq struct {
	line []byte
	ack  chan error
}

// pendingCall 是一次等待回包的控制请求。
//
// ch 只由读循环写、由 request 读，**永远不被 close**；done 只由 Close 关闭。
// 曾经在 Close 里 close(ch)，而读循环是「从 map 取出 ch 后就放手发送」，
// 两者交错会 panic（send on closed channel），panic 发生在读循环 goroutine 里
// 没有 recover，整个 ccweb 进程会跟着退出。现在关闭方只关 done，发送方 select 它。
type pendingCall struct {
	ch   chan controlResponse
	done chan struct{}
}

// controlResponse 是一条控制回包。subtype 必须一起带上：
// CLI 拒绝请求时回 subtype=error 且载荷为空，只看载荷会把失败当成功。
type controlResponse struct {
	payload json.RawMessage
	subtype string
	errText string
}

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

	// maxLine 是这条会话单行 NDJSON 的上限（默认 defaultMaxLineBytes）。
	// 挂在实例上而不是包级变量：测试要把它调小来验证超长行，包级的话会同包内
	// 其他测试互相干扰（见 defaultMaxLineBytes 的注释）。
	maxLine int64

	state atomic.Value // string
	// stateMu 让「读当前状态 → 判断 → 写新状态」成为一个原子动作（见 setState）。
	// 只保护状态迁移，不覆盖 emit：emit 会拿 emitMu，两把锁不能嵌套。
	stateMu sync.Mutex
	idle    atomic.Int64 // unix nano，最近一次活动时间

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
		ID:        id,
		Cwd:       cwd,
		CreatedAt: time.Now(),
		tr:        tr,
		emit:      emit,
		maxLine:   defaultMaxLineBytes,
		send:      make(chan writeReq, 64),
		pending:   make(map[string]*pendingCall),
		perms:     make(map[string]json.RawMessage),
		resolved:  make(map[string]struct{}),
		tasks:     make(map[string]taskRef),
		done:      make(chan struct{}),
		epoch:     newEpoch(),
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
		s.setMode(mode)
	}

	s.setState(StateReady)
	s.emitData(KindSessionReady, map[string]any{
		"id":      s.CurrentID(),
		"cwd":     s.Cwd,
		"init":    json.RawMessage(resp.payload),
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

// Prompt 发送一条用户文本消息。
func (s *Session) Prompt(text string) error {
	return s.PromptWithAttachments(text, nil)
}

// PromptWithAttachments 发送文本 + 文件/图片（图片走原生 image block）。
//
// 帧带 origin:{kind:"human"}：这条消息是用户亲手打的，CLI 需要它来正确归属
// （缺了 origin 会被当成未标明来源，依赖「人类提示词」的检查不认）。
func (s *Session) PromptWithAttachments(text string, attachments []protocol.Attachment) error {
	return s.prompt(text, attachments, protocol.PromptOptions{Human: true})
}

// PromptInterject 在回合进行中写入一条「插话」。
//
// priority=now + origin=human（CLI ≥ 2.1.286）：能后台化的工具（shell 命令、
// 子代理、MCP 调用，2.1.287 起还有 WebFetch/WebSearch）被挪到后台，消息**并入
// 当前回合**立刻被读到；挪不动（例如正在写正文或某个不能后台的工具）时 CLI 会
// 中断这一轮，把消息放到下一轮。只写 user 帧、不带这两个字段的话，CLI 只能按
// 默认的 next 处理：本轮收尾后才轮得到，看起来就跟排队一样。
func (s *Session) PromptInterject(text string, attachments []protocol.Attachment) error {
	return s.prompt(text, attachments, protocol.PromptOptions{Priority: "now", Human: true})
}

func (s *Session) prompt(text string, attachments []protocol.Attachment, opt protocol.PromptOptions) error {
	if s.State() == StateClosed {
		return errors.New("session: 会话已关闭")
	}
	if text == "" && len(attachments) == 0 {
		return errors.New("session: 消息不能为空")
	}
	// 每条用户消息都带一个宿主生成的 uuid：CLI 会把它原样写进转录、并在回显帧里带回来
	// （实测 2.1.330）。普通 prompt 也带，是为了让「回显」这条路对两种消息形状一致；
	// 只有插话会登记进 interjectUUIDs。
	if opt.ClientUUID == "" {
		opt.ClientUUID = newUUIDv4()
	}
	if opt.Priority == "now" {
		s.interjectMu.Lock()
		if s.interjectUUIDs == nil {
			s.interjectUUIDs = make(map[string]struct{}, 4)
		}
		s.interjectUUIDs[opt.ClientUUID] = struct{}{}
		s.interjectMu.Unlock()
	}
	if err := s.writeLine(protocol.UserMessageWith(text, attachments, opt)); err != nil {
		// 写失败＝这条消息没发出去，登记也一并撤掉（否则回显永远不会来，表会一直涨）。
		s.forgetInterject(opt.ClientUUID)
		return err
	}
	// 首条消息一发出，这条进程就不再是「新对话」：空闲回收从这一刻起适用
	// （见 IsBlank / Reclaimable）。写在写成功之后：写失败等于这条消息没发出去。
	s.prompted.Store(true)
	// 插话之后紧跟的 result 是交棒（CLI 把它留到下一轮），不该把状态标回 ready。
	//
	// **只有插话才动这个标记**：普通 prompt 也在这里无条件赋值的话，用户「插一句、
	// 紧接着又发一条」就会把刚写下的标记清成 false，随后 CLI 为插话发的那条交棒
	// result 被当成真结束——界面先闪一下「已完成」再被新一轮推翻（正是这个标记要
	// 解决的现象）。普通 prompt 不写标记，也就不该清它。
	if opt.Priority == "now" {
		s.interjectMu.Lock()
		s.interjected = true
		s.interjectSeq = s.contentSeq
		s.interjectMu.Unlock()
	}
	s.setState(StateBusy)
	return nil
}

// takeInterjected 取出「刚写过一条插话、且之后还没产出任何内容」的判定结果。
//
// 调用方是 result 分支：只有紧跟在插话之后、且插话之后还没产出内容的那条 result 才算
// 交棒。判完就地清掉——同一个标记不能被后面第二条 result 再认一次。
func (s *Session) takeInterjected() bool {
	s.interjectMu.Lock()
	defer s.interjectMu.Unlock()
	was := s.interjected && s.contentSeq == s.interjectSeq
	s.interjected = false
	return was
}

// noteContent 记录「读循环又处理了一条内容帧」（assistant / stream_event）。
//
// 插话之后只要产出了内容，就说明这一轮又跑起来了（CLI 把它并进了当前回合）：那时
// 标记必须失效，否则这一轮真正的 result 会被误判成交棒，收起行永远不出现。
func (s *Session) noteContent() {
	s.interjectMu.Lock()
	s.contentSeq += 1
	s.interjectMu.Unlock()
}

// Interrupt 中断当前回合。
//
// 这一轮的审批随回合一起作废：CLI 已经不再需要它们，留着只会让人点到一条失效回包。
// 单设备上界面是本地清掉的，但别的设备看不到这个动作——所以清完还要广播
// permission.resolved，否则那台设备上的卡片永远挂着。
func (s *Session) Interrupt() error {
	err := s.writeLine(protocol.ControlRequest("ccweb-interrupt", protocol.SubtypeInterrupt))
	if err == nil {
		s.clearPermissions()
	}
	return err
}

// SetModel 切换模型。
func (s *Session) SetModel(model string) error {
	if model == "" {
		return errors.New("session: model 为空")
	}
	return s.writeLine(protocol.SetModel("ccweb-model", model))
}

// StopTask 停止一个后台任务（子代理、后台命令）。
//
// 不等回包：停止是单向意图，CLI 会再发 task_notification 告诉我们结果；
// 等回包会让 HTTP 请求挂在这里。
func (s *Session) StopTask(taskID string) error {
	if taskID == "" {
		return errors.New("session: task_id 为空")
	}
	return s.writeLine(protocol.StopTask("ccweb-stop-"+taskID, taskID))
}

// BackgroundTasks 把前台任务转到后台；toolUseID 为空表示全部前台任务。
func (s *Session) BackgroundTasks(toolUseID string) error {
	return s.writeLine(protocol.BackgroundTasks("ccweb-bg-"+toolUseID, toolUseID))
}

// MCPAuth 是一次 MCP 授权请求的结果。
type MCPAuth struct {
	// AuthURL 是要交给浏览器打开的授权页；空表示 CLI 没给出可用的 URL。
	AuthURL string `json:"auth_url"`
	// CallbackPort 非零表示 CLI 自己监听了本机这个端口等回调（我们没给 redirectUri）。
	// NAS 上这条基本用不了：localhost 指的是 NAS，浏览器在另一台机器。
	CallbackPort int `json:"callback_port,omitempty"`
	// RedirectScheme 是 CLI 对回调地址的分类：custom / localhost 之类，只用于展示。
	RedirectScheme string `json:"redirect_scheme,omitempty"`
	// State 是 CLI 生成的防伪串，回调时会原样回来。网关按它找回「这次授权属于哪条
	// 会话」，所以回调页不必依赖发起方的浏览器（授权常常在手机上完成）。
	State string `json:"state,omitempty"`
}

// MCPAuthenticate 发起一次远程 MCP 的 OAuth 授权，返回浏览器要打开的地址。
//
// redirectURI 由调用方给（网关按本次请求的通道算出来，见 gateway.mcpCallbackURL）：
// 只有走我们自己的 SPA 回调页，才能既在 unix 通道（baseurl 前缀）又在 TCP 通道
// （根路径）下工作。**不给 redirectURI 时 CLI 会自己监听 localhost**，那条路在
// NAS 部署下收不到回调——浏览器根本不在 NAS 上。
//
// 回包必须等：拿到 authURL 才算这次授权真的开始了；等不到就说明 CLI 连授权服务器
// 都握不上手，界面要立刻看到原因，而不是转半天圈。
func (s *Session) MCPAuthenticate(serverName, redirectURI string) (MCPAuth, error) {
	if serverName == "" {
		return MCPAuth{}, errors.New("session: serverName 为空")
	}
	id := s.nextControlID("mcpauth")
	resp, err := s.request(protocol.MCPAuthenticate(id, serverName, redirectURI), id, MCPAuthTimeout)
	if err != nil {
		return MCPAuth{}, err
	}
	if resp.subtype == "error" || resp.errText != "" {
		return MCPAuth{}, fmt.Errorf("session: 发起 MCP 授权失败: %s", mcpErrorText(resp))
	}
	var payload struct {
		AuthURL        string `json:"authUrl"`
		CallbackPort   int    `json:"callbackPort"`
		RedirectScheme string `json:"redirectScheme"`
		State          string `json:"state"`
	}
	if len(resp.payload) > 0 {
		_ = json.Unmarshal(resp.payload, &payload)
	}
	if payload.AuthURL == "" {
		return MCPAuth{}, errors.New("session: claude 没有返回授权地址")
	}
	return MCPAuth{
		AuthURL:        payload.AuthURL,
		CallbackPort:   payload.CallbackPort,
		RedirectScheme: payload.RedirectScheme,
		State:          payload.State,
	}, nil
}

// MCPSubmitOAuthCallback 把浏览器回调地址（含 code 与 state）交给 CLI 换 token。
//
// state 由 CLI 自己校验（实测传错 state 时它回 "belongs to a different sign-in
// attempt"），所以这里原样转发，不解读、也不缓存。
func (s *Session) MCPSubmitOAuthCallback(serverName, callbackURL string) error {
	if serverName == "" || callbackURL == "" {
		return errors.New("session: serverName / callbackUrl 为空")
	}
	id := s.nextControlID("mcpcb")
	resp, err := s.request(protocol.MCPCallbackURL(id, serverName, callbackURL), id, MCPAuthTimeout)
	if err != nil {
		return err
	}
	if resp.subtype == "error" || resp.errText != "" {
		return fmt.Errorf("session: 提交 MCP 回调失败: %s", mcpErrorText(resp))
	}
	return nil
}

// MCPClearAuth 清除某个服务的授权（登出）。
func (s *Session) MCPClearAuth(serverName string) error {
	if serverName == "" {
		return errors.New("session: serverName 为空")
	}
	id := s.nextControlID("mcplogout")
	resp, err := s.request(protocol.MCPClearAuth(id, serverName), id, ModeTimeout)
	if err != nil {
		return err
	}
	if resp.subtype == "error" || resp.errText != "" {
		return fmt.Errorf("session: 清除 MCP 授权失败: %s", mcpErrorText(resp))
	}
	return nil
}

// MCPReconnect 让 CLI 重新连接一个 MCP 服务。
//
// 授权成功之后必须调它，否则状态仍是 needs-auth（状态是连接时算的，不会因为
// 拿到了新 token 就自己重连）。
func (s *Session) MCPReconnect(serverName string) error {
	if serverName == "" {
		return errors.New("session: serverName 为空")
	}
	id := s.nextControlID("mcpreconnect")
	resp, err := s.request(protocol.MCPReconnect(id, serverName), id, MCPReconnectTimeout)
	if err != nil {
		return err
	}
	if resp.subtype == "error" || resp.errText != "" {
		return fmt.Errorf("session: 重连 MCP 服务失败: %s", mcpErrorText(resp))
	}
	return nil
}

// MCPStatus 查这个会话里各 MCP 服务的连接状态。
//
// 返回的是 CLI 视角的权威答案（status 字段：connected / needs-auth / failed /
// pending），比设置页自己 POST 一帧 initialize 的探测准得多——那只能回答「地址
// 通不通」，回答不了「授权过没有」。
func (s *Session) MCPStatus() ([]MCPStatusEntry, error) {
	id := s.nextControlID("mcpstatus")
	resp, err := s.request(protocol.MCPStatus(id), id, MCPAuthTimeout)
	if err != nil {
		return nil, err
	}
	if resp.subtype == "error" || resp.errText != "" {
		return nil, fmt.Errorf("session: 查询 MCP 状态失败: %s", mcpErrorText(resp))
	}
	var payload struct {
		MCPServers []MCPStatusEntry `json:"mcpServers"`
	}
	if len(resp.payload) > 0 {
		if err := json.Unmarshal(resp.payload, &payload); err != nil {
			return nil, fmt.Errorf("session: 解析 MCP 状态失败: %w", err)
		}
	}
	return payload.MCPServers, nil
}

// MCPStatusEntry 是 mcp_status 返回的一条。
//
// 只保留界面上要用的字段：name / status / error / serverInfo / tools。
// status 的取值见 MCPStatusConnected 那几个常量。
type MCPStatusEntry struct {
	Name       string            `json:"name"`
	Status     string            `json:"status"`
	Error      string            `json:"error,omitempty"`
	Scope      string            `json:"scope,omitempty"`
	Source     string            `json:"source,omitempty"`
	ServerInfo map[string]string `json:"serverInfo,omitempty"`
	Tools      []struct {
		Name string `json:"name"`
	} `json:"tools,omitempty"`
}

// status 取值（CLI 侧的原话，2.1.333 实测）。
const (
	MCPStatusConnected = "connected"
	MCPStatusNeedsAuth = "needs-auth"
	MCPStatusFailed    = "failed"
	MCPStatusPending   = "pending"
)

// mcpErrorText 取回包里的原因，兜底给一句人话（空原因是排查时最没用的东西）。
func mcpErrorText(resp controlResponse) string {
	if resp.errText != "" {
		return resp.errText
	}
	return "claude 没有说明原因"
}

// 本项目的两个新增档位名（与 manager 的 ModeWorkspaceEdit / ModeReadOnly 同名）。
//
// 它们不是 claude 的权限模式，而是「沙箱 + 某个原生模式」的组合，由宿主拼出来。
// 这里再列一遍是为了让 session 层能独立折算——它是最贴近 CLI 的一层，**任何**
// 发往 CLI 的 mode 都必须经过 ClaudePermissionMode，漏一条路径就会得到一个
// `Cannot set permission mode: must be one of …`（用户截图复现过）。
const (
	modeWorkspaceEdit = "workspaceEdit"
	modeReadOnly      = "readOnly"
)

// ClaudePermissionMode 把本项目档位折算成 CLI 认识的值。
//
// 启动时（manager.createWith）与运行中切换（SetPermissionMode）两条路径都要走它：
// 前一版只在启动时折算，于是下拉里一选「仅查看」就报错——界面上的档位与 CLI 的
// 取值是两层东西，中间必须有一处统一翻译。
func ClaudePermissionMode(mode string) string {
	switch mode {
	case modeWorkspaceEdit:
		return "acceptEdits"
	case modeReadOnly:
		return "dontAsk"
	}
	return mode
}

// noteRequestedMode 记下界面要求的档位（折算前的原值）。空串表示「不记得」。
func (s *Session) noteRequestedMode(mode string) {
	s.modeMu.Lock()
	s.requestedMode = mode
	s.modeMu.Unlock()
}

// resolveReportedMode 把 CLI 报回来的原生模式折回界面上的档位。
//
// 只在「报回来的值正好是上一次请求的折算结果」时才折回：那说明这就是宿主自己
// 发起的切换，界面该继续显示它选的那一档。其它来源（模型 ExitPlanMode、远端切换）
// 报的是真事实，原样返回。
func (s *Session) resolveReportedMode(reported string) string {
	s.modeMu.RLock()
	want := s.requestedMode
	s.modeMu.RUnlock()
	if want != "" && ClaudePermissionMode(want) == reported && want != reported {
		return want
	}
	return reported
}

// SetPermissionMode 切换权限模式。
//
// claude 支持**会话进行中**切换（控制协议 set_permission_mode）：实测 2.1.325
// 在接受请求后立刻回 success，并发一条 system/status 带上新的 permissionMode；
// 已经发出、正在跑的那一轮不受影响，之后的工具判定与下一次请求按新模式走。
//
// 回包必须等：取值非法时 CLI 只在回包里说明原因（"must be one of ..."），
// 丢掉回包就等于让界面永远显示「切成功了」。
//
// **本项目的组合档位在这里折算**：`workspaceEdit` / `readOnly` 是宿主拼出来的，
// CLI 一个都不认识（它只接受 acceptEdits / auto / bypassPermissions / default /
// dontAsk / plan）。折算后仍然是组合语义——沙箱配置在进程启动时已经定死，
// 切换只改「Write/Edit 这类工具按哪一档判」，这正是两档在运行期唯一可变的那一半。
func (s *Session) SetPermissionMode(mode string) error {
	if mode == "" {
		return errors.New("session: mode 为空")
	}
	wantMode := mode
	// 记下**界面上的那一档**（折算前）：CLI 回包后跟的 system/status 带的是折算后的
	// 原生值（`dontAsk`），不是 `readOnly`。不记这一份的话，界面上那两档会在切完之后
	// 被改写成原生名——用户看到下拉从「仅查看」变成「不询问」。
	s.noteRequestedMode(wantMode)
	mode = ClaudePermissionMode(wantMode)
	id := s.nextControlID("permmode")
	resp, err := s.request(protocol.SetPermissionMode(id, mode), id, ModeTimeout)
	if err != nil {
		// 没切成就把意图撤掉：留着它的话，之后 CLI 自己报一个恰好等于折算值的模式
		// （模型 ExitPlanMode 之类）会被误折成这个从没生效过的档位。
		s.noteRequestedMode("")
		return err
	}
	if resp.subtype == "error" || resp.errText != "" {
		s.noteRequestedMode("")
		reason := resp.errText
		if reason == "" {
			reason = "claude 没有说明原因"
		}
		return fmt.Errorf("session: 切换权限模式失败: %s", reason)
	}
	return nil
}

// nextControlID 生成一次性的控制请求 id。
func (s *Session) nextControlID(prefix string) string {
	return fmt.Sprintf("ccweb-%s-%d", prefix, s.seq.Add(1))
}

// PermissionReply 是一次审批的完整决定。
type PermissionReply struct {
	Allow              bool
	UpdatedInput       json.RawMessage
	UpdatedPermissions json.RawMessage
	Message            string
}

// ReplyPermission 回写一次工具审批结果。
//
// 一条审批**只能回一次**：CLI 拿到第一份 control_response 就继续往下跑，第二份会被
// 当成另一条请求的回包（或者直接报未知 request_id）。而审批是会话级事实，同一个
// request_id 会群发给所有设备——两台设备几乎同时点「允许」，两边都会走到这里。
// 所以先抢占：抢到的人写 stdin 并广播结论，没抢到的直接回「已经处理过」。
//
// 抢占在写之前（两个并发调用同时检查才可能都通过），但 **resolved 只在写成功之后
// 才记**：写失败说明回包根本没送出去（会话正好关了），此时登记成「已处理」会让
// 重连后的卡片彻底点不动——那条审批在 CLI 那边还在等。
func (s *Session) ReplyPermission(requestID string, r PermissionReply) error {
	if requestID == "" {
		return errors.New("session: request_id 为空")
	}
	if !s.claimPermission(requestID) {
		return fmt.Errorf("session: 审批 %q 已经处理过（可能在别的设备上）", requestID)
	}
	var line []byte
	if r.Allow {
		line = protocol.AllowWith(requestID, r.UpdatedInput, r.UpdatedPermissions)
	} else {
		line = protocol.Deny(requestID, r.Message)
	}
	if err := s.writeLine(line); err != nil {
		// 没送出去就把抢占还回去，让重试还能成功。
		s.unclaimPermission(requestID)
		return err
	}
	s.noteResolvedPermission(requestID)
	// 结论要广播给其他连接，否则他们那边的卡片永远挂着（同 forgetPermission）。
	s.emitData(KindPermissionResolved, map[string]any{"request_id": requestID})
	return nil
}

// PendingPermissions 返回仍在等待用户决定的审批请求（原始载荷，按到达顺序）。
func (s *Session) PendingPermissions() []json.RawMessage {
	s.permMu.Lock()
	defer s.permMu.Unlock()
	if len(s.perms) == 0 {
		return nil
	}
	out := make([]json.RawMessage, 0, len(s.permOrder))
	for _, id := range s.permOrder {
		if raw, ok := s.perms[id]; ok {
			out = append(out, raw)
		}
	}
	return out
}

// ArchiveBlocker 是一条「归档会打断的工作」。
//
// Kind 与 DSH 的 `workspace/session-activity` 同级：`turn` / `subagent` / `job` /
// `permission`。Count 只对能计数的三档有意义（`turn` 恒为 0 = 一条）。
type ArchiveBlocker struct {
	Kind  string `json:"kind"`
	Count int    `json:"count,omitempty"`
}

// ArchiveBlockers 返回「此刻如果归档这条会话，会毁掉哪些还在跑的工作」（对齐 DSH 的
// `workspace/session-activity`）。
//
// 归档在网关里等价于 `Manager.Close`——进程被杀，这一轮连同工具、后台任务一起没了，
// 而且不会自动继续。所以只要还有活在跑，`PATCH /api/conversations {archived:true}`
// 就先把它挡下来（409），由前端把这份清单摆给用户确认；确认之后才带 `force` 再发。
//
// 四类判据（与 DSH 的 provider 一一对应）：
//   - `turn`：状态是 busy。注意**含审批挂起**——审批挂起时状态就是 busy
//     （见 AGENTS 4.2「审批挂起期间进程和内存一直占着」）。`starting` 不算：那一轮
//     还没开始，手里没有任何东西可丢（DSH 的判据也是 `agent.status === 'running'`）。
//   - `subagent` / `job`：还没结束的后台任务（子代理、后台命令、MCP 调用）。
//   - `permission`：挂起等用户决定的审批条数（CLI 正卡在 can_use_tool 上等回包）。
//
// 只读、不加锁顺序要求：三处各自持自己的锁，互不嵌套。
func (s *Session) ArchiveBlockers() []ArchiveBlocker {
	out := []ArchiveBlocker{}
	if s.State() == StateBusy {
		out = append(out, ArchiveBlocker{Kind: "turn"})
	}
	if n := len(s.PendingPermissions()); n > 0 {
		out = append(out, ArchiveBlocker{Kind: "permission", Count: n})
	}
	agents, jobs := 0, 0
	for _, ref := range s.LiveTasks() {
		if ref.Ambient {
			continue
		}
		if ref.TaskType == "local_agent" {
			agents++
			continue
		}
		jobs++
	}
	if agents > 0 {
		out = append(out, ArchiveBlocker{Kind: "subagent", Count: agents})
	}
	if jobs > 0 {
		out = append(out, ArchiveBlocker{Kind: "job", Count: jobs})
	}
	return out
}

// LiveTasks 返回还没结束的后台任务（task_id ↔ tool_use_id），按启动顺序。
//
// 只给「重连/中途加入的连接」用：前端从消息流现算列表，但 task_id 只在实时的
// task_started 里出现，转录回放里没有——不补这一份，中途进来的设备看到的
// 「进行中」条目就没有 task_id 可发 stop_task，按钮点了也没用。
func (s *Session) LiveTasks() []taskRef {
	s.taskMu.Lock()
	defer s.taskMu.Unlock()
	if len(s.tasks) == 0 {
		return nil
	}
	out := make([]taskRef, 0, len(s.tasks))
	for _, id := range s.taskOrder {
		if ref, ok := s.tasks[id]; ok {
			out = append(out, ref)
		}
	}
	return out
}

// LocalBusy 返回「CLI 在自己进程里干活、没在等上游」的状态，随 session.snapshot 下发。
//
// 前端据此把计时行上的「上游 Ns 没有响应」换成「正在压缩上下文」/「hook 正在跑」。
// 压缩途中刷新页面的连接拿不到那条 `status: compacting`（它只发一次、不进转录），
// 没有这份快照就只能误报。
func (s *Session) LocalBusy() protocol.LocalBusy {
	s.busyMu.Lock()
	defer s.busyMu.Unlock()
	return protocol.LocalBusy{
		Compacting: s.busy.Compacting,
		Hooks:      append([]protocol.HookRef(nil), s.busy.Hooks...),
	}
}

// noteLocalBusy 按 `system/status` 的压缩态、hook 的开始/结束与压缩边界维护上面那份状态。
//
// 判据与前端 lib/localWork.ts 是同一套规则（两边都要改）：
//   - `compacting` 开始，`requesting` / `null` / `compact_boundary` 结束；
//   - `hook_started` 记 id，`hook_response` 摘掉对应的那个。
//
// 没有 hook_id 的帧不记：记下来永远配不上结束，那份状态就再也清不掉。
func (s *Session) noteLocalBusy(raw json.RawMessage) {
	if status, isNull, ok := protocol.CompactStatusOf(raw); ok {
		if status == "compacting" || isNull || status == "requesting" {
			s.busyMu.Lock()
			s.busy.Compacting = status == "compacting"
			s.busyMu.Unlock()
		}
		return
	}
	if id, name, subtype, ok := protocol.HookRefOf(raw); ok {
		// 没有 id 的记录配对不上结束，记下来就清不掉了。
		if id == "" {
			return
		}
		s.busyMu.Lock()
		defer s.busyMu.Unlock()
		switch subtype {
		case "hook_started":
			for _, h := range s.busy.Hooks {
				if h.ID == id {
					return
				}
			}
			s.busy.Hooks = append(s.busy.Hooks, protocol.HookRef{ID: id, Name: name})
		case "hook_response":
			out := s.busy.Hooks[:0]
			for _, h := range s.busy.Hooks {
				if h.ID != id {
					out = append(out, h)
				}
			}
			s.busy.Hooks = out
		}
		return
	}
	// 压缩边界是「压缩真的结束了」的权威信号：CLI 有时只发它、不发收尾的 status。
	var boundary struct {
		Type    string `json:"type"`
		Subtype string `json:"subtype"`
	}
	if json.Unmarshal(raw, &boundary) == nil &&
		boundary.Type == protocol.TypeSystem && boundary.Subtype == "compact_boundary" {
		s.busyMu.Lock()
		s.busy.Compacting = false
		s.busyMu.Unlock()
	}
}

// noteTaskEvent 按 system/task_* 维护后台任务表。
//
// 结束的任务要摘掉而不是留着「最后一次状态」：这张表只回答「现在还能中止哪些」，
// 留着的条目会让界面在中止按钮旁边一直挂着早就结束的 task_id。
func (s *Session) noteTaskEvent(raw json.RawMessage) {
	var msg struct {
		Subtype      string `json:"subtype"`
		TaskID       string `json:"task_id"`
		ToolUseID    string `json:"tool_use_id"`
		Status       string `json:"status"`
		Description  string `json:"description"`
		TaskType     string `json:"task_type"`
		SubagentType string `json:"subagent_type"`
		Background   *bool  `json:"is_backgrounded"`
		Ambient      *bool  `json:"ambient"`
		Patch        struct {
			Status     string `json:"status"`
			Background *bool  `json:"is_backgrounded"`
		} `json:"patch"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return
	}
	if msg.TaskID == "" {
		return
	}
	done := msg.Status != "" && msg.Status != "running" ||
		msg.Patch.Status != "" && msg.Patch.Status != "running"
	if done {
		s.taskMu.Lock()
		delete(s.tasks, msg.TaskID)
		// taskOrder 里那条也要摘掉：留着的话同一个 id 会在下次 task_started 时被
		// 当成「已存在」而不追加、却在 LiveTasks 里被遍历两次（map 查得到就发两份），
		// 界面上的后台操作会凭空多出一条同名条目。
		s.taskOrder = removeTaskID(s.taskOrder, msg.TaskID)
		s.taskMu.Unlock()
		return
	}
	// **已经结束过的任务不能被后续的 task_progress / task_updated 复活**：
	// 结束（task_notification）之后可能还有排队的进度帧在路上，按「见到就记」
	// 会把早就跑完的任务重新列进「进行中」，中止按钮指向一个已经不存在的 task。
	// 表里没有、且这条也不是 task_started 的，一律忽略。
	s.taskMu.Lock()
	if _, known := s.tasks[msg.TaskID]; !known && msg.Subtype != "task_started" {
		s.taskMu.Unlock()
		return
	}
	if _, dup := s.tasks[msg.TaskID]; !dup {
		s.taskOrder = append(s.taskOrder, msg.TaskID)
	}
	ref := s.tasks[msg.TaskID]
	ref.TaskID = msg.TaskID
	// task_updated 不带 tool_use_id：保留先前记下的那个，别把它清空。
	if msg.ToolUseID != "" {
		ref.ToolUseID = msg.ToolUseID
	}
	if msg.Description != "" {
		ref.Description = msg.Description
	}
	if msg.TaskType != "" {
		ref.TaskType = msg.TaskType
	}
	if msg.SubagentType != "" {
		ref.SubagentType = msg.SubagentType
	}
	if msg.Background != nil {
		ref.Background = *msg.Background
	}
	if msg.Ambient != nil {
		ref.Ambient = *msg.Ambient
	}
	// 中途被转到后台（task_updated 的 patch.is_backgrounded）同样要记。
	if msg.Patch.Background != nil {
		ref.Background = *msg.Patch.Background
	}
	s.tasks[msg.TaskID] = ref
	s.taskMu.Unlock()
}

// removeTaskID 从顺序表里摘掉一个 id（保持其余顺序）。
func removeTaskID(order []string, id string) []string {
	for i, v := range order {
		if v == id {
			return append(order[:i], order[i+1:]...)
		}
	}
	return order
}

func (s *Session) rememberPermission(requestID string, raw json.RawMessage) {
	if requestID == "" {
		return
	}
	s.permMu.Lock()
	if _, dup := s.perms[requestID]; !dup {
		s.permOrder = append(s.permOrder, requestID)
	}
	s.perms[requestID] = raw
	s.permMu.Unlock()
}

// forgetPermission 把一条审批从挂起表里摘掉，并把结论广播给所有观察该会话的连接。
//
// 广播不能省：审批发出时是群发的（多设备/多标签各收到一份同一个 request_id），
// 但决定是某一条连接做的，CLI 拿到回包后只会继续往下跑，不会再发任何东西暗示
// 「这条已经处理完」。少了这条事件，其他设备上的卡片就永远消不掉、一直累积。
func (s *Session) forgetPermission(requestID string) {
	if !s.dropPermission(requestID) {
		return
	}
	s.noteResolvedPermission(requestID)
	s.emitData(KindPermissionResolved, map[string]any{"request_id": requestID})
}

// dropPermission 只动挂起表，不发事件；返回是否真的摘掉了一条。
// emit 必须留在锁外：订阅者写帧有超时，持锁广播会让读循环跟着等。
func (s *Session) dropPermission(requestID string) bool {
	s.permMu.Lock()
	defer s.permMu.Unlock()
	if _, ok := s.perms[requestID]; !ok {
		return false
	}
	delete(s.perms, requestID)
	for i, id := range s.permOrder {
		if id == requestID {
			s.permOrder = append(s.permOrder[:i], s.permOrder[i+1:]...)
			break
		}
	}
	return true
}

// permResolvedMax 是「已有结论」集合的上限。
//
// 它只用来挡第二次回包，而一条审批的回包窗口只有几秒，留最近这么多条足够。
// 超了整表清空而不是逐条淘汰：这里没有「最旧」的语义（id 是随机的），
// 一次清空的代价是极老的 id 上再来一次重复回包能穿过去，那本来就不会发生。
const permResolvedMax = 1024

// claimPermission 为一次回包占位：返回 false 表示这条审批已经有结论了。
//
// 没在挂起表里、也从没结论过（消息流由转录回放时挂起表本来就是空的）要放行：
// 回包本身写进 stdin 也不会错，缺的只是「重放出来的卡片」那份记录。
func (s *Session) claimPermission(requestID string) bool {
	s.permMu.Lock()
	defer s.permMu.Unlock()
	if _, done := s.resolved[requestID]; done {
		return false
	}
	// 顺手把挂起表里那条摘掉：回包之后它就不该再出现在快照里。
	delete(s.perms, requestID)
	for i, id := range s.permOrder {
		if id == requestID {
			s.permOrder = append(s.permOrder[:i], s.permOrder[i+1:]...)
			break
		}
	}
	return true
}

// unclaimPermission 在回包没能送出去时把占位还回去（见 ReplyPermission）。
func (s *Session) unclaimPermission(requestID string) {
	s.permMu.Lock()
	delete(s.resolved, requestID)
	s.permMu.Unlock()
}

// noteResolvedPermission 记下「这条审批已经有结论」，挡住之后的第二次回包。
//
// CLI 自己撤回（control_cancel_request）、中断整轮、进程结束时都走这里：那些情形
// 下卡片已经从所有界面上消失，之后再来的回包只能是迟到的重复。
func (s *Session) noteResolvedPermission(requestID string) {
	if requestID == "" {
		return
	}
	s.permMu.Lock()
	defer s.permMu.Unlock()
	s.markResolvedLocked(requestID)
}

// markResolvedLocked 记一条「已有结论」；调用方必须持 permMu。
func (s *Session) markResolvedLocked(requestID string) {
	if s.resolved == nil || len(s.resolved) >= permResolvedMax {
		s.resolved = make(map[string]struct{}, 8)
	}
	s.resolved[requestID] = struct{}{}
}

// clearPermissions 清空全部挂起审批并逐条广播结论（中断时整轮作废）。
func (s *Session) clearPermissions() {
	s.permMu.Lock()
	ids := append([]string(nil), s.permOrder...)
	s.perms = make(map[string]json.RawMessage)
	s.permOrder = nil
	// 这些 id 也算「有结论了」：整轮作废之后还到达的回包只能是迟到的重复，
	// 放行的话会往 stdin 写一条 CLI 早已不再等待的回包。
	for _, id := range ids {
		s.markResolvedLocked(id)
	}
	s.permMu.Unlock()
	for _, id := range ids {
		s.emitData(KindPermissionResolved, map[string]any{"request_id": id})
	}
}

// Close 关闭会话（幂等）。
func (s *Session) Close() error {
	s.closeOnce.Do(func() {
		close(s.done)
		s.setState(StateClosed)
		_ = s.tr.Close()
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

// writeLine 写一行 NDJSON。写操作必须串行，否则两条消息会交错。
func (s *Session) writeLine(b []byte) error {
	req := writeReq{line: append(b, '\n'), ack: make(chan error, 1)}
	select {
	case s.send <- req:
	case <-s.done:
		return errors.New("session: 会话已关闭")
	}
	select {
	case err := <-req.ack:
		return err
	case <-s.done:
		return errors.New("session: 会话已关闭")
	}
}

// writeAsync 只入队、不等待写入结果。用于读循环里的回包（失败的会话反正会被关掉）。
// 队列满说明对端长时间不读 stdin，此时会话已经不可用：直接关闭，别把读循环挂住。
func (s *Session) writeAsync(b []byte) {
	select {
	case s.send <- writeReq{line: append(b, '\n')}:
	case <-s.done:
	default:
		_ = s.Close()
	}
}

// writeLoop 串行写 stdin。写失败即关会话：stdin 断了等于会话结束。
func (s *Session) writeLoop() {
	for {
		select {
		case <-s.done:
			return
		case req := <-s.send:
			err := s.writeNow(req.line)
			if req.ack != nil {
				req.ack <- err
			}
			if err != nil {
				_ = s.Close()
				return
			}
		}
	}
}

// WriteTimeout 是单次写入 stdin 的上限。
//
// `tr.Write` 在管道写满时会一直阻塞——只有对端（claude）在持续读时它才会返回。
// 进程活着但卡住（例如它自己的 stdin 缓冲被某个不退出的事件占满）时，这条路径
// 会把等 ack 的调用方一起挂死：`/api/session` 的 prompt、审批回包、切模式都走它，
// 表现为「点发送之后请求永远不返回」，而界面没有任何可解释的状态。
//
// 10 秒是「正常写入一定够快」的量级：一条 prompt 最多几百 KB（附件另算，走 base64
// 也已限 10MB），本机管道几毫秒就能写完。超时按「会话不可用」处理——继续留着
// 一个写不进 stdin 的进程没有意义，重开会话才能恢复。
var WriteTimeout = 10 * time.Second

// writeNow 把一行写进 stdin，带超时保护。
//
// 写操作本身没有可用的 deadline（Linux 的 pipe 不支持 SetWriteDeadline，
// Transport 也只是 io.Writer），所以在 goroutine 里写、主流程等结果或超时。
// 超时后**不能让那个 goroutine 一直占着 wmu**：它自己持锁，而 wmu 是串行化的
// 依据；这里直接关会话（Close 会关掉底层管道，被阻塞的 Write 随之返回）。
func (s *Session) writeNow(b []byte) error {
	done := make(chan error, 1)
	go func() {
		s.wmu.Lock()
		defer s.wmu.Unlock()
		_, err := s.tr.Write(b)
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			return fmt.Errorf("session: 写入失败: %w", err)
		}
		s.idle.Store(time.Now().UnixNano())
		return nil
	case <-s.done:
		return errors.New("session: 会话已关闭")
	case <-time.After(WriteTimeout):
		return fmt.Errorf("session: 写入超时（%s，claude 进程没有读取 stdin）", WriteTimeout)
	}
}

// request 发送一条控制请求并等待其回包。
func (s *Session) request(line []byte, requestID string, timeout time.Duration) (controlResponse, error) {
	call := &pendingCall{ch: make(chan controlResponse, 1), done: make(chan struct{})}
	s.pmu.Lock()
	if _, dup := s.pending[requestID]; dup {
		s.pmu.Unlock()
		return controlResponse{}, fmt.Errorf("session: request_id %q 重复", requestID)
	}
	s.pending[requestID] = call
	s.pmu.Unlock()

	if err := s.writeLine(line); err != nil {
		s.removePending(requestID)
		return controlResponse{}, err
	}

	select {
	case resp := <-call.ch:
		return resp, nil
	case <-time.After(timeout):
		s.removePending(requestID)
		return controlResponse{}, fmt.Errorf("session: 等待 %q 回包超时（%s）", requestID, timeout)
	case <-s.done:
		return controlResponse{}, errors.New("session: 会话已关闭")
	}
}

func (s *Session) removePending(id string) {
	s.pmu.Lock()
	delete(s.pending, id)
	s.pmu.Unlock()
}

// readLoop 持续读取 CLI 输出并分发事件。
func (s *Session) readLoop() {
	defer func() {
		// 读循环结束意味着进程退出/管道断开。
		s.Close()
	}()

	sc := bufio.NewScanner(s.tr)
	sc.Buffer(make([]byte, 0, 64*1024), int(s.lineLimit()))
	for sc.Scan() {
		line := sc.Bytes()
		if len(line) == 0 {
			continue
		}
		s.idle.Store(time.Now().UnixNano())
		s.handleLine(line)
	}
	// Scan 返回 false 也可能是「行太长」而不是 EOF。不检查 Err 的话会话会
	// 无声无息地 close，前端只看到一条 closed，根本不知道发生了什么。
	if err := sc.Err(); err != nil {
		// 我们自己关掉的会话不算「读取中断」：Close 会先关掉管道，Scanner 拿到的是
		// `file already closed`。空闲回收、用户点「结束进程」、切换 claude 版本都会
		// 走到这里——报出去只会在「连接已关闭」旁边多一条吓人的红字。
		// 真正的故障（进程崩了、单行超限）此时 done 还没关，照常报。
		select {
		case <-s.done:
			return
		default:
		}
		s.emitData(KindError, map[string]any{
			"message": fmt.Sprintf("读取 claude 输出中断：%v（单行上限 %d 字节）", err, s.lineLimit()),
		})
	}
}

func (s *Session) handleLine(line []byte) {
	env, err := protocol.Decode(line)
	if err != nil {
		// CLI 偶尔会在 stdout 上混进非 JSON 行（警告、调试输出）。原样塞进 cli 事件
		// 会因为 json.Marshal 校验失败变成一条「json: error calling MarshalJSON」的
		// 错误提示，用户既看不懂也丢掉了原文。转成 system 文本，前端会当普通输出显示。
		s.emitData(KindCLI, map[string]any{
			"type":    "system",
			"subtype": "stdout",
			"content": string(line),
		})
		return
	}

	switch env.Type {
	case protocol.TypeKeepAlive:
		// 纯心跳，无载荷。**直接丢弃**：走到 default 会被当成一条 cli 事件转给前端
		// 并进入重放缓冲——长时间的控制请求期间 CLI 会周期性发它，几十条垃圾事件足以
		// 把真正需要补发的历史挤出 replayMaxEvents。前端也不该看见它（normalize 会忽略）。
		return

	case protocol.TypeControlCancelRequest:
		// CLI 撤回自己先前发出的控制请求。对我们来说只会是 can_use_tool：
		// 用户中断了整轮、另一台设备已经作答、或者 remote worker 接手了这张卡片。
		// 我们这边必须把卡片撤掉，否则它会永远挂在界面上（多设备时尤其明显）。
		//
		// 语义上**不回包**：撤回是单向的，回一条 control_response 反而会让 CLI
		// 以为有人在回答一条已经作废的请求。
		if id := env.CancelTarget(); id != "" {
			s.forgetPermission(id)
			// 也可能撤回的是我们自己发出的控制请求（拦截/切模型之类）。
			// 不在这里收尾的话，request() 会一直挂到超时才返回，期间读循环虽然没被
			// 阻塞，但调用方（网关的 HTTP 请求）白等一场。回一条 error 让它立刻结束。
			s.pmu.Lock()
			call, pending := s.pending[id]
			if pending {
				delete(s.pending, id)
			}
			s.pmu.Unlock()
			if pending {
				select {
				case call.ch <- controlResponse{subtype: "error", errText: "claude 撤回了这条请求"}:
				case <-call.done:
				}
			}
		}
		return

	case protocol.TypeControlResponse:
		// request_id 在 response.request_id，不在顶层。
		s.pmu.Lock()
		call, ok := s.pending[env.RespRequestID]
		if ok {
			delete(s.pending, env.RespRequestID)
		}
		s.pmu.Unlock()
		if ok {
			select {
			case call.ch <- controlResponse{
				payload: env.ResponsePayload(),
				subtype: env.Subtype,
				errText: env.ResponseError(),
			}:
			case <-call.done:
				// 会话在回包到达前已关闭：丢弃这条回包即可。
				// ch 从不被 close，这个 select 是「不会向已关闭 channel 发送」的唯一保证。
			}
		} else {
			// 无人认领的回包（例如审批回包）转给前端做审计。
			s.emitData(KindCLI, env.Raw)
		}

	case protocol.TypeControlRequest:
		if perm, ok := protocol.ParsePermission(env); ok {
			payload := permPayload(perm)
			if raw, err := json.Marshal(payload); err == nil {
				s.rememberPermission(perm.RequestID, raw)
			}
			s.emitData(KindPermission, payload)
			return
		}
		// 未实现的子类型必须显式回错，否则 CLI 会一直等。
		// 这里在读循环 goroutine 上，只能入队：同步写会让「读 stdout」跟着卡住。
		s.writeAsync(protocol.Unsupported(env.RequestID))

	case protocol.TypeResult:
		s.resultAt.Store(time.Now().UnixNano())
		// 紧跟在插话之后、且这一轮还没再产出任何内容的 result 是**交棒**：CLI 把插话
		// 留到下一轮了，几十毫秒后会来一条 system/init 把状态推回 busy（见下方 TypeSystem）。
		// 这一帧不标 ready：前端的发送键、计时行、收起行、待发送队列全都读这个状态，
		// 标了就会先闪一下「已完成 / 可以发送」，然后被 init 推翻（实测约 1 秒）。
		//
		// 出错 / 被中断的 result 是真的停了（用户按 Esc、API 报错）：照常标 ready，
		// 否则界面会一直以为还在跑。
		if !s.takeInterjected() || resultStopped(env.Raw) {
			s.setState(StateReady)
		}
		s.emitData(KindCLI, env.Raw)

	case protocol.TypeSystem:
		// 当前权限模式只有 CLI 说了算：切模式的回包之后跟一条 system/status，
		// 每个回合的 system/init 也带着 permissionMode；模型自己 ExitPlanMode
		// 同样会走到这里。界面据此对齐，而不是自己记一份可能过期的状态。
		if mode, ok := protocol.PermissionModeOf(env.Raw); ok {
			mode = s.resolveReportedMode(mode)
			s.setMode(mode)
			s.emitData(KindSessionState, map[string]any{"id": s.CurrentID(), "mode": mode})
		}
		// CLI 换了会话 id（`/clear` 之后会这样）：后续轮次写进另一份转录。
		// 上层要拿它迁移对话元数据，否则重开对话时 --resume 旧 id 会把用户刚刚
		// 清掉的上下文又读回来。
		//
		// **以 system/init 的 session_id 为准，不用 conversation_reset 的
		// new_conversation_id**：实测两者是不同的 UUID，而后者在磁盘上根本
		// 不存在转录（见 AGENTS.md 4.7）。
		//
		// 载荷里的 `from` 用 noteCLISession 交回来的**更新前**那个 id：拿 s.ID 是启动
		// 时的值（连续两次 /clear 之后对不上），事后再读 CLISessionID() 则已经被覆盖。
		// 路由（hub topic / manager 的键）迁完之后，这条会话的后续事件都按新 id 走——
		// 见 CurrentID 与装配层的 id 解析。
		if sid, ok := protocol.SessionIDOf(env.Raw); ok {
			if changed, prev := s.noteCLISession(sid); changed {
				// 这条必须投到**旧** topic：订阅者还没搬（搬订阅是上层处理完这条之后
				// 的事），按新 id 发就没人收得到。
				s.emitTo(prev, KindSessionReplaced, map[string]any{"from": prev, "to": sid})
			}
		}
		// 别处改了会话名（终端 `/rename`、IDE 插件、`--name`、别的客户端）。
		// 上层据此更新对话列表：丢掉这条，在终端里改过的名字这边看不见，
		// 下一次重命名还会被这边的旧标题覆盖回去。
		//
		// CLI 会重复发同一个名字（它自己也写了「宿主应当把重复当作没变化」），
		// 所以由 noteTitle 去重，只有真的变了才发事件。
		if title, ok := protocol.SessionTitleOf(env.Raw); ok && s.noteTitle(title) {
			s.emitData(KindSessionTitle, map[string]any{"title": title, "session_id": s.CurrentID()})
		}
		// 后台任务的 task_id 只在这条流里出现，记下来随快照发给后来连上的设备
		// （它们靠转录回放拿不到，见 LiveTasks）。
		if protocol.IsTaskEvent(env.Raw) {
			s.noteTaskEvent(env.Raw)
		}
		// 「CLI 自己在干活」的状态（压缩中 / hook 在跑）：同样随快照下发。
		// 压缩途中刷新页面的连接拿不到那条 `status: compacting`，会误报上游无响应。
		s.noteLocalBusy(env.Raw)
		// **后台任务回报 = 新一轮已经开始**，立刻标回 busy。
		//
		// 帧序（实测 2.1.330）：`task_notification` → `background_tasks_changed` →
		// 新的 `system/init` → 唤醒轮的正文 → `result`。上一轮那条 result 早就把状态
		// 标成 ready 了，而 init 要晚好几帧才到；中间这段时间界面上 `running=false`，
		// `turnSpans` 于是把**这一轮已经吐出来的正文当成收尾了**——思考与工具被折进
		// 「已完成」那一行，等 init 到了又铺开，用户看到的就是「子代理回报之后主任务的
		// 思考又被收起了」（截过图）。
		//
		// 只认「完成/失败/停止」的通知：`task_progress` 之类的进行中事件不是唤醒。
		// 状态已经是 busy 时不动它（自己就是空闲态才需要推回去）。
		if protocol.IsTaskNotificationOf(env.Raw, "completed", "failed", "stopped", "killed") && s.State() == StateReady {
			s.setState(StateBusy)
		}
		// 刚结束一轮又来了一条 init：这是我们写进去的插话没赶上本轮，CLI 把它
		// 当成新的一轮在跑。不认这个信号，界面会在整轮里显示「空闲」（发送按钮
		// 而不是中断按钮），待发送队列也会被提前放出去。
		if protocol.IsTurnInit(env.Raw) && s.State() == StateReady && s.justFinishedTurn() {
			s.setState(StateBusy)
		}
		s.emitData(KindCLI, env.Raw)

	case protocol.TypeUser:
		// `--replay-user-messages` 让我们写进 stdin 的消息被 CLI 回显回来（带
		// `isReplay:true` 与**我们给的那个 uuid**，实测 2.1.330 与转录里那条 user 行的
		// uuid 是同一个值）。这是判断「哪条消息是插话」的唯一可靠依据：转录里
		// `priority=now` 与排队投递的消息字段完全一样，什么都区分不出来。
		//
		// 命中就记一笔，由上层落到 `<session>/interjections.jsonl`，回放时据此标插话。
		// **回显帧本身不再转给前端**：那是我们自己刚写出去的东西，前端已经本地乐观插入
		// 过一条气泡（`appendUser`），再转一遍就是同一条消息出现两次。跨设备气泡靠
		// gateway 的 `prompt.echo` 广播，那条路径不受影响。
		if uuid := protocol.ReplayUserUUID(env.Raw); uuid != "" {
			if s.takeInterjectUUID(uuid) {
				s.emitData(KindInterjection, map[string]any{"uuid": uuid})
			}
			return
		}
		s.emitData(KindCLI, env.Raw)

	default:
		// assistant / stream_event：插话之后又产出了内容，说明这一轮跑起来了（CLI 把
		// 插话并进了当前回合）。记下来，让后续那条 result 不被当成交棒。
		if env.Type == protocol.TypeAssistant || env.Type == protocol.TypeStreamEvent {
			s.noteContent()
		}
		s.emitData(KindCLI, env.Raw)
	}
}

// resultStopped 表示一条 result 是「真的停了」（出错 / 被中断），不是插话交棒。
//
// 判据与前端 `lib/queue.shouldFlushAfter`、`lib/normalize.applyResult` 同一套：
// is_error、中断诊断文本、或者 subtype 带 interrupt/abort/cancel。
func resultStopped(raw []byte) bool {
	var msg struct {
		IsError bool     `json:"is_error"`
		Subtype string   `json:"subtype"`
		Result  string   `json:"result"`
		Errors  []string `json:"errors"`
	}
	if err := json.Unmarshal(raw, &msg); err != nil {
		return false
	}
	if msg.IsError {
		return true
	}
	sub := strings.ToLower(msg.Subtype)
	if strings.Contains(sub, "interrupt") || strings.Contains(sub, "abort") || strings.Contains(sub, "cancel") {
		return true
	}
	texts := append([]string{msg.Result}, msg.Errors...)
	for _, t := range texts {
		trimmed := strings.TrimSpace(t)
		if strings.HasPrefix(trimmed, "[ede_diagnostic]") || strings.HasPrefix(trimmed, "[Request interrupted by user") {
			return true
		}
	}
	return false
}

func permPayload(p protocol.PermissionRequest) any {
	return map[string]any{
		"request_id":             p.RequestID,
		"tool_name":              p.ToolName,
		"display_name":           p.DisplayName,
		"description":            p.Description,
		"input":                  json.RawMessage(p.Input),
		"blocked_path":           p.BlockedPath,
		"tool_use_id":            p.ToolUseID,
		"agent_id":               p.AgentID,
		"permission_suggestions": json.RawMessage(p.PermissionSuggestions),
	}
}

// emitData 把一个结构体编成 Event 交给上层；编码失败时降级为纯文本错误事件。
//
// **不管有没有上层订阅者都要记进重放缓冲**：emit 为空只说明这一刻没有人在听
// （测试、或者网关还没接上），事件本身照样是会话历史的一部分，断线重连要补的
// 正是这一段。
//
// **编号与广播必须在同一把锁里完成**（`emitMu`）。`record` 的锁只管「分配序号 +
// 入缓冲」，出了锁再 emit 的话，两个 goroutine 的广播顺序可能与序号相反：读循环
// 拿到 seq 11 先发、网关侧（Interrupt / forgetPermission / setState）的 seq 10
// 后发，前端按到达顺序应用，消息流顺序就乱了——而序号是前端去重与排序的唯一依据。
// 这不是理论问题：`setState` 由写 stdin 的 goroutine 触发，审批结论由网关的读循环
// 触发，两者本来就会并发。
func (s *Session) emitData(kind string, v any) {
	s.emitTo("", kind, v)
}

// emitTo 与 emitData 相同，但可以指定这条事件的路由 topic（空 = 由上层按
// CurrentID() 决定）。见 Event.Topic。
func (s *Session) emitTo(topic, kind string, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		b, _ = json.Marshal(map[string]string{"message": err.Error()})
		kind = KindError
	}
	s.emitMu.Lock()
	defer s.emitMu.Unlock()
	ev := s.record(Event{Kind: kind, Data: b, Topic: topic})
	if s.emit == nil {
		return
	}
	s.emit(ev)
}

// record 给事件编号并放进重放缓冲，返回带 Seq 的事件。
func (s *Session) record(ev Event) Event {
	s.replayMu.Lock()
	defer s.replayMu.Unlock()
	s.replaySeq++
	ev.Seq = s.replaySeq
	s.replay = append(s.replay, ev)
	s.replayBytes += len(ev.Data)
	// 两头都要收：条数上限挡住"很多条小事件"，字节上限挡住"少数几条巨大事件"
	// （一次工具结果可以是几百 KB）。切掉的都是最旧的那些。
	for len(s.replay) > replayMaxEvents || (s.replayBytes > replayMaxBytes && len(s.replay) > 1) {
		s.replayBytes -= len(s.replay[0].Data)
		s.replay = s.replay[1:]
	}
	return ev
}

// newUUIDv4 生成 RFC 4122 v4 UUID。
//
// CLI 的 user 行 `uuid` 是标准 UUID（实测），这里用同一格式避免它做校验时拒绝。
// 不用第三方库：16 个随机字节 + 版本位 + 变体位就够。
func newUUIDv4() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		// 拿不到随机数时退回时间戳：uuid 只用于「认回自己写的那条消息」，
		// 不参与任何安全判定，单调时间戳足够唯一。
		return fmt.Sprintf("00000000-0000-4000-8000-%012x", time.Now().UnixNano()&0xffffffffffff)
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// forgetInterject 撤掉一条插话登记（写 stdin 失败时用）。
func (s *Session) forgetInterject(uuid string) {
	if uuid == "" {
		return
	}
	s.interjectMu.Lock()
	delete(s.interjectUUIDs, uuid)
	s.interjectMu.Unlock()
}

// takeInterjectUUID 判断一条回显帧是不是我们写过的插话；是则取走（只认一次）。
func (s *Session) takeInterjectUUID(uuid string) bool {
	if uuid == "" {
		return false
	}
	s.interjectMu.Lock()
	defer s.interjectMu.Unlock()
	if _, ok := s.interjectUUIDs[uuid]; !ok {
		return false
	}
	delete(s.interjectUUIDs, uuid)
	return true
}

// newEpoch 生成一个会话对象身份串。
//
// 不用 UUID 库：这里只需要"同一个进程内不重复、跨进程重启也不同"。时间戳 + 计数器
// 足够，而且它是给前端做等值比较用的，不参与任何安全判定。
func newEpoch() string {
	epochSeed.Add(1)
	return fmt.Sprintf("%x-%x", time.Now().UnixNano(), epochSeed.Load())
}

var epochSeed atomic.Uint64

// Epoch 返回这条会话对象的身份串（见 Session.epoch）。
func (s *Session) Epoch() string { return s.epoch }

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

// Replay 从 sinceSeq 之后开始补发事件。
//
// sinceEpoch 是前端记下的会话身份：与当前不一致（进程被重启过，seq 从头开始）时
// 直接判为补不齐，调用方改为整份重放转录——否则会把新进程的前几条事件当成老进程
// 的续集拼上去，消息流彻底对不上。
func (s *Session) Replay(sinceEpoch string, sinceSeq uint64) ([]Event, bool) {
	if sinceEpoch != s.epoch {
		return nil, false
	}
	s.replayMu.Lock()
	defer s.replayMu.Unlock()
	// since 比当前序号还大：不是这条会话发出来的，同样不可信。
	if sinceSeq > s.replaySeq {
		return nil, false
	}
	if sinceSeq == s.replaySeq {
		return nil, true
	}
	// 缓冲里最旧的一条必须不晚于 since+1；否则中间那段已经被淘汰，补不齐。
	if len(s.replay) == 0 || s.replay[0].Seq > sinceSeq+1 {
		return nil, false
	}
	out := make([]Event, 0, len(s.replay))
	for _, ev := range s.replay {
		if ev.Seq > sinceSeq {
			out = append(out, ev)
		}
	}
	return out, true
}

// Seq 返回当前已发出的最大事件序号（前端据此判断要不要补发）。
func (s *Session) Seq() uint64 {
	s.replayMu.Lock()
	defer s.replayMu.Unlock()
	return s.replaySeq
}
