import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Composer } from "./Composer";
import { moveDraft, readDraft, writeDraft } from "../../lib/drafts";
import { resetBusyEnterCache, setBusyEnter } from "../../lib/busyEnter";
import { useAppStore } from "../../store/useAppStore";
import { SystemDialogs } from "../common/SystemDialogs";

const pickFnosFiles = vi.fn();
const canPickFnos = vi.fn();
vi.mock("../../lib/fnos", () => ({
  pickFnosFiles: (params: unknown) => pickFnosFiles(params),
  canPickFnos: (opts: { channel?: string | null; inHost: boolean }) => canPickFnos(opts),
  fnosHostAvailable: () => true,
}));

const readHostFile = vi.fn();

// `builtin: true` 是 CLI 给内置命令打的标记（`~/.claude/skills`、`.claude/commands`
// 来的条目没有这个字段），菜单据此把「技能」与「内置指令」分成两段。
const COMMANDS = [
  { name: "compact", description: "压缩以上对话内容", builtin: true },
  { name: "model", description: "选择本会话使用的模型", argumentHint: "[model]", builtin: true },
];

type ComposerProps = React.ComponentProps<typeof Composer>;

/** 一份完整的 props（测试只关心自己那几个），rebuild 时用来换 draftKey。 */
function composerEl(overrides: Partial<ComposerProps> = {}, onSend = vi.fn()) {
  return (
    <Composer
      disabled={false}
      sendBlocked={false}
      starting={false}
      commands={COMMANDS}
      busy={false}
      queued={[]}
      modelOptions={[]}
      selectedKey=""
      selectedEffort=""
      permissionMode=""
      cwd=""
      onSelectModel={vi.fn()}
      onSelectEffort={vi.fn()}
      onPermissionMode={vi.fn()}
      onSend={onSend}
      onQueue={vi.fn(() => true)}
      onDropQueued={vi.fn()}
      onEditQueued={vi.fn()}
      onEditingQueued={vi.fn()}
      onSteerQueued={vi.fn()}
      onInterrupt={vi.fn()}
      draftKey=""
      {...overrides}
    />
  );
}

function setup(overrides: Partial<ComposerProps> = {}) {
  const onSend = vi.fn();
  const utils = render(composerEl(overrides, onSend));
  return { onSend, ...utils };
}

const openMenu = () => fireEvent.click(screen.getByRole("button", { name: "添加" }));

beforeEach(() => {
  pickFnosFiles.mockReset();
  readHostFile.mockReset();
  canPickFnos.mockReset();
  // 默认在飞牛宿主里（unix 通道）：`@` 菜单里才会出现「从飞牛选择」。
  canPickFnos.mockReturnValue(true);
  useAppStore.setState({ readHostFile });
  // 「繁忙时的发送行为」是模块级缓存的偏好：每个用例都从默认的「排队」开始。
  localStorage.removeItem("ccweb2-busy-enter");
  resetBusyEnterCache();
});

describe("Composer 添加菜单", () => {
  it("「+」打开菜单，分「添加」「技能」与「指令」三组", () => {
    setup({ commands: [...COMMANDS, { name: "my-skill", description: "自己装的" }] });
    openMenu();

    expect(screen.getByText("添加")).toBeInTheDocument();
    expect(screen.getByText("技能")).toBeInTheDocument();
    expect(screen.getByText("指令")).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /本地文件/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /从飞牛选择/ })).toBeInTheDocument();
  });

  it("点指令把 /name 插进输入框", () => {
    setup();
    openMenu();

    fireEvent.click(screen.getByRole("menuitem", { name: /compact/ }));

    const input = screen.getByRole("textbox", { name: "消息输入框" }) as HTMLTextAreaElement;
    expect(input.value).toBe("/compact ");
  });

  it("从飞牛选中图片时读成附件", async () => {
    pickFnosFiles.mockResolvedValue({ state: "ok", paths: ["/vol1/1000/pic/photo.png"] });
    readHostFile.mockResolvedValue({
      name: "photo.png",
      media_type: "image/png",
      size: 3,
      data: "AAAA",
    });
    setup();

    openMenu();
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: /从飞牛选择/ }));
    });

    expect(readHostFile).toHaveBeenCalledWith("/vol1/1000/pic/photo.png");
    expect(await screen.findByText("photo.png")).toBeInTheDocument();
  });

  it("从飞牛选中非图片/PDF 时只写路径引用，不读字节", async () => {
    pickFnosFiles.mockResolvedValue({ state: "ok", paths: ["/vol1/1000/docs/notes.md"] });
    setup();

    openMenu();
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: /从飞牛选择/ }));
    });

    const input = screen.getByRole("textbox", { name: "消息输入框" }) as HTMLTextAreaElement;
    expect(input.value).toBe("/vol1/1000/docs/notes.md\n");
    expect(readHostFile).not.toHaveBeenCalled();
  });

  it("pointerdown 点外部就关：分隔线在 pointerdown 里 preventDefault，收不到 mousedown", () => {
    // 右侧栏分隔线的 onResizeStart 会 preventDefault，浏览器随即不再合成兼容的
    // mousedown；只听 mousedown 时拖分隔线菜单既不关也不跟随宽度。
    setup();
    openMenu();
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent.pointerDown(document.body);

    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("pointerdown 落在菜单或「+」按钮上时不关", () => {
    setup();
    openMenu();

    fireEvent.pointerDown(screen.getByRole("menuitem", { name: /本地文件/ }));
    expect(screen.getByRole("menu")).toBeInTheDocument();

    fireEvent.pointerDown(screen.getByRole("button", { name: "添加" }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("不在飞牛宿主里时给出提示，不新增附件", async () => {
    pickFnosFiles.mockResolvedValue({ state: "skipped", reason: "standalone" });
    setup();

    openMenu();
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: /从飞牛选择/ }));
    });

    expect(await screen.findByText(/无法打开飞牛文件选择器/)).toBeInTheDocument();
  });
});

