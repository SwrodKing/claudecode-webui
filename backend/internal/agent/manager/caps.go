package manager

import (
	"context"
	"os/exec"
	"strings"
	"time"
)

// supportsFlag 探测 claude 二进制是否认识某个命令行参数（按二进制路径 + 参数缓存）。
//
// 为什么需要：面板可以切换 claude 版本，而 --forward-subagent-text 只有较新版本才有；
// 给旧版本传未知参数会让进程直接起不来，表现成「会话启动失败」，很难看出原因。
// 探测成本是一次 `claude --help`（几毫秒到几百毫秒），每个版本只做一次。
//
// 只有「探测成功但输出里没有这个参数」才缓存 false。`--help` 自己失败（5s 超时、
// ETXTBSY、权限）时**不缓存**：否则一次偶然失败会被记成「该版本不支持」，
// 子代理正文从此静默不转发，直到进程重启。
func (m *Manager) supportsFlag(bin, flag string) bool {
	key := bin + "\x00" + flag
	m.capMu.Lock()
	if v, ok := m.caps[key]; ok {
		m.capMu.Unlock()
		return v
	}
	// **同一个 flag 的并发探测要合并**：冷启动时用户可能一次点开 6 条对话，每个
	// createOnce 各自探测 5 个 flag。不合并的话会同时拉起最多 30 个
	// `claude --help`（Bun 打包的单文件，每个几百毫秒、瞬时内存翻几倍），任何
	// 一个因内存压力失败，那一次会话就少一个能力（不缓存失败，但这一次已经生效）。
	if inflight, ok := m.capInflight[key]; ok {
		m.capMu.Unlock()
		<-inflight
		m.capMu.Lock()
		v := m.caps[key]
		m.capMu.Unlock()
		return v
	}
	ch := make(chan struct{})
	if m.capInflight == nil {
		m.capInflight = map[string]chan struct{}{}
	}
	m.capInflight[key] = ch
	m.capMu.Unlock()

	defer func() {
		m.capMu.Lock()
		delete(m.capInflight, key)
		m.capMu.Unlock()
		close(ch)
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, bin, "--help").CombinedOutput()
	ok := err == nil && strings.Contains(string(out), flag)
	if err != nil {
		// 探测本身失败不缓存（见文件头）：等待者读到的也是零值 false，但下次会重试。
		return false
	}

	m.capMu.Lock()
	m.caps[key] = ok
	m.capMu.Unlock()
	return ok
}
