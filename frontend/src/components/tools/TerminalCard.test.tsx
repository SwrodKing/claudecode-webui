import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { ToolCardHost } from "./ToolCardHost";
import type { ToolItem } from "../../lib/model";

function tool(name: string, input: unknown, result?: string): ToolItem {
  return {
    id: "i1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: `mcp__ccweb-terminal__${name}`,
    input,
    ...(result === undefined ? {} : { result }),
  };
}

describe("TerminalCard", () => {
  it("terminal_send 把发送内容与带 wait 标记的结果分块展示", () => {
    const { container } = render(
      <ToolCardHost
        item={tool(
          "terminal_send",
          { sessionId: "t-1", text: "npm run dev", submit: true },
          "VITE ready\n[wait: inferred_idle]\n[session: running]",
        )}
      />,
    );
    expect(screen.getByText("向终端发送")).toBeInTheDocument();
    expect(screen.getAllByText("npm run dev").length).toBeGreaterThan(0);
    expect(container.textContent).toContain("[wait: inferred_idle]");
    expect(container.textContent).toContain("sessionId=t-1");
  });

  it("其他服务的同名工具仍走兜底，不误认成持久终端", () => {
    render(
      <ToolCardHost
        item={{
          ...tool("terminal_send", { sessionId: "x", text: "echo hi" }),
          name: "mcp__other__terminal_send",
        }}
      />,
    );
    expect(screen.queryByText("发送内容")).toBeNull();
  });
});