describe("Composer 指令补全", () => {
  const textarea = () => screen.getByLabelText("消息输入框") as HTMLTextAreaElement;
  const rows = () => within(screen.getByLabelText("指令候选")).getAllByRole("listitem");
  /**
   * 一行里 `/<名字>` 那一段的正文。
   *
   * 不能按「第几个 span」取：行首是图标（`<svg>`，包在 span 里），名字那一列又是
   * 中文短名 + `/名字` 两个 span 并排（对齐 DSH）。`font-mono` 只落在名字那一个上。
   */
  const nameOf = (row: Element | null) =>
    row?.querySelector(".font-mono")?.textContent?.replace(/^\//, "") ?? "";
  /** 高亮行是 `aria-current="true"` 的那一条。 */
  const activeName = () => nameOf(screen.getByLabelText("指令候选").querySelector('[aria-current="true"]'));
  /** 列表里每一行的指令名（按渲染顺序）。 */
  const rowNames = () => rows().map((row) => nameOf(row));

  it("补全列表用中文说明，而不是 CLI 的英文长句", () => {
    setup({
      commands: [
        {
          name: "simplify",
          description: "Skill — Review the changed code for cleanup opportunities and apply the fixes.",
        },
      ],
    });
    fireEvent.change(screen.getByLabelText("消息输入框"), { target: { value: "/si" } });

    expect(screen.getByText("精简改动过的代码")).toBeInTheDocument();
    expect(screen.queryByText(/Skill — Review/)).toBeNull();
  });

  it("列出全部指令，不截断到前几条", () => {
    // 曾经 `.slice(0, 8)`：`+ → 指令` 里有的指令在 `/` 菜单里找不到。
    const many = Array.from({ length: 20 }, (_, i) => ({ name: `skill-${i}`, description: "" }));
    setup({ commands: many });
    fireEvent.change(textarea(), { target: { value: "/" } });

    expect(rows()).toHaveLength(20);
    expect(screen.getByText("/skill-19")).toBeInTheDocument();
  });

  it("前缀命中排在全量子串命中之前", () => {
    setup({
      commands: [
        { name: "update-config", description: "" },
        { name: "debug", description: "" },
        { name: "config-help", description: "" },
      ],
    });
    fireEvent.change(textarea(), { target: { value: "/config" } });

    // `config` 想找的是 config-help；update-config 只是子串命中，不能排在它前面。
    expect(rowNames()).toEqual(["config-help", "update-config"]);
    expect(activeName()).toBe("config-help");
  });

  it("↑↓ 移动高亮，Enter 填入选中的指令", () => {
    setup({
      commands: [
        { name: "compact", description: "" },
        { name: "model", description: "" },
      ],
    });
    const input = textarea();
    fireEvent.change(input, { target: { value: "/" } });
    expect(activeName()).toBe("compact");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(activeName()).toBe("model");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(activeName()).toBe("compact");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("/compact ");
  });

  it("↑ 在第一条时绕到末条", () => {
    setup({
      commands: [
        { name: "compact", description: "" },
        { name: "model", description: "" },
      ],
    });
    const input = textarea();
    fireEvent.change(input, { target: { value: "/" } });

    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(activeName()).toBe("model");
  });

  it("Esc 关掉菜单后不发送，正文原样保留", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ commands: [{ name: "compact", description: "" }], onSend });
    const input = textarea();
    fireEvent.change(input, { target: { value: "/" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByLabelText("指令候选")).toBeNull();
    expect(input.value).toBe("/");

    // Esc 只关这一次：接着敲字（正文变了）菜单就该重新出现。
    fireEvent.change(input, { target: { value: "/m" } });
    expect(screen.getByLabelText("指令候选")).toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("Esc 之后删回同一个 /，菜单照样能再打开", () => {
    setup({ commands: [{ name: "compact", description: "" }] });
    const input = textarea();
    fireEvent.change(input, { target: { value: "/" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByLabelText("指令候选")).toBeNull();

    // 敲一个字再退格删回来：正文又变成一模一样的 `/`，不能被当成「还关着」。
    fireEvent.change(input, { target: { value: "/m" } });
    fireEvent.change(input, { target: { value: "/" } });
    expect(screen.getByLabelText("指令候选")).toBeInTheDocument();
  });

  it("敲出空格后菜单让位，Enter 照常发送", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ commands: [{ name: "compact", description: "" }], onSend });
    const input = textarea();
    fireEvent.change(input, { target: { value: "/compact " } });
    expect(screen.queryByLabelText("指令候选")).toBeNull();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("/compact", [], undefined);
  });

  it("高亮行被滚进视野（指令多到超出一屏时键盘才看得见）", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ name: `skill-${i}`, description: "" }));
    setup({ commands: many });
    const input = textarea();
    fireEvent.change(input, { target: { value: "/" } });

    const spy = vi.fn();
    Element.prototype.scrollIntoView = spy;
    try {
      fireEvent.keyDown(input, { key: "ArrowDown" });
      expect(spy).toHaveBeenCalled();
      // 滚的是高亮那一条（skill-1），不是列表顶部的 skill-0。
      const scrolled = spy.mock.instances[0] as HTMLElement;
      expect(scrolled).toHaveTextContent("/skill-1");
    } finally {
      // @ts-expect-error 删掉桩，别漏给别的用例
      delete Element.prototype.scrollIntoView;
    }
  });

  it("指令与技能分成两段，指令排在前面", () => {
    setup({
      commands: [
        { name: "compact", description: "", builtin: true },
        { name: "vercel-react-best-practices", description: "" },
        { name: "model", description: "", builtin: true },
      ],
    });
    fireEvent.change(textarea(), { target: { value: "/" } });

    // 两段：指令那段先渲染（对齐 DSH 的第一屏），高亮也从第一行开始。
    expect(rowNames()).toEqual(["compact", "model", "vercel-react-best-practices"]);
    expect(activeName()).toBe("compact");
    expect(screen.getByText("技能")).toBeInTheDocument();
    expect(screen.getByText("指令")).toBeInTheDocument();
  });

  it("只有一档时不画分段标题（多一行标题只是白占高度）", () => {
    setup({ commands: [{ name: "compact", description: "", builtin: true }] });
    fireEvent.change(textarea(), { target: { value: "/" } });

    expect(screen.queryByText("技能")).toBeNull();
    expect(screen.queryByText("指令")).toBeNull();
  });

  it("上层重渲染不会把已经翻下去的高亮弹回第一条", () => {
    // 回归：`ChatPane` 每次渲染都现算一份 `visibleCommands()` 数组，`Composer` 若按
    // 数组**引用**做「候选变了就回第一行」的依赖，就会在每一次上层重渲染（思维链每来
    // 一帧就是一次）把 ↑↓ 的成果抹掉，`CommandMenu` 跟着 `scrollIntoView` 把列表滚回
    // 顶部。依赖必须是候选集合的**内容签名**。
    const commands = Array.from({ length: 20 }, (_, i) => ({
      name: `skill-${i}`,
      description: "",
    }));
    const { rerender } = render(composerEl({ commands }));
    const input = textarea();
    fireEvent.change(input, { target: { value: "/" } });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(activeName()).toBe("skill-2");

    // 换一份内容相同、身份不同的数组：等价于上层重渲染。
    rerender(composerEl({ commands: commands.map((c) => ({ ...c })) }));
    expect(activeName()).toBe("skill-2");
  });

  it("内置指令行首带中文短名，技能行只有名字", () => {
    setup({
      commands: [
        { name: "compact", description: "", builtin: true },
        { name: "my-skill", description: "" },
      ],
    });
    fireEvent.change(textarea(), { target: { value: "/" } });

    const [builtinRow, skillRow] = rows();
    // 「压缩 compact」：中文含义在前，实际要敲的名字在后（对齐 DSH）。
    expect(builtinRow.textContent).toContain("压缩");
    expect(builtinRow.textContent).toContain("/compact");
    // 技能没有短名表可依（名字来自磁盘、随时装删），不画半截中文。
    expect(skillRow.textContent).toContain("/my-skill");
    expect(skillRow.textContent).not.toContain("压缩");
  });

  it("自装同名技能顶掉内置那条，并按技能归类", () => {
    // 实测（2.1.333）：装一个叫 `compact` 的技能之后，`initialize` 只回**一行**——
    // 描述换成技能自己的、带 `hostLineRunsOwn`、不带 `builtin`，内置那条不再出现。
    // 所以这里不存在「同名两行」要处理，分类按有没有 `builtin` 走就对了：
    // 这一行会被归进「技能」组。
    setup({
      commands: [{ name: "compact", description: "" }],
    });
    fireEvent.change(textarea(), { target: { value: "/" } });

    expect(rowNames()).toEqual(["compact"]);
    // 只有技能一档：不画分段标题（画了也只是「技能」一个孤零零的标题）。
    expect(screen.queryByText("技能")).toBeNull();
    expect(screen.queryByText("指令")).toBeNull();
  });

  it("长参数提示与长说明不会把列表撑出横向滚动", () => {
    setup({
      commands: [
        {
          name: "design-sync",
          description: "把设计系统同步给 Claude Design",
          argumentHint: '[<project hint, e.g. "Acme DS">]',
        },
      ],
    });
    fireEvent.change(textarea(), { target: { value: "/" } });

    // 只写 overflow-y-auto 时另一轴会被算成 auto，于是整块列表横着滚；
    // overflow-x-hidden 必须显式写出来。
    expect(screen.getByLabelText("指令候选").className).toContain("overflow-x-hidden");
    // 指令名那一列永不截断（`shrink-0` 落在「短名 + /名字」这一格上）；
    // 参数提示与说明吃剩余宽度并截断。
    const row = screen.getByLabelText("指令候选").querySelector("li button")!;
    const nameCol = row.querySelector(".items-baseline");
    const hint = row.querySelector(".items-baseline + span");
    expect(nameCol?.className).toContain("shrink-0");
    expect(hint?.className).toContain("truncate");
    expect(row.querySelector(".ml-auto")?.className).toContain("truncate");
  });
});

