import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ToolCardHost } from "./ToolCardHost";
import type { ToolItem } from "../../lib/model";
import { ToolCwdContext, resetFileStatCache } from "./ToolFileRow";
import { useAppStore } from "../../store/useAppStore";

const apiFetch = vi.fn();
vi.mock("../../lib/runtime", async () => {
  const actual = await vi.importActual<typeof import("../../lib/runtime")>("../../lib/runtime");
  return { ...actual, apiFetch: (path: string) => apiFetch(path) };
});

beforeEach(() => {
  resetFileStatCache();
  apiFetch.mockReset();
  apiFetch.mockImplementation(async () => {
    throw new Error("not found");
  });
  useAppStore.setState({ activeId: null, items: {} });
});

function tool(over: Partial<ToolItem>): ToolItem {
  return {
    id: "i1",
    seq: 0,
    ts: 0,
    kind: "tool",
    toolUseId: "tu1",
    name: "ScheduleWakeup",
    input: {},
    ...over,
  };
}

const CWD = "/vol1/ws/project";

describe("ScheduleWakeup 卡片", () => {
  it("显示唤醒时刻、原因与到点重放的输入", () => {
    render(
      <ToolCardHost
        item={tool({
          input: { delaySeconds: 180, noop: true, prompt: "检查后台任务结论", reason: "等后台跑完" },
          result: "Next wakeup scheduled for 00:00:00 (in 191s).",
          structured: { scheduledFor: 1797177600000, clampedDelaySeconds: 180, wasClamped: false },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("安排下次唤醒 · 无变化")).toBeInTheDocument();
    // reason 同时进副标题与正文（两处都是同一句，读数一致）。
    expect(screen.getAllByText("等后台跑完").length).toBeGreaterThan(0);
    expect(screen.getByText("到点重放的输入")).toBeInTheDocument();
    expect(screen.getAllByText("检查后台任务结论").length).toBeGreaterThan(0);
    expect(screen.getByText("已安排")).toBeInTheDocument();
  });

  // 运行时把 delay 夹到了上限时要说出来（`wasClamped`）；没夹不写。
  it("被夹住时写出请求值与实际值", () => {
    render(
      <ToolCardHost
        item={tool({
          input: { delaySeconds: 9999, prompt: "p", reason: "r" },
          result: "Next wakeup scheduled…",
          structured: { scheduledFor: 1797177600000, clampedDelaySeconds: 3600, wasClamped: true },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("请求 9999s，实际夹到 3600s")).toBeInTheDocument();
  });

  it("stop=true：标题写「结束动态循环」并列出取消数", () => {
    render(
      <ToolCardHost
        item={tool({
          input: { stop: true },
          result: "Loop stopped — any dynamic loop in this session is ended…",
          structured: { scheduledFor: 0, clampedDelaySeconds: 0, wasClamped: false, stopped: true, cancelledWakeups: 2 },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("结束动态循环")).toBeInTheDocument();
    expect(screen.getByText("取消了 2 个待唤醒。")).toBeInTheDocument();
    expect(screen.getByText("已结束")).toBeInTheDocument();
  });
});

describe("Cron 卡片（会话内定时任务）", () => {
  it("CronCreate 标题带人话规则，正文给到点 prompt", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "CronCreate",
          input: { cron: "7 * * * *", prompt: "检查构建状态", recurring: true },
          result: "Scheduled recurring job fcc85d07 (Every hour at :07). Next run: Dec 15 3:37am.",
          structured: { id: "fcc85d07", humanSchedule: "Every hour at :07", recurring: true, durable: false, nextFireAt: 1797276997378 },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("新建定时任务 · Every hour at :07")).toBeInTheDocument();
    expect(screen.getByText("到点发给模型")).toBeInTheDocument();
    expect(screen.getByText("已创建")).toBeInTheDocument();
  });

  it("CronList 逐条列出（规则 + 下次 + id）", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "CronList",
          input: {},
          result: "fcc85d07 — Every hour at :07 (recurring) [session-only], next run Dec 15 3:37am: 检查构建状态",
          structured: {
            jobs: [
              {
                id: "fcc85d07",
                cron: "7 * * * *",
                humanSchedule: "Every hour at :07",
                prompt: "检查构建状态",
                recurring: true,
                durable: false,
                nextFireAt: 1797276997378,
              },
            ],
          },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("定时任务 · 1 条")).toBeInTheDocument();
    expect(screen.getByText("检查构建状态")).toBeInTheDocument();
    expect(screen.getByText("fcc85d07")).toBeInTheDocument();
    expect(screen.getByText("重复")).toBeInTheDocument();
  });

  it("CronDelete 标题带 id", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "CronDelete",
          input: { id: "fcc85d07" },
          result: "Cancelled job fcc85d07.",
          structured: { id: "fcc85d07" },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("删除定时任务 fcc85d07")).toBeInTheDocument();
    expect(screen.getByText("已取消")).toBeInTheDocument();
  });
});

describe("Monitor / TaskStop / Workflow / SendMessage / Worktree 卡片", () => {
  it("Monitor：标题带描述，正文给监视命令与 task id", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "Monitor",
          input: { description: "测试监视", command: "tail -f /tmp/app.log", timeout_ms: 5000 },
          result: "Monitor started (task bbyue6brv, expires in 5s unless the source ends first…).",
          structured: { taskId: "bbyue6brv", timeoutMs: 5000, persistent: false },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("监视「测试监视」")).toBeInTheDocument();
    expect(screen.getByText("监视命令")).toBeInTheDocument();
    expect(screen.getAllByText("bbyue6brv").length).toBeGreaterThan(0);
    expect(screen.getByText("已启动")).toBeInTheDocument();
  });

  it("TaskStop：成功写「已停止」，正文把字段摊开（类型 / 任务 id / 被停的命令 / 结果句）", () => {
    const { container } = render(
      <ToolCardHost
        item={tool({
          name: "TaskStop",
          input: { task_id: "b6k4b54m7" },
          result: '{"message":"Successfully stopped task: b6k4b54m7 (sleep 30)","task_id":"b6k4b54m7","task_type":"local_bash","command":"sleep 30"}',
          structured: { message: "Successfully stopped task: b6k4b54m7 (sleep 30)", task_id: "b6k4b54m7", task_type: "local_bash", command: "sleep 30" },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("结束任务 b6k4b54m7")).toBeInTheDocument();
    expect(screen.getByText("已停止")).toBeInTheDocument();
    expect(screen.getByText("被停止的命令")).toBeInTheDocument();
    // 字段各归各位：task_type → 人话、task_id → `task=…`、message → 一句话。
    expect(container.textContent).toContain("type=后台命令");
    expect(container.textContent).toContain("task=b6k4b54m7");
    expect(container.textContent).toContain("Successfully stopped task: b6k4b54m7 (sleep 30)");
    // 不再把整串 JSON 原样摆出来。
    expect(container.textContent).not.toContain('"task_type"');
    expect(container.textContent).not.toContain('"message"');
  });

  it("TaskStop 失败：标题与状态写失败，原因是剥掉壳后的人话", () => {
    const { container } = render(
      <ToolCardHost
        item={tool({
          name: "TaskStop",
          input: { task_id: "xxxx" },
          result: "<tool_use_error>No task found with ID: xxxx</tool_use_error>",
          structured: "Error: No task found with ID: xxxx",
          isError: true,
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("结束任务 · 失败")).toBeInTheDocument();
    expect(screen.getByText("失败")).toBeInTheDocument();
    expect(container.textContent).toContain("No task found with ID: xxxx");
    // 两层壳（`<tool_use_error>` 与 `Error: `）都不该出现在正文里。
    expect(container.textContent).not.toContain("<tool_use_error>");
    expect(container.textContent).not.toContain("Error:");
  });

  it("Workflow：标题带名字，脚本进代码块，脚本文件路径可点", () => {
    render(
      <ToolCwdContext.Provider value={CWD}>
        <ToolCardHost
          item={tool({
            name: "Workflow",
            input: { script: "export const meta = { name: 'probe-wf', description: '演示' };" },
            result: "Workflow launched in background. Task ID: w5texn23r\nSummary: 演示\nTranscript dir: /tmp/x\nScript file: /tmp/x/wf.js",
            structured: {
              status: "async_launched",
              taskId: "w5texn23r",
              taskType: "local_workflow",
              workflowName: "probe-wf",
              runId: "wf_dcd5b3c6-51f",
              summary: "演示",
              transcriptDir: "/tmp/x",
              scriptPath: "/tmp/x/wf.js",
            },
            doneAt: 1,
          })}
        />
      </ToolCwdContext.Provider>,
    );
    expect(screen.getByText("运行工作流 probe-wf")).toBeInTheDocument();
    expect(screen.getByText("工作流脚本")).toBeInTheDocument();
    expect(screen.getByText("wf_dcd5b3c6-51f")).toBeInTheDocument();
    expect(screen.getByText("已启动")).toBeInTheDocument();
  });

  it("SendMessage：标题写收件人，正文给消息与结果", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "SendMessage",
          input: { to: "a543aa5859b5cbc4c", summary: "继续审查", message: "第一行\n第二行" },
          result: '{"success":true,"message":"Resuming agent a543aa5"}',
          structured: {
            success: true,
            message: "Resuming agent a543aa5",
            resumedAgentId: "a543aa5859b5cbc4c",
            pin: { id: "a543aa5859b5cbc4c", name: "a543aa5859b5cbc4c", ref: "84f8a7" },
          },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("发送消息 → a543aa5859b5cbc4c")).toBeInTheDocument();
    expect(screen.getByText(/已恢复该会话/)).toBeInTheDocument();
    expect(screen.getByText("已恢复投递")).toBeInTheDocument();
    expect(screen.getByText("[84f8a7]")).toBeInTheDocument();
  });

  // 实测：`is_error` 仍是 false，但 structured.success === false（发给自己）。
  it("SendMessage 结构化 success=false：标「未送达」并写出原因", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "SendMessage",
          input: { to: "main", message: "进展" },
          result: '[{"type":"text","text":"{\\"success\\":false}"}]',
          structured: {
            success: false,
            message: 'You are the main conversation — "main" addresses you. Send to a named agent instead.',
          },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("发送消息 · 失败")).toBeInTheDocument();
    expect(screen.getAllByText("未送达").length).toBeGreaterThan(0);
    expect(screen.getByText(/You are the main conversation/)).toBeInTheDocument();
  });

  it("SendMessage 排队：标「已排队」", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "SendMessage",
          input: { to: "a2a1fb2592622c8a4", message: "催一下" },
          result: '{"success":true,"message":"Message queued for delivery…"}',
          structured: {
            success: true,
            message: "Message queued for delivery to a2a1fb2592622c8a4 at its next tool round.",
            queuedForAgent: true,
            pin: { id: "a2a1fb2592622c8a4", name: "a2a1fb2592622c8a4", ref: "4a124b" },
          },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("已排队")).toBeInTheDocument();
  });

  it("EnterWorktree：标题带名字、正文给路径与分支", () => {
    render(
      <ToolCwdContext.Provider value={CWD}>
        <ToolCardHost
          item={tool({
            name: "EnterWorktree",
            input: { name: "probe-wt-1" },
            result: "Created worktree at “/tmp/probe-tools/.claude/worktrees/probe-wt-1” on branch “worktree-probe-wt-1”.",
            structured: {
              worktreePath: "/tmp/probe-tools/.claude/worktrees/probe-wt-1",
              worktreeBranch: "worktree-probe-wt-1",
              message: "Created worktree at “/tmp/probe-tools/.claude/worktrees/probe-wt-1” …",
            },
            doneAt: 1,
          })}
        />
      </ToolCwdContext.Provider>,
    );
    expect(screen.getByText("进入工作树 probe-wt-1")).toBeInTheDocument();
    expect(screen.getByText("已进入")).toBeInTheDocument();
    expect(document.body.textContent).toContain("worktree-probe-wt-1");
  });

  it("ExitWorktree：标题写「退出工作树」，失败原因剥掉 <tool_use_error> 壳", () => {
    const { container } = render(
      <ToolCardHost
        item={tool({
          name: "ExitWorktree",
          input: { action: "keep" },
          result: "<tool_use_error>No-op: there is no active EnterWorktree session to exit.</tool_use_error>",
          structured: "Error: No-op: there is no active EnterWorktree session to exit.",
          isError: true,
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("退出工作树")).toBeInTheDocument();
    expect(screen.getByText("失败")).toBeInTheDocument();
    // 正文里是原因本身，不是一句 XML 包裹。
    expect(container.textContent).toContain("No-op: there is no active EnterWorktree session to exit.");
    expect(container.textContent).not.toContain("<tool_use_error>");
  });
});

describe("ReportFindings 卡片", () => {
  it("逐条列出：严重度 / 文件与行号 / 摘要 / 触发场景 / 结论", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "ReportFindings",
          input: { level: "high", findings: [{ file: "README.md", line: 1, summary: "s", failure_scenario: "f" }] },
          result: "1 finding reported.",
          structured: {
            count: 1,
            level: "high",
            findings: [
              {
                file: "README.md",
                line: 1,
                summary: "README 第 1 行存在缺陷",
                short_summary: "缺陷标签",
                failure_scenario: "输入X得到Y",
                category: "correctness",
                severity: "important",
                verdict: "CONFIRMED",
                outcome: "fixed",
              },
            ],
          },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("报告审查结果 · 1 条")).toBeInTheDocument();
    expect(screen.getByText("重要")).toBeInTheDocument();
    expect(screen.getByText("correctness")).toBeInTheDocument();
    expect(screen.getByText("已确认")).toBeInTheDocument();
    expect(screen.getByText("已修")).toBeInTheDocument();
    expect(screen.getByText("缺陷标签")).toBeInTheDocument();
    expect(screen.getByText("README 第 1 行存在缺陷")).toBeInTheDocument();
    expect(screen.getByText("触发场景")).toBeInTheDocument();
    expect(screen.getByText("审查档位：high")).toBeInTheDocument();
  });

  it("没有发现时写「无发现」，正文给一句人话", () => {
    render(
      <ToolCardHost
        item={tool({
          name: "ReportFindings",
          input: { findings: [] },
          result: "No findings reported.",
          structured: { count: 0, findings: [] },
          doneAt: 1,
        })}
      />,
    );
    expect(screen.getByText("审查结论 · 无发现")).toBeInTheDocument();
    expect(screen.getByText("无发现")).toBeInTheDocument();
    expect(screen.getByText("这次审查没有发现需要报告的问题。")).toBeInTheDocument();
  });
});
