// Package process 负责拼装命令行参数、净化子进程环境。
//
// 该包不定位可执行文件、也不启动进程：路径只来自 internal/claudebin 的托管版本，
// 这里只产出「带什么参数、给什么环境」，便于单测。
package process

import (
	"ccweb/backend/internal/envpath"
	"encoding/json"
	"strings"
)

// Options 描述一次 claude 调用的启动参数。
type Options struct {
	// Model 为空表示使用 CLI 默认模型。
	Model string
	// PermissionMode 为空表示不显式指定，交由 CLI 设置决定。
	PermissionMode string
	// Effort 是推理强度（low/medium/high/xhigh/max）；空表示用 CLI 默认。
	Effort string
	// Resume 非空则续接该 session id。
	Resume string
	// Fork 为 true 时把 Resume 的历史复制到 SessionID 指定的新会话（--fork-session），
	// 原会话不受影响。只有较新版本认识这个参数，调用方要先用 supportsFlag 探测。
	//
	// 必须和 Resume + SessionID 一起用：实测 2.1.326 上
	// `--resume <旧> --fork-session --session-id <新>` 会把历史写到新文件、
	// 行内 sessionId 全部重写成新 id，旧文件字节不变。
	Fork bool
	// SessionID 非空则强制使用该 session id（必须是 UUID）。
	SessionID string
	// AddDirs 追加可访问目录。
	AddDirs []string
	// IncludePartialMessages 打开逐 token 流式（stream_event）。
	IncludePartialMessages bool
	// ForwardSubagentText 把子代理的正文与思考也转发到 stdout（带 parent_tool_use_id）。
	// 只有较新版本支持，调用方要先用 manager.supportsFlag 探测。
	ForwardSubagentText bool
	// IncludeHookEvents 把 hook 的生命周期帧（`hook_started` / `hook_progress` /
	// `hook_response`）也转发到 stdout。
	//
	// **不带这个参数时一条都不会有**（实测 2.1.329：同一个 hook 配置，加参数能收到
	// hook_started/hook_response 各两条，不加则一条都没有——失败的那次只剩一条
	// `system/informational` 包装）。界面靠它们做两件事：把 hook 执行失败的**原因**
	// （原因只在 stderr 里）显示出来，以及在 hook 跑着的时候把计时行从「上游 Ns 没有
	// 响应」换成「hook X 正在跑」——hook 是本地进程，跑多久与上游无关。
	// 老版本不认识这个参数会直接起不来，所以要用 supportsFlag 探测。
	IncludeHookEvents bool
	// ReplayUserMessages 让 CLI 把客户端写进 stdin 的用户消息原样回显一遍
	// （带 `isReplay:true` 与我们给的 `uuid`）。
	//
	// 这是**判断哪条消息是插话的唯一可靠依据**：转录里 `priority=now` 的消息与排队
	// 投递的消息字段完全一样（实测 2.1.330，连 queue-operation 与 turnPosition 都
	// 相同），纯转录侧推断不可能对。回显帧由 session 接住，命中登记的 uuid 就记一笔。
	//
	// 老版本不认识这个参数会直接起不来，所以要用 supportsFlag 探测。
	ReplayUserMessages bool
	// AllowBypassPermissions 允许会话在运行中切到 bypassPermissions（界面上的「跳过权限」）。
	//
	// claude 只在「启动时带着这个能力」的会话里接受 set_permission_mode
	// bypassPermissions，否则回 "session was not launched with
	// --dangerously-skip-permissions"。注意它是**能力开关**，不是模式本身：
	// 会话仍按 PermissionMode 启动，实测带它 + default 时第一轮照常弹审批，
	// 切过去之后才自动放行。
	AllowBypassPermissions bool
	// AllowedTools 是**本会话预先放行**的工具名（跳过审批面板）。内置搜索注册后
	// 用它让模型直接调 mcp__ccweb-web__web_search，不必每搜一次弹一次审批。
	AllowedTools []string
	// DisallowedTools 是**本会话禁用**的工具名。内置搜索注册后用它挡掉 claude 自带的
	// WebSearch/WebFetch：这两个在自建中转下走服务端工具，通常调不通，却会以裸名字
	// 出现在延迟工具名单里，和面板的搜索工具抢选择。
	DisallowedTools []string
	// Minimal 打开 claude 的极简模式（`--bare`，对齐 DSH 的「极简」预设）。
	// 它是一整套能力面，不只是「少几个工具」——实测 2.1.333：
	//   - 工具只剩 Bash / Edit / Read，`init.tools` 就这三个；
	//   - 系统提示词从 5669 字符掉到 170（`You are a Claude agent…` + CWD/Date），
	//     首轮请求体从 ~48 KB 掉到 ~4.5 KB（这是它真正的价值：最小稳定前缀）；
	//   - **不加载** CLAUDE.md / 项目技能 / 自定义斜杠命令 / 插件 / hook；
	//   - **不连接**任何 MCP 服务（用户级 `.claude.json` 里的在 `init` 里根本不出现），
	//     只有命令行显式 `--mcp-config` 传的才会连上。
	//
	// 与本项目其它能力的关系（**界面上不挂提示条**，能力面写在模式菜单的描述里，
	// 见根 AGENTS.md 坑库 docs/pitfalls/session-modes.md（4.24）；这里只是给改代码的人看清楚代价）：
	//   - 内置搜索 / 内置增强 / 内置浏览器（三个 `ccweb-*` MCP 服务）全部不可用；
	//   - `--allowedTools` 里那些 MCP 工具名仍然照传不误，只是没有对应服务，不会报错；
	//   - 任务清单工具（TaskCreate…）**加不回来**：`--bare` 的集合是封闭的，
	//     `--tools`/`--allowedTools` 都补不进去（实测）；
	//   - `--include-hook-events` 仍然可以带，但极简模式下 hook 不跑，收不到任何帧，
	//     所以 `lib/localWork` 的 hook 分支在这一档永远不会触发（不会卡住）。
	//
	// 审批链路不受影响：`can_use_tool` 照常下发，实测 --bare 下 Bash 仍会请求审批。
	Minimal bool
	// Chat 打开「聊天模式」：`--bare` + `--tools ""` + 只连内置搜索这一个 MCP。
	//
	// 与 Minimal 的区别只有工具面：极简留 Bash/Edit/Read，聊天模式一个本地工具都没有
	// （实测 2.1.337：`--bare` 单独给 Bash/Edit/Read；`--bare --tools ""` 才是空集，
	// 而 `--tools` 不能把它加回来）。要跟内置搜索共用时还要配 `MCPConfig` +
	// `StrictMCPConfig`（见下面那两个字段）——`--bare` 本身不连用户级 `.claude.json`
	// 里的任何 MCP，只有命令行显式 `--mcp-config` 的才连得上。
	//
	// 系统提示词（`AppendSystemPrompt`）必须由调用方给：**`--bare` 下 MCP 服务的
	// instructions 不会被并进系统提示词**（实测：不带 --bare 时有
	// `# MCP Server Instructions` 那一段，带 --bare 时整段消失），`webInstructions`
	// 说的那几件事（顶替了内置 WebSearch、免费档的证据等级）会一起丢。
	Chat bool
	// ToolSet 非空时以 `--tools <列表>` 限定内置工具集合；`--tools ""` 等于一个
	// 内置工具都不给（只留 MCP 工具）。空串表示不带这个参数，交给 CLI 默认。
	//
	// 只在 Chat 下用：`--bare` 的集合是 Bash/Edit/Read，聊天模式要它变成空集。
	// 实测 `--tools "Read"` 能补一个只读工具回来（首轮请求体 1.2KB → 2.4KB），
	// 但本项目不把它放进聊天模式（见坑库 session-modes：那会破「不碰工作区」）。
	ToolSet *string
	// AppendSystemPrompt 非空时以 `--append-system-prompt <文本>` 追加到默认系统
	// 提示词末尾（`--bare` 下同样生效，实测接在 CWD/Date 那一行之后）。
	// 聊天模式靠它补回 `--bare` 下丢失的 MCP instructions。
	AppendSystemPrompt string
	// MCPConfig 非空时以 `--mcp-config <内联 JSON>` 显式给出本次会话要连的 MCP
	// 服务（值就是 `.claude.json` 里 `mcpServers` 那一段的 JSON 字符串）。
	// 与 `StrictMCPConfig` 一起用：只连这份，忽略用户级 / 项目级配置。
	MCPConfig string
	// StrictMCPConfig 为 true 时带 `--strict-mcp-config`：只用 `--mcp-config` 给的
	// 服务，忽略其它所有 MCP 配置。聊天模式必须带——否则退化成非 `--bare` 时
	// 用户级 `.claude.json` 里的服务（含用户自己装的）会一起灌进聊天模式。
	StrictMCPConfig bool
	// SettingsJSON 非空时以 `--settings <json>` 追加一份会话级设置。
	//
	// 它只影响**这一个会话**，不写用户的 settings.json —— 与 AllowedTools 同一条
	// 理由：用户手改过的配置不该因为面板上的一个开关被写走样。
	//
	// 目前唯一的来源是命令沙箱（见 Sandbox），值是 gateway 侧算好的 JSON 字符串。
	SettingsJSON string
	// Sandbox 非空时启用命令沙箱；它会被编码进 SettingsJSON。
	//
	// 与 SettingsJSON 分开是为了让调用方只描述「要什么」，JSON 形状留在本包内 ——
	// 两处各拼一份字符串必然会漂移。
	Sandbox *Sandbox
	// CleanupPeriodDays 非 0 时把转录保留期写进同一份 `--settings`（CLI 的
	// `cleanupPeriodDays`）。0 表示不写，交给 CLI 自己的默认值（30 天）。
	//
	// **它管的是「我们起的这条会话」**。同一个值还会被写进 claude 的用户级
	// settings.json（gateway 的 applyUserRetention），那份管的是用户在终端里
	// 自己跑的 `claude`——sweep 是全局的，两条路必须说同一个数，否则终端那次
	// 会按 CLI 默认的 30 天把 ccweb 的转录一起删掉。
	CleanupPeriodDays int
	// CommitAttribution 为 false 时把 claude 的 `attribution` 关掉（提交不带
	// `Co-Authored-By`，PR 描述不带署名文案）。
	//
	// 用指针区分「这次不表态」（nil，交给用户的 settings.json / CLI 默认）与
	// 「显式要求关闭」（false）。设置页那颗开关永远给出确定的值，所以实际调用
	// 总是非 nil；nil 只出现在单测装配里。
	//
	// 与保留期同理，它也会被写进 claude 的用户级 settings.json（见
	// gateway.applyUserAttribution）——终端里裸跑的 claude 同样不该带署名。
	// **只影响 git 提交与 PR 文案，管不到模型自己写进文档的徽章。**
	CommitAttribution *bool
}

