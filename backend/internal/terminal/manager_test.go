package terminal

import (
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
		opts.startPTY = func(string, string, uint16, uint16) (ptySession, error) {
			p := newFakePTY(4242)
			created = p
			return p, nil
		}
	}
	if opts.ActivityCheck == nil {
		opts.ActivityCheck = func(int) (bool, error) { return false, nil }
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
		ActivityCheck:     func(int) (bool, error) { return busy, nil },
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
