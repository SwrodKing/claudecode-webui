// Package settings 是「第三方模型接入」的持久化配置。
//
// 设计（对齐 DSH 的模型页）：
//   - 用户添加若干「提供商」：每个提供商有自己的 API 地址、密钥、
//     以及从它那里选中并添加的模型列表。对话协议恒为 Anthropic Messages
//     （见 ProtocolAnthropic），不是可选项。
//   - 全局只有一个**当前选中模型**（provider + model）。它就是 claude CLI 的
//     「默认模型」——注入 ANTHROPIC_MODEL，CLI 始终以它为默认启动。
//   - 不再有 opus/sonnet/haiku 之类的别名槽位：别名映射那套已废弃。
//
// 所有持久化文件统一落在 CCWEB_DATA_DIR 下。
package settings

import (
	"encoding/json"
	"errors"
	"fmt"
	neturl "net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"ccweb/backend/internal/atomicfile"
	"ccweb/backend/internal/authz"
)

// 对话协议只有一种：claude CLI 只会说 Anthropic Messages。它自己拼
// `POST {ANTHROPIC_BASE_URL}/v1/messages`，没有任何开关能把它换成
// OpenAI Chat Completions 或 Gemini 的请求体。
//
// 所以「协议」不是提供商的一个可选项，而是这条链路的事实。以前设置页提供
// anthropic / openai-completions / openai-responses / google-generative-ai 四选一，
// 那三个对对话**完全不生效**：选了 openai 也只是让拉模型列表换个地址，
// 对话照旧打到 `{base}/v1/messages`（对面 404）。而预置目录里 42 条有 19 条
// 原生就不是 Anthropic Messages——挂着这个下拉就是在暗示它们能用。
//
// 现在归一：任何拿着非 Anthropic 原生 API 的服务，要接进来只能靠服务商自己
// 提供 Anthropic 兼容端点（DeepSeek / Z.AI / Kimi / Qwen / MiniMax / 小米等的
// `/anthropic` 路径），或用户自己架中转。
const ProtocolAnthropic = "anthropic-messages"

// 界面偏好的默认值与允许范围。语言与字号落在服务端；
// **主题不持久化**：它只缓存在浏览器（localStorage），换设备各自决定。
const (
	DefaultLocale   = "zh"
	DefaultFontSize = 15
	MinFontSize     = 12
	MaxFontSize     = 20
)

// 内置搜索（DeepSeek Search / Fetch API）的默认值与边界。
//
// 基地址默认指向官方；用户可改成自建网关的完整前缀（含 /v1/tools，不含 /search）。
// 这里刻意不 import internal/search：settings 只管持久化与校验，不依赖 HTTP 客户端。
const (
	// DefaultSearchBaseURL 是 DeepSeek 官方 Search / Fetch API 的基地址。
	DefaultSearchBaseURL = "https://api.deepseek.com/v1/tools"
	// DefaultSearchCount 是默认返回条数。
	DefaultSearchCount = 10
	// SearchMinCount / SearchMaxCount 与 API 的限制一致（1..50）。
	SearchMinCount = 1
	SearchMaxCount = 50
)

// SupportedSearchMarkets 是内置搜索「地区」下拉的取值，空串表示「按界面语言自动」。
//
// 这不是给 DeepSeek 用的：DeepSeek 的 Search API 自己没有地区参数，它的结果与出口
// 地址无关。这个值只影响**免费兜底引擎**（Bing 的 `mkt`）——而 Bing 的 mkt 必须与
// Accept-Language 一致，所以界面上「选地区」实际是选「市场 + 语言」一对，见
// `internal/search.MarketAcceptLanguage`。
//
// 白名单放在这里而不是 search 包里：search 不 import settings（它连配置都不读），
// 而校验发生在保存这一步。两份名单迟早会漂移。
var SupportedSearchMarkets = []string{"", "zh-CN", "en-US", "ja-JP", "ko-KR", "ru-RU", "de-DE", "fr-FR", "es-ES", "pt-BR"}

// TCP 直连访问的默认端口。设置页可改，保存后立即换监听；
// unix socket 仍由前置网关反代，两条入口并存。
const DefaultTCPPort = 3141

// TCP 端口范围。下限取 1025：1024 及以下是特权端口，普通应用用户绑不上，
// 让用户填了再报「permission denied」没有意义。
const (
	MinTCPPort = 1025
	MaxTCPPort = 65535
)

// TCP 登录会话的有效期（小时）。
//
// 访问密码登录后换来的令牌能活多久：面板常驻在浏览器标签里，太短会天天重输密码；
// 而会话表是落盘的（`authz.Guard` 写 CCWEB_DATA_DIR，重启进程不再踢人），
// 所以有效期是它唯一的时间边界，必须让用户自己定。
// 12–72、步进 12（12/24/36/48/60/72），默认 24：一天一换，够用又不会长期有效。
// 步进只约束界面：手改配置文件写 30 小时仍然有效。
const (
	DefaultLoginTTLHours = 24
	MinLoginTTLHours     = 12
	MaxLoginTTLHours     = 72
	StepLoginTTLHours    = 12
)

// ValidLoginTTLHours 判断登录有效期是否在可设范围内。
func ValidLoginTTLHours(h int) bool { return h >= MinLoginTTLHours && h <= MaxLoginTTLHours }

// 空闲会话回收阈值（分钟）。超过这个时间没有任何读写的会话会被结束，释放常驻进程。
//
// 单位是分钟而不是 time.Duration：这是给界面用的数值设置（±/输入框），存整数最省事；
// 换算成 time.Duration 只在 manager 里做一次。范围 5–60：小于 5 分钟会让「去倒杯水
// 回来」的对话被回收（重新打开要 --resume，虽然不丢上下文但要多等一次握手），
// 大于 60 分钟等于让 NAS 白养一堆进程。
const (
	DefaultIdleMinutes = 10
	MinIdleMinutes     = 5
	MaxIdleMinutes     = 60
	// StepIdleMinutes 是界面上 ± 按钮的步进。它只约束**界面**能产生哪些值，
	// 不做后端校验：手改配置文件写 7 分钟仍然有效（回收循环本来就按分钟算），
	// 界面下一次按键会把它归到最近的档位上。
	StepIdleMinutes = 5
)

// ValidIdleMinutes 判断空闲回收阈值是否在可设范围内。
func ValidIdleMinutes(m int) bool { return m >= MinIdleMinutes && m <= MaxIdleMinutes }

// CommitAttribution 是「提交 / PR 署名」的开关（默认关闭）。
//
// 它映射成 claude 的 `attribution` 设置项（v2.0.62 起取代了废弃的
// `includeCoAuthoredBy`）：
//   - 开 = 用 CLI 的默认署名：提交带 `Co-Authored-By: Claude Code <noreply@anthropic.com>`，
//     PR 描述带 `Generated with Claude Code`；
//   - 关 = `{"commit":"","pr":"","sessionUrl":false}`。
//
// **默认关**：这是单人本地开发（AGENTS.md 约定 18），提交信息是给人看的工作记录，
// 多一行机器署名只是噪音。而且界面上一颗开关同时管两处，说「关」就该两处都不出现。
//
// **写对象形态、不写 `attribution: false`**：标量形式要到 2.1.281 才被接受，更早的
// CLI 会把**整份** settings.json 判成坏文件跳过——连带 `cleanupPeriodDays` 一起失效，
// 那意味着转录被按 CLI 默认的 30 天清掉。
//
// 与保留期同一条规矩，它管**两条路**：会话进程的 `--settings`（我们起的对话）与
// claude 的用户级 settings.json（用户在终端里裸跑的 claude）。
//
// **它只影响 git 提交与 PR 文案，管不到文档里的徽章**：那类「Generated with …」
// 是模型自己写进正文的，CLI 没有对应开关，只能靠 CLAUDE.md / 提示词约束。
const DefaultCommitAttribution = false

// NonessentialTrafficAllowed 是「允许 CLI 非必要流量」的开关（默认关闭 = 拦截）。
//
// 关（默认）= 注入 `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`，CLI 关掉除模型请求
// 外的全部联网：自动更新、遥测上报、官方插件目录（claude.ai CDN）下载、文件上传等。
// 对本项目的部署几乎无代价——自动更新本来就不归 CLI 管（版本由「设置 → 部署」托管），
// 遥测在非 first-party 端点上本来发不出去；**唯一的代价是官方目录一键装插件**
// （走 claude.ai CDN 的压缩包被拒），git 源市场与 `plugin list --available` 实测不受影响。
//
// 默认关（拦截）：NAS 部署下这些请求本来就一个都发不出去、或发的都是没用的，
// 拦掉是更合理的默认；想装官方目录插件的用户再显式打开。
const DefaultNonessentialTrafficAllowed = false

// 转录保留期（天）：claude 自己的 `cleanupPeriodDays`，由它按转录文件的 mtime
// 清理旧对话。
//
// 我们**不自己删转录**，只把天数以 `--settings {"cleanupPeriodDays":N}` 传给会话进程
// （见 process.Options.CleanupPeriodDays）——那是 CLI 唯一的保留期开关，且只认
// 设置来源，没有命令行参数、没有环境变量。实测（2.1.346）：
//   - 判定依据是 jsonl 的 **mtime**，不是内容里的 timestamp；每条消息追加都会 touch
//     它，所以「最后一次发消息的时间」才是倒计时起点；
//   - sweep 每进程每天最多跑一次（哨兵 `~/.claude/.last-cleanup`），所以调大后
//     立即生效、调小时也要等下一次 sweep 才会真删；
//   - `--settings` 里的值**优先于用户 settings.json**（同一台机器上多份来源，
//     CLI 按「命令行覆盖文件」合并），所以这里设 180 就真的是 180；
//   - `0` 会被 CLI 拒绝并让进程起不来（「Number must be greater than 0」），
//     所以这里必须夹住下限。
//
// 默认 180 而不是 CLI 的 30：NAS 上这些转录就是用户的对话历史，30 天太短；
// 上限 3650（十年）是 CLI 文档自己举的例子。
//
// **下限取 30（CLI 自己的默认值）而不是 1**：这个设置只增不减才有意义——调小
// 等于「立刻删掉一批还能用的历史」，而且 CLI 的 sweep 每进程每天只跑一次，
// 调到 1 天时用户看到的不是「1 天后删」，而是「下一次什么进程启动时，一次删掉
// 几乎全部转录」。实测代价：一次 5 天窗口扫掉过 567 条真实对话
// （见坑库 persistence-replay 4.4.2）。要腾空间请用逐条删除，不要用这个旋钮。
const (
	DefaultCleanupPeriodDays = 180
	MinCleanupPeriodDays     = 30
	MaxCleanupPeriodDays     = 3650
)

// ValidCleanupPeriodDays 判断转录保留期是否在可设范围内。
func ValidCleanupPeriodDays(d int) bool {
	return d >= MinCleanupPeriodDays && d <= MaxCleanupPeriodDays
}

// npm 镜像源：注入 claude 子进程的 `npm_config_registry`。
//
// 与「设置 → 部署」的下载源是**两件事**：那边决定 claude 二进制从哪个 npm 镜像取，
// 这里决定 claude 子进程里 npm / npx 的默认源（bash 工具里装包、MCP 服务器用
// `npx -y …` 拉起时都会用到）。后端因此只存**地址**、也只认一个默认值：
// claudebin 与 browserbin 已经各自维护了一份「标识 → 地址」的表，再抄第三份过来
// 只会三处慢慢漂移；下拉里的其它预置项归前端（`lib/npmMirror.ts`），
// 后端对任何合法 http(s) 地址一视同仁——用户也可以填自建私有 registry。
const (
	// DefaultNpmMirror 是默认镜像：阿里云（npmmirror），国内实测最快，
	// 也是老配置里没有这个字段时的取值。
	DefaultNpmMirror = "https://registry.npmmirror.com"
)

// NormalizeNpmMirror 校验并归一化 npm 镜像源地址；空串表示不注入。
//
// 只接受 http/https：`npm_config_registry` 只认 HTTP 系地址，填 `file:` / `git:`
// 之类会变成一条每次 npm 调用都报错的坏配置（而它藏在子进程环境里，界面上看不出来）。
func NormalizeNpmMirror(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", nil
	}
	u, err := neturl.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("settings: npm 镜像源无法解析: %w", err)
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
	default:
		return "", fmt.Errorf("settings: 不支持的 npm 镜像协议 %q（支持 http/https）", u.Scheme)
	}
	if u.Host == "" {
		return "", errors.New("settings: npm 镜像源缺少主机，例如 " + DefaultNpmMirror)
	}
	// 去尾斜杠：`…/npm/` 与 `…/npm` 对 npm 等价，但界面上两个值应当显示成同一个。
	return strings.TrimRight(raw, "/"), nil
}

// NpmMirrorValue 返回要注入子进程的镜像源（空串 = 不注入）。
func (v Settings) NpmMirrorValue() string {
	if v.NpmMirror == nil {
		return DefaultNpmMirror
	}
	return strings.TrimSpace(*v.NpmMirror)
}

// SandboxEnabled 是「命令沙箱」的开关（默认开启）。
//
// 它决定 claude 子进程要不要带 `sandbox` 设置启动，也就是「工作区内的命令
// 免审批、越界只读」这一档能不能用。关掉之后退回逐条审批的旧行为。
//
// **为什么需要它**：claude 的权限模式是按「命令种类」判的，`acceptEdits` 只放行
// 文件类操作，Bash 仍然逐条审批；只有沙箱的 `autoAllowBashIfSandboxed` 才是
// 「在工作区里跑就不问」。而沙箱依赖 bubblewrap，且会在工作区根挂一批只读哨兵
// 文件（`.bashrc` / `.gitconfig` / `.mcp.json` …），导致沙箱内 `git add -A` 失败
// ——这条关不掉，所以必须留一个「我自己承担，关掉它」的出口。
//
// 与 IdleMinutes 同一条规矩：0 是「老配置没这个字段」，按默认值（开启）处理。
const DefaultSandboxEnabled = true