describe("Composer 权限模式", () => {
  function setupMode(opts: { sandbox?: boolean; permissionMode?: string } = {}) {
    // 档位集合跟着沙箱开关走（见 lib/permissionModes）：默认开启时菜单里是
    // 「仅查看 / 工作区内修改 / 计划 / 完全权限」，关掉才是 CLI 原生那几档。
    useAppStore.setState({ settings: { sandbox_enabled: opts.sandbox ?? true } as never });
    const onPermissionMode = vi.fn();
    render(
      <>
        <SystemDialogs />
        <Composer
          disabled={false}
          sendBlocked={false}
          starting={false}
          commands={COMMANDS}
          busy={false}
          queued={[]}
          draftKey=""
          modelOptions={[]}
          selectedKey=""
          selectedEffort=""
          permissionMode={opts.permissionMode ?? ""}
          cwd=""
          onSelectModel={vi.fn()}
          onSelectEffort={vi.fn()}
          onPermissionMode={onPermissionMode}
          onSend={vi.fn()}
          onQueue={vi.fn(() => true)}
          onDropQueued={vi.fn()}
          onEditQueued={vi.fn()}
          onEditingQueued={vi.fn()}
          onSteerQueued={vi.fn()}
          onInterrupt={vi.fn()}
        />
      </>,
    );
    return { onPermissionMode };
  }

  it("危险模式（完全权限）先弹二次确认，确认后才切换", async () => {
    const { onPermissionMode } = setupMode();
    fireEvent.click(screen.getByLabelText(/^权限模式/));
    fireEvent.click(screen.getByRole("option", { name: /^完全权限/ }));

    expect(await screen.findByText("切换到「跳过权限」？")).toBeInTheDocument();
    expect(onPermissionMode).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("仍然切换"));
    await waitFor(() => expect(onPermissionMode).toHaveBeenCalledWith("bypassPermissions"));
  });

  it("取消确认就不切换", async () => {
    const { onPermissionMode } = setupMode({ sandbox: false });
    fireEvent.click(screen.getByLabelText(/^权限模式/));
    fireEvent.click(screen.getByRole("option", { name: /^不询问/ }));
    expect(await screen.findByText("切换到「不询问」？")).toBeInTheDocument();

    fireEvent.click(screen.getByText("保持当前模式"));
    await waitFor(() => expect(screen.queryByText("切换到「不询问」？")).toBeNull());
    expect(onPermissionMode).not.toHaveBeenCalled();
  });

  it("沙箱开启时菜单换成工作区那两档，原生 default/acceptEdits 不再出现", () => {
    setupMode();
    fireEvent.click(screen.getByLabelText(/^权限模式/));
    // 两档新增模式 + 完全权限。**计划模式不在菜单里**（已撤档，见
    // lib/permissionModes 的 PLAN_PERMISSION_MODE）：沙箱那一半没给它配，
    // CLI 的只读只写在提示词里，菜单留着它就是承诺一件进程做不到的事。
    expect(screen.getByRole("option", { name: /^仅查看/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /^工作区内修改/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /^完全权限/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /^计划模式/ })).toBeNull();
    // 原生那两档在这一套里没有位置：它们在 Bash 上照样逐条审批，
    // 与「工作区内修改」摆在一起只会让人以为「接受编辑」就是免审批。
    expect(screen.queryByRole("option", { name: /^接受编辑/ })).toBeNull();
    expect(screen.queryByRole("option", { name: /^默认模式/ })).toBeNull();
    expect(screen.queryByRole("option", { name: /^不询问/ })).toBeNull();
  });

  // 撤出菜单 ≠ 不认得它：老对话的记录里可能还躺着 plan，CLI 也可能自己报 plan
  // （模型调 EnterPlanMode）。那时下拉要如实显示这一档，不能折成「工作区内修改」
  // ——后者承诺工作区内免审批，而进程实际只读。
  it("当前模式是 plan 时下拉仍显示它（不折成别的档）", () => {
    setupMode({ permissionMode: "plan" });
    expect(screen.getByLabelText(/^权限模式/)).toHaveAccessibleName("权限模式 计划模式");
    fireEvent.click(screen.getByLabelText(/^权限模式/));
    expect(screen.getByRole("option", { name: /^计划模式/ })).toBeInTheDocument();
  });

  it("沙箱关闭时退回 CLI 原生那几档，工作区两档不出现", () => {
    setupMode({ sandbox: false });
    fireEvent.click(screen.getByLabelText(/^权限模式/));
    expect(screen.getByRole("option", { name: /^默认模式/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /^接受编辑/ })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /^不询问/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /^仅查看/ })).toBeNull();
    expect(screen.queryByRole("option", { name: /^工作区内修改/ })).toBeNull();
  });

  // 输入框这一档菜单**不写说明**（对齐 DSH）：它每轮都开一次，两行一个选项会把
  // 四档撑成一屏；差别靠图标 + 名字表达。完整说明留在「设置 → CLI」那一份里。
  it("权限菜单不带说明行，每一项各有一枚图标", () => {
    setupMode();
    fireEvent.click(screen.getByLabelText(/^权限模式/));
    expect(screen.queryByText("能看能跑只读命令，写文件会被拒绝")).toBeNull();
    expect(screen.queryByText("工作区内改文件、跑命令都不问；越界时问你")).toBeNull();
    for (const name of [/^仅查看/, /^工作区内修改/, /^完全权限/]) {
      const option = screen.getByRole("option", { name });
      expect(option.querySelector("svg")).not.toBeNull();
    }
  });

  it("窄屏折叠模式文本：标签带容器查询折叠类，当前模式进 aria-label", () => {
    setupMode({ sandbox: false });
    // jsdom 不做布局，只能钉住类名：折叠由工具条的 @container 驱动（宽度跟着实际可用
    // 空间走，不是视口断点），标签在 ≤460px 时 display:none，图标与箭头留下。
    const trigger = screen.getByLabelText(/^权限模式/);
    expect(trigger).toHaveAccessibleName("权限模式 默认模式");
    expect(within(trigger).getByText("默认模式").className).toContain("@max-[460px]:hidden");
    expect(trigger.parentElement?.parentElement?.className).toContain("@container");
  });

  it("安全模式直接切换，不弹窗", () => {
    const { onPermissionMode } = setupMode();
    fireEvent.click(screen.getByLabelText(/^权限模式/));
    fireEvent.click(screen.getByRole("option", { name: /^仅查看/ }));
    expect(onPermissionMode).toHaveBeenCalledWith("readOnly");
    expect(screen.queryByText(/切换到「/)).toBeNull();
  });
});


