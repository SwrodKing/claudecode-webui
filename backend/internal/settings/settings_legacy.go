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
