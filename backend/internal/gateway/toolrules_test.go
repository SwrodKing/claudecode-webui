package gateway

import (
	"slices"
	"testing"

	"ccweb/backend/internal/mcp"
)

// 会话工具规则的唯一条件：**这条服务真的在 claude 的配置里**。
//
// `mcp.Manager.List` 会把「停用暂存」里的条目一起列出来（界面要能看到并重新启用），
// 只按名字匹配就会把停用的服务当成还在——内置搜索停用之后 `deny` 仍会挡掉
// WebSearch/WebFetch，而放行的 mcp__ccweb-web__* 根本不存在，模型一条联网工具都不剩。
func TestSessionToolRulesIgnoresDisabledServers(t *testing.T) {
	search := mcp.Server{Name: SearchMCPServer, Scope: mcp.ScopeUser, Disabled: true}
	schedule := mcp.Server{Name: CcwebMCPServer, Scope: mcp.ScopeUser, Disabled: true}
	browser := mcp.Server{Name: BrowserMCPServer, Scope: mcp.ScopeUser, Disabled: true}

	allow, deny := SessionToolRules([]mcp.Server{search, schedule, browser})
	if len(allow) != 0 || len(deny) != 0 {
		t.Fatalf("停用的服务不该产生任何规则: allow=%v deny=%v", allow, deny)
	}

	// 项目级条目（同名）同样不算：规则只认用户级那几条内置服务。
	project := mcp.Server{Name: SearchMCPServer, Scope: mcp.ScopeProject}
	if allow, deny := SessionToolRules([]mcp.Server{project}); len(allow) != 0 || len(deny) != 0 {
		t.Fatalf("项目级同名条目不该产生规则: allow=%v deny=%v", allow, deny)
	}
}

// 注册中的内置搜索：放行两个 MCP 工具，同时禁掉会被它抢选择的原生工具。
//
// 「在配置里」就是唯一条件——内置搜索没有第二个开关了：没密钥它照样在配置里
// （免费引擎兜底），能被摘掉的唯一路径是「停用」（上面那条测试）。
func TestSessionToolRulesForActiveSearch(t *testing.T) {
	user := []mcp.Server{{Name: SearchMCPServer, Scope: mcp.ScopeUser}}
	allow, deny := SessionToolRules(user)
	if len(allow) != len(searchAllowedTools) {
		t.Fatalf("allow = %v", allow)
	}
	for i, name := range searchAllowedTools {
		if allow[i] != name {
			t.Fatalf("allow = %v，想要 %v", allow, searchAllowedTools)
		}
	}
	if len(deny) != 2 || deny[0] != "WebSearch" || deny[1] != "WebFetch" {
		t.Fatalf("deny = %v", deny)
	}
}

// ccweb 内置工具（自动化任务 + 交付声明）与浏览器工具同样「注册了才放行」——每一步都弹审批的话，
// 用户只会去切「跳过权限」，那等于把所有工具一起放开。
func TestSessionToolRulesForScheduleAndBrowser(t *testing.T) {
	user := []mcp.Server{
		{Name: CcwebMCPServer, Scope: mcp.ScopeUser},
		{Name: BrowserMCPServer, Scope: mcp.ScopeUser},
	}
	allow, deny := SessionToolRules(user)
	if len(deny) != 0 {
		t.Fatalf("搜索没注册时不该有 deny: %v", deny)
	}
	want := len(CcwebToolRules()) + len(BrowserToolRules())
	if len(allow) != want {
		t.Fatalf("allow 应有 %d 条，实际 %d: %v", want, len(allow), allow)
	}
	if !slices.Contains(allow, "mcp__ccweb__todo_write") {
		t.Fatalf("ccweb 的 todo_write 应预放行: %v", allow)
	}
}

// 连接器：只放行目录里登记过、且真的在配置里的用户级服务。
func TestConnectorToolRules(t *testing.T) {
	connectors := map[string]bool{"notion": true, "linear": true}
	user := []mcp.Server{
		{Name: "notion", Scope: mcp.ScopeUser},
		{Name: "linear", Scope: mcp.ScopeProject}, // 项目级同名：不是我们登记的那条
		{Name: "mine", Scope: mcp.ScopeUser},      // 用户手填的：不预放行
	}
	allow := ConnectorToolRules(user, connectors)
	if len(allow) != 1 || allow[0] != "mcp__notion__*" {
		t.Fatalf("allow = %v", allow)
	}

	// 停用的不产生规则：配置里已经没有它，放行一条不存在的工具只是空规则。
	disabled := []mcp.Server{{Name: "notion", Scope: mcp.ScopeUser, Disabled: true}}
	if got := ConnectorToolRules(disabled, connectors); len(got) != 0 {
		t.Fatalf("停用服务不该放行: %v", got)
	}

	// 没有目录（单测装配 / 老版本）时一条都不加。
	if got := ConnectorToolRules(user, nil); len(got) != 0 {
		t.Fatalf("没有目录时不该放行: %v", got)
	}
}
