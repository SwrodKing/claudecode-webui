import { describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { Dialog } from "./Dialog";
import { Select } from "./Select";

// 回归：Select / Menu 的弹层是挂在 body 上的 Portal，React 事件却沿组件树冒泡到
// Dialog 的遮罩层；遮罩层用 DOM 包含关系判断「点在外面」，于是点一下下拉项就把
// 整个弹窗关掉（设置页里改协议、部署页里选版本都会踩到）。
describe("Dialog 与 Portal 弹层", () => {
  it("点击下拉选项不会关闭弹窗", () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} label="测试弹窗" title="测试弹窗">
        <Select
          value="a"
          ariaLabel="选择"
          options={[
            { value: "a", label: "选项 A" },
            { value: "b", label: "选项 B" },
          ]}
          onChange={() => {}}
        />
      </Dialog>,
    );

    fireEvent.click(screen.getByRole("button", { name: "选择" }));
    fireEvent.mouseDown(screen.getByRole("option", { name: "选项 B" }));
    fireEvent.click(screen.getByRole("option", { name: "选项 B" }));

    expect(onClose).not.toHaveBeenCalled();
  });

  it("点击遮罩仍然关闭弹窗", () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} label="测试弹窗" title="测试弹窗">
        <p>内容</p>
      </Dialog>,
    );
    fireEvent.mouseDown(screen.getByRole("dialog").parentElement as HTMLElement);
    expect(onClose).toHaveBeenCalled();
  });

  // 回归：下拉 / 时间面板展开时按 Esc，只该关面板，不该连弹窗一起关掉。
  //
  // 两条 Esc 处理都挂在 `document` 上（`useDismiss` 与 `Dialog`），而
  // `stopPropagation` 挡不住**同一个节点上**的其它监听——同在冒泡阶段时，一次 Esc
  // 先关浮层、再被 Dialog 看见，整个弹窗跟着消失（自动化任务的时间面板里截图复现过）。
  // 所以 `useDismiss` 改在**捕获阶段**监听。
  it("面板展开时 Esc 只关面板，弹窗还在", () => {
    const onClose = vi.fn();
    render(
      <Dialog open onClose={onClose} label="测试弹窗" title="测试弹窗">
        <Select
          value="a"
          ariaLabel="选择"
          options={[
            { value: "a", label: "选项 A" },
            { value: "b", label: "选项 B" },
          ]}
          onChange={() => {}}
        />
      </Dialog>,
    );

    fireEvent.click(screen.getByRole("button", { name: "选择" }));
    expect(screen.getByRole("listbox", { name: "选择" })).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "选择" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();

    // 面板已经收起，第二次 Esc 才关弹窗。
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

// 回归：多层弹窗叠加时，下层**自己**重渲染不能抢走「栈尾」。
//
// 调用点几乎都传内联 onClose；effect 依赖里带着它，下层任何一次自身重渲染都会让它
// 先从栈里摘掉自己、再压回栈顶 —— 之后 Esc 关的是下层，上层再也关不掉，
// 而且 body.overflow 被还原成打开前的值，背景又能滚了。
describe("Dialog 叠加", () => {
  it("下层自身重渲染后 Esc 仍关最上面那个，且背景保持锁定", () => {
    const closeLower = vi.fn();
    const closeUpper = vi.fn();

    function Lower() {
      const [tick, setTick] = useState(0);
      return (
        <Dialog open onClose={() => closeLower()} label="下层" title="下层">
          <button type="button" onClick={() => setTick(tick + 1)}>
            bump {tick}
          </button>
        </Dialog>
      );
    }

    render(
      <>
        <Lower />
        <Dialog open onClose={() => closeUpper()} label="上层" title="上层">
          <p>upper</p>
        </Dialog>
      </>,
    );
    expect(document.body.style.overflow).toBe("hidden");

    // 只让下层重渲染（模拟 store 事件导致无关重绘）。
    fireEvent.click(screen.getByRole("button", { name: /bump/ }));

    fireEvent.keyDown(document, { key: "Escape" });
    expect(closeUpper).toHaveBeenCalledTimes(1);
    expect(closeLower).not.toHaveBeenCalled();
    expect(document.body.style.overflow).toBe("hidden");
  });
});

// 回归：嵌套弹窗（设置抽屉里再开一个编辑弹窗）。
//
// 内层面板是挂在 body 上的 Portal，不在外层面板的 DOM 里；React 事件却仍沿组件树
// 冒泡到外层遮罩，而外层用 `panelRef.contains(target)` 判断「点在外面」——点内层
// 弹窗的任何一个像素都会把外层一起关掉（设置页会当着用户的面消失，截图复现过）。
describe("Dialog 嵌套", () => {
  it("点内层弹窗不会关掉外层", () => {
    const closeLower = vi.fn();
    const closeUpper = vi.fn();
    render(
      <>
        <Dialog open onClose={closeLower} label="外层" title="外层">
          <p>lower</p>
        </Dialog>
        <Dialog open onClose={closeUpper} label="内层" title="内层">
          <button type="button">inner</button>
        </Dialog>
      </>,
    );

    fireEvent.mouseDown(screen.getByRole("button", { name: "inner" }));
    expect(closeLower).not.toHaveBeenCalled();
    expect(closeUpper).not.toHaveBeenCalled();
  });

  it("点内层遮罩仍然只关内层", () => {
    const closeLower = vi.fn();
    const closeUpper = vi.fn();
    render(
      <>
        <Dialog open onClose={closeLower} label="外层" title="外层">
          <p>lower</p>
        </Dialog>
        <Dialog open onClose={closeUpper} label="内层" title="内层">
          <p>inner</p>
        </Dialog>
      </>,
    );

    // 内层遮罩：挂着内层面板的那个 `.fixed`。
    const upperOverlay = screen.getByRole("dialog", { name: "内层" }).parentElement as HTMLElement;
    fireEvent.mouseDown(upperOverlay);
    expect(closeUpper).toHaveBeenCalled();
    expect(closeLower).not.toHaveBeenCalled();
  });
});

describe("Dialog 的居中模式", () => {
  it("centered 时移动端也居中、四角圆角（不再从底部升起）", () => {
    const { baseElement } = render(
      <Dialog open onClose={() => {}} label="图" centered>
        <img src="/a.png" alt="图" />
      </Dialog>,
    );
    const overlay = baseElement.querySelector(".fixed") as HTMLElement;
    expect(overlay.className).toContain("items-center");
    expect(overlay.className).not.toContain("items-end");
    // 四角圆角：不能是只圆上面两角
    expect(overlay.querySelector("[role=dialog]")?.className).toContain("rounded-2xl");
    expect(overlay.querySelector("[role=dialog]")?.className).not.toContain("rounded-t-2xl");
  });

  it("默认（表单类）仍是底部 sheet", () => {
    const { baseElement } = render(
      <Dialog open onClose={() => {}} label="表单">
        <p>内容</p>
      </Dialog>,
    );
    const overlay = baseElement.querySelector(".fixed") as HTMLElement;
    expect(overlay.className).toContain("items-end");
  });

  // 设置页这类 fullScreen 面板在桌面端有确定高度（md:h-[82vh]）：
  // 只用 items-stretch 会让它退化成 flex-start，面板顶在上沿、纵向不居中。
  it("fullScreen 移动端铺满、桌面端纵向居中", () => {
    const { baseElement } = render(
      <Dialog open onClose={() => {}} label="设置" fullScreen panelClassName="h-[100dvh] md:h-[82vh]">
        <p>内容</p>
      </Dialog>,
    );
    const overlay = baseElement.querySelector(".fixed") as HTMLElement;
    expect(overlay.className).toContain("items-stretch");
    expect(overlay.className).toContain("md:items-center");
  });
});

// 回归：纯标题的确认框（`askConfirm` 不带 message）曾经渲染出一个空的 body 容器，
// 标题分隔线与底栏分隔线之间夹着一条 24px 高的空白带，弹窗看着像画错了。
describe("Dialog 的空 body", () => {
  it("没有内容时不渲染 body 容器", () => {
    const { baseElement } = render(
      <Dialog
        open
        onClose={() => {}}
        label="确认"
        title="确认"
        footer={<button type="button">确定</button>}
      >
        {null}
      </Dialog>,
    );
    const panel = baseElement.querySelector("[role=dialog]") as HTMLElement;
    // 只有 header 与 footer 两个子节点，中间那条空 body 不该存在。
    expect(panel.children.length).toBe(2);
    expect(panel.querySelector(".dsh-scroll")).toBeNull();
  });

  it("有内容时照常渲染 body", () => {
    const { baseElement } = render(
      <Dialog open onClose={() => {}} label="确认" title="确认">
        <p>内容</p>
      </Dialog>,
    );
    expect(baseElement.querySelector("[role=dialog] .dsh-scroll p")?.textContent).toBe("内容");
  });
});

// 回归：模态必须挂在 body 上，不能就地渲染在触发它的那棵子树里。
//
// 消息行为离屏跳过绘制带着 `content-visibility: auto`（隐含 `contain: paint`），
// 它会让所在元素成为 `position: fixed` 后代的**包含块**并裁掉溢出。就地渲染时
// 用户气泡里点开的图片灯箱被关进那一条消息：遮罩缩成一个小方块、关闭按钮被裁掉，
// 桌面模式也关不掉（截图复现）。Portal 是这类问题唯一的通用解。
describe("Dialog 挂载位置", () => {
  it("渲染到 body，不出现在调用方子树里", () => {
    const { container, baseElement } = render(
      <div style={{ contentVisibility: "auto" }}>
        <Dialog open onClose={() => {}} label="弹窗">
          <p>内容</p>
        </Dialog>
      </div>,
    );
    expect(container.querySelector("[role=dialog]")).toBeNull();
    const panel = baseElement.querySelector("[role=dialog]") as HTMLElement;
    expect(panel).toBeTruthy();
    // 直接子级就是遮罩，遮罩的父节点是 body。
    expect(panel.parentElement?.parentElement).toBe(document.body);
  });
});

