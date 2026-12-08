package gateway

import (
	"strings"
	"testing"

	"ccweb/backend/internal/mcp"
)

// 内置 Office 必须是「装好才注册」：没装时 EnsureOfficeMCP 要把配置里的那条**删掉**，
// 而不是留着一个每次会话都要握手超时的僵尸服务。
//
// 这里守的是注册判定本身：Deps.Office 为 nil 时 Installed 视为 false。
func TestOfficeToolsAreRegistered(t *testing.T) {
	rules := OfficeToolRules()
	if len(rules) != 5 {
		t.Fatalf("应预放行五个工具，得到 %v", rules)
	}
	want := map[string]bool{
		"mcp__ccweb-office__office_render":      false,
		"mcp__ccweb-office__office_convert":     false,
		"mcp__ccweb-office__office_recalculate": false,
		// office_env 必须也预放行：它正是模型用来发现「库装没装」的那个工具，
		// 每次弹一次审批就等于让人放弃用它。
		"mcp__ccweb-office__office_env": false,
		// 生成也预放行：调这个工具往往要改 spec 重试，每次都弹审批等于让人放弃用它。
		"mcp__ccweb-office__office_create": false,
	}
	for _, r := range rules {
		if _, ok := want[r]; !ok {
			t.Fatalf("多出/写错了工具规则: %q", r)
		}
		want[r] = true
	}
	for name, seen := range want {
		if !seen {
			t.Fatalf("缺少工具规则: %s", name)
		}
	}
}

// SessionToolRules 只在配置里真的有这条服务时才放行它的工具。
// 这一条同时覆盖「没装时不能白放行」——放行一个不存在的工具是一条空规则，
// 但会让规则表看起来像「这个功能开着」。
func TestSessionToolRulesOnlyWhenRegistered(t *testing.T) {
	// 没有 Office 条目：不该出现它的规则。
	allow, _ := SessionToolRules([]mcp.Server{
		{Name: mcpCcwebServer, Scope: mcp.ScopeUser},
	})
	for _, r := range allow {
		if strings.Contains(r, OfficeMCPServer) {
			t.Fatalf("配置里没有 Office 服务，却放行了 %q", r)
		}
	}

	// 有 Office 条目：三个工具都要放行。
	allow, _ = SessionToolRules([]mcp.Server{
		{Name: OfficeMCPServer, Scope: mcp.ScopeUser},
	})
	got := 0
	for _, r := range allow {
		if strings.HasPrefix(r, "mcp__"+OfficeMCPServer+"__") {
			got++
		}
	}
	if got != len(officeTools) {
		t.Fatalf("应放行 %d 个 Office 工具，得到 %d（%v）", len(officeTools), got, allow)
	}

	// 停用或项目级同名服务：一律不放行（项目级可以是别人写的同名进程）。
	for _, srv := range []mcp.Server{
		{Name: OfficeMCPServer, Scope: mcp.ScopeUser, Disabled: true},
		{Name: OfficeMCPServer, Scope: mcp.ScopeProject},
	} {
		allow, _ := SessionToolRules([]mcp.Server{srv})
		for _, r := range allow {
			if strings.Contains(r, OfficeMCPServer) {
				t.Fatalf("停用/项目级服务不该被放行：%+v → %q", srv, r)
			}
		}
	}
}

// 内置服务名单要认得它：界面据此不给「删除」按钮（删了下次启动又会按
// 「运行时在不在」重新决定，中间那段时间只是白丢工具）。
func TestOfficeIsBuiltin(t *testing.T) {
	if !isBuiltinMcp(mcp.ScopeUser, OfficeMCPServer) {
		t.Fatal("内置 Office 应算内置服务")
	}
	if isBuiltinMcp(mcp.ScopeProject, OfficeMCPServer) {
		t.Fatal("项目级的同名服务不该算内置（那可能是别人写的）")
	}
}
