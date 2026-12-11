// 历史配置的迁移：把老版本的字段形状搬到当前形状。
//
// 这些函数只在 `Open` 读盘时跑一次，改完就把旧字段清空（下次写盘即消失），
// 所以它们与「当前配置长什么样」是两件会各自演化的事——单独一个文件，
// 将来要回答「这段兼容代码还能不能删」时只需要看这一个文件。
package settings

import (
	"strings"
)

// migrateLegacy 把旧的「单端点 + 别名槽位」配置转成一个 provider。
//
// 老版本把地址/密钥平铺在顶层、模型分散在 4 个别名槽位里；新版统一成 providers。
// 迁移后清空旧字段，下次保存即写回新结构。
func migrateLegacy(s *Settings) {
	if len(s.Providers) > 0 {
		clearLegacy(s)
		return
	}
	if s.LegacyBaseURL == "" && s.LegacyAPIKey == "" && s.LegacyModel == "" {
		return
	}
	models := make([]string, 0, 4)
	for _, m := range []string{s.LegacyModel, s.LegacyOpus, s.LegacySonnet, s.LegacyHaiku} {
		m = strings.TrimSpace(m)
		if m == "" {
			continue
		}
		dup := false
		for _, x := range models {
			if x == m {
				dup = true
				break
			}
		}
		if !dup {
			models = append(models, m)
		}
	}
	s.Providers = []Provider{{
		ID:              "default",
		Name:            "默认",
		BaseURL:         s.LegacyBaseURL,
		APIKey:          s.LegacyAPIKey,
		LegacyAuthToken: s.LegacyAuthToken,
		ModelsPath:      s.LegacyPath,
		Models:          models,
	}}
	if s.Selected.Model == "" && len(models) > 0 {
		s.Selected = Selection{Provider: "default", Model: models[0]}
	}
	clearLegacy(s)
}

// migrateProviders 把旧版分存的两份凭据合并成「一把密钥 + 一种发送方式」。
//
// 旧行为的事实是：两个字段都填时对话只注入 ANTHROPIC_API_KEY（Bearer 那份不
// 生效），只填 Bearer 时才注入 ANTHROPIC_AUTH_TOKEN。合并就照这个事实走——
// 有 APIKey 就以它为密钥、认证方式按存的（旧配置没有这个字段，即 x-api-key）；
// 只有 Bearer 令牌则把它挪到 APIKey 并记成 bearer。合并后旧键清空。
func migrateProviders(s *Settings) {
	for i := range s.Providers {
		p := &s.Providers[i]
		if p.LegacyAuthToken != "" {
			if p.APIKey == "" {
				p.APIKey = p.LegacyAuthToken
				p.Auth = AuthBearer
			}
			p.LegacyAuthToken = ""
		}
		p.Auth = NormalizeAuth(p.Auth)
	}
}

func clearLegacy(s *Settings) {
	s.LegacyBaseURL, s.LegacyAPIKey, s.LegacyAuthToken = "", "", ""
	// api_protocol 已废弃（协议恒为 Anthropic Messages），旧值读盘时被 Go 忽略，
	// 这里一并清掉，下次写盘就不会再留一个说着「协议可选」的残键。
	s.LegacyProtocol, s.LegacyModel = "", ""
	s.LegacyOpus, s.LegacySonnet, s.LegacyHaiku = "", "", ""
	s.LegacyPath, s.LegacyKnown = "", ""
}

// migratePermissionModes 把「只有一份默认权限」的老配置搬到「沙箱开 / 关各一份」。
//
// 老版本的 `permission_mode` 同时扮演两个角色：既是设置页那一行的值，也是切换
// 沙箱开关时被 `manager.ResolveDefaultPermissionMode` 收敛走的那一份。所以读到
// 一份老值时**无法**分清它是「沙箱开着时选的」还是「关着时选的」——只能按当前
// 开关落到对应那一槽，另一槽留空（= 从没设过，按内置默认起）。
//
// **是「搬」不是「拷」**：老值落到「关」那一槽之后，要从「开」那一槽清掉。留着
// 就是把一条原生档位（`acceptEdits`）当成了沙箱那套的默认值——下拉显示回落值，
// 而新建会话按 `acceptEdits` 起（看着像「接受编辑」，实际还带着沙箱的自动放行）。
//
// 值本身也要按目标那一套收敛一次：老配置里可能躺着 `workspaceEdit` 而沙箱关着
// （反过来也一样），那是「工作区内修改却没有沙箱」的怪档。
func migratePermissionModes(s *Settings) {
	if strings.TrimSpace(s.PermissionMode) == "" {
		return // 从没设过：两槽都留空，按各套的内置默认起
	}
	// 开关没设过时按默认（开启）算。
	if SandboxEnabledValue(s.SandboxEnabled) {
		return // 老值天然就是「沙箱开着」那一槽，不用搬
	}
	if strings.TrimSpace(s.PermissionModeNoSandbox) != "" {
		return // 已经分槽过了，别覆盖
	}
	s.PermissionModeNoSandbox = resolveSandboxPermissionMode(strings.TrimSpace(s.PermissionMode), false)
	s.PermissionMode = ""
}

// 两套可选的档位集合（与前端 lib/permissionModes 的 SANDBOX_PERMISSION_MODES /
// NATIVE_PERMISSION_MODES 同一份名单，外加两套都认的 `plan`）。
//
// settings 不能 import manager（那边反过来 import 它），所以这里自己列一份用于
// **迁移期的一次性收敛**。平时的新建路径不靠它判定——那里的回落由
// `manager.normalizePermissionMode` 与界面那一层各自负责。
var (
	sandboxPermissionModes = map[string]bool{
		"readOnly": true, "workspaceEdit": true, "plan": true, "bypassPermissions": true,
	}
	nativePermissionModes = map[string]bool{
		"default": true, "acceptEdits": true, "dontAsk": true, "plan": true, "bypassPermissions": true,
	}
)

// resolveSandboxPermissionMode 把一份档位收敛到某一套集合里（不在集合里就回落
// 那一套的内置默认）。
func resolveSandboxPermissionMode(mode string, sandboxEnabled bool) string {
	set := nativePermissionModes
	if sandboxEnabled {
		set = sandboxPermissionModes
	}
	if set[mode] {
		return mode
	}
	return DefaultPermissionMode(sandboxEnabled)
}
