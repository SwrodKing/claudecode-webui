package process

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestArgsAlwaysIncludesStdioPermissionPrompt(t *testing.T) {
	// 这是本项目最关键的单个参数：不带它，需要审批的工具会被 fail-closed 静默拒绝，
	// can_use_tool 永远不会发到前端。
	args := Args(Options{})
	i := slices.Index(args, "--permission-prompt-tool")
	if i < 0 {
		t.Fatal("缺少 --permission-prompt-tool")
	}
	if i+1 >= len(args) || args[i+1] != "stdio" {
		t.Fatalf("--permission-prompt-tool 后面应为 stdio，实际 %v", args)
	}
}

func TestArgsBaseline(t *testing.T) {
	args := Args(Options{})
	for _, want := range []string{"-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"} {
		if !slices.Contains(args, want) {
			t.Fatalf("缺少 %q: %v", want, args)
		}
	}
	// 未要求流式分片时不应带上
	if slices.Contains(args, "--include-partial-messages") {
		t.Fatal("未开启时不应当带 --include-partial-messages")
	}
}

// fork 的语义全在参数顺序上：--resume 旧 → --fork-session → --session-id 新。
// 实测 2.1.326 只有这样才会「把历史复制到新 id、原会话不动」。
func TestArgsFork(t *testing.T) {
	args := Args(Options{Resume: "old-id", SessionID: "new-id", Fork: true})
	i := slices.Index(args, "--resume")
	if i < 0 || i+1 >= len(args) || args[i+1] != "old-id" {
		t.Fatalf("--resume 后应为旧 id: %v", args)
	}
	if len(args) <= i+2 || args[i+2] != "--fork-session" {
		t.Fatalf("--resume 后应紧跟 --fork-session: %v", args)
	}
	assertPair(t, args, "--session-id", "new-id")
}

// 不带 Fork 时绝不能出现 --fork-session：普通 resume 会因此每轮都复制一份转录。
func TestArgsNoForkByDefault(t *testing.T) {
	args := Args(Options{Resume: "old-id", SessionID: "new-id"})
	if slices.Contains(args, "--fork-session") {
		t.Fatalf("未要求分叉时不应带 --fork-session: %v", args)
	}
}

func TestArgsOptions(t *testing.T) {
	args := Args(Options{
		Model:                  "sonnet",
		PermissionMode:         "acceptEdits",
		Resume:                 "sid-1",
		SessionID:              "uuid-1",
		AddDirs:                []string{"/a", "", "/b"},
		IncludePartialMessages: true,
	})
	if !slices.Contains(args, "--include-partial-messages") {
		t.Fatal("应带 --include-partial-messages")
	}
	assertPair(t, args, "--model", "sonnet")
	assertPair(t, args, "--permission-mode", "acceptEdits")
	assertPair(t, args, "--resume", "sid-1")
	assertPair(t, args, "--session-id", "uuid-1")
	// 空目录应被跳过
	if strings.Count(strings.Join(args, " "), "/a") != 1 {
		t.Fatalf("add-dir 处理异常: %v", args)
	}
	if slices.Contains(args, "") {
		t.Fatal("不应包含空参数")
	}
}

func assertPair(t *testing.T, args []string, flag, want string) {
	t.Helper()
	i := slices.Index(args, flag)
	if i < 0 {
		t.Fatalf("缺少 %s", flag)
	}
	if i+1 >= len(args) || args[i+1] != want {
		t.Fatalf("%s 的值 = %v, want %s", flag, args[i+1:], want)
	}
}

