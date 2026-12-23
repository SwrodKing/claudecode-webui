// 与后端 / claude CLI 之间的线上协议类型。
//
// 后端把一个 claude 会话的事件统一包成 WireEvent 推给前端：
//   { kind, sid?, data }
// 前端上行命令是 ClientCommand。

export type WireEventKind =
  | "session.snapshot"
  | "session.ready"
  /**
   * CLI 换了会话 id（`/clear` 之后它会新开一份转录）。
   *
   * `data` 是 `{from, to}`。后端已经把 conversations.json 的记录迁到 `to`；
   * 前端要把本机按会话 id 存的状态一起搬过去，并把 activeId 切到新 id。
   * 不搬的话，界面停在旧 id 上继续显示清空前的历史，而后端在往新 id 写转录——
   * 两边各走各的，刷新就少一段。
   */
  | "session.replaced"
  | "session.state"
  /** CLI 报来新的会话名（终端 /rename、IDE 插件、--name）。 */
  | "session.title"
  /** 会话还有几个后台活在跑（`{id, agents, jobs}`）。 */
  | "session.agents"
  /** CLI 回显确认了一条插话（`{uuid}`）。 */
  | "session.interjection"
  /**
   * 断线重连后的补发：`sync {since, epoch}` 的应答，把断开期间漏掉的会话事件按原顺序
   * 一次性补回来（`data.events`）。补不齐时改回 `session.resync`。
   */
  | "session.replay"
  /**
   * 补不齐了（重放缓冲已淘汰，或后端重启过、序号对不上）：前端必须整份重放转录，
   * 不能凭本地消息流继续追加——那样会留下中间有空缺、且永远缺一段的历史。
   */
  | "session.resync"
  | "cli"
  | "permission"
  // 这条审批已经有结论（可能是别的设备/标签做掉的），收到就撤掉卡片。
  | "permission.resolved"
  /**
   * 同一会话的别的连接发出了一条提示词（后端在写 stdin 成功后广播）。
   *
   * CLI 不带 `--replay-user-messages` 时不回显 stdin 里的消息，而用户气泡是发送方
   * 本地乐观插入的：不补这条，另一台设备上只会看到模型突然开始思考。
   */
  | "prompt.echo"
  | "error"
  | "closed"
  | "claude.update"
  /**
   * 系统通道：某条对话的挂起审批条数变了（`{id, pending}`）。
   *
   * `permission` / `permission.resolved` 走会话 topic，只有订阅了那条对话的连接收得到；
   * 这一条发给**所有**标签页，因为「另一条对话在等审批」恰恰要告诉没打开它的人
   * （定时任务投递的、别的设备上新建的）。`pending` 为 0 表示已经没有挂起的了。
   */
  | "session.attention"
  /**
   * 系统通道：某条对话的进程状态变了（`{id, live, state}`）。
   *
   * `conversations.changed` 只在「新建 / 回合结束 / 进程起落 / 改名归档」时推，
   * 所以**第二轮及以后**的回合开始时别的设备收不到任何通知——侧栏那一行停在
   * `ready`，转圈永远不出现，用户要手动刷新。这条只改一行，不重扫转录。
   * 对齐 DSH 的 `api-session/status`。
   */
  | "conversation.state"
  /**
   * 系统通道：某条对话**还在跑的后台活**个数变了（`{id, agents, jobs}`）。
   *
   * 与 `conversation.state` 分开，正因为 `state` 回答不了这件事：主任务把活交给
   * 后台子代理之后 CLI 会把主会话标回 `ready`，`state` 一路都是 ready——侧栏那一行
   * 于是在子代理还干着活的时候显示「空闲」，转圈永远不出现。`live` 同样不行
   * （子代理跑在主会话的同一个进程里）。
   *
   * 频率天然很低（一个后台任务起、停各一次），且后端已按「计数真的变了」去重。
   */
  | "conversation.agents"
  /** 系统通道：某条对话的标题变了（`{id, title}`）。 */
  | "conversation.title"
  /** 系统通道：某条对话的权限档位变了（`{id, permission_mode}`）。 */
  | "conversation.mode"
  /**
   * 系统通道：某条对话的最后一条用户消息时间推进了（`{id, last_message_at}`）。
   *
   * 侧栏那一行的时间显示与排序只看 `conversationTime()`（`max(created_at,
   * last_message_at)`）。别的设备 / IM 机器人 / 定时任务往一条**已有对话**里发消息时，
   * `conversations.changed` 要到本轮结束才推（按 prompt 推会让每个连接重扫全部转录），
   * 所以没有这条单行推送的话，那条对话折叠在「展开其余 N 个会话」里时要等对话结束才
   * 跳到顶部（用户报过）。前端收到后只更新那一行的 `last_message_at`，并记进在途补丁。
   */
  | "conversation.activity"
  /** 系统通道：被盯住的那个仓库快照变了（git.watch 之后由后端推）。 */
  | "git.changed"
  /**
   * 系统通道：设置变了（`PUT /api/settings`、`/api/settings/proxy`、
   * `/api/sandbox/config`、内置搜索的保存都会推）。
   *
   * 设置原来只在首屏 `bootstrap` 里拉一次，本设备保存靠 `PUT` 的回包写回 store——
   * 于是「A 设备加了一个提供商」在 B 设备上永远看不见：模型页停在旧列表、对话区的
   * 模型下拉里也没有新模型，B 必须整页刷新。与对话列表是同一类问题。
   *
   * **不带载荷**：设置里有密钥掩码（`Public()` 才做脱敏），推送里再抄一份就是两份
   * 会漂移的掩码规则。前端收到就重拉一次 `GET /api/settings`。
   */
  | "settings.changed"
  /**
   * 系统通道：自动化任务列表变了，重拉一次 `GET /api/schedules`。
   *
   * 任务原来只在打开「自动化任务」页时拉一次，之后没有任何地方会重拉——于是
   * 「A 设备新建/改了/删了任务」在 B 设备上永远看不见，到点投递写回的运行记录与
   * 下次时间也不会出现。与 `settings.changed` 同一条解法，**同样不带载荷**
   * （一个 json 文件，收到就重拉，比在推送里抄一份任务列表便宜）。
   */
  | "schedules.changed"
  /** 会话通道：模型打开了一个侧栏可见的 agent 终端（`data` 是终端 Info）。 */
  | "terminal.open"
  | "pong";

export interface WireEvent {
  kind: WireEventKind | string;
  sid?: string;
  data?: unknown;
  /**
   * 会话事件的单调序号（后端 `session.Event.Seq`）。
   *
   * 断线期间的事件会丢：重连时用 `sync {since, epoch}` 把这段空缺补回来，
   * 前端按它去重（同一条事件可能既在补发帧里、又在实时广播里）。
   * 网关自己产生的事件（pong / 本地回错）没有这个字段。
   */
  seq?: number;
}

/** initialize 回包（后端原样透传 CLI 的响应）。 */
export interface InitPayload {
  claude_code_version?: string;
  models?: ModelInfo[];
  commands?: CommandInfo[];
  agents?: AgentInfo[];
  output_style?: string;
  current_permission_mode?: string;
  account?: { tokenSource?: string; apiProvider?: string };
  session_state?: string;
  capabilities?: string[];
  /**
   * 本会话实际连上的 MCP 服务，含**连不上的**（status 非 connected）。
   *
   * 这是「会话真的连上了什么」的唯一来源：设置 → MCP 里的探测只说明「这条配置
   * 能不能起来」，说明不了这个会话到底用了哪些。有失败的条目时界面要提示，
   * 否则用户只能从「工具调不通」倒推。
   */
  mcp_servers?: McpRuntimeServer[];
  [k: string]: unknown;
}

/** init 里的一个 MCP 服务运行态。 */
export interface McpRuntimeServer {
  name: string;
  /** connected / failed / needs-auth / pending / disabled …（开集，未知值照原样显示）。 */
  status: string;
  /** 定义来自哪（sdk / plugin / 某个配置作用域）。 */
  source?: string;
}


export interface ModelInfo {
  value: string;
  displayName?: string;
  description?: string;
  resolvedModel?: string;
  supportsEffort?: boolean;
}

export interface CommandInfo {
  name: string;
  description?: string;
  argumentHint?: string;
  builtin?: boolean;
}

/** MCP server 的作用域 / 传输类型（与后端 internal/mcp 保持一致）。 */
export type McpScope = "user" | "project";
export type McpType = "stdio" | "sse" | "http";

export interface McpServer {
  name: string;
  scope: McpScope;
  type: McpType;
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  /**
   * 工具常驻工具表（claude 配置里的 alwaysLoad）。
   *
   * 不设时 claude 会把 MCP 工具延迟到 ToolSearch 后面：模型只看到
   * `mcp__<名>__<工具>` 这串名字、看不到描述，于是「有这个工具」这件事
   * 只能靠提示词记着。搜索类、需要模型主动想到的服务都该打开它。
   */
  always_load?: boolean;
  /** true = 已从 claude 的配置里摘出来，存在本应用的暂存文件里。 */
  disabled: boolean;
  /** 这条配置实际写在哪个文件（排错用）。 */
  config_path: string;
  /**
   * true = 由 ccweb 自己注册并维护（`ccweb` / `ccweb-browser` / `ccweb-web`）。
   *
   * 后端每次启动都会把它写回配置，所以界面不给「删除」按钮（接口也会拒绝）；
   * 想暂时关掉用「停用」，那个状态是留在本应用暂存文件里的，重启后保持。
   */
  builtin?: boolean;
}

