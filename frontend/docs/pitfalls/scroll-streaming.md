# 滚动跟随 / 流式渲染 / 订阅粒度

> 从 frontend/AGENTS.md「不可破坏的约定」拆出（规则 36、37、38、39、40、41）。每一条都已在代码里修好——**别改回去**。

36. **速度计报整会话 decode 吞吐（对齐 DSH 的 `sessionStats`），持久化、不设 TTL**
- 底栏那个 `tok/s` 是**整会话累计**：`throughput(snap) = decodeTokens ÷ (decodeMs / 1000)`。
  DSH 的底栏速度来自 host 侧 `sessionStats` 投影（`decodeMs` / `decodeTokens` 折自持久日志里
  的 chunk 时间戳，随投影缓存持久化，重启后重算/还原）。claude 转录里**没有首字时间**，
  所以本项目的等价物是后端 `gateway/session_stats.go`：从实时 `stream_event` 帧量每请求的
  「首 token → message_delta」，**每量到一次样本就把增量落盘**（不等 `result`，否则
  回合进行中刷新页面时转录里还没有统计、速度又消失），进程关闭时收尾；数据累进
  `conversations.json` 记录的 `session_stats`（`conversation.Store.AddSessionDecode`）。
- **前端不再自己算速度 / 用量**：`gateway/usage_state.go` 把 `session_stats` 与 host
  用量投影合成一份，随 `conversation.usage` 推送、`session.snapshot`、转录响应与列表
  下发；`UsageSnapshot.decodeMs/decodeTokens` 直接是 host 给的值。`lib/usage.ts` 只做
  `throughput` 的除法与格式化（不再有 `applyUsageMessage` 流式累计、`mergeUsage` 取大、
  `speedSamples` 滚动窗口、`genMs/genTokens` 兜底或 `settleTurnUsage`——旧快照缺
  decode 就不显示速度，下一条已结算请求会补回来）。
- 口径与后端 `ObserveCLIFrame` 唯一一份：分母只算 decode（第一个非空增量 →
  `message_delta`）；缺失 `thinking_delta` 的中转退回 `message_start`；上游合并下发
  （超过 `MAX_GENERATION_TPS`）不计入；同一次请求连发多条 `message_delta` 时替换本次
  请求的贡献；子代理帧（`parent_tool_use_id` 非空）不混进主会话。
- **不要再加回 30 分钟 TTL /「只报此刻」/「最近几次请求滚动窗口」**：底栏那一行是
  「N 轮 · 会话累计 · tok/s」，重启 / 隔天重开之后必须还是同一个数。
- 上下文占用 / 会话累计同理由 host 投影负责（只认已结算请求，见
  `docs/pitfalls/frontend-streaming.md`）；`UsageStats` 的合计 / 输入 / 输出读
  `UsageSnapshot.sessionInputTokens/sessionOutputTokens`。

37. **轨迹跳转的锚点**
- `MessageList` 的 `data-item-id` 以前只给「非过程行」，而轨迹面板绝大多数步骤
  （工具、思考）都在过程里：点一行永远找不到目标，两次重试后按 `pendingJump.fallback`
  退到**轮头**，用户看到的就是「点了跳到这一轮开头」。
- 现在三处都有锚点：过程组里的**每一行**带 `data-item-id`；过程组的**组根**带
  `data-item-ids="a b c"`（组收起时子行没有 DOM，至少落在组头上——「这一步在这里面」，
  比退到轮头诚实）；连续的思考块合并渲染，也带 `data-item-ids`。
  `scrollToItem` 两种属性都查（`[data-item-ids~="id"]` 按空白分词）。
- 固定文案（「模型请求」「系统事件」「用户中断」…）由 `lib/trace` 只给 `labelKey`，
  文字在 `TracePanel` 里 `t()` 出：`label` 是数据自带的名字（工具名 / 模型名 / CLI 写的
  人话），不能把界面文案塞进去，否则英文界面里混进中文。
- `TracePanel` 只在 `active` 时订阅 `items[sid]`（否则返回同一个 `EMPTY` 引用）：
  标签只是 `hidden` 不卸载，不这么做的话没在看的轨迹也会对**每一条流式帧**把整轮
  `traceTurns` 重算一遍。
