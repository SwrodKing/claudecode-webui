import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Composer } from "./Composer";
import { moveDraft, readDraft, writeDraft } from "../../lib/drafts";
import { resetBusyEnterCache, setBusyEnter } from "../../lib/busyEnter";
import { useAppStore } from "../../store/useAppStore";
import { SystemDialogs } from "../common/SystemDialogs";
import { caretToEnd, inputText, lastEditor, pressKey, quoteInto, typeInto } from "../../test/composerInput";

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
  localStorage.removeItem("ccweb-busy-enter");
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

  it("附件选择器不设 accept：无扩展名的文本文件也要能选中", () => {
    const original = navigator.userAgent;
    const setUA = (v: string) => Object.defineProperty(navigator, "userAgent", { value: v, configurable: true });
    try {
      // 桌面：曾经是「image/* + 24 个扩展名」的白名单，代价是 `manifest` / `Dockerfile`
      // 这类无扩展名文件在选择器里根本不出现。无扩展名在 `accept` 里没有可写的匹配项，
      // 只能整体放开——类型判定交给 `readAttachment`（名字/MIME 认不出时按文件头嗅探）。
      setUA("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120");
      const desktop = render(composerEl());
      const desktopInput = desktop.container.querySelector('input[type="file"]') as HTMLInputElement;
      expect(desktopInput.getAttribute("accept")).toBeNull();
      desktop.unmount();

      // Android：不设 accept 等于「全部文件」，文件入口天然就在（老白名单只剩
      // `image/*`、选择器里没有「文件」入口，那是用户报过的坑）。**不许加 `capture`**：
      // 它救不回相机，反而可能把文件入口挤掉。
      setUA("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36");
      const android = render(composerEl());
      const inputs = [...android.container.querySelectorAll('input[type="file"]')] as HTMLInputElement[];
      expect(inputs).toHaveLength(1);
      expect(inputs[0]!.getAttribute("accept")).toBeNull();
      expect(inputs[0]!.hasAttribute("capture")).toBe(false);
      android.unmount();
    } finally {
      setUA(original);
    }
  });

  it("file input 不能用 hidden（display:none 会切断移动端的 click）", () => {
    const original = navigator.userAgent;
    const setUA = (v: string) => Object.defineProperty(navigator, "userAgent", { value: v, configurable: true });
    try {
      setUA("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36");
      const { container, unmount } = render(composerEl());
      const inputs = [...container.querySelectorAll('input[type="file"]')] as HTMLInputElement[];
      expect(inputs.length).toBeGreaterThan(0);
      for (const input of inputs) {
        // `hidden` 属性 = display:none → 元素退出可访问性树，安卓 WebView / iOS Safari
        // 会因此让 click() 失效（点了没反应）。必须用视觉隐藏。
        expect(input.hasAttribute("hidden")).toBe(false);
        expect(input.className).toContain("opacity-0");
      }
      unmount();
    } finally {
      setUA(original);
    }
  });

  it("点指令把 /name 插进输入框", () => {
    setup();
    openMenu();

    fireEvent.click(screen.getByRole("menuitem", { name: /compact/ }));

    expect(inputText()).toBe("/compact ");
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

  it("从飞牛选中任何文件都读成附件（不再按类型分流）", async () => {
    pickFnosFiles.mockResolvedValue({ state: "ok", paths: ["/vol1/1000/docs/notes.md"] });
    readHostFile.mockResolvedValue({
      name: "notes.md",
      media_type: "text/markdown",
      size: 5,
      data: "aGVsbG8=",
    });
    setup();

    openMenu();
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: /从飞牛选择/ }));
    });

    expect(readHostFile).toHaveBeenCalledWith("/vol1/1000/docs/notes.md");
    expect(await screen.findByText("notes.md")).toBeInTheDocument();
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
    typeInto("/si");

    expect(screen.getByText("精简改动过的代码")).toBeInTheDocument();
    expect(screen.queryByText(/Skill — Review/)).toBeNull();
  });

  it("列出全部指令，不截断到前几条", () => {
    // 曾经 `.slice(0, 8)`：`+ → 指令` 里有的指令在 `/` 菜单里找不到。
    const many = Array.from({ length: 20 }, (_, i) => ({ name: `skill-${i}`, description: "" }));
    setup({ commands: many });
    typeInto("/");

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
    typeInto("/config");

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
    typeInto("/");
    expect(activeName()).toBe("compact");

    pressKey({ key: "ArrowDown" });
    expect(activeName()).toBe("model");
    pressKey({ key: "ArrowUp" });
    expect(activeName()).toBe("compact");

    pressKey({ key: "Enter" });
    expect(inputText()).toBe("/compact ");
  });

  it("↑ 在第一条时绕到末条", () => {
    setup({
      commands: [
        { name: "compact", description: "" },
        { name: "model", description: "" },
      ],
    });
    typeInto("/");

    pressKey({ key: "ArrowUp" });
    expect(activeName()).toBe("model");
  });

  it("Esc 关掉菜单后不发送，正文原样保留", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ commands: [{ name: "compact", description: "" }], onSend });
    typeInto("/");
    pressKey({ key: "Escape" });
    expect(screen.queryByLabelText("指令候选")).toBeNull();
    expect(inputText()).toBe("/");

    // Esc 只关这一次：接着敲字（正文变了）菜单就该重新出现。
    typeInto("/m");
    expect(screen.getByLabelText("指令候选")).toBeInTheDocument();
    expect(onSend).not.toHaveBeenCalled();
  });

  it("Esc 之后删回同一个 /，菜单照样能再打开", () => {
    setup({ commands: [{ name: "compact", description: "" }] });
    typeInto("/");
    pressKey({ key: "Escape" });
    expect(screen.queryByLabelText("指令候选")).toBeNull();

    // 敲一个字再退格删回来：正文又变成一模一样的 `/`，不能被当成「还关着」。
    typeInto("/m");
    typeInto("/");
    expect(screen.getByLabelText("指令候选")).toBeInTheDocument();
  });

  it("敲出空格后菜单让位，Enter 照常发送", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ commands: [{ name: "compact", description: "" }], onSend });
    typeInto("/compact ");
    expect(screen.queryByLabelText("指令候选")).toBeNull();

    pressKey({ key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("/compact", [], undefined);
  });

  it("高亮行被滚进视野（指令多到超出一屏时键盘才看得见）", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ name: `skill-${i}`, description: "" }));
    setup({ commands: many });
    typeInto("/");

    const spy = vi.fn();
    Element.prototype.scrollIntoView = spy;
    try {
      pressKey({ key: "ArrowDown" });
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
    typeInto("/");

    // 两段：指令那段先渲染（对齐 DSH 的第一屏），高亮也从第一行开始。
    expect(rowNames()).toEqual(["compact", "model", "vercel-react-best-practices"]);
    expect(activeName()).toBe("compact");
    expect(screen.getByText("技能")).toBeInTheDocument();
    expect(screen.getByText("指令")).toBeInTheDocument();
  });

  it("只有一档时不画分段标题（多一行标题只是白占高度）", () => {
    setup({ commands: [{ name: "compact", description: "", builtin: true }] });
    typeInto("/");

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
    typeInto("/");
    pressKey({ key: "ArrowDown" });
    pressKey({ key: "ArrowDown" });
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
    typeInto("/");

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
    typeInto("/");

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
    typeInto("/");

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
  function setupMode(opts: { sandbox?: boolean; permissionMode?: string; autoMode?: boolean } = {}) {
    // 档位集合跟着沙箱开关走（见 lib/permissionModes）：默认开启时菜单里是
    // 「仅查看 / 工作区内修改 / 计划 / 完全权限」，关掉才是 CLI 原生那几档。
    useAppStore.setState({
      settings: {
        sandbox_enabled: opts.sandbox ?? true,
        auto_mode_enabled: opts.autoMode ?? false,
      } as never,
    });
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

    // 沙箱生效时它叫「完全权限」，确认框也按这个名字问（见 lib/labels.permissionLabel）。
    expect(await screen.findByText("切换到「完全权限」？")).toBeInTheDocument();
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
    // 没有沙箱可跳，这一档就叫「跳过权限」（见 lib/labels.permissionLabel）。
    expect(screen.getByRole("option", { name: /^跳过权限/ })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: /^完全权限/ })).toBeNull();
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

  it("自动审查默认不在权限菜单里", () => {
    setupMode();
    fireEvent.click(screen.getByLabelText(/^权限模式/));
    expect(screen.queryByRole("option", { name: /^自动审查/ })).toBeNull();
  });

  it("开启自动审查后菜单出现该档，选中先二次确认", async () => {
    const { onPermissionMode } = setupMode({ autoMode: true });
    fireEvent.click(screen.getByLabelText(/^权限模式/));
    const option = screen.getByRole("option", { name: /^自动审查/ });
    expect(option.querySelector("svg")).not.toBeNull();
    fireEvent.click(option);
    expect(await screen.findByText("切换到「自动审查」？")).toBeInTheDocument();
    expect(onPermissionMode).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("仍然切换"));
    await waitFor(() => expect(onPermissionMode).toHaveBeenCalledWith("auto"));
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

  beforeEach(() => {
    localStorage.clear();
  });

  it("重进前端（组件重新挂载）后草稿还在", () => {
    const first = setup({ draftKey: "s1" });
    typeInto("打了半天的提示词");
    expect(readDraft("s1")).toBe("打了半天的提示词");
    first.unmount();

    setup({ draftKey: "s1" });
    expect(inputText()).toBe("打了半天的提示词");
  });

  it("混排顺序在重进前端后原样保住（引用夹在两段正文中间）", () => {
    // 只存「正文 + 引用清单」的话，重进之后会变成「引用在前、正文在后」——那条
    // 旧实现把混排的核心价值（位置）丢在了落盘这一步。位置全靠 `blocks`。
    const first = setup({ draftKey: "s1" });
    typeInto("先看这段 ");
    quoteInto("引文");
    // 光标此刻在引用之后，接着打就是「正文 → 引用 → 正文」。
    act(() => lastEditor().insertText("你看呢"));
    const before = JSON.stringify(lastEditor().getValue());
    first.unmount();

    setup({ draftKey: "s1" });
    expect(JSON.stringify(lastEditor().getValue())).toBe(before);
  });

  it("升级前的旧草稿：正文保留，那排顶部引用按约定丢弃", () => {
    // 老格式是 `{ text, quotes }`（没有 `blocks`）。旧顶排 chip 没有位置信息，
    // 硬塞进正文开头会让用户在不知情时多引用一段话——用户明确选择丢弃。
    localStorage.setItem(
      "ccweb-drafts",
      JSON.stringify({ s1: { text: "旧草稿的正文", quotes: ["旧引用"], at: Date.now() } }),
    );
    setup({ draftKey: "s1" });
    expect(inputText()).toBe("旧草稿的正文");
    expect(lastEditor().getValue().blocks.some((b) => b.kind === "quote")).toBe(false);
  });

  it("发送成功后草稿一并清掉，不留空壳", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ onSend, draftKey: "s1" });
    typeInto("你好");
    pressKey({ key: "Enter" });

    await waitFor(() => expect(inputText()).toBe(""));
    expect(readDraft("s1")).toBe("");
  });

  // 对齐 DSH 的 `commitDraft`：发送清空后要切断撤销栈（`CLEAR_HISTORY_COMMAND`），
  // 否则 Ctrl+Z 会把「已经发出去的内容」撤回来，再次落进草稿。
  it("发送清空后 Ctrl+Z 不会把刚发出的内容撤销回输入框", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ onSend, draftKey: "s1" });
    typeInto("已经发出去的话");
    // 造一步真正可撤销的编辑（引用插入会是独立的历史步骤），否则撤销栈本就是空的，
    // 测不出「发送后是否切断了历史」。
    quoteInto("引文");
    pressKey({ key: "Enter" });

    await waitFor(() => expect(inputText()).toBe(""));
    pressKey({ key: "z", ctrlKey: true });
    expect(inputText()).toBe("");
    expect(readDraft("s1")).toBe("");
  });

  // 单个编辑器在各对话间复用，撤销栈若不随换键清掉，在 B 里按 Ctrl+Z 会把 A 的
  // 草稿整段撤回来（还会被 onEditorChange 落进 B 的草稿）。
  it("切对话后 Ctrl+Z 不会把上一条对话的草稿撤回来", () => {
    const { rerender } = render(composerEl({ draftKey: "s1" }));
    typeInto("A 的草稿");
    quoteInto("引文");
    rerender(composerEl({ draftKey: "s2" }));
    expect(inputText()).toBe("");

    pressKey({ key: "z", ctrlKey: true });
    expect(inputText()).toBe("");
    expect(readDraft("s2")).toBe("");
    expect(readDraft("s1")).toBe("A 的草稿");
  });

  it("每个对话一份：切过去看到它自己的草稿，切回来还在", () => {
    writeDraft("s1", "属于 s1");
    writeDraft("s2", "属于 s2");
    const { rerender } = render(composerEl({ draftKey: "s1" }));
    expect(inputText()).toBe("属于 s1");

    rerender(composerEl({ draftKey: "s2" }));
    expect(inputText()).toBe("属于 s2");

    rerender(composerEl({ draftKey: "s1" }));
    expect(inputText()).toBe("属于 s1");
  });

  it("还没建会话（按工作区存的草稿）也照样恢复", () => {
    writeDraft("ws:/work", "新对话页打的字");
    setup({ draftKey: "ws:/work" });
    expect(inputText()).toBe("新对话页打的字");
  });

  // 用户在左侧栏点了那一行进来，输入框是**刚被 blur 掉的**（桌面）或者压根没转移
  // 焦点（iOS 点 `<button>` 不给 button 焦点）。切对话要按新草稿重建编辑器，而
  // Lexical 在那次提交里会给可编辑区补一次 `focus()`（`$updateDOMSelection` 的
  // 「选区对得上但根元素没焦点」那一支）——手机上就是「点侧栏进对话，软键盘自己
  // 弹起来」。重建只该换内容，用户没有表达过「我要打字」。
  it("切对话不抢焦点：进来之后输入框仍是未聚焦的（不弹软键盘）", () => {
    const { rerender } = render(composerEl({ draftKey: "s1" }));
    const el = screen.getByLabelText("消息输入框") as HTMLElement;
    el.focus();
    typeInto("上一条的草稿");
    el.blur();
    expect(document.activeElement).not.toBe(el);

    rerender(composerEl({ draftKey: "s2" }));
    expect(document.activeElement).not.toBe(el);
    // 内容照样换过去了（不聚焦 ≠ 不重建）。
    expect(inputText()).toBe(readDraft("s2"));
  });

  // 反过来：显式要求聚焦的入口不能受影响。`ComposerEditorHandle.focus()` 走的是
  // `editor.focus()`，那条路不带 `SKIP_SELECTION_FOCUS_TAG`。
  //
  // **这里只能做结构断言**：jsdom 下 `editor.focus()` 本来就不会改 `document.activeElement`
  // （实测：连改动前的代码也一样是 BODY），断言 DOM 焦点只会写出一条永远跑不过的用例。
  it("重建用的 skip 标记只加在换内容那一条上，显式 focus 不受影响", () => {
    render(composerEl({ draftKey: "s1" }));
    expect(lastEditor()).not.toBeNull();
    const handle = (globalThis as { __ccwebComposerEditor?: { focus: () => void } }).__ccwebComposerEditor;
    expect(handle).toBeTruthy();
    // 句柄仍然对外暴露 focus（`Mod+Alt+E`、插入引用之后都走它）。
    expect(typeof handle!.focus).toBe("function");
  });

  // 草稿只存正文（见 lib/drafts.ts 的文件头）：附件是 File/base64，既落不了盘也不该
  // 跨对话。不清的话，在 A 里粘贴的一张截图会跟着切到 B，点发送就发到一个完全不相干的
  // 对话里（用户报的「粘贴的图片草稿在切换任意对话时都在输入框」）。
  it("切对话时输入框里的图片附件一并清掉", async () => {
    const { rerender } = render(composerEl({ draftKey: "s1" }));
    const png = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
    await act(async () => {
      fireEvent.paste(screen.getByLabelText("消息输入框") as HTMLElement, { clipboardData: { items: [], files: [png] } });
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

    typeInto(text);
    pressKey({ key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalled());
    await waitFor(() => expect(inputText()).toBe(""));
    expect(readDraft("s-new")).toBe("");
  });

  // 同一条链路的另一种时序（用户报的「发送后输入框内容有几率残留」）：`onSend`
  // 里 store 已经把 activeId 切到新会话、草稿也搬到了新键，但 React 还没来得及把
  // 新的 `draftKey` prop 传下来，发送就完成了。submit 若只认旧的 `draftKeyRef`，
  // 会误判成「键没变」而漏清新键下的草稿；随后换键 effect 把它恢复回输入框。
  it("换键渲染晚于发送完成时，也不残留刚发出的正文", async () => {
    const text = "这一串已经发出去了";
    const onSend = vi.fn(async () => {
      moveDraft("ws:/work", "s-new");
      // 模拟 materializeNewChat 已切 store，而 React 渲染还没跟上。
      useAppStore.setState({ activeId: "s-new", currentWorkspace: "/work" } as never);
      return true;
    });
    try {
      const { rerender } = render(composerEl({ draftKey: "ws:/work", onSend }));
      typeInto(text);
      pressKey({ key: "Enter" });

      await waitFor(() => expect(onSend).toHaveBeenCalled());
      await waitFor(() => expect(readDraft("s-new")).toBe(""));

      rerender(composerEl({ draftKey: "s-new", onSend }));
      await waitFor(() => expect(inputText()).toBe(""));
      expect(readDraft("ws:/work")).toBe("");
    } finally {
      useAppStore.setState({ activeId: null, currentWorkspace: "" } as never);
    }
  });

  // 带引用的首条消息：落盘的 `text` 是不含引用展开的正文投影，与 `blocksToPrompt`
  // 拼出的 prompt 不同；迁移判据必须按混排块比，不能直接比 `readDraft` 的字符串。
  it("新对话页发出带引用的首条消息时，输入框不残留", async () => {
    const onSend = vi.fn(async () => {
      moveDraft("ws:/work", "s-quote");
      useAppStore.setState({ activeId: "s-quote", currentWorkspace: "/work" } as never);
      return true;
    });
    try {
      const { rerender } = render(composerEl({ draftKey: "ws:/work", cwd: "/ws", onSend }));
      typeInto("我的问题：");
      act(() => {
        useAppStore.getState().requestQuote("被引用的一段");
      });
      await screen.findByText("被引用的一段");

      pressKey({ key: "Enter" });
      await waitFor(() => expect(onSend).toHaveBeenCalled());
      await waitFor(() => expect(readDraft("s-quote")).toBe(""));

      rerender(composerEl({ draftKey: "s-quote", cwd: "/ws", onSend }));
      await waitFor(() => expect(inputText()).toBe(""));
    } finally {
      useAppStore.setState({ activeId: null, currentWorkspace: "" } as never);
    }
  });
});

describe("Composer 发送结果", () => {

  it("发送失败时保留草稿与附件，不清空输入框", async () => {
    const onSend = vi.fn().mockResolvedValue(false);
    setup({ onSend });
    typeInto("这段提示词不能丢");
    pressKey({ key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(inputText()).toBe("这段提示词不能丢");
  });

  it("发送成功后才清空输入框", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ onSend });
    typeInto("你好");
    pressKey({ key: "Enter" });

    await waitFor(() => expect(inputText()).toBe(""));
  });

  // 对齐 DSH SubmitMachine 的锁：等待 onSend 期间（起进程 / 等 WS 握手）再按
  // Enter / 点发送按钮不能并发再提交一遍，否则会写两帧同样的 prompt。
  it("等待发送期间重复按 Enter 只发一次", async () => {
    let settle!: (ok: boolean) => void;
    const onSend = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          settle = resolve;
        }),
    );
    setup({ onSend, draftKey: "s1" });
    typeInto("这条只该发一次");
    pressKey({ key: "Enter" });
    pressKey({ key: "Enter" });
    expect(onSend).toHaveBeenCalledTimes(1);

    await act(async () => settle(true));
    await waitFor(() => expect(inputText()).toBe(""));
  });

  // 对齐 DSH `commitDraft` 的 `retainSuffixOf`：等待发送期间用户又打了字，
  // 只清掉已发出去的前缀，后面新打的字留在输入框（不能连新打的字一起抹掉）。
  it("发送成功时保留等待期间新打的字", async () => {
    let settle!: (ok: boolean) => void;
    const onSend = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          settle = resolve;
        }),
    );
    setup({ onSend, draftKey: "s1" });
    typeInto("第一句");
    pressKey({ key: "Enter" });
    // 等待期间继续打字：编辑器里此时是「原内容 + 新打的字」（jsdom 没有真实选区，
    // 用整体写入模拟同一结果）。
    typeInto("第一句第二句");
    expect(onSend).toHaveBeenCalledWith("第一句", [], undefined);

    await act(async () => settle(true));
    await waitFor(() => expect(inputText()).toBe("第二句"));
    expect(readDraft("s1")).toBe("第二句");
  });

  it("会话未就绪（sendBlocked）时 Enter 不发请求", () => {
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ onSend, sendBlocked: true });
    typeInto("在线吗");
    pressKey({ key: "Enter" });

    expect(onSend).not.toHaveBeenCalled();
    expect(inputText()).toBe("在线吗");
  });

  // 发不出去时要说清为什么：目录未授权既不是断线、也不会自己重连，
  // 提示语由 ChatPane 算好传进来（`connHint`），Composer 只负责摆出来。
  it("sendBlocked 时提示用调用方给的说法", () => {
    setup({ sendBlocked: true, connHint: "该目录未授权，添加为工作区后才能继续对话" });
    expect(screen.getByLabelText("消息输入框")).toHaveAttribute("aria-placeholder", "该目录未授权，添加为工作区后才能继续对话");
  });

  it("sendBlocked 但没给说法时不编一句「正在重连…」", () => {
    setup({ sendBlocked: true });
    expect(screen.getByLabelText("消息输入框")).not.toHaveAttribute("aria-placeholder", "正在重连…");
    expect(screen.getByLabelText("消息输入框")).toHaveAttribute("aria-placeholder", "这条对话暂时发不出去");
  });

  // 聊天模式没有文件工具、也没有 `/` 指令可提：占位符不许再教「/ 命令，@ 文件」。
  it("mentionDisabled（聊天模式）时占位符只说「输入消息」", () => {
    setup({ mentionDisabled: true, commands: [] });
    const input = screen.getByLabelText("消息输入框");
    expect(input).toHaveAttribute("aria-placeholder", "输入消息");
    expect(input).not.toHaveAttribute("aria-placeholder", /@ 文件/);
  });

  it("默认模式占位符仍写「/ 命令，@ 文件」", () => {
    setup();
    expect(screen.getByLabelText("消息输入框")).toHaveAttribute("aria-placeholder", "输入消息，/ 命令，@ 文件");
  });
});