// 新建会话的默认权限档位：**沙箱开一份、关一份**。
//
// 两套可选的档位集合不一样（沙箱那套是 readOnly / workspaceEdit /
// bypassPermissions，关掉之后只剩 CLI 原生的 default / acceptEdits / dontAsk /
// bypassPermissions，见前端 lib/permissionModes）。合成一份就必须在每次切开关时
// 猜「用户原来那一档还能不能用」：落在另一套里的要换掉，否则下拉会拿到一个列表
// 里没有的值、新建会话按一个「工作区内修改却没有沙箱」的怪档起。
//
// 以前就是合一并收敛的（manager.ResolveDefaultPermissionMode），代价是**用户的选择
// 会被吃掉**：关一次沙箱再打开，除两套共有的那两档之外全变成回落值。而且「没设过」
// 与「设成了回落值」分不开，全新部署的默认值也就不由这里说了算（实际落在 CLI 的
// default，每条命令都问）。
//
// 分成两份之后各管一边：切开关不动任何一份，谁也丢不了；空串 = 用户从没设过，
// 按那一套的内置默认起（DefaultPermissionMode）。
const (
	// DefaultPermissionModeSandbox 是沙箱开着时的内置默认档：「工作区内修改」。
	//
	// 这正是加沙箱的用意——工作区内的命令与改动别问人，越界由内核拦下再问。
	// 不能取「列表第一项」：那是最严的「仅查看」，新对话一开就不能写文件。
	DefaultPermissionModeSandbox = "workspaceEdit"
	// DefaultPermissionModeNative 是沙箱关掉时的内置默认档：CLI 原生的「默认模式」
	// （每步都问）。关掉沙箱就没有任何东西替用户兜底了，默认必须是最保守的那一档。
	DefaultPermissionModeNative = "default"
)

// IsValidPermissionMode 报告一个档位值是否是本项目或 CLI 认识的取值。
//
// 权限档位会落进 settings.json / conversations.json，并在拉起进程时决定
// `--permission-mode` 与沙箱配置；拼错的值必须拒在写入那一刻。
func IsValidPermissionMode(mode string) bool {
	switch mode {
	case "default", "acceptEdits", "auto", "bypassPermissions", "dontAsk", "plan",
		"workspaceEdit", "readOnly":
		return true
	}
	return false
}

// AutoPermissionMode 是 Claude Code 原生的 auto 权限档位（界面上的「自动审查」）。
//
// 它只允许作为**会话级**选择：中转服务端分类器等条件由用户每次在权限菜单里
// 显式开关控制，不能当成新建会话的默认权限。
const AutoPermissionMode = "auto"

// IsValidDefaultPermissionMode 报告一个档位值能否作为新建会话的默认权限。
//
// `auto` 被明确排除：它依赖中转支持 safeguards 且会额外消耗 token，只应由
// 用户在会话里选择；设置页的默认权限菜单也不显示它。
func IsValidDefaultPermissionMode(mode string) bool {
	// 空串 = 清除默认值（回落内置默认），是合法写入。
	return mode == "" || (mode != AutoPermissionMode && IsValidPermissionMode(mode))
}

// DefaultPermissionMode 返回某一套档位的内置默认值（用户从没设过时用它）。
func DefaultPermissionMode(sandboxEnabled bool) string {
	if sandboxEnabled {
		return DefaultPermissionModeSandbox
	}
	return DefaultPermissionModeNative
}

// StoredDefaultPermissionMode 返回该套档位里**存过**的默认值；空串 = 从没设过。
//
// 保留「空」这个取值是刻意的：调用方还要在它后面垫环境变量（`CCWEB_PERMISSION_MODE`）
// 与内置默认，只剩最后一级时才该用 DefaultPermissionMode。
func (v Settings) StoredDefaultPermissionMode(sandboxEnabled bool) string {
	var mode string
	if sandboxEnabled {
		mode = strings.TrimSpace(v.PermissionMode)
	} else {
		mode = strings.TrimSpace(v.PermissionModeNoSandbox)
	}
	// 手改配置/迁移残留的 auto 不能成为默认权限：按「从没设过」处理，回落
	// 该套的内置默认。否则新会话会悄悄按 auto 起，而设置页的默认权限菜单里
	// 根本没有这一项。
	if mode == AutoPermissionMode {
		return ""
	}
	return mode
}

// DefaultPermissionModeFor 返回新建会话该用的那一档（存过的优先，否则内置默认）。
//
// 界面读的就是它：`Public` 把两份槽位各自解析成确定的值，前端按沙箱开关取一份。
func (v Settings) DefaultPermissionModeFor(sandboxEnabled bool) string {
	if mode := v.StoredDefaultPermissionMode(sandboxEnabled); mode != "" {
		return mode
	}
	return DefaultPermissionMode(sandboxEnabled)
}

// Bash 前缀豁免：命中这些前缀的命令免审批（仍受沙箱约束）。
//
// **为什么需要它**：沙箱的 `autoAllowBashIfSandboxed` 只放行「静态分析得动」的命令。
// 分析器遇到 heredoc、`$(...)`、复杂展开时返回 `too-complex`，那是**硬编码的
// `{behavior:"ask"}` 出口**，没有任何设置能关掉它（实测 2.1.335：`--help`、1009 个
// `CLAUDE_CODE_*` 环境变量、settings schema 里都没有这个开关）。于是模型写
// `python3 <<'PY' … PY` 跑一次性脚本时必然弹审批——这是「工作区内修改」档位下
// 最常见的误报来源。
//
// 真正的绕过口是 allow 规则：CLI 的判定顺序是「deny → ask → allow → AST 分析」，
// 命中 allow 规则就**根本进不到 too-complex 分支**（实测：无沙箱 + acceptEdits 下，
// heredoc 弹审批；加 `Bash(python3:*)` 后免审批）。规则只影响「问不问人」，
// 不影响「能不能做」：命令仍在沙箱里跑，越界写照样得到 `Read-only file system`。
//
// **它换不来「免审批地跑在工作区外」**：带 `dangerouslyDisableSandbox` 的调用
// 永远不自动放行（CLI 的 `xr()` 第一行就 `return false`），那一步永远要人点头。
//
// 代价要说清：命令因沙箱失败后，模型有合法的换路手段（写进工作区再跑），那条路
// 是零审批的。所以这份豁免降低的不只是审批次数，还有「用户能看见这次执行」的概率。
const (
	// MaxBashPrefixes 是前缀条数上限。它只防「把整份 PATH 都粘进来」那种手滑，
	// 不是安全边界。
	MaxBashPrefixes = 64
	// MaxBashPrefixLen 是单条前缀的长度上限。
	MaxBashPrefixLen = 64
)

// DefaultBashPrefixes 是「老配置里还没有这个字段」时预填的几条。
//
// **只放「写脚本 / 跑构建」这一类**，也就是真正会被 too-complex 误伤、而沙箱又能
// 兜住的命令。两条刻意不在名单里：
//   - `sed`：`Bash(sed:*)` 会盖掉 CLI 自带的 `sed -i` 危险检查（实测：
//     `sed -i 's/a/b/' f.txt` 无规则时正常、加规则后同样放行，那条
//     `sed command requires approval (contains potentially dangerous operations)`
//     的 ask 分支被 allow 规则跳过了）。它在工作区里能改文件，不该静默。
//   - `bash` / `sh`：它们在沙箱内的能力与 `python3` 完全一样（都是任意代码执行），
//     单独封掉是自欺欺人；但作为**预填**默认值仍然不合适——默认值应该是最小可用集，
//     想放开的人自己加。
var DefaultBashPrefixes = []string{
	"python3",
	"python",
	"node",
	"npm",
	"npx",
	"go",
	"make",
}

