import { describe, expect, it } from "vitest";
import { bashParams } from "./bashParams";

/** 与 `useT()` 同签名：测试里固定走中文。 */
const zh = (s: string) => s;
const en = (s: string, e?: string) => e ?? s;

describe("bashParams", () => {
  it("timeout 换算成人话，而不是让人心算毫秒", () => {
    expect(bashParams({ command: "ls", timeout: 300_000 }, zh)).toEqual([{ label: "超时 5 分", tone: "info" }]);
    // 非整分钟：秒也要说。
    expect(bashParams({ command: "ls", timeout: 90_000 }, zh)).toEqual([{ label: "超时 1 分 30 秒", tone: "info" }]);
    // 英文用 mm:ss（`5 min 30 sec` 会把这一行撑得很长）。
    expect(bashParams({ command: "ls", timeout: 330_000 }, en, "en")).toEqual([{ label: "Timeout 05:30", tone: "info" }]);
  });

  it("后台运行与跳出沙箱各一枚胶囊", () => {
    expect(bashParams({ command: "ls", run_in_background: true }, zh)).toEqual([{ label: "后台运行", tone: "info" }]);
    // 跳出沙箱是这一行里唯一绕开常规约束的一环，单独一档语气。
    expect(bashParams({ command: "ls", dangerouslyDisableSandbox: true }, zh)).toEqual([
      { label: "跳出沙箱", tone: "warn" },
    ]);
  });

  it("三个开关按固定顺序给出，与入参里的书写顺序无关", () => {
    const out = bashParams({ command: "ls", dangerouslyDisableSandbox: true, run_in_background: true, timeout: 60_000 }, zh);
    expect(out.map((p) => p.label)).toEqual(["超时 1 分", "后台运行", "跳出沙箱"]);
  });

  // 显式 false 就是默认行为，写成胶囊会让人以为这条命令有什么特别。
  it("显式 false 不产生胶囊", () => {
    expect(bashParams({ command: "ls", run_in_background: false, dangerouslyDisableSandbox: false }, zh)).toEqual([]);
  });

  it("没有附加参数时是空数组；非法入参不抛", () => {
    expect(bashParams({ command: "ls" }, zh)).toEqual([]);
    expect(bashParams(undefined, zh)).toEqual([]);
    expect(bashParams([1, 2], zh)).toEqual([]);
    // timeout 不是正数时忽略（0 / 负数 / 字符串都不该渲染成「超时 0 秒」）。
    expect(bashParams({ command: "ls", timeout: 0 }, zh)).toEqual([]);
    expect(bashParams({ command: "ls", timeout: "300000" }, zh)).toEqual([]);
  });
});

// 「认不出的键怎么办」这一档已随 `bashExtraInput` 一起交出：现在由
// `lib/toolInput.describeToolInput` 统一摊开（`toolInput.test.ts` 里钉住了
// 「CLI 新增参数照样渲染成字段与值」）。这里只留 `bashParams` 自己的口径。