// ChatSystemPrompt 是聊天模式用 `--append-system-prompt` 补进系统提示词的说明。
//
// 为什么需要：`--bare` 下 MCP 服务的 `instructions` **不会**被并进系统提示词
// （实测 2.1.337：同一份配置，非 bare 有 `# MCP Server Instructions` 一段、
// bare 整段消失）。`ccweb-web` 的 `webInstructions` 说的那几件事（顶替了内置
// WebSearch、免费档的证据等级、抓不动时换浏览器）会一起丢。
//
// 只写「不说就会做错」的约定，不写功能介绍（工具描述里已有）：
//   - 只有这一个联网工具、没有本地工具（模型会先试 Read / Bash，撞了才知道没有）；
//   - 搜索有免费兜底、证据等级更低，不够就 web_fetch 具体链接；
//   - 两条路都不通就如实说「没查到」，不要凭记忆补全（这是最坏的一种行为：
//     用户在聊天模式里问最新事实，模型假装搜过）；
//   - 没有文件工具：用户传的附件已经被内联进消息，不要尝试读路径或写文件。
const ChatSystemPrompt = "你是一个对话助手，只有联网搜索工具（web_search / web_fetch），" +
	"不能读写工作区文件、不能运行命令，也不要尝试调用任何文件或 shell 工具。" +
	"需要外部事实（最新信息、版本号与发布日期、价格规格、榜单、法规现状、不熟的名词）时先调 web_search，不要凭记忆作答；" +
	"web_search 优先走 DeepSeek Search API，没配密钥或失败时自动降级到免费引擎（DuckDuckGo / Bing），结果里会标明这次是哪个来源给的。" +
	"免费档只有标题、链接和一两句摘要，不够回答时用 web_fetch 打开具体链接；" +
	"web_fetch 的免费兜底（直连抓取）不执行 JavaScript、不解析 PDF、只认 UTF-8，遇到这三种情况时如实说读不到。" +
	"两条路都不通就如实说「这次没联网查到」，不要凭记忆补全。" +
	"用户附加的图片你已经能看到；文本或 PDF 附件的内容已经内联在这条消息里，直接据此回答。"