/** 一次 MCP 授权的发起结果（后端 /api/mcp/auth）。 */
export interface McpAuthStart {
  /** 要交给浏览器打开的授权页。 */
  auth_url: string;
  /**
   * 非零表示 claude 自己监听了本机这个端口等回调（我们没给 redirectUri）。
   * NAS 上这条用不了：localhost 指的是 NAS，浏览器在另一台机器。
   */
  callback_port?: number;
  redirect_scheme?: string;
  /** 发起时用的回调地址（展示与排错用）。 */
  redirect_uri?: string;
}

/** 会话视角的 MCP 服务状态（`mcp_status` 的权威答案）。 */
export interface McpRuntimeStatus {
  name: string;
  /** connected / needs-auth / failed / pending（开集，未知值照原样显示）。 */
  status: string;
  error?: string;
  scope?: string;
  source?: string;
  serverInfo?: { name?: string; version?: string };
  tools?: { name: string }[];
}

export interface McpPayload {
  user: McpServer[];
  project: McpServer[];
  project_root: string;
  user_path: string;
  project_path: string;
}

/** 插件（`claude plugin`）的一条已安装记录。 */
export interface PluginEntry {
  id: string;
  version: string;
  scope: "user" | "project" | "local" | string;
  enabled: boolean;
  install_path: string;
  project_path?: string;
  installed_at?: string;
  last_updated?: string;
  /** 插件自己声明的 MCP server：装之前/之后都值得先看一眼。 */
  has_mcp_servers: boolean;
  /**
   * claude 自带的插件（id 以 `@builtin` 结尾）。
   *
   * 它们不走市场安装那套流程，所以 update / uninstall 必然失败（CLI 回
   * `not_found` / `not_installed`），而 disable 有效。界面据此只留「详情 / 停用」，
   * 免得点一下就弹一条看不懂的 `Plugin "x" not found`。
   */
  builtin?: boolean;
}

/** 已注册的 marketplace。 */
export interface PluginMarketplace {
  name: string;
  /** directory | git | …（CLI 原始值）。 */
  source: string;
  path?: string;
  install_location: string;
}

/** marketplace 里可安装的插件。 */
export interface PluginAvailable {
  plugin_id: string;
  name: string;
  description: string;
  marketplace: string;
}

/** 插件变更任务（同一时刻只有一个）。 */
export interface PluginJob {
  kind: string;
  target: string;
  phase: "running" | "done" | "error";
  message?: string;
  error?: string;
  started_at: string;
  finished_at?: string;
}

export interface PluginsPayload {
  supported: boolean;
  reason?: string;
  home: string;
  installed: PluginEntry[];
  marketplaces: PluginMarketplace[];
  /** 可安装目录的总条数（明细走 /api/plugins/available 分页，官方市场一份就 3743 条）。 */
  available_total: number;
  available_at?: string;
  available_note?: string;
  job: PluginJob | null;
}

/** 可安装插件的一页。过滤与分页都在服务端做。 */
export interface PluginAvailablePage {
  items: PluginAvailable[];
  /** 当前过滤条件下的命中数。 */
  matched: number;
  /** 目录里一共有多少条。 */
  total: number;
  offset: number;
  limit: number;
  fetched_at?: string;
  note?: string;
}

/** 组件清单（只对已安装的插件有内容）。 */
export interface PluginDetails {
  text: string;
  skills: number;
  agents: number;
  hooks: number;
  mcp_servers: number;
}

/** 装之前能看到的清单信息（读 plugin.json 与目录，不跑 CLI）。 */
export interface PluginInspect {
  found: boolean;
  dir: string;
  hooks: boolean;
  mcp_servers: boolean;
  commands: number;
  skills: number;
}

export interface PluginDetailsPayload {
  id: string;
  details: PluginDetails;
  inspect: PluginInspect;
  /** 未安装时 CLI 会报 not found：这是正常情况，界面据它显示提示。 */
  error?: string;
}

/**
 * 内置搜索的状态。密钥只回脱敏值。
 *
 * 搜索有两条路：DeepSeek Search API（要密钥、按次计费、有模型向摘要）与免费兜底
 * （DuckDuckGo / Bing，免密钥、只有短摘要）。所以 `search_api_key_set === false`
 * **不等于「搜索不可用」**——那只是「只剩免费档」，界面的措辞要分清这一点。
 */
export interface SearchStatus {
  base_url: string;
  search_count: number;
  search_api_key_set: boolean;
  search_api_key_masked: string;
  /**
   * 免费档里 Bing 的地区（`mkt`），空串表示「按界面语言自动」。
   *
   * 只影响免费档：DeepSeek 的 Search API 没有地区参数。Bing 的 mkt 必须与
   * Accept-Language 一致（后端按它反推），所以界面只需要用户选这一个值。
   */
  search_bing_market: string;
  /**
   * 用户级 MCP 配置里**真的有**这条内置服务（由后端 EnsureSearchMCP 维护）。
   *
   * 界面不据此显示「已注册」——注册是用户改不了的事，填了密钥就会发生。
   * 它只在「有密钥却不在配置里」这种异常态下用来给一句补救提示。
   */
  attached: boolean;
  /**
   * 这条服务被「停用」摘进了本应用的暂存（不在 claude 的配置里，会话连不上）。
   *
   * 与 `attached` 互斥：`mcp` 列表里两者都会出现，只按「列表里有这一条」判会把它算成
   * 已注册。这个是**要显示**的：它是用户亲手做的、也能一键恢复的状态。
   */
  disabled: boolean;
  server_name: string;
  command: string;
  /** false 表示这套部署没装 MCP 管理（后端 Deps.Mcp 为 nil）。 */
  mcp_supported: boolean;
}

export interface SearchTestResult {
  ok: boolean;
  latency_ms: number;
  error?: string;
  count?: number;
  results?: { title: string; url: string }[];
  /** 真实生效的引擎（DeepSeek / DuckDuckGo / Bing）。没填密钥时是免费档的名字。 */
  engine?: string;
  /** 降级说明（例如 DeepSeek 失败的原因），只在发生过降级时出现。 */
  notes?: string[];
}

export interface McpProbe {
  ok: boolean;
  latency_ms: number;
  error?: string;
  server_name?: string;
  server_version?: string;
  protocol?: string;
}

export interface AgentInfo {
  name: string;
  description?: string;
}

/**
 * 后端记的「还没结束的后台任务」（随 session.snapshot 下发）。
 *
 * 只补 `task_id` 这一类**只在实时事件里出现**的信息：中途连上来的设备走转录回放，
 * 拿不到 task_started，因此也就不知道「进行中」的那条后台操作该往哪儿发 stop_task。
 * 列表本身仍由前端从消息流现算（见 lib/backgroundTasks）。
 */
export interface LiveTask {
  task_id: string;
  tool_use_id?: string;
  description?: string;
  /** `local_agent` / `local_bash` / `mcp_task` …（只有 task_started 才带）。 */
  task_type?: string;
  subagent_type?: string;
  background?: boolean;
  /** 不算活动（观察者之类）：界面不该列出来。 */
  ambient?: boolean;
}

/** 后端推来的权限请求（can_use_tool）。 */
export interface PermissionPayload {
  request_id: string;
  tool_name: string;
  display_name?: string;
  description?: string;
  input?: unknown;
  blocked_path?: string;
  tool_use_id?: string;
  /** 非空表示这次调用来自子代理内部（审批面板据此标归属）。 */
  agent_id?: string;
  permission_suggestions?: PermissionSuggestion[];
}

export type PermissionSuggestion =
  | { type: "addRules"; rules?: { toolName: string; ruleContent?: string }[]; behavior?: string; destination?: string }
  | { type: "addDirectories"; directories?: string[]; destination?: string }
  | { type: "setMode"; mode?: string; destination?: string }
  | { type: string; [k: string]: unknown };

export interface SessionInfo {
  id: string;
  cwd: string;
  state: string;
  /** 创建会话时选中的提供商 / 模型 / 推理强度（后端记录）。 */
  provider?: string;
  model?: string;
  effort?: string;
  /** 会话模式（standard / minimal / chat）：进程启动时定死，中途改不了。 */
  mode?: string;
  /**
   * 这条进程**启动时**的权限档位（沙箱配置由它推导，同样是启动参数）。
   *
   * 与界面上选的档位可能不一致：运行中切档只改「工具按哪一档判」，沙箱那一半
   * 要重启进程才换得掉。界面据此判断「这条对话还用着旧沙箱配置」。
   */
  permission_mode?: string;
  created_at?: string;
  last_active?: string;
}

export interface SnapshotPayload {
  info: { id: string; cwd: string; state: string };
  init?: InitPayload;
  /** 会话当前的事件序号；前端以它为基础，下一次重连用它补空缺。 */
  seq?: number;
  /** 会话对象的身份（见 session.Session.Epoch）；与本地记的不一致就必须整份重放。 */
  epoch?: string;
}

/**
 * 随 prompt 发送的文件。
 *
 * 两种形态二选一（对齐后端 `wireAttachment`）：
 *   - `id` 非空：字节已由流式上传通道落盘（`POST /api/attachments/upload`），
 *     这里只是内容地址引用（`sha256:<hex>`）——**优先走这条**，几 GB 的附件也不
 *     经 WS 帧；
 *   - `data` 非空：内联 base64（老客户端 / 上传未完成时的兜底）。
 */
export interface WireAttachment {
  name: string;
  media_type: string;
  id?: string;
  data?: string;
}

