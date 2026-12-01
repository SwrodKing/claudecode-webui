package gateway

import (
	"strings"
	"testing"

	"ccweb/backend/internal/mcp"
)

// 请求头的值不能原样回给浏览器：里面装的就是凭据（企微 apikey / 腾讯会议 token /
// 飞书 TAT）。掩码是双向约定 —— 回掩码、存的时候把掩码换回真值。
func TestMaskAndRestoreMcpHeaders(t *testing.T) {
	payload := &mcp.Payload{
		User: []mcp.Server{{
			Name:    "feishu",
			Scope:   mcp.ScopeUser,
			Headers: map[string]string{"X-Lark-MCP-TAT": "t-secret", "X-Lark-MCP-Allowed-Tools": "fetch-doc"},
		}},
	}
	maskMcpHeaders(payload)
	if got := payload.User[0].Headers["X-Lark-MCP-TAT"]; got != mcpSecretMask {
		t.Fatalf("凭据没被掩码: %q", got)
	}
	// 键名不算秘密，掩掉它用户就不知道要沿用哪个头了。
	if got := payload.User[0].Headers["X-Lark-MCP-Allowed-Tools"]; got != mcpSecretMask {
		t.Fatalf("值是凭据的东西都该掩码: %q", got)
	}

	old := map[string]string{"X-Lark-MCP-TAT": "t-secret", "X-Lark-MCP-Allowed-Tools": "fetch-doc"}
	// 掩码回填 = 沿用旧值。
	merged := mergeMcpHeaders(map[string]string{
		"X-Lark-MCP-TAT":           mcpSecretMask,
		"X-Lark-MCP-Allowed-Tools": "create-doc",
	}, old)
	if merged["X-Lark-MCP-TAT"] != "t-secret" {
		t.Fatalf("掩码没还原成真值: %q", merged["X-Lark-MCP-TAT"])
	}
	if merged["X-Lark-MCP-Allowed-Tools"] != "create-doc" {
		t.Fatalf("改了的值被覆盖: %q", merged["X-Lark-MCP-Allowed-Tools"])
	}

	// 空值 = 删掉这一项（不能写成空串塞进配置）。
	merged = mergeMcpHeaders(map[string]string{"X-Lark-MCP-TAT": ""}, old)
	if _, ok := merged["X-Lark-MCP-TAT"]; ok {
		t.Fatalf("空值应删掉这一项: %v", merged)
	}

	// 旧记录里没有这个键、前端却回了个掩码：不能把六个圆点写成真 token。
	if got := mergeMcpHeaders(map[string]string{"X-New": mcpSecretMask}, nil); got != nil {
		t.Fatalf("无旧值时掩码应被丢弃: %v", got)
	}
}

// query 里的凭据（企业微信的 ?apikey=）也必须在列表里掩掉：
// 只掩请求头的话，它照样会原样出现在 GET /api/mcp 的响应里。
func TestMaskURLSecrets(t *testing.T) {
	const raw = "https://qyapi.weixin.qq.com/mcp/v2/bot/msg?apikey=secret-123&transport=sse"
	got := maskURLSecrets(raw)
	if strings.Contains(got, "secret-123") {
		t.Fatalf("apikey 没被掩掉: %s", got)
	}
	// 无害参数要留着：掩掉它们用户就认不出这是哪个服务了。
	if !strings.Contains(got, "transport=sse") {
		t.Fatalf("无害 query 被误掩: %s", got)
	}

	// 没有敏感参数时原样返回（不要为了掩码把 query 重排一遍）。
	const plain = "https://mcp.notion.com/mcp"
	if maskURLSecrets(plain) != plain {
		t.Fatalf("不该改动无凭据 URL: %s", maskURLSecrets(plain))
	}
	if maskURLSecrets("not a url") != "not a url" {
		t.Fatal("非法 URL 应原样返回")
	}
}

// 掩码回填保存时，URL 里的 query 凭据要换回真值。
func TestMergeURLSecrets(t *testing.T) {
	const old = "https://qyapi.weixin.qq.com/mcp/v2/bot/msg?apikey=real-key"
	// 用户只改了别的地方，apikey 那一格是掩码。
	got := mergeURLSecrets("https://qyapi.weixin.qq.com/mcp/v3/bot/msg?apikey="+mcpSecretMask, old)
	if !strings.Contains(got, "apikey=real-key") {
		t.Fatalf("掩码没还原: %s", got)
	}
	if !strings.Contains(got, "/v3/") {
		t.Fatalf("路径改动被丢掉: %s", got)
	}
	// 用户填了新值：以新值为准。
	got = mergeURLSecrets("https://x/y?apikey=new-key", old)
	if !strings.Contains(got, "apikey=new-key") {
		t.Fatalf("新值被旧值覆盖: %s", got)
	}
	// 旧记录里没有这个键：掩码是凭空来的，删掉。
	got = mergeURLSecrets("https://x/y?apikey="+mcpSecretMask, "https://x/y")
	if strings.Contains(got, mcpSecretMask) {
		t.Fatalf("凭空掩码应删掉: %s", got)
	}
}

// 掩码/合并**不能顺手改写别的参数**：这条 URL 会被前端原样回填、下一次保存再写回
// 配置。用 url.Values 读改写会让 `Encode()` 重排顺序、把 `%20` 变成 `+`——用户只是
// 看了一眼列表，他自己填的那段 query 就变了。
func TestURLSecretRewriteKeepsOtherParamsByteExact(t *testing.T) {
	const raw = "https://x/y?z=%20a&apikey=secret&b=%2B1&c=d+e"
	got := maskURLSecrets(raw)
	// 敏感值被掩掉。
	if strings.Contains(got, "secret") {
		t.Fatalf("apikey 没被掩掉: %s", got)
	}
	// 其余三段逐字节原样（顺序、%20、%2B、`+` 都不许动）。
	for _, want := range []string{"z=%20a", "b=%2B1", "c=d+e"} {
		if !strings.Contains(got, want) {
			t.Fatalf("参数被改写了（缺 %q）: %s", want, got)
		}
	}
	// 顺序保持：z 在 apikey 之前。
	if strings.Index(got, "z=") > strings.Index(got, "apikey=") {
		t.Fatalf("参数顺序被重排: %s", got)
	}

	// 合并在原始写法上做同样的保证。
	merged := mergeURLSecrets("https://x/y?z=%20a&apikey="+mcpSecretMask+"&b=%2B1", "https://x/y?apikey=real")
	if !strings.Contains(merged, "apikey=real") || !strings.Contains(merged, "z=%20a") || !strings.Contains(merged, "b=%2B1") {
		t.Fatalf("合并不对: %s", merged)
	}
}

// 掩码回填但旧记录里没这个键：整段删掉，别留一个 `apikey=` 让 claude 拿空凭据去连。
func TestMergeURLSecretsDropsUnknownMaskedKey(t *testing.T) {
	got := mergeURLSecrets("https://x/y?apikey="+mcpSecretMask+"&z=1", "https://x/y?z=1")
	if strings.Contains(got, "apikey") {
		t.Fatalf("未知键的空值应删掉: %s", got)
	}
	if !strings.Contains(got, "z=1") {
		t.Fatalf("其余参数不该丢: %s", got)
	}
}