// Sandbox 描述一次会话的命令沙箱配置（对齐 claude 的 `sandbox` 设置项）。
//
// 为什么需要它：claude 的权限模式是按「命令种类」判的 —— `acceptEdits` 只放行
// 文件类操作，Bash 仍然逐条审批。只有沙箱的 autoAllowBashIfSandboxed 才是
// 「在工作区里跑就不问，越界由内核只读拦下」。
//
// 实测（2.1.325，本机）：
//   - autoAllowBashIfSandboxed **只作用于 Bash**，Write/Edit 仍由权限模式判定
//     （所以「只读」档要配 dontAsk，「可写」档要配 acceptEdits）；
//   - 越界写得到 `Read-only file system`，不是审批卡；
//   - allowUnsandboxedCommands 为真时，模型可重试 dangerouslyDisableSandbox，
//     那时才弹审批；
//   - 网络默认也要审批（SandboxNetworkAccess），allowedDomains 放行后才免问。
//
// 依赖 bubblewrap：缺 bwrap 时 CLI 会**拒绝启动**（除非 FailIfUnavailable 为假）。
type Sandbox struct {
	// AutoAllowBash 对应 autoAllowBashIfSandboxed：沙箱内的 Bash 免审批。
	AutoAllowBash bool
	// AllowUnsandboxed 对应 allowUnsandboxedCommands：越界时允许模型申请跳出沙箱。
	AllowUnsandboxed bool
	// DenyWrite 是只读档要挡掉的写路径（通常是工作区根）。
	//
	// 注意它挡不住 Write/Edit 工具（那两个走权限模式），只作用于沙箱内的命令。
	DenyWrite []string
	// AllowWrite 是**额外可写**的目录（工作区之外）。
	//
	// 工作区根本身由 claude 按 cwd 自动可写，这里只补它之外的那些。对齐 dsh 的
	// `workspace-write`：除了工作区根，还允许「后端承诺的临时区域」——不放开的话，
	// 模型写一个 `/tmp/xxx.sh` 跑一次性脚本都会被沙箱拦下、再走「申请跳出沙箱」
	// 的审批，而那些写入本来就不该问人（实测：模型写 /tmp 是我这里最常见的误报来源）。
	AllowWrite []string
	// AllowedDomains 是免审批的出站域名；空表示所有出站都要审批。
	AllowedDomains []string
	// FailIfUnavailable 为真时，bwrap 缺失会让 CLI 直接拒绝启动。
	//
	// 设成假：缺 bwrap 时退回「沙箱不生效、命令逐条审批」的旧行为 —— 那是安全的
	// 降级（实测仍然弹审批），比整个会话起不来好。
	FailIfUnavailable bool
}