/** 前端上行命令。 */
export type ClientCommand =
  // priority="now" = 插话：立刻写进 stdin，并要求 CLI 在当前回合读到它
  // （能后台化的工具被挪到后台）。不带则按 CLI 默认的 next 处理。
  | { kind: "prompt"; text: string; attachments?: WireAttachment[]; priority?: "now" }
  | { kind: "interrupt" }
  | { kind: "model"; model: string }
  | { kind: "permission_mode"; mode: string }
  | {
      kind: "permission";
      request_id: string;
      allow: boolean;
      updated_input?: unknown;
      updated_permissions?: unknown;
      message?: string;
    }
  // 系统通道专用：让后端盯住一个仓库（Git 面板可见时），有变化就推 git.changed。
  // 分栏后两栏可能各看一个仓库，所以订阅是一个集合：unwatch 带 cwd 只退一个，
  // 不带表示「退掉全部」（旧客户端 / 全局清理）。
  | { kind: "git.watch"; cwd: string }
  | { kind: "git.unwatch"; cwd?: string }
  /**
   * 补齐断线期间漏掉的会话事件。
   *
   * `since` 是已经处理过的最大事件序号，`epoch` 是那次会话的身份（见
   * `SessionSnapshot.epoch`）：后端对象换过（进程被重启/回收再 resume）时序号会从头
   * 开始，只比 `since` 会把新进程的前几条当成老进程的续集拼上去。所以两者一起带上，
   * 对不上就回 `session.resync`，由前端整份重放转录。
   */
  | { kind: "sync"; since: number; epoch?: string }
  | { kind: "ping" };

/** 单个模型的展示与能力元数据。 */
export interface ModelSpec {
  name?: string;
  /** 该模型声明的推理档位；界面上还会多出「默认」（不声明）一档。 */
  reasoning_efforts?: string[];
  supports_image?: boolean;
  /** 上下文窗口（token 数）；未声明时由后端回落到全局压缩窗口。 */
  context_window?: number;
  /** 最大输出 token 数；未声明时不注入。 */
  max_output_tokens?: number;
}

/**
 * 密钥的发送方式。
 *
 * claude CLI 的两个环境变量各绑一个请求头：ANTHROPIC_API_KEY → `x-api-key`，
 * ANTHROPIC_AUTH_TOKEN → `Authorization: Bearer`。同一个密钥只能走其中一个，
 * 因为对话请求由 CLI 发出、ccweb 无法在 401 之后换头重试。
 */
export type AuthMethod = "x-api-key" | "bearer";

/** 一个第三方模型提供商的脱敏视图（对话协议恒为 Anthropic Messages）。 */
export interface PublicProvider {
  id: string;
  name: string;
  base_url: string;
  api_key_set: boolean;
  api_key_masked: string;
  /** 密钥的发送方式：x-api-key（默认）或 bearer。老后端不返回时按 x-api-key 处理。 */
  auth?: AuthMethod;
  models_path: string;
  models: string[];
  /** 按模型 ID 的元数据；老后端可能不返回。 */
  model_meta?: Record<string, ModelSpec>;
  /** 该提供商给子代理用的模型；空表示不指定（CLI 自己按继承链解析）。 */
  subagent_model?: string;
}

/** 当前选中的模型（= claude CLI 的默认模型）。 */
export interface Selection {
  provider: string;
  model: string;
  /** 推理强度；空表示用模型默认值。 */
  effort?: string;
}

/** 内置生图选中的提供商与模型；空值表示未配置（服务默认停用）。 */
export interface ImageGenSelection {
  provider: string;
  model: string;
}

/** 思考翻译档位与自定义模型选择。 */
export interface ThinkingTranslationSelection {
  mode: "off" | "bing" | "google" | "follow" | "custom" | string;
  provider?: string;
  model?: string;
}

/** 后端 /api/settings 的脱敏视图（密钥永不回传）。 */
export interface TimelineParts {
  done: number;
  active: number;
  pending: number;
  blocked: number;
}

export type TimelineStatus = "pending" | "active" | "paused" | "blocked" | "done" | "retired";

export type TimelinePriority = "P0" | "P1" | "P2" | "P3";

export interface TimelineRevision {
  at: number;
  title?: string;
  description?: string;
  status: TimelineStatus;
  done: [number, number];
  weight: number;
  note?: string;
  details_preview?: string;
  priority?: TimelinePriority | null;
  progress: number;
  previous_progress?: number;
}

export interface TimelineTask {
  id: string;
  parent?: string | null;
  title: string;
  description?: string;
  status: TimelineStatus;
  done: [number, number];
  weight: number;
  note?: string;
  details?: string;
  priority?: TimelinePriority;
  effective_priority?: TimelinePriority;
  history?: TimelineRevision[];
  progress: number;
  parts: TimelineParts;
  group?: boolean;
  updated_at?: number;
}

export interface TimelineAnnotationTarget {
  kind: "tree" | "task" | "report";
  tree?: string;
  task?: string;
  report?: string;
}

export interface TimelineAnnotationReply {
  text: string;
  created_at: number;
}

export interface TimelineControlOutcome {
  status: "applied" | "completed" | "unavailable" | "answered" | "superseded" | string;
  at: number;
}

export interface TimelineControlState {
  action: "pause" | "resume";
  delivery: "sending" | "accepted" | "unknown";
  outcome?: TimelineControlOutcome | null;
}

export interface TimelineAnnotation {
  id: string;
  target: TimelineAnnotationTarget;
  text: string;
  created_at: number;
  reply?: TimelineAnnotationReply | null;
  control?: TimelineControlState | null;
}

export interface TimelineReportSummary {
  progress: string[];
  uncertainties: string[];
  user_actions: string[];
}

export interface TimelineReport {
  id: string;
  level: number;
  start: number;
  end: number;
  created_at?: number;
  policy?: string;
  children?: string[];
  source: "model" | "no-activity" | string;
  tool_count?: number;
  covered?: number;
  summary: TimelineReportSummary;
}

export interface TimelineCounts {
  total: number;
  done: number;
  active: number;
  pending: number;
  blocked: number;
  paused: number;
}

export interface TimelineTree {
  id: string;
  title: string;
  description?: string;
  tasks: TimelineTask[];
  progress: number;
  status: TimelineStatus;
  parts: TimelineParts;
  counts: TimelineCounts;
  created_at: number;
  last_task_update?: number;
}

/** GET /api/timeline 的响应。 */
export interface TimelineResponse {
  enabled: boolean;
  conversation_id: string;
  trees: TimelineTree[];
  annotations?: TimelineAnnotation[];
  reports?: TimelineReport[];
  last_report_end?: number;
  last_error?: string;
  active_tree_id?: string;
  updated_at?: number;
}

export interface PublicSettings {
  providers: PublicProvider[];
  selected: Selection;
  /** 内置生图选中的模型；缺省 / 空值表示默认停用。 */
  image_gen?: ImageGenSelection;
  /** 思考翻译设置；缺省按 off 处理。 */
  thinking_translation?: ThinkingTranslationSelection;
  /** 时间线开关（默认关闭）；开启后定时报告也随之启用。 */
  timeline_enabled?: boolean;
  /** 实际生效的时间线状态（开关开启且内置 MCP 服务未被停用）。 */
  timeline_active?: boolean;
  /** 持久终端开关（默认关闭）。 */
  terminal_enabled?: boolean;
  /** 实际生效的持久终端状态（开关开启且内置 MCP 服务未被停用）。 */
  terminal_active?: boolean;
  /**
   * **沙箱开着时**新建会话的默认权限档位（后端已解析成确定值：存过的优先，否则
   * 那一套的内置默认 `workspaceEdit`）。
   *
   * 只在设置页「默认权限」里改；**对话里切档不写它**——那份逐对话的记录在
   * `conversations.json` 的 `permission_mode` 上。写全局的话，在一条对话里切一次
   * 就把「新建对话时用哪一档」一起改了（用户报的正是这个）。
   */
  permission_mode: string;
  /**
   * **沙箱关掉时**新建会话的默认权限档位（默认 `default`）。
   *
   * 与 `permission_mode` 各自独立保存：两套可选的档位集合不同（见
   * `lib/permissionModes`），合成一份就得在切开关时收敛、把用户显式选过的档位
   * 换成回落值。切开关只决定**用哪一份**，不改任何一份。
   */
  permission_mode_no_sandbox: string;
  /**
   * 命令沙箱开关（默认开启）。
   *
   * 它决定权限菜单给出哪一套档位：「仅查看」与「工作区内修改」靠沙箱实现，
   * 关掉之后退回 CLI 原生那几档（见 lib/permissionModes）。
   */
  sandbox_enabled?: boolean;
  /** 「自动审查」权限档位的开关（默认关闭）；开启后权限菜单才列出 auto。 */
  auto_mode_enabled?: boolean;
  /**
   * 命中这些前缀的 Bash 命令免审批（仍受沙箱约束）。
   *
   * 它绕的是 CLI 的 `too-complex` 出口：沙箱的自动放行只认静态分析得动的命令，
   * heredoc / 复杂展开一律弹审批，而那个出口没有设置能关。命中 allow 规则就
   * 根本进不到那个分支（见后端 settings.DefaultBashPrefixes 的说明）。
   */
  bash_prefixes?: string[];
  auto_compact_window: string;
  disable_unknown_model_window: boolean;
  /** 会话标题生成节奏：first-prompt（默认）或 every-prompt。 */
  title_cadence?: string;
  /** 主题不在服务端：只缓存在浏览器（localStorage）。 */
  locale?: "zh" | "en" | string;
  font_size?: number;
  proxy_url?: string;
  /**
   * 注入 claude 子进程的 npm 镜像源（`npm_config_registry`）。
   *
   * 永远给出确定取值：空串是**合法设置**（不注入，跟随 npm 自己的 .npmrc）。
   * 与「设置 → 部署」的下载源无关——那边只管 claude 二进制从哪下载。
   */
  npm_mirror?: string;
  /** 空闲会话回收阈值（分钟，默认 10，范围 5–60）。 */
  idle_minutes?: number;
  /** 常驻会话数上限（默认 8，范围 6–12，界面步进 2）；宿主自己执行，不是 CLI 环境变量。 */
  max_sessions?: number;
  /** 并发子代理上限（默认 10，范围 1–50）；只在会话启动时生效。 */
  subagent_max_concurrent?: number;
  /** 子代理递归深度（默认 1 = 关闭嵌套，范围 1–5）；只在会话启动时生效。 */
  subagent_spawn_depth?: number;
  /**
   * 转录保留期（天，默认 180，范围 30–3650）。
   *
   * 以 `--settings {"cleanupPeriodDays":N}` 交给会话进程，由 claude 按转录文件的
   * **mtime** 清理旧对话；只在会话启动时生效。
   */
  cleanup_period_days?: number;
  /**
   * 提交 / PR 署名开关（默认关闭）。
   *
   * 关 = claude 的 `attribution` 被置成 `{"commit":"","pr":"","sessionUrl":false}`：
   * 提交不带 `Co-Authored-By`、PR 描述不带署名文案。它同时写进会话的 `--settings`
   * 与 claude 的用户级 settings.json（终端里裸跑的 claude 也按同一个值），所以只对
   * 新建会话生效。
   *
   * **管不到文档里的徽章**：模型自己往 Markdown 里写的「Generated with …」是正文，
   * CLI 没有对应开关。
   */
  commit_attribution?: boolean;
  /**
   * 「允许 CLI 非必要流量」开关（默认关闭 = 拦截）。关 = 注入
   * `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`，CLI 关掉除模型请求外的联网
   * （自动更新、遥测、官方插件目录 CDN 下载等）；代价是部分插件装不上。
   * 只对新建会话生效。
   */
  nonessential_traffic_allowed?: boolean;
  /** 端口访问开关（默认关闭）。 */
  tcp_enabled?: boolean;
  /** TCP 直连端口（默认 3141，可在「设置 → 访问」里改）。 */
  tcp_port?: number;
  /** 密码只回「是否已设置」，摘要与明文都不下发。 */
  tcp_password_set?: boolean;
  /**
   * TCP 登录会话的有效期（小时，默认 24，范围 12–72、步进 12）。
   *
   * 会话表在服务端落盘，所以这是登录态唯一的过期边界——重启进程不会失效。
   */
  login_ttl_hours?: number;
  path: string;
}

