package gateway

import (
	"testing"
	"time"
)

// 待授权表：回调页凭 state 找回会话。两个动作都要对 ——
// take 只能兑现一次，peek 留着让失败的重试。
func TestMcpAuthTable(t *testing.T) {
	var tbl mcpAuthTable
	tbl.put("s1", mcpPendingAuth{ID: "sess-1", Name: "notion"})

	p, ok := tbl.peek("s1")
	if !ok || p.ID != "sess-1" || p.Name != "notion" {
		t.Fatalf("peek = %+v, ok=%v", p, ok)
	}
	// peek 不删：用户回调失败（state 对不上）之后还能再点一次授权。
	if _, ok := tbl.peek("s1"); !ok {
		t.Fatal("peek 不该删除条目")
	}

	if _, ok := tbl.take("s1"); !ok {
		t.Fatal("take 应成功")
	}
	if _, ok := tbl.take("s1"); ok {
		t.Fatal("同一条授权只能兑现一次")
	}

	// 未知 / 空 state：一张没用的回调，不能猜一个会话出来。
	if _, ok := tbl.peek(""); ok {
		t.Fatal("空 state 不该命中")
	}
	if _, ok := tbl.peek("nope"); ok {
		t.Fatal("未知 state 不该命中")
	}
}

// 过期条目既查不到、也会在下次写入时被清掉（这张表最多同时几条，不值得开 ticker）。
func TestMcpAuthTableExpires(t *testing.T) {
	var tbl mcpAuthTable
	tbl.put("old", mcpPendingAuth{ID: "a"})
	// 直接改时间戳，不用 sleep 15 分钟。
	tbl.mu.Lock()
	e := tbl.items["old"]
	e.At = time.Now().Add(-2 * mcpAuthTTL)
	tbl.items["old"] = e
	tbl.mu.Unlock()

	if _, ok := tbl.peek("old"); ok {
		t.Fatal("过期条目不该命中")
	}
	tbl.put("new", mcpPendingAuth{ID: "b"})
	if _, ok := tbl.items["old"]; ok {
		t.Fatal("写入时应顺手清掉过期条目")
	}
}

// 回调地址里的 state 用来反查会话；解不出来就返回空串（交给 CLI 报错，不猜）。
func TestOAuthStateOf(t *testing.T) {
	if got := oauthStateOf("https://nas/cb?code=abc&state=xyz"); got != "xyz" {
		t.Fatalf("state = %q", got)
	}
	if got := oauthStateOf("https://nas/cb"); got != "" {
		t.Fatalf("没有 state 时应返回空串: %q", got)
	}
	if got := oauthStateOf("://bad"); got != "" {
		t.Fatalf("非法 URL 应返回空串: %q", got)
	}
}
