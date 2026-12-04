import { describe, expect, it } from "vitest";
import { MAX_TITLE_RUNES, forkTitle, incrementedTitle } from "./forkTitle";

describe("forkTitle", () => {
  it("无编号的标题从（1）起", () => {
    expect(forkTitle("分析 useApp", [])).toBe("分析 useApp（1）");
  });

  it("再分叉自增，不会堆成两个后缀", () => {
    expect(forkTitle("分析 useApp（1）", [])).toBe("分析 useApp（2）");
    expect(forkTitle("分析 useApp（2）", [])).toBe("分析 useApp（3）");
  });

  // 源对话自己带编号时，分叉出来的是「同主体、下一个空号」，
  // 而不是在整串后面再挂一个（`（1）（1）`）；括号形态沿用源标题那一套。
  it("半角括号同样识别，并保留原有形态", () => {
    expect(incrementedTitle("build (3)")).toBe("build (4)");
    expect(incrementedTitle("构建（3）")).toBe("构建（4）");
  });

  // 列表里已经有这个编号（另一个源分叉过、或用户手动改成了同名）：跳到下一个空位。
  it("撞名时继续往后找", () => {
    expect(forkTitle("分析 useApp", ["分析 useApp（1）", "分析 useApp（2）"])).toBe("分析 useApp（3）");
  });

  it("英文界面用半角括号并保留原有风格", () => {
    expect(forkTitle("Analysis", [], "en")).toBe("Analysis (1)");
    expect(incrementedTitle("build (3)", "en")).toBe("build (4)");
  });

  // 后缀是分叉唯一的可见标记，**不能被长度上限截掉**；超长时截主体。
  it("超长标题截主体、保后缀", () => {
    const long = "字".repeat(MAX_TITLE_RUNES);
    const out = forkTitle(long, []);
    expect(Array.from(out).length).toBe(MAX_TITLE_RUNES);
    expect(out.endsWith("（1）")).toBe(true);
    expect(out.startsWith("字".repeat(MAX_TITLE_RUNES - 3))).toBe(true);
  });

  it("空标题也能给出可用标题", () => {
    expect(forkTitle("", [])).toBe("（1）");
  });

  // 用户对源对话的标题前后有空白时，不要带进新标题（后端 normalizeTitle 会折叠，
  // 但前端先处理好、界面与落库才是一致的）。
  it("忽略源标题首尾空白", () => {
    expect(forkTitle("  标题  ", [])).toBe("标题（1）");
  });
});
