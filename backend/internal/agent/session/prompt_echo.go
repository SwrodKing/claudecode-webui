// 最近几条 prompt.echo 的缓存：给迟连上来的订阅者从 session.snapshot 补齐用户气泡。
package session

import (
	"encoding/json"
	"sync"
)

// prompt.echo 不进会话的事件重放缓冲（它是网关直接 Hub.Broadcast 的），而进程
// 刚被拉起时（IM 投递 / 自动化任务 / 空闲回收后再投递），前端要等
// conversation.state 推送才去连会话 WS。广播落在「写 stdin 之后、WS 订阅建立
// 之前」时，正开着这条对话的设备收不到这条用户气泡——模型已经在回答，刷新
// 页面（转录回放）之后才看见。快照里带上它即可，前端按 `id`（= 转录 user 行的
// uuid）与转录回放去重。
//
// 有界：条数与字节数都封顶，避免长会话里每轮的大图 echo 一直占内存。
const (
	promptEchoMaxItems = 4
	promptEchoMaxBytes = 16 << 20
)

type promptEchoStore struct {
	mu    sync.Mutex
	items []json.RawMessage
	bytes int
}

// RecordPromptEcho 记下一条待补的 prompt.echo 载荷（原始 JSON）。
func (s *Session) RecordPromptEcho(data []byte) {
	if len(data) == 0 {
		return
	}
	cp := append(json.RawMessage(nil), data...)
	s.promptEchoes.mu.Lock()
	defer s.promptEchoes.mu.Unlock()
	s.promptEchoes.items = append(s.promptEchoes.items, cp)
	s.promptEchoes.bytes += len(cp)
	for len(s.promptEchoes.items) > promptEchoMaxItems ||
		(s.promptEchoes.bytes > promptEchoMaxBytes && len(s.promptEchoes.items) > 1) {
		s.promptEchoes.bytes -= len(s.promptEchoes.items[0])
		s.promptEchoes.items[0] = nil
		s.promptEchoes.items = s.promptEchoes.items[1:]
	}
}

// PromptEchoes 返回最近记录的 prompt.echo 载荷（旧 → 新）。
func (s *Session) PromptEchoes() []json.RawMessage {
	s.promptEchoes.mu.Lock()
	defer s.promptEchoes.mu.Unlock()
	if len(s.promptEchoes.items) == 0 {
		return nil
	}
	out := make([]json.RawMessage, len(s.promptEchoes.items))
	copy(out, s.promptEchoes.items)
	return out
}

// clearPromptEchoes 在 `/clear` 换会话 id 时丢掉上一份会话的 echo：新转录里没有
// 那些 user 行，留着会让新连上来的连接把旧气泡重新补出来。
func (s *Session) clearPromptEchoes() {
	s.promptEchoes.mu.Lock()
	defer s.promptEchoes.mu.Unlock()
	s.promptEchoes.items = nil
	s.promptEchoes.bytes = 0
}