// NormalizeBashPrefixes 清洗提交上来的前缀列表。
//
// 规则：逐条 TrimSpace、丢掉空行、去重（保序）、挡住会拼出畸形规则的字符。
// 挡 `:` `(` `)` `,` `*` 是因为它们会改变规则语义——`Bash(a:b:*)` 与
// `Bash(a,*)` 都不是用户想表达的东西，`*` 更是通配。空列表是合法的
// （用户把默认值全删了，那就是「一条都不豁免」）。
//
// **空白同样要挡**（`git status` 这种写法最自然，也最容易踩）：`--allowedTools`
// 是**逗号拼接的单个参数**（见 process.Args），规则串里再出现空格，CLI 那边会把它
// 当成两条规则切开，结果**两条都失效**——界面上显示「已保存」，实际一条都没生效，
// 用户只会以为 CLI 不认。
func NormalizeBashPrefixes(in []string) ([]string, error) {
	out := make([]string, 0, len(in))
	seen := make(map[string]struct{}, len(in))
	for _, raw := range in {
		v := strings.TrimSpace(raw)
		if v == "" {
			continue
		}
		if len(v) > MaxBashPrefixLen {
			return nil, fmt.Errorf("settings: 命令前缀 %q 超过 %d 个字符", v, MaxBashPrefixLen)
		}
		if strings.ContainsAny(v, " \t\n\r(),:*\"'\\") {
			return nil, fmt.Errorf("settings: 命令前缀 %q 含有不支持的字符（只写程序名，不要带空格、括号、冒号、星号或引号）", v)
		}
		if _, dup := seen[v]; dup {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	if len(out) > MaxBashPrefixes {
		return nil, fmt.Errorf("settings: 命令前缀最多 %d 条", MaxBashPrefixes)
	}
	return out, nil
}

// BashToolRules 把前缀列表折成 claude 的 allow 规则（`Bash(<前缀>:*)`）。
//
// 单独一个函数是为了让「设置里的字符串」到「CLI 认的规则语法」这一步只有一处，
// 并且能被测试直接钉住。返回 nil 表示一条都不加。
//
// **调用方必须先确认沙箱开着**（见 BashToolRulesFor）。这里不看开关，是因为它只负责
// 拼规则；把「什么时候该拼」混进来会让两件事都测不清。
func BashToolRules(prefixes []string) []string {
	if len(prefixes) == 0 {
		return nil
	}
	out := make([]string, 0, len(prefixes))
	for _, p := range prefixes {
		out = append(out, "Bash("+p+":*)")
	}
	return out
}

// BashToolRulesFor 是「该不该加、加哪些」的唯一判定口。
//
// **沙箱关掉时一条都不加**，这条约束是实测出来的：没有沙箱时一份 allow 规则
// 就是「免审批 + 无隔离」。沙箱关 + `default` 档下带 `Bash(python3:*)` 的命令
// 免审批执行，并且真的写穿了工作区外（`open("/tmp/x","w")` 成功落盘）；
// 无规则时同一条命令弹审批。这份豁免的全部正当性来自「命令仍在沙箱里跑」，
// 所以开关一关它就该整份失效——而不是留着半条命。
func BashToolRulesFor(sandboxEnabled bool, prefixes []string) []string {
	if !sandboxEnabled {
		return nil
	}
	return BashToolRules(prefixes)
}

// 常驻会话数的默认值与边界。
//
// 它决定同一时刻最多有几个 claude 子进程活着（manager 创建会话时的上限判定）。
// 与子代理那两项不同：**不是**交给 CLI 的环境变量，而是宿主自己执行的约束，
// 所以改完下一次新建会话就用新值；已经在跑的会话不会被踢掉（降到上限以下只是
// 新建会拿到「已达上限」）。
//
// 单会话约 176 MB：低于 6 时多开几个对话就会撞上限，高于 12 在 NAS 上就是几 GB
// 内存，所以夹在 6–12、按 2 递增。步进只约束界面，手改配置文件写 7 仍然有效。
const (
	DefaultMaxSessions = 8
	MinMaxSessions     = 6
	MaxMaxSessions     = 12
	// StepMaxSessions 是界面上 ± 按钮的步进，不做后端校验。
	StepMaxSessions = 2
)

// ValidMaxSessions 判断常驻会话数是否在可设范围内。
func ValidMaxSessions(n int) bool { return n >= MinMaxSessions && n <= MaxMaxSessions }

// 子代理规模的默认值与边界。
//
// 两项都只能通过**环境变量**交给 CLI（CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS /
// CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH）：没有控制请求，也没有命令行参数，
// 所以只在进程启动时生效，改完对新建会话有效。
//
// 默认值刻意比 CLI 原生的小：CLI 是 20 并发、3 层嵌套，而三层各开五个就是 155 个
// 子代理，一次误判就够把中转账号的并发打到天花板。深度默认 1 = 关闭嵌套，
// 真要嵌套由用户在设置页显式打开。
const (
	DefaultSubagentMaxConcurrent = 10
	MinSubagentMaxConcurrent     = 1
	// 上限 50：每个并发子代理都是一次真实的 API 请求，再高只是排队等 429。
	MaxSubagentMaxConcurrent = 50

	DefaultSubagentSpawnDepth = 1
	MinSubagentSpawnDepth     = 1
	// 上限 5：CLI 在 2.1.172–2.1.216 时期的默认就是 5 层，再深只烧 token。
	MaxSubagentSpawnDepth = 5
)

// ValidSubagentMaxConcurrent 判断并发子代理上限是否在可设范围内。
func ValidSubagentMaxConcurrent(n int) bool {
	return n >= MinSubagentMaxConcurrent && n <= MaxSubagentMaxConcurrent
}

// ValidSubagentSpawnDepth 判断子代理递归深度是否在可设范围内。
func ValidSubagentSpawnDepth(n int) bool {
	return n >= MinSubagentSpawnDepth && n <= MaxSubagentSpawnDepth
}

// ValidTCPPort 判断端口是否在可监听范围内。
func ValidTCPPort(port int) bool { return port >= MinTCPPort && port <= MaxTCPPort }

// 会话标题的生成节奏。标题由后端直接请求对话模型生成，不经过 CLI：
//
//   - first-prompt（默认）：只在首条用户消息后生成一次；
//   - every-prompt：每条用户消息后重新评估，只有主话题实质变化时才改标题。
//
// 没有「关闭」档：标题生成是列表可读性的一部分，关掉只会退回「首条消息截断」。
const (
	TitleCadenceFirstPrompt = "first-prompt"
	TitleCadenceEveryPrompt = "every-prompt"
	DefaultTitleCadence     = TitleCadenceFirstPrompt
)

// 标题请求的预算，对齐 DSH 的 first-prompt/all-prompts 配置：
// 5 个英文词 / 10 个 CJK 字、4KB 输入、32 个输出 token、5 秒超时。
//
// **两次尝试**（见 `GenerateTitle`）：第一次带 `thinking: {type: "disabled"}`，
// 让推理模型把整个 32 token 预算留给标题本身；被拒（4xx）或输出仍被思考吃光时
// 去掉该参数、把预算放大到 `TitleRetryOutputTokens` 再试一次。
//
// 为什么不「只带 disabled」：实测 2026-12（4 个提供商 6 个模型，每个变体各 3 次）
// `cn:hy4flash-free` **忽略**这个参数、照样吐 thinking，于是 32 token 全被吃光——
// 不带参数时 3/3 成功，带了反而 0/3。不退回就等于把一个能用的模型改坏。
//
// 为什么不「只放大 token」：`deepseek/deepseek-flash` 不带参数时 1/3 成功
// （out=57 全是思考），带 disabled 3/3、输出 3 个 token。放大到 256 能救，
// 但每次白烧 50 倍 token，而这个请求是每条新对话都要发一次的。
//
// 不用 `output_config.effort`：实测在 wb2api 上 5 秒超时、在 deepseek 上照旧
// 先吐 thinking 再被 max_tokens 截断，两个端点都不认这个降级开关。
const (
	TitleTargetWords         = 5
	TitleTargetCJKCharacters = 10
	TitleMaxInputBytes       = 4096
	TitleMaxOutputTokens     = 32
	// TitleRetryOutputTokens 是退回「不带 thinking」时的输出预算：模型会把思考与
	// 标题一起挤进这个数（实测 thinking 常在 50–280 token），32 不够。
	TitleRetryOutputTokens = 256
	// TitleMaxBytes 是自动标题的**硬上限，按 UTF-8 字节算**（80 字节 ≈ 26 个 CJK 字）。
	// 对齐 DSH 的 `maxTitleBytes: 80`（`@deepseek-ai/dsh-session-title` 的默认配置）。
	//
	// 为什么必须有这道上限：提示词里写着「目标 10 个 CJK 字」，但模型并不总听。
	// 实测 2026-12 的三种真实形态（都在本库里）——
	//   - 44 字，**把用户那句首条消息原样抄回来**（那句本身就是一句像标题的话）；
	//   - 62 字，模型把自己的改名理由写进标题（「原标题只覆盖了第一条消息；新标题把
	//     三项改动…都纳入」）；
	//   - 89 字，模型把对输入的**分析**当标题输出（「这个 JSON 里没有任何『如何生成
	//     标题』的规则——currentTitle 是结果…」）。
	// 三者都通过了 `titleFromOutput` 的清洗（首行、无标记、长度在旧的 120 字以内），
	// 于是被当成有效标题存了下来——用户看到的是一条「没变」或「像解释」的标题。
	//
	// 按**字节**而不是字符：CJK 一个字 3 字节，按字符算的上限对中文宽了 3 倍。
	// DSH 也是按字节（`truncateTitleUtf8`），这里跟它一致，两边口径才对得上。
	TitleMaxBytes = 80
	// TitleTimeout 是**单次尝试**的上限，两次尝试合计最多 2×TitleTimeout。
	TitleTimeout = 5 * time.Second
)

// ValidTitleCadence 判断标题节奏是否合法。
func ValidTitleCadence(v string) bool {
	return v == TitleCadenceFirstPrompt || v == TitleCadenceEveryPrompt
}

// SupportedLocales / SupportedEfforts 是配置校验白名单。
var (
	SupportedLocales = []string{"zh", "en"}
	SupportedEfforts = []string{"low", "medium", "high", "xhigh", "max"}
)

const (
	// AuthXAPIKey 是默认认证方式：密钥进 `x-api-key` 头。claude CLI 通过
	// ANTHROPIC_API_KEY 得到它。
	AuthXAPIKey = "x-api-key"
	// AuthBearer 是 Bearer 认证：密钥进 `Authorization: Bearer` 头。claude CLI
	// 通过 ANTHROPIC_AUTH_TOKEN 得到它。
	AuthBearer = "bearer"
)

// NormalizeAuth 把认证方式收敛到两个合法值。
//
// 认不出的一律按 x-api-key：旧配置没有这个字段、手改配置写出别的东西，都落在
// 默认那一侧——那是「官方端点」的行为，也是旧版对话注入的优先级。
func NormalizeAuth(v string) string {
	if strings.EqualFold(strings.TrimSpace(v), AuthBearer) {
		return AuthBearer
	}
	return AuthXAPIKey
}

// ModelSpec 是某个模型的展示与能力元数据，按模型 ID 存在 Provider.ModelMeta 里。
// 模型 ID 列表仍是 Provider.Models，保持与旧配置 / 网关列表兼容。
type ModelSpec struct {
	// Name 是显示名，留空用模型 ID。
	Name string `json:"name,omitempty"`
	// ReasoningEfforts 是该模型支持的推理强度；为空表示不暴露强度选择。
	// 界面上还会额外给出「默认」（不声明）档，它不在这里。
	ReasoningEfforts []string `json:"reasoning_efforts,omitempty"`
	// SupportsImage 表示模型接受图片输入（仅影响界面提示与能力标记）。
	SupportsImage bool `json:"supports_image,omitempty"`
	// ContextWindow 是模型的上下文窗口（token 数），0 表示未声明。
	// 非 0 时注入 CLAUDE_CODE_MAX_CONTEXT_TOKENS，避免 CLI 对未知模型按 200K 处理。
	ContextWindow int `json:"context_window,omitempty"`
	// MaxOutputTokens 是模型的最大输出 token 数，0 表示未声明。
	MaxOutputTokens int `json:"max_output_tokens,omitempty"`
}

func (m ModelSpec) Clone() ModelSpec {
	m.ReasoningEfforts = append([]string(nil), m.ReasoningEfforts...)
	return m
}

// Provider 是一个第三方模型提供商。
//
// 没有 protocol 字段：对话协议恒为 Anthropic Messages（见 ProtocolAnthropic）。
type Provider struct {
	// ID 是小写唯一标识，用于稳定引用（改名不影响已选模型）。
	ID string `json:"id"`
	// Name 是显示名。
	Name string `json:"name"`
	// BaseURL 是该提供商的基础地址，列表与对话都用它。
	BaseURL string `json:"base_url"`
	// APIKey 是端点签发的那把密钥。它放进哪个请求头由 Auth 决定——两个密钥
	// 字段（x-api-key 一份、Bearer 一份）在界面上只是同一把密钥的两种放法，
	// 分开填只会让人填错一边。
	APIKey string `json:"api_key"`
	// Auth 是这把密钥的发送方式，取 AuthXAPIKey（默认）或 AuthBearer。
	// 空值按 AuthXAPIKey 处理，旧配置因此不需要写迁移开关。
	Auth string `json:"auth,omitempty"`
	// LegacyAuthToken 只用于读旧配置：旧版把 Bearer 令牌单独存一份，加载时
	// 由 migrateProviders 合并进 APIKey/Auth，再写盘就不再有这个键。
	LegacyAuthToken string `json:"auth_token,omitempty"`
	// ModelsPath 覆盖模型列表路径，留空用默认的 `{root}/v1/models`。
	ModelsPath string `json:"models_path"`
	// Models 是从该提供商处选中并添加的模型 ID。
	Models []string `json:"models"`
	// ModelMeta 按模型 ID 记录显示名、推理强度与图片能力。
	ModelMeta map[string]ModelSpec `json:"model_meta,omitempty"`
	// SubagentModel 是该提供商下给子代理用的模型（必须是 Models 里的一项）。
	//
	// 它只能来自**本提供商**：子代理与主对话共用同一个 baseURL 与密钥，跨提供商的
	// 模型名在这里没有意义（请求会打到当前端点上）。空串 = 不注入
	// CLAUDE_CODE_SUBAGENT_MODEL，由 CLI 自己按继承链解析。
	SubagentModel string `json:"subagent_model,omitempty"`
}

// Clone 返回深拷贝（切片不共享底层数组）。
func (p Provider) Clone() Provider {
	cp := p
	cp.Models = append([]string(nil), p.Models...)
	cp.ModelMeta = make(map[string]ModelSpec, len(p.ModelMeta))
	for k, v := range p.ModelMeta {
		cp.ModelMeta[k] = v.Clone()
	}
	return cp
}

// Selection 是当前选中的模型，也是 CLI 的默认模型。
type Selection struct {
	Provider string `json:"provider"`
	Model    string `json:"model"`
	// Effort 是选中的推理强度：空串 = 默认（不向 API 声明推理等级），
	// 其余必须是该模型声明的档位。
	Effort string `json:"effort,omitempty"`
}

// ImageGen 是内置生图工具使用的提供商与模型。
//
// 空值表示未选择：内置生图 MCP 服务（`ccweb-image`）默认停用、不写进 claude 的
// mcpServers；在 MCP 页选好一个已添加的模型之后，由 gateway.EnsureImageMCP 注册。
// 它和 Selected 分开：生图模型通常不能对话（选中当聊天模型会被上游 400 拒绝），
// 而且生图只在显式开启时才有工具。
type ImageGen struct {
	Provider string `json:"provider"`
	Model    string `json:"model"`
}

// normalizeImageGen 去掉首尾空白，并清掉指向已删除提供商 / 不在已添加列表里的模型。
// 与 SubagentModel / Selected 同一条规矩：悬空引用只会让界面和子进程各说各话。
func normalizeImageGen(v Settings, g ImageGen) ImageGen {
	g.Provider = strings.TrimSpace(g.Provider)
	g.Model = strings.TrimSpace(g.Model)
	if g.Provider == "" || g.Model == "" {
		return ImageGen{}
	}
	p, ok := v.Provider(g.Provider)
	if !ok || !containsString(p.Models, g.Model) {
		return ImageGen{}
	}
	return g
}

// Settings 是全部可持久化配置。
type Settings struct {
	Providers []Provider `json:"providers"`
	Selected  Selection  `json:"selected"`
	// ImageGen 是内置生图选中的模型；零值 = 未配置（服务默认停用）。
	ImageGen ImageGen `json:"image_gen"`
	// ThinkingTranslation 是思考翻译档位与自定义模型选择；零值按 off 处理。
	ThinkingTranslation ThinkingTranslation `json:"thinking_translation"`

	// PermissionMode 是**沙箱开着时**新建会话的默认权限档位。
	//
	// 空串 = 用户从没设过，按内置默认（DefaultPermissionModeSandbox）处理。它只在
	// 设置页「默认权限」里改，**对话里切档不写它**——那一份是逐对话的
	// （conversations.json 的 permission_mode），写全局的话在 A 里切一次就把
	// 「新建对话时用哪一档」一起改了（用户报的正是这个）。
	PermissionMode string `json:"permission_mode"`
	// PermissionModeNoSandbox 是**沙箱关掉时**新建会话的默认权限档位。
	//
	// 为什么要分成两份：两套可选的档位集合不一样（见 DefaultPermissionMode 的注释），
	// 合成一份就得在切开关时收敛，用户显式选过的那一档会被回落值吃掉；而且
	// 「没设过」与「设成了默认」也分不开，全新部署的默认值不由这里说了算。
	// 空串 = 从没设过，按 DefaultPermissionModeNative 处理。
	PermissionModeNoSandbox   string `json:"permission_mode_no_sandbox,omitempty"`
	AutoCompactWindow         string `json:"auto_compact_window"`
	DisableUnknownModelWindow bool   `json:"disable_unknown_model_window"`
	// TitleCadence 是会话标题的生成节奏（first-prompt / every-prompt）。
	// 空串按默认值处理（老配置）。
	TitleCadence string `json:"title_cadence"`

	// SandboxEnabled 是命令沙箱开关（见 DefaultSandboxEnabled）。
	//
	// 用指针是为了区分「老配置里没有这个字段」与「用户显式关掉」：前者按默认值
	// （开启）处理，后者必须尊重。普通 bool 的零值会把两者混成一个，于是升级之后
	// 所有人都会发现沙箱被悄悄关了。
	SandboxEnabled *bool `json:"sandbox_enabled,omitempty"`

	// AutoModeEnabled 是「自动审查」档位（Claude Code 的 auto 权限模式）的开关。
	//
	// 默认关闭：开启后权限菜单才会列出 auto 档位（由中转服务端分类器审查工具调用；
	// 中转不支持 safeguards 时该档会拒绝需要检查的动作）。它只影响菜单里能不能选，
	// 且 auto **不能作为默认权限**（见 DefaultPermissionModeFor / Apply）。
	AutoModeEnabled bool `json:"auto_mode_enabled,omitempty"`

	// BashPrefixes 是「命中这些前缀的 Bash 命令免审批」（见 DefaultBashPrefixes）。
	//
	// 用指针是为了区分「老配置里没有这个字段」与「用户把默认值全删了」：前者要
	// 预填默认值，后者必须尊重空列表。普通切片的 nil 与空切片在 JSON 里都会变成
	// `null` / `[]`，两者分不开。
	BashPrefixes *[]string `json:"bash_prefixes,omitempty"`

	// 界面偏好（服务端持久化，所有设备共享）。主题不在这里：它只存浏览器。
	Locale   string `json:"locale"`
	FontSize int    `json:"font_size"`

	// ProxyURL 是派给 claude 子进程的 HTTP/HTTPS 代理；空表示直连。
	// 不收 SOCKS：claude 是 Bun 打包的，它的 fetch 只认 HTTP 代理（见 NormalizeProxyURL）。
	ProxyURL string `json:"proxy_url"`

	// NpmMirror 是注入 claude 子进程环境的 npm 镜像源（`npm_config_registry`）。
	//
	// 用指针区分「老配置里没有这个字段」（→ 默认阿里云镜像）与「用户显式选了
	// 不注入」（空串，跟随 npm 自己的 .npmrc / 官方源）：普通 string 的零值把两者
	// 混成一个，升级之后所有人都会发现自己的 .npmrc 被镜像盖掉了。
	//
	// 与「设置 → 部署」的下载源是两件事：那边决定 claude 二进制从哪下载，
	// 这里决定 claude 子进程里（bash 工具里的 npm / npx 拉 MCP 包之类）走哪个源。
	NpmMirror *string `json:"npm_mirror,omitempty"`

	// UsageStatsEnabled 是 token 用量统计的开关（默认关闭）。
	//
	// 打开后后台会定期扫描 claude 转录（`~/.claude/projects`）累计用量。
	// 默认关：那是一次「读遍全部转录」的动作，应当是用户明确选择的结果。
	UsageStatsEnabled bool `json:"usage_stats_enabled,omitempty"`

	// TimelineEnabled 是时间线功能的开关（默认关闭）。
	//
	// 开启后注册 `ccweb-timeline` MCP 服务、预放行 timeline_* 工具并取代
	// Todo 工具，同时启用后台定时报告；关闭时服务被摘除、右侧栏不显示
	// 时间线入口。MCP 注册与工具规则都是会话启动参数，只对新建会话生效
	// （已运行的会话需重启进程）。
	TimelineEnabled bool `json:"timeline_enabled,omitempty"`

	// TerminalEnabled 是持久终端的开关（默认关闭）。
	//
	// 开启后注册 `ccweb-terminal` MCP 服务，模型可用 terminal_* 工具操作右侧栏
	// 可见的持久终端；终端在沙箱内免审批，沙箱外逐次审批。MCP 注册与工具规则
	// 都是会话启动参数，只对新建会话生效（已运行会话需重启进程）。
	TerminalEnabled bool `json:"terminal_enabled,omitempty"`

	// IdleMinutes 是空闲会话的回收阈值（分钟），0 表示用默认值。
	// 由 manager 的回收循环现读，改完立刻对下一次扫描生效。
	IdleMinutes int `json:"idle_minutes"`

	// MaxSessions 是最多同时常驻的 claude 子进程数，0 表示用默认值。
	// 由 manager 的创建路径现读：改完对下一次新建会话生效，降下限不会踢掉在跑的会话。
	MaxSessions int `json:"max_sessions"`

	// 子代理规模（注入 CLI 的环境变量，只在会话启动时生效）。
	// 0 表示老配置里没这两项，Open 时补默认值。
	SubagentMaxConcurrent int `json:"subagent_max_concurrent"`
	SubagentSpawnDepth    int `json:"subagent_spawn_depth"`

	// CleanupPeriodDays 是转录保留期（天），0 表示用默认值。
	//
	// **这一个值同时管两条路**（CLI 没有别的开关，见 DefaultCleanupPeriodDays）：
	//   - 以 `--settings {"cleanupPeriodDays":N}` 交给每个会话进程，改完对下一次
	//     新建会话生效（已经跑着的那份要等它下次启动才换）；
	//   - gateway 在保存时把它写进 claude 的用户级 settings.json，管的是用户自己
	//     开终端跑的 `claude`——sweep 是全局的，两条路说同一个数才不会被 30 天那份
	//     删掉我们的转录。
	CleanupPeriodDays int `json:"cleanup_period_days"`

	// CommitAttribution 是提交 / PR 的署名开关（见 DefaultCommitAttribution）。
	//
	// 用指针是为了区分「老配置里没有这个字段」与「用户显式关掉」：老配置按默认
	// （关）处理，但显式开的必须尊重。普通 bool 的零值会把两者混成一个。
	//
	// 与保留期同一条路：它同时进会话的 `--settings` 与 claude 的用户级
	// settings.json（后者管终端裸跑的 claude），所以改完对新建会话生效。
	CommitAttribution *bool `json:"commit_attribution,omitempty"`

	// NonessentialTrafficAllowed 是「允许 CLI 非必要流量」的开关
	// （见 DefaultNonessentialTrafficAllowed）。普通 bool：它没有「老配置缺失」的
	// 语义问题——老配置按默认（关）处理，恰好就是期望值。
	NonessentialTrafficAllowed bool `json:"nonessential_traffic_allowed,omitempty"`

	// TCP 直连访问：默认关闭，端口默认 3141。开启后必须登录（访问密码，无用户名），
	// 密码只存 PBKDF2 摘要、绝不落明文；unix socket（前置网关）不校验这个密码。
	TCPEnabled      bool   `json:"tcp_enabled"`
	TCPPort         int    `json:"tcp_port"`
	TCPPasswordHash string `json:"tcp_password_hash,omitempty"`
	// LoginTTLHours 是登录会话的有效期（小时，12–72，默认 24）。守卫现读它，
	// 所以改完对已经签发的会话也立刻生效（过期时刻 = 签发时刻 + 当前值）。
	LoginTTLHours int `json:"login_ttl_hours"`

	// 内置搜索（DeepSeek Search / Fetch API）。密钥与对话用的密钥分开：
	// 搜索按次计费，不能指望用户愿意把对话密钥复用出去。
	//
	// **没有「启用」布尔**：填了密钥就是启用，清空密钥就是关掉。曾经有一个
	// `search_enabled` 与之并存，于是「有没有密钥」和「开没开」是两件事，界面上
	// 一颗开关、MCP 页一颗停用，任意组合都会留下「服务在、密钥在、工具却拒绝执行」
	// 这种只能靠翻代码才解释得清的状态。临时关掉不丢密钥仍可以走 MCP 页的「停用」
	// （把整条服务摘进暂存，那本就是 MCP 的通用语义）。
	SearchBaseURL string `json:"search_base_url"`
	SearchAPIKey  string `json:"search_api_key"`
	SearchCount   int    `json:"search_count"`
	// SearchBingMarket 是免费兜底引擎里 Bing 的市场（`mkt`），空=按界面语言自动。
	//
	// 只影响免费引擎，不影响 DeepSeek。它必须与 Accept-Language 一起发
	// （实测 mkt 与语言不匹配时 Bing 返回 0 条），所以这里存的是 market 而不是
	// 单独的「国家/语言」两个字段——一个取值决定一对参数，用户不用理解那对参数。
	SearchBingMarket string `json:"search_bing_market"`

	// LegacySearchEnabled 只用于读旧配置：旧版把「固定搜索开关」单独存一份，
	// 现在启用与否就是「有没有密钥」。读到 false 且确实填了密钥，Open 时清空密钥
	// （见 retireSearchEnabled）——语义仍然是「用户当时没启用」，只是不能再从
	// 一个开关去表达它；读到 true 则什么都不用做（有密钥即启用）。
	LegacySearchEnabled *bool `json:"search_enabled,omitempty"`

	// 以下字段已废弃，仅用于把旧配置迁移成 provider；迁移后会被清空。
	LegacyBaseURL   string `json:"base_url,omitempty"`
	LegacyAPIKey    string `json:"api_key,omitempty"`
	LegacyAuthToken string `json:"auth_token,omitempty"`
	LegacyProtocol  string `json:"api_protocol,omitempty"`
	LegacyModel     string `json:"model,omitempty"`
	LegacyOpus      string `json:"opus_model,omitempty"`
	LegacySonnet    string `json:"sonnet_model,omitempty"`
	LegacyHaiku     string `json:"haiku_model,omitempty"`
	LegacyPath      string `json:"models_path,omitempty"`
	LegacyKnown     string `json:"known_models,omitempty"`
}

// Public 是脱敏后的视图（密钥不回传）。
type Public struct {
	Providers []PublicProvider `json:"providers"`
	Selected  Selection        `json:"selected"`
	// ImageGen 是内置生图选中的提供商与模型；空值表示服务未配置（默认停用）。
	ImageGen ImageGen `json:"image_gen"`
	// ThinkingTranslation 是永远给出确定档位的思考翻译设置（默认 off）。
	ThinkingTranslation ThinkingTranslation `json:"thinking_translation"`

	// PermissionMode 是沙箱开着时新建会话的默认档位（永远给出确定的值：
	// 存过的优先，否则内置默认 workspaceEdit）。
	PermissionMode string `json:"permission_mode"`
	// PermissionModeNoSandbox 是沙箱关掉时的默认档位（默认 default）。
	//
	// 两份**各自独立保存**：切换沙箱开关不动任何一份，所以用户显式选过的档位
	// 不会被回落值吃掉，切回去还是原来那一档。前端按 `sandbox_enabled` 取一份。
	PermissionModeNoSandbox   string `json:"permission_mode_no_sandbox"`
	AutoCompactWindow         string `json:"auto_compact_window"`
	DisableUnknownModelWindow bool   `json:"disable_unknown_model_window"`
	// TitleCadence 永远给出确定的合法值。
	TitleCadence string `json:"title_cadence"`

	// SandboxEnabled 是命令沙箱开关（永远给出确定的布尔值，不是指针）。
	SandboxEnabled bool `json:"sandbox_enabled"`

	// AutoModeEnabled 是「自动审查」权限档位的开关（默认关闭）。
	AutoModeEnabled bool `json:"auto_mode_enabled"`

	// BashPrefixes 是免审批的 Bash 命令前缀（永远给出确定的列表，不是指针）。
	BashPrefixes []string `json:"bash_prefixes"`

	Locale   string `json:"locale"`
	FontSize int    `json:"font_size"`

	ProxyURL string `json:"proxy_url"`

	// NpmMirror 永远给出确定的取值（永远不是指针）：默认阿里云镜像，
	// 空串表示显式选择「不注入」。
	NpmMirror string `json:"npm_mirror"`

	// UsageStatsEnabled 是 token 用量统计的开关。
	UsageStatsEnabled bool `json:"usage_stats_enabled"`

	// TimelineEnabled 是时间线的开关（默认关闭）。
	TimelineEnabled bool `json:"timeline_enabled"`
	// TerminalEnabled 是持久终端的开关（默认关闭）。
	TerminalEnabled bool `json:"terminal_enabled"`
	// TerminalActive 是**实际生效**的持久终端状态：设置开启且内置 MCP 服务未被停用。
	TerminalActive bool `json:"terminal_active"`
	// TimelineActive 是**实际生效**的时间线状态：设置开启且内置 MCP 服务没有被
	// 用户在 MCP 页停用时为真。由网关在返回设置视图时现算；settings 包本身
	// 不认识 MCP 配置。
	TimelineActive bool `json:"timeline_active"`

	// IdleMinutes 是空闲会话的回收阈值（分钟）。
	IdleMinutes int `json:"idle_minutes"`

	// MaxSessions 是常驻会话数上限（宿主自己执行，不是 CLI 环境变量）。
	MaxSessions int `json:"max_sessions"`

	// 子代理的并发上限与递归深度（CLI 环境变量，新会话生效）。
	SubagentMaxConcurrent int `json:"subagent_max_concurrent"`
	SubagentSpawnDepth    int `json:"subagent_spawn_depth"`

	// CleanupPeriodDays 是转录保留期（天，永远给出确定的合法值）。
	CleanupPeriodDays int `json:"cleanup_period_days"`

	// CommitAttribution 是提交 / PR 的署名开关（永远给出确定的布尔值，不是指针）。
	CommitAttribution bool `json:"commit_attribution"`

	// NonessentialTrafficAllowed 是「允许 CLI 非必要流量」的开关（永远给出确定的
	// 布尔值，不是指针）。
	NonessentialTrafficAllowed bool `json:"nonessential_traffic_allowed"`

	SearchBaseURL    string `json:"search_base_url"`
	SearchAPIKeySet  bool   `json:"search_api_key_set"`
	SearchAPIKeyMask string `json:"search_api_key_masked"`
	SearchCount      int    `json:"search_count"`
	// SearchBingMarket 是免费兜底引擎的地区（空=按界面语言自动）。
	SearchBingMarket string `json:"search_bing_market"`

	// TCP 直连访问。密码摘要永不回传，只回「是否已设置」。
	TCPEnabled     bool `json:"tcp_enabled"`
	TCPPort        int  `json:"tcp_port"`
	TCPPasswordSet bool `json:"tcp_password_set"`
	// LoginTTLHours 是 TCP 登录会话的有效期（小时）。
	LoginTTLHours int `json:"login_ttl_hours"`

	// Path 是配置文件路径，方便在 NAS 上备份。
	Path string `json:"path"`
}

// PublicProvider 是提供商的脱敏视图。
type PublicProvider struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	BaseURL      string `json:"base_url"`
	APIKeySet    bool   `json:"api_key_set"`
	APIKeyMasked string `json:"api_key_masked"`
	// Auth 是这把密钥的发法（AuthXAPIKey / AuthBearer）。
	Auth       string               `json:"auth"`
	ModelsPath string               `json:"models_path"`
	Models     []string             `json:"models"`
	ModelMeta  map[string]ModelSpec `json:"model_meta"`
	// SubagentModel 是该提供商给子代理用的模型；空表示不指定。
	SubagentModel string `json:"subagent_model"`
}

// ProviderPatch 是提交上来的提供商（密钥留空表示沿用已保存的）。
type ProviderPatch struct {
	ID         string               `json:"id"`
	Name       string               `json:"name"`
	BaseURL    string               `json:"base_url"`
	APIKey     string               `json:"api_key"`
	Auth       string               `json:"auth"`
	ClearKey   bool                 `json:"clear_key"`
	ModelsPath string               `json:"models_path"`
	Models     []string             `json:"models"`
	ModelMeta  map[string]ModelSpec `json:"model_meta"`
	// SubagentModel 必须是 Models 里的一项；不在其中时按未指定处理。
	//
	// 用指针是为了区分「没带这个字段」与「显式清空」：浏览器缓存里的旧前端包
	// 保存提供商时不会带它，按值类型处理会让一次「只改模型列表」把用户选好的
	// 子代理模型抹掉（与 Auth 空串=沿用旧值是同一类坑）。nil = 沿用，"" = 清除。
	SubagentModel *string `json:"subagent_model"`
}

// Patch 是局部更新请求。Providers 为 nil 表示不改；非 nil 则整体替换。
type Patch struct {
	Providers *[]ProviderPatch `json:"providers"`
	Selected  *Selection       `json:"selected"`
	// ImageGen 是内置生图选中的模型；nil = 不改，空值 = 清除（停用服务）。
	ImageGen *ImageGen `json:"image_gen"`
	// ThinkingTranslation 整体替换思考翻译设置；nil = 不改。
	ThinkingTranslation *ThinkingTranslation `json:"thinking_translation"`
	// PermissionMode 写的是**沙箱开着**那份默认档位；PermissionModeNoSandbox 写
	// 沙箱关着那份。两者各存各的，切开关时不互相覆盖（见 Settings 的注释）。
	PermissionMode            *string `json:"permission_mode"`
	PermissionModeNoSandbox   *string `json:"permission_mode_no_sandbox"`
	AutoCompactWindow         *string `json:"auto_compact_window"`
	DisableUnknownModelWindow *bool   `json:"disable_unknown_model_window"`
	TitleCadence              *string `json:"title_cadence"`
	// SandboxEnabled 是命令沙箱开关；nil = 不改。
	SandboxEnabled *bool `json:"sandbox_enabled"`
	// AutoModeEnabled 是「自动审查」权限档位的开关；nil = 不改。
	AutoModeEnabled *bool `json:"auto_mode_enabled"`
	// BashPrefixes 是免审批的 Bash 命令前缀；nil = 不改（空切片 = 清空）。
	BashPrefixes *[]string `json:"bash_prefixes"`
	Locale       *string   `json:"locale"`
	FontSize     *int      `json:"font_size"`
	ProxyURL     *string   `json:"proxy_url"`
	// NpmMirror 是注入 claude 子进程的 npm 镜像源；nil = 不改（空串 = 不注入）。
	NpmMirror *string `json:"npm_mirror"`
	// UsageStatsEnabled 是用量统计开关；nil = 不改。
	UsageStatsEnabled *bool `json:"usage_stats_enabled"`
	// TimelineEnabled 是时间线开关；nil = 不改（定时报告随它一起启用）。
	TimelineEnabled *bool `json:"timeline_enabled"`
	// TerminalEnabled 是持久终端开关；nil = 不改。
	TerminalEnabled       *bool `json:"terminal_enabled"`
	IdleMinutes           *int  `json:"idle_minutes"`
	MaxSessions           *int  `json:"max_sessions"`
	SubagentMaxConcurrent *int  `json:"subagent_max_concurrent"`
	SubagentSpawnDepth    *int  `json:"subagent_spawn_depth"`
	// CleanupPeriodDays 是转录保留期（天）；nil = 不改。
	CleanupPeriodDays *int `json:"cleanup_period_days"`
	// CommitAttribution 是提交 / PR 的署名开关；nil = 不改。
	CommitAttribution *bool `json:"commit_attribution"`
	// NonessentialTrafficAllowed 是「允许 CLI 非必要流量」的开关；nil = 不改。
	NonessentialTrafficAllowed *bool `json:"nonessential_traffic_allowed"`

	TCPEnabled  *bool   `json:"tcp_enabled"`
	TCPPort     *int    `json:"tcp_port"`
	TCPPassword *string `json:"tcp_password"`
	// LoginTTLHours 空表示不改。
	LoginTTLHours *int `json:"login_ttl_hours"`

	SearchBaseURL  *string `json:"search_base_url"`
	SearchAPIKey   *string `json:"search_api_key"`
	SearchClearKey *bool   `json:"search_clear_key"`
	SearchCount    *int    `json:"search_count"`
	// SearchBingMarket 空串是合法值（「按界面语言自动」），所以这里是**指针**：
	// nil 表示「这次不改」，空串表示「改回自动」。与密钥的空串语义不同——
	// 密钥的空串是「沿用旧值」，因为它有「已保存」这个状态要保护。
	SearchBingMarket *string `json:"search_bing_market"`
}

// Store 是带锁的内存态 + 磁盘持久化。
type Store struct {
	mu   sync.RWMutex
	path string
	cur  Settings
	// writeMu 串行化「合并 → 写盘 → 提交」这一段，保证并发 Apply 不互相覆盖。
	// mu 只在合并与提交时短暂持有：写盘（CreateTemp/Write/Sync/Rename）不能占着
	// 读锁，否则拉模型列表、读设置这些路径会被一次 fsync 挡住。
	writeMu sync.Mutex
}

// Open 读取配置文件；文件不存在时返回空配置（不是错误）。
func Open(path string) (*Store, error) {
	s := &Store{path: path}
	b, err := os.ReadFile(path)
	switch {
	case err == nil:
		if err := json.Unmarshal(b, &s.cur); err != nil {
			return nil, fmt.Errorf("settings: 解析 %s: %w", path, err)
		}
		migrateLegacy(&s.cur)
		migrateProviders(&s.cur)
		migratePermissionModes(&s.cur)
	case errors.Is(err, os.ErrNotExist):
		// 首次启动，保持空 provider；界面偏好仍要给默认值
	default:
		return nil, fmt.Errorf("settings: 读取 %s: %w", path, err)
	}
	normalizePreferences(&s.cur)
	return s, nil
}

// retireSearchEnabled 收掉已废弃的 `search_enabled` 开关。
//
// 现在「启用内置搜索」就是「填了搜索密钥」，没有第二个维度。老配置里那个布尔有两种
// 残留，各自的意思不一样：
//   - `true`：本来就在用 → 有密钥即启用，什么都不用做；
//   - `false` 且填着密钥：用户明确关掉过（比如嫌按次计费）。合并成「有密钥即启用」
//     会把它**悄悄打开并开始花钱**，所以这里清空密钥——语义保持「没启用」，代价是
//     用户想再开时得重新填一次。
//
// 残键只在内存态里清掉；文件里的那一行要等下一次 Apply 落盘才消失（Open 自己不写盘）。
// 这没关系：迁移是幂等的，重启多少次都得到同一个结果。
func retireSearchEnabled(v *Settings) {
	flag := v.LegacySearchEnabled
	v.LegacySearchEnabled = nil
	if flag != nil && !*flag {
		v.SearchAPIKey = ""
	}
}

// normalizePreferences 给老配置补上界面偏好默认值。
func normalizePreferences(v *Settings) {
	v.ThinkingTranslation = NormalizeThinkingTranslation(v.ThinkingTranslation)
	if !ValidTitleCadence(v.TitleCadence) {
		v.TitleCadence = DefaultTitleCadence
	}
	// auto 不能作为默认权限：老配置或手改配置文件里留下的值按未设置处理。
	if strings.TrimSpace(v.PermissionMode) == AutoPermissionMode {
		v.PermissionMode = ""
	}
	if strings.TrimSpace(v.PermissionModeNoSandbox) == AutoPermissionMode {
		v.PermissionModeNoSandbox = ""
	}
	if !containsString(SupportedLocales, v.Locale) {
		v.Locale = DefaultLocale
	}
	if v.FontSize < MinFontSize || v.FontSize > MaxFontSize {
		v.FontSize = DefaultFontSize
	}
	// 空闲回收：0 是「老配置里没这个字段」，补默认值；越界的写下不进去
	// （Apply 会挡），但配置文件被手改过也要能起来。
	if v.IdleMinutes == 0 {
		v.IdleMinutes = DefaultIdleMinutes
	}
	if !ValidIdleMinutes(v.IdleMinutes) {
		v.IdleMinutes = DefaultIdleMinutes
	}
	// 常驻会话数：同样是「0 = 老配置没这个字段」。越界值（手改配置文件写 0 或 99）
	// 回落默认值——0 会让一个会话都起不来，那是最难排查的静默故障。
	if v.MaxSessions == 0 {
		v.MaxSessions = DefaultMaxSessions
	}
	if !ValidMaxSessions(v.MaxSessions) {
		v.MaxSessions = DefaultMaxSessions
	}
	// 子代理规模：同样是「0 = 老配置没这个字段」。越界值（手改配置文件写 999）
	// 回落默认值——注入 0 会让 CLI 一个子代理都派不出来，那是另一种静默故障。
	if v.SubagentMaxConcurrent == 0 {
		v.SubagentMaxConcurrent = DefaultSubagentMaxConcurrent
	}
	if !ValidSubagentMaxConcurrent(v.SubagentMaxConcurrent) {
		v.SubagentMaxConcurrent = DefaultSubagentMaxConcurrent
	}
	if v.SubagentSpawnDepth == 0 {
		v.SubagentSpawnDepth = DefaultSubagentSpawnDepth
	}
	if !ValidSubagentSpawnDepth(v.SubagentSpawnDepth) {
		v.SubagentSpawnDepth = DefaultSubagentSpawnDepth
	}
	// 转录保留期：同样「0 = 老配置没这个字段」。越界（含负值）回落默认值——
	// 0 传给 CLI 会让它直接拒绝启动（Number must be greater than 0），
	// 那是「所有会话都起不来」的静默故障。
	if v.CleanupPeriodDays == 0 {
		v.CleanupPeriodDays = DefaultCleanupPeriodDays
	}
	if !ValidCleanupPeriodDays(v.CleanupPeriodDays) {
		v.CleanupPeriodDays = DefaultCleanupPeriodDays
	}
	// Bash 前缀豁免：与 sandbox_enabled 同一条规矩——**nil 表示「老配置没这个字段」**，
	// 读取口折成 DefaultBashPrefixes，这里**不写回**。写回的话「用户清空了列表」
	// 与「从没设置过」就分不开了，下次启动又会把默认值塞回去。
	//
	// 但手改配置文件留下的脏值要在这里清掉：带括号/冒号的前缀会拼出畸形规则
	// （`Bash(a(b:*))`），而 CLI 对畸形规则是**静默忽略**——用户会以为豁免生效了。
	// 清洗失败就整份回落默认值，比让一批规则半死不活好。
	if v.BashPrefixes != nil {
		clean, err := NormalizeBashPrefixes(*v.BashPrefixes)
		if err != nil {
			clean = copyStrings(DefaultBashPrefixes)
		}
		v.BashPrefixes = &clean
	}
	// 手改配置可能留下已经不在列表里的子代理模型：Public 与 Env 都会照着用，
	// CLI 会拿一个这个端点上不存在的模型去派子代理。Open 时清掉，界面才自洽。
	for i := range v.Providers {
		p := &v.Providers[i]
		p.SubagentModel = strings.TrimSpace(p.SubagentModel)
		if p.SubagentModel != "" && !containsString(p.Models, p.SubagentModel) {
			p.SubagentModel = ""
		}
	}
	// 生图模型同理：提供商/模型被删掉之后留下悬空引用，MCP 子进程只会报找不到。
	v.ImageGen = normalizeImageGen(*v, v.ImageGen)
	// 搜索：老配置里没有这两个字段，补默认值而不是留空
	// （空基地址会让「测试连接」直接报错，用户也看不出该填什么）。
	if strings.TrimSpace(v.SearchBaseURL) == "" {
		v.SearchBaseURL = DefaultSearchBaseURL
	}
	if v.SearchCount < SearchMinCount || v.SearchCount > SearchMaxCount {
		v.SearchCount = DefaultSearchCount
	}
	// 手改配置留下的未知 market 清成「自动」：它会被拼进给 Bing 的 mkt 参数，
	// 一个拼错的值（`zh-CN,zh` 之类）会让免费引擎稳定返回 0 条。
	if !containsString(SupportedSearchMarkets, v.SearchBingMarket) {
		v.SearchBingMarket = ""
	}
	retireSearchEnabled(v)
	if v.ProxyURL != "" {
		// 校验不过一律丢弃：手改配置留下的 `socks5://…` 会让 claude 每一轮都报
		// `UnsupportedProxyProtocol`（见 NormalizeProxyURL），比直连更糟。
		proxy, err := NormalizeProxyURL(v.ProxyURL)
		if err != nil {
			v.ProxyURL = ""
		} else {
			v.ProxyURL = proxy
		}
	}
	// npm 镜像源：与 BashPrefixes 同一条规矩——**nil 表示「老配置没这个字段」**，
	// 读取口（NpmMirrorValue）折成默认镜像，这里**不写回**：写回的话「用户显式选了
	// 默认镜像」与「从没设置过」就分不开了。
	//
	// 手改配置留下的脏值（`file:` 协议、空主机）清成 nil，回落默认镜像：
	// 它会被注入每个 claude 子进程，一条坏地址就是每次 npm 调用都失败。
	if v.NpmMirror != nil {
		if mirror, err := NormalizeNpmMirror(*v.NpmMirror); err != nil {
			v.NpmMirror = nil
		} else {
			v.NpmMirror = &mirror
		}
	}
	// TCP 访问：端口补默认 3141。「开启但没有密码摘要」是坏配置
	// （会把所有人永远挡在登录页），一律回落成关闭。
	if !ValidTCPPort(v.TCPPort) {
		v.TCPPort = DefaultTCPPort
	}
	// 登录有效期：0 是「老配置里没这个字段」，补默认值（老版本硬编码 7 天，
	// 那个值不在可设范围里，手改配置留下 168 也回落成默认）。
	if v.LoginTTLHours == 0 {
		v.LoginTTLHours = DefaultLoginTTLHours
	}
	if !ValidLoginTTLHours(v.LoginTTLHours) {
		v.LoginTTLHours = DefaultLoginTTLHours
	}
	if v.TCPPasswordHash == "" {
		v.TCPEnabled = false
	}
}

// NormalizeProxyURL 校验并归一化代理地址；空串表示直连。
//
// **只接受 http/https**。claude 二进制是 Bun 打包的，它的 fetch 只认 HTTP 代理：
// 拿到 `socks5://` 时既不握手也不直连，而是把整个请求判成
// `API Error: Unable to connect to API (UnsupportedProxyProtocol)`，会话一个字都跑不出来。
// 所以 SOCKS 在这里就挡掉，让用户去填代理客户端提供的 HTTP 端口——那个端口同样能出去。
func NormalizeProxyURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", nil
	}
	u, err := neturl.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("settings: 代理地址无法解析: %w", err)
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
	case "socks5", "socks5h", "socks", "socks4", "socks4a":
		return "", fmt.Errorf("settings: 不支持 SOCKS 代理（%q）：claude 只认 HTTP 代理，"+
			"请改用代理客户端提供的 HTTP 端口，例如 http://127.0.0.1:7890", u.Scheme)
	default:
		return "", fmt.Errorf("settings: 不支持的代理协议 %q（支持 http/https）", u.Scheme)
	}
	if u.Host == "" {
		return "", errors.New("settings: 代理地址缺少主机")
	}
	return raw, nil
}

