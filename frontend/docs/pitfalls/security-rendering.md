# 安全底线与渲染兜底

> 从 frontend/AGENTS.md「不可破坏的约定」拆出（规则 1、3、4、6）。每一条都已在代码里修好——**别改回去**。

1. **路径必须经 `runtimeBase()`**。不要写 `/api/...` 绝对路径，也不要用 `import.meta.env.BASE_URL`
   —— 前缀是运行期由后端 `<base href>` 注入的。

3. **工具卡片必须保留 `GenericCard` 兜底**。工具集会随 CLI 版本漂移，
   禁止硬编码工具清单；新增工具只在 `ToolCardHost` 的 registry 加一行。

4. **未知消息类型静默忽略**，不要 throw —— 协议会演进。

6. **不要用 `dangerouslySetInnerHTML`**。Markdown 渲染走 React 节点（`common/Markdown.tsx`）。
   `index.html` 的启动兜底（白屏自我解释）同样只能用 `textContent`：它显示的是未捕获异常
   信息 / 资源地址，里面可能带着工作区文件名或服务端报文，拼成 HTML 就等于给了工作区内容
   一个在本应用同源里执行脚本的机会（能读走 localStorage 里的 token）。
6.1 **`index.html` 的兜底页要带诊断信息，不只是那句话**。它接住的是 React 卸载整棵树
   之后的那条错误（`ErrorBoundary` 管不到**同步抛在调度里**的异常——`Error: Minified
   React error #185` 就是这一类，症状是整页白屏 + 这张卡片，而错误本身只有一行不可读的
   文字）。所以卡片上有「复制诊断信息 / 展开诊断信息」：调用栈（截断 2400 字）、页面路径、
   **构建标识**、时间、主题 / 字号 / 语言、以及所有 `ccweb-*` 本机偏好。
   三件事不能改回去：
   - **`ccweb-token` 绝不出现在诊断里**：它能直接换到访问权，而这段内容会被截图、粘贴；
   - 构建标识来自 `%CCWEB_BUILD_TAG%`（`vite.config.ts` 的 `define` 注入，见
     `import.meta.env.CCWEB_BUILD_TAG`），回答「跑的是哪一次构建」；Vite 没替换时显示
     「未标注」而不是把占位符当版本号报出去；
   - 复制要带 `execCommand` 回退：局域网 HTTP 不是安全上下文，`navigator.clipboard` 常常
     不可用（与 `lib/clipboard.ts` 同一套）。
   - **`ResizeObserver loop…` 的 window error 事件必须忽略**，不能触发整页兜底卡：浏览器
     把「本帧有尺寸变化没能通知到」的告警也派发成 `error` 事件（Chrome 旧文案
     `ResizeObserver loop limit exceeded`、新文案与 Firefox 的
     `ResizeObserver loop completed with undelivered notifications.`），页面本身完好，
     接住它会把正在用的界面整块替换成「前端脚本出错」（Firefox 162 上报过）。
   为什么只能在这一层做：模块 404 时页面是白的，那时没有任何模块级代码可跑，所以这段
   脚本必须在模块加载**之前**就成立，占位符也必须走 html 替换而不是 `import.meta.env` 读取。
6.2 **偶发白屏要靠取证版定位**（`make diag`，`CCWEB_DIAG_BUILD=1`）。生产包把函数名与
   组件名都压掉了，`#185` 的栈只剩 `index-abc.js:2626:7`，只能看出「在 react-dom 里抛的」。
   取证版不压缩 + 生成 sourcemap，同一份代码抛出的栈里带 `MessageList`、`Composer` 这些
   真名字。**它绝不能当正式包发**：`dist` 从 4.4M 涨到 16M，而且 `.map` 里是完整源码、
   后端又把 `assets/*` 缓存成 immutable 一年——任何能访问前端的人都能下到它。
   拿到栈立刻 `make release` 覆盖。