describe("Composer 草稿", () => {
  const textarea = () => screen.getByLabelText("消息输入框") as HTMLTextAreaElement;

  beforeEach(() => {
    localStorage.clear();
  });

  it("重进前端（组件重新挂载）后草稿还在", () => {
    const first = setup({ draftKey: "s1" });
    fireEvent.change(textarea(), { target: { value: "打了半天的提示词" } });
    expect(readDraft("s1")).toBe("打了半天的提示词");
    first.unmount();

    setup({ draftKey: "s1" });
    expect(textarea().value).toBe("打了半天的提示词");
  });

  it("发送成功后草稿一并清掉，不留空壳", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ onSend, draftKey: "s1" });
    fireEvent.change(textarea(), { target: { value: "你好" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });

    await waitFor(() => expect(textarea().value).toBe(""));
    expect(readDraft("s1")).toBe("");
  });

  it("每个对话一份：切过去看到它自己的草稿，切回来还在", () => {
    writeDraft("s1", "属于 s1");
    writeDraft("s2", "属于 s2");
    const { rerender } = render(composerEl({ draftKey: "s1" }));
    expect(textarea().value).toBe("属于 s1");

    rerender(composerEl({ draftKey: "s2" }));
    expect(textarea().value).toBe("属于 s2");

    rerender(composerEl({ draftKey: "s1" }));
    expect(textarea().value).toBe("属于 s1");
  });

  it("还没建会话（按工作区存的草稿）也照样恢复", () => {
    writeDraft("ws:/work", "新对话页打的字");
    setup({ draftKey: "ws:/work" });
    expect(textarea().value).toBe("新对话页打的字");
  });

  // 草稿只存正文（见 lib/drafts.ts 的文件头）：附件是 File/base64，既落不了盘也不该
  // 跨对话。不清的话，在 A 里粘贴的一张截图会跟着切到 B，点发送就发到一个完全不相干的
  // 对话里（用户报的「粘贴的图片草稿在切换任意对话时都在输入框」）。
  it("切对话时输入框里的图片附件一并清掉", async () => {
    const { rerender } = render(composerEl({ draftKey: "s1" }));
    const input = screen.getByLabelText("消息输入框");
    const png = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
    await act(async () => {
      fireEvent.paste(input, { clipboardData: { items: [], files: [png] } });
    });
    expect(await screen.findByText("shot.png")).toBeInTheDocument();

    rerender(composerEl({ draftKey: "s2" }));

    expect(screen.queryByText("shot.png")).toBeNull();
    expect(screen.queryByRole("button", { name: "预览 shot.png" })).toBeNull();
  });

  // 新对话页的第一条消息会让 store 在发送途中新建会话：createSession 调
  // moveDraft(ws:<目录>, 新 id) 把这串正文搬到刚生成的 id 下，随后 activeId 一变，
  // Composer 换键重读草稿——那串正文已经不是草稿了，却会被当成草稿放回输入框。
  it("新对话页发出首条消息时，输入框不残留刚发出的正文", async () => {
    const text = "这一串已经发出去了";
    let rerenderWithNewKey: () => void = () => {};
    const onSend = vi.fn(async () => {
      moveDraft("ws:/work", "s-new");
      rerenderWithNewKey();
      return true;
    });
    const { rerender } = render(composerEl({ draftKey: "ws:/work", onSend }, onSend));
    rerenderWithNewKey = () => rerender(composerEl({ draftKey: "s-new", onSend }, onSend));

    fireEvent.change(textarea(), { target: { value: text } });
    fireEvent.keyDown(textarea(), { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalled());
    await waitFor(() => expect(textarea().value).toBe(""));
    expect(readDraft("s-new")).toBe("");
  });
});

describe("Composer 发送结果", () => {
  const textarea = () => screen.getByLabelText("消息输入框") as HTMLTextAreaElement;

  it("发送失败时保留草稿与附件，不清空输入框", async () => {
    const onSend = vi.fn().mockResolvedValue(false);
    setup({ onSend });
    fireEvent.change(textarea(), { target: { value: "这段提示词不能丢" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(textarea().value).toBe("这段提示词不能丢");
  });

  it("发送成功后才清空输入框", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ onSend });
    fireEvent.change(textarea(), { target: { value: "你好" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });

    await waitFor(() => expect(textarea().value).toBe(""));
  });

  it("会话未就绪（sendBlocked）时 Enter 不发请求", () => {
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ onSend, sendBlocked: true });
    fireEvent.change(textarea(), { target: { value: "在线吗" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });

    expect(onSend).not.toHaveBeenCalled();
    expect(textarea().value).toBe("在线吗");
  });

  // 发不出去时要说清为什么：目录未授权既不是断线、也不会自己重连，
  // 提示语由 ChatPane 算好传进来（`connHint`），Composer 只负责摆出来。
  it("sendBlocked 时提示用调用方给的说法", () => {
    setup({ sendBlocked: true, connHint: "该目录未授权，添加为工作区后才能继续对话" });
    expect(screen.getByPlaceholderText("该目录未授权，添加为工作区后才能继续对话")).toBeInTheDocument();
  });

  it("sendBlocked 但没给说法时不编一句「正在重连…」", () => {
    setup({ sendBlocked: true });
    expect(screen.queryByPlaceholderText("正在重连…")).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("这条对话暂时发不出去")).toBeInTheDocument();
  });
});