func TestCleanEnvStripsAndForces(t *testing.T) {
	in := []string{
		"HOME=/old",
		"PWD=/old",
		"CLAUDECODE=1",
		"CLAUDE_CODE_ENTRYPOINT=cli",
		"ANTHROPIC_BASE_URL=http://relay.local",
		"ANTHROPIC_API_KEY=sk-x",
		"ANTHROPIC_AUTH_TOKEN=tok-x",
		"CLAUDE_CODE_SUBAGENT_MODEL=haiku",
		"CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1",
		"PATH=/usr/bin",
	}
	out := CleanEnv(in, "/new/home", "/new/cwd")

	if slices.Contains(out, "HOME=/old") || slices.Contains(out, "PWD=/old") {
		t.Fatalf("旧的 HOME/PWD 应被剔除: %v", out)
	}
	if slices.Contains(out, "CLAUDECODE=1") || slices.Contains(out, "CLAUDE_CODE_ENTRYPOINT=cli") {
		t.Fatalf("会话标记变量应被剔除: %v", out)
	}
	// 子代理模型由设置页注入，继承值会让「不指定」被宿主环境悄悄覆盖。
	if slices.Contains(out, "CLAUDE_CODE_SUBAGENT_MODEL=haiku") {
		t.Fatalf("继承的子代理模型应被剔除: %v", out)
	}
	// FORCE 会连用户 agent 定义里写死的 model 一起盖掉，设置页从没提供过这一档。
	if slices.Contains(out, "CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1") {
		t.Fatalf("继承的子代理模型 FORCE 应被剔除: %v", out)
	}
	if !slices.Contains(out, "HOME=/new/home") || !slices.Contains(out, "PWD=/new/cwd") {
		t.Fatalf("应强制注入 HOME/PWD: %v", out)
	}
	// 反代地址必须原样保留：这是本项目支持自定义中转的基础。它由 settings.Env()
	// 按选中的提供商注入，继承值留着只会在「没选提供商」时生效，不影响选中那一档
	// （Env() 追加在前面、同名后者生效）。
	if !slices.Contains(out, "ANTHROPIC_BASE_URL=http://relay.local") {
		t.Fatal("ANTHROPIC_BASE_URL 不应被剔除")
	}
	// **凭据必须剔除**，与上面的地址相反。理由不是「谁生效」而是安全：
	// settings.Env() 只在提供商填了密钥时才写一个；不剔除继承值的话，
	// 「用户配了个自建端点、故意不填密钥」会让子进程带着宿主机的官方 key
	// 去请求那个第三方端点。剔除之后这一档就是「一个密钥都没有」。
	if slices.Contains(out, "ANTHROPIC_API_KEY=sk-x") {
		t.Fatalf("继承的凭据应被剔除（否则会被发给第三方端点）: %v", out)
	}
	if slices.Contains(out, "ANTHROPIC_AUTH_TOKEN=tok-x") {
		t.Fatalf("继承的凭据应被剔除（否则会被发给第三方端点）: %v", out)
	}
	// 环境变量重复时后者生效，所以 HOME 只能出现一次。
	if n := countPrefix(out, "HOME="); n != 1 {
		t.Fatalf("HOME 出现 %d 次，应为 1", n)
	}
}

func countPrefix(list []string, prefix string) int {
	n := 0
	for _, kv := range list {
		if strings.HasPrefix(kv, prefix) {
			n++
		}
	}
	return n
}

func TestArgsAllowBypassPermissions(t *testing.T) {
	args := strings.Join(Args(Options{AllowBypassPermissions: true}), " ")
	if !strings.Contains(args, "--allow-dangerously-skip-permissions") {
		t.Fatalf("缺少 --allow-dangerously-skip-permissions: %s", args)
	}
	// 它是能力开关，不是模式：不能顺手把会话起成 bypass。
	if strings.Contains(args, "--dangerously-skip-permissions ") || strings.Contains(args, "--permission-mode bypassPermissions") {
		t.Fatalf("不应改启动模式: %s", args)
	}
	if strings.Contains(strings.Join(Args(Options{}), " "), "--allow-dangerously-skip-permissions") {
		t.Fatal("默认不应带这个开关")
	}
}

func TestArgsEffort(t *testing.T) {
	args := strings.Join(Args(Options{Effort: "high"}), " ")
	if !strings.Contains(args, "--effort high") {
		t.Fatalf("缺少 --effort: %s", args)
	}
	args = strings.Join(Args(Options{}), " ")
	if strings.Contains(args, "--effort") {
		t.Fatalf("空 Effort 不应传参: %s", args)
	}
}

func TestCleanEnvStripsProxy(t *testing.T) {
	env := CleanEnv([]string{
		"HTTPS_PROXY=http://host:1",
		"https_proxy=http://host:1",
		"ALL_PROXY=socks5://host:2",
		"NO_PROXY=example.com",
		"NODE_USE_ENV_PROXY=1",
		"PATH=/bin",
	}, "/home/u", "/work")
	joined := strings.Join(env, ",")
	for _, key := range []string{"HTTPS_PROXY", "https_proxy", "ALL_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY"} {
		if strings.Contains(joined, key+"=") {
			t.Fatalf("继承代理未剔除 %s: %v", key, env)
		}
	}
	if !strings.Contains(joined, "PATH=/bin") {
		t.Fatalf("普通环境变量不应被误删: %v", env)
	}
}