// Path 返回配置文件路径。
func (s *Store) Path() string { return s.path }

// Get 返回当前配置的副本。
func (s *Store) Get() Settings {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return cloneSettings(s.cur)
}

func cloneSettings(v Settings) Settings {
	out := v
	out.Providers = make([]Provider, len(v.Providers))
	for i, p := range v.Providers {
		out.Providers[i] = p.Clone()
	}
	// 指针里的切片也要复制：调用方可能对它排序或 append，直接共享底层数组
	// 会把设置里的值改掉（`rules()` 那类读取口在会话启动时反复调用）。
	if v.BashPrefixes != nil {
		prefixes := copyStrings(*v.BashPrefixes)
		out.BashPrefixes = &prefixes
	}
	// 镜像源也一样：指针指向的那份字符串不能与 store 里的共享。
	if v.NpmMirror != nil {
		mirror := *v.NpmMirror
		out.NpmMirror = &mirror
	}
	return out
}

// TCPAccess 返回「端口访问是否开启」与访问密码摘要。
//
// 单独给一个不做深拷贝的读取口：鉴权在每个 HTTP 请求与 WS 握手上都要查，
// 走 Get() 会顺带复制整份提供商/模型配置，纯属浪费。
func (s *Store) TCPAccess() (enabled bool, passwordHash string) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.cur.TCPEnabled, s.cur.TCPPasswordHash
}

