import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { SubagentPanel } from "./SubagentPanel";
import type { Item } from "../../lib/model";
import { useAppStore } from "../../store/useAppStore";
import { apiFetch } from "../../lib/runtime";

// 面板只做「拼条目 + 交给 MessageList」，转录接口与消息渲染都打桩。
vi.mock("../../lib/runtime", () => ({
  apiFetch: vi.fn(async () => ({
    lines: [
      { type: "user", isSidechain: true, message: { role: "user", content: "你负责审查后端" } },
      { type: "assistant", isSidechain: true, message: { role: "assistant", content: [{ type: "text", text: "我先读一遍。" }] } },
    ],
    meta: { description: "审查后端", agentType: "general-purpose" },
  })),
}));

vi.mock("../chat/MessageList", () => ({
  // `running` 挂成 data 属性：面板必须把自己那份「在不在跑」传进去（见 SubagentPanel
  // 里 running 的注释），漏传的话子代理还在干活却会被收起来。
  MessageList: ({ items, running }: { items: Item[]; running?: boolean }) => (
    <div data-running={String(running)}>
      {items.map((it) => (
        <p key={it.id} data-kind={it.kind}>
          {it.kind === "user" || it.kind === "assistant" || it.kind === "thinking" ? it.text : `<${it.kind}>`}
        </p>
      ))}
    </div>
  ),
}));

beforeEach(() => {
  useAppStore.setState({ subagentItems: {}, items: {} });
});

/** 主消息流里那张 Agent 卡片：子代理状态的真源（见 SubagentPanel 的 running）。 */
const agentCard = (agentId: string, status: "running" | "completed"): Item => ({
  id: "t1",
  seq: 0,
  ts: 0,
  kind: "tool",
  toolUseId: "toolu_01",
  name: "Agent",
  input: { description: "找一篇最新新闻" },
  subagent: { taskId: agentId, agentId, status },
});

describe("SubagentPanel 派发消息", () => {
  /** 实时流只带子代理自己说的话（prompt 是主会话那条 tool_use 的入参，不会出现在它 stdout 里）。 */
  const live = (): Item[] => [
    { id: "l1", seq: 0, ts: 1, kind: "assistant", text: "我先读一遍。", streaming: false },
  ];

  it("实时流里没有派发消息时，从转录补上（否则面板没有开头的问题）", async () => {
    useAppStore.setState({ subagentItems: { s1: { a1: live() } } });
    render(<SubagentPanel sessionId="s1" agentId="a1" />);

    expect(await screen.findByText("你负责审查后端")).toBeInTheDocument();
    expect(screen.getByText("我先读一遍。")).toBeInTheDocument();
    // 转录里的那条 assistant 不该重复（实时那份已经有一份）。
    expect(screen.getAllByText("我先读一遍。")).toHaveLength(1);
  });

  it("还在跑、实时流自己带了派发消息时不重复（转录那份权威）", async () => {
    useAppStore.setState({
      items: { s1: [agentCard("a1", "running")] },
      subagentItems: {
        s1: {
          a1: [
            // 实时转发过来的派发消息与转录里那条是同一句。
            { id: "u1", seq: 0, ts: 0, kind: "user", text: "你负责审查后端" },
            ...live(),
          ],
        },
      },
    });
    render(<SubagentPanel sessionId="s1" agentId="a1" />);
    expect(await screen.findByText("你负责审查后端")).toBeInTheDocument();
    expect(screen.getAllByText("你负责审查后端")).toHaveLength(1);
  });

  // **用户报过的 bug**：子代理跑完之后，面板里的最终回答要刷新页面才出现。
  // 成因是「实时优先」这条规则一直生效：`--forward-subagent-text` 只转发它的一部分
  // 话（收尾那段常常不发），而转录是完整的。所以收尾之后必须以转录为准。
  it("收尾之后以转录为准（实时那份缺最终回答）", async () => {
    useAppStore.setState({
      items: { s1: [agentCard("a1", "completed")] },
      // 实时那份只有一条过渡正文，没有最终回答。
      subagentItems: { s1: { a1: live() } },
    });
    render(<SubagentPanel sessionId="s1" agentId="a1" />);
    expect(await screen.findByText("你负责审查后端")).toBeInTheDocument();
    expect(screen.getByText("我先读一遍。")).toBeInTheDocument();
  });

  it("没有实时流时整份用转录", async () => {
    render(<SubagentPanel sessionId="s1" agentId="a1" />);
    expect(await screen.findByText("你负责审查后端")).toBeInTheDocument();
    expect(screen.getByText("我先读一遍。")).toBeInTheDocument();
  });
});

// 主任务把活交给后台子代理之后，主会话往往已经 ready。面板不能借主会话的状态去判
// 「这一轮结束没有」——否则子代理还在干活，右栏却已经把思考收起来了（截图复现过）。
describe("SubagentPanel 的运行状态取自子代理自己", () => {
  it("主会话 ready、子代理仍在跑时，running 传 true", async () => {
    useAppStore.setState({ items: { s1: [agentCard("a1", "running")] } });
    render(<SubagentPanel sessionId="s1" agentId="a1" />);
    const box = await screen.findByText("你负责审查后端");
    expect(box.parentElement?.dataset.running).toBe("true");
  });

  it("子代理已经收尾时 running 传 false", async () => {
    useAppStore.setState({ items: { s1: [agentCard("a1", "completed")] } });
    render(<SubagentPanel sessionId="s1" agentId="a1" />);
    const box = await screen.findByText("你负责审查后端");
    expect(box.parentElement?.dataset.running).toBe("false");
  });

  it("主消息流里没有那张卡片时按不在跑算（历史对话点开的子代理）", async () => {
    useAppStore.setState({ items: {} });
    render(<SubagentPanel sessionId="s1" agentId="a1" />);
    const box = await screen.findByText("你负责审查后端");
    expect(box.parentElement?.dataset.running).toBe("false");
  });
});

// 手机窄屏上右栏是贴着屏幕底边的抽屉；不留安全区的话最后一条内容 /「加载更多」
// 会被 iPhone 的 Home Indicator 压住。值走 `--ccweb-safe-bottom`（平板以上清零）。
describe("SubagentPanel 移动端底部安全区", () => {
  it("根节点留出 --ccweb-safe-bottom", async () => {
    const { container } = render(<SubagentPanel sessionId="s1" agentId="a1" />);
    await screen.findByText("你负责审查后端");
    expect(container.firstElementChild?.className).toContain("pb-[calc(var(--ccweb-safe-bottom)+8px)]");
  });
});

// forked skill 的 meta.json 没有 description；卡片上的展示名在消息流里（`/code-review`），
// 标题不能退化成一行 agentId。
describe("SubagentPanel 标题回落", () => {
  it("meta 没有 description 时用主消息流里子代理卡片的标签", async () => {
    vi.mocked(apiFetch).mockResolvedValueOnce({
      lines: [{ type: "user", isSidechain: true, message: { role: "user", content: "审查代码" } }],
      meta: { agentType: "general-purpose", spawnDepth: 1 },
    });
    const card: Item = {
      id: "t1",
      seq: 0,
      ts: 0,
      kind: "tool",
      toolUseId: "call_skill",
      name: "Skill",
      input: { skill: "code-review" },
      subagent: {
        taskId: "a1",
        agentId: "a1",
        status: "completed",
        taskType: "local_agent",
        description: "/code-review",
      },
    };
    useAppStore.setState({ items: { s1: [card] }, subagentItems: {} });
    render(<SubagentPanel sessionId="s1" agentId="a1" />);
    expect(await screen.findByText("/code-review")).toBeInTheDocument();
  });
});