describe("Composer 发送后收起软键盘", () => {
  const textarea = () => screen.getByLabelText("消息输入框") as HTMLTextAreaElement;

  /** 桩成「有没有精确指针」那一份判定（`lib/pointer` 只看 `matches`）。 */
  function stubPointer(fine: boolean) {
    vi.stubGlobal("matchMedia", (q: string) => ({
      matches: fine === q.includes("pointer: fine"),
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }));
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const focusInput = () => {
    const el = textarea();
    el.focus();
    expect(document.activeElement).toBe(el);
    return el;
  };

  it("触屏：直接发送之后收起键盘", async () => {
    stubPointer(false);
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ onSend });
    const el = focusInput();
    fireEvent.change(el, { target: { value: "你好" } });
    fireEvent.keyDown(el, { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalled());
    await waitFor(() => expect(document.activeElement).not.toBe(el));
  });

  it("触屏：进待发送队列之后同样收起键盘", () => {
    stubPointer(false);
    const onQueue = vi.fn(() => true);
    setup({ busy: true, onQueue });
    const el = focusInput();
    fireEvent.change(el, { target: { value: "改成不用 lodash" } });
    fireEvent.keyDown(el, { key: "Enter" });

    expect(onQueue).toHaveBeenCalled();
    expect(document.activeElement).not.toBe(el);
  });

  it("发送失败（草稿保留）不动焦点", async () => {
    stubPointer(false);
    const onSend = vi.fn().mockResolvedValue(false);
    setup({ onSend });
    const el = focusInput();
    fireEvent.change(el, { target: { value: "这段提示词不能丢" } });
    fireEvent.keyDown(el, { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(document.activeElement).toBe(el);
  });

  it("桌面：按 Enter 之后焦点留在输入框（还要接着打下一句）", async () => {
    stubPointer(true);
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ onSend });
    const el = focusInput();
    fireEvent.change(el, { target: { value: "你好" } });
    fireEvent.keyDown(el, { key: "Enter" });

    await waitFor(() => expect(textarea().value).toBe(""));
    expect(document.activeElement).toBe(textarea());
  });
});