// LoginTTL 返回当前登录会话的有效期。
//
// 鉴权守卫在签发与校验会话时都现读它（同样不做深拷贝），所以设置页改完
// 对已经登录的设备也立刻生效。越界值在 Open/Apply 已经挡过，这里再夹一次
// 是为了防手改的配置文件：0 会让令牌一签发就过期。
func (s *Store) LoginTTL() time.Duration {
	s.mu.RLock()
	hours := s.cur.LoginTTLHours
	s.mu.RUnlock()
	if !ValidLoginTTLHours(hours) {
		hours = DefaultLoginTTLHours
	}
	return time.Duration(hours) * time.Hour
}

// IdleMinutes 返回当前的空闲会话回收阈值（分钟），永远落在合法区间内。
//
// 与其他读取口同理不做深拷贝：manager 每分钟的回收扫描都要读一次。
// 越界值在 Open/Apply 就已经被挡掉了，这里再夹一次是为了防手改的配置文件。
func (s *Store) IdleMinutes() int {
	s.mu.RLock()
	n := s.cur.IdleMinutes
	s.mu.RUnlock()
	if !ValidIdleMinutes(n) {
		return DefaultIdleMinutes
	}
	return n
}

// SandboxEnabled 返回命令沙箱是否开启。
//
// 与 IdleMinutes 同一条规矩：nil（老配置没这个字段）按默认值处理，越界值不可能
// 出现（它是 bool），所以这里只需要一层 nil 判断。
func (s *Store) SandboxEnabled() bool {
	s.mu.RLock()
	v := s.cur.SandboxEnabled
	s.mu.RUnlock()
	return SandboxEnabledValue(v)
}

