package settings

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"ccweb/backend/internal/authz"
)

func openTemp(t *testing.T) (*Store, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "settings.json")
	s, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	return s, path
}

func strPtr(s string) *string { return &s }
func boolPtr(b bool) *bool    { return &b }

func TestOpenMissingFileYieldsEmpty(t *testing.T) {
	s, _ := openTemp(t)
	got := s.Get()
	if len(got.Providers) != 0 || got.Selected.Model != "" {
		t.Fatalf("缺失文件应为空配置，实际 %+v", got)
	}
}

func TestSaveProvidersAndReload(t *testing.T) {
	s, path := openTemp(t)
	if _, err := s.Apply(Patch{
		Providers: &[]ProviderPatch{{
			ID:      "gw",
			Name:    "我的网关",
			BaseURL: "https://gw.example/",
			APIKey:  "sk-ant-secret-123456",
			Models:  []string{"cn:deepseek", "cn:qwen", "cn:deepseek"},
		}},
		Selected: &Selection{Provider: "gw", Model: "cn:deepseek"},
	}); err != nil {
		t.Fatalf("Apply: %v", err)
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatalf("重新打开: %v", err)
	}
	got := reopened.Get()
	if len(got.Providers) != 1 {
		t.Fatalf("providers = %+v", got.Providers)
	}
	p := got.Providers[0]
	if p.BaseURL != "https://gw.example" {
		t.Fatalf("BaseURL 应去掉尾斜杠: %q", p.BaseURL)
	}
	if p.APIKey != "sk-ant-secret-123456" {
		t.Fatal("密钥未持久化")
	}
	if len(p.Models) != 2 {
		t.Fatalf("模型应去重: %v", p.Models)
	}
	if got.Selected.Model != "cn:deepseek" {
		t.Fatalf("Selected = %+v", got.Selected)
	}
}

