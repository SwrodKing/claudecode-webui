package terminal

import (
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakePTY struct {
	mu       sync.Mutex
	out      chan []byte
	writes   [][]byte
	resizes  [][2]uint16
	closed   bool
	exited   chan struct{}
	exitOnce sync.Once
	code     int
	pid      int
	readStop chan struct{}
	stopOnce sync.Once
}

func newFakePTY(pid int) *fakePTY {
	return &fakePTY{
		out:      make(chan []byte, 32),
		exited:   make(chan struct{}),
		pid:      pid,
		readStop: make(chan struct{}),
	}
}

func (f *fakePTY) Push(data string) {
	f.out <- []byte(data)
}

func (f *fakePTY) Read(p []byte) (int, error) {
	select {
	case data, ok := <-f.out:
		if !ok {
			return 0, io.EOF
		}
		if len(data) > len(p) {
			// 测试里都用小块；超长时保留剩余不现实，直接截断也可，但这里不允许发生。
			return 0, errors.New("fakePTY: chunk too large")
		}
		return copy(p, data), nil
	case <-f.readStop:
		return 0, io.EOF
	}
}

func (f *fakePTY) Write(p []byte) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.writes = append(f.writes, append([]byte(nil), p...))
	return len(p), nil
}

func (f *fakePTY) Resize(cols, rows uint16) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.resizes = append(f.resizes, [2]uint16{cols, rows})
	return nil
}

func (f *fakePTY) Wait() error {
	<-f.exited
	return nil
}

func (f *fakePTY) Done() <-chan struct{} { return f.exited }

func (f *fakePTY) ExitCode() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.code
}

func (f *fakePTY) Pid() int { return f.pid }

func (f *fakePTY) Close() error {
	f.mu.Lock()
	f.closed = true
	f.mu.Unlock()
	f.stopOnce.Do(func() { close(f.readStop) })
	f.exitOnce.Do(func() { close(f.exited) })
	return nil
}

func (f *fakePTY) Exit(code int) {
	f.mu.Lock()
	f.code = code
	f.mu.Unlock()
	f.stopOnce.Do(func() { close(f.readStop) })
	f.exitOnce.Do(func() { close(f.exited) })
}

// ExitShell 只结束顶层 shell（对应后台子进程仍持有 PTY 从端的场景）：
// Wait 返回、ExitCode 可取，但 Read 仍阻塞在打开的输出通道上。
func (f *fakePTY) ExitShell(code int) {
	f.mu.Lock()
	f.code = code
	f.mu.Unlock()
	f.exitOnce.Do(func() { close(f.exited) })
}

func (f *fakePTY) Writes() [][]byte {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([][]byte, len(f.writes))
	copy(out, f.writes)
	return out
}

func (f *fakePTY) Resizes() [][2]uint16 {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([][2]uint16, len(f.resizes))
	copy(out, f.resizes)
	return out
}

func (f *fakePTY) Closed() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.closed
}

func managerBuffer(m *Manager, id string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	t, ok := m.terms[id]
	if !ok {
		return ""
	}
	return string(t.buf.snapshot())
}

func waitBuffer(t *testing.T, m *Manager, id, want string) {
	t.Helper()
	waitFor(t, "缓冲包含 "+want, func() bool {
		return strings.Contains(managerBuffer(m, id), want)
	})
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("等待超时: %s", what)
}

func newTestManager(t *testing.T, opts Options) (*Manager, **fakePTY) {
	t.Helper()
	var created *fakePTY
	if opts.startPTY == nil {
		opts.startPTY = func(CreateRequest) (ptySession, error) {
			p := newFakePTY(4242)
			created = p
			return p, nil
		}
	}
	if opts.ActivityCheck == nil {
		opts.ActivityCheck = func(int, string, bool) (bool, error) { return false, nil }
	}
	if opts.SweepInterval == 0 {
		opts.SweepInterval = time.Hour
	}
	if opts.UnattendedTimeout == 0 {
		opts.UnattendedTimeout = -1 // 测试默认不自动回收；需要的用例自己设
	}
	m := NewManager(opts)
	t.Cleanup(m.CloseAll)
	return m, &created
}