// settingsPayload 是 `--settings` 的 JSON 形状（只覆盖我们用到的键）。
type settingsPayload struct {
	Sandbox *sandboxPayload `json:"sandbox,omitempty"`
	// CleanupPeriodDays 必须 > 0：CLI 会拒绝 0（「Number must be greater than 0」），
	// 那会让整个会话起不来。0 由调用方当成「不写」，这里只负责带正数。
	CleanupPeriodDays int `json:"cleanupPeriodDays,omitempty"`
	// Attribution 为 nil 时不写这个键（让 CLI 用它自己那份）。
	Attribution *attributionPayload `json:"attribution,omitempty"`
}

// attributionPayload 是「关掉署名」的形态：三个子键全部显式给空 / 假。
//
// **不能写成 `"attribution": false`**：标量形式要到 2.1.281 才被接受，更早的
// CLI 会把整份 settings.json 当成坏文件跳过，连带 cleanupPeriodDays 一起失效。
// 对象形态在所有版本上都读得懂。
//
// 反过来，「要署名」时**不写这个键**而不是写 `true`：写 true 同样只有较新版本
// 认，而缺省就是 CLI 自己的默认署名，等价且更安全。
type attributionPayload struct {
	Commit     string `json:"commit"`
	PR         string `json:"pr"`
	SessionURL bool   `json:"sessionUrl"`
}

