import { describe, expect, it } from "vitest";
// 用 `?raw` 而不是 `node:fs`：项目**故意**不引 `@types/node`（见
// `vite-env.d.ts` 里那段说明），在 tsx 测试里 import `node:fs` 会让
// `tsc --noEmit` 直接报 TS2591。`vite/client` 已经给 `?raw` 提供了类型。
import INDEX_HTML from "../../index.html?raw";

/**
 * 兜底卡片要把**最近的 console 告警**一起交出来。
 *
 * 为什么这条要钉住：React 对「嵌套更新」给两档信息，崩页的那条只说「在哪抛」，
 * 真正点名「哪个 effect 依赖每次都变」的那条走 console.error、不崩页——用户不会
 * 为了一次偶发白屏去开 devtools，所以必须由卡片自己留存。
 */
function loadFallback(): {
  trigger: (title: string, detail: string, err: unknown) => void;
} {
  const html = INDEX_HTML;
  // `index.html` 里有**两段**内联脚本：顶部那一段只负责尽早设主题/字号，
  // 兜底卡片是**第二段**（在 module 之前）。非贪婪匹配会先命中第一段，
  // 所以这里按「包含 fail 的那一段」来选。
  const scripts = [...html.matchAll(/<script>\s*([\s\S]*?)<\/script>/g)].map((x) => x[1]);
  const body = scripts.find((s) => s.includes("function fail("));
  if (!body) throw new Error("找不到兜底脚本");

  // `fail` 是 IIFE 里的局部函数。在脚本末尾（最后一个 `})();` 之前）插一行把它挂出来，
  // 其它一个字都不改——测的就是线上那份逻辑。
  // 用 `lastIndexOf` 而不是正则：缩进会变，`})();` 在脚本里还出现过多次。
  const end = body.lastIndexOf("})();");
  if (end < 0) throw new Error("找不到 IIFE 结尾");
  const patched = body.slice(0, end) + "window.__fail = fail;\n      " + body.slice(end);
  // **用 `window.eval` 而不是 `createElement("script")`**：vitest 的 jsdom 环境
  // 默认不执行后来插入的 `<script>`（`runScripts` 不是 dangerously），
  // 插进去只会得到一段永远不跑的文本。
  (window as unknown as { eval: (s: string) => void }).eval(patched);

  const win = window as unknown as { __fail: (t: string, d: string, h: string[], e: unknown) => void };
  if (typeof win.__fail !== "function") throw new Error("兜底脚本没有暴露 fail");
  return { trigger: (t, d, e) => win.__fail(t, d, ["提示"], e) };
}

describe("index.html 兜底卡片的 console 告警", () => {
  it("告警被环形缓冲收下，并出现在诊断正文里", () => {
    document.body.innerHTML = '<div id="root"></div>';
    const fb = loadFallback();

    // 装好之后打两条告警：一条带 %s 占位符（React 的开发版告警就是这种形状）
    console.error("An update to %s inside a test was not wrapped in act(...).", "MessageList");
    console.warn("useEffect either doesn't have a dependency array");

    fb.trigger("前端脚本出错", "Maximum update depth exceeded.", new Error("Maximum update depth exceeded."));

    const root = document.getElementById("root")!;
    // 诊断正文是一个 `box()` 造出来的 `<div>`（等宽小字、默认 `display:none`），
    // 不是 `<pre>`。按「含诊断标题的那块」找它。
    const nodes = [...root.querySelectorAll("div")];
    const pre = nodes.find((n) => (n.textContent || "").includes("构建:"));
    expect(pre).toBeTruthy();
    const text = pre!.textContent || "";

    // %s 必须已经替换成实参，否则就是半句话
    expect(text).toContain("An update to MessageList inside a test");
    expect(text).not.toContain("%s");
    expect(text).toContain("useEffect either doesn't have a dependency array");
    // 告警排在调用栈之后（栈回答「在哪抛」，告警回答「为什么」）
    expect(text.indexOf("console 告警")).toBeGreaterThan(text.indexOf("Maximum update depth"));
  });

  it("console 包装不吞掉原始输出", () => {
    document.body.innerHTML = '<div id="root"></div>';
    loadFallback();
    const seen: string[] = [];
    const orig = console.error;
    // 包装之后打一条，确认原方法仍被调用（用户在 devtools 里照样看得见）
    console.error = (...a: unknown[]) => seen.push(a.join(" "));
    console.error("still here");
    console.error = orig;
    expect(seen).toEqual(["still here"]);
  });
});

/**
 * ResizeObserver 的循环通知走 window 的 error 事件（Chrome / Firefox），但它只是
 * 「这一帧有尺寸变化没能通知到」的浏览器告警，不是脚本崩了。兜底页接住它就会把
 * 正在用的整个界面替换成「前端脚本出错」——用户报过（Firefox 162）。
 */
describe("index.html 兜底卡片忽略 ResizeObserver 循环告警", () => {
  const LOOP_MESSAGES = [
    "ResizeObserver loop completed with undelivered notifications.",
    "ResizeObserver loop limit exceeded",
  ];

  it.each(LOOP_MESSAGES)("告警不替换已挂载的页面：%s", (message) => {
    document.body.innerHTML = '<div id="root"><div id="app-alive">ok</div></div>';
    loadFallback();

    window.dispatchEvent(new ErrorEvent("error", { message }));

    const root = document.getElementById("root")!;
    expect(root.querySelector("#app-alive")).toBeTruthy();
    expect(root.textContent).not.toContain("前端脚本出错");
  });

  it("真实脚本错误仍然展示兜底卡片", () => {
    document.body.innerHTML = '<div id="root"><div id="app-alive">ok</div></div>';
    loadFallback();

    window.dispatchEvent(new ErrorEvent("error", { message: "Uncaught TypeError: boom" }));

    const root = document.getElementById("root")!;
    expect(root.textContent).toContain("前端脚本出错");
    expect(root.textContent).toContain("Uncaught TypeError: boom");
  });
});