describe("Composer 发送后收起软键盘", () => {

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

  /** 点一下输入框（真实交互里点它才聚焦，`@` 补全与 Enter 发送都要求焦点在里面）。 */
  const focusInput = () => {
    const el = screen.getByLabelText("消息输入框") as HTMLElement;
    el.focus();
    expect(document.activeElement).toBe(el);
    return el;
  };

  it("触屏：直接发送之后收起键盘", async () => {
    stubPointer(false);
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ onSend });
    const el = focusInput();
    typeInto("你好");
    pressKey({ key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalled());
    await waitFor(() => expect(document.activeElement).not.toBe(el));
  });

  it("触屏：进待发送队列之后同样收起键盘", async () => {
    stubPointer(false);
    const onQueue = vi.fn(() => true);
    setup({ busy: true, onQueue });
    const el = focusInput();
    typeInto("改成不用 lodash");
    pressKey({ key: "Enter" });

    expect(onQueue).toHaveBeenCalled();
    // 收焦点排在清空之后的微任务里（编辑器重建那次提交会把焦点还回输入框，
    // 见 `submit` 里的说明），所以这里等一拍。
    await waitFor(() => expect(document.activeElement).not.toBe(el));
  });

  it("发送失败（草稿保留）不动焦点", async () => {
    stubPointer(false);
    const onSend = vi.fn().mockResolvedValue(false);
    setup({ onSend });
    const el = focusInput();
    typeInto("这段提示词不能丢");
    pressKey({ key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(document.activeElement).toBe(el);
  });

  it("桌面：按 Enter 之后焦点留在输入框（还要接着打下一句）", async () => {
    stubPointer(true);
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ onSend });
    focusInput();
    typeInto("你好");
    pressKey({ key: "Enter" });

    await waitFor(() => expect(inputText()).toBe(""));
    expect(document.activeElement).toBe(screen.getByLabelText("消息输入框"));
  });
});