type sandboxPayload struct {
	Enabled                  bool               `json:"enabled"`
	AutoAllowBashIfSandboxed bool               `json:"autoAllowBashIfSandboxed"`
	AllowUnsandboxedCommands bool               `json:"allowUnsandboxedCommands"`
	FailIfUnavailable        bool               `json:"failIfUnavailable"`
	Network                  *sandboxNetwork    `json:"network,omitempty"`
	Filesystem               *sandboxFilesystem `json:"filesystem,omitempty"`
}

type sandboxNetwork struct {
	AllowedDomains []string `json:"allowedDomains"`
}

type sandboxFilesystem struct {
	DenyWrite  []string `json:"denyWrite,omitempty"`
	AllowWrite []string `json:"allowWrite,omitempty"`
}

// Args 返回传给 claude 的参数列表（不含程序名）。
//
// 关键点：`--permission-prompt-tool stdio` 必须带上，否则需要审批的工具会被
// fail-closed 静默拒绝，`can_use_tool` 控制请求永远不会出现。
func Args(o Options) []string {
	args := []string{
		"-p",
		"--input-format", "stream-json",
		"--output-format", "stream-json",
		"--verbose",
		"--permission-prompt-tool", "stdio",
	}
	if o.IncludePartialMessages {
		args = append(args, "--include-partial-messages")
	}
	// 极简模式：`--bare` 而不是 `CLAUDE_CODE_SIMPLE=1`。
	//
	// 两者的工具面与系统提示词完全一样（实测都是 Bash/Edit/Read + 170 字符提示词），
	// 差别在副作用：环境变量那一份会连**用户级 `.claude.json` 的 MCP** 一起断掉，
	// 而且它是个纯环境开关、`--help` 里看不出来；`--bare` 是命令行参数，可以用
	// supportsFlag 探测（老版本不认识会直接起不来），语义也写在 `--help` 里。
	// 这里选可探测的那一个。
	if o.Minimal || o.Chat {
		args = append(args, "--bare")
	}
	// 工具集合：只有显式要变（聊天模式要空集）才带 `--tools`。
	// 它在 `--bare` 下生效（实测 2.1.337），普通模式下也能限定内置工具。
	if o.ToolSet != nil {
		args = append(args, "--tools", *o.ToolSet)
	}
	// 显式 MCP 配置 + 严格模式：`--bare` 默认不连任何用户级 MCP，只有命令行给的
	// 才连；`--strict-mcp-config` 挡住将来退回非 `--bare` 时用户级配置泄漏进来。
	if o.MCPConfig != "" {
		args = append(args, "--mcp-config", o.MCPConfig)
	}
	if o.StrictMCPConfig {
		args = append(args, "--strict-mcp-config")
	}
	if o.AppendSystemPrompt != "" {
		args = append(args, "--append-system-prompt", o.AppendSystemPrompt)
	}
	if o.ForwardSubagentText {
		args = append(args, "--forward-subagent-text")
	}
	if o.IncludeHookEvents {
		args = append(args, "--include-hook-events")
	}
	if o.ReplayUserMessages {
		args = append(args, "--replay-user-messages")
	}
	if o.AllowBypassPermissions {
		args = append(args, "--allow-dangerously-skip-permissions")
	}
	if o.Model != "" {
		args = append(args, "--model", o.Model)
	}
	if o.PermissionMode != "" {
		args = append(args, "--permission-mode", o.PermissionMode)
	}
	if o.Effort != "" {
		args = append(args, "--effort", o.Effort)
	}
	// 工具规则走命令行而不是改用户的 settings.json：随会话存在、随会话消失，
	// 用户手动改过的配置不会因为注册一次内置搜索就被写走样。
	// 两个参数都很老，不需要 supportsFlag 探测。
	if len(o.AllowedTools) > 0 {
		args = append(args, "--allowedTools", strings.Join(o.AllowedTools, ","))
	}
	if len(o.DisallowedTools) > 0 {
		args = append(args, "--disallowedTools", strings.Join(o.DisallowedTools, ","))
	}
	if o.Resume != "" {
		args = append(args, "--resume", o.Resume)
		if o.Fork {
			args = append(args, "--fork-session")
		}
	}
	if o.SessionID != "" {
		args = append(args, "--session-id", o.SessionID)
	}
	for _, d := range o.AddDirs {
		if d != "" {
			args = append(args, "--add-dir", d)
		}
	}
	// 会话级设置：命令沙箱与转录保留期都走这条路（`--settings`）。
	//
	// 沙箱是**这一次会话**的取舍，所以只能走这里（写用户 settings.json 会让
	// 关掉一个对话影响别的对话）。保留期两处都写：这里管我们起的会话，
	// 用户级 settings.json 管终端里裸跑的 claude（见 Options.CleanupPeriodDays）。
	if js := o.settingsJSON(); js != "" {
		args = append(args, "--settings", js)
	}
	return args
}