- **点一步之后要把挡路的侧栏收掉**（`TracePanel` 的 `onJump` → `RightSidebar.closeOnJump`）：
  对话区在背后已经滚过去了，但移动端是抽屉、桌面可以全屏，两者都整块盖在对话上面——
  不收的话用户看到的就是「点了模型请求/工具/步骤，什么都没发生」（截图复现过）。
  只有 `!docked || fullActive` 才真的 `onClose()`：停靠模式下侧栏本来就不遮挡对话区，
  这时收起来反而把用户正在看的那一页轨迹藏掉。
  **没有 `itemId` 的段（还在跑的请求、纯系统事件）也要通知**：它本来就不会滚，
  但手势一样是「回对话区」，什么都不做同样读成点空了。
  切轮次、子代理的「对话」入口**不触发**——那两个动作不离开这一页。


38. **`starting` 与 `openSeq`：意图序号，不是布尔标记**
- **`starting` 由计数派生**（`startingCount`，store 模块级）：新建与打开可能同时进行，
  布尔值会互相覆盖——一方结束就把另一方的「启动中」也关掉，或者反过来**永久卡在 true**
  （同一条对话被并发打开时最容易复现：第二次走「已经在起」的分支，它从不写 `starting:false`，
  而第一次的 finally 又因为序号变了跳过清理）。输入框与「新对话」按钮一起禁用，只能靠
  再打开另一条对话自愈。
- **改 `activeId` 的动作都要参与同一个 `openSeq`**：`openConversation`、`createSession`、
  `archiveConversation`、`deleteConversation`。只有 open 参与的话，冷启动 `--resume`
  期间点「新对话」或归档当前对话，迟到的回包会把用户抢回旧对话，甚至 `connect` 上一条
  刚归档的会话（`recoverSession` 会按 `--resume` 把进程重新拉起来）。
  `connect` 与 `set({error})` 同样要过这个序号：迟到的失败不该盖在当前对话上。
- **「已归档不能打开」的闸门在 store**（`openConversation` 里的 `conv.archived`），
  不只侧栏与历史记录页那两个入口：定时任务页、断线重试都能走到这条路上。
  文案只留一份（`lib/conversations.ARCHIVED_NOTICE_*`），两个页面留早退只是为了
  别先做一堆准备工作（目录授权、刷新列表）再被拦下。
- **乐观更新要作废在途的列表刷新**（`conversationsSeq += 1`）：归档请求发出之前发出、
  之后才回来的那份列表会把 `archived:false` 写回来，「隐藏已归档」下那一行重新冒出来。
  归档还要顺手把 `live` 改掉（后端会结束进程），否则那一行会按 `conversationStatus`
  继续画「进行中」绿点，直到后台刷新回来。


39. **对话区的滚动与底部跟随：归因，不是方向**
- 跟随意图在 `lib/scrollFollow.ts` 的 `ScrollFollow` 里（`MessageList` 持有一个实例）。
  判据是「相对**上一次确认过的位置**有没有动」：
  `movedByReader = |top - min(observed, floor)| > 0.5`。那个 `min(observed, floor)` 不能删：
  内容变短（收起一轮的过程、折叠卡片、图片换成真实尺寸）时浏览器把 `scrollTop` 夹到
  新的底部，`min` 让差值为 0，于是不会把这次 clamp 读成「读者往上滚」。**不要退回
  「top 比上一次小就是上滚」**——踩过，表现是「一轮跑完过程一收起，右下角突然冒出
  『回到底部』，之后的回复再也不跟」。
- **程序化写入一律走 `follow.pin` / `follow.jump`**：它们会把落点登记成归因基准。
  裸写 `el.scrollTop = …` 会让下一次 scroll 事件拿旧基准去比，位移被算成读者移动。
- **消息滚动区必须 `overflow-anchor: none`**（`.dsh-chat-scroll`）：浏览器自带的 scroll
  anchoring 会在内容变化时偷偷改 `scrollTop`，而我们的贴底跟随也在写同一个值——两个写者
  抢一个位置，流式内容每帧长高时就是抖动。DSH 的 `ChatView.module.css` 同样这么设。
  **只加在消息区**，不要加到 `.dsh-scroll`：代码块与侧栏是纯内容滚动容器，
  它们正需要浏览器锚定来保位。