describe("Composer 待发送队列", () => {
  const textarea = () => screen.getByLabelText("消息输入框") as HTMLTextAreaElement;
  const queuedItem = { id: "q1", text: "改成不用 lodash", attachments: [], label: "附件：", ts: 1 };

  it("回合进行中 Enter 只入队：不写 stdin，也不清空成没提交", () => {
    const onSend = vi.fn().mockResolvedValue(true);
    const onQueue = vi.fn(() => true);
    setup({ onSend, onQueue, busy: true });

    fireEvent.change(textarea(), { target: { value: "改成不用 lodash" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });

    expect(onQueue).toHaveBeenCalledWith("改成不用 lodash", []);
    expect(onSend).not.toHaveBeenCalled();
    // 已交给队列，草稿清空（内容在输入框上方的待发送里）。
    expect(textarea().value).toBe("");
  });

  it("Ctrl+Enter 才是立刻插话", () => {
    const onSend = vi.fn().mockResolvedValue(true);
    const onQueue = vi.fn(() => true);
    setup({ onSend, onQueue, busy: true });

    fireEvent.change(textarea(), { target: { value: "先别改测试" } });
    fireEvent.keyDown(textarea(), { key: "Enter", ctrlKey: true });

    // 进行中的 Ctrl+Enter 必须标 priority=now：不带的话 CLI 只会等这一轮收尾。
    expect(onSend).toHaveBeenCalledWith("先别改测试", [], { priority: "now" });
    expect(onQueue).not.toHaveBeenCalled();
  });

  it("待发送显示在输入框上方，带条数与投递时机", () => {
    setup({ busy: true, queued: [queuedItem, { ...queuedItem, id: "q2", text: "顺便跑一下 lint" }] });

    expect(screen.getByText(/待发送 2 条/)).toBeInTheDocument();
    expect(screen.getByText("改成不用 lodash")).toBeInTheDocument();
    expect(screen.getByText(/本轮结束后自动发送/)).toBeInTheDocument();
  });

  it("点正文就地展开编辑框，保存后按原位置更新这一条", () => {
    const onEditQueued = vi.fn();
    const onEditingQueued = vi.fn();
    setup({ busy: true, queued: [queuedItem], onEditQueued, onEditingQueued });

    fireEvent.click(screen.getByText("改成不用 lodash"));
    const editor = screen.getByLabelText("编辑待发送消息") as HTMLTextAreaElement;
    expect(editor.value).toBe("改成不用 lodash");
    // 编辑期间要让后端按住自动发送，别把改到一半的旧文本发出去。
    expect(onEditingQueued).toHaveBeenCalledWith("q1");

    fireEvent.change(editor, { target: { value: "改成不用 lodash，另外跑一下 lint" } });
    fireEvent.keyDown(editor, { key: "Enter" });

    expect(onEditQueued).toHaveBeenCalledWith("q1", "改成不用 lodash，另外跑一下 lint", []);
    expect(screen.queryByLabelText("编辑待发送消息")).toBeNull();
    expect(onEditingQueued).toHaveBeenLastCalledWith(null);
    // 正文编辑不影响主输入框的草稿。
    expect(textarea().value).toBe("");
  });

  it("Shift+Enter 换行、Esc 取消不保存", () => {
    const onEditQueued = vi.fn();
    setup({ busy: true, queued: [queuedItem], onEditQueued });

    fireEvent.click(screen.getByText("改成不用 lodash"));
    const editor = screen.getByLabelText("编辑待发送消息") as HTMLTextAreaElement;

    fireEvent.keyDown(editor, { key: "Enter", shiftKey: true });
    expect(onEditQueued).not.toHaveBeenCalled();
    expect(screen.getByLabelText("编辑待发送消息")).toBeInTheDocument();

    fireEvent.change(editor, { target: { value: "改到一半" } });
    fireEvent.keyDown(editor, { key: "Escape" });
    expect(onEditQueued).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("编辑待发送消息")).toBeNull();
  });

  it("编辑时能移除附件，保存时一并提交", () => {
    const onEditQueued = vi.fn();
    const withFile = { ...queuedItem, attachments: [{ name: "a.png", media_type: "image/png", data: "aGk=" }] };
    setup({ busy: true, queued: [withFile], onEditQueued });

    fireEvent.click(screen.getByText("改成不用 lodash"));
    fireEvent.click(screen.getByLabelText("移除附件 a.png"));
    fireEvent.click(screen.getByText("保存"));

    expect(onEditQueued).toHaveBeenCalledWith("q1", "改成不用 lodash", []);
  });

  it("垃圾桶直接删掉整条（不用先进编辑）", () => {
    const onDropQueued = vi.fn();
    setup({ busy: true, queued: [queuedItem], onDropQueued });

    fireEvent.click(screen.getByLabelText("删除这条待发送"));
    expect(onDropQueued).toHaveBeenCalledWith("q1");
  });

  it("行尾两颗按钮至少 36px、删除排在发送前面", () => {
    // 手机上没有 hover，图标按钮的点击区就是它的盒子：原来 13px 图标 + 2px 内边距
    // （17px）手指点不中。这里钉住尺寸与顺序，别再缩回去。
    setup({ busy: true, queued: [queuedItem] });

    const drop = screen.getByLabelText("删除这条待发送");
    const steer = screen.getByLabelText("立即插话");
    for (const el of [drop, steer]) {
      expect(el.className).toContain("h-9");
      expect(el.className).toContain("w-9");
    }
    // 删除在前、发送在后：发送是主操作，钉在行尾固定位置，手指从右边扫过来先碰到它。
    expect(drop.compareDocumentPosition(steer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("编辑态里也能一步删除这条", () => {
    const onDropQueued = vi.fn();
    const onEditingQueued = vi.fn();
    setup({ busy: true, queued: [queuedItem], onDropQueued, onEditingQueued });

    fireEvent.click(screen.getByText("改成不用 lodash"));
    fireEvent.click(screen.getByRole("button", { name: /删除/ }));

    expect(onDropQueued).toHaveBeenCalledWith("q1");
    expect(screen.queryByLabelText("编辑待发送消息")).toBeNull();
    // 删掉之后必须放开按住，否则这个会话的自动发送会被永久卡住。
    expect(onEditingQueued).toHaveBeenLastCalledWith(null);
  });

  it("「立即插话」把这一条现在就发出去", () => {
    const onSteerQueued = vi.fn();
    setup({ busy: true, queued: [queuedItem], onSteerQueued });

    fireEvent.click(screen.getByLabelText("立即插话"));
    expect(onSteerQueued).toHaveBeenCalledWith("q1");
  });

  it("进行中且有草稿：主按钮换成发送（排队），中断缩成旁边的小圆钮", async () => {
    const onQueue = vi.fn(() => true);
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ busy: true, onQueue, onSend });

    // 没内容时只有中断。
    expect(screen.queryByRole("button", { name: "发送并排队" })).toBeNull();
    expect(screen.getByRole("button", { name: "中断本轮" })).toBeInTheDocument();

    fireEvent.change(textarea(), { target: { value: "哈喽" } });
    const send = screen.getByRole("button", { name: "发送并排队" });
    expect(screen.getByRole("button", { name: "中断本轮" })).toBeInTheDocument();

    fireEvent.click(send);
    // 点发送 = 排队（不是立刻写 stdin），点完草稿清空、本轮继续跑。
    expect(onQueue).toHaveBeenCalledWith("哈喽", []);
    expect(onSend).not.toHaveBeenCalled();
    expect(textarea().value).toBe("");
    expect(screen.getByRole("button", { name: "中断本轮" })).toBeInTheDocument();
  });

  it("进行中草稿清空后，发送按钮收起、只剩中断", () => {
    setup({ busy: true });
    fireEvent.change(textarea(), { target: { value: "写点什么" } });
    expect(screen.getByRole("button", { name: "发送并排队" })).toBeInTheDocument();

    fireEvent.change(textarea(), { target: { value: "   " } });
    expect(screen.queryByRole("button", { name: "发送并排队" })).toBeNull();
    expect(screen.getByRole("button", { name: "中断本轮" })).toBeInTheDocument();
  });

  it("不忙时这一条仍然可以手动发（被中断后暂停的队列）", () => {
    const onSteerQueued = vi.fn();
    setup({ busy: false, queued: [queuedItem], onSteerQueued });

    expect(screen.queryByLabelText("立即插话")).toBeNull();
    // 空闲时不会自动发（被中断的回合不替用户继续），所以文案不能写「即将发送」。
    expect(screen.getByText(/空闲中，点右侧箭头逐条发送/)).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("发送这条"));
    expect(onSteerQueued).toHaveBeenCalledWith("q1");
  });
});

// 「繁忙时的发送行为」（设置 → 通用的那一行）：Enter 与右下角发送按钮共用一档，
// Ctrl/⌘+Enter 永远用另一档。默认排队（与加入这条偏好之前一致），切到插话后两个手势互换。
describe("Composer 繁忙时的发送行为", () => {
  const textarea = () => screen.getByLabelText("消息输入框") as HTMLTextAreaElement;

  it("偏好插话：Enter 直接写 stdin（priority=now），不经过队列", async () => {
    setBusyEnter("steer");
    const onSend = vi.fn().mockResolvedValue(true);
    const onQueue = vi.fn(() => true);
    setup({ onSend, onQueue, busy: true });

    fireEvent.change(textarea(), { target: { value: "先别改测试" } });
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });

    expect(onSend).toHaveBeenCalledWith("先别改测试", [], { priority: "now" });
    expect(onQueue).not.toHaveBeenCalled();
  });

  it("偏好插话：Ctrl+Enter 改为排队，等本轮结束再发", () => {
    setBusyEnter("steer");
    const onSend = vi.fn().mockResolvedValue(true);
    const onQueue = vi.fn(() => true);
    setup({ onSend, onQueue, busy: true });

    fireEvent.change(textarea(), { target: { value: "改成不用 lodash" } });
    fireEvent.keyDown(textarea(), { key: "Enter", ctrlKey: true });

    expect(onQueue).toHaveBeenCalledWith("改成不用 lodash", []);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("偏好插话：进行中主按钮写成「发送并插话」，点它就是插话", async () => {
    setBusyEnter("steer");
    const onSend = vi.fn().mockResolvedValue(true);
    const onQueue = vi.fn(() => true);
    setup({ onSend, onQueue, busy: true });

    fireEvent.change(textarea(), { target: { value: "哈喽" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送并插话" }));
    });

    expect(onSend).toHaveBeenCalledWith("哈喽", [], { priority: "now" });
    expect(onQueue).not.toHaveBeenCalled();
  });

  // 被中断后暂停的队列：普通 Enter 排在队尾（顺序不变），Ctrl/⌘+Enter 仍然立刻发——
  // 那是用户明说「现在就发」，把它也塞进队尾等于又押后一次。
  it("不忙且队列里有暂停的消息：Enter 排队尾，Ctrl+Enter 仍然立刻发", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    const onQueue = vi.fn(() => true);
    const paused = [{ id: "q1", text: "旧的", attachments: [], label: "附件：", ts: 1 }];
    setup({ onSend, onQueue, busy: false, queued: paused });

    fireEvent.change(textarea(), { target: { value: "新的" } });
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });
    expect(onQueue).toHaveBeenCalledWith("新的", []);
    expect(onSend).not.toHaveBeenCalled();

    fireEvent.change(textarea(), { target: { value: "立刻发" } });
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter", ctrlKey: true });
    });
    expect(onSend).toHaveBeenCalledWith("立刻发", [], undefined);
  });

  it("不忙时两档都直接发：偏好不改变首条消息的投递", async () => {
    setBusyEnter("steer");
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ onSend, busy: false });

    fireEvent.change(textarea(), { target: { value: "第一句" } });
    await act(async () => {
      fireEvent.keyDown(textarea(), { key: "Enter" });
    });

    expect(onSend).toHaveBeenCalledWith("第一句", [], undefined);
  });
});