// attributionOff 表示这次会话要不要显式关掉署名。nil（不表态）与 true 都是「不需
// 要」——那种情况下不带这个键，缺省就是 CLI 的默认署名。
func (o Options) attributionOff() bool {
	return o.CommitAttribution != nil && !*o.CommitAttribution
}

// settingsJSON 把 Sandbox 与 CleanupPeriodDays 编码成 `--settings` 的 JSON 字符串。
//
// SettingsJSON 显式给了就用它（留给以后的调用方），否则按 Sandbox / CleanupPeriodDays /
// CommitAttribution 生成。三者都空返回空串，Args 据此不加参数——**空对象 `{}` 也不要带**：
// 它会在命令行上白占两个参数，还让「这次会话到底覆盖了什么」变得要读代码才知道。
func (o Options) settingsJSON() string {
	if o.SettingsJSON != "" {
		return o.SettingsJSON
	}
	if o.Sandbox == nil && o.CleanupPeriodDays <= 0 && !o.attributionOff() {
		return ""
	}
	// 保留期是 CLI 的 `cleanupPeriodDays`，它只认设置来源，没有命令行参数、
	// 也没有环境变量。绝对值由设置层夹在 30–3650，这里再挡一次 0/负数：
	// CLI 对 0 的处理是**拒绝启动**（Number must be greater than 0），
	// 那比「不带这个键」糟得多。
	p := settingsPayload{}
	if o.CleanupPeriodDays > 0 {
		p.CleanupPeriodDays = o.CleanupPeriodDays
	}
	// 署名只写「关」这一种：true / nil 时不带这个键，缺省就是 CLI 的默认署名。
	if o.attributionOff() {
		p.Attribution = &attributionPayload{Commit: "", PR: "", SessionURL: false}
	}
	if o.Sandbox != nil {
		p.Sandbox = &sandboxPayload{
			Enabled:                  true,
			AutoAllowBashIfSandboxed: o.Sandbox.AutoAllowBash,
			AllowUnsandboxedCommands: o.Sandbox.AllowUnsandboxed,
			FailIfUnavailable:        o.Sandbox.FailIfUnavailable,
		}
		if len(o.Sandbox.AllowedDomains) > 0 {
			p.Sandbox.Network = &sandboxNetwork{AllowedDomains: o.Sandbox.AllowedDomains}
		}
		if len(o.Sandbox.DenyWrite) > 0 || len(o.Sandbox.AllowWrite) > 0 {
			p.Sandbox.Filesystem = &sandboxFilesystem{
				DenyWrite:  o.Sandbox.DenyWrite,
				AllowWrite: o.Sandbox.AllowWrite,
			}
		}
	}
	b, err := json.Marshal(p)
	if err != nil {
		// 结构体是固定的、不可能失败；真失败时宁可不带这些设置，也不要让会话起不来。
		return ""
	}
	return string(b)
}