// 子代理正文转发是能力开关：默认不带，只有探测到二进制支持时才加。
func TestArgsForwardSubagentText(t *testing.T) {
	if slices.Contains(Args(Options{IncludePartialMessages: true}), "--forward-subagent-text") {
		t.Fatal("未开启时不应带 --forward-subagent-text")
	}
	if !slices.Contains(Args(Options{ForwardSubagentText: true}), "--forward-subagent-text") {
		t.Fatal("开启时应带 --forward-subagent-text")
	}
}

// hook 生命周期帧同样是能力开关（老版本不认识这个参数会直接起不来）。
// 不带它时 CLI 一条 hook 帧都不发：hook 失败的原因只在 stderr 里，界面看不到；
// 「hook 正在跑」也没有依据，那段本地耗时会被误报成「上游没有响应」。
func TestArgsIncludeHookEvents(t *testing.T) {
	if slices.Contains(Args(Options{IncludePartialMessages: true}), "--include-hook-events") {
		t.Fatal("未开启时不应带 --include-hook-events")
	}
	if !slices.Contains(Args(Options{IncludeHookEvents: true}), "--include-hook-events") {
		t.Fatal("开启时应带 --include-hook-events")
	}
}

// 内置搜索注册后，会话靠这两个参数把内置 WebSearch/WebFetch 挡掉、把自己的
// MCP 搜索工具放行。名字要原样到模型眼前，别被拼成别的形状。
func TestArgsToolRules(t *testing.T) {
	if slices.Contains(Args(Options{}), "--allowedTools") || slices.Contains(Args(Options{}), "--disallowedTools") {
		t.Fatal("没有规则时不应带这两个参数")
	}
	args := Args(Options{
		AllowedTools:    []string{"mcp__ccweb-web__web_search", "mcp__ccweb-web__web_fetch"},
		DisallowedTools: []string{"WebSearch", "WebFetch"},
	})
	joined := strings.Join(args, " ")
	for _, want := range []string{
		"--allowedTools mcp__ccweb-web__web_search,mcp__ccweb-web__web_fetch",
		"--disallowedTools WebSearch,WebFetch",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("缺少 %q: %v", want, args)
		}
	}
}

func TestCleanEnvEnsuresPath(t *testing.T) {
	// 空环境（启动器没给 PATH）时也要补一个可用的 PATH，否则 claude 里的
	// bash 工具与 git 都找不到。
	t.Setenv("PATH", "")
	env := CleanEnv(nil, "/home/cc", "/w")
	found := false
	for _, kv := range env {
		if strings.HasPrefix(kv, "PATH=") && strings.TrimPrefix(kv, "PATH=") != "" {
			found = true
		}
	}
	if !found {
		t.Fatalf("环境里应有非空 PATH: %v", env)
	}

	// 已有 PATH 时保持原样（不要覆盖用户的 PATH）。
	t.Setenv("PATH", "/custom/bin")
	env = CleanEnv([]string{"PATH=/custom/bin"}, "/home/cc", "/w")
	for _, kv := range env {
		if kv == "PATH=" || strings.HasPrefix(kv, "PATH=") && kv != "PATH=/custom/bin" {
			t.Fatalf("PATH 被改写: %v", env)
		}
	}
}

// 极简模式必须走 `--bare` 这个命令行参数，而不是 CLAUDE_CODE_SIMPLE 环境变量：
// 环境变量在 `--help` 里看不出来（没法用 supportsFlag 探测），而且它和 `--bare`
// 有一处实测差异——`--bare` 仍可显式 `--mcp-config` 带上服务。
func TestArgsMinimalUsesBare(t *testing.T) {
	args := Args(Options{Minimal: true})
	if !slices.Contains(args, "--bare") {
		t.Fatalf("极简模式应带 --bare: %v", args)
	}
}

func TestArgsMinimalOffByDefault(t *testing.T) {
	if slices.Contains(Args(Options{}), "--bare") {
		t.Fatal("默认不该带 --bare：那会把工具面砍到只剩 Bash/Edit/Read")
	}
}

