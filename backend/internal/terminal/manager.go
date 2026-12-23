package terminal

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"sort"
	"strings"
	"sync"
	"time"
)

// 终端管理器的默认参数。与网关的 maxTerminals 保持一致（32 是进程级槽位上限）。
const (
	defaultMaxTerminals    = 32
	defaultScrollbackBytes = 1 << 20 // 1 MiB 原始输出保留
	defaultUnattended      = 2 * time.Hour
	defaultSweepInterval   = time.Minute
	defaultExitDrainGrace  = 2 * time.Second
	defaultPromptSilence   = 300 * time.Millisecond
	defaultIdleSilence     = 3 * time.Second
	defaultSendTimeout     = 30 * time.Second
	defaultMaxReadBytes    = 256 << 10
	defaultMaxTextLines    = 10000
	defaultMaxTextBytes    = 1 << 20
)

// 终端创建者与输入控制方。
const (
	OriginUser  = "user"
	OriginAgent = "agent"

	ControlUser  = "user"
	ControlAgent = "agent"

	SandboxWorkspaceWrite = "workspace-write"
	SandboxReadOnly       = "read-only"
)

// 管理器状态在网关 HTTP / WS 控制帧里的机器可读错误。
var (
	ErrNotFound      = errors.New("terminal: 会话不存在")
	ErrLimit         = errors.New("terminal: 终端数量已达上限")
	ErrReadOnly      = errors.New("terminal: 连接当前只读")
	ErrNotRunning    = errors.New("terminal: 会话已退出")
	ErrManagerClosed = errors.New("terminal: 管理器已关闭")
	ErrSendActive    = errors.New("terminal: 会话已有进行中的发送")
	ErrTakenOver     = errors.New("terminal: 终端已被用户接管")
	ErrForeign       = errors.New("terminal: 终端不属于当前对话")
)

// State 是服务端终端记录的运行状态。
type State string

const (
	StateRunning State = "running"
	StateExited  State = "exited"
	StateFailed  State = "failed"
)

// Info 是终端对外的元数据快照（HTTP 接口与 WS 控制帧共用）。
type Info struct {
	ID            string    `json:"id"`
	Title         string    `json:"title,omitempty"`
	Cwd           string    `json:"cwd"`
	Shell         string    `json:"shell"`
	Pid           int       `json:"pid"`
	Cols          uint16    `json:"cols"`
	Rows          uint16    `json:"rows"`
	State         State     `json:"state"`
	ExitCode      *int      `json:"exit_code,omitempty"`
	CreatedAt     time.Time `json:"created_at"`
	Conversation  string    `json:"conversation,omitempty"`
	Origin        string    `json:"origin,omitempty"`
	Control       string    `json:"control,omitempty"`
	SandboxMode   string    `json:"sandbox_mode,omitempty"`
	AgentReleased bool      `json:"agent_released,omitempty"`
}

// CreateRequest 是创建终端所需的全部参数；user 终端走 Create 的默认值，
// agent 终端可以由网关传入 bwrap argv / 清洗后的环境。
type CreateRequest struct {
	Shell        string
	Cwd          string
	Cols         uint16
	Rows         uint16
	Conversation string
	Title        string
	Origin       string
	Control      string
	SandboxMode  string
	Argv         []string
	Env          []string
	Wrapped      bool
}

// AgentSendResult 是一次 terminal_send 的结果。
type AgentSendResult struct {
	Text       string `json:"text"`
	WaitReason string `json:"wait_reason"`
	State      State  `json:"state"`
	ExitCode   *int   `json:"exit_code,omitempty"`
	Truncated  bool   `json:"truncated"`
}

// EventKind 是附着连接收到的服务端事件类型。
type EventKind int

const (
	EventOutput EventKind = iota
	EventState
	EventExit
)

// Event 是终端管理器推给一条附着连接的事件。
type Event struct {
	Kind     EventKind
	Info     Info
	Writable bool
	Code     int
	Data     []byte
}

// Attachment 是一条 WebSocket 连接对某个终端的附着。
//
// 同一终端可以有多个附着，只有最新的一个（或显式 Takeover 的那条）可写；
// 其余连接收到 EventState{Writable:false} 后转入只读。
type Attachment struct {
	ID       string
	Info     Info
	Writable bool
	Replay   []byte
	Events   <-chan Event

	m      *Manager
	t      *managed
	events chan Event
	closed bool
}