// strippedEnvKeys 是从继承环境里剔除的变量。
//
//   - CLAUDECODE / CLAUDE_CODE_ENTRYPOINT：由 CLI 注入，留着可能让子进程以为自己在
//     另一个 Claude Code 会话里，从而改变启动行为。
//
// **ANTHROPIC_* 的规则是「凭据一律由设置层决定」**：
//
// ANTHROPIC_BASE_URL / ANTHROPIC_MODEL / 三个别名变量**不在这里剔除**——选中提供商
// 时 `settings.Env()` 会把它们追加在继承环境之后，同名后者生效，所以中转地址照旧
// 由设置页说了算；未选提供商时继承值继续生效（「什么都没配、直接用宿主机环境」
// 这一档仍然可用）。
//
// 但两个**凭据**变量（ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN）必须剔除，这是安全
// 边界而不是「谁生效」的问题：`settings.Env()` 只在选中的提供商**填了密钥**时才写
// 一个。不剔除的话，「用户配了个自建/本地端点、故意不填密钥」这一档会让子进程带着
// `ANTHROPIC_BASE_URL=<第三方>` + 继承来的宿主机官方 key 去请求——**官方 key 被发给
// 了那个端点**。剔除之后这一档就是「一个密钥都没有」，与界面上「没填」一致。
//
// 代价（明确的取舍，接受）：**选中了提供商但没填密钥**、同时又指望用宿主机环境变量
// 补上密钥的部署，会认证失败。这类部署需要把密钥填进设置页——否则我们无法区分
// 「用户故意不填」与「用户忘了填」，而前者的后果是把凭据交给第三方。
// 未选提供商（`Env()` 一个都不注入）时同样如此，此时应当填一个提供商。
var strippedEnvKeys = map[string]bool{
	"CLAUDECODE":             true,
	"CLAUDE_CODE_ENTRYPOINT": true,
	// HOME/PWD 由 CleanEnv 强制注入，继承值必须先剔除，否则环境里会出现两份，
	// 且按「后者生效」的规则被继承值悄悄覆盖（本地项目踩过这个坑）。
	"HOME": true,
	"PWD":  true,
	// 子代理模型由设置页（模型页按提供商选）统一注入。继承值会让「不指定」的
	// 设置被宿主环境悄悄盖掉——界面上写着跟随主对话，实际却跑在别的模型上。
	"CLAUDE_CODE_SUBAGENT_MODEL": true,
	// FORCE 会连用户 agent 定义里写死的 model 一起盖掉（见 settings.Env 的注释），
	// 继承来的更不该生效：设置页从没提供过这一档，它只可能来自宿主环境。
	"CLAUDE_CODE_SUBAGENT_MODEL_FORCE": true,
	// 凭据与端点一律由设置层决定（见上面的说明）。空值 = 用户没填 = 不该有凭据。
	"ANTHROPIC_API_KEY":    true,
	"ANTHROPIC_AUTH_TOKEN": true,
	// 代理由设置页统一控制：空 = 直连，不能悄悄继承宿主机代理。
	"HTTP_PROXY":         true,
	"HTTPS_PROXY":        true,
	"ALL_PROXY":          true,
	"SOCKS_PROXY":        true,
	"NO_PROXY":           true,
	"NODE_USE_ENV_PROXY": true,
	"http_proxy":         true,
	"https_proxy":        true,
	"all_proxy":          true,
	"socks_proxy":        true,
	"no_proxy":           true,
}

