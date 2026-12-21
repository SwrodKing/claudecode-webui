# 端口访问与登录会话

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 端口访问、密码摘要与登录会话

- **同一个 mux、两个根 handler**：`Handler()`（unix，`CCWEB_BASEURL` 前缀）与
  `TCPHandler()`（TCP，根路径）。通道与有效 baseurl 都放进 request context
  （`channelOf(r)` / `s.baseOf(r)`），SPA 注入 `<base>`、`/api/info` 的 `base_url` /
  `auth_required` / `auth_mode` / `channel` 全部按请求回答——**不要**改回读全局 `Cfg.BaseURL`
  或全局 `Guard.Required()`：同一个进程里 TCP 要登录、unix 免密，全局答案必然是错的。
- **端口访问默认关闭**：`settings.tcp_enabled` 默认 false，只有开启后 `ListenAndServe`
  才 bind TCP；开启必须已有密码，否则 `Apply`/`PUT /api/settings` 都直接 400。
- **密码只存摘要**：`authz.HashPassword` 产出
  `pbkdf2-sha256$<iter>$<salt>$<key>`（随机盐）；`settings.json` 只有 `tcp_password_hash`，
  `Public` 只回 `tcp_password_set`。密码不能当 Bearer 用：唯一接受明文的是
  `POST /api/auth/login`，它校验摘要后发随机会话令牌（`Guard.NewSession`）。
  浏览器 localStorage 里存的是令牌，不是密码。
- **会话表落盘、重启不掉登录**：`Guard.SetSessionStore(CCWEB_DATA_DIR/access_sessions.json)`
  （网关 `New` 里接，0600、tmp+rename；文件里只存令牌的 SHA-256，不存原文）。
  以前会话只在进程内存里，**重启/升级应用就把所有设备踢下线**——那是踩过的坑：
  NAS 上更新一次版本，每台设备都要重输一次访问密码。
  有效期的唯一边界是「签发时刻 + **当前**有效期」，所以「设置 → 访问」改完对已经登录的
  设备也立刻生效（不是只对新登录生效）。
- **登录有效期是设置项**：`settings.login_ttl_hours`，**12–72、步进 12、默认 24**（小时），
  `Guard.SetTTLSource(settings.Store.LoginTTL)` 现读；范围与步进的前端镜像在
  `lib/access.ts`（`clampLoginTTL`）。0（老配置）与越界值都在 `Open` 时回落默认——
  0 会让令牌一签发就过期，那是最难排查的静默故障。老版本硬编码的 7 天因此被收窄成 24 小时。
  `CCWEB_AUTH_TOKEN` 仍然可以直接当 Bearer；`/api/auth/login` 也会原样接受它并回同一个值，
  否则启用令牌的旧部署会卡在鉴权页（令牌本身只能当 Bearer，没法存成密码）。
- **注销**：`POST /api/auth/logout` 只吊销请求里自带的会话令牌（无令牌/已失效也回 200，
  便于前端在任何情况下清本地凭据）。侧栏底部在 `info.auth_required` 时显示「退出登录」，
  点击后清 localStorage 并整页重载回鉴权页。环境变量令牌不是会话，注销不会让它失效
  （清掉本地值后仍可用同一令牌重新登录）。
- **改密码必须让旧会话失效，关端口不必**：会话里记录签发时的摘要指纹（就是密码摘要），
  摘要一变旧令牌立刻失效（重启时读盘也会把指纹对不上的丢掉）——这是「密码泄漏后改密码
  能踢人」的唯一依据，别为了省事去掉。**关闭端口访问则不再清会话**：listener 已经
  detach，一个请求都进不来，会话留着没有暴露面；清掉只会让「关一下再开」（换端口、
  排查问题）在每台设备上都要重新输一次密码。
  关闭时走 `StopTCPGracefully`：**立刻关闭 listener**（端口可立刻重开），500ms 后
  再 `http.Server.Close()` 断开已有连接（含 WebSocket）——先把本次响应发出去，
  否则正在用 TCP 的管理员只会看到「请求失败」。
  **不要用「延迟执行一次 `CloseTCP`」**：那会把 500ms 内重新开启的新 listener 一起关掉。
- **`CloseTCP` 要连活动连接一起断**：换端口只关旧 listener（页面不被踢），但关闭端口访问
  是安全动作，必须 `http.Server.Close()` 掉当前与所有 retired server（含 WebSocket）。
  只关 listener 的话，已经打开的页面会继续可用，直到自己断开。
