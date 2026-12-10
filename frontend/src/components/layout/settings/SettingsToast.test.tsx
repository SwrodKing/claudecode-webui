import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import {
  SAVED_TOAST_MS,
  SettingsPaneActive,
  SettingsToastProvider,
  SettingsToastViewport,
  useSettingsNotice,
  useSettingsSaveToast,
} from "./SettingsToast";
import { useAppStore } from "../../../store/useAppStore";

// 设置页的保存回执从「页头右端一颗徽标」改成了「弹窗内容区顶部一条 toast」：
// 那颗在面板窄、内容长时会被挤到边角上甚至看不见（用户报的「有时被遮挡」）。
// 这里钉住的是新通道的三条规矩：保存中 → 已保存、失败要收掉那句「保存中…」、
// 切走的那一页不许跟着弹「保存中…」（`settingsSaving` 是全局一个标志）。

/** 一页的替身：只是把 hook 的结果接到按钮上，方便逐帧驱动。 */
function Pane({ saving, savingLabel }: { saving: boolean; savingLabel?: string }) {
  const toast = useSettingsSaveToast(saving, { savingLabel });
  return (
    <>
      <button type="button" onClick={() => toast.saved()}>
        标记已保存
      </button>
      <button type="button" onClick={() => toast.saved("已保存并重启 Claude")}>
        标记已保存并重启
      </button>
    </>
  );
}

function harness(props: { saving: boolean; active?: boolean; savingLabel?: string }) {
  // `SettingsPaneActive` 必须包在页面**外面**（与 `SettingsDrawer` 里的挂法一致）：
  // 包在页面里面的话，页面自己的 hook 读不到它，永远按「可见」算。
  const ui = (p: { saving: boolean; active?: boolean }) => (
    <SettingsToastProvider>
      <SettingsToastViewport />
      <SettingsPaneActive active={p.active ?? true}>
        <Pane saving={p.saving} savingLabel={props.savingLabel} />
      </SettingsPaneActive>
    </SettingsToastProvider>
  );
  const view = render(ui({ saving: props.saving, active: props.active }));
  return {
    set: (next: { saving: boolean; active?: boolean }) =>
      act(() => {
        view.rerender(ui({ saving: next.saving, active: next.active ?? props.active }));
      }),
    click: (name: string) =>
      act(() => {
        screen.getByRole("button", { name }).click();
      }),
  };
}

describe("设置弹窗内的保存回执", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useAppStore.setState({ toast: null });
  });
  afterEach(() => {
    act(() => useAppStore.getState().clearToast());
    vi.useRealTimers();
  });

  it("保存中弹一句，成功后换成已保存并自己消失", () => {
    const h = harness({ saving: false });
    h.set({ saving: true });
    expect(screen.getByRole("status")).toHaveTextContent("保存中…");

    h.click("标记已保存");
    expect(screen.getByRole("status")).toHaveTextContent("已保存");

    act(() => {
      vi.advanceTimersByTime(SAVED_TOAST_MS + 50);
    });
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  // 加速页保存会顺带重开会话，只说「已保存」会漏掉那件事。
  it("两句话都可以换文案（加速页要说清顺带重启了 Claude）", () => {
    const h = harness({ saving: false, savingLabel: "保存并重启中…" });
    h.set({ saving: true });
    expect(screen.getByRole("status")).toHaveTextContent("保存并重启中…");
    h.click("标记已保存并重启");
    expect(screen.getByRole("status")).toHaveTextContent("已保存并重启 Claude");
  });

  // 失败时没有 `saved()`：那句「保存中…」不会自己变成「已保存」，必须收掉，
  // 否则界面上永远挂着一条「正在保存」。原因由各页自己的就地报错负责。
  it("保存结束却没有成功：收掉「保存中…」，不留一条永远挂着的提示", () => {
    const h = harness({ saving: false });
    h.set({ saving: true });
    expect(screen.getByRole("status")).toHaveTextContent("保存中…");
    h.set({ saving: false });
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  // `settingsSaving` 是全局一个标志，而切走的那一页仍然挂载着：不判可见性的话，
  // 在「通用」改一项会让同时在页面上的 CLI / 访问页一起弹「保存中…」。
  it("切走的那一页不弹「保存中…」", () => {
    const h = harness({ saving: false, active: false });
    h.set({ saving: true, active: false });
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  // 「已保存」是保存那一页的结果，与它当时在不在前台无关。
  it("保存期间被切走，结果照样报（已保存不看可见性）", () => {
    const h = harness({ saving: false });
    h.set({ saving: true });
    h.set({ saving: false, active: false });
    h.click("标记已保存");
    expect(screen.getByRole("status")).toHaveTextContent("已保存");
  });

  // 没有宿主（独立渲染的页面 / 单测）时：结果退回全局 toast，但**「保存中…」不弹**——
  // 全局那条没有「收掉」这条路径，保存万一失败就会永远挂在屏幕底部。
  it("没有宿主时不弹「保存中…」，只有结果落到全局 toast", () => {
    function Standalone({ saving }: { saving: boolean }) {
      const toast = useSettingsSaveToast(saving);
      return (
        <button type="button" onClick={() => toast.saved()}>
          标记已保存
        </button>
      );
    }
    const view = render(<Standalone saving={false} />);
    view.rerender(<Standalone saving />);
    expect(useAppStore.getState().toast).toBeNull();

    act(() => {
      screen.getByRole("button", { name: "标记已保存" }).click();
    });
    expect(useAppStore.getState().toast?.text).toBe("已保存");
  });
});

describe("设置页里的说明性提示", () => {
  beforeEach(() => {
    useAppStore.setState({ toast: null });
  });
  afterEach(() => {
    act(() => useAppStore.getState().clearToast());
  });

  function Notice({ text }: { text: string }) {
    const notify = useSettingsNotice();
    return (
      <button type="button" onClick={() => notify(text)}>
        说话
      </button>
    );
  }

  it("有宿主时落在弹窗顶部那条，不动全局 toast", () => {
    render(
      <SettingsToastProvider>
        <SettingsToastViewport />
        <Notice text="请先在「设置 → 部署」里安装沙箱依赖" />
      </SettingsToastProvider>,
    );
    act(() => {
      screen.getByRole("button", { name: "说话" }).click();
    });
    expect(screen.getByRole("status")).toHaveTextContent("安装沙箱依赖");
    // 全局那条仍是空的：弹窗里的话不该同时从屏幕底部再冒一遍。
    expect(useAppStore.getState().toast).toBeNull();
  });

  // 没有宿主（独立渲染的页面 / 单测）时退回全局 toast，不能把话吞掉。
  it("没有宿主时退回全局 toast", () => {
    render(<Notice text="一句话" />);
    act(() => {
      screen.getByRole("button", { name: "说话" }).click();
    });
    expect(useAppStore.getState().toast?.text).toBe("一句话");
  });
});