func TestFilePermissions(t *testing.T) {
	s, path := openTemp(t)
	if _, err := s.Apply(Patch{Providers: &[]ProviderPatch{{ID: "a", APIKey: "sk-x"}}}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	st, err := os.Stat(path)
	if err != nil {
		t.Fatalf("Stat: %v", err)
	}
	if perm := st.Mode().Perm(); perm != 0o600 {
		t.Fatalf("权限 = %o, want 600", perm)
	}
}

func TestPublicMasksKeys(t *testing.T) {
	s, _ := openTemp(t)
	if _, err := s.Apply(Patch{Providers: &[]ProviderPatch{{
		ID: "gw", APIKey: "sk-ant-api03-abcdefghijklmn", Auth: AuthBearer,
	}}}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	pub := s.Public()
	if len(pub.Providers) != 1 {
		t.Fatalf("providers = %+v", pub.Providers)
	}
	p := pub.Providers[0]
	if !p.APIKeySet {
		t.Fatal("应标记为已设置")
	}
	if p.Auth != AuthBearer {
		t.Fatalf("认证方式应回传，实际 %q", p.Auth)
	}
	if strings.Contains(p.APIKeyMasked, "abcdefghij") {
		t.Fatalf("脱敏后不应包含明文: %q", p.APIKeyMasked)
	}
	b, _ := json.Marshal(pub)
	if strings.Contains(string(b), "abcdefghijklmn") {
		t.Fatalf("Public 序列化泄露明文: %s", b)
	}
}

// 前端密码框留空会传 ""，绝不能因此把已保存的密钥抹掉。
func TestEmptyKeyKeepsExisting(t *testing.T) {
	s, _ := openTemp(t)
	if _, err := s.Apply(Patch{Providers: &[]ProviderPatch{{ID: "gw", APIKey: "k1"}}}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	// 只改模型列表，密钥留空
	if _, err := s.Apply(Patch{Providers: &[]ProviderPatch{{
		ID: "gw", APIKey: "", Models: []string{"m1"},
	}}}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	p, _ := s.Get().Provider("gw")
	if p.APIKey != "k1" {
		t.Fatalf("空串不应清空密钥: %q", p.APIKey)
	}
	if len(p.Models) != 1 || p.Models[0] != "m1" {
		t.Fatalf("模型未更新: %v", p.Models)
	}
}

func TestClearKeyExplicit(t *testing.T) {
	s, _ := openTemp(t)
	if _, err := s.Apply(Patch{Providers: &[]ProviderPatch{{ID: "gw", APIKey: "k1"}}}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if _, err := s.Apply(Patch{Providers: &[]ProviderPatch{{ID: "gw", ClearKey: true}}}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	p, _ := s.Get().Provider("gw")
	if p.APIKey != "" {
		t.Fatalf("清除失败: %+v", p)
	}
}

// 读盘路径同样要迁移：旧 settings.json 里 provider 的 auth_token 是独立字段，
// 不合并的话升级后那把密钥就从配置里消失了（对话直接 401）。
func TestOpenMigratesProviderAuthToken(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	raw := `{"providers":[{"id":"only-token","api_key":"","auth_token":"t1"},{"id":"both","api_key":"k1","auth_token":"t2"}]}`
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	s, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	onlyToken, ok := s.Get().Provider("only-token")
	if !ok {
		t.Fatal("provider 应存在")
	}
	if onlyToken.APIKey != "t1" || onlyToken.Auth != AuthBearer {
		t.Fatalf("只有 Bearer 令牌时应挪成 bearer: %+v", onlyToken)
	}
	both, _ := s.Get().Provider("both")
	if both.APIKey != "k1" || both.Auth != AuthXAPIKey {
		t.Fatalf("两份都有时应以 APIKey 为准: %+v", both)
	}
}

func TestProviderIDValidation(t *testing.T) {
	s, _ := openTemp(t)
	if _, err := s.Apply(Patch{Providers: &[]ProviderPatch{{ID: ""}}}); err == nil {
		t.Fatal("空 ID 应报错")
	}
	if _, err := s.Apply(Patch{Providers: &[]ProviderPatch{{ID: "a"}, {ID: "a"}}}); err == nil {
		t.Fatal("重复 ID 应报错")
	}
}

// 删除 provider 后不能留下悬空的选中项。
func TestSelectionClearedWhenProviderRemoved(t *testing.T) {
	s, _ := openTemp(t)
	if _, err := s.Apply(Patch{
		Providers: &[]ProviderPatch{{ID: "gw", Models: []string{"m"}}},
		Selected:  &Selection{Provider: "gw", Model: "m"},
	}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if _, err := s.Apply(Patch{Providers: &[]ProviderPatch{}}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if got := s.Get().Selected; got.Provider != "" || got.Model != "" {
		t.Fatalf("选中项应被清空: %+v", got)
	}
}

// 旧版「单端点 + 别名槽位」配置应自动迁移成一个 provider。
func TestLegacyMigration(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "settings.json")
	legacy := `{
	  "base_url": "http://127.0.0.1:7863",
	  "api_key": "sk-old",
	  "api_protocol": "openai-completions",
	  "model": "cn:deepseek-v4.1-flash",
	  "opus_model": "cn:deepseek-v4.1-flash",
	  "sonnet_model": "cn:qwen-max",
	  "haiku_model": "cn:qwen-max"
	}`
	if err := os.WriteFile(path, []byte(legacy), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	s, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	got := s.Get()
	if len(got.Providers) != 1 {
		t.Fatalf("应迁移出 1 个 provider: %+v", got.Providers)
	}
	p := got.Providers[0]
	if p.BaseURL != "http://127.0.0.1:7863" || p.APIKey != "sk-old" {
		t.Fatalf("迁移字段不对: %+v", p)
	}
	// api_protocol 已废弃：旧的 openai-completions 值被忽略（协议恒为 Anthropic
	// Messages），迁移后那个键被清掉，下次写盘不会再留下它。
	if got.LegacyProtocol != "" {
		t.Fatalf("废弃的 api_protocol 应被清空: %q", got.LegacyProtocol)
	}
	// 四个别名槽位去重成两个模型
	if len(p.Models) != 2 {
		t.Fatalf("模型应去重为 2 个: %v", p.Models)
	}
	if got.Selected.Model != "cn:deepseek-v4.1-flash" {
		t.Fatalf("选中项未迁移: %+v", got.Selected)
	}
	// 迁移后旧字段应清空，保存时才不会重复迁移
	if got.LegacyBaseURL != "" || got.LegacyAPIKey != "" {
		t.Fatalf("旧字段应被清空: %+v", got)
	}
	_ = path
}

func TestActiveFallsBackToSelectedEvenIfRemovedFromList(t *testing.T) {
	// 模型从列表移除，但选择仍指向它：不能让会话凭空失效
	v := Settings{
		Providers: []Provider{{ID: "gw", Models: []string{"other"}}},
		Selected:  Selection{Provider: "gw", Model: "gone"},
	}
	if _, m, ok := v.Active(); !ok || m != "gone" {
		t.Fatalf("应仍视为有效: ok=%v m=%q", ok, m)
	}
}

func TestEnvUsesBearerWhenAuthIsBearer(t *testing.T) {
	v := Settings{
		Providers: []Provider{{ID: "g", BaseURL: "https://x", APIKey: "t1", Auth: AuthBearer, Models: []string{"m"}}},
		Selected:  Selection{Provider: "g", Model: "m"},
	}
	env := strings.Join(v.Env(), ",")
	if !strings.Contains(env, "ANTHROPIC_AUTH_TOKEN=t1") {
		t.Fatalf("应使用 Bearer: %v", env)
	}
	if strings.Contains(env, "ANTHROPIC_API_KEY") {
		t.Fatalf("不应同时设置 API_KEY: %v", env)
	}
}

// 默认认证方式（字段为空）是 x-api-key：旧配置与自定义中转都落在这里，
// 也是旧版对话注入的优先级。
func TestEnvDefaultsToXAPIKey(t *testing.T) {
	v := Settings{
		Providers: []Provider{{ID: "g", BaseURL: "https://x", APIKey: "sk-1", Models: []string{"m"}}},
		Selected:  Selection{Provider: "g", Model: "m"},
	}
	env := strings.Join(v.Env(), ",")
	if !strings.Contains(env, "ANTHROPIC_API_KEY=sk-1") {
		t.Fatalf("默认应使用 x-api-key: %v", env)
	}
	if strings.Contains(env, "ANTHROPIC_AUTH_TOKEN") {
		t.Fatalf("不应同时设置 AUTH_TOKEN: %v", env)
	}
}

// 旧配置把 Bearer 令牌单独存一份：加载时挪到唯一那把密钥上，并记成 bearer。
// 两份都有时以 APIKey 为准（旧版对话就是只注入 ANTHROPIC_API_KEY，Bearer 那份
// 其实没生效），不能反过来把 Bearer 令牌当成密钥。
func TestMigrateLegacyAuthToken(t *testing.T) {
	t.Run("只有 Bearer 令牌", func(t *testing.T) {
		v := Settings{Providers: []Provider{{ID: "g", LegacyAuthToken: "t1"}}}
		migrateProviders(&v)
		p := v.Providers[0]
		if p.APIKey != "t1" || p.Auth != AuthBearer {
			t.Fatalf("应合并成 bearer: %+v", p)
		}
		if p.LegacyAuthToken != "" {
			t.Fatal("迁移后旧键应清空")
		}
	})
	t.Run("两份都有", func(t *testing.T) {
		v := Settings{Providers: []Provider{{ID: "g", APIKey: "k1", LegacyAuthToken: "t1"}}}
		migrateProviders(&v)
		p := v.Providers[0]
		if p.APIKey != "k1" || p.Auth != AuthXAPIKey {
			t.Fatalf("应以 APIKey 为准: %+v", p)
		}
		if p.LegacyAuthToken != "" {
			t.Fatal("迁移后旧键应清空")
		}
	})
}

// 提供商没有模型时，JSON 必须是 []，不能是 null —— 否则前端 map 会抛错白屏。
func TestPublicEmptyModelsIsArrayNotNull(t *testing.T) {
	s, _ := openTemp(t)
	if _, err := s.Apply(Patch{Providers: &[]ProviderPatch{{ID: "empty"}}}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	b, err := json.Marshal(s.Public())
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	if strings.Contains(string(b), `"models":null`) {
		t.Fatalf("models 不应为 null: %s", b)
	}
	if !strings.Contains(string(b), `"models":[]`) {
		t.Fatalf("models 应为空数组: %s", b)
	}
}

// base 是否带 /v1 由用户决定，两条路径都应该落到同一个地址：
// CLI 自己拼 /v1/messages，所以尾部的 /v1 必须剥掉。
func TestChatBaseURLStripsV1(t *testing.T) {
	cases := []struct {
		base, want string
	}{
		{"http://127.0.0.1:7863/v1", "http://127.0.0.1:7863"},
		{"http://127.0.0.1:7863/v1/", "http://127.0.0.1:7863"},
		{"https://gw.example/openai/v1", "https://gw.example/openai"},
		{"https://gw.example/v1beta", "https://gw.example/v1beta"},
		{"https://api.anthropic.com", "https://api.anthropic.com"},
		// 带 /v1 的 Anthropic 地址以前原样保留 → 变成 /v1/v1/messages，现在也剥。
		{"https://api.anthropic.com/v1", "https://api.anthropic.com"},
		{"https://api.deepseek.com/anthropic", "https://api.deepseek.com/anthropic"},
	}
	for _, c := range cases {
		p := Provider{BaseURL: c.base}
		if got := p.ChatBaseURL(); got != c.want {
			t.Fatalf("%s → %q, want %q", c.base, got, c.want)
		}
		// 列表地址与对话地址必须同源，否则就是「列表拉得到、对话 404」。
		if got, want := p.ListBaseURL(), p.ChatBaseURL(); got != want {
			t.Fatalf("%s: 列表 base %q 与对话 base %q 不一致", c.base, got, want)
		}
	}
}

func TestEnvUsesChatBaseURL(t *testing.T) {
	v := Settings{
		Providers: []Provider{{
			ID: "gw", BaseURL: "http://127.0.0.1:7863/v1",
			APIKey: "sk-1", Models: []string{"cn:deepseek"},
		}},
		Selected: Selection{Provider: "gw", Model: "cn:deepseek"},
	}
	env := strings.Join(v.Env(), ",")
	if !strings.Contains(env, "ANTHROPIC_BASE_URL=http://127.0.0.1:7863") {
		t.Fatalf("对话地址应剥掉 /v1: %v", env)
	}
	if strings.Contains(env, "ANTHROPIC_BASE_URL=http://127.0.0.1:7863/v1") {
		t.Fatalf("不应保留 /v1: %v", env)
	}
}

func TestMask(t *testing.T) {
	cases := []struct{ in, want string }{
		{"", ""},
		{"abc", "•••"},
		{"abcdefghij", "ab••••••ij"},
		{"sk-ant-api03-verylongsecretvalue", "sk-ant••••••alue"},
	}
	for _, c := range cases {
		if got := Mask(c.in); got != c.want {
			t.Fatalf("Mask(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}

func TestAutoCompactEnv(t *testing.T) {
	v := Settings{AutoCompactWindow: "200k", DisableUnknownModelWindow: true}
	env := strings.Join(v.Env(), ",")
	if !strings.Contains(env, "CLAUDE_CODE_AUTO_COMPACT_WINDOW=200k") {
		t.Fatalf("缺少窗口设置: %v", env)
	}
	if !strings.Contains(env, "CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1") {
		t.Fatalf("缺少未知模型窗口开关: %v", env)
	}
	if strings.Contains(strings.Join(Settings{}.Env(), ","), "DISABLE_UNKNOWN") {
		t.Fatal("未开启时不应注入")
	}
}

// 模型声明的容量要同时告诉 CLI：上下文窗口走 MAX_CONTEXT_TOKENS，
// 输出上限走 MAX_OUTPUT_TOKENS；全局压缩窗口是独立设置。
func TestEnvUsesModelCapacity(t *testing.T) {
	v := Settings{
		Providers: []Provider{{
			ID: "gw", Models: []string{"m1"},
			ModelMeta: map[string]ModelSpec{"m1": {ContextWindow: 1000000, MaxOutputTokens: 128000}},
		}},
		Selected: Selection{Provider: "gw", Model: "m1"},
	}
	env := strings.Join(v.Env(), ",")
	if !strings.Contains(env, "CLAUDE_CODE_MAX_CONTEXT_TOKENS=1000000") {
		t.Fatalf("缺少模型上下文窗口: %v", env)
	}
	if !strings.Contains(env, "CLAUDE_CODE_MAX_OUTPUT_TOKENS=128000") {
		t.Fatalf("缺少模型最大输出: %v", env)
	}

	v.AutoCompactWindow = "200k"
	env = strings.Join(v.Env(), ",")
	if !strings.Contains(env, "CLAUDE_CODE_AUTO_COMPACT_WINDOW=200k") {
		t.Fatalf("全局压缩窗口应独立注入: %v", env)
	}
	if !strings.Contains(env, "CLAUDE_CODE_MAX_CONTEXT_TOKENS=1000000") {
		t.Fatalf("上下文窗口不应被压缩窗口顶掉: %v", env)
	}

	// 没有选中模型时不应凭空注入容量。
	if got := strings.Join((Settings{}).Env(), ","); strings.Contains(got, "MAX_OUTPUT_TOKENS") || strings.Contains(got, "MAX_CONTEXT_TOKENS") || strings.Contains(got, "AUTO_COMPACT") {
		t.Fatalf("空配置不应注入容量: %v", got)
	}
}

// 429/额度耗尽不应让用户等几分钟：默认重试 10 次，这里压到 2 次并封顶单次等待。
func TestEnvFailsFastOnRateLimit(t *testing.T) {
	env := strings.Join(Settings{}.Env(), ",")
	for _, want := range []string{
		"CLAUDE_CODE_MAX_RETRIES=2",
		"CLAUDE_CODE_OVERLOADED_RETRY_MAX_WAIT_MS=5000",
		"CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES=0",
	} {
		if !strings.Contains(env, want) {
			t.Fatalf("缺少 %s: %v", want, env)
		}
	}
}

// 上游一个字节都不回时的判定阈值压到 60s（默认 5 分钟，见 Settings.Env 的注释）。
//
// 关键是不能写成 CLAUDE_STREAM_IDLE_TIMEOUT_MS：它被 CLI 抬到 300000 下限，
// 设 60s 等于把 firstParty 的 180s 默认值改成 5 分钟，比不设还慢（实测 2.1.329）。
func TestEnvSetsByteStreamIdleTimeout(t *testing.T) {
	env := strings.Join(Settings{}.Env(), ",")
	if !strings.Contains(env, "CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=60000") {
		t.Fatalf("缺少字节流空闲阈值: %v", env)
	}
	if strings.Contains(env, "CLAUDE_STREAM_IDLE_TIMEOUT_MS=") {
		t.Fatalf("不该碰 CLAUDE_STREAM_IDLE_TIMEOUT_MS（有 300000 下限，设小反而更慢）: %v", env)
	}
}

// 模型回退必须无条件关掉：CLI 会在好几条路径上悄悄换模型（可用性回退链、
// 积分 consent gate、拒答回退）。界面上写着「当前模型」就必须真的是那个模型——
// 换个模型重试对用户是不可见的行为改变，不能靠「ANTHROPIC_DEFAULT_* 恰好都指向
// 同一个模型」这种巧合来保证（配了第二个模型就会重新长出回退）。
func TestEnvDisablesModelFallback(t *testing.T) {
	// 没有选中模型时也必须注入：回退是 CLI 的行为，与有没有配 provider 无关。
	for _, v := range []Settings{
		{},
		{
			Providers: []Provider{{ID: "gw", Models: []string{"m1"}}},
			Selected:  Selection{Provider: "gw", Model: "m1"},
		},
	} {
		env := strings.Join(v.Env(), ",")
		if !strings.Contains(env, "CLAUDE_CODE_NO_MODEL_FALLBACK=1") {
			t.Fatalf("没有关掉模型回退: %v", env)
		}
	}
}

// 「非必要流量」默认拦截（注入 DISABLE_NONESSENTIAL_TRAFFIC）；显式「允许」后才不带。
// NAS 部署下这些请求本来一个都发不出去，拦掉是更合理的默认。
func TestEnvNonessentialTraffic(t *testing.T) {
	env := strings.Join(Settings{}.Env(), ",")
	if !strings.Contains(env, "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1") {
		t.Fatalf("默认应拦截非必要流量: %v", env)
	}
	allowed := Settings{NonessentialTrafficAllowed: true}
	if strings.Contains(strings.Join(allowed.Env(), ","), "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC") {
		t.Fatalf("显式允许后不该注入: %v", strings.Join(allowed.Env(), ","))
	}
}

// 持久化闭环：开关落盘后重开还在，且 Public 永远给出确定的布尔值（不是指针）。
func TestNonessentialTrafficAllowedPersistAndPublic(t *testing.T) {
	s, path := openTemp(t)
	if s.Get().NonessentialTrafficAllowedValue() {
		t.Fatalf("默认应为拦截（false）")
	}
	allowed := true
	if _, err := s.Apply(Patch{NonessentialTrafficAllowed: &allowed}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if !s.Get().NonessentialTrafficAllowedValue() {
		t.Fatalf("打开后读回应为 true")
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if !reopened.Get().NonessentialTrafficAllowedValue() {
		t.Fatalf("重开后丢失: %v", reopened.Public().NonessentialTrafficAllowed)
	}
	blocked := false
	if _, err := reopened.Apply(Patch{NonessentialTrafficAllowed: &blocked}); err != nil {
		t.Fatalf("Apply(off): %v", err)
	}
	if reopened.Public().NonessentialTrafficAllowed {
		t.Fatalf("关闭后 Public 应为 false")
	}
}

// 子代理模型：按提供商存一个，注入 CLAUDE_CODE_SUBAGENT_MODEL；模型被移除时跟着清空。
//
// 它只是**默认值**：CLI 的解析顺序是 调用参数 > 定义里的 model > 本变量 > 主对话模型，
// 所以不能把它当成「强制所有子代理用这个模型」——那需要 _FORCE，会连用户的 agent 定义一起盖掉。
func TestSubagentModelEnvAndPrune(t *testing.T) {
	s, path := openTemp(t)
	// 没有选中提供商时一个字节都不注入（空值会让 CLI 的继承链断在这里）。
	if env := strings.Join(Settings{}.Env(), ","); strings.Contains(env, "CLAUDE_CODE_SUBAGENT_MODEL") {
		t.Fatalf("未指定子代理模型却注入了变量: %v", env)
	}

	providers := []ProviderPatch{{
		ID:            "gw",
		BaseURL:       "https://gw.example/anthropic",
		APIKey:        "k",
		Models:        []string{"m1", "m2"},
		SubagentModel: strPtr("m2"),
	}}
	if _, err := s.Apply(Patch{
		Providers: &providers,
		Selected:  &Selection{Provider: "gw", Model: "m1"},
	}); err != nil {
		t.Fatalf("Apply: %v", err)
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.Get().Providers[0].SubagentModel; got != "m2" {
		t.Fatalf("重开后 SubagentModel = %q", got)
	}
	if got := reopened.Public().Providers[0].SubagentModel; got != "m2" {
		t.Fatalf("Public 里 = %q", got)
	}
	if env := strings.Join(reopened.Get().Env(), ","); !strings.Contains(env, "CLAUDE_CODE_SUBAGENT_MODEL=m2") {
		t.Fatalf("缺少 CLAUDE_CODE_SUBAGENT_MODEL: %v", env)
	}

	// 旧前端包（浏览器缓存里还没这个字段）保存提供商时不能把选择抹掉：
	// 与 Auth 的「空串=沿用旧值」同一类坑，这里用 nil 表示「没带这个字段」。
	legacy := []ProviderPatch{{ID: "gw", BaseURL: "https://gw.example/anthropic", Models: []string{"m1", "m2"}}}
	if _, err := s.Apply(Patch{Providers: &legacy}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if got := s.Get().Providers[0].SubagentModel; got != "m2" {
		t.Fatalf("旧前端保存后 SubagentModel 应沿用 %q，实际 %q", "m2", got)
	}

	// 显式空串才是清除（新前端选「不指定」走这条路）。
	cleared := []ProviderPatch{{ID: "gw", BaseURL: "https://gw.example/anthropic", Models: []string{"m1", "m2"}, SubagentModel: strPtr("")}}
	if _, err := s.Apply(Patch{Providers: &cleared}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if got := s.Get().Providers[0].SubagentModel; got != "" {
		t.Fatalf("显式清空后应变成空串，实际 %q", got)
	}

	// 删掉被选中的那个模型：悬空的 ID 会让 CLI 派不出子代理，必须跟着清空。
	if _, err := s.Apply(Patch{Providers: &[]ProviderPatch{{
		ID: "gw", BaseURL: "https://gw.example/anthropic", Models: []string{"m1", "m2"}, SubagentModel: strPtr("m2"),
	}}}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	same := []ProviderPatch{{ID: "gw", BaseURL: "https://gw.example/anthropic", Models: []string{"m1"}, SubagentModel: strPtr("m2")}}
	if _, err := s.Apply(Patch{Providers: &same}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if got := s.Get().Providers[0].SubagentModel; got != "" {
		t.Fatalf("模型被移除后 SubagentModel 应清空，实际 %q", got)
	}
	if env := strings.Join(s.Get().Env(), ","); strings.Contains(env, "CLAUDE_CODE_SUBAGENT_MODEL") {
		t.Fatalf("清空后仍注入了变量: %v", env)
	}
}

// 手改 settings.json 写出一个已经不在模型列表里的子代理模型：Open 时自愈，
// 否则 Public 会把它回给前端（下拉里显示成空），Env 会把它交给 CLI（派子代理 404）。
func TestSubagentModelDanglingHealedOnOpen(t *testing.T) {
	s, path := openTemp(t)
	if _, err := s.Apply(Patch{Providers: &[]ProviderPatch{{
		ID: "gw", BaseURL: "https://gw.example/anthropic", Models: []string{"m1"}, SubagentModel: strPtr("m1"),
	}}}); err != nil {
		t.Fatalf("Apply: %v", err)
	}

	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var cfg Settings
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatal(err)
	}
	cfg.Providers[0].SubagentModel = "gone"
	edited, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, edited, 0o600); err != nil {
		t.Fatal(err)
	}

	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.Get().Providers[0].SubagentModel; got != "" {
		t.Fatalf("悬空的 SubagentModel 应在 Open 时清空，实际 %q", got)
	}
	if env := strings.Join(reopened.Get().Env(), ","); strings.Contains(env, "CLAUDE_CODE_SUBAGENT_MODEL") {
		t.Fatalf("悬空值不应注入: %v", env)
	}
}

func TestModelMetaAndEffort(t *testing.T) {
	s, _ := openTemp(t)
	if _, err := s.Apply(Patch{
		Providers: &[]ProviderPatch{{
			ID:     "gw",
			Models: []string{"m1", "m2"},
			ModelMeta: map[string]ModelSpec{
				"m1": {Name: "模型一", ReasoningEfforts: []string{"low", "high"}, SupportsImage: true, ContextWindow: 1000000, MaxOutputTokens: 128000},
				"m2": {ReasoningEfforts: []string{"bogus"}},
			},
		}},
		Selected: &Selection{Provider: "gw", Model: "m1", Effort: "low"},
	}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	got := s.Get()
	p := got.Providers[0]
	spec := p.ModelMeta["m1"]
	if spec.Name != "模型一" || !spec.SupportsImage {
		t.Fatalf("m1 meta = %+v", spec)
	}
	if spec.ContextWindow != 1000000 || spec.MaxOutputTokens != 128000 {
		t.Fatalf("容量字段应保留: %+v", spec)
	}
	if len(p.ModelMeta["m2"].ReasoningEfforts) != 0 {
		t.Fatalf("非法强度应被过滤: %+v", p.ModelMeta["m2"])
	}
	_, model, active, ok := got.ActiveModel()
	if !ok || model != "m1" || active.Name != "模型一" {
		t.Fatalf("ActiveModel = %q %+v ok=%v", model, active, ok)
	}
	if eff := got.DefaultEffort(); eff != "low" {
		t.Fatalf("DefaultEffort = %q", eff)
	}

	// 未选择（空串）= 默认档：不向 API 声明推理等级；未声明的档位一律归一到默认。
	for _, tc := range []struct{ selected, want string }{
		{"", ""},
		{"high", "high"},
		{"nope", ""},
	} {
		if _, err := s.Apply(Patch{Selected: &Selection{Provider: "gw", Model: "m1", Effort: tc.selected}}); err != nil {
			t.Fatalf("Apply(%q): %v", tc.selected, err)
		}
		if eff := s.Get().DefaultEffort(); eff != tc.want {
			t.Fatalf("选中的 %q 应归一成 %q，实际 %q", tc.selected, tc.want, eff)
		}
	}
}

func TestEffortClearedForModelWithoutLevels(t *testing.T) {
	s, _ := openTemp(t)
	if _, err := s.Apply(Patch{
		Providers: &[]ProviderPatch{{
			ID: "gw", Models: []string{"m1", "m2"},
			ModelMeta: map[string]ModelSpec{"m1": {ReasoningEfforts: []string{"low", "high"}}, "m2": {}},
		}},
		Selected: &Selection{Provider: "gw", Model: "m2", Effort: "high"},
	}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	// 没有声明档位的模型不暴露档位，残留值要被清掉。
	if eff := s.Get().DefaultEffort(); eff != "" {
		t.Fatalf("未声明档位时应为空，实际 %q", eff)
	}
}

func TestModelMetaPrunedWhenModelRemoved(t *testing.T) {
	s, _ := openTemp(t)
	if _, err := s.Apply(Patch{Providers: &[]ProviderPatch{{
		ID: "gw", Models: []string{"a", "b"},
		ModelMeta: map[string]ModelSpec{"a": {Name: "A"}, "b": {Name: "B"}},
	}}}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Apply(Patch{Providers: &[]ProviderPatch{{
		ID: "gw", Models: []string{"a"}, ModelMeta: map[string]ModelSpec{"a": {Name: "A"}, "b": {Name: "B"}},
	}}}); err != nil {
		t.Fatal(err)
	}
	p, _ := s.Get().Provider("gw")
	if _, ok := p.ModelMeta["b"]; ok {
		t.Fatalf("已移除模型的元数据不应保留: %+v", p.ModelMeta)
	}
}

func TestPreferencesPatchAndDefaults(t *testing.T) {
	s, path := openTemp(t)
	got := s.Get()
	if got.Locale != DefaultLocale || got.FontSize != DefaultFontSize {
		t.Fatalf("默认界面偏好 = %+v", got)
	}
	locale, size := "en", 17
	if _, err := s.Apply(Patch{Locale: &locale, FontSize: &size}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	got = reopened.Get()
	if got.Locale != "en" || got.FontSize != 17 {
		t.Fatalf("重开后偏好 = %+v", got)
	}

	badLocale := "fr"
	if _, err := s.Apply(Patch{Locale: &badLocale}); err == nil {
		t.Fatal("非法语言应报错")
	}
	badSize := 99
	if _, err := s.Apply(Patch{FontSize: &badSize}); err == nil {
		t.Fatal("非法字号应报错")
	}
}

// 空闲回收阈值：默认 10 分钟、改完落盘、越界拒绝，坏配置文件回落默认值。
//
// 它决定 manager 多久回收一次常驻进程，所以「读回来的值」必须永远落在
// 合法区间内——手改 settings.json 写个 0 或 999 不能让回收循环疯转或永不触发。
func TestIdleMinutesDefaultsAndValidation(t *testing.T) {
	s, path := openTemp(t)
	if got := s.IdleMinutes(); got != DefaultIdleMinutes {
		t.Fatalf("默认空闲回收 = %d, want %d", got, DefaultIdleMinutes)
	}
	if got := s.Public().IdleMinutes; got != DefaultIdleMinutes {
		t.Fatalf("Public 里的默认值 = %d", got)
	}

	want := 25
	if _, err := s.Apply(Patch{IdleMinutes: &want}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.IdleMinutes(); got != want {
		t.Fatalf("重开后 = %d, want %d", got, want)
	}

	for _, bad := range []int{0, 4, 61, -1} {
		v := bad
		if _, err := s.Apply(Patch{IdleMinutes: &v}); err == nil {
			t.Fatalf("%d 分钟应被拒绝", bad)
		}
	}
}

// 常驻会话数：默认 8、范围 6–12、改完落盘、越界拒绝、坏配置文件回落默认值。
//
// 它决定 manager 最多同时养几个 claude 子进程，所以「读回来的值」必须永远落在
// 合法区间内——手改 settings.json 写个 0 会让所有新建会话都被 ErrTooMany 挡住。
func TestMaxSessionsDefaultsAndValidation(t *testing.T) {
	s, path := openTemp(t)
	if got := s.MaxSessions(); got != DefaultMaxSessions {
		t.Fatalf("默认常驻会话数 = %d, want %d", got, DefaultMaxSessions)
	}
	if got := s.Public().MaxSessions; got != DefaultMaxSessions {
		t.Fatalf("Public 里的默认值 = %d", got)
	}

	want := 12
	if _, err := s.Apply(Patch{MaxSessions: &want}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.MaxSessions(); got != want {
		t.Fatalf("重开后 = %d, want %d", got, want)
	}

	for _, bad := range []int{0, 5, 13, -2} {
		v := bad
		if _, err := s.Apply(Patch{MaxSessions: &v}); err == nil {
			t.Fatalf("%d 个常驻会话应被拒绝", bad)
		}
	}
}

// 手改配置文件写出的越界值不能让「一个会话都起不来」：Open 时回落默认值。
func TestMaxSessionsBadConfigFallsBack(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	if err := os.WriteFile(path, []byte(`{"max_sessions": 0}`), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := s.MaxSessions(); got != DefaultMaxSessions {
		t.Fatalf("越界配置应回落默认值，实际 %d", got)
	}
}

// 子代理规模：默认值刻意比 CLI 原生的小（10 并发 / 1 层），改完落盘，
// 越界拒绝，坏配置文件回落默认值；两个值都必须无条件注入环境变量。
func TestSubagentLimitsDefaultsAndEnv(t *testing.T) {
	s, path := openTemp(t)
	if got := s.Get().SubagentMaxConcurrentValue(); got != DefaultSubagentMaxConcurrent {
		t.Fatalf("默认并发上限 = %d, want %d", got, DefaultSubagentMaxConcurrent)
	}
	if got := s.Get().SubagentSpawnDepthValue(); got != DefaultSubagentSpawnDepth {
		t.Fatalf("默认递归深度 = %d, want %d", got, DefaultSubagentSpawnDepth)
	}
	pub := s.Public()
	if pub.SubagentMaxConcurrent != DefaultSubagentMaxConcurrent || pub.SubagentSpawnDepth != DefaultSubagentSpawnDepth {
		t.Fatalf("Public 里的默认值 = %d/%d", pub.SubagentMaxConcurrent, pub.SubagentSpawnDepth)
	}
	// 零值配置（没跑过 Open 的 Settings{}）也要注入合法值：0 会让 CLI
	// 一个子代理都派不出来。
	env := strings.Join(Settings{}.Env(), ",")
	for _, want := range []string{
		fmt.Sprintf("CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS=%d", DefaultSubagentMaxConcurrent),
		fmt.Sprintf("CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=%d", DefaultSubagentSpawnDepth),
	} {
		if !strings.Contains(env, want) {
			t.Fatalf("Env 缺少 %q: %v", want, env)
		}
	}

	concurrent, depth := 30, 4
	if _, err := s.Apply(Patch{SubagentMaxConcurrent: &concurrent, SubagentSpawnDepth: &depth}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	env = strings.Join(reopened.Get().Env(), ",")
	for _, want := range []string{
		"CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS=30",
		"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=4",
	} {
		if !strings.Contains(env, want) {
			t.Fatalf("重开后 Env 缺少 %q: %v", want, env)
		}
	}

	for _, bad := range []int{0, -1, MaxSubagentMaxConcurrent + 1} {
		v := bad
		if _, err := s.Apply(Patch{SubagentMaxConcurrent: &v}); err == nil {
			t.Fatalf("并发上限 %d 应被拒绝", bad)
		}
	}
	for _, bad := range []int{0, -1, MaxSubagentSpawnDepth + 1} {
		v := bad
		if _, err := s.Apply(Patch{SubagentSpawnDepth: &v}); err == nil {
			t.Fatalf("递归深度 %d 应被拒绝", bad)
		}
	}

	// 手改配置写出越界值：读回来必须是默认值，不能让 0 或 999 进 CLI。
	var raw Settings
	raw.SubagentMaxConcurrent = 999
	raw.SubagentSpawnDepth = -3
	normalizePreferences(&raw)
	if raw.SubagentMaxConcurrent != DefaultSubagentMaxConcurrent || raw.SubagentSpawnDepth != DefaultSubagentSpawnDepth {
		t.Fatalf("越界值没回落默认: %d/%d", raw.SubagentMaxConcurrent, raw.SubagentSpawnDepth)
	}
}

// 转录保留期：默认 180、范围 30–3650、改完落盘、越界拒绝、坏配置文件回落默认值。
//
// 两条都要钉住：
//   - **下限 30**（不是 1）：调小等于「下次随便哪个 claude 进程启动时一次删掉一大批
//     还能用的历史」，实测 5 天窗口扫掉过 567 条真实对话（坑库 4.4.2）；
//   - **0 与负值必须回落**：CLI 对 0 的处理是拒绝启动（Number must be greater than 0），
//     手改 settings.json 写个 0 不能让所有会话都起不来。
func TestCleanupPeriodDaysDefaultsAndValidation(t *testing.T) {
	s, path := openTemp(t)
	if got := s.CleanupPeriodDays(); got != DefaultCleanupPeriodDays {
		t.Fatalf("默认保留期 = %d, want %d", got, DefaultCleanupPeriodDays)
	}
	if got := s.Public().CleanupPeriodDays; got != DefaultCleanupPeriodDays {
		t.Fatalf("Public 里的默认值 = %d", got)
	}

	want := 365
	if _, err := s.Apply(Patch{CleanupPeriodDays: &want}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.CleanupPeriodDays(); got != want {
		t.Fatalf("重开后 = %d, want %d", got, want)
	}

	for _, bad := range []int{0, -1, MinCleanupPeriodDays - 1, MaxCleanupPeriodDays + 1} {
		v := bad
		if _, err := s.Apply(Patch{CleanupPeriodDays: &v}); err == nil {
			t.Fatalf("%d 天应被拒绝", bad)
		}
	}
	// 下限本身必须能存：30 是 CLI 自己的默认值，用户想回到那一档要存得进去。
	min := MinCleanupPeriodDays
	if _, err := s.Apply(Patch{CleanupPeriodDays: &min}); err != nil {
		t.Fatalf("下限 %d 天应被接受: %v", min, err)
	}

	// 手改配置写出 0 / 负值：读回来必须是默认值，不能让 CLI 拒绝启动。
	var raw Settings
	normalizePreferences(&raw)
	if raw.CleanupPeriodDays != DefaultCleanupPeriodDays {
		t.Fatalf("0 没回落默认: %d", raw.CleanupPeriodDays)
	}
	for _, bad := range []int{-5, MinCleanupPeriodDays - 1} {
		raw.CleanupPeriodDays = bad
		normalizePreferences(&raw)
		if raw.CleanupPeriodDays != DefaultCleanupPeriodDays {
			t.Fatalf("%d 天没回落默认: %d", bad, raw.CleanupPeriodDays)
		}
	}
}

// 提交署名默认关闭；显式开了要能存住、重开还在。
//
// 用指针存是为了区分「老配置里没这个字段」（→ 默认关）与「用户显式开了」：
// 普通 bool 的零值会把两者混成一个，于是升级之后所有显式打开过的部署
// 都会发现署名被悄悄关掉了。
func TestCommitAttributionDefaultsAndPersist(t *testing.T) {
	s, path := openTemp(t)
	if got := s.CommitAttribution(); got != DefaultCommitAttribution {
		t.Fatalf("默认署名开关 = %v, want %v", got, DefaultCommitAttribution)
	}
	if DefaultCommitAttribution {
		t.Fatal("默认必须是关闭：单人本地开发，提交信息是给人看的工作记录")
	}
	if got := s.Public().CommitAttribution; got != DefaultCommitAttribution {
		t.Fatalf("Public 里的默认值 = %v", got)
	}

	on := true
	if _, err := s.Apply(Patch{CommitAttribution: &on}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if !reopened.CommitAttribution() {
		t.Fatal("显式开启后重开应当是开启")
	}
	if !reopened.Public().CommitAttribution {
		t.Fatal("Public 也要如实回传开启")
	}

	off := false
	if _, err := s.Apply(Patch{CommitAttribution: &off}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	reopened, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if reopened.CommitAttribution() {
		t.Fatal("显式关闭后重开应当是关闭")
	}

	// nil = 这次不改：Apply 一份不含该字段的补丁不能把它顶回默认值。
	if _, err := s.Apply(Patch{}); err != nil {
		t.Fatalf("空补丁: %v", err)
	}
	if s.CommitAttribution() {
		t.Fatal("空补丁不该改动署名开关")
	}

	// 老配置（文件里根本没这个键）按默认值处理。
	var raw Settings
	if AttributionEnabled(raw.CommitAttribution) != DefaultCommitAttribution {
		t.Fatal("老配置（nil）应落到默认值")
	}
}

func TestProxyURLPersistAndEnv(t *testing.T) {
	s, path := openTemp(t)
	if _, err := s.Apply(Patch{ProxyURL: strPtr("http://127.0.0.1:7890")}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.Get().ProxyURL; got != "http://127.0.0.1:7890" {
		t.Fatalf("ProxyURL = %q", got)
	}
	env := strings.Join(reopened.Get().Env(), ",")
	for _, want := range []string{
		"HTTPS_PROXY=http://127.0.0.1:7890",
		"ALL_PROXY=http://127.0.0.1:7890",
		"NO_PROXY=localhost,127.0.0.1,::1",
		"NODE_USE_ENV_PROXY=1",
	} {
		if !strings.Contains(env, want) {
			t.Fatalf("Env 缺少 %q: %v", want, env)
		}
	}
	// SOCKS 变量不再注入：设置层只接受 HTTP 代理，留一份 SOCKS_PROXY 只会误导。
	if strings.Contains(env, "SOCKS_PROXY") {
		t.Fatalf("不应注入 SOCKS_PROXY: %v", env)
	}
	// 清空代理后不应再注入代理变量。
	if _, err := s.Apply(Patch{ProxyURL: strPtr("")}); err != nil {
		t.Fatal(err)
	}
	if env := strings.Join(s.Get().Env(), ","); strings.Contains(env, "PROXY=") {
		t.Fatalf("空代理仍注入变量: %v", env)
	}
}

// 手改配置留下的 socks5:// 必须在 Open 时丢掉：claude 拿到它每一轮都报
// `Unable to connect to API (UnsupportedProxyProtocol)`，比直连更糟。
func TestSocksProxyDroppedOnOpen(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "settings.json")
	if err := os.WriteFile(path, []byte(`{"proxy_url":"socks5://127.0.0.1:1080"}`), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := s.Get().ProxyURL; got != "" {
		t.Fatalf("socks5 应被丢弃，得到 %q", got)
	}
	if env := strings.Join(s.Get().Env(), ","); strings.Contains(env, "PROXY=") {
		t.Fatalf("丢弃后不应注入代理变量: %v", env)
	}
}

func TestProxyURLValidation(t *testing.T) {
	if got, err := NormalizeProxyURL(""); err != nil || got != "" {
		t.Fatalf("空串 = %q, %v", got, err)
	}
	for _, ok := range []string{"http://127.0.0.1:7890", "https://proxy.example:443", "http://user:pass@127.0.0.1:7890"} {
		if _, err := NormalizeProxyURL(ok); err != nil {
			t.Fatalf("%q 应合法: %v", ok, err)
		}
	}
	// SOCKS 与其它协议一律拒绝（claude 只认 HTTP 代理）。
	for _, bad := range []string{"127.0.0.1:1080", "ftp://x:1", "socks5://", "http://",
		"socks5://127.0.0.1:1080", "socks5h://proxy.example:1080", "socks4://x:1"} {
		if _, err := NormalizeProxyURL(bad); err == nil {
			t.Fatalf("%q 应被拒绝", bad)
		}
	}
	s, _ := openTemp(t)
	if _, err := s.Apply(Patch{ProxyURL: strPtr("socks5://127.0.0.1:1080")}); err == nil {
		t.Fatal("SOCKS 代理应报错")
	}
}

// npm 镜像源默认阿里云：老配置里没有这个字段，Open 之后读到的必须是默认镜像，
// 且它真的进了 claude 子进程的环境（`npm_config_registry`）。
func TestNpmMirrorDefaultsToAlibabaAndInjected(t *testing.T) {
	s, path := openTemp(t)
	if got := s.Get().NpmMirrorValue(); got != DefaultNpmMirror {
		t.Fatalf("老配置应回落默认镜像 %q，得到 %q", DefaultNpmMirror, got)
	}
	if env := strings.Join(s.Get().Env(), ","); !strings.Contains(env, "npm_config_registry="+DefaultNpmMirror) {
		t.Fatalf("默认镜像应注入子进程环境: %v", env)
	}
	if got := s.Public().NpmMirror; got != DefaultNpmMirror {
		t.Fatalf("Public.NpmMirror = %q", got)
	}

	// 换源 → 落盘 → 重开仍然是它（不能每次启动都退回阿里云）。
	if _, err := s.Apply(Patch{NpmMirror: strPtr("https://repo.huaweicloud.com/repository/npm")}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.Get().NpmMirrorValue(); got != "https://repo.huaweicloud.com/repository/npm" {
		t.Fatalf("重开后镜像源 = %q", got)
	}
}

// 「不注入」是有意义的合法取值：跟随 claude 自己的 .npmrc。空串不能被当成
// 「没设置」而回落默认镜像——那会把自建私有 registry 悄悄换成公共镜像。
func TestNpmMirrorInheritInjectsNothing(t *testing.T) {
	s, path := openTemp(t)
	pub, err := s.Apply(Patch{NpmMirror: strPtr("")})
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if pub.NpmMirror != "" {
		t.Fatalf("Public.NpmMirror = %q，应为空串", pub.NpmMirror)
	}
	if env := strings.Join(s.Get().Env(), ","); strings.Contains(strings.ToLower(env), "npm_config_registry=") {
		t.Fatalf("不注入时不应写镜像变量: %v", env)
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.Get().NpmMirrorValue(); got != "" {
		t.Fatalf("重开后应仍是「不注入」，得到 %q", got)
	}
}

// 只改代理（不带 npm_mirror 字段）不能把镜像源重置：Patch 的 nil 就是这个语义。
func TestNpmMirrorUnchangedByProxyOnlyPatch(t *testing.T) {
	s, _ := openTemp(t)
	if _, err := s.Apply(Patch{NpmMirror: strPtr("https://mirrors.cloud.tencent.com/npm")}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Apply(Patch{ProxyURL: strPtr("http://127.0.0.1:7890")}); err != nil {
		t.Fatal(err)
	}
	if got := s.Get().NpmMirrorValue(); got != "https://mirrors.cloud.tencent.com/npm" {
		t.Fatalf("只改代理时镜像源被改掉了: %q", got)
	}
}

func TestNpmMirrorValidation(t *testing.T) {
	if got, err := NormalizeNpmMirror(""); err != nil || got != "" {
		t.Fatalf("空串 = %q, %v", got, err)
	}
	// 尾斜杠去掉：`…/npm/` 与 `…/npm` 是同一个源，界面上不该显示成两个值。
	if got, err := NormalizeNpmMirror(" https://repo.huaweicloud.com/repository/npm/ "); err != nil || got != "https://repo.huaweicloud.com/repository/npm" {
		t.Fatalf("归一化 = %q, %v", got, err)
	}
	for _, bad := range []string{"file:/opt/mirror", "ftp://x:1", "https://"} {
		if _, err := NormalizeNpmMirror(bad); err == nil {
			t.Fatalf("%q 应被拒绝", bad)
		}
	}
	s, _ := openTemp(t)
	if _, err := s.Apply(Patch{NpmMirror: strPtr("file:/opt/mirror")}); err == nil {
		t.Fatal("非 http(s) 镜像源应报错")
	}
}

// 手改配置留下的坏镜像地址在 Open 时清空（回落默认）：它会被注入每个 claude
// 子进程，一条坏地址就是 claude 里每次 npm 调用都失败。
func TestBadNpmMirrorDroppedOnOpen(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "settings.json")
	if err := os.WriteFile(path, []byte(`{"npm_mirror":"file:/opt/mirror"}`), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	s, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := s.Get().NpmMirrorValue(); got != DefaultNpmMirror {
		t.Fatalf("坏地址应回落默认镜像，得到 %q", got)
	}
}

// 主题只缓存在浏览器：settings.json 里不该再有 theme；旧文件里的 theme 在下次写盘时消失。
func TestThemeNotPersisted(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "settings.json")
	if err := os.WriteFile(path, []byte(`{"theme":"dark","locale":"en"}`), 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	s, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	// 旧配置里的 theme 读进来也不认（结构体已经没有这个字段）。
	if got := s.Public(); strings.Contains(mustJSON(t, got), "theme") {
		t.Fatalf("Public 不应包含 theme: %s", mustJSON(t, got))
	}

	locale := "zh"
	if _, err := s.Apply(Patch{Locale: &locale}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if strings.Contains(string(raw), `"theme"`) {
		t.Fatalf("写盘后仍带 theme: %s", raw)
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return string(b)
}

func TestSearchSettingsDefaultsAndPatch(t *testing.T) {
	s, path := openTemp(t)
	// 老配置没有这几个字段：补默认值，而不是留空（空基地址会让「测试连接」直接报错）。
	if got := s.Get().SearchBaseURL; got != DefaultSearchBaseURL {
		t.Fatalf("默认基地址 = %q", got)
	}
	if got := s.Get().SearchCount; got != DefaultSearchCount {
		t.Fatalf("默认条数 = %d", got)
	}

	base := "https://gw.example.com/api/v1/tools/"
	key := "sk-test-1"
	count := 20
	pub, err := s.Apply(Patch{SearchBaseURL: &base, SearchAPIKey: &key, SearchCount: &count})
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}
	// 尾斜杠要去掉，否则客户端会拼出 //search。
	if pub.SearchBaseURL != "https://gw.example.com/api/v1/tools" {
		t.Fatalf("基地址 = %q", pub.SearchBaseURL)
	}
	if !pub.SearchAPIKeySet || pub.SearchAPIKeyMask != Mask(key) {
		t.Fatalf("密钥脱敏 = %q / set=%v", pub.SearchAPIKeyMask, pub.SearchAPIKeySet)
	}
	if pub.SearchCount != 20 {
		t.Fatalf("条数 = %d", pub.SearchCount)
	}
	// 落盘后重新打开仍在。
	re, err := Open(path)
	if err != nil {
		t.Fatalf("重新打开: %v", err)
	}
	if re.Get().SearchAPIKey != key {
		t.Fatalf("密钥没落盘")
	}

	// 空串=沿用旧值，清空必须显式 clear。
	empty := ""
	if _, err := s.Apply(Patch{SearchAPIKey: &empty}); err != nil {
		t.Fatalf("Apply 空密钥: %v", err)
	}
	if s.Get().SearchAPIKey != key {
		t.Fatalf("空串不该清空密钥")
	}
	clearTrue := true
	pub, err = s.Apply(Patch{SearchClearKey: &clearTrue})
	if err != nil || pub.SearchAPIKeySet {
		t.Fatalf("clear_search_key 没生效: %v %v", err, pub.SearchAPIKeySet)
	}
}

// 老配置里的 `search_enabled` 开关要按原意收掉：关掉过的人不该在升级后被
// 悄悄打开并开始花搜索费。
func TestOpenRetiresSearchEnabledFlag(t *testing.T) {
	for _, c := range []struct {
		name    string
		flag    bool
		wantKey string
	}{
		{name: "开着", flag: true, wantKey: "sk-keep"},
		{name: "关着", flag: false, wantKey: ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "settings.json")
			body, _ := json.Marshal(map[string]any{
				"search_base_url": "https://api.deepseek.com/v1/tools",
				"search_api_key":  "sk-keep",
				"search_count":    10,
				"search_enabled":  c.flag,
			})
			if err := os.WriteFile(path, body, 0o600); err != nil {
				t.Fatal(err)
			}
			s, err := Open(path)
			if err != nil {
				t.Fatalf("Open: %v", err)
			}
			if got := s.Get().SearchAPIKey; got != c.wantKey {
				t.Fatalf("密钥 = %q，想要 %q", got, c.wantKey)
			}
			if s.Get().LegacySearchEnabled != nil {
				t.Fatal("残键应当被清掉，不该继续留在内存态里")
			}
			// 落盘一次之后老键就不该再出现在文件里（否则每次启动都要重新判定一遍）。
			if _, err := s.Apply(Patch{}); err != nil {
				t.Fatalf("Apply: %v", err)
			}
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(raw), "search_enabled") {
				t.Fatalf("写回后仍留着 search_enabled: %s", raw)
			}
		})
	}
}

func TestSearchSettingsValidation(t *testing.T) {
	s, _ := openTemp(t)
	bad := "ftp://x"
	if _, err := s.Apply(Patch{SearchBaseURL: &bad}); err == nil {
		t.Fatalf("非 http(s) 基地址应当报错")
	}
	tooMany := 51
	if _, err := s.Apply(Patch{SearchCount: &tooMany}); err == nil {
		t.Fatalf("条数 51 应当报错")
	}
	zero := 0
	if _, err := s.Apply(Patch{SearchCount: &zero}); err == nil {
		t.Fatalf("条数 0 应当报错")
	}
}

// TCP 直连访问：默认关闭、默认 3141；开启必须带合规密码，落盘只有摘要。
func TestTCPAccessDefaults(t *testing.T) {
	s, _ := openTemp(t)
	got := s.Get()
	if got.TCPEnabled {
		t.Fatal("端口访问默认必须关闭")
	}
	if got.TCPPort != DefaultTCPPort {
		t.Fatalf("TCPPort = %d, want %d", got.TCPPort, DefaultTCPPort)
	}
	if got.TCPPasswordHash != "" {
		t.Fatal("默认不应有密码摘要")
	}
	if got.LoginTTLHours != DefaultLoginTTLHours {
		t.Fatalf("LoginTTLHours = %d, want %d", got.LoginTTLHours, DefaultLoginTTLHours)
	}
	pub := s.Public()
	if pub.TCPEnabled || pub.TCPPasswordSet || pub.TCPPort != DefaultTCPPort {
		t.Fatalf("Public 默认值不对: %+v", pub)
	}
	if pub.LoginTTLHours != DefaultLoginTTLHours {
		t.Fatalf("Public.LoginTTLHours = %d, want %d", pub.LoginTTLHours, DefaultLoginTTLHours)
	}
	if ttl := s.LoginTTL(); ttl != DefaultLoginTTLHours*time.Hour {
		t.Fatalf("LoginTTL() = %v, want %v", ttl, DefaultLoginTTLHours*time.Hour)
	}
}

// 登录有效期 12–72 小时，越界直接报错；落盘后重启仍然读得回来。
func TestLoginTTLHours(t *testing.T) {
	s, path := openTemp(t)
	for _, bad := range []int{11, 0, 73, -24} {
		v := bad
		if _, err := s.Apply(Patch{LoginTTLHours: &v}); err == nil {
			t.Fatalf("有效期 %d 小时应当报错", bad)
		}
	}
	v := 48
	pub, err := s.Apply(Patch{LoginTTLHours: &v})
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if pub.LoginTTLHours != 48 {
		t.Fatalf("Public.LoginTTLHours = %d, want 48", pub.LoginTTLHours)
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if got := reopened.LoginTTL(); got != 48*time.Hour {
		t.Fatalf("重启后 LoginTTL() = %v, want 48h", got)
	}
}

// 手改配置文件写了越界值要回落默认：0 会让令牌一签发就过期。
func TestLoginTTLNormalize(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "settings.json")
	if err := os.WriteFile(path, []byte(`{"login_ttl_hours": 500}`), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if got := s.Get().LoginTTLHours; got != DefaultLoginTTLHours {
		t.Fatalf("越界值应回落默认: %d", got)
	}
}

func TestTCPAccessRequiresStrongPassword(t *testing.T) {
	s, path := openTemp(t)
	on := true
	if _, err := s.Apply(Patch{TCPEnabled: &on}); err == nil {
		t.Fatal("没有密码时开启端口访问应当报错")
	}
	for _, weak := range []string{"short", "allletters", "12345678"} {
		pwd := weak
		if _, err := s.Apply(Patch{TCPEnabled: &on, TCPPassword: &pwd}); err == nil {
			t.Fatalf("弱密码 %q 应当报错", weak)
		}
	}

	pwd := "s3cret-123"
	port := 4040
	pub, err := s.Apply(Patch{TCPEnabled: &on, TCPPort: &port, TCPPassword: &pwd})
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if !pub.TCPEnabled || pub.TCPPort != 4040 || !pub.TCPPasswordSet {
		t.Fatalf("Public = %+v", pub)
	}

	got := s.Get()
	if got.TCPPasswordHash == "" {
		t.Fatal("密码摘要没落盘")
	}
	if strings.Contains(got.TCPPasswordHash, pwd) {
		t.Fatalf("摘要里出现了明文: %s", got.TCPPasswordHash)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), pwd) {
		t.Fatalf("settings.json 里有明文密码: %s", raw)
	}
	pubJSON, _ := json.Marshal(pub)
	if strings.Contains(string(pubJSON), got.TCPPasswordHash) {
		t.Fatalf("Public 回传了密码摘要: %s", pubJSON)
	}

	re, err := Open(path)
	if err != nil {
		t.Fatalf("重新打开: %v", err)
	}
	if reloaded := re.Get(); !reloaded.TCPEnabled || !authz.VerifyPassword(reloaded.TCPPasswordHash, pwd) {
		t.Fatalf("落盘后无法用原密码登录: %+v", reloaded)
	}

	// 空串=沿用旧密码（与其它密钥一致）。
	empty := ""
	if _, err := s.Apply(Patch{TCPPassword: &empty}); err != nil {
		t.Fatalf("Apply 空密码: %v", err)
	}
	if s.Get().TCPPasswordHash != got.TCPPasswordHash {
		t.Fatal("空串不该改密码")
	}

	// 关闭端口访问后密码可以保留，供下次开启直接使用。
	off := false
	if _, err := s.Apply(Patch{TCPEnabled: &off}); err != nil {
		t.Fatalf("关闭: %v", err)
	}
	if s.Get().TCPEnabled {
		t.Fatal("应当已关闭")
	}
	if s.Get().TCPPasswordHash == "" {
		t.Fatal("关闭后不应丢掉密码")
	}
}

func TestTCPPortValidation(t *testing.T) {
	s, _ := openTemp(t)
	on := true
	pwd := "s3cret-123"
	if _, err := s.Apply(Patch{TCPPassword: &pwd}); err != nil {
		t.Fatalf("设置密码: %v", err)
	}
	for _, port := range []int{0, 1024, 70000} {
		p := port
		if _, err := s.Apply(Patch{TCPPort: &p, TCPEnabled: &on}); err == nil {
			t.Fatalf("端口 %d 应当报错", port)
		}
	}
	if s.Get().TCPPort != DefaultTCPPort || s.Get().TCPEnabled {
		t.Fatalf("失败的 Apply 不该改动内存态: %+v", s.Get())
	}
	// 1025 是允许的最小端口。
	min := MinTCPPort
	if _, err := s.Apply(Patch{TCPPort: &min, TCPEnabled: &on}); err != nil {
		t.Fatalf("端口 %d 应当允许: %v", min, err)
	}
	if got := s.Get(); got.TCPPort != min || !got.TCPEnabled {
		t.Fatalf("端口 %d 没生效: %+v", min, got)
	}
}

// 「开启但没有密码摘要」的坏配置读进来要回落成关闭，否则连登录都做不到。
func TestNormalizeDisablesEnabledWithoutHash(t *testing.T) {
	path := filepath.Join(t.TempDir(), "settings.json")
	body := `{"tcp_enabled":true,"tcp_port":4141}`
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	got := s.Get()
	if got.TCPEnabled {
		t.Fatalf("无密码的坏配置应回落成关闭: %+v", got)
	}
	if got.TCPPort != 4141 {
		t.Fatalf("端口应保留: %d", got.TCPPort)
	}
}

func TestBashPrefixesDefaultsWhenUnset(t *testing.T) {
	s, path := openTemp(t)
	// 老配置：文件里根本没有 bash_prefixes 这个字段。
	if err := os.WriteFile(path, []byte(`{"locale":"zh"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	got := s.BashPrefixes()
	if len(got) != len(DefaultBashPrefixes) {
		t.Fatalf("未设置时应预填默认值，得到 %v", got)
	}
	// Public 也要给出确定的列表，不能是 null（前端 .map 会直接抛）。
	if pub := s.Public(); len(pub.BashPrefixes) != len(DefaultBashPrefixes) {
		t.Fatalf("Public.BashPrefixes = %v", pub.BashPrefixes)
	}
}

func TestBashPrefixesExplicitEmptyStaysEmpty(t *testing.T) {
	s, _ := openTemp(t)
	// 用户把默认值全删了：必须落成「已设置、值为空」，重启后不能又冒出默认值。
	empty := []string{}
	if _, err := s.Apply(Patch{BashPrefixes: &empty}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if got := s.BashPrefixes(); len(got) != 0 {
		t.Fatalf("显式清空后应为空，得到 %v", got)
	}
	// 重新 Open 一遍（模拟重启）。
	s2, err := Open(s.Path())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if got := s2.BashPrefixes(); len(got) != 0 {
		t.Fatalf("重启后仍应为空，得到 %v", got)
	}
}

func TestBashPrefixesDroppedFromEnv(t *testing.T) {
	// 环境变量里绝不能出现这份名单：它不是「跳过权限」，只是 allow 规则。
	// 这里钉住的是「我们没顺手把它塞进 Env()」。
	s, _ := openTemp(t)
	prefixes := []string{"python3"}
	if _, err := s.Apply(Patch{BashPrefixes: &prefixes}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	for _, kv := range s.Get().Env() {
		if strings.Contains(kv, "python3") {
			t.Fatalf("Bash 前缀不该进环境变量：%s", kv)
		}
	}
}

func TestNormalizeBashPrefixes(t *testing.T) {
	got, err := NormalizeBashPrefixes([]string{" python3 ", "", "node", "python3", "\tgo\t"})
	if err != nil {
		t.Fatalf("NormalizeBashPrefixes: %v", err)
	}
	want := []string{"python3", "node", "go"}
	if len(got) != len(want) {
		t.Fatalf("got %v want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("got %v want %v", got, want)
		}
	}

	// 会拼出畸形规则的字符一律拒掉：CLI 对畸形规则是静默忽略，用户会以为生效了。
	for _, bad := range []string{"a(b", "a:b", "a*b", "a,b", "a\"b", "a'b", `a\b`} {
		if _, err := NormalizeBashPrefixes([]string{bad}); err == nil {
			t.Fatalf("%q 应被拒绝", bad)
		}
	}
	// **空白同样要拒**：--allowedTools 是逗号拼接的单个参数，`git status` 会被 CLI
	// 切成两条规则、两条都失效。界面上却显示「已保存」——静默失效比报错更难查。
	for _, bad := range []string{"git status", "go  test", "npm\trun"} {
		if _, err := NormalizeBashPrefixes([]string{bad}); err == nil {
			t.Fatalf("带空白的前缀 %q 应被拒绝（会被 CLI 切成两条规则，两条都失效）", bad)
		}
	}
	// 超长。
	if _, err := NormalizeBashPrefixes([]string{strings.Repeat("x", MaxBashPrefixLen+1)}); err == nil {
		t.Fatal("超长前缀应被拒绝")
	}
	// 超条数。
	many := make([]string, MaxBashPrefixes+1)
	for i := range many {
		many[i] = fmt.Sprintf("cmd%d", i)
	}
	if _, err := NormalizeBashPrefixes(many); err == nil {
		t.Fatal("超过条数上限应被拒绝")
	}
}

func TestBashPrefixesDirtyConfigFallsBack(t *testing.T) {
	// 手改配置文件留下带括号的前缀：Open 时清掉，否则那批规则会被 CLI 静默忽略。
	_, path := openTemp(t)
	body := `{"bash_prefixes":["python3","a(b"]}`
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	got := s.BashPrefixes()
	if len(got) != len(DefaultBashPrefixes) {
		t.Fatalf("脏值应整份回落默认值，得到 %v", got)
	}
}

func TestBashToolRules(t *testing.T) {
	if got := BashToolRules(nil); got != nil {
		t.Fatalf("空前缀应返回 nil，得到 %v", got)
	}
	got := BashToolRules([]string{"python3", "go"})
	want := []string{"Bash(python3:*)", "Bash(go:*)"}
	if len(got) != len(want) {
		t.Fatalf("got %v want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("got %v want %v", got, want)
		}
	}
}

func TestPublicBashPrefixesIsArrayNotNull(t *testing.T) {
	// 空列表必须序列化成 []，不能是 null——前端 `bash_prefixes.map(...)` 会直接抛。
	s, _ := openTemp(t)
	empty := []string{}
	if _, err := s.Apply(Patch{BashPrefixes: &empty}); err != nil {
		t.Fatalf("Apply: %v", err)
	}
	b, err := json.Marshal(s.Public())
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b), `"bash_prefixes":null`) {
		t.Fatalf("空列表不该序列化成 null：%s", b)
	}
	if !strings.Contains(string(b), `"bash_prefixes":[]`) {
		t.Fatalf("空列表应序列化成 []：%s", b)
	}
}

func TestBashToolRulesForRequiresSandbox(t *testing.T) {
	// 沙箱关掉时必须一条都不加：没有沙箱时一份 allow 规则就是「免审批 + 无隔离」。
	// 实测（沙箱关 + default 档）：带 Bash(python3:*) 的命令免审批，并且真的写穿了
	// 工作区外；无规则时同一条命令弹审批。这条测试钉住的就是这个边界。
	if got := BashToolRulesFor(false, []string{"python3", "go"}); got != nil {
		t.Fatalf("沙箱关掉时不该有任何规则，得到 %v", got)
	}
	// 沙箱开着就照常拼。
	got := BashToolRulesFor(true, []string{"python3"})
	if len(got) != 1 || got[0] != "Bash(python3:*)" {
		t.Fatalf("沙箱开着时应拼出规则，得到 %v", got)
	}
	// 沙箱开着但前缀为空：仍然 nil（不是空切片），保持 JSON 与测试可比较。
	if got := BashToolRulesFor(true, nil); got != nil {
		t.Fatalf("空前缀应返回 nil，得到 %v", got)
	}
}

func TestTitleCadenceDefaultAndApply(t *testing.T) {
	s, _ := openTemp(t)
	if got := s.Get().TitleCadenceValue(); got != DefaultTitleCadence {
		t.Fatalf("默认标题节奏 = %q, want %q", got, DefaultTitleCadence)
	}
	if got := s.Public().TitleCadence; got != DefaultTitleCadence {
		t.Fatalf("Public 默认标题节奏 = %q", got)
	}

	if _, err := s.Apply(Patch{TitleCadence: strPtr(TitleCadenceEveryPrompt)}); err != nil {
		t.Fatalf("Apply(every-prompt): %v", err)
	}
	if got := s.Public().TitleCadence; got != TitleCadenceEveryPrompt {
		t.Fatalf("标题节奏 = %q", got)
	}

	// 没有「关闭」档：非法值必须在保存前被挡住。
	if _, err := s.Apply(Patch{TitleCadence: strPtr("off")}); err == nil {
		t.Fatal("非法标题节奏应当报错")
	}
	if got := s.Get().TitleCadence; got != TitleCadenceEveryPrompt {
		t.Fatalf("失败的补丁不应改动设置: %q", got)
	}

	// 手改配置文件留下的脏值在 Open 时回落默认值。
	raw := Settings{TitleCadence: "whatever"}
	normalizePreferences(&raw)
	if raw.TitleCadence != DefaultTitleCadence {
		t.Fatalf("脏值未回落: %q", raw.TitleCadence)
	}
}

// 默认权限沙箱开 / 关各存一份，互不覆盖。
//
// 合成一份就必须在切开关时收敛（落在另一套里的档位换成回落值），用户的选择会被
// 吃掉；而且「没设过」与「设成了回落值」也分不开，全新部署的默认值就不由这里
// 说了算——实际落在 CLI 的 default（每条命令都问），与界面显示的「工作区内修改」
// 不一致。
func TestDefaultPermissionModePerSandbox(t *testing.T) {
	s, _ := openTemp(t)
	// 全新部署：两份都从没设过 → 各自给出内置默认。
	pub := s.Public()
	if pub.PermissionMode != DefaultPermissionModeSandbox {
		t.Fatalf("沙箱开的默认 = %q，want %q", pub.PermissionMode, DefaultPermissionModeSandbox)
	}
	if pub.PermissionModeNoSandbox != DefaultPermissionModeNative {
		t.Fatalf("沙箱关的默认 = %q，want %q", pub.PermissionModeNoSandbox, DefaultPermissionModeNative)
	}
	// 内置默认必须落在各自那一套里，否则下拉只能显示一个回落值。
	if DefaultPermissionModeSandbox != "workspaceEdit" || DefaultPermissionModeNative != "default" {
		t.Fatalf("内置默认值与 lib/permissionModes 不同源：%q / %q",
			DefaultPermissionModeSandbox, DefaultPermissionModeNative)
	}

	// 两份各写各的：写一份不能带动另一份。
	if _, err := s.Apply(Patch{PermissionMode: strPtr("readOnly")}); err != nil {
		t.Fatal(err)
	}
	pub = s.Public()
	if pub.PermissionMode != "readOnly" || pub.PermissionModeNoSandbox != DefaultPermissionModeNative {
		t.Fatalf("写沙箱那份带动了另一份: %q / %q", pub.PermissionMode, pub.PermissionModeNoSandbox)
	}
	if _, err := s.Apply(Patch{PermissionModeNoSandbox: strPtr("acceptEdits")}); err != nil {
		t.Fatal(err)
	}
	pub = s.Public()
	if pub.PermissionMode != "readOnly" || pub.PermissionModeNoSandbox != "acceptEdits" {
		t.Fatalf("写沙箱关那份带动了另一份: %q / %q", pub.PermissionMode, pub.PermissionModeNoSandbox)
	}

	// 重启之后两份都还在（不是内存态）。
	reopened, err := Open(s.Path())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	pub = reopened.Public()
	if pub.PermissionMode != "readOnly" || pub.PermissionModeNoSandbox != "acceptEdits" {
		t.Fatalf("重新打开后丢了一份: %q / %q", pub.PermissionMode, pub.PermissionModeNoSandbox)
	}
}

// 自动审查开关默认关闭；开启后可持久化，但 auto 永远不能设为默认权限。
func TestAutoModeEnabledAndDefaultPermissionGuard(t *testing.T) {
	s, path := openTemp(t)
	if s.Public().AutoModeEnabled {
		t.Fatal("自动审查开关默认应当关闭")
	}
	pub, err := s.Apply(Patch{AutoModeEnabled: boolPtr(true)})
	if err != nil {
		t.Fatalf("Apply: %v", err)
	}
	if !pub.AutoModeEnabled {
		t.Fatal("开启后 Public.AutoModeEnabled 应为 true")
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if !reopened.Public().AutoModeEnabled {
		t.Fatal("自动审查开关没有持久化")
	}

	// auto 只能做会话级选择，不能写入两份默认权限。
	for name, patch := range map[string]Patch{
		"permission_mode":            {PermissionMode: strPtr("auto")},
		"permission_mode_no_sandbox": {PermissionModeNoSandbox: strPtr("auto")},
	} {
		if _, err := s.Apply(patch); err == nil {
			t.Fatalf("%s 设为 auto 应当被拒绝", name)
		}
	}

	// 手改配置文件留下的 auto 按未设置处理：Public 与新建会话默认都回落内置默认。
	dir := t.TempDir()
	hand := filepath.Join(dir, "auto.json")
	if err := os.WriteFile(hand, []byte(`{"permission_mode":"auto","permission_mode_no_sandbox":"auto","sandbox_enabled":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	h, err := Open(hand)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	hp := h.Public()
	if hp.PermissionMode != DefaultPermissionModeSandbox {
		t.Fatalf("手改的 permission_mode=auto 应回落沙箱默认，得到 %q", hp.PermissionMode)
	}
	if hp.PermissionModeNoSandbox != DefaultPermissionModeNative {
		t.Fatalf("手改的 permission_mode_no_sandbox=auto 应回落原生默认，得到 %q", hp.PermissionModeNoSandbox)
	}
}

// 老配置只有一份 `permission_mode`：按当时的沙箱开关落到对应那一槽，另一槽留空
// （= 从没设过，按那一套的内置默认起）。
func TestMigrateLegacyPermissionMode(t *testing.T) {
	dir := t.TempDir()

	// 沙箱关着的老配置：那份值属于「关」那一槽。
	path := filepath.Join(dir, "off.json")
	if err := os.WriteFile(path, []byte(`{"permission_mode":"acceptEdits","sandbox_enabled":false}`), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err := Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	pub := s.Public()
	if pub.PermissionModeNoSandbox != "acceptEdits" {
		t.Fatalf("老值没落到「关」那一槽: %q", pub.PermissionModeNoSandbox)
	}
	// 「开」那一槽没有值，回落它自己的内置默认。
	if pub.PermissionMode != DefaultPermissionModeSandbox {
		t.Fatalf("「开」那一槽不该被老值顶掉: %q", pub.PermissionMode)
	}

	// 沙箱开着（或缺省）的老配置：老值天然就是「开」那一槽，不用搬。
	path = filepath.Join(dir, "on.json")
	if err := os.WriteFile(path, []byte(`{"permission_mode":"readOnly"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	s, err = Open(path)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	pub = s.Public()
	if pub.PermissionMode != "readOnly" {
		t.Fatalf("老值被改动了: %q", pub.PermissionMode)
	}
	if pub.PermissionModeNoSandbox != DefaultPermissionModeNative {
		t.Fatalf("「关」那一槽应是内置默认: %q", pub.PermissionModeNoSandbox)
	}
}

func TestImageGenSelectionValidatedAppliedAndCleared(t *testing.T) {
	s, path := openTemp(t)
	providers := []ProviderPatch{{
		ID: "gw", BaseURL: "https://gw.example", Models: []string{"raccoon-image", "chat"},
	}}
	if _, err := s.Apply(Patch{Providers: &providers}); err != nil {
		t.Fatalf("保存提供商: %v", err)
	}
	if _, err := s.Apply(Patch{ImageGen: &ImageGen{Provider: "gw", Model: "raccoon-image"}}); err != nil {
		t.Fatalf("保存生图模型: %v", err)
	}
	reopened, err := Open(path)
	if err != nil {
		t.Fatalf("重新打开: %v", err)
	}
	if got := reopened.Get().ImageGen; got.Provider != "gw" || got.Model != "raccoon-image" {
		t.Fatalf("ImageGen = %+v", got)
	}
	p, model, ok := reopened.Get().ImageGenModel()
	if !ok || p.ID != "gw" || model != "raccoon-image" {
		t.Fatalf("ImageGenModel = %+v %q %v", p, model, ok)
	}

	// 不在已添加列表里的模型：拒绝，不落盘。
	if _, err := s.Apply(Patch{ImageGen: &ImageGen{Provider: "gw", Model: "not-added"}}); err == nil {
		t.Fatal("未添加的模型应被拒绝")
	}
	if _, err := s.Apply(Patch{ImageGen: &ImageGen{Provider: "nope", Model: "raccoon-image"}}); err == nil {
		t.Fatal("不存在的提供商应被拒绝")
	}
	if got := s.Get().ImageGen.Model; got != "raccoon-image" {
		t.Fatalf("被拒的补丁不应改值: %+v", s.Get().ImageGen)
	}

	// 删除该模型后悬空引用被清掉（服务随之停用）。
	providers[0].Models = []string{"chat"}
	if _, err := s.Apply(Patch{Providers: &providers}); err != nil {
		t.Fatalf("更新提供商: %v", err)
	}
	if got := s.Get().ImageGen; got != (ImageGen{}) {
		t.Fatalf("模型被移除后应清空 ImageGen: %+v", got)
	}

	// 重新选上再用空值清除。
	if _, err := s.Apply(Patch{ImageGen: &ImageGen{Provider: "gw", Model: "chat"}}); err != nil {
		t.Fatalf("重新选择: %v", err)
	}
	if _, err := s.Apply(Patch{ImageGen: &ImageGen{}}); err != nil {
		t.Fatalf("清除: %v", err)
	}
	if _, _, ok := s.Get().ImageGenModel(); ok {
		t.Fatal("清除后不应再有效")
	}
	pub := s.Public()
	if pub.ImageGen != (ImageGen{}) {
		t.Fatalf("Public.ImageGen = %+v", pub.ImageGen)
	}
}

func TestImageGenerationURLsDeriveFromChatBase(t *testing.T) {
	cases := []struct {
		base string
		want []string
	}{
		{
			base: "https://api.openai.com/v1",
			want: []string{"https://api.openai.com/v1/images/generations", "https://api.openai.com/images/generations"},
		},
		{
			base: "https://gw.example/anthropic",
			want: []string{
				"https://gw.example/anthropic/v1/images/generations",
				"https://gw.example/anthropic/images/generations",
				"https://gw.example/v1/images/generations",
				"https://gw.example/images/generations",
			},
		},
	}
	for _, tc := range cases {
		got := (Provider{BaseURL: tc.base}).ImageGenerationURLs()
		if len(got) != len(tc.want) {
			t.Fatalf("%s: got %v, want %v", tc.base, got, tc.want)
		}
		for i := range got {
			if got[i] != tc.want[i] {
				t.Fatalf("%s: got %v, want %v", tc.base, got, tc.want)
			}
		}
		edits := (Provider{BaseURL: tc.base}).ImageEditURLs()
		if len(edits) != len(got) {
			t.Fatalf("%s: edits got %v, want %d 条", tc.base, edits, len(got))
		}
		for i := range edits {
			want := strings.TrimSuffix(got[i], "/generations") + "/edits"
			if edits[i] != want {
				t.Fatalf("%s: edits[%d] = %q, want %q", tc.base, i, edits[i], want)
			}
		}
	}
}

// 权限档位拼错的值必须在 Apply 就拒绝，不能落盘成未知档位。
func TestApplyRejectsUnknownPermissionMode(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"read_only", "DontAsk", "plan "} {
		mode := bad
		if _, err := s.Apply(Patch{PermissionMode: &mode}); err == nil || strings.TrimSpace(bad) == "plan " {
			// "plan " 会被 TrimSpace 折成合法值；其余必须报错。
			if bad != "plan " {
				t.Fatalf("Apply(%q) 应报错", bad)
			}
		}
	}
	for _, good := range []string{"", "workspaceEdit", "readOnly", "acceptEdits", "bypassPermissions", "dontAsk"} {
		mode := good
		if _, err := s.Apply(Patch{PermissionMode: &mode}); err != nil {
			t.Fatalf("Apply(%q) 应通过: %v", good, err)
		}
	}
	if _, err := s.Apply(Patch{PermissionMode: &[]string{"nope"}[0]}); err == nil {
		t.Fatal("未知档位应报错")
	}
}