// SandboxEnabledValue 把指针形态的开关折成确定的布尔值（nil = 默认开启）。
func SandboxEnabledValue(v *bool) bool {
	if v == nil {
		return DefaultSandboxEnabled
	}
	return *v
}

// BashPrefixes 返回免审批的 Bash 命令前缀（永远非 nil）。
//
// 与其他读取口同一条规矩不做深拷贝：manager 每次新建会话都要读一次。
// nil（老配置没这个字段）折成 DefaultBashPrefixes 的副本——直接把 DefaultBashPrefixes
// 交出去，调用方 append 就会写进那个包级变量，所有会话跟着变。
func (s *Store) BashPrefixes() []string {
	s.mu.RLock()
	v := s.cur.BashPrefixes
	s.mu.RUnlock()
	if v == nil {
		return copyStrings(DefaultBashPrefixes)
	}
	return copyStrings(*v)
}

// BashPrefixesValue 把指针形态的前缀列表折成确定的列表（nil = 默认值）。
func BashPrefixesValue(v *[]string) []string {
	if v == nil {
		return copyStrings(DefaultBashPrefixes)
	}
	return copyStrings(*v)
}

// copyStrings 复制一份，且**保证非 nil**。
//
// `append([]string(nil), 空...)` 返回 nil，JSON 会序列化成 `null`——前端对
// `bash_prefixes.map(...)` 会直接抛 TypeError 整页白屏。这与 Public() 里
// 「models 必须是非 nil 空切片」是同一条坑。
func copyStrings(in []string) []string {
	out := make([]string, len(in))
	copy(out, in)
	return out
}

// MaxSessions 返回当前允许的常驻会话数，永远落在合法区间内。
//
// 与 IdleMinutes 同理不做深拷贝：manager 每次新建会话都要读一次。
// Open/Apply 已经挡过，这里再夹一次是为了防手改的配置文件。
func (s *Store) MaxSessions() int {
	s.mu.RLock()
	n := s.cur.MaxSessions
	s.mu.RUnlock()
	if !ValidMaxSessions(n) {
		return DefaultMaxSessions
	}
	return n
}

// SubagentMaxConcurrentValue 返回注入 CLI 的并发子代理上限。
//
// 与 IdleMinutes 同理：Open/Apply 已经挡过，这里再夹一次是为了防手改的配置文件。
// 返回 0 不行——CLI 只接受正整数，0 会让所有子代理派生都失败。
func (v Settings) SubagentMaxConcurrentValue() int {
	if !ValidSubagentMaxConcurrent(v.SubagentMaxConcurrent) {
		return DefaultSubagentMaxConcurrent
	}
	return v.SubagentMaxConcurrent
}

// SubagentSpawnDepthValue 返回注入 CLI 的子代理递归深度（1 = 关闭嵌套）。
func (v Settings) SubagentSpawnDepthValue() int {
	if !ValidSubagentSpawnDepth(v.SubagentSpawnDepth) {
		return DefaultSubagentSpawnDepth
	}
	return v.SubagentSpawnDepth
}

// CleanupPeriodDays 返回当前的转录保留期（天），永远落在合法区间内。
//
// 与 IdleMinutes 同理不做深拷贝：manager 每次新建会话都要读一次。
// Open/Apply 已经挡过，这里再夹一次是为了防手改的配置文件。
func (s *Store) CleanupPeriodDays() int {
	s.mu.RLock()
	n := s.cur.CleanupPeriodDays
	s.mu.RUnlock()
	if !ValidCleanupPeriodDays(n) {
		return DefaultCleanupPeriodDays
	}
	return n
}

// CleanupPeriodDaysValue 返回转录保留期；手改配置留下的非法值回落默认档。
func (v Settings) CleanupPeriodDaysValue() int {
	if !ValidCleanupPeriodDays(v.CleanupPeriodDays) {
		return DefaultCleanupPeriodDays
	}
	return v.CleanupPeriodDays
}

// CommitAttribution 返回提交 / PR 的署名开关（nil = 老配置，按默认关闭处理）。
//
// 与沙箱那条同一条规矩：读取口折成确定的布尔值，调用方不必各自判 nil。
func (s *Store) CommitAttribution() bool {
	s.mu.RLock()
	v := s.cur.CommitAttribution
	s.mu.RUnlock()
	return AttributionEnabled(v)
}

// CommitAttributionValue 是 Public 用的版本（Settings 上直接取值，不加锁）。
func (v Settings) CommitAttributionValue() bool {
	return AttributionEnabled(v.CommitAttribution)
}

// AttributionEnabled 把指针形态的署名开关折成确定的布尔值（nil = 默认关闭）。
func AttributionEnabled(v *bool) bool {
	if v == nil {
		return DefaultCommitAttribution
	}
	return *v
}

// NonessentialTrafficAllowedValue 返回「允许 CLI 非必要流量」开关的当前值。
// 普通 bool，没有指针形态需要折叠。
func (v Settings) NonessentialTrafficAllowedValue() bool {
	return v.NonessentialTrafficAllowed
}

// TitleCadenceValue 返回标题生成节奏；手改配置留下的非法值回落默认档。
func (v Settings) TitleCadenceValue() string {
	if !ValidTitleCadence(v.TitleCadence) {
		return DefaultTitleCadence
	}
	return v.TitleCadence
}

// Provider 按 id 查找提供商。
func (v Settings) Provider(id string) (Provider, bool) {
	for _, p := range v.Providers {
		if p.ID == id {
			return p, true
		}
	}
	return Provider{}, false
}

// Active 返回当前选中的提供商与模型 ID；未选中或提供商不存在时 ok=false。
func (v Settings) Active() (Provider, string, bool) {
	p, model, _, ok := v.ActiveModel()
	return p, model, ok
}

// ActiveModel 返回当前选中的提供商、模型 ID 与元数据。
// 模型被从列表移除时仍视为有效（模型 ID 可以直接发），元数据用空默认值。
func (v Settings) ActiveModel() (Provider, string, ModelSpec, bool) {
	if v.Selected.Provider == "" || v.Selected.Model == "" {
		return Provider{}, "", ModelSpec{}, false
	}
	p, ok := v.Provider(v.Selected.Provider)
	if !ok {
		return Provider{}, "", ModelSpec{}, false
	}
	spec := p.ModelMeta[v.Selected.Model].Clone()
	if spec.Name == "" {
		spec.Name = v.Selected.Model
	}
	return p, v.Selected.Model, spec, true
}

// ImageGenModel 返回内置生图选中的提供商与模型；未配置或引用已失效时 ok=false。
func (v Settings) ImageGenModel() (Provider, string, bool) {
	if v.ImageGen.Provider == "" || v.ImageGen.Model == "" {
		return Provider{}, "", false
	}
	p, ok := v.Provider(v.ImageGen.Provider)
	if !ok {
		return Provider{}, "", false
	}
	if !containsString(p.Models, v.ImageGen.Model) {
		return Provider{}, "", false
	}
	return p, v.ImageGen.Model, true
}

// WithSelection 返回把「选中模型」换成指定一份的设置副本，后续 Env() /
// DefaultEffort() 都按它算。
//
// 它只给「按某条对话自己的提供商 / 模型 / 推理强度起进程」用：全局的 Selected
// 是**新建会话的默认值**，不能拿来重开已有对话——那会让用户在新对话里换的模型
// 悄悄改掉列表里每一条对话（踩过：列表里所有对话的模型都跟着换了）。
//
// provider 为空、模型为空或提供商已不存在时返回原值（调用方自己决定回落）。
// effort 的空串是**有效值**（默认档），这里照原样写进去，不能再从全局那份补。
func (v Settings) WithSelection(provider, model, effort string) Settings {
	if provider == "" || model == "" {
		return v
	}
	if _, ok := v.Provider(provider); !ok {
		return v
	}
	next := v
	next.Selected = Selection{Provider: provider, Model: model, Effort: effort}
	return next
}

// DefaultEffort 返回新建会话应使用的推理强度。
//
// 空串 = 默认档：不传 `--effort`，由 API 自己决定推理等级（与 DSH 的 Default 一致），
// 也是没有任何显式选择时的取值。模型未声明推理等级时同样是空串（没有档位可选）。
func (v Settings) DefaultEffort() string {
	_, _, spec, ok := v.ActiveModel()
	if !ok || len(spec.ReasoningEfforts) == 0 {
		return ""
	}
	if containsString(spec.ReasoningEfforts, v.Selected.Effort) {
		return v.Selected.Effort
	}
	return ""
}

