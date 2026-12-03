# Session pool

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 常驻会话数（设置 → CLI 的「常驻会话数」）

- **这是设置项，不是环境变量**（`settings.MaxSessions`，默认 8，范围 **6–12**，
  界面步进 **2**）：原来的 `CCWEB_MAX_SESSIONS` 已删除。与「TCP 端口 = 设置项」、
  空闲回收同一条规矩——两处都能配只会让人猜哪个先生效。
- **它在 `manager.createWith` 里现读**（`settings.Store.MaxSessions()` → `manager.maxSessions()`），
  不是启动快照：改完对下一次新建会话生效。`store` 为 nil（单测装配）时才回落到
  `settings.DefaultMaxSessions`。
- **降上限不踢会话**：已经在跑的不动，只是新建会拿到 `ErrTooMany`（网关回 409，
  文案带「当前上限 N」）。要立刻腾出位置得靠空闲回收或用户主动关会话。
- **步进只约束界面**：`settings.StepMaxSessions` 只用于 ± 按钮，手改配置文件写 7 仍然有效；
  前端 `bumpSessions` 与 `bumpIdle` 同一套算法——先把当前值归到最近档位，再挪一档。
- 单会话约 176 MB：这是把范围夹在 6–12 的唯一理由，不要再放宽成输入框。

## 空闲会话回收（设置 → CLI 的「空闲回收」）

- **这是设置项，不是环境变量**（`settings.IdleMinutes`，默认 10，范围 **5–60** 分钟，
  界面步进 **5** 分钟）：与「TCP 端口 = 设置项」同一条规矩，**不要**再加
  `CCWEB_IDLE_TIMEOUT` 之类的环境变量——两处都能配只会让人猜哪个先生效，
  而且启动快照改了要重启才生效，与界面上的即时性自相矛盾。
- **步进只约束界面，不做后端校验**：`settings.StepIdleMinutes` 只用于 ± 按钮，
  手改配置文件写 7 分钟仍然有效（回收本来就按分钟算）。前端 `bumpIdle` 是
  「先把当前值归到最近的 5 的倍数，再挪一档」，不是 `当前值 ± 5`——否则
  手改成 7 之后按一次会落到 12。不做输入框：5–60 只有 12 档，点几下比键入快，
  也不用处理「7.5 / 空 / 越界」这些边界。
- **阈值每次扫描现读**（`settings.Store.IdleMinutes()` → `manager.idleTimeout()`）：
  `Manager.cfg` 是启动时的快照，按它回收的话界面上改完不生效。`store` 为 nil 只出现在
  单测装配里，那时才回落到 `settings.DefaultIdleMinutes`。
- **扫描周期固定 1 分钟**（`manager.reapLoop`），所以实际回收发生在「阈值 ~ 阈值+1min」之间。
- **只回收 `StateReady` 的会话**：`busy`（正在跑，含审批挂起）与 `starting`（握手中）一律不动——
  审批挂起时状态是 `busy`，即使 `LastActive` 过去几小时也不会被回收（见 [`4.2`](./protocol-approval.md) 的内存占用那条）。
- **新建的空对话不参与回收**（`session.IsBlank`）：`--session-id` 新开的进程在 CLI 那边
  没有转录、也没有上下文，回收之后「下次打开重新接上」根本不成立——用户回到那一页只会
  看到「连接已关闭」，而那一页正是他马上要打字的地方（截过图：停留在「新对话」十几分钟，
  回来就是一条 `读取 claude 输出中断`）。判定是 `fresh`（启动参数里没有 `--resume`，
  由 `manager.createWith` 调 `MarkFresh`）**且** `!prompted`（首条消息写进 stdin 时置位）：
  首条消息一发，它就恢复成普通会话；`--resume` 起来的会话即使这一程还没收到新消息也
  不豁免——它带着整段历史，重开确实接得上。
- **空对话的豁免只在「有人看着」时永久成立**：直接关标签页 / 浏览器崩掉 / 断网都不会走
  `DELETE /api/session`，留下的空壳没有转录、没有上下文，行上也不摆归档 / 置顶
  （见 `frontend/AGENTS.md` 的 blank 行），却一直占着「常驻
  会话数」的槽位——攒到上限之后用户既新建不了对话、也没地方关掉它们（`createWith` 回
  409「请先关闭空闲会话」，而界面上关不掉）。所以 `session.Reclaimable(now, timeout, watched)`
  里 `watched` 为真就永不回收，没人看时空对话还有 `blankIdleGrace`（2 小时）的宽限：
  锁屏 / 切后台 / 断网一会儿再回来的用户仍然接得上，真正被丢下的空壳会自己走掉。
  **回收是兜底，不是唯一的出口**：空对话行现在保留「⋯」/ 右键菜单，里面只有「删除」
  （见 `frontend/AGENTS.md` 的 blank 行那条），攒到上限时用户自己也能清。
  `watched` 由装配层 `mgr.SetWatcher(func(id) bool { return h.Count(id) > 0 })` 接到 hub
  的订阅数上，可信度靠 WS 的上行心跳（前端每 20–25 秒 ping，停两分钟 `readIdleTimeout`
  即退订）；没接 watcher（单测装配）一律按「没人看」处理。
  普通对话不受 `watched` 影响：它带着转录，收掉之后重开只是多一次冷启动（这条没改）。
  判定集中在 `session.Reclaimable`，`manager.reapIdle` 只负责收集与关闭，而且**在锁外**
  判定与关闭：`watched` 要走 hub 的锁，`Close` 要等进程退出，都不该压在 `m.mu` 上。
- **主动关闭不再报「读取输出中断」**：`readLoop` 在 `sc.Err()` 非空时先看 `done`——自己关掉的
  会话（空闲回收 / 结束进程 / 切版本）管道是被我们关的，`file already closed` 不是故障，
  报出去只会在「连接已关闭」旁边多一条红字。真正的故障（进程崩了、单行超限）那时 `done`
  还没关，照常报。
- `LastActive`（`session.Session.LastActive`，底层是 `idle` 原子时间戳）在三处刷新：
  创建时、每次往 claude 写（`writeNow`）、每次读到 claude 的一行输出（含 `keep_alive`）。
- 回收走 `Manager.Close` → `Session.Close` → `KindClosed` → `NoteSessionClosed`，
  所以**别的设备的侧栏会同步变成灰点**（见 [`4.18`](./conversations-sync.md) 的「进程结束必须无条件推」）。