/** 端点连通性探测结果。 */
export interface ProbeResult {
  ok: boolean;
  endpoint: string;
  method: string;
  status: number;
  latency_ms: number;
  detail: string;
  /**
   * 失败时上游的原始响应体（成功时不带）。
   *
   * `detail` 里那份被服务端截到 200 字符，JSON 一旦截断就解析不出来；界面要按
   * 字段渲染（`lib/apiError`），所以另给一份能 `JSON.parse` 的原文。
   * 认证类错误服务端不带——`detail` 里可能回显密钥。见 `lib/apiError` 的同一条规矩。
   */
  raw?: string;
  /** 按配置的认证方式被拒、换成它才成功；保存时应当写回提供商。 */
  auth_switched_to?: AuthMethod;
}

/** 网关模型列表条目。 */
export interface GatewayModel {
  id: string;
  display_name?: string;
  owned_by?: string;
  /** 部分网关返回上下文窗口，添加模型时用于预填。 */
  context_length?: number;
  /** 部分网关返回最大输出 token 数，添加模型时用于预填。 */
  max_output_tokens?: number;
}

/** /api/settings/models 的响应。 */
export interface ModelsResult {
  models: GatewayModel[] | null;
  endpoint: string;
  status: number;
  detail: string;
  /** 解析失败时的响应体片段，便于判断网关到底返回了什么。 */
  raw?: string;
  /** 尝试过的路径。 */
  tried?: string[];
  /** 每个候选路径的探测结果。 */
  attempts?: { path: string; status: number; note: string }[];
  /** 本次实际使用的认证方式，以及「换头后才成功」时的那一个。 */
  auth?: { header: AuthMethod; switched_to?: AuthMethod };
}

/** 一条已授权目录（工作区）。 */
export interface WorkspaceEntry {
  path: string;
  name: string;
  last_used: string;
  /** 读取时实时探测：目录可能被移动 / 卸载。 */
  exists: boolean;
}

/** GET /api/workspaces 的响应。 */
export interface WorkspacesPayload {
  workspaces: WorkspaceEntry[];
  current: string;
  /** CCWEB_PROJECTS_ROOT，目录选择器的默认起点。 */
  root: string;
}

/** 目录选择器（GET /api/fs/list）里的一行。 */
export interface FsPickEntry {
  name: string;
  path: string;
}

/**
 * GET /api/fs/list 的响应。
 *
 * 注意与文件树（/api/fs/tree）的 FsListing 区分：这个接口只回名字和绝对路径，
 * 没有 type/size/truncated。两边曾经同名，TS 的声明合并把两种线上形状混成一个。
 */
export interface FsPickListing {
  path: string;
  parent: string;
  entries: FsPickEntry[];
  roots: string[];
}

/** POST /api/fs/host-file 的响应：宿主文件的字节（base64）。 */
export interface HostFile {
  name: string;
  media_type: string;
  size: number;
  data: string;
}

/**
 * POST /api/fs/access 的响应：应用用户能否直接读写该目录。
 * writable=false 时才需要走飞牛授权（authorizeUserFile）补 ACL。
 */
export interface FsAccess {
  path: string;
  writable: boolean;
  reason?: string;
}

/** 文件树的一行。path 相对工作区根，使用 POSIX 斜杠。 */
export interface FsEntry {
  name: string;
  path: string;
  type: "dir" | "file" | "other";
  size?: number;
}

export interface FsListing {
  root: string;
  path: string;
  entries: FsEntry[];
  truncated: boolean;
}

/** /api/fs/file 的文本预览结果。binary=true 时 content 为空。 */
export interface FsFile {
  path: string;
  size: number;
  binary: boolean;
  truncated: boolean;
  content: string;
  /**
   * 磁盘上这份文件的修改时间（**毫秒**，后端 `fsapi.File.mtime_ms`）。
   *
   * 右侧栏拿它判两件事：磁盘变了没有（自动刷新），以及保存时磁盘是不是在这期间
   * 被别人改过（`/api/fs/write` 的 `expected_mtime_ms`，对不上回 409）。
   * 秒级不够用——同一秒里连存两次会被当成没变，一次更新就被静默跳过。
   * 缺省（旧后端 / 测试替身没给）表示无从判定，此时不做自动刷新与冲突检测，
   * 而不是拿一个猜出来的值去覆盖别人的改动。
   */
  mtime_ms?: number;
}

/** `GET /api/fs/stat` 的返回：只 stat，不读内容。 */
export interface FsStat {
  path: string;
  dir: boolean;
  size: number;
  /** 秒级老字段，保留给既有调用方（工具卡片）。 */
  mtime: number;
  /** 毫秒版；右侧栏「磁盘变了没有」按它判定。 */
  mtime_ms?: number;
}

/** 一侧的增删行数；binary=true 时 git 报的是 `-`/`-`。 */
export interface GitLineCounts {
  additions: number;
  deletions: number;
  binary?: boolean;
}

/** git status 的一条记录；XY 的两位分别是索引侧与工作区侧。 */
export interface GitStatusEntry {
  path: string;
  xy: string;
  staged?: GitLineCounts;
  unstaged?: GitLineCounts;
}

/** 工作区里的一个 Git 仓库；path 相对工作区根，根仓库为 ""。 */
export interface GitRepo {
  path: string;
  name: string;
  /** 绝对路径，直接当后续 /api/git/* 的 cwd 用。 */
  root: string;
  /** 仓库落在另一个仓库里面（子模块 / 嵌套检出）。 */
  nested?: boolean;
}

export interface GitStatus {
  is_repo: boolean;
  branch?: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  detached?: boolean;
  entries: GitStatusEntry[];
  truncated?: boolean;
  root?: string;
}

export interface GitLogEntry {
  hash: string;
  hash_full: string;
  parents: string[];
  subject: string;
  author: string;
  date: string;
  refs: string;
}

/** 一页提交历史（`GET /api/git/log`）：`has_more` 决定底部还要不要「加载更多」。 */
export interface GitLogPage {
  entries: GitLogEntry[];
  has_more?: boolean;
}

/** 一次提交的详情：元数据 + 补丁（`GET /api/git/show`）。 */
export interface GitCommit extends GitLogEntry {
  /** 完整正文（`%B`，首行就是 subject）。 */
  message: string;
  author_email?: string;
  /** 补丁文本；界面按文件切段渲染。 */
  diff: string;
}

/** 分支查看下拉里的一项；`ref` 是完整 refname，直接当 `/api/git/log` 的 branch 传。 */
export interface GitBranchRef {
  ref: string;
  name: string;
  remote?: boolean;
}

export interface GitBranches {
  current: string;
  /** 本地分支（切换用；当前分支在第一个）。 */
  names: string[];
  /** 本地 + 远程分支（历史页的查看过滤；老后端可能没有这一项）。 */
  refs?: GitBranchRef[];
}

