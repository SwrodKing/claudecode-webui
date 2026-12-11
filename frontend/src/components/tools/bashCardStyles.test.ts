import { beforeAll, describe, expect, it } from "vitest";

/**
 * 命令区横向滚动条在触屏上必须收掉。
 *
 * 判据：手机 WebView 用 overlay 滚动条，横向溢出的单行命令会让滑块常显
 * （截图实测：8 CSS px 高、占宽 36%、暗绿 rgb(43,75,52) ≈ `--c-cmd-ink` 32%
 * 叠纯黑底），看起来像一条卡住不动的进度条。
 *
 * 为什么读源文件而不用 `styles.css?raw`：本项目把 CSS 交给 PostCSS/Tailwind
 * 管线，`?raw` / `?inline` / `?url` 实测都返回空串（len=0）。所以用运行时
 * `import("node:fs")`——它在 vitest 的 jsdom 环境里可用（实测 process=object、
 * cwd 正确），而且不用给整个项目装 `@types/node`（那条决策见 lib/fallbackDiag.test.ts）。
 */
let CSS = "";

beforeAll(async () => {
  // @ts-expect-error 项目不引 @types/node；运行时 node:fs 在 vitest 里可用（见上）。
  const fs: { readFileSync(p: string, enc: string): string } = await import("node:fs");
  // 定位相对**本测试文件**，不依赖 cwd：别人从仓库根跑 vitest 时 process.cwd()
  // 是 repo 根而不是 frontend/，用 cwd 拼路径会读到不存在的文件（读不到会抛，
  // 是 fail-loud，但对上游的 CI 配置太脆）。
  // 用 import.meta.dirname（Node 20+）而不是 new URL(…, import.meta.url)：
  // jsdom 环境下后者实测抛 "The URL must be of scheme file"。
  const dir = (import.meta as unknown as { dirname: string }).dirname;
  CSS = fs.readFileSync(`${dir}/../../styles.css`, "utf-8");
});

describe("styles.css 命令区滚动条", () => {
  it("源文件确实被读到（防空串假绿）", () => {
    expect(CSS.length).toBeGreaterThan(1000);
    expect(CSS).toContain(".cmd-scroll");
  });

  it("触屏下隐藏命令区滚动条", () => {
    const m = CSS.match(/@media \(pointer: coarse\) \{[\s\S]{0,200}?\.cmd-scroll\s*\{[\s\S]{0,200}?\}/);
    expect(m, "缺少 @media (pointer: coarse) 内的 .cmd-scroll 规则").toBeTruthy();
    const block = CSS.slice(m!.index!);
    expect(block).toMatch(/scrollbar-width:\s*none/);
    expect(block).toMatch(/::-webkit-scrollbar\s*\{[\s\S]{0,80}?display:\s*none/);
  });

  it("桌面仍保留可见滚动条（不能把功能一起收掉）", () => {
    expect(CSS).toMatch(/\.cmd-scroll \{[^}]*scrollbar-width:\s*thin/);
  });
});
