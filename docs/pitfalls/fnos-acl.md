# 工作区 ACL 与飞牛授权

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 工作区目录的 ACL（飞牛）

- **能浏览 ≠ 能读写**。应用以独立应用用户（如 `ClaudeCode`）运行，`/vol1/@appshare` 这类
  祖先目录是 mode 000，只靠 `trim_acl` 授予穿越。用户在目录选择器里看到的目录，是应用
  用户已经有权列出的；但把**新目录**加为工作区后，claude 子进程仍然会被拒。
- **授权只能在前端做**。飞牛后端 API（`trim.file.getUserAccessibleFolders` /
  `delUserAccessibleFolder`，见 `POST /api/v1/trimapp`，unix socket
  `/var/run/trim_open_gateway_apiscope.socket`）只能查/删，不能授予；授予必须走
  需要用户确认的 `authorizeUserFile(path)`（`@trimjs/web-app` 宿主桥接）。
- **能写就不申请**：`WorkspaceDialog` 提交前先 `POST /api/fs/access`（`project.CheckWritable`，
  真落一个临时文件再删掉，才认得出 `trim_acl`、只读挂载、不可变标志）。writable=true
  直接 `POST /api/workspaces`——应用自己的数据目录、已授权过的共享、刚建的空文件夹都属于
  这种，再弹一次飞牛确认页是纯噪音。只有写不进去才 `authorizeFnosDir(path)`：用户取消或
  宿主报错就不登记目录。拿不到宿主（直连端口 / `make dev`）才降级放行。
- **握手要趁早**：宿主只在 iframe 挂载后 60 秒内应答 postMessage 握手，`main.tsx` 里
  `primeFnosSdk()` 必须在入口发起；超时后 SDK 会退化成永不 settle 的连接（按钮点了没反应）。
- **飞牛 App 里也是宿主**：桌面微应用是 iframe（postMessage 桥接），App 里是**顶层 WebView**
  （没有 parent，SDK 走 `flutter_inappwebview.callHandler`）。宿主判定必须三条都认：
  `window.parent !== window`、`window.flutter_inappwebview` 已注入、UA 带
  `FNOS/` / `FNAppType/` / `FNAppVer/`。只看 iframe 会把 App 判成「不在宿主」，
  文件管理器、目录/文件选择器全部失效（报「当前不在飞牛宿主中」）。
- **「不在宿主」和「宿主连不上」要分开说**：`standalone` 才提示不在宿主，
  `bridge`（握手超时/加载失败）要说连接不可用，否则 App 里会得到一个完全误导的报错。
- 不做版本分流：dsh 那边按飞牛 App 版本切网页授权页，本应用只跑微应用 iframe，不适用。
- 「选择飞牛目录」（`pickUserFile`）本身就是授权入口：挑完只在弹窗里**进入该目录**，
  不自动登记、不关弹窗、不进新对话；用户点「添加」时探测已通过，不会再弹一次确认框。
- 「添加授权目录」弹窗里的**「已授权目录」是唯一的目录入口**：打开时现查飞牛授权列表
  （`GET /api/dirs`），芯片 = 授权目录 ∪ 已登记工作区（按路径去重）。
  **这一栏只做跳转，没有任何删除入口**：撤销授权是「设置 → 目录」的事，而应用自己的安装目录
  （ClaudeCode）就在列表里，在这里顺手删掉等于自断手脚；移除工作区仍走侧栏工作区行的菜单。
  旧的「快捷入口」已并入这里，不要再单独摆一行；当前路径只认顶部输入框，
  底部那行只读路径与「上一级」右侧的父路径都已删除（重复信息）。
- 「新建文件夹」走 `POST /api/fs/mkdir`：只接受**单层目录名**，带分隔符/`.`/`..` 一律 400；
  它是宿主写操作，和浏览接口一样必须挂 `s.authed`。
- 「重命名工作区」走 `POST /api/workspaces/rename`，**只改显示名**，绝不 `os.Rename` 真目录
  （路径是授权键：会话 cwd、workspaces.json、前端当前工作区都按它匹配）。

## 「从飞牛选择」的文件

- 宿主桥接只给**路径**（`pickUserFile` 返回 `string[]`），没有读文件 API。所以图片/PDF
  由后端 `POST /api/fs/host-file` 读成附件，其余类型只把路径写进消息，由 claude 用 Read
  工具自己读。
- **右侧栏文件面板的行菜单按宿主能力给项**：宿主里（桌面 iframe / App WebView）的文件行是
  「用默认应用打开 / 引用到对话 / 下载 / 在文件夹显示 / 复制路径 / 文件详情」，目录行没有
  「用默认应用打开」（打开目录就是「在文件夹显示」，两条入口只会让人不知道点哪条）；
  不在宿主只留「引用到对话 / 下载 / 复制路径」——不要摆一堆点了就报错的项。
  路径一律先拼成 NAS 绝对路径（宿主 API 只认绝对路径），文件的「在文件夹显示」打开它所在的目录。
