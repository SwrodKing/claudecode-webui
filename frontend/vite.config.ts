import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// base 用相对路径：部署路径（baseurl）在运行期由后端注入 <base href> 决定，
// 构建期不能把路径写死，否则同一个二进制无法挂在不同前缀下。
//
// ── 两种构建 ────────────────────────────────────────────────────────────────
// `CCWEB_DIAG_BUILD=1` 切到**取证版**：不压缩、保留函数名、带 sourcemap。
// 用来复现「偶发白屏 + Minified React error #185」这类只在生产产物里出现、
// 又因为压缩而完全读不出组件名的 bug：
//
//   CCWEB_DIAG_BUILD=1 make dev     # 装到 NAS 上跑，重现一次即可拿到可读栈
//
// 代价与边界（**取证版绝不能当正式包发**）：
//   - 产物大十几倍（入口包 567KB → 约 2MB），首屏慢、NAS 上更明显；
//   - **带 sourcemap**：`.map` 里是完整源码，而后端把 `assets/*` 的缓存设成
//     `immutable` 一年、网关侧也可能缓存——任何能访问前端的人都能下到它。
//     端口访问开着时等于把源码给了拿到密码的人。只在排障期间用，拿到栈就切回。
//   - 构建标识会带 `/diag` 后缀，诊断信息里一眼能看出跑的是哪一份。
const diag = process.env.CCWEB_DIAG_BUILD === "1";
const version = process.env.CCWEB_VERSION || "dev";
// 构建时刻精确到分钟：同一个版本号构建两次也要能区分开，这是诊断块里唯一能
// 回答「用户跑的是不是刚才那次构建」的字段。
const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
const buildTag = `${version}+${stamp}${diag ? "/diag" : ""}`;

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  /**
   * `index.html` 里写的是 `%CCWEB_BUILD_TAG%`，由 Vite 的 htmlEnvHook 替换掉
   * （它读 `define` 里 `import.meta.env.*` 的键，也读 `config.env`）。
   *
   * 为什么走 html 占位符而不是 `import.meta.env`：那段兜底脚本必须在**模块加载
   * 之前**就能跑（模块 404 时页面是白的），那时没有任何模块级常量可用。
   */
  define: {
    "import.meta.env.CCWEB_BUILD_TAG": JSON.stringify(buildTag),
    /**
     * 取证版把 React 也换成**开发构建**。
     *
     * 只关掉我们自己的压缩是不够的：`react-dom/client.js` 是按
     * `process.env.NODE_ENV` 二选一 require 的，而 Vite 在 production 模式下把这个
     * 变量替换成 `"production"`、把 else 分支整个 DCE 掉——于是无论 `minify` 怎么设，
     * 打进包的永远是 `react-dom-client.production.js`。实测表现是：栈里我们自己的
     * 函数名是全的（`flushStreamQueue` / `applyEvent`），可错误文案仍然是那句不可读的
     * `Minified React error #185`，排查只完成了一半。
     *
     * 开发版多出来的东西正是这条 bug 需要的：
     *   - `getRootForUpdatedFiber` 里那条**只告警不崩页**的
     *     `nestedPassiveUpdateCount` 检查，会打印「useEffect 的依赖每次渲染都变」，
     *     并带上组件栈——#185 真正想说的是这件事，而生产版只会整页白屏；
     *   - 组件栈里的真组件名（生产版这里是 `Unknown`）。
     *
     * **只在 diag 里开**：开发版 React 有双调用（StrictMode）、act 告警、体积翻倍，
     * 而且它会改变渲染时序——正式包里绝不能出现。
     */
    ...(diag ? { "process.env.NODE_ENV": JSON.stringify("development") } : {}),
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: diag,
    // 取证版不压缩：生产报错里的 `Minified React error #185` 之所以完全无法定位，
    // 就是因为函数名与组件名全被压没了。关掉压缩后同一份代码抛出的栈里带着
    // `MessageList`、`Composer` 这些真名字。
    //
    // 只写 `false` / `true`（走 Vite 的默认压缩器），**不要写 `"esbuild"`**：
    // Vite 8 用 rolldown/oxc，显式指定 esbuild 会要求另装那个包，构建直接失败。
    minify: !diag,
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test-setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
  },
});