/** 侧栏对话列表的一行（后端合并转录 + 元数据 + 实时会话）。 */
import type { UsageSnapshot } from "../lib/usage";

/**
 * host 侧折叠的整会话 decode 统计（对齐 DSH `sessionStats` 的
 * `decodeMs` / `decodeTokens`）：后端从实时 `stream_event` 帧上量、落盘在
 * `conversations.json`，重启之后底栏的 tok/s 靠它还原。
 */
export interface SessionStatsWire {
  decode_ms?: number;
  decode_tokens?: number;
}

export interface ConversationInfo {
  id: string;
  cwd: string;
  /** 自定义标题优先；为空时前端用首条消息 / 目录名回落。 */
  title: string;
  /**
   * 这条对话的**创建**时间（转录第一行 / 元数据 / 进程启动三者取最早的非零值）。
   *
   * 只参与 `conversationTime` 的 `max(created_at, last_message_at)`，用来给
   * 「还没说过话的新对话」一个位置。它**不是**「最后活动时间」——后端曾经把它
   * 抄成转录的最后一行时间，于是那个 max 退化成一个值，见坑库 conversations-sync。
   */
  created_at: string;
  /**
   * 最后一次**打开**这条对话的时间。
   *
   * **不要拿它渲染侧栏那一行、也不要拿它排序**（那里的时间与顺序一律用
   * `conversationTime()` = `max(created_at, last_message_at)`）：打开一条历史对话
   * 只是点进去看一眼，对话内容一个字都没变，按它显示/排序会让每点开一条就把它顶到
   * 最前、时间变成「刚刚」，从此看不出这条对话真正结束在什么时候。
   * 它保留给「默认恢复哪一条」这类按打开顺序挑的场合。
   */
  last_active: string;
  /**
   * **用户自己说的最后一句话**的时间：侧栏那一行显示、并据此排序的时间。
   *
   * 助手正文、思考、工具回包、子代理、CLI 注入的提醒都**不**推进它——对齐 DSH 的
   * `sessionListMetadata.lastPromptAt`（只在 `user/message && source.kind === 'user'`
   * 时推进）。拿转录的最后一行时间当它，就是「一轮跑多久、行就往上刷多少次」。
   *
   * **还没说过话的对话没有这个值**（新对话 / 只有助手行的老转录），
   * `conversationTime` 用 `created_at` 兜底。**不要回落到 `last_active`**。
   */
  last_message_at?: string;
  /**
   * 这条对话**转录文件的 mtime**：保留期倒计时的起点（没有转录时为空）。
   *
   * claude 的清理 sweep（`cleanupPeriodDays`）按文件 mtime 判定，不看内容里的
   * timestamp，所以「还剩几天过期」只能用这个算。上面那三条时间轴都替代不了它：
   * `created_at` 是创建时刻、`last_message_at` 只认用户说的话（助手行追加会 touch
   * 文件却不动它）、`last_active` 是打开时间（我们打开对话不写转录，不给它续命）。
   *
   * 见坑库 persistence-replay 的 4.4.2。
   */
  file_mod_time?: string;
  messages: number;
  archived: boolean;
  /** 侧栏置顶：只影响列表排序（置顶的排在同组最前），不是「默认恢复哪一条」。 */
  pinned?: boolean;
  /**
   * 这条对话分叉自哪一条（原对话 id）；空表示不是分叉。
   *
   * 转录里查不到这层关系（CLI 复制出来的 jsonl 与普通转录同构），只有
   * `conversations.json` 记得。**原对话可能已经归档 / 清空 / 删除**，所以它只是一段
   * 展示用的来源信息，不要拿它去解析或跳转。
   */
  forked_from?: string;
  /**
   * 这条对话的**来源聊天**：从哪个 IM 机器人 / 聊天投递出来的（空 = 不是）。
   *
   * 由后端**现算**（反查 `bots.json` 的绑定），不是 `conversations.json` 里的字段：
   * 机器人被删、聊天被解绑之后它就不再出现。所以它只能用来**展示**
   * （别拿它反查机器人、也别当成「这条对话属于谁」的凭据）。
   */
  bot?: string;
  /**
   * **此刻有自动化任务往这条对话投递**，值是任务名（空 = 没有）。
   *
   * 与 `bot` 独立、可同时有：一条 `new-reuse` 任务的对话同时绑在某个群里，那一轮
   * 既是任务投递、答复也会推回聊天。两个标记要一起显示。
   *
   * 两种来源都算：`conversation` / `new-reuse` 钉在固定对话上，`new-each` 每次新建、
   * 只能从投递记录里认出来。所以别指望它是「这条对话由任务创建」——任务也可能投给
   * 用户自己选的已有对话。
   */
  schedule?: string;
  live: boolean;
  state?: string;
  provider?: string;
  model?: string;
  effort?: string;
  /** 会话模式（standard / minimal / chat）；空表示老对话，按标准模式算。 */
  mode?: string;
  /**
   * 这条对话的权限档位（含本项目新增的 workspaceEdit / readOnly）。
   *
   * 与 `permission_mode` 那类「全局默认」不同：**每条对话各记一份**，
   * 因为沙箱是进程启动参数，重开时按哪个档位起由它决定。
   */
  permission_mode?: string;
  /** 上次保存的用量快照（上下文 / 缓存 / tok/s 的原料），重开对话时还原底部统计。 */
  usage?: UsageSnapshot;
  /** host 侧整会话 decode 统计（权威值，重开对话时还原底栏速度）。 */
  session_stats?: SessionStatsWire;
  /**
   * 这条对话此刻挂起等用户决定的审批/提问条数（只有存活会话才有）。
   *
   * 会话通道上的 `permission` 事件只发给订阅了这条对话的连接，所以「哪几条在等审批」
   * 必须能从列表里读出来——否则刷新页面之后只有重开那条对话才知道。
   * 实时变化由系统通道的 `session.attention` 补。
   */
  pending?: number;
  /**
   * 这条对话此刻**还在跑**的后台活个数：`agents` 是子代理、`jobs` 是后台命令 / MCP 调用。
   *
   * **侧栏那一行的转圈不能只看 `state`**：主任务把活交给后台子代理之后 CLI 会把主
   * 会话标回 `ready`，`state` 于是一路都是 ready——界面上写着「空闲」，而子代理还在
   * 干活。`live` 也区分不出来：子代理跑在主会话的同一个进程里。
   *
   * 口径与后端 `session.ArchiveBlockers` 的两档、以及 `localArchiveBlockers` 一致
   * （`local_agent` 是子代理，其余是后台活，`ambient` 不算）。实时变化由系统通道的
   * `conversation.agents` 补。
   */
  agents?: number;
  jobs?: number;
  /**
   * 非空表示这条是「被 `/clear` 取代的旧历史」，值是清空之后的新对话 id。
   *
   * **只有历史记录页的请求会带它回来**（`?include_superseded=1`）：侧栏那份列表
   * 仍然是清空后只留一条。用户误触 `/clear` 之后，旧转录完完整整躺在磁盘上，
   * 历史页是唯一能翻回去的地方；点开一次就恢复（后端 `Touch` 清掉标记）。
   */
  superseded_by?: string;
}