// Write 向终端写入输入；当前不是可写连接时返回 ErrReadOnly。
func (a *Attachment) Write(data []byte) error { return a.m.Write(a, data) }

// Input 写入输入并按 typed 标记处理 agent 终端的接管（人第一次键入即转控制权）。
func (a *Attachment) Input(data []byte, typed bool) error { return a.m.Input(a, data, typed) }

// Resize 调整终端尺寸；只有可写连接生效。
func (a *Attachment) Resize(cols, rows uint16) error { return a.m.Resize(a, cols, rows) }

// Takeover 把输入权切到当前连接。
func (a *Attachment) Takeover() { a.m.Takeover(a) }

// Detach 断开附着；终端进程继续运行。
func (a *Attachment) Detach() { a.m.Detach(a) }

type managed struct {
	info         Info
	sess         ptySession
	writeMu      sync.Mutex
	buf          *outputBuffer
	plain        *plainOutput
	subs         map[*Attachment]struct{}
	writer       *Attachment
	changed      chan struct{}
	lastActivity time.Time
	lastOutputAt time.Time
	lastDetach   time.Time
	order        uint64
	wrapped      bool
	activeSend   bool
	closing      bool
}

// ptySession 是管理器需要的 PTY 原语；真实实现是 *Session，测试可注入假实现。
type ptySession interface {
	Read(p []byte) (int, error)
	Write(p []byte) (int, error)
	Resize(cols, rows uint16) error
	Wait() error
	ExitCode() int
	Pid() int
	Close() error
}

// Options 配置终端管理器；零值使用生产默认值（测试可注入小上限、假时钟与假 PTY）。
type Options struct {
	MaxTerminals      int
	ScrollbackBytes   int
	UnattendedTimeout time.Duration // 0 使用默认 2h；负值禁用自动回收
	SweepInterval     time.Duration
	Now               func() time.Time
	ActivityCheck     func(pid int, shell string, wrapped bool) (bool, error)
	ForegroundCheck   func(pid int, shell string, wrapped bool) bool
	startPTY          func(req CreateRequest) (ptySession, error)
	exitDrainGrace    time.Duration
	PromptSilence     time.Duration
	IdleSilence       time.Duration
	SendTimeout       time.Duration
	MaxReadBytes      int
	MaxTextLines      int
	MaxTextBytes      int
}

// Manager 持有本进程内所有终端会话：PTY 生命周期、有界输出、附着者与回收。
//
// 终端不再随 WebSocket 连接生死：连接只附着到终端；关闭标签页时显式 Close；
// 无人附着且确认空闲超时后由后台清扫回收。
type Manager struct {
	opts Options

	mu        sync.Mutex
	terms     map[string]*managed
	pending   int
	closed    bool
	nextOrder uint64

	stop      chan struct{}
	done      chan struct{}
	closeOnce sync.Once
}

