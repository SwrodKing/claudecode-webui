// 免审批命令前缀的编辑弹窗：一行一项、就地增删、三颗按钮都在标题区。
//
// 钉住四件事：
// ① 保存前的清洗与校验（去空、去重、挡畸形字符、条数上限）；
// ② 「添加 / 保存 / 关闭」都在标题区，不在底栏——内容会滚，底栏按钮要滚到底才看得见；
// ③ 滚动区右侧给滚动条留槽位；
// ④ 关窗时先问「放弃未保存的改动」，别让改了一半的内容悄悄消失。
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { BashPrefixDialog } from "./BashPrefixDialog";
import { SystemDialogs } from "../../common/SystemDialogs";
import { MAX_BASH_PREFIXES } from "../../../lib/bashPrefix";

afterEach(cleanup);

function open(
  value: string[],
  {
    onSave = vi.fn(async () => true),
    onClose = vi.fn(),
    dialogs = false,
  }: { onSave?: (next: string[]) => Promise<boolean>; onClose?: () => void; dialogs?: boolean } = {},
) {
  render(
    <>
      <BashPrefixDialog open onClose={onClose} value={value} onSave={onSave} />
      {dialogs && <SystemDialogs />}
    </>,
  );
  return { onSave, onClose };
}

const row = (n: number) => screen.getByRole("textbox", { name: `第 ${n} 条前缀` });

describe("BashPrefixDialog", () => {
  it("一条一项渲染", () => {
    open(["python3", "go"]);
    expect(row(1)).toHaveValue("python3");
    expect(row(2)).toHaveValue("go");
  });

  it("添加后焦点落在新行", () => {
    open(["python3"]);
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    expect(row(2)).toHaveValue("");
    expect(document.activeElement).toBe(row(2));
  });

  it("删除只去掉那一行", () => {
    open(["python3", "go", "node"]);
    fireEvent.click(screen.getByRole("button", { name: "删除第 2 条前缀" }));
    expect(screen.getAllByRole("textbox")).toHaveLength(2);
    expect(row(2)).toHaveValue("node");
  });

  it("保存时去空、去重后落补丁并关闭", async () => {
    const { onSave, onClose } = open(["python3", "go"]);
    fireEvent.change(row(2), { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    fireEvent.change(row(3), { target: { value: "node" } });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    fireEvent.change(row(4), { target: { value: "python3" } });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });
    // 空白行丢掉，重复项只留第一次出现的那条。
    expect(onSave).toHaveBeenCalledWith(["python3", "node"]);
    expect(onClose).toHaveBeenCalled();
  });

  // 畸形前缀会被 CLI 静默忽略：用户会以为豁免生效了。必须在弹窗里当场挡住。
  it("含括号 / 星号时当场报错，不发请求", async () => {
    const { onSave } = open(["python3"]);
    fireEvent.change(row(1), { target: { value: "python3(py" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByText(/含有不支持的字符/)).toBeInTheDocument();
  });

  it("内容没变时保存不发请求，只关闭", async () => {
    const { onSave, onClose } = open(["python3"]);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it("条数到上限后「添加」禁用", () => {
    open(Array.from({ length: MAX_BASH_PREFIXES }, (_, i) => `cmd${i}`));
    expect(screen.getByRole("button", { name: "添加" })).toBeDisabled();
  });

  // 内容会滚：底栏按钮得先滚到底才看得见，而「添加一条」与滚到第几行无关。
  it("添加 / 保存 / 关闭都在标题区，没有底栏", () => {
    open(["python3"]);
    const dialog = screen.getByRole("dialog");
    const header = dialog.querySelector("header") as HTMLElement;
    expect(header.textContent).toContain("添加");
    expect(header.textContent).toContain("保存");
    expect(header.querySelector('[aria-label="关闭"]')).not.toBeNull();
    expect(dialog.querySelector("footer")).toBeNull();
  });

  // `.dsh-scroll` 的滚动条在桌面上是占位的（8px），输入框占满整行宽度：
  // 不留槽位时它正好压在输入框右边框上。
  it("滚动区右侧给滚动条留出槽位", () => {
    open(["python3"]);
    const padded = screen.getByRole("dialog").querySelector(".dsh-scroll > div") as HTMLElement;
    expect(padded.className).toContain("pr-2");
  });

  it("保存失败时留在弹窗里并说明", async () => {
    const onSave = vi.fn(async () => false);
    const { onClose } = open(["python3"], { onSave });
    fireEvent.change(row(1), { target: { value: "go" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText(/没有保存成功/)).toBeInTheDocument();
  });

  // 改了一半点关闭（或按 Esc）不该让改动悄悄消失，但没改过就别多问一句。
  it("有未保存改动时关闭先确认，取消则留在弹窗里", async () => {
    const { onClose } = open(["python3"], { dialogs: true });
    fireEvent.change(row(1), { target: { value: "go" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    });
    expect(await screen.findByText("放弃未保存的改动？")).toBeInTheDocument();
    await act(async () => {
      screen.getByText("继续编辑").click();
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("没有改动时关闭不弹确认", async () => {
    const { onClose } = open(["python3"], { dialogs: true });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    });
    expect(screen.queryByText("放弃未保存的改动？")).toBeNull();
    expect(onClose).toHaveBeenCalled();
  });
});