func TestSpawnKeepsTitleAndFillsFallback(t *testing.T) {
	m, _ := newTestManager(t, Options{})
	named, err := m.Spawn(CreateRequest{
		Shell: "/bin/bash", Cwd: "/tmp", Title: "bash 2",
		Origin: OriginUser, Control: ControlUser,
	})
	if err != nil {
		t.Fatal(err)
	}
	if named.Title != "bash 2" {
		t.Fatalf("Title = %q, want %q", named.Title, "bash 2")
	}
	user, err := m.Spawn(CreateRequest{Shell: "/bin/bash", Cwd: "/tmp"})
	if err != nil {
		t.Fatal(err)
	}
	if user.Title != "bash" {
		t.Fatalf("用户终端缺省标题 = %q, want bash", user.Title)
	}
	agent, err := m.Spawn(CreateRequest{
		Shell: "/bin/bash", Cwd: "/tmp", Origin: OriginAgent, Control: ControlAgent,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(agent.Title, "bash · ") || len(agent.Title) != len("bash · ")+4 {
		t.Fatalf("agent 终端缺省标题 = %q, want bash · <4位id>", agent.Title)
	}
}

func TestManagerCreateAttachReplayAndWriterControl(t *testing.T) {
	m, ptyRef := newTestManager(t, Options{MaxTerminals: 2})
	info, err := m.Create("/bin/sh", "/tmp", 80, 24, "conv-1")
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	if info.ID == "" || info.State != StateRunning || info.Conversation != "conv-1" {
		t.Fatalf("info = %+v", info)
	}
	pty := *ptyRef
	pty.Push("hello ")
	waitBuffer(t, m, info.ID, "hello ")
	first, err := m.Attach(info.ID)
	if err != nil {
		t.Fatalf("Attach: %v", err)
	}
	if !strings.Contains(string(first.Replay), "hello ") {
		t.Fatalf("首次附着重放 = %q", first.Replay)
	}
	// 首个附着者成为可写连接。
	if !first.Writable {
		t.Fatal("首个附着应为可写")
	}
	if err := first.Write([]byte("ls\r")); err != nil {
		t.Fatalf("Write: %v", err)
	}
	if got := pty.Writes(); len(got) != 1 || string(got[0]) != "ls\r" {
		t.Fatalf("writes = %q", got)
	}

	pty.Push("world")
	waitBuffer(t, m, info.ID, "world")
	second, err := m.Attach(info.ID)
	if err != nil {
		t.Fatalf("second Attach: %v", err)
	}
	if !second.Writable {
		t.Fatal("新附着应接管可写权")
	}
	// 旧连接收到只读状态事件，且写入被拒绝。
	waitFor(t, "旧连接收到只读状态", func() bool {
		for _, ev := range drainEvents(first) {
			if ev.Kind == EventState && !ev.Writable {
				return true
			}
		}
		return false
	})
	if err := first.Write([]byte("x")); !errors.Is(err, ErrReadOnly) {
		t.Fatalf("旧连接写入应 ErrReadOnly，得到 %v", err)
	}
	if err := second.Write([]byte("pwd\r")); err != nil {
		t.Fatalf("新连接写入: %v", err)
	}
	if err := second.Resize(120, 40); err != nil {
		t.Fatalf("Resize: %v", err)
	}
	if got := pty.Resizes(); len(got) != 1 || got[0] != [2]uint16{120, 40} {
		t.Fatalf("resizes = %+v", got)
	}
	if cur, _ := m.Get(info.ID); cur.Cols != 120 || cur.Rows != 40 {
		t.Fatalf("info 尺寸未更新: %+v", cur)
	}

	// 旧连接抢回输入权。
	first.Takeover()
	waitFor(t, "first 收到可写状态", func() bool {
		for _, ev := range drainEvents(first) {
			if ev.Kind == EventState && ev.Writable {
				return true
			}
		}
		return false
	})
	if err := first.Write([]byte("again\r")); err != nil {
		t.Fatalf("Takeover 后写入: %v", err)
	}

	// 断开再附着：服务端终端与输出都在。
	first.Detach()
	second.Detach()
	pty.Push("after-detach")
	waitBuffer(t, m, info.ID, "after-detach")
	third, err := m.Attach(info.ID)
	if err != nil {
		t.Fatalf("third Attach: %v", err)
	}
	if !third.Writable {
		t.Fatal("重连应成为可写连接")
	}
	if !strings.Contains(string(third.Replay), "hello ") || !strings.Contains(string(third.Replay), "after-detach") {
		t.Fatalf("重连重放缺少历史输出: %q", third.Replay)
	}
	if cur, ok := m.Get(info.ID); !ok || cur.State != StateRunning {
		t.Fatalf("断开 WS 后终端应继续运行: %+v ok=%v", cur, ok)
	}
	third.Detach()
}

func drainEvents(a *Attachment) []Event {
	var out []Event
	for {
		select {
		case ev, ok := <-a.Events:
			if !ok {
				return out
			}
			out = append(out, ev)
		default:
			return out
		}
	}
}

func TestManagerExitKeepsReplayAndReportsCode(t *testing.T) {
	m, ptyRef := newTestManager(t, Options{})
	info, err := m.Create("/bin/sh", "/tmp", 80, 24, "")
	if err != nil {
		t.Fatal(err)
	}
	pty := *ptyRef
	pty.Push("bye")
	waitBuffer(t, m, info.ID, "bye")
	pty.Exit(7)
	waitFor(t, "终端标记为 exited", func() bool {
		cur, ok := m.Get(info.ID)
		return ok && cur.State == StateExited && cur.ExitCode != nil && *cur.ExitCode == 7
	})
	// 已退出终端仍可读取（重放 + 退出事件），但不再可写。
	late, err := m.Attach(info.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(late.Replay), "bye") {
		t.Fatalf("已退出终端重放 = %q", late.Replay)
	}
	if late.Writable {
		t.Fatal("已退出终端不应可写")
	}
	ev, ok := <-late.Events
	if !ok || ev.Kind != EventExit || ev.Code != 7 {
		t.Fatalf("退出事件 = %+v ok=%v", ev, ok)
	}
	if _, ok := <-late.Events; ok {
		t.Fatal("退出事件后通道应关闭")
	}
	if err := late.Write([]byte("x")); !errors.Is(err, ErrNotFound) && !errors.Is(err, ErrNotRunning) {
		t.Fatalf("已退出写入应被拒绝，得到 %v", err)
	}
}

func TestManagerLimitCloseAndConversationLifecycle(t *testing.T) {
	m, ptyRef := newTestManager(t, Options{MaxTerminals: 1})
	info, err := m.Create("/bin/sh", "/tmp", 80, 24, "conv-a")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.Create("/bin/sh", "/tmp", 80, 24, "conv-a"); !errors.Is(err, ErrLimit) {
		t.Fatalf("超限应 ErrLimit，得到 %v", err)
	}
	if m.Count() != 1 {
		t.Fatalf("Count = %d", m.Count())
	}
	m.SetConversation(info.ID, "conv-b")
	if m.RekeyConversation("conv-b", "conv-c") != 1 {
		t.Fatal("RekeyConversation 应更新归属")
	}
	if cur, _ := m.Get(info.ID); cur.Conversation != "conv-c" {
		t.Fatalf("conversation = %q", cur.Conversation)
	}
	if n := m.CloseConversation("conv-c"); n != 1 {
		t.Fatalf("CloseConversation = %d", n)
	}
	if _, ok := m.Get(info.ID); ok {
		t.Fatal("关闭后记录应移除")
	}
	if pty := *ptyRef; pty == nil || !pty.Closed() {
		t.Fatal("关闭应结束 PTY 进程")
	}
	if m.Count() != 0 {
		t.Fatalf("释放后 Count = %d", m.Count())
	}
	if _, err := m.Create("/bin/sh", "/tmp", 80, 24, ""); err != nil {
		t.Fatalf("释放后可再创建: %v", err)
	}
}

func TestManagerDetectsShellExitWhileChildHoldsPty(t *testing.T) {
	m, ptyRef := newTestManager(t, Options{exitDrainGrace: 10 * time.Millisecond})
	info, err := m.Create("/bin/sh", "/tmp", 80, 24, "")
	if err != nil {
		t.Fatal(err)
	}
	pty := *ptyRef
	att, err := m.Attach(info.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer att.Detach()
	pty.ExitShell(5)
	waitFor(t, "顶层 shell 退出后应标记 exited（即使从设备未关闭）", func() bool {
		cur, ok := m.Get(info.ID)
		return ok && cur.State == StateExited && cur.ExitCode != nil && *cur.ExitCode == 5
	})
}

func TestManagerReapIdleRespectsHoldersAndActivity(t *testing.T) {
	now := time.Unix(1000, 0)
	busy := false
	m, _ := newTestManager(t, Options{
		UnattendedTimeout: time.Minute,
		Now:               func() time.Time { return now },
		ActivityCheck:     func(int, string, bool) (bool, error) { return busy, nil },
	})
	info, err := m.Create("/bin/sh", "/tmp", 80, 24, "")
	if err != nil {
		t.Fatal(err)
	}
	att, err := m.Attach(info.ID)
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(2 * time.Hour)
	m.reapIdle()
	if _, ok := m.Get(info.ID); !ok {
		t.Fatal("有人附着的终端不应被回收")
	}
	att.Detach()
	busy = true
	now = now.Add(2 * time.Hour)
	m.reapIdle()
	if _, ok := m.Get(info.ID); !ok {
		t.Fatal("运行中/忙的终端不应被回收")
	}
	busy = false
	now = now.Add(2 * time.Hour)
	m.reapIdle()
	if _, ok := m.Get(info.ID); ok {
		t.Fatal("无附着且确认空闲超时后应被回收")
	}
}

func TestManagerAgentSendReadTakeoverHandBackAndRelease(t *testing.T) {
	foreground := false
	m, ptyRef := newTestManager(t, Options{
		PromptSilence:   10 * time.Millisecond,
		IdleSilence:     60 * time.Millisecond,
		SendTimeout:     300 * time.Millisecond,
		ForegroundCheck: func(int, string, bool) bool { return foreground },
	})
	info, err := m.Spawn(CreateRequest{
		Shell: "/bin/sh", Cwd: "/tmp", Cols: 80, Rows: 24,
		Conversation: "conv-1", Title: "dev",
		Origin: OriginAgent, Control: ControlAgent, SandboxMode: SandboxWorkspaceWrite,
	})
	if err != nil {
		t.Fatal(err)
	}
	if info.Origin != OriginAgent || info.Control != ControlAgent || info.SandboxMode != SandboxWorkspaceWrite {
		t.Fatalf("info = %+v", info)
	}
	att, err := m.Attach(info.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer att.Detach()
	pty := *ptyRef

	// 无输出一直静默且前台不在 shell：以 inferred_idle 结算。
	res, err := m.AgentSend(context.Background(), "conv-1", info.ID, "sleep 10", true)
	if err != nil {
		t.Fatalf("AgentSend: %v", err)
	}
	if res.WaitReason != "inferred_idle" || res.State != StateRunning {
		t.Fatalf("result = %+v", res)
	}
	if got := pty.Writes(); len(got) != 1 || string(got[0]) != "sleep 10\r" {
		t.Fatalf("pty writes = %q", got)
	}

	// 输出进入本次发送的增量，且在有输出后重置静默。
	foreground = true
	done := make(chan struct{})
	var sendRes AgentSendResult
	var sendErr error
	go func() {
		sendRes, sendErr = m.AgentSend(context.Background(), "conv-1", info.ID, "echo hi", true)
		close(done)
	}()
	waitFor(t, "pty 收到第二次写入", func() bool { return len(pty.Writes()) >= 2 })
	pty.Push("hi\r\n")
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("等待 AgentSend 超时")
	}
	if sendErr != nil {
		t.Fatalf("AgentSend: %v", sendErr)
	}
	if sendRes.WaitReason != "stdin_read" || !strings.Contains(sendRes.Text, "hi") {
		t.Fatalf("result = %+v", sendRes)
	}

	// terminal_read 分页可读，并带出总行数与范围。
	page, err := m.AgentRead("conv-1", info.ID, 0, 50, 4096)
	if err != nil {
		t.Fatalf("AgentRead: %v", err)
	}
	if page.TotalLines == 0 || !strings.Contains(page.Text, "hi") {
		t.Fatalf("page = %+v", page)
	}
	// 另一个对话不能操作这个终端。
	if _, err := m.AgentRead("conv-2", info.ID, 0, 50, 4096); !errors.Is(err, ErrForeign) {
		t.Fatalf("外对话读取应 ErrForeign，得到 %v", err)
	}

	// 人的第一条 typed 输入接管终端：之后 agent 不能再发，但仍能读。
	if err := att.Input([]byte("x"), true); err != nil {
		t.Fatalf("typed input: %v", err)
	}
	if cur, _ := m.Get(info.ID); cur.Control != ControlUser {
		t.Fatalf("control = %q", cur.Control)
	}
	if _, err := m.AgentSend(context.Background(), "conv-1", info.ID, "echo no", true); !errors.Is(err, ErrTakenOver) {
		t.Fatalf("接管后发送应 ErrTakenOver，得到 %v", err)
	}
	if _, err := m.AgentRead("conv-1", info.ID, 0, 50, 4096); err != nil {
		t.Fatalf("接管后仍应可读: %v", err)
	}
	// 列表仍列出该终端并标明 control=user。
	list := m.AgentList("conv-1")
	if len(list) != 1 || list[0].Control != ControlUser {
		t.Fatalf("AgentList = %+v", list)
	}

	// 前台不是 shell 时交还需要确认；确认后回到 agent 控制。
	foreground = false
	if outcome, err := m.HandBack(info.ID, false); err != nil || outcome != "needs-confirmation" {
		t.Fatalf("HandBack(false) = %q, %v", outcome, err)
	}
	foreground = true
	if outcome, err := m.HandBack(info.ID, false); err != nil || outcome != "returned" {
		t.Fatalf("HandBack(false, shell 前台) = %q, %v", outcome, err)
	}
	if cur, _ := m.Get(info.ID); cur.Control != ControlAgent {
		t.Fatalf("交还后 control = %q", cur.Control)
	}

	// 再次接管后由 agent 关闭：只释放归属，终端继续存在且不能再交还。
	if err := att.Input([]byte("y"), true); err != nil {
		t.Fatal(err)
	}
	outcome, err := m.AgentClose("conv-1", info.ID)
	if err != nil || outcome != "released" {
		t.Fatalf("AgentClose = %q, %v", outcome, err)
	}
	cur, ok := m.Get(info.ID)
	if !ok || !cur.AgentReleased || cur.Control != ControlUser {
		t.Fatalf("释放后 info = %+v ok=%v", cur, ok)
	}
	if len(m.AgentList("conv-1")) != 0 {
		t.Fatal("释放后不应再出现在 AgentList")
	}
	if outcome, _ := m.HandBack(info.ID, true); outcome != "unavailable" {
		t.Fatalf("释放后交还应 unavailable，得到 %q", outcome)
	}
	if _, err := m.AgentRead("conv-1", info.ID, 0, 50, 4096); !errors.Is(err, ErrNotFound) {
		t.Fatalf("释放后读取应 ErrNotFound，得到 %v", err)
	}
}

func TestManagerAgentCloseKillsTerminalAndSendIsExclusive(t *testing.T) {
	m, ptyRef := newTestManager(t, Options{
		PromptSilence: time.Hour,
		IdleSilence:   time.Hour,
		SendTimeout:   150 * time.Millisecond,
	})
	info, err := m.Spawn(CreateRequest{
		Shell: "/bin/sh", Cwd: "/tmp", Cols: 80, Rows: 24,
		Conversation: "conv-1", Origin: OriginAgent, Control: ControlAgent,
	})
	if err != nil {
		t.Fatal(err)
	}
	pty := *ptyRef
	// 第一次发送会等到 timeout；并发第二次发送应被拒绝。
	done := make(chan struct{})
	go func() {
		_, _ = m.AgentSend(context.Background(), "conv-1", info.ID, "long", true)
		close(done)
	}()
	waitFor(t, "第一次发送写入", func() bool { return len(pty.Writes()) == 1 })
	waitFor(t, "第二次发送报 ErrSendActive", func() bool {
		_, err := m.AgentSend(context.Background(), "conv-1", info.ID, "other", true)
		return errors.Is(err, ErrSendActive)
	})
	<-done
	outcome, err := m.AgentClose("conv-1", info.ID)
	if err != nil || outcome != "closed" {
		t.Fatalf("AgentClose = %q, %v", outcome, err)
	}
	if _, ok := m.Get(info.ID); ok {
		t.Fatal("关闭后终端应移除")
	}
	if !pty.Closed() {
		t.Fatal("关闭应结束 PTY")
	}
}
