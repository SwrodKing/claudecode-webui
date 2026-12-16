import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PermissionPanel } from "./PermissionPanel";
import type { PermissionPayload } from "../../transport/types";
import { useAppStore } from "../../store/useAppStore";

function perm(over: Partial<PermissionPayload> = {}): PermissionPayload {
  return {
    request_id: "p1",
    tool_name: "Bash",
    display_name: "Bash",
    description: "危险操作",
    input: { command: "rm -rf /tmp/x" },
    blocked_path: "/tmp/x",
    ...over,
  };
}

describe("PermissionPanel", () => {
  it("展示工具名、命令与阻塞路径", () => {
    const { container } = render(<PermissionPanel perm={perm()} onReply={() => {}} />);
    expect(screen.getByText(/需要授权：Bash/)).toBeInTheDocument();
    expect(screen.getByText(/路径：\/tmp\/x/)).toBeInTheDocument();
    // 命令走命令区（`CommandSource`）：分词结果是若干 `<span>`，所以断言整块的正文。
    expect(container.querySelector("code")?.textContent).toContain("rm -rf /tmp/x");
  });

  // 审批卡上 `description` 已经在标题下面显示过一次，JSON 里再来一遍就是同一句话说两遍；
  // 而 `command` 被包在引号里，多行命令的换行全变成字面量 `\n`（截图里那条 heredoc 正是
  // 如此，读者得自己在脑子里反转义）。所以命令只渲染正文，`description` 从 JSON 里摘掉。
  it("Bash 只渲染命令正文，不再摊开重复的 JSON", () => {
    const command = "cat > /tmp/x.py <<'EOF'\nprint(1)\nEOF";
    const { container } = render(<PermissionPanel perm={perm({ input: { command, description: "危险操作" } })} onReply={() => {}} />);
    const body = container.querySelector("code")?.textContent ?? "";
    expect(body).toContain("cat > /tmp/x.py");
    // 换行是真实的换行，不是 `\n` 两个字。
    expect(body).toContain("print(1)\nEOF");
    expect(body).not.toContain("\\n");
    // 引号与 `description` 字段都不该出现。
    expect(container.textContent).not.toContain('"command"');
    expect(container.textContent).not.toContain('"description"');
  });

  // 命令之外的入参仍然要看得见，尤其是 `dangerouslyDisableSandbox`：它意味着这条命令要
  // 跳出沙箱跑，是放行前最该知道的一件事。但**不摊 JSON**——`timeout: 300000` 得读者
  // 自己换算成 5 分钟，而 `dangerouslyDisableSandbox: true` 这一行真正的含义一个字都没说。
  it("Bash 的其余入参翻成人话，而不是摊 JSON", () => {
    const { container } = render(
      <PermissionPanel
        perm={perm({
          input: { command: "ls", description: "看目录", timeout: 300_000, run_in_background: true, dangerouslyDisableSandbox: true },
        })}
        onReply={() => {}}
      />,
    );
    const text = container.textContent ?? "";
    expect(text).toContain("超时 5 分");
    expect(text).toContain("后台运行");
    expect(text).toContain("跳出沙箱");
    // 原始字段名与毫秒数都不该出现（那是 JSON 的写法）。
    expect(text).not.toContain("dangerouslyDisableSandbox");
    expect(text).not.toContain("300000");
    expect(text).not.toContain("看目录");
  });

  // CLI 版本漂移带来的新参数不能静默丢掉：认不出的键原样列出，放行前还能看见。
  it("认不出的 Bash 入参仍然原样列出", () => {
    const { container } = render(
      <PermissionPanel perm={perm({ input: { command: "ls", sandbox_profile: "workspace-write" } })} onReply={() => {}} />,
    );
    expect(container.textContent).toContain("sandbox_profile");
  });

  // 这一条原来是「非 Bash 工具仍然摊开 JSON」——正是这次要修掉的行为。
  // 现在的口径是**按入参形状**渲染：`Write` 的入参里有 `file_path` 与 `content`，
  // 于是路径走可点的文件行、内容走 diff，一个 JSON 引号都不该出现。
  it("非 Bash 工具按入参形状渲染，不再摊 JSON", () => {
    const { container } = render(
      <PermissionPanel perm={perm({ tool_name: "Write", display_name: "Write", input: { file_path: "/w/a.md", content: "hi" } })} onReply={() => {}} />,
    );
    expect(container.textContent).not.toContain('"file_path"');
    expect(container.textContent).toContain("a.md");
    // 内容按 diff 的一行新增呈现。
    expect(screen.getByText("hi")).toBeInTheDocument();
  });

  // 命令区带 shellscript 着色（与 `BashCard` 同一套 `CommandSource`）：命令名单独有色，
  // 一眼能看出「这行是 `git` / `curl`」。语法是懒加载的独立 chunk，首个渲染是纯文本，
  // 到位后重渲染——所以断言要等。
  //
  // 测试环境默认关掉高亮（`test-setup.ts` 的 `__ccwebNoHighlight`），这一条测的就是
  // 高亮本身，显式打开。
  it("命令带语法着色", async () => {
    (globalThis as { __ccwebNoHighlight?: boolean }).__ccwebNoHighlight = false;
    try {
      const { container } = render(
        <PermissionPanel perm={perm({ input: { command: "git commit -m 'fix'" } })} onReply={() => {}} />,
      );
      const code = container.querySelector("code") as HTMLElement;
      await waitFor(() => expect(code.querySelectorAll("span").length).toBeGreaterThan(1));
      const spans = [...code.querySelectorAll("span")].map((s) => ({
        text: s.textContent ?? "",
        color: (s as HTMLElement).style.color,
      }));
      expect(spans.some((s) => s.text === "git" && s.color.includes("shiki-token-function"))).toBe(true);
    } finally {
      (globalThis as { __ccwebNoHighlight?: boolean }).__ccwebNoHighlight = true;
    }
  });

  it("计划模式的审批按 Markdown 渲染计划，而不是摊开 JSON", () => {
    render(
      <PermissionPanel
        perm={perm({
          tool_name: "ExitPlanMode",
          display_name: "ExitPlanMode",
          description: "",
          blocked_path: undefined,
          input: { plan: "# 重构任务面板\n\n- 先改 lib/tasks.ts\n- 再补测试\n" },
        })}
        onReply={() => {}}
      />,
    );
    expect(screen.getByText("重构任务面板")).toBeInTheDocument();
    expect(document.body.textContent).toContain("再补测试");
    expect(document.body.textContent).not.toContain('"plan":');
  });

  // `Skill` 的 `description` 是**技能清单里那段说明**（实测 claude-api 那条 1000+ 字符）。
  // 它是「这个技能能干什么」的介绍，不是这次调用要执行什么——放行与否看的是技能名。
  // 铺开的话卡片比浮层还高，「允许 / 拒绝」被顶到视野之外（手机上就是「按钮被挤掉了」）。
  describe("Skill 审批", () => {
    const longDescription =
      "Reference for the Claude API / Anthropic SDK — model ids, pricing, params, streaming, " +
      "tool use, MCP, agents, caching, token counting, model migration.\n" +
      "TRIGGER — read FIRST, before you answer, run a command or open a file.\n".repeat(8);

    const skillPerm = () =>
      perm({
        tool_name: "Skill",
        display_name: "Skill",
        description: longDescription,
        blocked_path: undefined,
        input: { skill: "claude-api", args: "Anthropic Messages API: minimal request" },
      });

    it("渲染技能名与参数，不摊开 JSON", () => {
      const { container } = render(<PermissionPanel perm={skillPerm()} onReply={() => {}} />);
      expect(screen.getByText("claude-api")).toBeInTheDocument();
      expect(screen.getByText("Anthropic Messages API: minimal request")).toBeInTheDocument();
      // 入参的 JSON 壳子不出现（`"skill":` 那种写法）。
      expect(container.textContent).not.toContain('"skill":');
    });

    it("不显示技能说明，也不影响按钮", () => {
      const { container } = render(<PermissionPanel perm={skillPerm()} onReply={() => {}} />);
      // 整段说明一个字都不该出现（它跟「这次要做什么」无关）。
      expect(container.textContent).not.toContain("TRIGGER");
      expect(container.textContent).not.toContain("技能说明");
      expect(screen.getByText("允许")).toBeInTheDocument();
      expect(screen.getByText("拒绝")).toBeInTheDocument();
    });

    it("没有参数时只显示技能名", () => {
      render(
        <PermissionPanel
          perm={perm({ tool_name: "Skill", display_name: "Skill", description: "", input: { skill: "simplify" } })}
          onReply={() => {}}
        />,
      );
      expect(screen.getByText("simplify")).toBeInTheDocument();
      expect(screen.queryByText("参数")).toBeNull();
    });

    // 入参里没有 `skill` 就没有「技能」这个形状：这时只剩一个 `args` 字符串，
    // 按「字段 + 值」渲染（标签是人话「参数」，不再是 JSON 的 `"args": "x"`）。
    it("缺 skill 字段时按普通字段渲染", () => {
      const { container } = render(
        <PermissionPanel perm={perm({ tool_name: "Skill", display_name: "Skill", input: { args: "x" } })} onReply={() => {}} />,
      );
      expect(container.textContent).toContain("参数");
      expect(container.textContent).toContain("x");
      expect(container.textContent).not.toContain('"args"');
    });
  });

  // 这条钉住的是截图里的那个真身：`Read` 的审批卡过去只有一块
  //   { "file_path": "/vol1/.../EmptyHero.tsx" }
  // ——长绝对路径被引号包着折成三行。现在它是文件行：可点、按工作区折成相对路径。
  it("Read 的审批显示可点的文件行，不是一块 JSON", () => {
    const path = "/vol1/@appshare/ClaudeCode/dsh-npm/node_modules/@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/EmptyHero.tsx";
    const { container } = render(
      <PermissionPanel
        perm={perm({ tool_name: "Read", display_name: "Read", description: "", blocked_path: undefined, input: { file_path: path } })}
        onReply={() => {}}
      />,
    );
    expect(container.textContent).not.toContain('"file_path"');
    // 工作区未知（测试里没有 `ToolCwdContext`）时退回原样显示，仍然可读。
    expect(container.textContent).toContain("EmptyHero.tsx");
  });

  it("允许回 allow", () => {
    const onReply = vi.fn();
    render(<PermissionPanel perm={perm()} onReply={onReply} />);
    fireEvent.click(screen.getByText("允许"));
    expect(onReply).toHaveBeenCalledWith({ allow: true });
  });

  it("拒绝回 allow:false 并带理由", () => {
    const onReply = vi.fn();
    render(<PermissionPanel perm={perm()} onReply={onReply} />);
    fireEvent.click(screen.getByText("拒绝"));
    expect(onReply).toHaveBeenCalledWith({ allow: false, message: "用户拒绝" });
  });

  // 「始终允许」整条链路已移除：它写回的是 `Bash(<这条命令>:*)` 这类规则，命令一改就
  // 又是另一条规则、照样弹审批——实际没人点，却给每张卡片多一个要判断的按钮。
  // 少弹审批的路径是权限档位 / 沙箱 / 设置里的 Bash 前缀豁免，那些都是显式配置。
  // **后端仍然会给 addRules 建议**，这里钉住「给了也不渲染、更不回包」。
  it("后端给了 addRules 建议也不渲染始终允许", () => {
    const onReply = vi.fn();
    const suggestions = [
      { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "rm -rf /tmp/x" }], behavior: "allow", destination: "localSettings" },
    ];
    render(<PermissionPanel perm={perm({ permission_suggestions: suggestions })} onReply={onReply} />);
    expect(screen.queryByText(/始终允许/)).toBeNull();
    // 只剩「允许 / 编辑后运行 / 拒绝」，没有第三颗带规则的按钮。
    expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["允许", "编辑后运行", "拒绝"]);
    fireEvent.click(screen.getByText("允许"));
    // 回包里**不带** updatedPermissions：规则不会被写回设置。
    expect(onReply).toHaveBeenCalledWith({ allow: true });
  });

  it("有 setMode 建议时显示切模式", () => {
    const onReply = vi.fn();
    render(
      <PermissionPanel
        perm={perm({ permission_suggestions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] })}
        onReply={onReply}
      />,
    );
    fireEvent.click(screen.getByText(/切到 acceptEdits 模式/));
    expect(onReply).toHaveBeenCalledWith({
      allow: true,
      updatedPermissions: { type: "setMode", mode: "acceptEdits", destination: "session" },
    });
  });

  it("编辑后运行：改过的 JSON 作为 updatedInput 上报", () => {
    const onReply = vi.fn();
    render(<PermissionPanel perm={perm()} onReply={onReply} />);
    fireEvent.click(screen.getByText("编辑后运行"));
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '{"command":"rm -rf ./build"}' } });
    fireEvent.click(screen.getByText("执行修改后的输入"));
    expect(onReply).toHaveBeenCalledWith({ allow: true, updatedInput: { command: "rm -rf ./build" } });
  });

  it("编辑后运行：非法 JSON 不提交并提示", () => {
    const onReply = vi.fn();
    render(<PermissionPanel perm={perm()} onReply={onReply} />);
    fireEvent.click(screen.getByText("编辑后运行"));
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "{oops" } });
    fireEvent.click(screen.getByText("执行修改后的输入"));
    expect(onReply).not.toHaveBeenCalled();
    expect(screen.getByText(/JSON/)).toBeInTheDocument();
  });
});

describe("PermissionPanel 子代理归属", () => {
  it("带 agent_id 时标出「来自子代理」，点击打开它的对话", () => {
    useAppStore.setState({
      subagentView: null,
      activeId: "s1",
      items: {
        s1: [
          {
            id: "i1",
            seq: 0,
            ts: 0,
            kind: "tool",
            toolUseId: "tu1",
            name: "Agent",
            input: {},
            subagent: { taskId: "a1", agentId: "a1", description: "写文件", status: "running" },
          },
        ],
      },
    });
    render(<PermissionPanel perm={perm({ agent_id: "a1" })} onReply={() => {}} />);
    const badge = screen.getByText("写文件");
    expect(badge).toBeInTheDocument();
    fireEvent.click(badge);
    expect(useAppStore.getState().subagentView).toMatchObject({ agentId: "a1", label: "写文件" });
  });

  it("主代理的审批不带归属标记", () => {
    render(<PermissionPanel perm={perm()} onReply={() => {}} />);
    expect(screen.queryByText("子代理")).toBeNull();
  });
});