// 极简模式仍然要保留审批链路：实测 --bare 下 Bash 照常请求 can_use_tool。
// 少了 --permission-prompt-tool，受限会话里的写操作会变成静默 fail-closed。
func TestArgsMinimalKeepsPermissionPrompt(t *testing.T) {
	args := Args(Options{Minimal: true})
	i := slices.Index(args, "--permission-prompt-tool")
	if i < 0 || i+1 >= len(args) || args[i+1] != "stdio" {
		t.Fatalf("极简模式也必须带 --permission-prompt-tool stdio: %v", args)
	}
}

// 聊天模式：`--bare` + 空工具集 + 内联 MCP + 追加提示词 + 严格 MCP 配置。
//
// 这四条一起才是「只有联网搜索」那一档（实测 2.1.337）：
//   - `--bare` 单独给 Bash/Edit/Read；`--tools ""` 才把内置工具清空；
//   - `--mcp-config` 给内联 JSON（`--bare` 不连用户级配置，只有命令行给的才连）；
//   - `--strict-mcp-config` 挡住别的配置一起灌进来；
//   - `--append-system-prompt` 补住 `--bare` 下丢失的 MCP instructions。
func TestArgsChat(t *testing.T) {
	empty := ""
	mcp := `{"mcpServers":{"ccweb-web":{"command":"/bin/ccweb","args":["mcp-web"]}}}`
	args := Args(Options{
		Chat:               true,
		ToolSet:            &empty,
		MCPConfig:          mcp,
		StrictMCPConfig:    true,
		AppendSystemPrompt: ChatSystemPrompt,
	})
	if !slices.Contains(args, "--bare") {
		t.Fatalf("聊天模式应带 --bare: %v", args)
	}
	assertPair(t, args, "--tools", "")
	assertPair(t, args, "--mcp-config", mcp)
	if !slices.Contains(args, "--strict-mcp-config") {
		t.Fatalf("聊天模式应带 --strict-mcp-config: %v", args)
	}
	assertPair(t, args, "--append-system-prompt", ChatSystemPrompt)
	// 审批链路照旧（与极简同一条）。
	i := slices.Index(args, "--permission-prompt-tool")
	if i < 0 || i+1 >= len(args) || args[i+1] != "stdio" {
		t.Fatalf("聊天模式也必须带 --permission-prompt-tool stdio: %v", args)
	}
}

// 普通会话绝不能带 --tools：那会把内置工具清空或改小。
func TestArgsNoToolSetByDefault(t *testing.T) {
	if slices.Contains(Args(Options{}), "--tools") {
		t.Fatal("默认不应带 --tools")
	}
	if slices.Contains(Args(Options{Minimal: true}), "--tools") {
		t.Fatal("极简模式不应带 --tools（它要 Bash/Edit/Read 三件）")
	}
}