/** /api/history/transcript 的回放数据；lines 是 claude 原始事件行。 */
export interface TranscriptPayload {
  id: string;
  cwd?: string;
  lines: unknown[];
  truncated?: boolean;
  /**
   * `lines[0]` 在**整份回放序列**里的序号（0 基）。
   *
   * 分页之后窗口从中间开始，它就不为 0。`turns[].seq` 与它同一套坐标系，
   * 换算成窗口内下标要用 `seq - first_seq`。
   *
   * 老后端不返回这个字段：那时整份下发、两者本来相等，按 0 处理即可。
   */
  first_seq?: number;
  /**
   * `lines[0]` 的**物理行号**；「加载更早」把它当 `before` 游标传回去。
   *
   * 不能拿 `rows[0]` 代替：`rows` 是可选字段（老后端没有），退化成 0 会让
   * 「加载更早」永远停在第一页、无限重复同一段。
   */
  first_row?: number;
  /**
   * 还有没有更早的**可回放**内容。
   *
   * **不是** `first_row > 0`：物理行号里含被回放整类过滤的记账行
   * （`api-request-route` / `queue-operation`），文件开头那几条会让单轮对话也
   * 报 true。后端按「窗口被裁过」判（`window.dropFront`），前端只管信它。
   */
  more_before?: boolean;
  /**
   * **整份**对话的轮清单（与 `lines` 的窗口无关）。
   *
   * 刻度条、轮号、跳转都靠它：`lines` 只带最近几轮，没有这份清单的话更早的轮在
   * 界面上等于不存在。
   */
  turns?: TurnOutline[];
  /**
   * host 侧结算的用量投影（上下文占用 / 会话累计 / 缓存明细 / decode 统计）。
   *
   * 由后端从已结算的请求折出（与 `lines` 的窗口无关），客户端只消费这一份；
   * 一次请求都没有时后端不给这个字段（不是给 0）。
   */
  usage?: UsageSnapshot;
  /**
   * host 侧整会话 decode 统计（与 `usage` 同一个投影口径：整份、与分页无关）。
   * 后端从实时 `stream_event` 帧量出「首 token → message_delta」并落盘，
   * 重开 / 重启后底栏 tok/s 仍然在。
   */
  session_stats?: SessionStatsWire;
  /**
   * 与 `lines` 一一对应的**物理行号**（jsonl 文件里的第几行，0 基）。
   *
   * 数的是文件里的**所有**行，包括被过滤掉的 sidechain / meta：实测一条 3427 行的
   * 转录只回放 1397 条，同一个位置在两套坐标系里差了 2.45 倍。
   *
   * 「从这条回复分叉」要截断的是**磁盘上的行**（`at_seq`），所以只能用这个值，
   * 不能用 `lines` 的下标（用错的表现：点第 12 行的分叉按钮，出来的是文件开头
   * 第 12 行的内容）。
   *
   * 老后端不返回这个字段：前端退回下标（那时整份分叉仍然对）。
   */
  rows?: number[];
  /**
   * 本对话子代理的收尾状态（后端读 `subagents/*.meta.json`）。
   *
   * 主转录里没有 `system/task_*` 行，后台子代理的结论只靠 `<task-notification>`
   * 那条 user 行，而被中断（TaskStop）的子代理**不写通知**——不靠这份补，重开对话后
   * 它们会永远停在「运行中」。
   */
  subagents?: SubagentState[];
  /**
   * 哪些 user 行是插话（宿主机记在 `<session>/interjections.jsonl` 里）。
   *
   * 转录本身区分不出来：实测 2.1.330，`priority=now` 的消息与排队投递的消息在 jsonl
   * 里字段完全相同（18/18），连 `queue-operation` 与 `turnPosition` 都一样。所以这个
   * 事实只能在写 stdin 的那一刻靠 CLI 回显拿到（见后端 session.KindInterjection）。
   * 老会话没有这份名单：那时插话算新一轮。
   */
  interjected_uuids?: string[];
  /**
   * 上下文注入清单，**按轮分组**（后端 `history.InjectionSet`）：用户发出消息到模型
   * 开始回答之间，CLI 往 prompt 里塞进去的那些东西。
   *
   * **只有元数据，没有正文**（正文的量太大，见 `history.Injection` 的注释）。
   * `row` 与 `rows` 是同一套物理行号坐标系，前端按它把摘要插回原位。
   *
   * **`added` 为空的轮是正常的**（60% 的后续轮如此）：CLI 复用上一轮的 shape、
   * 不重写注入，那种轮界面上什么都不画。
   *
   * 老后端不返回这个字段：那时界面上没有注入提示，其余一切照常。
   */
  injection_sets?: InjectionSet[];
}

/**
 * 轮清单里的一条（对应后端 `history.TurnOutline`，对齐 DSH 的 `turnOutline`）。
 *
 * 字段刻意只留「跳转与预览」用得上的：清单是**每次回放都下发**的，长度直接乘轮数
 * （实测 50 轮约 6 KB），换掉的是整份转录。
 */
export interface TurnOutline {
  /** 轮号（0 基，按轮首 user 行数）。 */
  index: number;
  /** 这一轮在**整份回放序列**里的起始下标；减 `first_seq` 得窗口内位置。 */
  seq: number;
  /** 这一轮轮首行的物理行号（分页游标用）。 */
  row: number;
  /** 提问的首行摘要；只发了图片 / 纯命令回显的轮是空串。 */
  prompt?: string;
  /** 这一轮最后一条带正文的助手消息的首行摘要；还在跑或被中断时是空串。 */
  reply?: string;
  /**
   * 这一轮的工具调用次数与子代理个数（后端整份扫描的副产物，**与分页窗口无关**）。
   *
   * 为什么必须由后端给：轨迹面板按 `items` 切轮，分页时窗口外那几轮一条行都没有
   * ——界面上于是显示「3 次工具 · 3 个子代理」却一行步骤都列不出来（用户截图报的
   * 就是这个：计数有、步骤区空、全 `+0ms`）。
   */
  tools?: number;
  subagents?: number;
}

/** 一轮的注入清单（见 `TranscriptPayload.injection_sets`）。 */export interface InjectionSet {
  /** 这一轮的序号（0 基，按 user 行切）。 */
  turn: number;
  /** 这一轮新写入的注入摘要；**空表示沿用上一轮，没有新增**。 */
  added?: InjectionSummary[];
}

/** 一条上下文注入的摘要（见 `InjectionSet.added`）。 */
export interface InjectionSummary {
  /** jsonl 里的物理行号（与 `TranscriptPayload.rows` 同一套坐标系）。 */
  row: number;
  /** CLI 给的类型名（开集，见 `lib/model.injectLabel`）。 */
  type: string;
  /** 线上落在哪个角色里（`system` / `user`）；可能缺。 */
  role?: string;
  /** 正文的字节数。 */
  size: number;
  /**
   * 这条注入自己写着的**结构化名单**（不从正文解析）：连了哪几个 MCP 服务、
   * 装了哪几个技能、载入了哪几份 AGENTS.md。
   *
   * 只有界面单独成行的三类才有它（见 `lib/injection.INJECT_STANDALONE`）——
   * 其余类型没有实体名，界面上完全不渲染。
   */
  names?: string[];
}

/** 一个子代理的收尾状态（见 TranscriptPayload.subagents）。 */
export interface SubagentState {
  agent_id: string;
  /** 发起它的那次 Agent 调用，用来把状态折回对应的工具卡片。 */
  tool_use_id?: string;
  description?: string;
  /** claude 已收尾。**收尾 ≠ 成功**：成败看通知里的 status。 */
  finished: boolean;
  /**
   * 最后一次请求的 token 总量（prompt + output，CLI 的 `subagent_tokens` 口径）。
   *
   * 后端从子代理自己的转录里读：后台子代理的用量只在 stdout 的 `task_notification`
   * 里，而写进主转录的那条 `<task-notification>` 不带 `<usage>`，重启后就靠这份恢复。
   *
   * **它不是「消耗了多少」**——那是 `total_tokens`，两者差一到两个数量级。
   */
  tokens?: number;
  /**
   * 累计消耗（每次请求的 prompt + output 求和，按 `message.id` 去重）。
   *
   * CLI 自己不给这个数（`task_notification.usage.total_tokens` 同样是最后一份快照），
   * 后端整份扫子代理转录才算得出来。实测一份 97 次请求的审查子代理：单次 232K、
   * 累计 16.4M。界面上报「消耗」必须用它。
   */
  total_tokens?: number;
  /** 子代理转录最后一行的时刻（unix 毫秒）：重启后算「跑了多久」用它。 */
  ended_at?: number;
  /**
   * 这次 Agent 调用**根本没有起来**（CLI 直接回了 is_error）。
   *
   * 典型是并发子代理打满上限（`Concurrent subagent limit reached. …`）。这种调用
   * 没有 agentId、没有转录目录，按 `subagents/*.jsonl` 枚举永远找不到它——只有
   * 后端从主转录的 `tool_use` 里补。`agent_id` 为空，前端靠 `tool_use_id` 认领卡片。
   */
  failed?: boolean;
  /** 这一条确实是 `Agent` / `Task` 调用（前端据此分「子代理」与「后台操作」）。 */
  agent_call?: boolean;
  /**
   * `<task-notification>` 里那句结论（`completed` / `failed` / `stopped` / `killed` …）。
   *
   * **成败在磁盘上只有这一处**，而那条 user 行落在哪一页是随机的。分页把它翻出
   * 窗口之后，前端只剩 `finished` 可用，而那是「收尾 ≠ 成功」的保守值——三个早就
   * 跑完的子代理全都显示成「已停止」、灯不绿（用户截图报的）。所以后端整份扫描时
   * 顺手记下结论，随这一页一起下发。
   *
   * 原样给、不在后端归一：状态词表（`normalize/task.ts` 的 `NOTIFY_STATUS`）是
   * 实时与回放共用的那一张，多一份镜像就是又一次「两个说法」。
   */
  status?: string;
  /**
   * 发起这次 Agent 调用的时刻（unix 毫秒，主转录那条 `tool_use` 的时刻）。
   *
   * 给补建的占位卡用：拿「这一页最后一行」当发起时刻会算出 0 秒（截图里的
   * `41.7M/0s`）。真实时刻只有主转录里有。
   */
  started_at?: number;
}

/** 子代理转录旁的 meta.json（读不到时后端不带这个字段）。 */
export interface SubagentMeta {
  agentType?: string;
  description?: string;
  toolUseId?: string;
  spawnDepth?: number;
  finished?: boolean;
}

/** /api/history/preview 的返回：会话最近一句问与答（侧栏悬浮预览用）。 */
export interface HistoryPreview {
  user?: string;
  assistant?: string;
}

/** /api/history/subagent 的回放数据：子代理对话不在主转录里，走这条旁路。 */
export interface SubagentTranscriptPayload extends TranscriptPayload {
  agent: string;
  meta?: SubagentMeta;
}

/**
 * 老版本软删除留下的残骸（`GET /api/conversations/orphans`）。
 *
 * 旧版本的「删除对话」只写 `deleted` 墓碑、不删转录，于是升级之后这些转录既不在
 * 侧栏里、也没有任何入口能清掉。历史记录页底部把它们列出来让用户自己决定。
 */
export interface OrphanConversation {
  id: string;
  cwd?: string;
  title?: string;
  last_active: string;
  /** 磁盘占用（主转录 + 会话目录整棵树），字节。 */
  size: number;
  messages?: number;
}

/**
 * 一条「记录还在、转录已被 claude 的保留期清理掉」的空壳对话。
 *
 * 与 `OrphanConversation` **方向相反**：那个是「转录还在、记录已删」，清的是文件；
 * 这个是「记录还在、转录已没」，清的是记录（`/api/conversations/lost`）。
 */
