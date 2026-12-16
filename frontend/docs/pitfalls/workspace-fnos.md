# 工作区与飞牛宿主

> 从 frontend/AGENTS.md「不可破坏的约定」拆出（规则 20、31）。每一条都已在代码里修好——**别改回去**。

20. **添加授权目录：能读写就不申请授权**。应用以独立应用用户运行，用户能浏览不代表
    claude 能读写，所以提交前先 `probeDir(target)` → `POST /api/fs/access`：`writable`
    就直接登记（应用自己的数据目录、已授权共享、刚建的空文件夹都是这种），不再弹飞牛
    确认页。`writable=false` 才走飞牛 `authorizeUserFile(path)` 补 ACL（前端宿主桥接，
    后端 `trim.file.*` 只能查/删，不能授权），授权被取消/报错就不许登记工作区；探测
    本身失败按未授权处理，拿不到宿主（直连端口、`make dev`）才降级放行。
    不做版本分流：不按飞牛 App / 系统版本换通路。
    **独立 Web（挂在飞牛网关下、不在宿主里）不是死路**：`lib/fnos.ts` 的 `openRouteAuth`
    走官方路由授权（`buildAppAuthUrl` + 自己 `window.open` 拿句柄 → 回调页 postMessage →
    按 state 兑现，见 `lib/fnosRouteAuth.ts`）。三条入口都接上了：`pickFnosDir`（选目录）、
    `authorizeFnosDir`（补 ACL）、`pickFnosFiles`（选文件）。**弹窗被拦时用 `onNeedClick`
    把地址交回调用方渲染成 `<a target="_blank">`**（弹窗拦截只看手势，异步链路里多半被拦）。
    直连端口（没有网关前缀，`/app-auth/*` 必然 404）才按 `skipped` 放行。
    「选择飞牛目录」是 `pickUserFile`（挑选即授权）：挑完只在弹窗里进入该目录，
    不自动登记 / 关弹窗 / 进新对话，登记仍由用户点「添加」；「新建文件夹」
    走 `mkdirDir` → `POST /api/fs/mkdir`。工作区行的「更多」菜单只有重命名 / 在文件夹显示 /
    删除工作区三项（外加按工作区分组时的上移 / 下移，见规则 23，docs/pitfalls/ui-motion-settings.md），别把会话菜单的
    归档/结束进程混进去。
    **弹窗里的「已授权目录」是唯一入口**：打开时现查一次飞牛授权列表（`useDirsStore.load` →
    `GET /api/dirs`），把旧「快捷入口」并进来——芯片 = 飞牛授权目录 ∪ 已登记工作区（按路径去重），
    点一下就是进入该目录。**不要再单独摆一行「快捷入口」**：同一目录会出现两块芯片，
    用户分不清哪个才是「已授权」。
    **这一栏只做跳转，没有任何删除入口**：撤销授权是「设置 → 目录」的事；应用自己的安装目录
    （ClaudeCode）也在列表里，在这里顺手删掉等于自断手脚。移除工作区仍然走侧栏工作区行的菜单。
    当前路径只认顶部输入框，**底部那行只读路径、以及「上一级」行右侧的父路径都删掉了**
    （重复信息，完整路径留在 `title` 里悬浮可见）。

31. **飞牛「设置 → 目录」只在两端做**：**列表与撤销**走后端（`/api/dirs`、`/api/dirs/remove`，
   uid 只认网关注入的 `X-Trim-Userid`，见根 AGENTS.md 坑库 [`4.6.2`](../../../docs/pitfalls/fnos-acl.md)）；**授权（添加）只能在前端**做——
   宿主内 `pickUserFile({directory:true})`，独立浏览器 `openAppAuth("pickUserFile", …)`。
   **宿主外的回包必须由回调页接住**：`redirectUri = <baseurl>/callback`，`main.tsx` 用
   `isAuthCallbackPath` 把它从 `App` 分流成 `AuthCallbackPage`（不经过令牌门、不建 WS），
   回调页只解析 + postMessage，**state 的比对在发起方**（`authSucceeded`）。
   直连端口访问（没有 `/app/` 前缀）打不开 `/app-auth`，只给一句人话，不要跳 404。

44. **侧栏页头的「在新标签页独立打开」只在飞牛桌面微应用 iframe 里出现**：
   点开 `target="_blank"` 的新标签，地址是 `<origin><baseurl>`（当前飞牛访问地址 +
   网关前缀，`lib/fnos.standaloneWebUrl`）——**裸前缀、不补尾斜杠**（与
   `gatewayPrefix` 逐字相同，301 会丢网关凭据，见 `backend/AGENTS.md`）——独立 Web 由网关按前缀重新签发会话，
   **不带** iframe 自己的 pathname / query / hash（把那份 query 凭据原样搬过去没有意义）。
   可见性由 `lib/fnos.canOpenStandalone({ inFrame: fnosInFrame(), inApp: isFnosApp(), channel })`
   一个纯函数给出：**在 iframe 里 + 不是飞牛 App + 不是 `channel === "tcp"`**。
   App 内是顶层 WebView、独立 Web（网关直开）、调试通道本来就在顶层，摆出来没有意义；
   TCP 直连没有网关前缀（`/app/...` 必然 404）。`standaloneWebUrl` 在 base 为空时
   回空串（根路径部署 / 直连端口），这里据此不摆一颗点了会 404 的按钮。
   展开态与收起态侧栏各挂一颗（同一个 `standaloneUrl` 变量），别只加展开态。