// 沙箱配置要被编码成 --settings 的 JSON，键名必须与 claude 的设置 schema 对齐。
//
// 键名写错不会报错：CLI 会静默忽略不认识的键，于是「开了沙箱」在界面上成立、
// 实际却什么都没变（命令照样逐条审批）。所以这里逐键钉住。
func TestArgsSandboxSettings(t *testing.T) {
	// 不带沙箱时不应出现 --settings。
	if slices.Contains(Args(Options{}), "--settings") {
		t.Fatal("没有沙箱配置时不该带 --settings")
	}

	args := Args(Options{Sandbox: &Sandbox{
		AutoAllowBash:     true,
		AllowUnsandboxed:  true,
		DenyWrite:         []string{"/work/repo"},
		AllowedDomains:    []string{"*"},
		FailIfUnavailable: false,
	}})
	var raw string
	for i, a := range args {
		if a == "--settings" && i+1 < len(args) {
			raw = args[i+1]
		}
	}
	if raw == "" {
		t.Fatalf("沙箱配置应产出 --settings: %v", args)
	}

	var payload struct {
		Sandbox struct {
			Enabled                  bool `json:"enabled"`
			AutoAllowBashIfSandboxed bool `json:"autoAllowBashIfSandboxed"`
			AllowUnsandboxedCommands bool `json:"allowUnsandboxedCommands"`
			FailIfUnavailable        bool `json:"failIfUnavailable"`
			Network                  struct {
				AllowedDomains []string `json:"allowedDomains"`
			} `json:"network"`
			Filesystem struct {
				DenyWrite []string `json:"denyWrite"`
			} `json:"filesystem"`
		} `json:"sandbox"`
	}
	if err := json.Unmarshal([]byte(raw), &payload); err != nil {
		t.Fatalf("--settings 不是合法 JSON：%v（%s）", err, raw)
	}
	sb := payload.Sandbox
	if !sb.Enabled || !sb.AutoAllowBashIfSandboxed || !sb.AllowUnsandboxedCommands {
		t.Fatalf("三个开关都要按配置写进 JSON：%s", raw)
	}
	if sb.FailIfUnavailable {
		t.Fatal("bwrap 缺失时不该让 CLI 拒绝启动（failIfUnavailable 应为 false）")
	}
	if len(sb.Network.AllowedDomains) != 1 || sb.Network.AllowedDomains[0] != "*" {
		t.Fatalf("allowedDomains 没写进去：%s", raw)
	}
	if len(sb.Filesystem.DenyWrite) != 1 || sb.Filesystem.DenyWrite[0] != "/work/repo" {
		t.Fatalf("denyWrite 没写进去：%s", raw)
	}

	// 没有 DenyWrite / AllowedDomains 时不该输出空对象：那份 JSON 会跟着每个
	// 会话的参数走，空字段只会让命令行变长。
	args = Args(Options{Sandbox: &Sandbox{AutoAllowBash: true}})
	joined := strings.Join(args, " ")
	if strings.Contains(joined, "denyWrite") || strings.Contains(joined, "allowedDomains") {
		t.Fatalf("空配置不该输出空对象：%s", joined)
	}
}