export interface LostConversation {
  id: string;
  cwd?: string;
  title?: string;
  last_active: string;
  archived?: boolean;
  /** 已删除墓碑：用户当年删过，转录也早没了。清掉它不丢任何内容。 */
  deleted?: boolean;
}

/** 一个已安装的 claude 版本（/api/claude/status）。 */
export interface ClaudeVersion {
  version: string;
  path: string;
  size: number;
  installed_at: string;
  /** 仍从这个二进制跑的会话数（网关现算）；删除前据此提示会打断几个对话。 */
  in_use?: number;
}

/** 安装任务的阶段；字符串由后端定义，不要改成数字。 */
export type ClaudeJobPhase = "downloading" | "extracting" | "verifying" | "done" | "error" | "cancelled";

export interface ClaudeJob {
  version: string;
  source: string;
  phase: ClaudeJobPhase;
  downloaded: number;
  total: number;
  error?: string;
  started_at: string;
  finished_at?: string;
}

/** claude 平台包的下载源标识（与后端 claudebin.Sources 一致）。 */
export type ClaudeSource = "npmmirror" | "tencent" | "huawei" | "official";

/** 「设置 → 部署」的状态快照。 */
export interface ClaudeStatus {
  /** 本机对应的 npm 平台包后缀，例如 linux-x64、linux-arm64-musl。 */
  platform: string;
  /** 版本目录，方便在 NAS 上排查。 */
  dir: string;
  installed: ClaudeVersion[];
  /** 当前生效版本；空表示没有可用版本。 */
  active: string;
  source: ClaudeSource;
  latest: string;
  update_available: boolean;
  job: ClaudeJob | null;
}

/** /api/claude/check 的返回。 */
export interface ClaudeCheck {
  source: string;
  latest: string;
  versions: string[];
}

/** 技能来源：个人（claude home 下）/ 项目（仓库内）/ claude.ai 同步（只读）。 */
export type SkillScope = "personal" | "project" | "synced";

/** 一条技能（不含正文）。 */
export interface SkillEntry {
  name: string;
  scope: SkillScope;
  /** 取自 frontmatter，claude 靠它决定何时自动加载。 */
  description: string;
  path: string;
  updated: string;
  size: number;
  read_only: boolean;
  /** 非空表示 SKILL.md 存在但读不出来。 */
  invalid?: string;
}

/** 技能正文。 */
export interface SkillDoc extends SkillEntry {
  content: string;
}

/** 一条导入结果（批量导入逐条返回，单条失败不影响其它条）。 */
export interface SkillImportResult {
  /** 来源路径（飞牛导入时有值；本地文件导入时为空）。 */
  path?: string;
  name?: string;
  ok: boolean;
  /** 失败原因原文，界面直接显示。 */
  error?: string;
}

/** /api/skills 的返回。 */
export interface SkillsPayload {
  personal: SkillEntry[];
  project: SkillEntry[];
  synced: SkillEntry[];
  /** 项目技能所属的工作目录；空表示没有可用的工作区。 */
  project_root: string;
  /** 个人技能目录的绝对路径（接口原样给出，排错时用；界面不展示）。 */
  personal_root: string;
}

/** 自动化任务的时间规则（字段组合由 kind 决定，与后端 schedule.Rule 一致）。 */
export interface ScheduleRule {
  kind: "once" | "minutes" | "hours" | "daily" | "weekdays" | "weekly" | "monthly" | "cron";
  /** minutes/hours 的间隔。 */
  interval?: number;
  /** HH:MM，用于 daily/weekdays/weekly/monthly。 */
  time?: string;
  /** weekly 的星期集合（0=周日 … 6=周六）。 */
  weekdays?: number[];
  /** monthly 的日期（1..31，该月没有这一天就落在月末）。 */
  day?: number;
  /** once 的绝对时间（RFC3339）。 */
  at?: string;
  /** 5 字段 cron：分 时 日 月 周。 */
  cron?: string;
  /** IANA 时区；空表示服务器本地时区。 */
  timezone?: string;
}

/** 投递目标：指定对话 / 首次新建后复用 / 每次新建。 */
export interface ScheduleTarget {
  kind: "conversation" | "new-reuse" | "new-each";
  conversation_id?: string;
}

/** 一次投递记录（只确认消息投进了对话，不代表模型执行成功）。 */
export interface ScheduleDelivery {
  at: string;
  conversation_id?: string;
  prompt: string;
  /** 非空表示这次没投出去（工作区失效、会话起不来等）。 */
  error?: string;
}

/**
 * 一条自动化任务的会话设置：到点起会话时按什么起。
 *
 * 与 `BotDefaults` 同一个形状与理由——定时任务投递时没有人看着。空值一律表示
 * 「沿用那一刻的全局默认」，不是「用某个具体值」。
 */
export interface ScheduleSettings {
  /** 权限档位；空 = 沿用全局默认。 */
  permission_mode?: string;
  /** 模型所属提供商；与 model 一起给。 */
  provider?: string;
  /** 模型 id；空 = 沿用全局默认。 */
  model?: string;
  /** 推理档位；空 = 模型默认。 */
  effort?: string;
  /** 会话模式：空 = standard，minimal = 极简，chat = 聊天模式（只联网搜索）。 */
  mode?: string;
}

/** 一条自动化任务。 */
export interface ScheduleTask {
  id: string;
  name: string;
  prompt: string;
  target: ScheduleTarget;
  workspace: string;
  rule: ScheduleRule;
  /** 逐任务的会话设置（模型 / 推理 / 权限 / 模式）；老任务没有这个字段。 */
  settings?: ScheduleSettings;
  status: "active" | "paused" | "ended";
  /** 下一次计划投递时间（RFC3339，UTC）；已结束的任务没有。 */
  next_run?: string;
  updated_at: string;
  created_at: string;
  last_delivered_at?: string;
  last_error?: string;
  deliveries?: ScheduleDelivery[];
}

/** /api/schedules 的返回。 */
export interface SchedulesPayload {
  tasks: ScheduleTask[];
  limits?: { min_gap_seconds?: number; max_deliveries?: number };
}

/** 内置浏览器的一个内核（Chromium / Firefox）。 */
export interface BrowserKernel {
  id: string;
  label: string;
  /** 浏览器自身的版本号（界面展示用）。 */
  version: string;
  /** playwright 缓存目录的后缀（chromium-1243 里的 1243）。 */
  build: string;
  installed: boolean;
  /** 装好之后真的能启动（Firefox 依赖系统 libnss3 的符号版本，可能装得上但起不来）。 */
  available: boolean;
  /** available 为 false 时的原因（截断后的 playwright 报错）。 */
  problem?: string;
}

/** 内置浏览器运行时的状态快照（`GET /api/browser`）。 */
export interface BrowserStatus {
  /** 运行时根目录（用户可以据此手工清理）。 */
  root: string;
  /** 固定的 playwright 包版本。 */
  playwright: string;
  /** runner 脚本与全部内核就绪。 */
  installed: boolean;
  /** 解析到的 node；空表示没找到。 */
  node_path: string;
  node_version: string;
  kernels: BrowserKernel[];
  /** "" | downloading | extracting | installing | done | error | cancelled */
  phase: string;
  progress: number;
  total: number;
  /** 当前动作（「正在下载 Chromium …」），进度条上方那行字。 */
  note: string;
  error: string;
  source: string;
  /**
   * 磁盘上**别的** playwright 版本目录（升级 ccweb 之后留下的）。
   *
   * 运行时按版本分目录：升级二进制之后当前版本那份是空的、`installed` 为 false，
   * 界面这时说「未安装」会让人以为自己记错了。这份列表说明真相，并让用户能把
   * 旧的那份（几百 MB）清掉而保留当前版本。
   */
  stale_versions: string[];
  running: boolean;
  /** 正在跑启动自检：结论还没出来，「可用」这时只是「还没测出问题」。 */
  testing: boolean;
}

/**
 * 内置 Office 运行时的状态快照（`GET /api/office`）。
 *
 * 与 BrowserStatus 是两条独立的功能，不共用类型：Office 没有「内核列表」这一层
 * （只有一个预编译引擎），却有 browser 没有的「引擎后端」（native / wasm）。
 */
export interface OfficeStatus {
  /** 运行时根目录（用户可以据此手工清理）。 */
  root: string;
  /** 固定的 libreoffice-kit 版本（CLI 与 Node API 都在这个包里）。 */
  kit_version: string;
  /** 固定预编译引擎包的版本（与 kit 版本不同步，kit 自己锁的是它）。 */
  engine_version: string;
  /** 当前平台对应的引擎包名；空表示这平台没有预编译引擎。 */
  engine_package: string;
  /** kit 与引擎都在磁盘上。 */
  installed: boolean;
  /** 解析到的 node / npm；空表示没找到。 */
  node_path: string;
  node_version: string;
  npm_path: string;
  /** 自检拿到的引擎后端：native / wasm / unavailable / ""（还没测）。 */
  backend: string;
  /** "" | downloading | installing | done | error | cancelled */
  phase: string;
  /** 当前动作（「正在下载 Office 引擎 …」），进度条上方那行字。 */
  note: string;
  error: string;
  /** 磁盘上**别的** kit 版本目录（升级 ccweb 之后留下的）。 */
  stale_versions: string[];
  running: boolean;
  /** 当前版本占用的字节数（0 表示没装）。 */
  size_bytes: number;
  /**
   * 托管的 Python 库（生成 docx/xlsx/pptx 用）。
   *
   * 与引擎是**两件事**：引擎管「看效果 / 转格式 / 算公式」，Python 库管「生成」。
   * 物理上它们在**同一次安装**里一起落盘（一次点击装齐），但状态要能分开看——
   * 引擎装上了、库没装上时，「能不能生成」的答案是不行。
   */
  python: OfficePython;
  /** 引擎装成功、Python 库没装上时的一句原因；空表示没有这个问题。 */
  python_error?: string;
  /**
   * 中文字体（Noto Serif/Sans CJK SC）的状态。
   *
   * **单独一栏而不是并进 installed**：引擎是引擎、字体是字体。引擎装好、
   * 字体没装时中文文档会整页豆腐块（LibreOffice 的替换链只认字族名能解析到的
   * 字体，而 NAS 上通常没有中文衬线字体），而 `installed` 仍然为真。
   * 没接字体管理器时这个字段缺席。
   */
  fonts?: OfficeFonts;
}

