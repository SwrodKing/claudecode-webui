package gateway

import (
	"sync"
	"time"
)

// 待完成的 MCP 授权。
//
// 为什么需要这张表：OAuth 的回调落在**用户当时打开的那个浏览器**里，而发起授权的
// 会话 id 只存在发起方的内存里。手机扫码、另一台设备完成授权都是常态——回调页拿不到
// 那个 id，只能靠 state 反查。state 是 CLI 生成的（实测 `mcp_authenticate` 的回包带
// `state`，回调地址里原样带回），拿它当键既不用我们自己造随机串，也不会与 CLI 的
// 校验脱节：state 对不上的回调它会直接拒绝。
//
// 只在内存里、只活 mcpAuthTTL：这是一次性的握手凭据，进程重启后那轮授权本来也就废了
// （用户的授权页还在，回调回来时找不到会话——如实回一句「请重新发起」比假装成功好）。
const mcpAuthTTL = 15 * time.Minute

type mcpPendingAuth struct {
	// ID 是发起授权的会话 id（Session.ID，不是 CurrentID——回调时那条会话可能已经
	// `/clear` 换了 id，而 Manager.Get 用的仍是创建时那个键）。
	ID   string
	Name string
	// At 是登记时刻，用来算 TTL。
	At time.Time
}

type mcpAuthTable struct {
	mu    sync.Mutex
	items map[string]mcpPendingAuth
}

// put 记下一次授权；顺手清掉过期的（这张表最多同时有几条，不值得单开一个 ticker）。
func (t *mcpAuthTable) put(state string, p mcpPendingAuth) {
	if state == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.items == nil {
		t.items = map[string]mcpPendingAuth{}
	}
	now := time.Now()
	for k, v := range t.items {
		// 过期的一律清掉；同一条「服务 + 会话」的旧授权也一并清掉——用户点了两次
		// 「连接」时，第一张授权页已经没用了（CLI 只认最后一次的 state），留着它
		// 只会让两种情况变得不可能排查：回调命中旧 state 时 CLI 说「state 对不上」，
		// 而表里明明有这一条（我们记的是旧的、CLI 等的是新的）。
		if now.Sub(v.At) > mcpAuthTTL || (v.ID == p.ID && v.Name == p.Name) {
			delete(t.items, k)
		}
	}
	p.At = now
	t.items[state] = p
}

// take 取出并删除一次授权（回调只能兑现一次）。
func (t *mcpAuthTable) take(state string) (mcpPendingAuth, bool) {
	if state == "" {
		return mcpPendingAuth{}, false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	p, ok := t.items[state]
	if !ok {
		return mcpPendingAuth{}, false
	}
	delete(t.items, state)
	if time.Since(p.At) > mcpAuthTTL {
		return mcpPendingAuth{}, false
	}
	return p, true
}

// peek 只看不删：回调失败（state 与授权服务器对不上之类）时用户还能重试一次。
func (t *mcpAuthTable) peek(state string) (mcpPendingAuth, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	p, ok := t.items[state]
	if !ok || time.Since(p.At) > mcpAuthTTL {
		return mcpPendingAuth{}, false
	}
	return p, true
}