// CleanEnv 构造子进程环境：剔除会干扰启动的继承变量，并强制 HOME/PWD。
//
// 环境变量重复时后者生效，所以必须先剔除再追加，不能直接 append。
func CleanEnv(inherited []string, home, cwd string) []string {
	out := make([]string, 0, len(inherited)+2)
	for _, kv := range inherited {
		key := kv
		if i := strings.IndexByte(kv, '='); i >= 0 {
			key = kv[:i]
		}
		if strippedEnvKeys[key] {
			continue
		}
		out = append(out, kv)
	}
	if home != "" {
		out = append(out, "HOME="+home)
	}
	if cwd != "" {
		out = append(out, "PWD="+cwd)
	}
	// 启动器可能没给 PATH（fnOS 的 fpk 脚本漏了 export PATH）：claude 里的
	// bash 工具、git 都会因此失效，这里兜一个默认值。
	return envpath.Ensure(out)
}

// PrependPath 把 dirs 插到环境里 PATH 的最前面（去重、跳过空串）。
//
// 为什么需要它：claude 只从 PATH 找 bubblewrap（`sandbox.bwrapPath` 只认 managed
// settings，实测用户级与 --settings 都不生效），而托管目录是我们自己的，只能这样
// 交到子进程手里。插最前面而不是追加：系统里可能有一份跑不起来的旧 bwrap，我们要
// 的是自己刚验过的那一份。
//
// 环境里没有 PATH 时（飞牛的空环境启动）先按 envpath.Effective() 补一个再插。
func PrependPath(env []string, dirs ...string) []string {
	if len(dirs) == 0 {
		return env
	}
	seen := make(map[string]bool, len(dirs))
	parts := make([]string, 0, len(dirs)+8)
	for _, d := range dirs {
		d = strings.TrimSpace(d)
		if d == "" || seen[d] {
			continue
		}
		seen[d] = true
		parts = append(parts, d)
	}
	if len(parts) == 0 {
		return env
	}

	cur := ""
	idx := -1
	for i, kv := range env {
		if strings.HasPrefix(kv, "PATH=") {
			cur = kv[len("PATH="):]
			idx = i
			break
		}
	}
	if strings.TrimSpace(cur) == "" {
		cur = envpath.Effective()
	}
	// 原有 PATH 里已经有的目录不再重复追加，避免 PATH 越拼越长。
	for _, p := range strings.Split(cur, ":") {
		if p == "" || seen[p] {
			continue
		}
		parts = append(parts, p)
	}
	joined := "PATH=" + strings.Join(parts, ":")
	if idx >= 0 {
		out := append([]string(nil), env...)
		out[idx] = joined
		return out
	}
	return append(env, joined)
}
