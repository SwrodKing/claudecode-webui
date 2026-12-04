import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../common/SystemDialogs", () => ({ askConfirm: vi.fn().mockResolvedValue(true) }));
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SkillsSettings } from "./SkillsSettings";
import { useSkillsStore } from "../../store/useSkillsStore";
import { useAppStore } from "../../store/useAppStore";
import type { SkillDoc, SkillsPayload } from "../../transport/types";

const load = vi.fn();
const read = vi.fn();
const save = vi.fn();
const remove = vi.fn();
const clearDoc = vi.fn();
const setError = vi.fn();
const importEntries = vi.fn();
const importFromPaths = vi.fn();

const DATA: SkillsPayload = {
  personal: [
    { name: "summarize", scope: "personal", description: "Summarize the diff", path: "/data/claude/.claude/skills/summarize/SKILL.md", updated: "2026-11-16T10:00:00Z", size: 120, read_only: false },
  ],
  project: [
    { name: "deploy", scope: "project", description: "Deploy to prod", path: "/work/.claude/skills/deploy/SKILL.md", updated: "2026-11-16T10:00:00Z", size: 90, read_only: false },
  ],
  synced: [
    { name: "pdf", scope: "synced", description: "Anthropic built-in", path: "/data/claude/.claude/skills/synced/pdf/SKILL.md", updated: "2026-11-16T10:00:00Z", size: 80, read_only: true },
  ],
  project_root: "/work",
  personal_root: "/data/claude/.claude/skills",
};

function doc(over: Partial<SkillDoc> = {}): SkillDoc {
  return {
    name: "summarize",
    scope: "personal",
    description: "Summarize the diff",
    path: "/data/claude/.claude/skills/summarize/SKILL.md",
    updated: "2026-11-16T10:00:00Z",
    size: 120,
    read_only: false,
    content: "---\ndescription: Summarize the diff\n---\n",
    ...over,
  };
}

beforeEach(() => {
  load.mockReset().mockResolvedValue(undefined);
  // 真 store 的 read/save 会同时更新 doc；这里照做，否则组件拿不到当前正文。
  read.mockReset().mockImplementation(async () => {
    const d = doc();
    useSkillsStore.setState({ doc: d });
    return d;
  });
  save.mockReset().mockImplementation(async (_scope, _name, content) => {
    const d = doc({ content });
    useSkillsStore.setState({ doc: d });
    return d;
  });
  remove.mockReset().mockResolvedValue(true);
  clearDoc.mockReset();
  // 真 store 的 clearDoc 会把 doc 清掉；这里照做，否则关闭编辑器后组件仍读到旧 doc。
  clearDoc.mockImplementation(() => useSkillsStore.setState({ doc: null }));
  setError.mockReset();
  importEntries.mockReset().mockResolvedValue([]);
  importFromPaths.mockReset().mockResolvedValue([]);
  useSkillsStore.setState({
    cwd: "",
    data: DATA,
    doc: null,
    error: null,
    busy: false,
    load,
    read,
    save,
    remove,
    clearDoc,
    setError,
    importEntries,
    importFromPaths,
  } as never);
  // 项目技能按工作区取，组件默认目标来自这里。
  useAppStore.setState({ workspaces: [{ path: "/work", name: "work", last_used: "", exists: true }] });
});

