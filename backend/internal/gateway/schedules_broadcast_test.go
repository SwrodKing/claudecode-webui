package gateway

import (
	"context"
	"os"
	"testing"
	"time"

	"ccweb/backend/internal/schedule"
)

// taskForTest 造一条最小可用的任务（只有名称 / 内容 / 目标 / 规则）。
func taskForTest(root, name string) schedule.Task {
	return schedule.Task{
		Name:      name,
		Prompt:    "跑一遍测试",
		Workspace: root,
		Target:    schedule.Target{Kind: schedule.TargetNewEach},
		Rule:      schedule.Rule{Kind: schedule.KindDaily, Time: "09:00"},
	}
}

// openOtherScheduleStore 用同一个路径再开一份 Store：模拟另一个进程
// （`ccweb mcp-ccweb` 子命令），不复用 f.store 那份带 mtime 缓存的内存状态。
func openOtherScheduleStore(path string) (*schedule.Store, error) {
	return schedule.Open(path)
}

// schedules.json 变了要推一条 `schedules.changed`，否则别的设备上「刚建的任务」
// 永远不出现（`useScheduleStore.load()` 只在打开那一页时调一次）。
//
// 这一条盯的是**主进程的循环**（`StartSchedulesWatchLoop`）：它统一覆盖三种写入方
// —— 面板 HTTP、调度器投递记账、以及 `ccweb mcp-ccweb` 子进程（模型建的提醒，
// 另一个进程直接写文件，推不出来，只能靠主进程盯文件）。
func TestSchedulesWatchLoopBroadcastsOnFileChange(t *testing.T) {
	f := newSchedServer(t)
	rec := &recClient{}
	f.srv.d.Hub.Subscribe(systemTopic, rec)

	prev := schedulesWatchInterval
	schedulesWatchInterval = 20 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		f.srv.StartSchedulesWatchLoop(ctx)
	}()
	// 先等循环退出再恢复包级变量，否则 -race 会抓到「测试收尾改 interval，
	// 循环 goroutine 还在读」。
	t.Cleanup(func() {
		cancel()
		<-done
		schedulesWatchInterval = prev
	})

	// 建任务会改 schedules.json：循环发现指纹变了就推。
	if _, err := f.store.Create(taskForTest(f.root, "每日巡检")); err != nil {
		t.Fatalf("Create: %v", err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if countKind(rec.take(), "schedules.changed") > 0 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("schedules.json 变了却没有推 schedules.changed")
}

// 文件没变就不推：一个 3 秒循环，每轮都推等于给每个连接每 3 秒发一次无意义的刷新。
func TestSchedulesWatchLoopSilentWhenUnchanged(t *testing.T) {
	f := newSchedServer(t)
	rec := &recClient{}
	f.srv.d.Hub.Subscribe(systemTopic, rec)

	prev := schedulesWatchInterval
	schedulesWatchInterval = 20 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		f.srv.StartSchedulesWatchLoop(ctx)
	}()
	// 先等循环退出再恢复包级变量，否则 -race 会抓到「测试收尾改 interval，
	// 循环 goroutine 还在读」。
	t.Cleanup(func() {
		cancel()
		<-done
		schedulesWatchInterval = prev
	})

	time.Sleep(200 * time.Millisecond)
	if n := countKind(rec.take(), "schedules.changed"); n != 0 {
		t.Fatalf("文件没变不该推，得到 %d 条", n)
	}
}

// 另一个进程（`ccweb mcp-ccweb`）直接写文件同样要推：它是模型建任务走的那条路。
func TestSchedulesWatchLoopCatchesExternalWrite(t *testing.T) {
	f := newSchedServer(t)
	rec := &recClient{}
	f.srv.d.Hub.Subscribe(systemTopic, rec)

	prev := schedulesWatchInterval
	schedulesWatchInterval = 20 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		f.srv.StartSchedulesWatchLoop(ctx)
	}()
	// 先等循环退出再恢复包级变量，否则 -race 会抓到「测试收尾改 interval，
	// 循环 goroutine 还在读」。
	t.Cleanup(func() {
		cancel()
		<-done
		schedulesWatchInterval = prev
	})
	time.Sleep(100 * time.Millisecond) // 基线

	// 模拟子进程：另一个 Store 实例（不复用 f.store，它缓存着 mtime）。
	other, err := openOtherScheduleStore(f.store.Path())
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if _, err := other.Create(taskForTest(f.root, "模型建的提醒")); err != nil {
		t.Fatalf("Create: %v", err)
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if countKind(rec.take(), "schedules.changed") > 0 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("另一个进程写了 schedules.json 却没推")
}

// 文件不存在 → 有了，也是一次变化（空串 ≠ 非空串）。
func TestSchedulesFingerprintMissingFile(t *testing.T) {
	path := t.TempDir() + "/nope.json"
	if got := schedulesFingerprint(path); got != "" {
		t.Fatalf("缺失文件指纹应为空串，得到 %q", got)
	}
	if err := os.WriteFile(path, []byte(`{"version":1,"tasks":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := schedulesFingerprint(path); got == "" {
		t.Fatal("文件出现之后指纹不能还是空串")
	}
}