- **「用默认应用打开」走 `sdk.openFile`**（`lib/fnos.openFnosFile`，与 dsh 插件
  `dsh-fnos-advanced` 的 `openFile` 是同一条宿主能力，等价文件管理器里的「打开方式」）。
  容器里没有桌面环境，D-Bus/`xdg-open` 那套在 NAS 上不成立；这里只把路径交给飞牛，
  由它按扩展名挑应用。宿主回 `false`、老宿主没有该方法时**静默退回文件管理器**（只能定位
  所在目录），不要报错——用户至少落在文件夹里，报错却什么都得不到；调用方不要为
  `fallback` 再弹一次提示。
- **`/api/fs/host-file` 不受工作区围栏约束**（选择器挑的文件本来就在工作区外）。边界：
  **不再有类型或大小限制**（对齐 dsh：任意文件都能读成附件），只剩「必须是普通文件」
  与「必须挂 `s.authed`」两条。`media_type` 按 `http.DetectContentType` 嗅探（认不出再
  按扩展名补），**不再用它做放行**。
  **它不是唯一一条**：`/api/fs/list`（浏览任意目录）、`/api/fs/mkdir`（在任意可写目录建
  一层子目录）、`/api/fs/access`（在任意目录落临时文件探测可写性）同样不受围栏——那是
  「添加任意目录为工作区」的必要能力。
  **再加上只读预览那一组**：`/api/fs/host-read`（文本，1MiB 截断 / 二进制只回元数据）、
  `/api/fs/host-raw`（图片 / PDF，同一份白名单 + `CSP: sandbox`）、`/api/fs/host-blob`
  （Office 字节，同一份扩展名白名单 + 32MB 上限）、`/api/fs/host-download`（attachment）、
  `/api/fs/host-office`（引擎转 PDF）、`/api/fs/host-stat`（只回「还在不在 + 元数据」，
  不读内容；**目录也算存在**，不存在回 404——轮末改动卡用它剔除已删除的文件，见
  `frontend/docs/pitfalls/conversation-flow.md` 规则 42）。它们与工作区内那五条**共用
  同一段实现**（`writeRawInline` / `serveOfficeBlob` / `serveOfficePDF` / `fsapi.ReadFile`），
  差别只有「收绝对路径、不做围栏」。**为什么需要它们**：思维链里读写的常常是 `/tmp`
  下的临时产物，而**飞牛文件管理器只认存储卷、打不开系统盘上的路径**——把这类文件交给
  宿主（`openFnosFile`）在 NAS 上等于「点了没反应」，所以改成在右侧栏预览。
  这组接口的边界只剩三条：**必须是绝对路径**、**必须是普通文件**（host-stat 不要求，
  它只回答「在不在」）、**必须挂 `s.authed`**（`files_api.go` 的 `resolveHostFile`）。
  这些合起来意味着：**TCP 通道（局域网 + 单密码）等于宿主文件系统的探测面**，不是只有
  host-file 一条。服务端无法区分「用户在选择器里挑的路径」与「前端拼出来的绝对路径」，
  所以这层风险的边界只能靠「谁能拿到访问密码」来定，不要在 AGENTS 里把它写成
  「只有一条例外」。

## 飞牛「已授权目录」（设置 → 目录）

- **真源在飞牛**：scope `trim.file.userAccess` 管的是「当前飞牛用户授权给本应用的目录」，
  只能由**服务端**经 unix socket `/var/run/trim_open_gateway_apiscope.socket` 调
  `POST /api/v1/trimapp`：`{reqId, req, appName, data}` + `Authorization: Bearer $TRIM_API_TOKEN`。
  连**浏览器**都不要直接调（token 不能下发给前端）。
- **token 每次现读**（`config.TrimToken` 是个函数）：飞牛在启动 `cmd/main` 时注入
  `TRIM_API_TOKEN`，应用重新注册/重装后会换；缓存一份就是 401。官方同样要求不落盘。
- **scope 要声明在包的 `config/resource`**：`{"api-scope": ["trim.file.userAccess"]}`。
  没声明时网关回 `200004`/`1000002`（`internal/trimapi` 把 code/msg 原样带出来，界面直接显示原因）。