- **登录失败要限流**（`authz.LoginLimiter`）：同一来源累计失败 5 次就锁 1 分钟，
  期间**连密码都不校验**（不消耗 PBKDF2），登录成功立即清零，15 分钟窗口过后重新计数。
  为什么必须有：每次尝试都要跑 21 万轮 PBKDF2（几十毫秒 CPU），而端口访问对局域网开放
  ——没有限流时，拿到端口的人可以用几十个并发请求把 NAS 的 CPU 打满，连密码都不用猜对。
  按**来源**而不是全局计数（全局会把所有人一起锁在门外）。来源只认 TCP 的 `RemoteAddr`，
  **不看 `X-Forwarded-For` 之类**：这条接口只在 TCP 通道上有意义，而那条路上客户端随手就能
  伪造那个头，认了等于限流形同虚设。「端口访问未开启 / 没设密码」不算猜密码，不计入失败。
  限流只在内存里（进程重启即清零）——它挡的是在线爆破，不是长期记账。
- **密码复杂度在 `authz.ValidatePassword`**：≥8 位、同时含字母与数字、不含控制字符；
  前端 `lib/password.ts` 是同一规则的镜像，只做即时反馈，后端仍然独立校验。
- **端口 = 设置项，不是环境变量**：默认 3141（`settings.DefaultTCPPort`），
  范围 **1025–65535**（`settings.MinTCPPort/MaxTCPPort`；1024 及以下是特权端口）。
  开启/换端口必须**先 bind 成功再落盘**（`PUT /api/settings` 先 `ListenTCP` 再 `Apply`，
  端口冲突/权限不足时回 400，设置不变、旧监听保留），否则配置里躺着一个起不来的端口，
  重启后照样坏。
- **TCP 起不来不能让进程退出**：否则用户进不了设置页改端口。`ListenAndServe` 只记日志，
  真实状态通过 `/api/info` 的 `tcp_listening` / `tcp_error` 给「设置 → 访问」。
  其它设置页的保存不碰监听（只有补丁带 `tcp_enabled`/`tcp_port` 时才动作），
  否则「上次端口没绑上」会把改模型之类的保存也连带报错。
- **前端凭据跟着通道走**：改密码后，若当前是 TCP 通道（`info.channel === "tcp"`），
  AccessSettings 会用新密码重新登录换令牌；unix 通道用的是环境变量令牌，
  绝不能拿访问密码覆盖它（unix 不认它，覆盖等于把自己锁在外面）。服务重启**不再**让
  会话失效（令牌落盘），鉴权页只在令牌真的过期/被吊销时出现。
- **想只绑本机用 `CCWEB_TCP_HOST=127.0.0.1`**（默认所有网卡）；TCP 是明文 HTTP，
  跨不可信网络要加 HTTPS 反代。


- **登录限流要挡并发 PBKDF2，也要计入错误的环境变量令牌**：每个请求跑 21 万轮
  PBKDF2。除按来源的失败计数外，网关还有进程级并发闸（`maxConcurrentLoginChecks = 2`）；
  只配 `CCWEB_AUTH_TOKEN`、没开端口密码时，登录页输错令牌也计入该来源失败次数，
  以免被无限猜。
- **反代/AI 审查补上的跨源围栏（只对 TCP 与调试通道）**：`Origin` 与 Host 主机名不一致
  （含 WS 升级、`Origin: null`）一律 403；认 `X-Forwarded-Host` 供反代改写 Host 的部署；
  调试通道额外要求 Host 是回环地址，挡 DNS rebinding。没有 Origin 的 CLI/curl 照常放行。
  **unix 通道不做这套校验**：它由前置网关完成认证，Host 会被网关改写（回环、局域网 IP、
  或只在 X-Forwarded-Host），按 Origin/Host 猜同源只会把 Fn Connect / 反代下的正常请求
  判成 403；能直连 unix socket 的本机进程也不受 Host/Origin 约束。
  **比较时必须只比主机名、忽略端口，并放行同一注册域（eTLD+1）下的子域**：飞牛网关
  转发时 Host 会变成 `localhost`，真实外部域名只出现在 `X-Forwarded-Host`；FN Connect
  入口还常与 `X-Forwarded-Host` 落在同一注册域的不同子域上（如
  `office.app.5ddd.com:40029` / `app.5ddd.com`）。按完整 Host 或完整主机名比对会把同源
  JS/CSS 全拒成 403、FN Connect 用户打不开界面（见 `origin.go`）。IP 与单标签主机
  （`localhost`）仍只做精确匹配，`co.uk` / `com.cn` 这类二级公共后缀不会当成注册域。