describe("SkillsSettings", () => {
  it("按来源列出技能并显示命令名", () => {
    render(<SkillsSettings cwd="/work" />);
    expect(screen.getByText("summarize")).toBeTruthy();
    expect(screen.getByText("deploy")).toBeTruthy();
    expect(screen.getByText("pdf")).toBeTruthy();
    expect(load).toHaveBeenCalledWith("/work");
  });

  // 移动端是单列：技能列表长过一屏、编辑区又跟在它下面，而功能区的页面容器
  // （`SETTINGS_PANE_FLEX`）本身不带滚动。滚动必须落在这一页的根节点上，
  // 否则手指划在列表上什么都不会动（截图复现过）。
  it("根节点是移动端的滚动容器，桌面才把滚动交还给两栏各自", () => {
    const { container } = render(<SkillsSettings cwd="/work" />);
    const root = container.firstElementChild as HTMLElement;
    expect(root.className.split(/\s+/)).toContain("overflow-y-auto");
    expect(root.className.split(/\s+/)).toContain("md:overflow-hidden");
    // 列表那一列在移动端不再自成一个滚动容器（高度等于内容，划它不会有反应），
    // 桌面才需要它自己滚。
    const column = screen.getByText("个人").closest(".dsh-scroll") as HTMLElement;
    expect(column).not.toBeNull();
    // 按整词比：`md:overflow-y-auto` 里也含 `overflow-y-auto` 这几个字母。
    const listClasses = column.className.split(/\s+/);
    expect(listClasses).not.toContain("overflow-y-auto");
    expect(listClasses).toContain("md:overflow-y-auto");
  });

  // 顶栏这一排和 MCP / 模型 / 自动化任务同一套：只有「新建」是主题色主按钮，
  // 刷新与导入是次要动作。尺寸统一 sm，图标 13。
  it("顶栏动作：新建是主题色，刷新/导入不是", () => {
    render(<SkillsSettings cwd="/work" />);
    const classes = (name: string) => screen.getByRole("button", { name }).className.split(/\s+/);
    expect(classes("新建")).toContain("bg-brand");
    expect(classes("刷新")).not.toContain("bg-brand");
    expect(classes("导入")).not.toContain("bg-brand");
    for (const name of ["新建", "刷新", "导入"]) {
      expect(classes(name)).toContain("px-2.5");
    }
  });

  it("选中技能后加载正文并可保存", async () => {
    render(<SkillsSettings cwd="/work" />);
    fireEvent.click(screen.getByText("summarize"));
    await waitFor(() => expect(read).toHaveBeenCalledWith("personal", "summarize"));

    const editor = await screen.findByRole("textbox", { name: "" });
    // 选中后编辑区出现命令名标题
    expect(screen.getByText("/summarize")).toBeTruthy();
    fireEvent.change(editor, { target: { value: "---\ndescription: 改过了\n---\n" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith("personal", "summarize", "---\ndescription: 改过了\n---\n"));
  });

  it("只读来源不给删除按钮", async () => {
    read.mockImplementation(async () => {
      const d = doc({ scope: "synced", name: "pdf", read_only: true });
      useSkillsStore.setState({ doc: d });
      return d;
    });
    render(<SkillsSettings cwd="/work" />);
    fireEvent.click(screen.getByText("pdf"));
    await waitFor(() => expect(screen.getByText("/pdf")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
    expect(screen.getByText("该来源只读")).toBeTruthy();
  });

  it("项目技能可以选目标工作区，保存时按该作用域提交", async () => {
    useAppStore.setState({
      workspaces: [
        { path: "/work", name: "work", last_used: "", exists: true },
        { path: "/data/other", name: "other", last_used: "", exists: true },
      ],
    });
    render(<SkillsSettings cwd="/work" />);
    fireEvent.click(screen.getByRole("button", { name: "新建" }));
    fireEvent.change(screen.getByPlaceholderText("技能名（会成为 /命令名）"), { target: { value: "lint" } });

    fireEvent.click(screen.getByRole("button", { name: "作用域" }));
    fireEvent.click(screen.getByRole("option", { name: "项目" }));
    fireEvent.click(screen.getByRole("button", { name: "目标工作区" }));
    fireEvent.click(screen.getByRole("option", { name: /other/ }));
    expect(screen.getByText(/写入 \/data\/other\/\.claude\/skills/)).toBeTruthy();
    // 目标换到别的工作区，列表跟着重新加载。
    await waitFor(() => expect(load).toHaveBeenCalledWith("/data/other"));

    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith("project", "lint", expect.stringContaining("description:")));
  });

  it("导入完成后弹窗关闭，结果留在页面上", async () => {
    importEntries.mockResolvedValue([{ name: "alpha", ok: true }]);
    render(<SkillsSettings cwd="/work" />);
    fireEvent.click(screen.getByRole("button", { name: /导入/ }));

    const file = new File(["---\ndescription: alpha\n---\n"], "alpha.md");
    fireEvent.change(screen.getByLabelText("选择技能文件"), { target: { files: [file] } });
    await screen.findByDisplayValue("alpha");

    fireEvent.click(screen.getByRole("button", { name: /导入 1 个/ }));
    await waitFor(() => expect(importEntries).toHaveBeenCalled());
    // 弹窗关掉，页面顶部给一句结论。
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "导入技能" })).toBeNull());
    expect(screen.getByText(/已导入 1 个技能/)).toBeTruthy();
  });

  it("新建时名字为空不能提交", () => {
    render(<SkillsSettings cwd="/work" />);
    fireEvent.click(screen.getByRole("button", { name: "新建" }));
    const create = screen.getByRole("button", { name: "创建" }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
  });

  // store 是模块级的，doc 在页面卸载后仍然留着。组件重挂时必须从它起步，
  // 否则页头写着 `/xxx`、编辑区却是空串，还因为 draft !== doc.content 误报「未保存」
  // ——用户看到的就是「关掉技能中心再进来，上次打开的技能被清空了」。
  it("重新进入页面时恢复上次打开的技能正文", async () => {
    useSkillsStore.setState({ doc: doc() });
    const first = render(<SkillsSettings cwd="/work" />);
    const editor = (await screen.findByRole("textbox")) as HTMLTextAreaElement;
    expect(editor.value).toBe("---\ndescription: Summarize the diff\n---\n");
    expect(screen.queryByText("未保存")).toBeNull();
    first.unmount();

    render(<SkillsSettings cwd="/work" />);
    await waitFor(() => expect(screen.getByText("/summarize")).toBeTruthy());
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("---\ndescription: Summarize the diff\n---\n");
    expect(screen.queryByText("未保存")).toBeNull();
  });

  // 左栏只列技能名：description 是给 claude 判断何时加载用的，铺在列表里
  // 三四个技能就占满一屏，反而看不到别的技能。
  it("左栏只显示技能名，不铺 description", () => {
    render(<SkillsSettings cwd="/work" />);
    expect(screen.getByText("summarize")).toBeTruthy();
    expect(screen.queryByText("Summarize the diff")).toBeNull();
    expect(screen.queryByText("Deploy to prod")).toBeNull();
    // 仍然可以悬停看描述。
    expect(screen.getByText("summarize").getAttribute("title")).toBe("Summarize the diff");
  });

  it("打开技能后可以关闭，回到空态", async () => {
    render(<SkillsSettings cwd="/work" />);
    fireEvent.click(screen.getByText("summarize"));
    await waitFor(() => expect(screen.getByText("/summarize")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(clearDoc).toHaveBeenCalled());
    expect(screen.getByText("从左边选一个技能，或新建一个")).toBeTruthy();
  });
});