describe("Composer @ 文件引用", () => {
  const completePaths = vi.fn();

  const listing = (entries: { path: string; type: "dir" | "file" }[]) => ({
    root: "/ws",
    path: "",
    truncated: false,
    entries: entries.map((entry) => ({
      name: entry.path.split("/").pop() ?? entry.path,
      path: entry.path,
      type: entry.type,
    })),
  });

  /** 输入正文并把光标放到末尾（fireEvent.change 不保证 selectionStart）。 */
  const typeAtEnd = (value: string) => {
    const input = screen.getByLabelText("消息输入框") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value } });
    input.setSelectionRange(value.length, value.length);
    fireEvent.select(input);
    return input;
  };

  beforeEach(() => {
    completePaths.mockReset();
    useAppStore.setState({ completePaths });
  });

  it("不在飞牛宿主里（或 TCP 直连）时菜单里没有「从飞牛选择」", async () => {
    canPickFnos.mockReturnValue(false);
    completePaths.mockResolvedValue(listing([{ path: "README.md", type: "file" }]));
    setup({ cwd: "/ws" });

    typeAtEnd("@");
    await screen.findByText("README.md");
    expect(screen.queryByText(/从飞牛选择/)).toBeNull();
  });

  it("输入 @ 弹出工作区候选，并带上会话 cwd 取列表", async () => {
    completePaths.mockResolvedValue(
      listing([
        { path: "src", type: "dir" },
        { path: "README.md", type: "file" },
      ]),
    );
    setup({ cwd: "/ws" });

    typeAtEnd("@");

    expect(await screen.findByText("README.md")).toBeInTheDocument();
    expect(screen.getByText("src/")).toBeInTheDocument();
    expect(completePaths).toHaveBeenCalledWith("/ws", "", expect.anything());
    // 常驻的飞牛入口也在菜单里。
    expect(screen.getByText(/从飞牛选择/)).toBeInTheDocument();
  });

  it("Tab 进入目录：查询串换成这一层，菜单继续列内容", async () => {
    completePaths
      .mockResolvedValueOnce(listing([{ path: "src", type: "dir" }]))
      .mockResolvedValueOnce(listing([{ path: "src/main.go", type: "file" }]));
    setup({ cwd: "/ws" });

    const input = typeAtEnd("@");
    await screen.findByText("src/");
    fireEvent.keyDown(input, { key: "Tab" });

    expect(input.value).toBe("@src/");
    expect(await screen.findByText("main.go")).toBeInTheDocument();
    expect(completePaths).toHaveBeenLastCalledWith("/ws", "src/", expect.anything());
  });

  it("Enter 引用文件：把 @ 查询换成路径，不发送", async () => {
    completePaths.mockResolvedValue(listing([{ path: "README.md", type: "file" }]));
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ cwd: "/ws", onSend });

    const input = typeAtEnd("@REA");
    await screen.findByText("README.md");
    fireEvent.keyDown(input, { key: "Enter" });

    expect(input.value).toBe("@README.md ");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("点目录行的 Tab 提示同样进入该目录", async () => {
    completePaths
      .mockResolvedValueOnce(listing([{ path: "src", type: "dir" }]))
      .mockResolvedValueOnce(listing([]));
    setup({ cwd: "/ws" });

    const input = typeAtEnd("@s");
    fireEvent.click(await screen.findByRole("button", { name: "进入 src" }));

    expect(input.value).toBe("@src/");
  });

  it("Esc 关掉菜单后 Enter 照常发送原文", async () => {
    completePaths.mockResolvedValue(listing([{ path: "README.md", type: "file" }]));
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ cwd: "/ws", onSend });

    const input = typeAtEnd("@x");
    await screen.findByText("README.md");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByText("README.md")).toBeNull();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("@x", [], undefined);
  });

  it("菜单里的飞牛入口：调用选择器并顶掉 @ 查询", async () => {
    completePaths.mockResolvedValue(listing([]));
    pickFnosFiles.mockResolvedValue({ state: "ok", paths: ["/vol1/1000/docs/notes.md"] });
    setup({ cwd: "/ws" });

    const input = typeAtEnd("@no");
    fireEvent.click(await screen.findByRole("button", { name: /从飞牛选择/ }));

    await waitFor(() => expect(input.value).toBe("@/vol1/1000/docs/notes.md\n"));
    expect(pickFnosFiles).toHaveBeenCalled();
    expect(readHostFile).not.toHaveBeenCalled();
  });

  it("「从飞牛选择」排在第一行，但默认高亮仍是第一个工作区候选", async () => {
    completePaths.mockResolvedValue(
      listing([
        { path: "src", type: "dir" },
        { path: "README.md", type: "file" },
      ]),
    );
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ cwd: "/ws", onSend });

    const input = typeAtEnd("@");
    await screen.findByText("src/");

    const rows = within(screen.getByLabelText("文件引用候选")).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("从飞牛选择");
    // 敲完 `@` 直接回车是引用第一个文件，不能被带进飞牛选择器。
    fireEvent.keyDown(input, { key: "Enter" });
    expect(pickFnosFiles).not.toHaveBeenCalled();
    expect(input.value).toBe("@src/ ");
  });

  it("Esc 关掉后删掉 @ 重新敲，菜单能再打开", async () => {
    completePaths.mockResolvedValue(listing([{ path: "README.md", type: "file" }]));
    setup({ cwd: "/ws" });

    const input = typeAtEnd("@");
    await screen.findByText("README.md");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByText("README.md")).toBeNull();

    // 删掉再敲：同一个位置、同一个查询串，tokenKey 与上次完全一样。
    typeAtEnd("");
    typeAtEnd("@");

    expect(await screen.findByText("README.md")).toBeInTheDocument();
  });
});