// 转录保留期也必须写成 `--settings` 里的 `cleanupPeriodDays`：CLI 只认设置来源
// （没有命令行参数、没有环境变量），键名写错会被静默忽略、于是「设了 180」
// 在界面上成立而实际仍是 CLI 默认的 30 天。
//
// 0 是**绝对不能带**的：CLI 对 0 的答复是「Number must be greater than 0」并
// 拒绝启动，那比不带这个键糟得多（所有会话都起不来）。
func TestArgsCleanupPeriodDays(t *testing.T) {
	rawSettings := func(args []string) string {
		for i, a := range args {
			if a == "--settings" && i+1 < len(args) {
				return args[i+1]
			}
		}
		return ""
	}

	raw := rawSettings(Args(Options{CleanupPeriodDays: 180}))
	if raw == "" {
		t.Fatal("保留期应产出 --settings")
	}
	var payload struct {
		CleanupPeriodDays int `json:"cleanupPeriodDays"`
	}
	if err := json.Unmarshal([]byte(raw), &payload); err != nil {
		t.Fatalf("--settings 不是合法 JSON：%v（%s）", err, raw)
	}
	if payload.CleanupPeriodDays != 180 {
		t.Fatalf("cleanupPeriodDays 没写进去：%s", raw)
	}

	// 0 / 负值不产生参数：让 CLI 用它的默认值，而不是拿一个会被拒绝的值去启动。
	for _, v := range []int{0, -1} {
		if raw := rawSettings(Args(Options{CleanupPeriodDays: v})); raw != "" {
			t.Fatalf("保留期 %d 不该产出 --settings：%s", v, raw)
		}
	}

	// 与沙箱同时存在时要在**同一份** JSON 里：两个 `--settings` 参数会让后一个
	// 覆盖前一个，于是其中一个静默失效。
	args := Args(Options{CleanupPeriodDays: 90, Sandbox: &Sandbox{AutoAllowBash: true}})
	n := 0
	for _, a := range args {
		if a == "--settings" {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("沙箱与保留期应共用一份 --settings，实际 %d 份：%v", n, args)
	}
	raw = rawSettings(args)
	var both struct {
		CleanupPeriodDays int `json:"cleanupPeriodDays"`
		Sandbox           struct {
			Enabled bool `json:"enabled"`
		} `json:"sandbox"`
	}
	if err := json.Unmarshal([]byte(raw), &both); err != nil {
		t.Fatalf("--settings 不是合法 JSON：%v（%s）", err, raw)
	}
	if both.CleanupPeriodDays != 90 || !both.Sandbox.Enabled {
		t.Fatalf("两个键都要在同一份 JSON 里：%s", raw)
	}
}

// 提交署名：关 = 在同一份 `--settings` 里写**对象形态**的 attribution
// （commit/pr 空串、sessionUrl false）；开 = 干脆不带这个键（缺省即 CLI 默认署名）。
//
// **不能写 `"attribution": false`**：标量形式 2.1.281 才被接受，更早的 CLI 会把
// 整份 settings.json 判成坏文件跳过——连带同一个 JSON 里的 cleanupPeriodDays
// 一起失效，那意味着转录被按 30 天清掉。
func TestArgsCommitAttribution(t *testing.T) {
	rawSettings := func(args []string) string {
		for i, a := range args {
			if a == "--settings" && i+1 < len(args) {
				return args[i+1]
			}
		}
		return ""
	}

	off := false
	// 与沙箱、保留期共用同一份 JSON：两个 `--settings` 参数会让后一个覆盖前一个。
	args := Args(Options{CommitAttribution: &off, CleanupPeriodDays: 180})
	n := 0
	for _, a := range args {
		if a == "--settings" {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("署名与保留期应共用一份 --settings，实际 %d 份：%v", n, args)
	}

	raw := rawSettings(args)
	var payload struct {
		CleanupPeriodDays int             `json:"cleanupPeriodDays"`
		Attribution       json.RawMessage `json:"attribution"`
	}
	if err := json.Unmarshal([]byte(raw), &payload); err != nil {
		t.Fatalf("--settings 不是合法 JSON：%v（%s）", err, raw)
	}
	if payload.CleanupPeriodDays != 180 {
		t.Fatalf("保留期被署名挤掉了：%s", raw)
	}
	if len(payload.Attribution) == 0 {
		t.Fatalf("关闭署名时要写 attribution：%s", raw)
	}
	if trimmed := string(bytes.TrimSpace(payload.Attribution)); !strings.HasPrefix(trimmed, "{") {
		t.Fatalf("attribution 必须是对象形态（标量 false 会让旧版 CLI 跳过整份文件）：%s", trimmed)
	}
	var attribution struct {
		Commit     string `json:"commit"`
		PR         string `json:"pr"`
		SessionURL bool   `json:"sessionUrl"`
	}
	if err := json.Unmarshal(payload.Attribution, &attribution); err != nil {
		t.Fatalf("解析 attribution：%v（%s）", err, payload.Attribution)
	}
	if attribution.Commit != "" || attribution.PR != "" || attribution.SessionURL {
		t.Fatalf("三个子键都要清空/置假：%s", payload.Attribution)
	}

	// 开（true）：不带这个键，也别因为只有它一项就产出空对象 `{}`。
	on := true
	if raw := rawSettings(Args(Options{CommitAttribution: &on})); raw != "" {
		t.Fatalf("开启署名时不该产出 --settings（缺省即默认署名）：%s", raw)
	}
	// nil = 这次不表态，同样不带。
	if raw := rawSettings(Args(Options{})); raw != "" {
		t.Fatalf("未表态时不该产出 --settings：%s", raw)
	}
}

// 未选提供商时 settings.Env() 一个 ANTHROPIC_* 都不注入，此时继承的凭据也必须被剔除：
// 否则「配了自建端点但没填密钥」会让宿主机官方 key 跟着发给那个端点。
func TestCleanEnvAlwaysStripsCredentials(t *testing.T) {
	in := []string{
		"ANTHROPIC_BASE_URL=http://relay.local",
		"ANTHROPIC_API_KEY=sk-official",
		"ANTHROPIC_AUTH_TOKEN=tok-official",
	}
	out := CleanEnv(in, "/h", "/c")
	for _, want := range []string{"ANTHROPIC_BASE_URL=http://relay.local"} {
		if !slices.Contains(out, want) {
			t.Fatalf("中转地址应保留（未选提供商时它是唯一来源）: %v", out)
		}
	}
	for _, banned := range []string{"ANTHROPIC_API_KEY=sk-official", "ANTHROPIC_AUTH_TOKEN=tok-official"} {
		if slices.Contains(out, banned) {
			t.Fatalf("凭据一律剔除，否则会被发给第三方端点: %v", out)
		}
	}
}