/** 托管中文字体的快照（`OfficeStatus.fonts`）。 */
export interface OfficeFonts {
  /** 钉住的 fonts-noto-cjk 包版本。 */
  version: string;
  installed: boolean;
  running: boolean;
  /** 最近一次安装失败的原因。 */
  error?: string;
  size_bytes: number;
}

/** 托管 Python 库的快照（`OfficeStatus.python`）。 */
export interface OfficePython {
  installed: boolean;
  /** 我们自己定的运行时版本号（改它 = 让所有人重装）。 */
  version: string;
  /** 托管解释器路径；未安装时为空。 */
  python: string;
  /** 建 venv 用的基础 python3；空表示这台机器没有可用 Python。 */
  base_python: string;
  /** 固定的包表（名字 → 版本）。 */
  packages: Record<string, string>;
  size_bytes: number;
}

/**
 * 命令沙箱依赖（bubblewrap）的状态。
 *
 * 开关本身是设置项（`settings.sandbox_enabled`），这里只回答「这台机器上装没装、
 * 能不能跑」。两者要能各说各话：沙箱开着但依赖缺失时，界面必须能解释清楚为什么
 * 权限菜单退回原生那几档。
 */
export interface SandboxStatus {
  /** 现在能跑起 bwrap（已安装且 `bwrap --version` 通过）。 */
  available: boolean;
  /** 解析到的 bwrap 绝对路径；不可用时为空。 */
  path: string;
  /** `bwrap --version` 的原始输出。 */
  version: string;
  /** 这份 bwrap 由本应用托管（在数据目录下），不是系统的。 */
  managed: boolean;
  /** 托管目录（安装落点）。 */
  dir: string;
  /** 不可用的原因，可直接显示。 */
  note: string;
}

/**
 * 托管语言运行时的状态快照（`GET /api/runtimes`）。
 *
 * 这两样东西以前都靠系统 PATH 里碰巧存在的那一份：node 来自应用商店的
 * nodejs_v24（卸了就让内置浏览器与 Office 引擎全残），python3 来自 Debian 的
 * EXTERNALLY-MANAGED 解释器（模型 pip 装什么都得 --break-system-packages）。
 * 现在钉版本、校验摘要、落在数据目录下，**不回退系统**。
 */
export interface RuntimesStatus {
  root: string;
  /** 这台机器能不能托管（目前只支持 linux x64/arm64）。 */
  supported: boolean;
  node: RuntimeNode;
  python: RuntimePython;
  /** 三个步骤各自的进度 / 错误（互不影响）。 */
  install: RuntimeInstall;
  /** **任一步骤**在跑——据此决定要不要轮询。 */
  running: boolean;
  /** 「该装而没装」——对话页顶部据此挂常驻提示。 */
  needed: boolean;
}

/** 可独立安装的步骤。与后端 runtimebin.Target* 同值。 */
export type RuntimeTarget = "node" | "python" | "libs";

/**
 * 某一步骤的安装快照。三步各报各的：它们下载的东西不同（node tarball /
 * CPython 归档 / PyPI wheel），失败原因也不同。做成一条流水线时，一次库装失败
 * 会把装好的 node 一起清掉、三行全退回「未安装」。
 */
export interface RuntimeJobStatus {
  /** "" | downloading | extracting | installing | done | error | cancelled */
  phase: string;
  note: string;
  error: string;
  running: boolean;
}

export interface RuntimeInstall {
  node: RuntimeJobStatus;
  python: RuntimeJobStatus;
  /** venv 里那几个 Office 库。 */
  libs: RuntimeJobStatus;
}

export interface RuntimeNode {
  version: string;
  installed: boolean;
  path: string;
  /** 官方 tarball 自带的 npm。 */
  npm_path: string;
  /** `node -v` 的实测输出；与 version 对得上才可信。 */
  version_actual: string;
  size_bytes: number;
  /** 当前钉死版本没装、但磁盘上还留着旧托管版本时的旧版本号（升级 ccweb 之后）。 */
  outdated_version: string;
}

export interface RuntimePython {
  uv_version: string;
  py_version: string;
  /** uv 可执行路径。 */
  uv_path: string;
  installed: boolean;
  path: string;
  /** Office 那几个库所在的 venv 解释器——模型该用的就是它。 */
  venv: string;
  venv_installed: boolean;
  size_bytes: number;
  /** 与 RuntimeNode.outdated_version 同义：磁盘上只有旧托管解释器。 */
  outdated_version: string;
}

/** IM 机器人（BOT 页）：钉钉 / 飞书 / QQ 官方机器人。 */
/** 机器人收到消息时，新对话用的默认设置。 */
export interface BotDefaults {
  /** 默认工作区（绝对路径，必须已授权）。空 = 还没配好，收到消息会回一句提示。 */
  workspace?: string;
  /** 默认权限档位；空 = 沿用设置里的全局默认。 */
  permission_mode?: string;
  provider?: string;
  model?: string;
  /** 推理等级；空 = 默认。 */
  effort?: string;
  /** 会话模式（standard / minimal / chat）；空 = standard。 */
  mode?: string;
  /**
   * 单聊里发带按钮的审批卡（群聊永远只提醒，不发按钮）。
   *
   * 默认关闭：IM 里没人看的时候，一张挂着的审批卡会把 CLI 卡住（进程与内存都占着）。
   */
  approve_in_chat?: boolean;
  /** 入站媒体的预算（单个字节上限 / 一条消息最多几个）；零值用默认（10 MiB / 9 个）。 */
  media?: { max_bytes: number; max_items: number };
}

/** 收到过消息的聊天（后端自动记下来，用户不用填 openid）。 */
export interface BotBinding {
  id: string;
  bot_id: string;
  /** 平台侧聊天 id（钉钉 conversationId / 飞书 chat_id / QQ 的 group_openid 或 user_openid）。 */
  chat_id: string;
  /** group / single。 */
  kind: string;
  /** 平台上的聊天名（群名或对方昵称），只用于展示。 */
  title?: string;
  /** 这条聊天里最后说话的人（平台侧 id），审批通知按它寻址。 */
  user_id?: string;
  /** 这条聊天单独指定的工作区（覆盖机器人默认）；空 = 用默认。 */
  workspace?: string;
  /** 机器人自己建的那条对话，首次投递后才有。 */
  conversation_id?: string;
  created_at: string;
}

/** 访问控制：谁能跟机器人说话、能不能用聊天命令。 */
export interface BotAccess {
  /** open（默认，允许所有人）或 allowlist（只允许白名单）。 */
  mode?: string;
  /** 允许的发送者平台 id（飞书 open_id / 钉钉 userId / Telegram 数字 id…）。 */
  allowed_users?: string[];
  /** 允许的聊天 id（群聊 / 单聊）；留空表示不限聊天。 */
  allowed_chats?: string[];
  /** 群聊触发方式：mention（默认，@ 或回复机器人）或 all（群里所有消息，目前仅 Telegram）。 */
  group_mode?: string;
  /** 关闭聊天命令（/stop /help /new /status）。 */
  deny_commands?: boolean;
}

/** 飞书用户身份授权状态（只给状态与显示名，token 永远在后端）。 */
export interface BotLarkUser {
  /** 授权是否仍然可用（access 未过期，或 refresh_token 未过期）。 */
  authorized: boolean;
  /** 是否启用「回答用授权用户身份发送」（飞书显示智能体代发标识）。 */
  enabled: boolean;
  needs_reauth?: boolean;
  name?: string;
  open_id?: string;
  refresh_expires_at?: string;
}

export interface BotInfo {
  id: string;
  /** dingtalk / lark / qq。 */
  platform: string;
  /** 只对飞书有意义：feishu（open.feishu.cn）或 lark（open.larksuite.com）。 */
  domain?: string;
  label: string;
  app_id: string;
  /** 密钥是否已设置。密钥本身**永远不回传**。 */
  secret_set: boolean;
  /** 脱敏串，只用于判断「有没有变」。 */
  secret_mask?: string;
  enabled: boolean;
  /** connecting / online / offline / error。 */
  state: string;
  last_error?: string;
  last_active?: string;
  /** 收到消息时新对话用的默认设置。 */
  defaults: BotDefaults;
  /** 访问控制（白名单与聊天命令开关）。 */
  access?: BotAccess;
  bindings: BotBinding[];
  /** 这个平台能不能发卡片按钮（= 能不能在聊天里审批）。 */
  supports_actions?: boolean;
  /** 飞书：用户身份授权（智能体代发）状态。 */
  lark_user?: BotLarkUser;
}

export interface BotsPayload {
  bots: BotInfo[];
  /** 后端支持接入的平台 id。 */
  platforms: string[];
}