// Env 返回注入 claude 子进程的环境变量。
//
// 关键点：把选中模型写进 ANTHROPIC_MODEL，CLI 因此「固定使用默认模型」；
// 选中提供商的地址与密钥决定请求打到哪。
func (v Settings) Env() []string {
	var out []string
	p, model, ok := v.Active()
	if ok {
		// 用 ChatBaseURL 而不是原始 base：OpenAI/Gemini 协议的地址带 /v1，
		// 直接喂给 CLI 会拼成 /v1/v1/messages。
		if base := p.ChatBaseURL(); base != "" {
			out = append(out, "ANTHROPIC_BASE_URL="+base)
		}
		// 对话始终走 Anthropic Messages，密钥放进哪个环境变量由认证方式决定：
		// CLI 只认这两个变量，各自绑一个请求头（x-api-key / Authorization）。
		//
		// **只注入二选一的那一个**（见 backend/AGENTS.md 5.1：AUTH_TOKEN 压过
		// API_KEY，两个都写会让认证头变成不确定的那一个）。
		//
		// 「用户配了自建端点、故意不填密钥」这一档不在这里处理：那时一个都不写，
		// 但继承来的宿主机 `ANTHROPIC_API_KEY` 会被 `process.CleanEnv` 剔除掉
		// （见 strippedEnvKeys）——否则官方 key 会被发给那个第三方端点。
		if p.APIKey != "" {
			if NormalizeAuth(p.Auth) == AuthBearer {
				out = append(out, "ANTHROPIC_AUTH_TOKEN="+p.APIKey)
			} else {
				out = append(out, "ANTHROPIC_API_KEY="+p.APIKey)
			}
		}
		out = append(out, "ANTHROPIC_MODEL="+model)
		// 子代理模型：只对「没有在定义里写死 model」的子代理生效。
		// 解析优先级（CLI v2.1.251 起）是 调用参数 > 定义里的 model > 本变量 >
		// 主对话模型，所以它是默认值而不是强制值；要强制得再加
		// CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1，那会连用户定义里的 model 一起盖掉。
		// 内置 Explore / Plan 也不受它影响，fork 永远用父对话的模型。
		if sub := strings.TrimSpace(p.SubagentModel); sub != "" {
			out = append(out, "CLAUDE_CODE_SUBAGENT_MODEL="+sub)
		}
		// 关掉 CLI 内置的模型别名解析，避免它把网关模型名当成内置别名处理。
		out = append(out, "ANTHROPIC_DEFAULT_OPUS_MODEL="+model)
		out = append(out, "ANTHROPIC_DEFAULT_SONNET_MODEL="+model)
		out = append(out, "ANTHROPIC_DEFAULT_HAIKU_MODEL="+model)
	}
	// 模型声明的上下文窗口要告诉 CLI：对不认识的模型，CLI 会按内置的保守
	// 窗口（200K）处理，并提示 set CLAUDE_CODE_MAX_CONTEXT_TOKENS to its real
	// window。压缩窗口是另一个独立的全局设置，两者可以同时存在。
	_, _, spec, modelOK := v.ActiveModel()
	if modelOK && spec.ContextWindow > 0 {
		out = append(out, "CLAUDE_CODE_MAX_CONTEXT_TOKENS="+strconv.Itoa(spec.ContextWindow))
	}
	if v.AutoCompactWindow != "" {
		out = append(out, "CLAUDE_CODE_AUTO_COMPACT_WINDOW="+v.AutoCompactWindow)
	}
	if modelOK && spec.MaxOutputTokens > 0 {
		out = append(out, "CLAUDE_CODE_MAX_OUTPUT_TOKENS="+strconv.Itoa(spec.MaxOutputTokens))
	}
	// 交互式会话要快速失败：CLI 默认对 429/529 重试 10 次（约 2.5 分钟），
	// 额度/频率限制不会在几秒内恢复，等待只会让用户以为卡死。
	// 保留 2 次重试应对瞬时抖动，同时给单次等待封顶 5 秒。
	out = append(out,
		"CLAUDE_CODE_MAX_RETRIES=2",
		"CLAUDE_CODE_OVERLOADED_RETRY_MAX_WAIT_MS=5000",
		"CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES=0",
	)
	// 上游「一个字节都不回」的判定阈值（默认 5 分钟，实测 2.1.329）。
	//
	// 必须用 CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS，**不是** CLAUDE_STREAM_IDLE_TIMEOUT_MS：
	// 后者的取值会被 `Math.max(v, 300000)` 抬到 5 分钟下限，设成 60s 反而把它从
	// 「firstParty 默认 180s」改成「5 分钟」，越设越慢（实测）。
	// 前者直接生效：实测设 20000 时 20s 就报 `stream idle: no bytes for 20000ms`。
	//
	// 本项目的典型上游是自建中转：它把响应攒完才下发、或者冷启动慢的时候，
	// 5 分钟才判失败会让人以为会话卡死（用户侧唯一能看到的反馈只有计时器在走）。
	// 60 秒覆盖得住正常的中转首包延迟，也不再让人干等五分钟。
	out = append(out, "CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS=60000")
	if v.DisableUnknownModelWindow {
		out = append(out, "CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT=1")
	}
	// 模型回退一律关掉。CLI 会在好几条路径上悄悄把请求换到另一个模型上：
	// 可用性回退链（主模型不可达时换 tier 默认值）、积分 consent gate 的替换、
	// 以及**拒答回退**（换个模型绕过 stop_reason=refusal）。ccweb 的模型由设置页
	// 显式选择，界面上「当前模型」必须就是真实在跑的那个——真要换就让用户自己改。
	//
	// 这和「所有 ANTHROPIC_DEFAULT_* 都指向同一个模型」是两件事：后者只是让回退
	// 链恰好被过滤空（CLI 不允许回退到模型自身），一旦用户配了第二个模型就会
	// 重新长出回退。这个变量是承诺，不是巧合。
	//
	// 旧版本不认它，忽略即可。副作用只有一个：上下文压缩本来会换模型生成摘要，
	// 现在压缩失败会明确报「model substitution is disabled」，而不是静默换模型。
	out = append(out, "CLAUDE_CODE_NO_MODEL_FALLBACK=1")
	// 「非必要流量」默认拦截：注入 DISABLE_NONESSENTIAL_TRAFFIC，CLI 关掉除模型
	// 请求外的全部联网（自动更新、遥测、官方插件目录 CDN 下载、文件上传等）。
	// 用户在「设置 → CLI」显式「允许」后才不注入。代价与收益见
	// DefaultNonessentialTrafficAllowed 的注释。
	if !v.NonessentialTrafficAllowedValue() {
		out = append(out, "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1")
	}
	// 子代理规模：两个变量分别管「同时跑几个」与「能嵌套几层」。
	// 永远显式注入，不依赖 CLI 的原生默认（20 并发 / 3 层）——那个默认值随版本
	// 漂移过（2.1.172–2.1.216 是 5 层且不可改，2.1.217–2.1.218 是 1 层），
	// 界面上写着 10 就必须真的是 10。旧版本不认这两个变量，忽略即可。
	out = append(out,
		"CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS="+strconv.Itoa(v.SubagentMaxConcurrentValue()),
		"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH="+strconv.Itoa(v.SubagentSpawnDepthValue()),
	)
	if proxy := strings.TrimSpace(v.ProxyURL); proxy != "" {
		// 大小写都写：Node / curl / 各家 CLI 读的变量名不完全一致。
		// 只写 HTTP 代理相关的那几个——设置层已经把 SOCKS 挡在门外（见
		// NormalizeProxyURL），留一份 SOCKS_PROXY 只会让人以为这里支持 SOCKS。
		for _, key := range []string{
			"HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY",
			"https_proxy", "http_proxy", "all_proxy",
		} {
			out = append(out, key+"="+proxy)
		}
		// 本地中继（ANTHROPIC_BASE_URL=127.0.0.1）不能绕到外部代理。
		out = append(out, "NO_PROXY=localhost,127.0.0.1,::1")
		out = append(out, "no_proxy=localhost,127.0.0.1,::1")
		// Node 内置 fetch 默认不读 *_PROXY，要显式打开。
		out = append(out, "NODE_USE_ENV_PROXY=1")
	}
	// npm 镜像源：让 claude 子进程里的 npm / npx 走国内镜像。
	//
	// 注入的是 `npm_config_registry`（npm 认的环境变量名，大小写不敏感，pnpm 与
	// 老版 yarn 也读它）。**空串一个变量都不写**：那是用户显式选了「跟随 npm
	// 自己的配置」，这时不该把继承来的同名变量也剔掉——宿主机上配的私有 registry
	// 正是他要的那一个。
	//
	// 只在进程启动时生效（与代理同理），改完要重开会话。
	//
	// 大小写都写：环境变量名在 Linux 上区分大小写，而不同 npm 版本见过两种写法。
	// 不注入时**一个变量都不碰**（上面的 if 就是那个分支），宿主机或 `.npmrc`
	// 里配好的源照旧生效——那正是「不注入」这一档的语义。
	if mirror := v.NpmMirrorValue(); mirror != "" {
		out = append(out, "npm_config_registry="+mirror, "NPM_CONFIG_REGISTRY="+mirror)
	}
	return out
}

// DefaultModel 返回当前选中模型（空表示未选，CLI 用自己的默认）。
func (v Settings) DefaultModel() string {
	_, model, ok := v.Active()
	if !ok {
		return ""
	}
	return model
}

// Public 返回脱敏视图。
func (s *Store) Public() Public {
	cur := s.Get()
	pub := Public{
		Providers:           make([]PublicProvider, 0, len(cur.Providers)),
		Selected:            cur.Selected,
		ImageGen:            cur.ImageGen,
		ThinkingTranslation: cur.ThinkingTranslationValue(),
		// 两份槽位各给出确定的值（存过的优先，否则那一套的内置默认）。前端按
		// `sandbox_enabled` 取一份显示，所以「从没设过」在这里就已经落到具体档位上了。
		PermissionMode:             cur.DefaultPermissionModeFor(true),
		PermissionModeNoSandbox:    cur.DefaultPermissionModeFor(false),
		SandboxEnabled:             SandboxEnabledValue(cur.SandboxEnabled),
		AutoModeEnabled:            cur.AutoModeEnabled,
		BashPrefixes:               BashPrefixesValue(cur.BashPrefixes),
		AutoCompactWindow:          cur.AutoCompactWindow,
		DisableUnknownModelWindow:  cur.DisableUnknownModelWindow,
		TitleCadence:               cur.TitleCadenceValue(),
		Locale:                     cur.Locale,
		FontSize:                   cur.FontSize,
		ProxyURL:                   cur.ProxyURL,
		NpmMirror:                  cur.NpmMirrorValue(),
		UsageStatsEnabled:          cur.UsageStatsEnabled,
		TimelineEnabled:            cur.TimelineEnabled,
		TerminalEnabled:            cur.TerminalEnabled,
		IdleMinutes:                cur.IdleMinutes,
		MaxSessions:                cur.MaxSessions,
		SubagentMaxConcurrent:      cur.SubagentMaxConcurrent,
		SubagentSpawnDepth:         cur.SubagentSpawnDepth,
		CleanupPeriodDays:          cur.CleanupPeriodDaysValue(),
		CommitAttribution:          cur.CommitAttributionValue(),
		NonessentialTrafficAllowed: cur.NonessentialTrafficAllowedValue(),
		TCPEnabled:                 cur.TCPEnabled,
		TCPPort:                    cur.TCPPort,
		TCPPasswordSet:             cur.TCPPasswordHash != "",
		LoginTTLHours:              cur.LoginTTLHours,
		SearchBaseURL:              cur.SearchBaseURL,
		SearchAPIKeySet:            cur.SearchAPIKey != "",
		SearchAPIKeyMask:           Mask(cur.SearchAPIKey),
		SearchCount:                cur.SearchCount,
		SearchBingMarket:           cur.SearchBingMarket,
		Path:                       s.path,
	}
	for _, p := range cur.Providers {
		// 注意：append([]string(nil), 空切片...) 返回 nil，JSON 会序列化成 null，
		// 前端 p.models.map 会直接抛 TypeError 导致整页白屏。这里必须用非 nil 空切片。
		models := make([]string, 0, len(p.Models))
		models = append(models, p.Models...)
		meta := make(map[string]ModelSpec, len(p.ModelMeta))
		for k, v := range p.ModelMeta {
			meta[k] = v.Clone()
		}
		pub.Providers = append(pub.Providers, PublicProvider{
			ID:            p.ID,
			Name:          p.Name,
			BaseURL:       p.BaseURL,
			APIKeySet:     p.APIKey != "",
			APIKeyMasked:  Mask(p.APIKey),
			Auth:          NormalizeAuth(p.Auth),
			ModelsPath:    p.ModelsPath,
			Models:        models,
			ModelMeta:     meta,
			SubagentModel: p.SubagentModel,
		})
	}
	return pub
}

