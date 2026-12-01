package gateway

import (
	"context"
	"net/http/httptest"
	"testing"
)

// withBase 在单测里模拟 channelHandler 注入的有效 baseurl。
func withBase(ctx context.Context, base string) context.Context {
	return context.WithValue(ctx, baseKey{}, base)
}

// 回调地址必须按**本次请求**的通道算：unix 通道带 baseurl 前缀，TCP 通道是根路径。
// 两个入口共用一个进程，写死任何一个都会让另一条通道上的授权回不来。
func TestMcpCallbackURLPerChannel(t *testing.T) {
	s := &Server{}
	r := httptest.NewRequest("POST", "http://nas.local/app/ClaudeCode/api/mcp/auth", nil)
	r.Host = "nas.local"
	if got := s.mcpCallbackURL(r); got != "http://nas.local/oauth/mcp/callback" {
		t.Fatalf("TCP/无前缀 = %q", got)
	}

	// unix 通道：网关把前缀剥掉、把 base 放进 context（单测直接标注）。
	r2 := httptest.NewRequest("POST", "http://nas.local/api/mcp/auth", nil)
	r2.Host = "nas.local"
	r2 = r2.WithContext(withBase(context.Background(), "/app/ClaudeCode"))
	if got := s.mcpCallbackURL(r2); got != "http://nas.local/app/ClaudeCode/oauth/mcp/callback" {
		t.Fatalf("unix/带前缀 = %q", got)
	}

	// 反代把 TLS 终结在外面：r.TLS 是 nil，只能看 X-Forwarded-Proto。
	r3 := httptest.NewRequest("POST", "https://nas.example.com/app/ClaudeCode/api/mcp/auth", nil)
	r3.Host = "nas.example.com"
	r3 = r3.WithContext(withBase(context.Background(), "/app/ClaudeCode"))
	r3.Header.Set("X-Forwarded-Proto", "https")
	if got := s.mcpCallbackURL(r3); got != "https://nas.example.com/app/ClaudeCode/oauth/mcp/callback" {
		t.Fatalf("反代 https = %q", got)
	}
}
