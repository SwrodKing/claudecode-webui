import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { SettingsDrawer, paneMounted } from "./SettingsDrawer";

// 模型页（含凭证明文处理）已从设置页签挪到左侧栏功能区（整页视图，见 FeaturePage）：
// 它的用例在 settings/ModelsSettings.test.tsx，这里只钉住抽屉自己的那几页。
describe("设置页签", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 模型 / 技能 / 插件 / MCP 的入口都已挪到左侧栏功能区，设置抽屉里不再有这四页。
  it("不再包含模型 / 技能 / 插件 / MCP 页签", async () => {
    await act(async () => {
      render(<SettingsDrawer open onClose={() => {}} />);
    });
    const nav = screen.getByRole("navigation");
    for (const name of ["模型", "技能", "插件", "MCP"]) {
      expect(within(nav).queryByRole("button", { name })).toBeNull();
    }
    expect(within(nav).getByRole("button", { name: "通用" })).toBeInTheDocument();
    expect(within(nav).getByRole("button", { name: "关于" })).toBeInTheDocument();
  });

  // CLI 页紧排在「通用」后面：它放的是最常调的两项子代理限制与空闲回收。
  it("CLI 页排在第二个", async () => {
    await act(async () => {
      render(<SettingsDrawer open onClose={() => {}} />);
    });
    const nav = screen.getByRole("navigation");
    const names = within(nav)
      .getAllByRole("button")
      .map((b) => b.textContent);
    expect(names[0]).toBe("通用");
    expect(names[1]).toBe("CLI");
  });

  // 这一页叫「加速」不叫「代理」：它同时管代理与 npm 镜像源，而后者与「部署」页的
  // 下载源是两件事（那边只管 claude 二进制本身）。改名时别只改组件、漏了页签。
  it("第四页是「加速」，不再叫「代理」", async () => {
    await act(async () => {
      render(<SettingsDrawer open onClose={() => {}} />);
    });
    const nav = screen.getByRole("navigation");
    const names = within(nav)
      .getAllByRole("button")
      .map((b) => b.textContent);
    expect(names[3]).toBe("加速");
    expect(within(nav).queryByRole("button", { name: "代理" })).toBeNull();
  });
});

// 移动端导航是一条横向滚动条：七项在 360px 宽里放不下，从侧栏「有更新」直接落到
// 靠后的页（访问 / 关于）时，选中项可能整颗在屏幕外——用户看不到「现在在哪一页」。
describe("设置导航的可见性", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // 动机就是「从侧栏『有更新』直接落到部署 / 访问 / 关于」：打开那一刻选中的页签
  // 可能在屏幕外，必须先把它滚进来，而不是等用户自己点一下。
  it("带着初始页签打开时就把该页签滚进视野", async () => {
    const spy = vi.fn();
    const proto = Element.prototype as unknown as { scrollIntoView?: unknown };
    const original = proto.scrollIntoView;
    proto.scrollIntoView = spy;
    try {
      await act(async () => {
        render(<SettingsDrawer open onClose={() => {}} initialTab="deploy" />);
      });
      const nav = screen.getByRole("navigation");
      const deploy = within(nav).getByRole("button", { name: "部署" });
      expect(spy).toHaveBeenCalled();
      expect(spy.mock.instances[0]).toBe(deploy);
      expect(spy).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
    } finally {
      proto.scrollIntoView = original;
    }
  });

  it("切页签后把当前项滚进视野", async () => {
    const spy = vi.fn();
    // jsdom 没有 scrollIntoView：装上桩再卸掉。
    const proto = Element.prototype as unknown as { scrollIntoView?: unknown };
    const original = proto.scrollIntoView;
    proto.scrollIntoView = spy;
    try {
      await act(async () => {
        render(<SettingsDrawer open onClose={() => {}} />);
      });
      spy.mockClear();
      const nav = screen.getByRole("navigation");
      const about = within(nav).getByRole("button", { name: "关于" });

      fireEvent.click(about);
      await act(async () => {});

      expect(spy).toHaveBeenCalled();
      expect(spy.mock.instances[0]).toBe(about);
    } finally {
      proto.scrollIntoView = original;
    }
  });
});

// 设置抽屉常加载（不 lazy）之后，剩下的割裂点只有「首次点进某一页的那一帧」：
// `setTab` 与 `setVisited` 是两次状态更新，`mount` 若只认 `visited.has(x)`，
// 这一帧内容区就是空的（标题栏还在、正文闪一下空白）。
// **钉纯函数而不是钉渲染**：`fireEvent` 被 `act()` 包着，effect 会同步冲掉，
// jsdom 里根本看不到那一帧——曾经写成渲染断言，把实现改回旧写法也照样通过。
describe("paneMounted", () => {
  it("当前页签即使还没进过 visited 也要挂载", () => {
    expect(paneMounted("cli", "cli", new Set(["general"]))).toBe(true);
  });

  it("访问过的页签切走之后仍然挂载（只 hidden，保留滚动与表单状态）", () => {
    expect(paneMounted("general", "deploy", new Set(["general", "deploy"]))).toBe(true);
  });

  it("既不是当前页签、也没访问过的页签不挂载", () => {
    expect(paneMounted("general", "access", new Set(["general"]))).toBe(false);
  });
});