// Apply 合并补丁、写盘并更新内存态。
func (s *Store) Apply(p Patch) (Public, error) {
	// 密码摘要在锁外算：PBKDF2 要几十毫秒，不能占着设置锁把读路径（含鉴权）
	// 一起堵住。补丁本身是不可变入参，先算好再进锁合并。
	var newHash string
	if p.TCPPassword != nil && *p.TCPPassword != "" {
		hash, err := authz.HashPassword(*p.TCPPassword)
		if err != nil {
			return Public{}, fmt.Errorf("settings: %w", err)
		}
		newHash = hash
	}

	s.writeMu.Lock()
	defer s.writeMu.Unlock()

	s.mu.Lock()
	next := cloneSettings(s.cur)

	if p.Providers != nil {
		merged, err := mergeProviders(s.cur.Providers, *p.Providers)
		if err != nil {
			s.mu.Unlock()
			return Public{}, err
		}
		next.Providers = merged
	}
	if p.Selected != nil {
		next.Selected = *p.Selected
	}
	if p.ImageGen != nil {
		sel := ImageGen{
			Provider: strings.TrimSpace(p.ImageGen.Provider),
			Model:    strings.TrimSpace(p.ImageGen.Model),
		}
		if sel.Provider == "" || sel.Model == "" {
			next.ImageGen = ImageGen{}
		} else {
			prov, ok := next.Provider(sel.Provider)
			if !ok {
				s.mu.Unlock()
				return Public{}, fmt.Errorf("settings: 生图模型所属提供商 %q 不存在", sel.Provider)
			}
			if !containsString(prov.Models, sel.Model) {
				s.mu.Unlock()
				return Public{}, fmt.Errorf("settings: 生图模型 %q 不在提供商 %q 的已添加模型列表里", sel.Model, sel.Provider)
			}
			next.ImageGen = sel
		}
	}
	if p.ThinkingTranslation != nil {
		rawMode := strings.TrimSpace(p.ThinkingTranslation.Mode)
		if !ValidThinkingTranslationMode(rawMode) {
			s.mu.Unlock()
			return Public{}, fmt.Errorf("settings: 未知的思考翻译模式 %q", rawMode)
		}
		tt := NormalizeThinkingTranslation(*p.ThinkingTranslation)
		// 切到非自定义档位时不丢上次选的模型，方便用户来回切回。
		if tt.Mode != ThinkingTranslationModeCustom && tt.Provider == "" && tt.Model == "" {
			tt.Provider = next.ThinkingTranslation.Provider
			tt.Model = next.ThinkingTranslation.Model
		}
		// 自定义模型可以暂时未选（用户刚切到这一档，还在下拉里挑）；一旦选了其中
		// 一半就必须完整且指向已添加模型，避免保存一个必然失败的引用。
		if tt.Mode == ThinkingTranslationModeCustom && (tt.Provider != "" || tt.Model != "") {
			if tt.Provider == "" || tt.Model == "" {
				s.mu.Unlock()
				return Public{}, errors.New("settings: 自定义翻译模型需要同时指定提供商与模型")
			}
			prov, ok := next.Provider(tt.Provider)
			if !ok {
				s.mu.Unlock()
				return Public{}, fmt.Errorf("settings: 翻译模型所属提供商 %q 不存在", tt.Provider)
			}
			if !containsString(prov.Models, tt.Model) {
				s.mu.Unlock()
				return Public{}, fmt.Errorf("settings: 翻译模型 %q 不在提供商 %q 的已添加模型列表里", tt.Model, tt.Provider)
			}
		}
		next.ThinkingTranslation = tt
	}
	if p.PermissionMode != nil {
		mode := strings.TrimSpace(*p.PermissionMode)
		if mode != "" && !IsValidPermissionMode(mode) {
			s.mu.Unlock()
			return Public{}, fmt.Errorf("settings: 未知的权限档位 %q", mode)
		}
		if !IsValidDefaultPermissionMode(mode) {
			s.mu.Unlock()
			return Public{}, errors.New("settings: 自动审查不能设为默认权限")
		}
		next.PermissionMode = mode
	}
	if p.PermissionModeNoSandbox != nil {
		mode := strings.TrimSpace(*p.PermissionModeNoSandbox)
		if mode != "" && !IsValidPermissionMode(mode) {
			s.mu.Unlock()
			return Public{}, fmt.Errorf("settings: 未知的权限档位 %q", mode)
		}
		if !IsValidDefaultPermissionMode(mode) {
			s.mu.Unlock()
			return Public{}, errors.New("settings: 自动审查不能设为默认权限")
		}
		next.PermissionModeNoSandbox = mode
	}
	if p.AutoCompactWindow != nil {
		next.AutoCompactWindow = strings.TrimSpace(*p.AutoCompactWindow)
	}
	if p.DisableUnknownModelWindow != nil {
		next.DisableUnknownModelWindow = *p.DisableUnknownModelWindow
	}
	if p.TitleCadence != nil {
		cadence := strings.TrimSpace(*p.TitleCadence)
		if !ValidTitleCadence(cadence) {
			s.mu.Unlock()
			return Public{}, fmt.Errorf("settings: 标题生成节奏 %q 不合法", cadence)
		}
		next.TitleCadence = cadence
	}
	if p.SandboxEnabled != nil {
		v := *p.SandboxEnabled
		next.SandboxEnabled = &v
	}
	if p.AutoModeEnabled != nil {
		next.AutoModeEnabled = *p.AutoModeEnabled
	}
	if p.BashPrefixes != nil {
		prefixes, err := NormalizeBashPrefixes(*p.BashPrefixes)
		if err != nil {
			s.mu.Unlock()
			return Public{}, err
		}
		// 指针形态存：显式提交的空切片也必须落成「已设置、值为空」，
		// 否则下次 Open 会把它当成「老配置没这个字段」重新预填默认值。
		v := prefixes
		next.BashPrefixes = &v
	}
	if p.Locale != nil {
		locale := strings.TrimSpace(*p.Locale)
		if !containsString(SupportedLocales, locale) {
			s.mu.Unlock()
			return Public{}, fmt.Errorf("settings: 不支持的语言 %q", locale)
		}
		next.Locale = locale
	}
	if p.FontSize != nil {
		if *p.FontSize < MinFontSize || *p.FontSize > MaxFontSize {
			s.mu.Unlock()
			return Public{}, fmt.Errorf("settings: 字号必须在 %d–%d px 之间", MinFontSize, MaxFontSize)
		}
		next.FontSize = *p.FontSize
	}
	if p.ProxyURL != nil {
		proxy, err := NormalizeProxyURL(*p.ProxyURL)
		if err != nil {
			s.mu.Unlock()
			return Public{}, err
		}
		next.ProxyURL = proxy
	}
	if p.NpmMirror != nil {
		mirror, err := NormalizeNpmMirror(*p.NpmMirror)
		if err != nil {
			s.mu.Unlock()
			return Public{}, err
		}
		// 单独存一份指针：空串是**合法取值**（不注入），不能被 nil 的语义吃掉。
		next.NpmMirror = &mirror
	}
	if p.UsageStatsEnabled != nil {
		next.UsageStatsEnabled = *p.UsageStatsEnabled
	}
	if p.TimelineEnabled != nil {
		next.TimelineEnabled = *p.TimelineEnabled
	}
	if p.TerminalEnabled != nil {
		next.TerminalEnabled = *p.TerminalEnabled
	}
	if p.IdleMinutes != nil {
		if !ValidIdleMinutes(*p.IdleMinutes) {
			s.mu.Unlock()
			return Public{}, fmt.Errorf("settings: 空闲回收时间必须在 %d–%d 分钟之间", MinIdleMinutes, MaxIdleMinutes)
		}
		next.IdleMinutes = *p.IdleMinutes
	}
	if p.MaxSessions != nil {
		if !ValidMaxSessions(*p.MaxSessions) {
			s.mu.Unlock()
			return Public{}, fmt.Errorf("settings: 常驻会话数必须在 %d–%d 之间", MinMaxSessions, MaxMaxSessions)
		}
		next.MaxSessions = *p.MaxSessions
	}
	if p.SubagentMaxConcurrent != nil {
		if !ValidSubagentMaxConcurrent(*p.SubagentMaxConcurrent) {
			s.mu.Unlock()
			return Public{}, fmt.Errorf("settings: 并发子代理上限必须在 %d–%d 之间", MinSubagentMaxConcurrent, MaxSubagentMaxConcurrent)
		}
		next.SubagentMaxConcurrent = *p.SubagentMaxConcurrent
	}
	if p.SubagentSpawnDepth != nil {
		if !ValidSubagentSpawnDepth(*p.SubagentSpawnDepth) {
			s.mu.Unlock()
			return Public{}, fmt.Errorf("settings: 子代理递归深度必须在 %d–%d 之间", MinSubagentSpawnDepth, MaxSubagentSpawnDepth)
		}
		next.SubagentSpawnDepth = *p.SubagentSpawnDepth
	}
	if p.CleanupPeriodDays != nil {
		// 0 不在这里当「老配置没这个字段」：它是用户明确提交的值，而 CLI 会拒绝它
		// 并让会话起不来（Number must be greater than 0），所以按越界挡掉。
		if !ValidCleanupPeriodDays(*p.CleanupPeriodDays) {
			s.mu.Unlock()
			return Public{}, fmt.Errorf("settings: 转录保留期必须在 %d–%d 天之间", MinCleanupPeriodDays, MaxCleanupPeriodDays)
		}
		next.CleanupPeriodDays = *p.CleanupPeriodDays
	}
	if p.CommitAttribution != nil {
		v := *p.CommitAttribution
		next.CommitAttribution = &v
	}
	if p.NonessentialTrafficAllowed != nil {
		next.NonessentialTrafficAllowed = *p.NonessentialTrafficAllowed
	}
	if p.TCPEnabled != nil {
		next.TCPEnabled = *p.TCPEnabled
	}
	if p.TCPPort != nil {
		if !ValidTCPPort(*p.TCPPort) {
			s.mu.Unlock()
			return Public{}, fmt.Errorf("settings: TCP 端口必须在 %d–%d 之间", MinTCPPort, MaxTCPPort)
		}
		next.TCPPort = *p.TCPPort
	}
	if newHash != "" {
		// 空串=沿用旧密码（与其它密钥一致），已在锁外跳过哈希。
		next.TCPPasswordHash = newHash
	}
	if p.LoginTTLHours != nil {
		if !ValidLoginTTLHours(*p.LoginTTLHours) {
			s.mu.Unlock()
			return Public{}, fmt.Errorf("settings: 登录有效期必须在 %d–%d 小时之间", MinLoginTTLHours, MaxLoginTTLHours)
		}
		next.LoginTTLHours = *p.LoginTTLHours
	}
	if next.TCPEnabled && next.TCPPasswordHash == "" {
		s.mu.Unlock()
		return Public{}, fmt.Errorf("settings: 开启端口访问前请先设置访问密码")
	}
	if p.SearchBaseURL != nil {
		base := strings.TrimSpace(*p.SearchBaseURL)
		if base == "" {
			base = DefaultSearchBaseURL
		}
		u, err := neturl.Parse(base)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			s.mu.Unlock()
			return Public{}, fmt.Errorf("settings: 搜索基地址必须是 http(s)")
		}
		next.SearchBaseURL = strings.TrimRight(base, "/")
	}
	if p.SearchAPIKey != nil {
		// 空串=沿用旧值（与提供商密钥一致），清空要用 search_clear_key。
		if key := strings.TrimSpace(*p.SearchAPIKey); key != "" {
			next.SearchAPIKey = key
		}
	}
	if p.SearchClearKey != nil && *p.SearchClearKey {
		next.SearchAPIKey = ""
	}
	if p.SearchCount != nil {
		n := *p.SearchCount
		if n < SearchMinCount || n > SearchMaxCount {
			s.mu.Unlock()
			return Public{}, fmt.Errorf("settings: 搜索结果数必须在 %d–%d 之间", SearchMinCount, SearchMaxCount)
		}
		next.SearchCount = n
	}
	if p.SearchBingMarket != nil {
		market := strings.TrimSpace(*p.SearchBingMarket)
		if !containsString(SupportedSearchMarkets, market) {
			s.mu.Unlock()
			return Public{}, fmt.Errorf("settings: 不支持的搜索地区 %q", market)
		}
		next.SearchBingMarket = market
	}

	// 提供商 / 模型列表改动后，生图模型也可能悬空：清掉（服务随之停用）。
	next.ImageGen = normalizeImageGen(next, next.ImageGen)
	next.ThinkingTranslation = NormalizeThinkingTranslation(next.ThinkingTranslation)

	// 选中的提供商被删掉时清空选择，避免悬空引用。
	if next.Selected.Provider != "" {
		p, ok := next.Provider(next.Selected.Provider)
		if !ok {
			next.Selected = Selection{}
		} else if next.Selected.Model != "" {
			spec := p.ModelMeta[next.Selected.Model]
			// 空串（默认）对任何声明了档位的模型都合法；其它值必须是该模型声明的档位，
			// 否则回落到默认（不声明推理等级）。
			if len(spec.ReasoningEfforts) == 0 {
				next.Selected.Effort = ""
			} else if next.Selected.Effort != "" && !containsString(spec.ReasoningEfforts, next.Selected.Effort) {
				next.Selected.Effort = ""
			}
		}
	}

	// 校验与合并做完就放锁，写盘不在锁内。
	s.mu.Unlock()
	if err := writeFile(s.path, next); err != nil {
		return Public{}, err
	}
	s.mu.Lock()
	s.cur = next
	s.mu.Unlock()
	return s.Public(), nil
}

// mergeProviders 合并提交的提供商数组：密钥留空则沿用旧的。
func mergeProviders(old []Provider, in []ProviderPatch) ([]Provider, error) {
	oldByID := make(map[string]Provider, len(old))
	for _, p := range old {
		oldByID[p.ID] = p
	}

	out := make([]Provider, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, patch := range in {
		id := strings.TrimSpace(patch.ID)
		if id == "" {
			return nil, errors.New("settings: 提供商 ID 不能为空")
		}
		if seen[id] {
			return nil, fmt.Errorf("settings: 提供商 ID %q 重复", id)
		}
		seen[id] = true

		prev, existed := oldByID[id]

		models := dedupe(patch.Models)
		// 认证方式与密钥同一条语义：空串=沿用旧值。旧前端（浏览器缓存里的
		// 旧包）不会带这个字段，按「没改」处理才不会把 bearer 悄悄改回
		// x-api-key——那等于让一次「只改模型列表」把对话打成 401。
		auth := NormalizeAuth(prev.Auth)
		if strings.TrimSpace(patch.Auth) != "" {
			auth = NormalizeAuth(patch.Auth)
		}
		// 子代理模型与 Auth 同一语义：没带字段 = 沿用旧值（旧前端包），
		// 带了才生效，空串就是清空——不做成「空串=沿用」的话用户无法取消选择。
		subagentModel := prev.SubagentModel
		if patch.SubagentModel != nil {
			subagentModel = strings.TrimSpace(*patch.SubagentModel)
		}
		p := Provider{
			ID:            id,
			Name:          strings.TrimSpace(patch.Name),
			BaseURL:       strings.TrimRight(strings.TrimSpace(patch.BaseURL), "/"),
			Auth:          auth,
			ModelsPath:    strings.TrimSpace(patch.ModelsPath),
			Models:        models,
			ModelMeta:     normalizeModelMeta(models, patch.ModelMeta),
			SubagentModel: subagentModel,
		}
		// 子代理模型必须还在这份列表里：用户删掉那个模型之后，留下一个派不出
		// 子代理的悬空 ID 只会让 CLI 报错，而界面上看不出来该改哪一项。
		if !containsString(models, p.SubagentModel) {
			p.SubagentModel = ""
		}
		if p.Name == "" {
			p.Name = id
		}

		// 密钥语义：空串=沿用旧值；ClearKey 才清空。
		// 同时提交了新密钥与 clear_key 时以新密钥为准：界面上先点「清除」再输入新值
		// 是很自然的操作，按 clear_key 优先会把刚输入的密钥和已存的密钥一起抹掉。
		switch {
		case patch.ClearKey && strings.TrimSpace(patch.APIKey) == "":
			p.APIKey = ""
		default:
			p.APIKey = prev.APIKey
			if strings.TrimSpace(patch.APIKey) != "" {
				p.APIKey = strings.TrimSpace(patch.APIKey)
			}
		}
		_ = existed
		out = append(out, p)
	}
	return out, nil
}

// normalizeModelMeta 只保留仍存在的模型 ID，并修正强度列表/默认值。
func normalizeModelMeta(models []string, in map[string]ModelSpec) map[string]ModelSpec {
	out := make(map[string]ModelSpec, len(models))
	for _, id := range models {
		spec, ok := in[id]
		if !ok {
			continue
		}
		spec.Name = strings.TrimSpace(spec.Name)
		// 容量字段只接受正数；负数/脏值按未声明处理，避免把非法环境变量交给 CLI。
		if spec.ContextWindow < 0 {
			spec.ContextWindow = 0
		}
		if spec.MaxOutputTokens < 0 {
			spec.MaxOutputTokens = 0
		}
		efforts := make([]string, 0, len(spec.ReasoningEfforts))
		seen := make(map[string]bool)
		for _, e := range spec.ReasoningEfforts {
			e = strings.TrimSpace(e)
			if e == "" || seen[e] || !containsString(SupportedEfforts, e) {
				continue
			}
			seen[e] = true
			efforts = append(efforts, e)
		}
		spec.ReasoningEfforts = efforts
		out[id] = spec
	}
	return out
}

func containsString(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

func dedupe(in []string) []string {
	out := make([]string, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, v := range in {
		v = strings.TrimSpace(v)
		if v == "" || seen[v] {
			continue
		}
		seen[v] = true
		out = append(out, v)
	}
	return out
}

// writeFile 原子替换设置文件：目录 0700、文件 0600（里面有密钥）。
//
// 落盘细节（临时文件 + fsync + rename + 目录 fsync）全部交给 atomicfile，
// 这里只说明本文件的取值。
func writeFile(path string, v Settings) error {
	if err := atomicfile.WriteJSON(path, v, atomicfile.Options{
		MkdirPerm: 0o700,
		Perm:      0o600,
		Prefix:    ".settings-",
	}); err != nil {
		return fmt.Errorf("settings: %w", err)
	}
	return nil
}

// Mask 把密钥脱敏成「前缀…后缀」。
func Mask(secret string) string {
	if secret == "" {
		return ""
	}
	r := []rune(secret)
	switch {
	case len(r) <= 8:
		return strings.Repeat("•", len(r))
	case len(r) <= 16:
		return string(r[:2]) + strings.Repeat("•", 6) + string(r[len(r)-2:])
	default:
		return string(r[:6]) + strings.Repeat("•", 6) + string(r[len(r)-4:])
	}
}