- **消息滚动区还要 `overscroll-behavior-y: none`**（`.dsh-chat-scroll`）：`.dsh-scroll`
  的 `contain` 只挡「滚到头之后把外层页面带走」，**本层自己的过度滚动（iOS 的橡皮筋
  回弹）照样播**——甩到头那一下会弹一截再弹回来，用户原话是「滚动起来看着不利索」。
  `none` 连本层回弹一起关掉，与 DSH 的 `ChatView.module.css` 同口径。只写 y：x 那半
  本来就被 `overflow-x-hidden` 关着。**不要改回 `contain`**（改回去就是回弹回来）。
- **贴底的写入都在 layout 阶段**：首次挂载、切对话（`resetKey`）在绘制前就 `pin`；
  每次 commit 的「跟随 / 保位」也在 `useLayoutEffect`。用 `useEffect + rAF` 会先画出
  中段再跳到底（长对话闪一帧），流式输出也慢一帧。
- **不贴底时按语义锚点保位**：`anchor` 记「视口顶部第一行 `data-item-id` + 它的偏移」，
  在「内容变短」和「加载更早」之后按它还原。不要用「距底部距离」——它把上方变高与
  下方变短混成一个数，历史里有图片/代码块延迟撑高时会漂。
  `captureAnchor` 用二分读 rect（行按文档序、底边单调），只在结构变化或内容变短时刷新；
  流式纯内容增长不刷新（否则每帧一次全树查询 + 二分读几何）。
- **「加载更早」是「我要往上读」**：展开后 `follow.release()` + 按锚点还原，不能钉到底部
  （刚展开的内容全在视口上方）。判据是 `limit` 变大，不是 `hidden` 变大——`hidden`
  是「被截掉的条数」，加载更早会让它变小。
- **本地「加载更多」按轮推进，不能固定加 80 条**：`windowStart` 的切点只落在轮首，而
  一轮（用户消息 + 思考/工具卡片 + 回复）经常超过 80 条。固定 `+VISIBLE_STEP` 后原始
  切点仍在同一轮里，`windowStart` 又退回同一个轮首——点击看起来毫无反应，要连点几次
  跨过轮界才露出上一轮；最后一轮比 `limit + 80` 还长时更是每次点击都空转。现在走
  `lib/turns.nextOlderLimit`：至少露出当前起点之前的一整轮，不足一批条数就继续往前
  凑够；没有轮头的兜底才按条数前进。后端拉回新页时 `limit` 也要盖过加载后的总条数，
  否则 `hidden === 0` 若原本是取整出来的，新页仍可能被窗口挡掉一截。
- **按住滚动区期间暂停跟随**（`press`）：长按选文本时内容还在流式增长，推着走会让选中
  跑掉。松手时手指没动过就恢复跟随并贴底（轻点一下不该从此不跟随），动过就按落点重新
  判断。滚轮往上滚立即 `release()`，但**嵌套滚动区**（`pre` / `.code-scroll` /
  `.dsh-scroll`）里的滚轮不算——那里滚的是卡片自己。
- **触屏手势必须活到 `touchend`，`pointercancel` 不是松手**：触摸滚动一开始（滚动交给
  compositor 之后）、以及长按选择手势，浏览器都会发 `pointercancel` 且**不再补
  `pointerup`**。`press` 是三条贴底写入（items 的 layout effect、内容 ResizeObserver、
  容器 ResizeObserver）**唯一的守卫**；一旦在这一刻被清空，整段滚动过程中流式内容每长高
  一帧就把 `scrollTop` 写回底部——手指每滑几像素被吃掉，`onScroll` 的归因又因为落点落在
  24px 容差内把 `following` 判回 true，越滚越回底。手机上表现就是**消息一直往底部撤回、
  抖动**，只有一帧滑过 `BOTTOM_SLOP` 才滚得动（「使劲滚还是能滚，不是彻底阻塞」）；
  鼠标看不出来是因为滚轮走 `onWheel` 直接 release、一滚就是几十像素。
  所以 window 监听分两套：`pointerup` / `blur` 结算**鼠标与笔**，`touchend` /
  `touchcancel` 结算**触屏**（`press.touch` 由 `pointerdown` 的 `pointerType` 决定）。
  `touchend` 万一没来（WebView 吞事件）由 `pressTimer`（10s）兜底，否则跟随永久暂停。
