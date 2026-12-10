package session

import "testing"

// 进程按记录启动时，CLI 报回来的原生值必须折回项目档位。
//
// 回归用例（真实缺陷）：requestedMode 以前只在 SetPermissionMode 里赋值，也就是
// 「用户在这次会话里手动切过」才有。但**进程按记录启动**是更常见的一档：对话记着
// 「仅查看」，进程以 --permission-mode dontAsk + denyWrite 起来，CLI 之后每回合的
// system/init 都报 dontAsk。want 是空串 → 原样返回 dontAsk → 网关把**原生值**写进
// conversations.json → 下次重开按 dontAsk 起，sandboxFor("dontAsk") 返回 nil：
// denyWrite 与 autoAllowBash 整个消失，工作区变成可写，而界面仍显示「仅查看」。
func TestResolveReportedModeFoldsLaunchMode(t *testing.T) {
	cases := []struct {
		name     string
		launch   string
		reported string
		want     string
	}{
		{"仅查看按记录启动", modeReadOnly, "dontAsk", modeReadOnly},
		{"工作区内修改按记录启动", modeWorkspaceEdit, "acceptEdits", modeWorkspaceEdit},
		{"原生档原样透出", "default", "default", "default"},
		// 模型自己 ExitPlanMode 报的 plan 不是任何组合档的折算结果，是真事实。
		{"模型自己报的 plan 不被折", modeReadOnly, "plan", "plan"},
		// 启动档是 default，CLI 却报了 dontAsk（别处切的）——以 CLI 为准。
		{"与启动档不符的原生值原样返回", "default", "dontAsk", "dontAsk"},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s := &Session{}
			s.NoteLaunchMode(c.launch)
			if got := s.resolveReportedMode(c.reported); got != c.want {
				t.Fatalf("resolveReportedMode(%q)（启动档 %q）= %q，want %q",
					c.reported, c.launch, got, c.want)
			}
		})
	}
}

// 没有启动档（老装配 / 单元测试）时行为不变：原样返回 CLI 报的值。
func TestResolveReportedModeWithoutLaunchMode(t *testing.T) {
	s := &Session{}
	if got := s.resolveReportedMode("dontAsk"); got != "dontAsk" {
		t.Fatalf("没有启动档时应原样返回，得到 %q", got)
	}
}

// 热切换之后仍以「上一次请求」为准，不受启动档干扰。
func TestNoteLaunchModeDoesNotOverrideLaterSwitch(t *testing.T) {
	s := &Session{}
	s.NoteLaunchMode(modeReadOnly)
	s.noteRequestedMode("bypassPermissions")
	if got := s.resolveReportedMode("bypassPermissions"); got != "bypassPermissions" {
		t.Fatalf("热切换后应折回新档，得到 %q", got)
	}
	// 旧启动档的折算值不应再被折回。
	if got := s.resolveReportedMode("dontAsk"); got != "dontAsk" {
		t.Fatalf("已切走之后不该再折回旧档，得到 %q", got)
	}
}
