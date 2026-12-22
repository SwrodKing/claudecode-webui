package timeline

import (
	"errors"
	"fmt"
	"os"
	"syscall"
)

// lockPath 返回某个对话的时间线锁文件路径。任务树与报告共用同一把锁：
// 两个进程（mcp-timeline 子进程与主进程网关/调度器）都按同一顺序拿它，
// 避免「读-改-写」互相覆盖。
func lockPath(dataDir, key string) string {
	return FilePath(dataDir, key) + ".lock"
}

func withLock(dataDir, key string, fn func() error) error {
	if dataDir == "" || key == "" {
		return errors.New("timeline: 缺少数据目录或对话 key")
	}
	if err := os.MkdirAll(Dir(dataDir), 0o700); err != nil {
		return fmt.Errorf("timeline: 创建目录: %w", err)
	}
	f, err := os.OpenFile(lockPath(dataDir, key), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return fmt.Errorf("timeline: 打开锁文件: %w", err)
	}
	defer f.Close()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		return fmt.Errorf("timeline: 加锁: %w", err)
	}
	defer func() { _ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN) }()
	return fn()
}

// Update 在跨进程文件锁保护下读取 → 修改 → 原子写回一份时间线状态。
//
// MCP 子进程、网关的用户操作与报告调度器都走这里；任何一方都不能再自己
// Load 后直接 Save，否则与另一进程并发时会丢更新。
func Update(dataDir, key string, fn func(*State) error) (State, error) {
	var updated State
	err := withLock(dataDir, key, func() error {
		state, err := loadUnlocked(dataDir, key)
		if err != nil {
			return err
		}
		if err := fn(&state); err != nil {
			return err
		}
		if err := saveUnlocked(dataDir, key, state); err != nil {
			return err
		}
		updated = state
		return nil
	})
	if err != nil {
		return State{}, err
	}
	return updated, nil
}