- **松手结算只有真到底（≤2px）才恢复贴底**，不套 `BOTTOM_SLOP`：那个容差是给「程序化
  写入被 clamp」留的余地，用在松手上就变成「轻滑十几像素松手又被拽回底部」。不恢复时
  `follow.release()` + `follow.reset(top)`（登记落点，别让下次 scroll 把这段位移再算成
  读者移动），右下角出现「回到底部」；读者自己滚回底部由 `onScroll` 的归因恢复。
- **阅读手势要覆盖没有 pointer 事件的来源**（`MessageList` 挂到滚动区上的 `keydown` /
  `beforematch`，对齐 DSH `use-chat-viewport.ts` 的 `READING_INTENTS`）：
  - **`keydown` 只认滚动键**（`SCROLL_KEYS`：方向键 / PageUp / PageDown / Home / End /
    空格）。键盘翻页完全不走 pointer，只看 `pointerdown`/`wheel` 的话读者按 PageUp 翻上去、
    流式内容照样把他拽回底部。**焦点在 `input`/`textarea`/`contenteditable` 里时跳过**
    ——那里按方向键是在移动光标，不是阅读。
  - **`beforematch`**：浏览器 Ctrl+F 页内查找命中会自己滚动过去，它改视口却没有任何用户
    手势，不接的话贴底跟随会跟它抢位置。
  - **`touchstart` 不用单独接**：触屏按下一定先有 `pointerdown`，DSH 那五路里它是冗余的。
- **滚动收尾用原生 `scrollend`，没有才退回 150ms 定时器**（`supportsScrollEnd()`）：
  长惯性滚动超过 150ms 时定时器会在还没停时就"补"一次，把还在动的时刻当成停手去刷锚点。
  支持情况（2026-11）：Chrome/Edge 114+、Firefox 109+、**Android System WebView 114+**
  （Play 独立更新，实际设备都远超）；**Safari/iOS 要到 26.2**，而 iOS 的 WKWebView 版本
  锁死在系统版本上——所以退化路径必须留着。
  `supportsScrollEnd()` **每次现问、不缓存成模块级常量**：**jsdom 声称支持却从不派发**，
  测试要在加载之后把它抹掉（`test-setup.ts` 的 `__ccwebNoScrollEnd`），缓存的话 import
  那一刻就定死了。踩过：一个「收起后保位」的用例因为收尾永远不发生而挂。
- **跳转（轨迹 / 刻度）后解除跟随**：落点离底部超过容差就 `release()`，否则下一帧
  流式内容会把视口拽回底部（「点了闪一下又弹回最新」）。
- 「回到底部」用即时定位（`pin`），不写 `smooth`：它可能跨几百条消息，动画期间跟随会
  直接改写 `scrollTop`，打断成瞬移。
- **触屏的「回到底部」与跳转必须过 `withMomentumStopped`，而且按钮要在
  `pointerdown` 就跳**（`lib/scrollFollow`）：触屏甩一下之后惯性跑在**合成器线程**上，
  这期间 JS 写的 `scrollTop` / `scrollTo` 会被丢弃或被随后几帧覆盖（iOS WKWebView
  的明确行为，Android WebView 同理）；而惯性中的**第一次点按**又常被浏览器当成
  「刹车」先吃掉，`click` 根本不派发。两个症状合起来就是「点回到底部没反应、得点
  第二下」，或者「跳到底又被惯性拖回去、按钮重新冒出来」。
  `withMomentumStopped(el, write)` 把 `overflow-y` 摘成 `hidden`、强制一次布局、
  **在 hidden 期间执行写入**、再放回原值——容器在那一瞬间不是滚动容器，惯性随之
  终止，`scrollTop` 不受影响。顺序不能反：先恢复再写，那一帧在合成器眼里又是「可以
  惯性」的。**要发起新的 `smooth` 滚动时反过来：不传 `write`、只刹惯性**（滚动性在
  hidden 期间被摘掉，动画还没起步就被取消，「点了刻度条没反应」）。`pointerdown`
  提前跳只给 `touch`/`pen`，鼠标仍走 `click`（拖走取消的语义要留着）；触屏这一路
  不会和 `click` 重复执行——但**按钮不能在按下当场卸载**（`fabHeld`）。
  原地卸载的话，手指抬起时那次 `click` 会按指尖位置重新做命中判定，落到按钮已经
  让开的那一格上；往上翻着读历史时那一格往往正好是一条过程行（「已完成」收起行、
  一条思考），于是它的 `onClick` 被触发——**「点了回到底部，思维链却自己展开了」**，
  手机上必现。原先这里写着「按下时目标被移除后浏览器不派发 click」，那只是部分引擎
  的行为，WebView 不保证。
  保留的是**同一个元素**（不是另插一层挡板）：触摸时指针隐式捕获在按下那一刻的目标
  上，`click` 派发回同一个元素，既不会穿透到下面的正文，也不依赖「挡板有没有在
  `pointerup` 之前渲染出来」。它只变透明、出无障碍树与 Tab 序列，**但不能加
  `pointer-events-none`**——那正是把点击放回正文里。`click` 到达就卸载；`click` 真不来
  时由**松手之后**那条 0ms 兜底收掉（**不能按下就起算**：按住超过兜底时间按钮会先卸载，
  抬起时那次 `click` 又落回下面那一行，同一个 bug 换个路径复现）。
  **对照 DSH（`@deepseek-ai/dsh-client-ui-chat` 0.2.3-alpha.3）**：它的
  `ChatView.tsx` 那颗 `toBottom` 只挂 `onClick`，`use-scroll-follow.toBottom` 就是
  `scrollTop = floor`，**完全没有处理惯性**——同一个坑它也在。真正值得抄的是它的
  `jump`：浏览器发起的平滑动画进行中，赋 `scrollTop` 会被那个动画覆盖，必须
  `scrollTo({behavior:'instant'})` 才中断得掉。