// NewManager 创建终端管理器；默认启动后台空闲回收循环（Options 可覆盖）。
func NewManager(opts Options) *Manager {
	if opts.MaxTerminals <= 0 {
		opts.MaxTerminals = defaultMaxTerminals
	}
	if opts.ScrollbackBytes <= 0 {
		opts.ScrollbackBytes = defaultScrollbackBytes
	}
	if opts.UnattendedTimeout == 0 {
		opts.UnattendedTimeout = defaultUnattended
	}
	if opts.SweepInterval <= 0 {
		opts.SweepInterval = defaultSweepInterval
	}
	if opts.exitDrainGrace <= 0 {
		opts.exitDrainGrace = defaultExitDrainGrace
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.ActivityCheck == nil {
		opts.ActivityCheck = sessionHasOtherProcesses
	}
	if opts.ForegroundCheck == nil {
		opts.ForegroundCheck = foregroundIsShell
	}
	if opts.PromptSilence <= 0 {
		opts.PromptSilence = defaultPromptSilence
	}
	if opts.IdleSilence <= 0 {
		opts.IdleSilence = defaultIdleSilence
	}
	if opts.SendTimeout <= 0 {
		opts.SendTimeout = defaultSendTimeout
	}
	if opts.MaxReadBytes <= 0 {
		opts.MaxReadBytes = defaultMaxReadBytes
	}
	if opts.MaxTextLines <= 0 {
		opts.MaxTextLines = defaultMaxTextLines
	}
	if opts.MaxTextBytes <= 0 {
		opts.MaxTextBytes = defaultMaxTextBytes
	}
	if opts.startPTY == nil {
		opts.startPTY = func(req CreateRequest) (ptySession, error) {
			argv := req.Argv
			if len(argv) == 0 {
				argv = []string{req.Shell}
			}
			return StartCommand(argv, req.Env, req.Cwd, req.Cols, req.Rows)
		}
	}
	m := &Manager{
		opts:  opts,
		terms: make(map[string]*managed),
		stop:  make(chan struct{}),
		done:  make(chan struct{}),
	}
	go m.sweepLoop()
	return m
}

func (m *Manager) sweepLoop() {
	defer close(m.done)
	ticker := time.NewTicker(m.opts.SweepInterval)
	defer ticker.Stop()
	for {
		select {
		case <-m.stop:
			return
		case <-ticker.C:
			m.reapIdle()
		}
	}
}

// CloseAll 停止回收循环并结束所有终端进程。
func (m *Manager) CloseAll() {
	m.mu.Lock()
	m.closed = true
	m.mu.Unlock()
	m.closeOnce.Do(func() {
		close(m.stop)
		<-m.done
	})
	m.mu.Lock()
	ids := make([]string, 0, len(m.terms))
	for id := range m.terms {
		ids = append(ids, id)
	}
	m.mu.Unlock()
	for _, id := range ids {
		_ = m.Close(id)
	}
}

// Create 启动一个用户终端（兼容旧调用方）。
func (m *Manager) Create(shell, cwd string, cols, rows uint16, conversation string) (Info, error) {
	return m.Spawn(CreateRequest{
		Shell: shell, Cwd: cwd, Cols: cols, Rows: rows,
		Conversation: conversation, Origin: OriginUser, Control: ControlUser,
	})
}

// Spawn 启动一个 shell 并登记终端；终端进程与 WS 连接无关，由显式关闭或回收结束。
func (m *Manager) Spawn(req CreateRequest) (Info, error) {
	req.Cols, req.Rows = clampSize(req.Cols, req.Rows)
	if req.Origin == "" {
		req.Origin = OriginUser
	}
	if req.Control == "" {
		req.Control = req.Origin
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return Info{}, ErrManagerClosed
	}
	if len(m.terms)+m.pending >= m.opts.MaxTerminals {
		m.mu.Unlock()
		return Info{}, ErrLimit
	}
	m.pending++
	m.mu.Unlock()

	sess, err := m.opts.startPTY(req)

	m.mu.Lock()
	m.pending--
	if err != nil {
		m.mu.Unlock()
		return Info{}, err
	}
	if m.closed {
		m.mu.Unlock()
		_ = sess.Close()
		return Info{}, ErrManagerClosed
	}
	id, err := newTerminalID()
	if err != nil {
		m.mu.Unlock()
		_ = sess.Close()
		return Info{}, err
	}
	now := m.opts.Now()
	// 所有终端都要有一个稳定显示名：用户终端由前端把标签名发来（bash / bash 2），
	// agent 工具没起名时用 `shell · 短id` 兜底。标题放服务端后，关掉标签再进菜单
	// 显示的名字与标签完全一致，不会变成另一个 id 后缀。
	title := strings.TrimSpace(req.Title)
	if title == "" {
		base := req.Shell
		if i := strings.LastIndexAny(base, "/\\"); i >= 0 {
			base = base[i+1:]
		}
		if base == "" {
			base = "terminal"
		}
		if req.Origin == OriginAgent {
			suffix := id
			if len(suffix) > 4 {
				suffix = suffix[len(suffix)-4:]
			}
			title = base + " · " + suffix
		} else {
			title = base
		}
	}
	t := &managed{
		info: Info{
			ID:           id,
			Title:        title,
			Cwd:          req.Cwd,
			Shell:        req.Shell,
			Pid:          sess.Pid(),
			Cols:         req.Cols,
			Rows:         req.Rows,
			State:        StateRunning,
			CreatedAt:    now,
			Conversation: req.Conversation,
			Origin:       req.Origin,
			Control:      req.Control,
			SandboxMode:  req.SandboxMode,
		},
		sess:         sess,
		buf:          newOutputBuffer(m.opts.ScrollbackBytes),
		plain:        newPlainOutput(m.opts.MaxTextLines, m.opts.MaxTextBytes),
		subs:         make(map[*Attachment]struct{}),
		changed:      make(chan struct{}),
		lastActivity: now,
		lastOutputAt: now,
		lastDetach:   now,
		order:        m.nextOrder,
		wrapped:      req.Wrapped,
	}
	m.nextOrder++
	m.terms[id] = t
	info := t.info
	m.mu.Unlock()

	go m.readLoop(id, t)
	return info, nil
}

// Get 返回指定终端的信息快照。
func (m *Manager) Get(id string) (Info, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.terms[id]
	if !ok {
		return Info{}, false
	}
	return cloneInfo(t.info), true
}

// List 返回当前保留的全部终端（按创建顺序）。
func (m *Manager) List() []Info {
	m.mu.Lock()
	items := make([]*managed, 0, len(m.terms))
	for _, t := range m.terms {
		items = append(items, t)
	}
	sort.Slice(items, func(i, j int) bool { return items[i].order < items[j].order })
	out := make([]Info, 0, len(items))
	for _, t := range items {
		out = append(out, cloneInfo(t.info))
	}
	m.mu.Unlock()
	return out
}

// Count 返回当前终端槽位占用（含尚未完成的创建）。
func (m *Manager) Count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.terms) + m.pending
}