describe("Composer 待发送队列", () => {
  const queuedItem = { id: "q1", text: "改成不用 lodash", attachments: [], label: "附件：", ts: 1 };

  it("回合进行中 Enter 只入队：不写 stdin，也不清空成没提交", () => {
    const onSend = vi.fn().mockResolvedValue(true);
    const onQueue = vi.fn(() => true);
    setup({ onSend, onQueue, busy: true });

    typeInto("改成不用 lodash");
    pressKey({ key: "Enter" });

    expect(onQueue).toHaveBeenCalledWith("改成不用 lodash", []);
    expect(onSend).not.toHaveBeenCalled();
    // 已交给队列，草稿清空（内容在输入框上方的待发送里）。
    expect(inputText()).toBe("");
  });

  it("Ctrl+Enter 才是立刻插话", () => {
    const onSend = vi.fn().mockResolvedValue(true);
    const onQueue = vi.fn(() => true);
    setup({ onSend, onQueue, busy: true });

    typeInto("先别改测试");
    pressKey({ key: "Enter", ctrlKey: true });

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
    // 待发送队列的就地编辑框仍是普通 textarea（它不是主输入框，不需要混排）。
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
    expect(inputText()).toBe("");
  });

  it("Shift+Enter 换行、Esc 取消不保存", () => {
    const onEditQueued = vi.fn();
    setup({ busy: true, queued: [queuedItem], onEditQueued });

    fireEvent.click(screen.getByText("改成不用 lodash"));

    // 队列编辑框自己处理 Enter / Esc（主输入框的 `pressKey` 打不到它）。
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

    typeInto("哈喽");
    const send = screen.getByRole("button", { name: "发送并排队" });
    expect(screen.getByRole("button", { name: "中断本轮" })).toBeInTheDocument();

    fireEvent.click(send);
    // 点发送 = 排队（不是立刻写 stdin），点完草稿清空、本轮继续跑。
    expect(onQueue).toHaveBeenCalledWith("哈喽", []);
    expect(onSend).not.toHaveBeenCalled();
    expect(inputText()).toBe("");
    expect(screen.getByRole("button", { name: "中断本轮" })).toBeInTheDocument();
  });

  it("进行中草稿清空后，发送按钮收起、只剩中断", () => {
    setup({ busy: true });
    typeInto("写点什么");
    expect(screen.getByRole("button", { name: "发送并排队" })).toBeInTheDocument();

    typeInto("   ");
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

  it("偏好插话：Enter 直接写 stdin（priority=now），不经过队列", async () => {
    setBusyEnter("steer");
    const onSend = vi.fn().mockResolvedValue(true);
    const onQueue = vi.fn(() => true);
    setup({ onSend, onQueue, busy: true });

    typeInto("先别改测试");
    await act(async () => {
      pressKey({ key: "Enter" });
    });

    expect(onSend).toHaveBeenCalledWith("先别改测试", [], { priority: "now" });
    expect(onQueue).not.toHaveBeenCalled();
  });

  it("偏好插话：Ctrl+Enter 改为排队，等本轮结束再发", () => {
    setBusyEnter("steer");
    const onSend = vi.fn().mockResolvedValue(true);
    const onQueue = vi.fn(() => true);
    setup({ onSend, onQueue, busy: true });

    typeInto("改成不用 lodash");
    pressKey({ key: "Enter", ctrlKey: true });

    expect(onQueue).toHaveBeenCalledWith("改成不用 lodash", []);
    expect(onSend).not.toHaveBeenCalled();
  });

  it("偏好插话：进行中主按钮写成「发送并插话」，点它就是插话", async () => {
    setBusyEnter("steer");
    const onSend = vi.fn().mockResolvedValue(true);
    const onQueue = vi.fn(() => true);
    setup({ onSend, onQueue, busy: true });

    typeInto("哈喽");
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

    typeInto("新的");
    await act(async () => {
      pressKey({ key: "Enter" });
    });
    expect(onQueue).toHaveBeenCalledWith("新的", []);
    expect(onSend).not.toHaveBeenCalled();

    typeInto("立刻发");
    await act(async () => {
      pressKey({ key: "Enter", ctrlKey: true });
    });
    expect(onSend).toHaveBeenCalledWith("立刻发", [], undefined);
  });

  it("不忙时两档都直接发：偏好不改变首条消息的投递", async () => {
    setBusyEnter("steer");
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ onSend, busy: false });

    typeInto("第一句");
    await act(async () => {
      pressKey({ key: "Enter" });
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

  /** 输入正文并把光标放到末尾（`@` 补全要从行尾开始敲才能命中 token）。 */
  const typeAtEnd = (value: string) => {
    typeInto(value);
    caretToEnd();
    return screen.getByLabelText("消息输入框") as HTMLElement;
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

    typeAtEnd("@");
    await screen.findByText("src/");
    pressKey({ key: "Tab" });

    expect(inputText()).toBe("@src/");
    expect(await screen.findByText("main.go")).toBeInTheDocument();
    expect(completePaths).toHaveBeenLastCalledWith("/ws", "src/", expect.anything());
  });

  it("Enter 引用文件：把 @ 查询换成路径，不发送", async () => {
    completePaths.mockResolvedValue(listing([{ path: "README.md", type: "file" }]));
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ cwd: "/ws", onSend });

    typeAtEnd("@REA");
    await screen.findByText("README.md");
    // **必须等「加载结束」，不能只等候选出现**：菜单渲染出候选的那一刻 `loading` 还是
    // true（`.then` 里先 `setEntries`、`.finally` 才 `setLoading(false)`，两次渲染），
    // 而 `useMention.handleKey` 在 `loading` 期间**故意吞掉 Enter**（候选未就绪时不插
    // 旧行、也不把半截 `@查询` 发出去）。于是「候选已出现 + 立刻按 Enter」有概率落进
    // 那个窗口：Enter 被吃掉、正文停在 `@REA`。改前改后都是约 1/10 的失败率，就是这个
    // 竞态。底部那行提示在 `loading` 时写「加载中…」，是唯一能从外面看到的信号。
    await screen.findByText("↑↓ 选择 · Tab 进入目录 · Enter 引用 · Esc 关闭");
    pressKey({ key: "Enter" });

    await waitFor(() => expect(inputText()).toBe("@README.md "));
    expect(onSend).not.toHaveBeenCalled();
  });

  it("点目录行的 Tab 提示同样进入该目录，且菜单继续列这一层", async () => {
    completePaths
      .mockResolvedValueOnce(listing([{ path: "src", type: "dir" }]))
      .mockResolvedValueOnce(listing([{ path: "src/main.go", type: "file" }]));
    setup({ cwd: "/ws" });

    typeAtEnd("@s");
    fireEvent.click(await screen.findByRole("button", { name: "进入 src" }));

    expect(inputText()).toBe("@src/");
    // **菜单必须还在、并且真的往下钻了一层**：进入目录只是把查询串换成这一层。
    // 用户报过「点进入按钮选择器就关了」——原来的用例只断言了正文，把这条漏了。
    // 两个失败点各对应一处修复：
    // ① 焦点被按钮抢走（`pointerdown` 没拦）→ 菜单直接关；
    // ② 重建后 caret 落回 0/旧长度 → token 判不到 `@src/`，菜单留着但不换层。
    expect(screen.getByLabelText("文件引用候选")).toBeInTheDocument();
    expect(await screen.findByText("main.go")).toBeInTheDocument();
    expect(completePaths).toHaveBeenLastCalledWith("/ws", "src/", expect.anything());
  });

  it("按下进入按钮时不让焦点离开输入框（触屏/WebView 不派发 mousedown）", async () => {
    completePaths.mockResolvedValueOnce(listing([{ path: "src", type: "dir" }]));
    setup({ cwd: "/ws" });

    typeAtEnd("@s");
    const enter = await screen.findByRole("button", { name: "进入 src" });
    // `pointerdown` 的默认行为会被拦掉（否则焦点离开编辑器，`@` token 判定失效，
    // 菜单当场收起）。`fireEvent` 返回 false 表示这次事件已被 preventDefault。
    expect(fireEvent.pointerDown(enter)).toBe(false);
    expect(fireEvent.mouseDown(enter)).toBe(false);
  });

  it("Esc 关掉菜单后 Enter 照常发送原文", async () => {
    completePaths.mockResolvedValue(listing([{ path: "README.md", type: "file" }]));
    const onSend = vi.fn().mockResolvedValue(true);
    setup({ cwd: "/ws", onSend });

    typeAtEnd("@x");
    await screen.findByText("README.md");
    pressKey({ key: "Escape" });
    expect(screen.queryByText("README.md")).toBeNull();

    pressKey({ key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("@x", [], undefined);
  });

  it("菜单里的飞牛入口：调用选择器并顶掉 @ 查询", async () => {
    completePaths.mockResolvedValue(listing([]));
    pickFnosFiles.mockResolvedValue({ state: "ok", paths: ["/vol1/1000/docs/notes.md"] });
    readHostFile.mockResolvedValue({
      name: "notes.md",
      media_type: "text/markdown",
      size: 5,
      data: "aGVsbG8=",
    });
    setup({ cwd: "/ws" });

    typeAtEnd("@no");
    fireEvent.click(await screen.findByRole("button", { name: /从飞牛选择/ }));

    await waitFor(() => expect(inputText()).toBe(""));
    expect(pickFnosFiles).toHaveBeenCalled();
    // 读成附件之后不再把 `@路径` 写进正文，字节交给对话附件。
    expect(readHostFile).toHaveBeenCalledWith("/vol1/1000/docs/notes.md");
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

    typeAtEnd("@");
    await screen.findByText("src/");

    const rows = within(screen.getByLabelText("文件引用候选")).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("从飞牛选择");
    // 敲完 `@` 直接回车是引用第一个文件，不能被带进飞牛选择器。
    pressKey({ key: "Enter" });
    expect(pickFnosFiles).not.toHaveBeenCalled();
    expect(inputText()).toBe("@src/ ");
  });

  it("Esc 关掉后删掉 @ 重新敲，菜单能再打开", async () => {
    completePaths.mockResolvedValue(listing([{ path: "README.md", type: "file" }]));
    setup({ cwd: "/ws" });

    typeAtEnd("@");
    await screen.findByText("README.md");
    pressKey({ key: "Escape" });
    expect(screen.queryByText("README.md")).toBeNull();

    // 删掉再敲：同一个位置、同一个查询串，tokenKey 与上次完全一样。
    typeInto("");
    typeAtEnd("@");

    expect(await screen.findByText("README.md")).toBeInTheDocument();
  });
});

describe("Composer 粘贴图片", () => {
  /** 往输入框里粘贴（items 是 dataTransfer 的项，files 是同时带的文件）。 */
  const paste = (items: unknown[], files: File[]) =>
    fireEvent.paste(screen.getByLabelText("消息输入框") as HTMLElement, { clipboardData: { items, files } });

  it("截图粘贴直接变成附件，没有文件名时补一个", async () => {
    setup();
    const png = new File([new Uint8Array([137, 80, 78, 71])], "", { type: "image/png" });

    await act(async () => {
      paste([{ kind: "file", getAsFile: () => png }], []);
    });

    expect(await screen.findByText(/^clipboard-\d{8}-\d{6}\.png$/)).toBeInTheDocument();
    expect(screen.getByText("4 B")).toBeInTheDocument();
  });

  it("带名字的文件沿用原名", async () => {
    setup();
    const png = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });

    await act(async () => {
      paste([], [png]);
    });

    expect(await screen.findByText("shot.png")).toBeInTheDocument();
  });

  it("纯文本粘贴不产生附件", () => {
    setup();

    paste([{ kind: "string", getAsFile: () => null }], []);

    expect(screen.queryByText(/^clipboard-/)).toBeNull();
    expect(screen.queryByLabelText(/^移除 /)).toBeNull();
  });
});

describe("Composer 附件预览", () => {
  const pasteImage = async (name: string, type = "image/png") => {
    const file = new File([new Uint8Array([137, 80, 78, 71])], name, { type });
    await act(async () => {
      fireEvent.paste(screen.getByLabelText("消息输入框") as HTMLElement, { clipboardData: { items: [], files: [file] } });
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
    const file = new File([new TextEncoder().encode("hello")], "notes.txt", { type: "text/plain" });
    await act(async () => {
      fireEvent.paste(screen.getByLabelText("消息输入框") as HTMLElement, { clipboardData: { items: [], files: [file] } });
    });

    expect(await screen.findByText("notes.txt")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /预览/ })).toBeNull();
  });
});