- 新增任何滚动写入前先回答三件事：这次位移是谁造成的？程序化写入登记基准了吗？
  它在 layout 阶段还是 effect 阶段？


40. **订阅粒度决定流式成本**（三处踩过的地方，改回去就是「边输出边滚有点黏」）
- **侧栏不订阅 `s.items`**。它不渲染消息，只用消息流回答两件事：这一行叫什么
  （首条用户消息前 48 字）、这条是不是还没发过消息的空对话。直接订阅整份 Record 的话，
  任何会话的任何一帧增量都会换掉外层引用，整个侧栏跟着重渲染（60 条对话实测
  **6.6ms/帧**，与消息区那份 5.6ms 叠加正好吃掉 16.7ms 的帧预算）。
  现在走 `lib/titles.conversationSignatures` 投影成 `Record<sid, string>`，配
  `useShallow` 按字符串比较——流式期间一个字节都不变，实测降到 **0.28ms/帧**。
  **投影的值必须是字符串**：`useShallow` 只做一层浅比较，selector 现造 `{...}` 每个值
  都是新引用，等于没做（同 `TopBar.EMPTY_ACTIONS` 那条）。
  **`items.length` 要编进签名**：`isNewChat` 用它判断「首条消息发出去没有」，漏了的话
  新对话发出第一条消息后，侧栏那一行还写着「新对话」。
- **组件只订阅自己那条会话的数组**：`ChatPane` / `PermissionPanel` 用
  `s.items[activeId] ?? EMPTY_ITEMS`，`EMPTY_ITEMS` 是**模块级常量**（selector 现造
  `[]` 会让「没有消息」每次都是新引用，`useMemo` 与 zustand 的相等判定双双失效）。
- **流式增量按帧合并**（store 的 `streamQueue`）：`--include-partial-messages` 下每个
  token 一帧，而浏览器一帧只画一次。只有 `content_block_delta` 能进队列，
  **其余帧先 flush 再同步应用**——`assistant` 到达时会「摘掉流式气泡按块重建」，
  抢在一批增量前面落地会把它们补到错误的位置；`result` 要立刻收光标；审批晚一帧
  就是「点了没反应」。去重与水位**逐条登记**（在 flush 那一刻），只登记最后一条的话
  重连补发会把整批当成「已处理」跳过。`flushStreamQueue` 内部要置 `flushingStream`，
  否则逐条调回 `applyEvent` 时又命中入队分支，自己排自己永远落不了地。


41. **高亮是纯加速，时机在空闲**
- `highlightLines` 有 LRU 缓存（`HIGHLIGHT_CACHE_MAX` 条，键是 `语言 + 原文`）：
  同一段代码会被反复分词（展开/收起、滚出再滚回、切档位、正文与工具卡片各一份），
  热身后约 0.2ms/行，200 行就是 40ms。**流式块不进缓存**：它每帧都在长，键跟着变，
  只会把有价值的条目挤出去。