// SetConversation 更新终端所属对话（新对话页落地成真实对话后调用）。
func (m *Manager) SetConversation(id, conversation string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.terms[id]
	if !ok {
		return false
	}
	t.info.Conversation = conversation
	return true
}

// RekeyConversation 在 `/clear` 换会话 id 时把终端归属一起搬走。
func (m *Manager) RekeyConversation(from, to string) int {
	if from == "" || to == "" || from == to {
		return 0
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, t := range m.terms {
		if t.info.Conversation == from {
			t.info.Conversation = to
			n++
		}
	}
	return n
}

// CloseConversation 结束某条对话拥有的全部终端（删除 / 归档对话时调用）。
func (m *Manager) CloseConversation(conversation string) int {
	if conversation == "" {
		return 0
	}
	m.mu.Lock()
	ids := make([]string, 0, 4)
	for id, t := range m.terms {
		if t.info.Conversation == conversation {
			ids = append(ids, id)
		}
	}
	m.mu.Unlock()
	for _, id := range ids {
		_ = m.Close(id)
	}
	return len(ids)
}

// Attach 为一条 WebSocket 连接建立到终端的附着。
//
// 新附着会成为可写连接（最新连接持有输入权），原有可写连接收到只读状态事件。
// 已退出的终端返回只带重放输出与 exit 事件的附着。
func (m *Manager) Attach(id string) (*Attachment, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.terms[id]
	if !ok || t.closing {
		return nil, ErrNotFound
	}
	a := &Attachment{
		ID:     id,
		Info:   cloneInfo(t.info),
		Replay: t.buf.snapshot(),
		m:      m,
		t:      t,
		events: make(chan Event, 64),
	}
	a.Events = a.events
	if t.info.State == StateRunning {
		t.subs[a] = struct{}{}
		t.writer = a
		a.Writable = true
		t.lastActivity = m.opts.Now()
		m.broadcastStateLocked(t)
		return a, nil
	}
	// 已退出：把退出事件排进队列后关闭，调用方读完后正常结束 WS。
	code := 0
	if t.info.ExitCode != nil {
		code = *t.info.ExitCode
	}
	a.closed = true
	a.events <- Event{Kind: EventExit, Info: cloneInfo(t.info), Code: code}
	close(a.events)
	return a, nil
}

// Write 把输入写入终端（只有可写连接能写；不参与 agent 终端的接管判定）。
func (m *Manager) Write(a *Attachment, data []byte) error { return m.Input(a, data, false) }

// Input 写入用户输入；typed 为真且终端由 agent 创建、仍由 agent 控制时，先把
// 控制权转给用户，再写入（与 DSH 的「第一次键入即接管」同一时序）。
func (m *Manager) Input(a *Attachment, data []byte, typed bool) error {
	if a == nil || a.m != m || len(data) == 0 {
		return nil
	}
	m.mu.Lock()
	t := a.t
	if t == nil || a.closed {
		m.mu.Unlock()
		return ErrNotFound
	}
	if t.info.State != StateRunning {
		m.mu.Unlock()
		return ErrNotRunning
	}
	if t.writer != a {
		m.mu.Unlock()
		return ErrReadOnly
	}
	if typed && t.info.Origin == OriginAgent && t.info.Control == ControlAgent {
		t.info.Control = ControlUser
		m.broadcastStateLocked(t)
	}
	t.lastActivity = m.opts.Now()
	sess := t.sess
	m.mu.Unlock()

	t.writeMu.Lock()
	defer t.writeMu.Unlock()
	_, err := sess.Write(data)
	return err
}

// Resize 调整终端尺寸（只有可写连接能改，并广播给其他附着者）。
func (m *Manager) Resize(a *Attachment, cols, rows uint16) error {
	if a == nil || a.m != m {
		return nil
	}
	cols, rows = clampSize(cols, rows)
	m.mu.Lock()
	t := a.t
	if t == nil || a.closed {
		m.mu.Unlock()
		return ErrNotFound
	}
	if t.info.State != StateRunning {
		m.mu.Unlock()
		return ErrNotRunning
	}
	if t.writer != a {
		m.mu.Unlock()
		return ErrReadOnly
	}
	t.lastActivity = m.opts.Now()
	sess := t.sess
	m.mu.Unlock()

	t.writeMu.Lock()
	err := sess.Resize(cols, rows)
	t.writeMu.Unlock()
	if err != nil {
		return err
	}
	m.mu.Lock()
	if cur, ok := m.terms[a.ID]; ok && cur == t && !t.closing && t.info.State == StateRunning {
		t.info.Cols = cols
		t.info.Rows = rows
		m.broadcastStateLocked(t)
	}
	m.mu.Unlock()
	return nil
}

// Takeover 把输入权交给当前连接。
func (m *Manager) Takeover(a *Attachment) {
	if a == nil || a.m != m {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	t := a.t
	if t == nil || a.closed || t.info.State != StateRunning || t.writer == a {
		return
	}
	t.writer = a
	t.lastActivity = m.opts.Now()
	m.broadcastStateLocked(t)
}

// Detach 移除附着；终端保持运行，最后一个附着离开时开始计入空闲回收。
func (m *Manager) Detach(a *Attachment) {
	if a == nil || a.m != m {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	t := a.t
	if t == nil || a.closed {
		return
	}
	wasWriter := t.writer == a
	m.dropLocked(t, a)
	t.lastDetach = m.opts.Now()
	if wasWriter && len(t.subs) > 0 {
		m.broadcastStateLocked(t)
	}
}

// Close 结束终端并移除记录；等待进程树清理完成。
func (m *Manager) Close(id string) error {
	m.mu.Lock()
	t, ok := m.terms[id]
	if !ok {
		m.mu.Unlock()
		return ErrNotFound
	}
	if t.closing {
		m.mu.Unlock()
		return nil
	}
	t.closing = true
	delete(m.terms, id)
	t.writer = nil
	m.notifyLocked(t)
	for a := range t.subs {
		if !a.closed {
			a.closed = true
			close(a.events)
		}
		delete(t.subs, a)
	}
	sess := t.sess
	m.mu.Unlock()

	if sess != nil {
		return sess.Close()
	}
	return nil
}

func (m *Manager) readLoop(id string, t *managed) {
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		buf := make([]byte, 32<<10)
		for {
			n, err := t.sess.Read(buf)
			if n > 0 {
				data := make([]byte, n)
				copy(data, buf[:n])
				m.onOutput(id, t, data)
			}
			if err != nil {
				return
			}
		}
	}()

	// 顶层 shell 退出不等同于 PTY 从端全部关闭：后台子进程（如 `nohup ... &`）
	// 可能继续持有从设备，让 master.Read 一直不返回。所以以 shell 的 Wait 为准，
	// 先给读循环一点时间排空已缓冲输出，再关闭会话并上报 exited。
	_ = t.sess.Wait()
	code := t.sess.ExitCode()
	select {
	case <-readDone:
	case <-time.After(m.opts.exitDrainGrace):
	}
	_ = t.sess.Close()
	select {
	case <-readDone:
	case <-time.After(time.Second):
	}
	m.onExit(id, t, code)
}

func (m *Manager) onOutput(id string, t *managed, data []byte) {
	m.mu.Lock()
	cur, ok := m.terms[id]
	if !ok || cur != t || t.closing || t.info.State != StateRunning {
		m.mu.Unlock()
		return
	}
	t.buf.append(data)
	if t.plain != nil {
		t.plain.append(data)
	}
	now := m.opts.Now()
	t.lastActivity = now
	t.lastOutputAt = now
	m.notifyLocked(t)
	ev := Event{Kind: EventOutput, Data: data}
	var drops []*Attachment
	for a := range t.subs {
		if !sendEventLocked(a, ev) {
			drops = append(drops, a)
		}
	}
	for _, a := range drops {
		m.dropLocked(t, a)
	}
	m.mu.Unlock()
}

func (m *Manager) onExit(id string, t *managed, code int) {
	m.mu.Lock()
	cur, ok := m.terms[id]
	if !ok || cur != t || t.closing {
		m.mu.Unlock()
		return
	}
	t.info.State = StateExited
	c := code
	t.info.ExitCode = &c
	t.lastActivity = m.opts.Now()
	t.writer = nil
	m.notifyLocked(t)
	for a := range t.subs {
		if !a.closed {
			ev := Event{Kind: EventExit, Info: cloneInfo(t.info), Code: code}
			select {
			case a.events <- ev:
			default:
			}
			a.closed = true
			close(a.events)
		}
		delete(t.subs, a)
	}
	m.mu.Unlock()
}

func (m *Manager) broadcastStateLocked(t *managed) {
	var drops []*Attachment
	for a := range t.subs {
		ev := Event{Kind: EventState, Info: cloneInfo(t.info), Writable: t.writer == a}
		if !sendEventLocked(a, ev) {
			drops = append(drops, a)
		}
	}
	for _, a := range drops {
		m.dropLocked(t, a)
	}
}

func sendEventLocked(a *Attachment, ev Event) bool {
	if a.closed {
		return false
	}
	select {
	case a.events <- ev:
		return true
	default:
		return false
	}
}

func (m *Manager) dropLocked(t *managed, a *Attachment) {
	if a.closed {
		return
	}
	a.closed = true
	close(a.events)
	delete(t.subs, a)
	if t.writer == a {
		t.writer = nil
	}
	t.lastDetach = m.opts.Now()
}

// reapIdle 回收「无人附着、确认空闲满一个回收周期」的终端。
//
// 只统计没有附着者的终端；运行中的终端还要确认会话里没有除 shell 以外的
// 子进程（有命令在跑、后台任务、REPL 前台程序都算忙）。观察失败按未知处理：
// 宁可保留也不误杀。
func (m *Manager) reapIdle() {
	if m.opts.UnattendedTimeout < 0 {
		return
	}
	now := m.opts.Now()
	type candidate struct {
		id string
	}
	var candidates []candidate
	m.mu.Lock()
	for id, t := range m.terms {
		if t.closing || len(t.subs) > 0 {
			continue
		}
		base := t.lastActivity
		if t.lastDetach.After(base) {
			base = t.lastDetach
		}
		if now.Sub(base) >= m.opts.UnattendedTimeout {
			candidates = append(candidates, candidate{id: id})
		}
	}
	m.mu.Unlock()

	for _, c := range candidates {
		m.mu.Lock()
		t, ok := m.terms[c.id]
		if !ok || t.closing || len(t.subs) > 0 {
			m.mu.Unlock()
			continue
		}
		state := t.info.State
		pid := t.info.Pid
		shell := t.info.Shell
		wrapped := t.wrapped
		m.mu.Unlock()
		if state == StateRunning {
			if pid <= 0 {
				continue
			}
			busy, err := m.opts.ActivityCheck(pid, shell, wrapped)
			if err != nil || busy {
				continue
			}
		}
		// 观察期间可能有人重新连上来或刚产生新输出，再核一次空闲条件。
		now = m.opts.Now()
		m.mu.Lock()
		t, ok = m.terms[c.id]
		if !ok || t.closing || len(t.subs) > 0 {
			m.mu.Unlock()
			continue
		}
		base := t.lastActivity
		if t.lastDetach.After(base) {
			base = t.lastDetach
		}
		if now.Sub(base) < m.opts.UnattendedTimeout {
			m.mu.Unlock()
			continue
		}
		m.mu.Unlock()
		_ = m.Close(c.id)
	}
}

// notifyLocked 唤醒等待终端输出/状态变化的发送操作。
func (m *Manager) notifyLocked(t *managed) {
	if t.changed == nil {
		return
	}
	close(t.changed)
	t.changed = make(chan struct{})
}

func (m *Manager) lookupAgentLocked(conversation, id string) (*managed, error) {
	t, ok := m.terms[id]
	if !ok {
		return nil, ErrNotFound
	}
	if t.info.Origin != OriginAgent {
		return nil, ErrForeign
	}
	if conversation == "" || t.info.Conversation != conversation {
		return nil, ErrForeign
	}
	if t.info.AgentReleased {
		return nil, ErrNotFound
	}
	return t, nil
}

// AgentList 列出某条对话拥有且仍由 agent 使用的终端；用户接管后交还前也仍列出
// （control 字段会显示 user），被 agent 放弃的终端不再出现。
func (m *Manager) AgentList(conversation string) []Info {
	m.mu.Lock()
	defer m.mu.Unlock()
	var items []*managed
	for _, t := range m.terms {
		if t.info.Origin != OriginAgent || t.info.Conversation != conversation || t.info.AgentReleased {
			continue
		}
		items = append(items, t)
	}
	sort.Slice(items, func(i, j int) bool { return items[i].order < items[j].order })
	out := make([]Info, 0, len(items))
	for _, t := range items {
		out = append(out, cloneInfo(t.info))
	}
	return out
}

// AgentRead 读取 agent 自有终端的一页纯文本；用户接管后仍可读，关闭/放弃后拒绝。
func (m *Manager) AgentRead(conversation, id string, offset, count, maxBytes int) (TextPage, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, err := m.lookupAgentLocked(conversation, id)
	if err != nil {
		return TextPage{}, err
	}
	if t.plain == nil {
		return TextPage{}, ErrNotFound
	}
	if maxBytes <= 0 {
		maxBytes = m.opts.MaxReadBytes
	}
	return t.plain.page(offset, count, maxBytes), nil
}

// AgentSend 向 agent 自有终端发送输入并等待就绪/静默/超时/退出。
//
// 同一终端同一时间只允许一个活跃发送；写入前再次核对控制权，避免用户刚刚接管
// 之后 agent 的输入仍落进终端。等待返回的文本是本次发送开始后产生的纯文本投影。
func (m *Manager) AgentSend(ctx context.Context, conversation, id, text string, submit bool) (AgentSendResult, error) {
	m.mu.Lock()
	t, err := m.lookupAgentLocked(conversation, id)
	if err != nil {
		m.mu.Unlock()
		return AgentSendResult{}, err
	}
	if t.info.State != StateRunning {
		m.mu.Unlock()
		return AgentSendResult{}, ErrNotRunning
	}
	if t.info.Control != ControlAgent {
		m.mu.Unlock()
		return AgentSendResult{}, ErrTakenOver
	}
	if t.activeSend {
		m.mu.Unlock()
		return AgentSendResult{}, ErrSendActive
	}
	t.activeSend = true
	mark := t.plain.mark()
	start := m.opts.Now()
	t.lastActivity = start
	m.mu.Unlock()
	defer func() {
		m.mu.Lock()
		t.activeSend = false
		m.mu.Unlock()
	}()

	input := text
	if submit {
		input += "\r"
	}
	if input != "" {
		t.writeMu.Lock()
		m.mu.Lock()
		cur, ok := m.terms[id]
		if !ok || cur != t || t.info.State != StateRunning {
			m.mu.Unlock()
			t.writeMu.Unlock()
			return AgentSendResult{}, ErrNotRunning
		}
		if t.info.Control != ControlAgent {
			m.mu.Unlock()
			t.writeMu.Unlock()
			return AgentSendResult{}, ErrTakenOver
		}
		sess := t.sess
		m.mu.Unlock()
		_, werr := sess.Write([]byte(input))
		t.writeMu.Unlock()
		if werr != nil {
			return AgentSendResult{}, werr
		}
	}

	for {
		m.mu.Lock()
		cur, ok := m.terms[id]
		if !ok || cur != t || t.closing {
			m.mu.Unlock()
			return m.settleAgentSend(t, mark, "session_exit", StateExited), nil
		}
		state := t.info.State
		exitCode := cloneExit(t.info.ExitCode)
		now := m.opts.Now()
		lastOut := t.lastOutputAt
		if lastOut.Before(start) {
			lastOut = start
		}
		silence := now.Sub(lastOut)
		elapsed := now.Sub(start)
		ch := t.changed
		pid := t.info.Pid
		shell := t.info.Shell
		wrapped := t.wrapped
		m.mu.Unlock()

		if state != StateRunning {
			res := m.settleAgentSend(t, mark, "session_exit", state)
			res.ExitCode = exitCode
			return res, nil
		}
		if silence >= m.opts.PromptSilence && m.opts.ForegroundCheck(pid, shell, wrapped) {
			return m.settleAgentSend(t, mark, "stdin_read", state), nil
		}
		if silence >= m.opts.IdleSilence {
			return m.settleAgentSend(t, mark, "inferred_idle", state), nil
		}
		if elapsed >= m.opts.SendTimeout {
			return m.settleAgentSend(t, mark, "timeout", state), nil
		}

		wait := m.opts.SendTimeout - elapsed
		if d := m.opts.PromptSilence - silence; d > 0 && d < wait {
			wait = d
		}
		if d := m.opts.IdleSilence - silence; d > 0 && d < wait {
			wait = d
		}
		if wait < time.Millisecond {
			wait = time.Millisecond
		}
		timer := time.NewTimer(wait)
		select {
		case <-ch:
			timer.Stop()
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return m.settleAgentSend(t, mark, "timeout", state), nil
		}
	}
}

func (m *Manager) settleAgentSend(t *managed, mark int, reason string, state State) AgentSendResult {
	m.mu.Lock()
	defer m.mu.Unlock()
	text := ""
	truncated := false
	if t.plain != nil {
		text, truncated = t.plain.since(mark)
	}
	if max := m.opts.MaxReadBytes; max > 0 && len(text) > max {
		text = tailBytesInString(text, max)
		truncated = true
	}
	if state == "" {
		state = t.info.State
	}
	return AgentSendResult{
		Text:       text,
		WaitReason: reason,
		State:      state,
		ExitCode:   cloneExit(t.info.ExitCode),
		Truncated:  truncated,
	}
}

// AgentClose 让 agent 关闭自己的终端：仍由 agent 控制时结束进程；已被用户接管时
// 只释放归属（AgentReleased），进程继续归用户使用且不能再交还。
func (m *Manager) AgentClose(conversation, id string) (string, error) {
	m.mu.Lock()
	t, err := m.lookupAgentLocked(conversation, id)
	if err != nil {
		m.mu.Unlock()
		return "", err
	}
	if t.info.Control != ControlAgent {
		t.info.AgentReleased = true
		t.info.Control = ControlUser
		m.broadcastStateLocked(t)
		m.mu.Unlock()
		return "released", nil
	}
	m.mu.Unlock()
	if err := m.Close(id); err != nil && !errors.Is(err, ErrNotFound) {
		return "", err
	}
	return "closed", nil
}

// HandBack 按人的请求把已接管的 agent 终端交还；前台不是 shell 且未确认时返回
// needs-confirmation（不改变状态）。
func (m *Manager) HandBack(id string, confirmed bool) (string, error) {
	m.mu.Lock()
	t, ok := m.terms[id]
	if !ok {
		m.mu.Unlock()
		return "", ErrNotFound
	}
	if t.info.Origin != OriginAgent || t.info.AgentReleased || t.info.State != StateRunning {
		m.mu.Unlock()
		return "unavailable", nil
	}
	if t.info.Control == ControlAgent {
		m.mu.Unlock()
		return "returned", nil
	}
	pid := t.info.Pid
	shell := t.info.Shell
	wrapped := t.wrapped
	m.mu.Unlock()

	if !confirmed && !m.opts.ForegroundCheck(pid, shell, wrapped) {
		return "needs-confirmation", nil
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok = m.terms[id]
	if !ok {
		return "", ErrNotFound
	}
	if t.info.Origin != OriginAgent || t.info.AgentReleased || t.info.State != StateRunning {
		return "unavailable", nil
	}
	if t.info.Control == ControlAgent {
		return "returned", nil
	}
	t.info.Control = ControlAgent
	m.broadcastStateLocked(t)
	return "returned", nil
}

func cloneExit(code *int) *int {
	if code == nil {
		return nil
	}
	v := *code
	return &v
}

func cloneInfo(info Info) Info {
	if info.ExitCode != nil {
		v := *info.ExitCode
		info.ExitCode = &v
	}
	return info
}

func newTerminalID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return "t-" + hex.EncodeToString(b[:]), nil
}