describe("Composer 引用到对话", () => {
  it("把绝对路径折成相对会话 cwd 的 @ 引用并消费请求", async () => {
    setup({ cwd: "/ws" });

    act(() => {
      useAppStore.getState().requestMention("/ws/src/main.go", "file");
    });

    await waitFor(() => expect(inputText()).toBe("@src/main.go "));
    expect(useAppStore.getState().mentionRequest).toBeNull();
  });

  it("目录以 / 结尾；工作区外的路径保留绝对写法", async () => {
    setup({ cwd: "/ws" });

    act(() => {
      useAppStore.getState().requestMention("/ws/docs", "dir");
    });
    await waitFor(() => expect(inputText()).toBe("@docs/ "));

    act(() => {
      useAppStore.getState().requestMention("/vol1/other/a.png", "file");
    });
    await waitFor(() => expect(inputText()).toBe("@docs/ @/vol1/other/a.png "));
  });
});

describe("Composer 引用选中文本", () => {

  it("引用挂成 chip，不写进 textarea", async () => {
    setup({ cwd: "/ws" });

    act(() => {
      useAppStore.getState().requestQuote("被引用的一段\n第二行");
    });

    const chip = await screen.findByTestId("quote-summary");
    // chip 上是压成一行的摘要，不是原文的多行
    expect(chip.textContent).toBe("被引用的一段 第二行");
    expect(inputText()).toBe("");
    expect(useAppStore.getState().quoteRequest).toBeNull();
  });

  it("多段引用各挂一枚 chip，重复的忽略", async () => {
    setup({ cwd: "/ws" });

    act(() => {
      useAppStore.getState().requestQuote("第一段");
    });
    await screen.findByText("第一段");

    act(() => {
      useAppStore.getState().requestQuote("第二段");
    });
    await screen.findByText("第二段");

    act(() => {
      useAppStore.getState().requestQuote("第一段");
    });
    expect(screen.getAllByTestId("quote-summary")).toHaveLength(2);
  });

  it("删除键把那一枚 chip 摘掉", async () => {
    setup({ cwd: "/ws" });
    act(() => {
      useAppStore.getState().requestQuote("要被删掉的引用");
    });
    await screen.findByText("要被删掉的引用");

    fireEvent.click(screen.getByRole("button", { name: "移除引用" }));
    expect(screen.queryByTestId("quote-summary")).toBeNull();
  });

  // 用户报的：「初次点击删除键，删除没当场生效、还拉起了虚拟键盘；随后随便点任意地方
  // 才看到它删掉了。在输入框里编辑时（编辑器已经有焦点）却能直接删。」
  //
  // 病灶是删除之后 `$updateDOMSelection` 那一支「选区对得上、根元素没焦点 → 补一次
  // focus()」——手机上就是软键盘弹起来，而聚焦/键盘会打乱 WebView 的触摸手势，decorator
  // 的重渲染被拖到下一次交互才落地。删除**不该**替用户决定「我要打字」。
  //
  // **这里只能断言「删除确实发生」**：jsdom 下 `editor.focus()` 本来就不会改
  // `document.activeElement`（见上面那条同款注释），断言焦点只会写出一条永远跑不过的
  // 用例。真正的判据是「没焦点那条路径带上了 SKIP_SELECTION_FOCUS_TAG」，那一条由
  // Lexical 自己在真机上执行——本用例守的是「不因此崩掉、删除照旧生效」。
  it("删除引用：编辑器本来没焦点时也照样删掉（不因此改焦点）", () => {
    setup({ cwd: "/ws" });
    act(() => {
      useAppStore.getState().requestQuote("要被删掉的引用");
    });
    const el = screen.getByLabelText("消息输入框") as HTMLElement;
    // 前提：编辑器**没有**焦点（用户没在打字，只是点了一下删除键）。
    el.blur();

    fireEvent.click(screen.getByRole("button", { name: "移除引用" }));

    expect(screen.queryByTestId("quote-summary")).toBeNull();
    // 正文没被顺手清掉（删除只管那一枚 chip）。
    expect(inputText()).not.toContain("要被删掉的引用");
  });

  it("删除引用：编辑器本来有焦点时也照样删掉（不打扰正在打字的人）", () => {
    setup({ cwd: "/ws" });
    act(() => {
      useAppStore.getState().requestQuote("要被删掉的引用");
    });
    const el = screen.getByLabelText("消息输入框") as HTMLElement;
    el.focus();

    fireEvent.click(screen.getByRole("button", { name: "移除引用" }));

    expect(screen.queryByTestId("quote-summary")).toBeNull();
  });

  // 删除之后**光标要落在删除后的确定位置**（照 dsh `removeQuote` 的
  // `parent.select(caret, caret)`）。这是「点了没反应、点别处才删掉」的真正病灶：
  // 只 `node.remove()` 会让选区悬空，`$updateDOMSelection` 摆不出确定位置，提交被拖到
  // 下一次交互。用户对照 dsh 后确认「dsh 的引用就能直接删」。
  it("删除引用之后光标停在删除处，不是悬空选区", () => {
    setup({ cwd: "/ws" });
    typeInto("AB");
    act(() => {
      useAppStore.getState().requestQuote("要被删掉的引用");
    });
    act(() => {
      useAppStore.getState().requestQuote("留下的引用");
    });
    expect(screen.getAllByTestId("quote-summary")).toHaveLength(2);

    const [firstRemove] = screen.getAllByRole("button", { name: "移除引用" });
    fireEvent.click(firstRemove);

    // 只剩第二枚，正文没被动过。
    expect(screen.getAllByTestId("quote-summary")).toHaveLength(1);
    expect(screen.getByText("留下的引用")).toBeInTheDocument();
    expect(inputText()).toBe("AB");
    // 光标有确定落点：正文是 "AB"，删掉中间那枚引用后光标停在原位（引用所在的
    // 位置，也就是正文末尾），不是悬空（读回 0 说明落到了段首）。
    expect(lastEditor().getCaret()).toBe("AB".length);
  });

  it("删除最后一枚引用后光标停在末尾", () => {
    setup({ cwd: "/ws" });
    typeInto("AB");
    act(() => {
      useAppStore.getState().requestQuote("唯一的引用");
    });

    fireEvent.click(screen.getByRole("button", { name: "移除引用" }));

    expect(screen.queryByTestId("quote-summary")).toBeNull();
    expect(inputText()).toBe("AB");
  });

  it("发送时把引用展开成 Markdown 引用块，位置就是它在输入框里的位置", async () => {
    const onSend = vi.fn(async () => true);
    setup({ cwd: "/ws", onSend });
    typeInto("我的问题：");

    act(() => {
      useAppStore.getState().requestQuote("被引用的一段");
    });
    await screen.findByText("被引用的一段");

    pressKey({ key: "Enter" });
    // **引用落在光标处**（用户已经打完「我的问题：」，光标在末尾），所以顺序是
    // 「正文在前、引用在后」。旧实现把引用固定摆在最前面（正文分开存），
    // 混排之后位置由用户决定——「先引用再提问」就把引用打在前面。
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith("我的问题：\n\n> 被引用的一段", [], undefined),
    );
  });

  it("先引用再打字：引用在前、正文在后（与用户看到的顺序一致）", async () => {
    const onSend = vi.fn(async () => true);
    setup({ cwd: "/ws", onSend });

    // 空输入框里先引，再接着打问题——这是「引用一下，然后问我」的自然写法。
    act(() => {
      useAppStore.getState().requestQuote("被引用的一段");
    });
    await screen.findByText("被引用的一段");
    // 光标此刻在引用之后（插入把光标放到片段末尾），接着打就是「引用 + 问题」。
    act(() => {
      lastEditor().insertText("\n\n我的问题：");
    });

    pressKey({ key: "Enter" });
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
    await screen.findByText("只有引用");

    pressKey({ key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("> 只有引用", [], undefined));
  });

  it("空白引用不挂 chip（不顶出空的引用块）", async () => {
    setup({ cwd: "/ws" });
    act(() => {
      useAppStore.getState().requestQuote("   ");
    });
    // requestQuote 自己就把空白挡掉了：连请求都不产生。
    expect(useAppStore.getState().quoteRequest).toBeNull();
    expect(screen.queryByTestId("quote-summary")).toBeNull();
    expect(inputText()).toBe("");
  });
});