- **uid 只认网关注入的 `X-Trim-Userid`，而且只认 unix socket 通道上的那一份**：授权按飞牛
  用户记账，应用自己不信客户端传的 uid。**TCP 通道必须直接拒收这个头**——那条路上没有网关，
  头是浏览器随手写的，认它等于让任何拿到访问密码的人带上 `X-Trim-Userid: 1000` 去查、
  甚至撤销别人的目录授权。拿不到可信 uid（TCP 直连 / `make dev`）就回空列表 + 原因——
  那是「无从查起」，不是「还没授权」。
- **添加只能由用户确认**：宿主内 `pickUserFile({directory:true})`（选完即授权）；
  宿主外（独立浏览器）`openAppAuth("pickUserFile", {appName, redirectUri, state})` 打开飞牛
  授权页。**不做 App 版本分流**（那是 dsh 的事）。
- **宿主外的授权不止「设置 → 目录」一条路**：添加工作区弹窗的「选择飞牛目录」、
  「添加」时补 ACL（`authorizeUserFile`）、输入框「从飞牛选择」（`pickUserFile` 选文件）
  在独立 Web 下同样走官方路由授权（`lib/fnos.ts` 的 `openRouteAuth`）——统一网关下
  `/app-auth/*` 与回调页都存在，所以宿主外不再是「点了就报不在宿主中」。
  判定入口 `canPickFnos({ channel, inHost, routeAuth })`：**TCP 直连端口（channel=tcp）
  一律不给**（没有网关前缀，`/app-auth/*` 必然 404），宿主内或独立 Web（有 baseurl）才给。
  「在飞牛打开工作区」`canRevealInFnos` 仍只认宿主内：`openFileManager` 没有路由授权版本。
- **路由授权在发起方这一侧的等待**（`lib/fnosRouteAuth.ts`）：按 `state` 登记等待 →
  `buildAppAuthUrl` + `window.open`（自己开窗拿句柄，SDK 的 `openAppAuth` 把返回值吞了）→
  收同源 postMessage → 比对 state。**先登记等待再开窗**（授权页在本地网关上一跳就回来，
  反过来会丢消息）。**盯窗口句柄 `win.closed`**：用户关掉授权窗口不会产生任何回调，
  不盯就挂满 5 分钟超时；关掉后再宽限 800ms 收尾（回调页是先 postMessage 再 close）。
- **弹窗被拦（移动端 / 非手势）要给可点链接**：`onNeedClick(url)` 把地址交回调用方渲染成
  `<a target="_blank">`，用户点那一下就是真手势；等待本身不受影响，授权页照样回调。
  不要在这种情况下直接报失败——「点了没反应」和「给一条链接」差一次点击，但后者能用。
  发起时机（点击「添加」时先 `probeDir` 再授权）已经不在用户手势里，Chrome 5 秒激活窗口
  内通常还能开窗，Safari / 移动端多半被拦，所以兜底链接是必需的。
- **宿主外必须有回调页**：`redirectUri` = `<baseurl>/callback`。它走 SPA 回退但**不挂应用壳层**
  （`main.tsx` 用 `isAuthCallbackPath` 分流，见 `AuthCallbackPage`）：不经过令牌门、不建 WS，
  只把结果 postMessage 给原页面并关闭自己。
- **state 的比对在发起方**：回调页拿不到发起时生成的随机串，它只转交；原页面用
  `authSucceeded(result, expectedState)` 判定。少了这一步，任意页面编一条 `?status=success`
  就能冒充一次授权。
- **直连端口访问打不开 `/app-auth`**（不在飞牛网关前缀下）：这种情况下按钮只给一句人话，
  不要跳到一个 404 页面。
- **侧栏页头的「在新标签页独立打开」只在飞牛桌面 iframe 里出现**：地址是
  `<origin><baseurl>`（裸前缀、不补尾斜杠，`lib/fnos.standaloneWebUrl`），由网关按前缀重新签发会话，
  **不带** iframe 自己的 query 凭据。判据 `lib/fnos.canOpenStandalone({ inFrame, inApp, channel })`
  ——在 iframe 里 + 不是飞牛 App + 不是 `channel === "tcp"`。App 内（顶层 WebView）、
  独立 Web（网关直开）、调试通道本来就在顶层，摆出来没有意义；TCP 直连没有网关前缀
  （`/app/...` 必然 404）。base 为空（根路径部署）时 `standaloneWebUrl` 回空串，不摆按钮。
  见 `frontend/docs/pitfalls/workspace-fnos.md` 规则 44。
- 这一页**只有列表 / 添加 / 撤销**：不打开目录、不标目录徽章、不写说明——它只回答
  「claude 现在能碰哪些目录」。撤销是破坏性动作，先 `askConfirm` 再调接口。