- `warmUpHighlighting` 走 `requestIdleCallback`（3 秒兜底，没有这个 API 时 1200ms）：
  shiki 那块 400KB 比入口包的一半还大，`setTimeout(0)` 等于在首屏刚画完那一帧抢带宽。
  代价是「用户恰在这几秒里打开一段代码」会先看到纯文本——这是刻意取舍，语法到位后
  由 `subscribeGrammarLoaded` 重渲染。
- **测试里高亮默认关掉**（`test-setup.ts` 的 `__ccwebNoHighlight`，与 `__ccwebNoScrollEnd`
  同一个模式）：shiki 是懒加载的，chunk 到位后 `useSyncExternalStore` 把所有代码块从
  纯文本重渲染成一堆 token `<span>`。别的文件里断言纯文本的用例（`getByText("ls -la")`
  这类）就会随 chunk 何时回来而**偶发翻红**（全量跑与单文件跑时机不同）。
  `highlightLines` 开头遇到这个开关直接返回 `undefined`（渲染纯文本、DOM 稳定）。
  要测高亮本身的用例——`highlight.test.tsx`、`ToolCardHost` 的「命令名被分词着色」、
  `PermissionPanel` 的「命令带语法着色」——自己把开关置 false（并 `await loadHighlighter()`
  或 `waitFor`），`finally` 里恢复。**新增测高亮的用例要按同一份来**，别让别的用例
  替它付代价。
- **`measureTurns` 的轮次签名不要拼字符串**：`turns.map(id).join("|")` 每帧分配几百个
  临时字符串，只为得出「和上次一样」。存一份 id 数组副本逐项早退，零分配。



42. **「打开对话时要不要接实时流」不能只看本地 `sessions` 快照**
- 症状（用户报的）：「本设备进入一个没有进程的对话，然后在其他设备或通过 IM 发送消息，
  在本设备上只能看见计时器，看不见实时对话」。**与机器人无关**，普通对话一样中招。
- 根因：`openConversation` 判「这条对话有没有进程」读的是本地 `sessions`（上一次
  `GET /api/sessions` 回来的样子）。进程完全可能在它**之后**才起来——别的设备发消息
  （`POST /api/session`）、IM 机器人（`DeliverBotChat`）、自动化任务
  （`DeliverScheduledTask`）都不经过本机。按旧快照判成「没进程」就**一条 WS 都不连**：
  转录回放是磁盘那一刻的样子，之后模型吐的正文、`result`、后端广播的 `prompt.echo`
  全部收不到；而 `states` 又被列表带来的 `busy` 点亮，界面上就是「只有一个自己走字的
  计时器」，要刷新整页（重建 store → 重放转录）才看见。
- 现在三个来源依次退让，缺一不可：① `conv.live`（对话列表那一行，后端每次现算，
  而且「别处起进程」会由 `conversation.state` 推送即时写到它上面）；② 本地 `sessions`；
  ③ 都说不清时问一次 `GET /api/sessions`（`sessionLiveOnServer`，顺手把 `sessions`
  对齐）。**失败按「没进程」处理**：连一条 404 的 WS 会让客户端按退避无限重连。
- **`conversation.state` 的 `live: true` 是「别处起进程」唯一会到本机的信号**：
  收到且 `id === activeId` 就 `ensureLiveConnection`。`refreshSessions` /
  `reconcileLive` 落地后也各补一次 `adoptLiveSession`（只认 `activeId`，否则每个后台
  任务都会挂一条 WS）。
- `ensureLiveConnection` **不能一律「关掉重连」**：这条路径每轮状态迁移都会走
  （busy → ready → busy），一律重连等于每轮把实时流打断两次。三种情形分开：
  健康连接（`alive`）什么都不做；`connecting` / `reconnecting` 也不动（客户端自己会
  接上，插一脚只是把刚发出去的握手扔掉）；**半开**（`readyState` 还是 OPEN、一个字节
  都不过）才摘掉重连——`clients.has` 会把它当成「已经连上了」，不摘就永远没人再连。
- 回归：`src/store/openConversationLive.test.ts`（含用户报的完整序列：先进入无进程对话
  → 别处起进程的推送到达 → 必须接上；以及「推送先于打开到达」的对称情形）。