describe("Composer 粘贴图片", () => {
  const paste = (input: HTMLElement, items: unknown[], files: File[]) =>
    fireEvent.paste(input, { clipboardData: { items, files } });

  it("截图粘贴直接变成附件，没有文件名时补一个", async () => {
    setup();
    const input = screen.getByLabelText("消息输入框");
    const png = new File([new Uint8Array([137, 80, 78, 71])], "", { type: "image/png" });

    await act(async () => {
      paste(input, [{ kind: "file", getAsFile: () => png }], []);
    });

    expect(await screen.findByText(/^clipboard-\d{8}-\d{6}\.png$/)).toBeInTheDocument();
    expect(screen.getByText("4 B")).toBeInTheDocument();
  });

  it("带名字的文件沿用原名", async () => {
    setup();
    const input = screen.getByLabelText("消息输入框");
    const png = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });

    await act(async () => {
      paste(input, [], [png]);
    });

    expect(await screen.findByText("shot.png")).toBeInTheDocument();
  });

  it("纯文本粘贴不产生附件", () => {
    setup();
    const input = screen.getByLabelText("消息输入框");

    paste(input, [{ kind: "string", getAsFile: () => null }], []);

    expect(screen.queryByText(/^clipboard-/)).toBeNull();
    expect(screen.queryByLabelText(/^移除 /)).toBeNull();
  });
});

describe("Composer 附件预览", () => {
  const pasteImage = async (name: string, type = "image/png") => {
    const input = screen.getByLabelText("消息输入框");
    const file = new File([new Uint8Array([137, 80, 78, 71])], name, { type });
    await act(async () => {
      fireEvent.paste(input, { clipboardData: { items: [], files: [file] } });
    });
  };

  it("点图片缩略图打开大图，关闭后收起", async () => {
    setup();
    await pasteImage("shot.png");

    fireEvent.click(await screen.findByRole("button", { name: "预览 shot.png" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog.querySelector("img")?.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    // 文件名在芯片与预览标题里各出现一次，只在弹窗里断言。
    expect(within(dialog).getByText("shot.png")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /关闭/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("删除这条附件时预览跟着关掉", async () => {
    setup();
    await pasteImage("shot.png");
    fireEvent.click(await screen.findByRole("button", { name: "预览 shot.png" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "移除 shot.png" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("非图片附件不给预览按钮", async () => {
    setup();
    const input = screen.getByLabelText("消息输入框");
    const file = new File([new TextEncoder().encode("hello")], "notes.txt", { type: "text/plain" });
    await act(async () => {
      fireEvent.paste(input, { clipboardData: { items: [], files: [file] } });
    });

    expect(await screen.findByText("notes.txt")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /预览/ })).toBeNull();
  });
});

describe("Composer 引用到对话", () => {
  const textarea = () => screen.getByLabelText("消息输入框") as HTMLTextAreaElement;

  it("把绝对路径折成相对会话 cwd 的 @ 引用并消费请求", async () => {
    setup({ cwd: "/ws" });

    act(() => {
      useAppStore.getState().requestMention("/ws/src/main.go", "file");
    });

    await waitFor(() => expect(textarea().value).toBe("@src/main.go "));
    expect(useAppStore.getState().mentionRequest).toBeNull();
  });

  it("目录以 / 结尾；工作区外的路径保留绝对写法", async () => {
    setup({ cwd: "/ws" });

    act(() => {
      useAppStore.getState().requestMention("/ws/docs", "dir");
    });
    await waitFor(() => expect(textarea().value).toBe("@docs/ "));

    act(() => {
      useAppStore.getState().requestMention("/vol1/other/a.png", "file");
    });
    await waitFor(() => expect(textarea().value).toBe("@docs/ @/vol1/other/a.png "));
  });
});

describe("Composer 引用选中文本", () => {
  const textarea = () => screen.getByLabelText("消息输入框") as HTMLTextAreaElement;

  it("引用挂成 chip，不写进 textarea", async () => {
    setup({ cwd: "/ws" });

    act(() => {
      useAppStore.getState().requestQuote("被引用的一段\n第二行");
    });

    const chip = await screen.findByRole("button", { name: /^引用：/ });
    // chip 上是压成一行的摘要，不是原文的多行
    expect(chip.textContent).toBe("被引用的一段 第二行");
    expect(textarea().value).toBe("");
    expect(useAppStore.getState().quoteRequest).toBeNull();
  });

  it("多段引用各挂一枚 chip，重复的忽略", async () => {
    setup({ cwd: "/ws" });

    act(() => {
      useAppStore.getState().requestQuote("第一段");
    });
    await screen.findByRole("button", { name: "引用：第一段" });

    act(() => {
      useAppStore.getState().requestQuote("第二段");
    });
    await screen.findByRole("button", { name: "引用：第二段" });

    act(() => {
      useAppStore.getState().requestQuote("第一段");
    });
    expect(screen.getAllByRole("button", { name: /^引用：/ })).toHaveLength(2);
  });

  it("删除键把那一枚 chip 摘掉", async () => {
    setup({ cwd: "/ws" });
    act(() => {
      useAppStore.getState().requestQuote("要被删掉的引用");
    });
    await screen.findByRole("button", { name: "引用：要被删掉的引用" });

    fireEvent.click(screen.getByRole("button", { name: "移除引用" }));
    expect(screen.queryByRole("button", { name: /^引用：/ })).toBeNull();
  });

  it("发送时把引用展开成 Markdown 引用块，正文在前还是后按约定（引用在前）", async () => {
    const onSend = vi.fn(async () => true);
    setup({ cwd: "/ws", onSend });
    fireEvent.change(textarea(), { target: { value: "我的问题：" } });

    act(() => {
      useAppStore.getState().requestQuote("被引用的一段");
    });
    await screen.findByRole("button", { name: "引用：被引用的一段" });

    fireEvent.keyDown(textarea(), { key: "Enter" });
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith("> 被引用的一段\n\n我的问题：", [], undefined),
    );
  });

  it("只有引用、没有正文也发得出去", async () => {
    const onSend = vi.fn(async () => true);
    setup({ cwd: "/ws", onSend });

    act(() => {
      useAppStore.getState().requestQuote("只有引用");
    });
    await screen.findByRole("button", { name: "引用：只有引用" });

    fireEvent.keyDown(textarea(), { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("> 只有引用", [], undefined));
  });

  it("空白引用不挂 chip（不顶出空的引用块）", async () => {
    setup({ cwd: "/ws" });
    act(() => {
      useAppStore.getState().requestQuote("   ");
    });
    // requestQuote 自己就把空白挡掉了：连请求都不产生。
    expect(useAppStore.getState().quoteRequest).toBeNull();
    expect(screen.queryByRole("button", { name: /^引用：/ })).toBeNull();
    expect(textarea().value).toBe("");
  });
});