- **应用自己的目录不许撤销**（安装包固有目录，撤了连自己的二进制都读不到）：
  `gateway.ProtectedDirs(cfg.DataDir, cfg.ClaudeHome)` 取二进制所在目录、安装根、数据目录、
  claude HOME 的 realpath，`/api/dirs` 的原样回给前端（`protected`，界面据此不给撤销按钮；
  前端 `lib/dirs.isProtectedDir` 与后端同一套「等于 / 祖先 / 子路径」规则——只比相等的话，
  授权列表里出现安装目录的父目录时会摆一颗点了就报错的按钮），
  `POST /api/dirs/remove` 再挡一次——**命中「等于 / 在其上 / 在其内」都拒绝**（撤销父目录同样
  会让应用的目录失效）。只靠前端隐藏按钮不算数。

## 「新建文件夹」报 `permission denied`：飞牛的 `trim_acl` 是**逐目录**的

实测（本机，2026-12-24）：

```
POST /api/fs/mkdir {"path":"/vol2/1000/Soul/Documents","name":"论文"}
→ 400 {"error":"mkdir /vol2/1000/Soul/Documents/论文: permission denied"}
```

`mkdir <path>: permission denied` 是 **Go 的 `*os.PathError`** 形状（coreutils 会写成
`cannot create directory '…'`），所以这句话是 ccweb 自己把裸 errno 甩给了界面，不是 shell 说的。

### 判据：看**父目录自己**的 `system.trim_acl`，不看祖先、也不看 mode 位

同一台机器逐目录实测（应用用户 uid 994 = ClaudeCode）：

| 目录 | mode | 它自己的 trim_acl | 在里面新建 |
|---|---|---|---|
| `/vol2/1000/Soul` | 705 | 有，**含** uid 994 | 可建 |
| `/vol2/1000/Soul/Documents` | 705 | 有，**不含** 994 | **拒绝** |
| `…/Documents/论文`（飞牛授权目录） | 705 | 有，**含** 994 | 可建 |
| `…/论文/南京财经大学` | 705 | 有，**不含** 994 | **拒绝** |
| `…/论文/南京晓庄学院` | 705 | **无** xattr | 可建 |

两条结论：

1. **授权一个目录不会覆盖它下面已有的子目录**。`论文` 被授权了，它下面的
   `南京财经大学` 仍带着自己那份不含 994 的 `trim_acl`，在里面建目录照样 EACCES。
   「已经在授权目录里」不等于「这一层可写」——判据是**这一层自己**的 `trim_acl`。
2. **mode 位不作数**。同样 705 的目录有的能写有的不能，差别只在 xattr 里；反过来
   `南京晓庄学院` 没有 xattr、按 POSIX（`other::r-x`）本该拒绝，实测却能建。
   所以 `CheckWritable` 必须**真落一个文件再删**，`stat` 出来的权限位不能当判据。

### 产品侧怎么修

- **`project.Mkdir` / `CheckWritable`**：`errors.Is(err, os.ErrPermission)` 时返回
  `project.ErrNotWritable`，提示指到**父目录**（能不能新增目录项取决于父目录，指 child
  会让人去查一个还不存在的路径）并给出下一步（在飞牛里把该目录加为授权目录）。
  非权限类 errno（磁盘满、路径过长、名字非法）原样返回，别都说成权限问题。
- **`handleMkdir` 对 `ErrNotWritable` 回 403**（其余校验失败仍是 400）。状态码本身就是
  行为：前端按 403 才知道该走「先授权、再重试」，按 400 只能把那句话原样摆出来。
- **`WorkspaceDialog` 的「新建文件夹」**：403 → `authorizeFnosDir(parent)`（与「添加」
  同一条授权路径：宿主内 postMessage 桥接，独立 Web 走路由授权页）→ **重试一次**。
  只重试一次：授权后仍失败说明是别的原因（只读挂载、不可变标志），再问一次只会让人
  多点一次确认框。用户取消授权时说「父目录 X 没有写权限，飞牛授权已取消」，不重试。
- **`/api/fs/access` 在不可写时仍回 200 + `writable:false`**（不是 403）：前端拿到 200
  才继续走授权兜底，改成 403 就断了这条链路。

### 「新建文件夹」的父目录必须与「添加」同源

`WorkspaceDialog` 里两个按钮原先各用一套优先级：

```
target = path.trim() || listing.path   // 「添加」：输入框优先
parent = listing.path || path          // 「新建」：列表优先  ← 反了
```

用户在输入框里指到 A、没点「前往」就点「新建文件夹」，文件夹会建到**上一次浏览过的
B** 里；B 的 `trim_acl` 未必含本应用 uid，于是报出来的是
`mkdir <用户没选过的 B>/x: permission denied`——路径都不是他指的那个，后面
「先授权父目录、再重试」也会授错目录。两处必须共用同一个 `target`。
