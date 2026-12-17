import { describe, expect, it } from "vitest";
import type { ToolItem } from "./model";
import {
  cronCreateOf,
  cronDeleteIdOf,
  cronListOf,
  findingsOf,
  findingsFromResultText,
  parseFindingsValue,
  monitorOf,
  sendMessageOf,
  taskStopOf,
  wakeOf,
  workflowOf,
  worktreeOf,
} from "./cliTools";

/**
 * 夹具全部是 claude 2.1.346 实测的 `tool_use_result` + 结果文案（隔离 HOME 下
 * `-p --input-format stream-json --output-format stream-json` 跑出来的真值）。
 */
function tool(over: Partial<ToolItem> = {}): ToolItem {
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

describe("wakeOf", () => {
  it("安排下一次（实测形状：scheduledFor / clampedDelaySeconds）", () => {
    const info = wakeOf(
      tool({
        input: { delaySeconds: 180, noop: true, prompt: "检查后台任务结论", reason: "等后台跑完" },
        result: "Next wakeup scheduled for 00:00:00 (in 191s).",
        structured: { scheduledFor: 1797177600000, clampedDelaySeconds: 180, wasClamped: false },
      }),
    );
    expect(info).toMatchObject({
      stop: false,
      noop: true,
      delaySeconds: 180,
      clampedDelaySeconds: 180,
      wasClamped: false,
      scheduledFor: 1797177600000,
      reason: "等后台跑完",
      prompt: "检查后台任务结论",
    });
  });

  it("stop=true（实测 structured: {scheduledFor: 0, stopped: true, cancelledWakeups: 0}）", () => {
    const info = wakeOf(
      tool({
        input: { stop: true },
        result: "Loop stopped — any dynamic loop in this session is ended; there was no pending wakeup to cancel.",
        structured: { scheduledFor: 0, clampedDelaySeconds: 0, wasClamped: false, stopped: true, cancelledWakeups: 0 },
      }),
    );
    expect(info).toMatchObject({ stop: true, cancelledWakeups: 0 });
    // scheduledFor: 0 不算「有下次唤醒」（0 是 stop 的占位值）。
    expect(info.scheduledFor).toBeUndefined();
  });

  it("没给结构化结果时也能读入参（还没回结果 / 老数据）", () => {
    const info = wakeOf(tool({ input: { delaySeconds: 120, reason: "r", prompt: "p" } }));
    expect(info).toMatchObject({ stop: false, delaySeconds: 120, reason: "r", prompt: "p" });
    expect(info.scheduledFor).toBeUndefined();
  });
});

describe("cronCreateOf / cronListOf / cronDeleteIdOf", () => {
  it("CronCreate 读结构化（id / humanSchedule / nextFireAt）", () => {
    const job = cronCreateOf(
      tool({
        name: "CronCreate",
        input: { cron: "7 * * * *", prompt: "检查构建状态", recurring: true },
        result: "Scheduled recurring job fcc85d07 (Every hour at :07). Next run: Dec 15 3:37am. Session-only (not written to disk, dies when Claude exits).",
        structured: {
          id: "fcc85d07",
          humanSchedule: "Every hour at :07",
          recurring: true,
          durable: false,
          nextFireAt: 1797276997378.1448,
          maxAgeMs: 2592000000,
        },
      }),
    );
    expect(job).toEqual({
      id: "fcc85d07",
      cron: "7 * * * *",
      humanSchedule: "Every hour at :07",
      prompt: "检查构建状态",
      recurring: true,
      durable: false,
      nextFireAt: 1797276997378.1448,
    });
  });

  it("CronCreate 一次性任务（实测 recurring: false / 无 maxAgeMs）", () => {
    const job = cronCreateOf(
      tool({
        name: "CronCreate",
        input: { cron: "57 8 16 12 *", recurring: false, durable: false, prompt: "一次性提醒" },
        result: "Scheduled one-shot task 2f0f4a8e (57 8 16 12 *). Next run: Dec 16 8:57am.",
        structured: { id: "2f0f4a8e", humanSchedule: "57 8 16 12 *", recurring: false, durable: false, nextFireAt: 1797382620000 },
      }),
    );
    expect(job).toMatchObject({ id: "2f0f4a8e", recurring: false, prompt: "一次性提醒" });
  });

  it("CronCreate 结构化缺失时从文案取 id", () => {
    const job = cronCreateOf(
      tool({
        name: "CronCreate",
        input: { cron: "7 * * * *", prompt: "x" },
        result: "Scheduled recurring job fcc85d07 (Every hour at :07). Next run: Dec 15 3:37am.",
      }),
    );
    expect(job?.id).toBe("fcc85d07");
  });

  it("CronList 读 structured.jobs", () => {
    const jobs = cronListOf(
      tool({
        name: "CronList",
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
              nextFireAt: 1797276997378.1448,
            },
          ],
        },
      }),
    );
    expect(jobs).toEqual([
      {
        id: "fcc85d07",
        cron: "7 * * * *",
        humanSchedule: "Every hour at :07",
        prompt: "检查构建状态",
        recurring: true,
        durable: false,
        nextFireAt: 1797276997378.1448,
      },
    ]);
  });

  // 结构化被裁时逐行解析 CLI 的排版：`<id> — <人话规则> (recurring) [session-only], next run …: <prompt>`。
  it("CronList 从文案逐行解析", () => {
    const jobs = cronListOf(
      tool({
        name: "CronList",
        result: "fcc85d07 — Every hour at :07 (recurring) [session-only], next run Dec 15 3:37am: 检查构建状态",
      }),
    );
    expect(jobs).toEqual([
      {
        id: "fcc85d07",
        cron: "",
        humanSchedule: "Every hour at :07",
        prompt: "检查构建状态",
        recurring: true,
        durable: false,
      },
    ]);
  });

  it("CronDelete 取 id（入参优先，文案兜底）", () => {
    expect(cronDeleteIdOf(tool({ name: "CronDelete", input: { id: "fcc85d07" }, result: "Cancelled job fcc85d07." }))).toBe("fcc85d07");
    expect(cronDeleteIdOf(tool({ name: "CronDelete", result: "Cancelled job fcc85d07." }))).toBe("fcc85d07");
  });
});

describe("monitorOf", () => {
  it("读描述 / 命令 / 超时 / 任务 id（结构化 taskId）", () => {
    const info = monitorOf(
      tool({
        name: "Monitor",
        input: { description: "测试监视", command: "for i in 1 2; do echo line-$i; done", timeout_ms: 5000 },
        result: "Monitor started (task bbyue6brv, expires in 5s unless the source ends first…)",
        structured: { taskId: "bbyue6brv", timeoutMs: 5000, persistent: false },
      }),
    );
    expect(info).toMatchObject({
      description: "测试监视",
      command: "for i in 1 2; do echo line-$i; done",
      timeoutMs: 5000,
      taskId: "bbyue6brv",
    });
  });

  it("WebSocket 模式读 ws.url", () => {
    const info = monitorOf(tool({ name: "Monitor", input: { description: "d", timeout_ms: 1000, ws: { url: "wss://x.test" } } }));
    expect(info.wsUrl).toBe("wss://x.test");
  });
});

describe("taskStopOf", () => {
  it("成功：结构化 message / task_id / task_type / command", () => {
    const info = taskStopOf(
      tool({
        name: "TaskStop",
        input: { task_id: "b6k4b54m7" },
        result: '{"message":"Successfully stopped task: b6k4b54m7 (sleep 30)","task_id":"b6k4b54m7","task_type":"local_bash","command":"sleep 30"}',
        structured: { message: "Successfully stopped task: b6k4b54m7 (sleep 30)", task_id: "b6k4b54m7", task_type: "local_bash", command: "sleep 30" },
      }),
    );
    expect(info).toMatchObject({
      taskId: "b6k4b54m7",
      taskType: "local_bash",
      command: "sleep 30",
      stopped: true,
    });
  });

  // 实测失败：structured 是一句字符串（`Error: No task found with ID: xxxx`），is_error: true，
  // 结果文本还包着 `<tool_use_error>`。两层壳都剥掉，只剩原因本身（卡片正文写的就是它）。
  it("失败：stopped=false，message 剥掉 Error: 与 <tool_use_error> 两层壳", () => {
    const info = taskStopOf(
      tool({
        name: "TaskStop",
        input: { task_id: "xxxx" },
        result: "<tool_use_error>No task found with ID: xxxx</tool_use_error>",
        structured: "Error: No task found with ID: xxxx",
        isError: true,
      }),
    );
    expect(info).toMatchObject({ taskId: "xxxx", stopped: false, message: "No task found with ID: xxxx" });
  });

  // 只拿结果文本（structured 是别的形状 / 老数据）：`<tool_use_error>` 包裹也要剥。
  it("失败（只有结果文本时）：<tool_use_error> 包裹被剥掉", () => {
    const info = taskStopOf(
      tool({
        name: "TaskStop",
        input: { task_id: "t1" },
        result: "<tool_use_error>Task t1 is not running (status: completed)</tool_use_error>",
        structured: "Error: Task t1 is not running (status: completed)",
        isError: true,
      }),
    );
    expect(info.message).toBe("Task t1 is not running (status: completed)");
  });

  it("task_type 翻成人话（local_bash → 后台命令），认不出的原样留着", () => {
    const t = (zh: string) => zh;
    const bash = taskStopOf(
      tool({
        name: "TaskStop",
        input: { task_id: "t1" },
        result: "{}",
        structured: { task_id: "t1", task_type: "local_bash", command: "sleep 30" },
      }),
      t,
    );
    expect(bash.taskTypeLabel).toBe("后台命令");
    const unknown = taskStopOf(
      tool({ name: "TaskStop", input: { task_id: "t1" }, result: "{}", structured: { task_type: "future_kind" } }),
      t,
    );
    expect(unknown.taskTypeLabel).toBe("future_kind");
  });

  it("shell_id 是 task_id 的旧名，也认", () => {
    expect(taskStopOf(tool({ name: "TaskStop", input: { shell_id: "old1" } })).taskId).toBe("old1");
  });
});

describe("workflowOf", () => {
  it("读结构化（workflowName / summary / taskId / runId / scriptPath）与入参脚本", () => {
    const script = "export const meta = { name: 'probe-wf', description: '演示' };";
    const info = workflowOf(
      tool({
        name: "Workflow",
        input: { script },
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
      }),
    );
    expect(info).toMatchObject({
      workflowName: "probe-wf",
      summary: "演示",
      taskId: "w5texn23r",
      runId: "wf_dcd5b3c6-51f",
      scriptPath: "/tmp/x/wf.js",
      script,
    });
    expect(info.resumed).toBe(false);
  });

  it("结构化缺失时从结果文案取 taskId / summary / scriptPath", () => {
    const info = workflowOf(
      tool({
        name: "Workflow",
        input: {},
        result: "Workflow launched in background. Task ID: w5texn23r\nSummary: 演示\nTranscript dir: /tmp/x\nScript file: /tmp/x/wf.js",
      }),
    );
    expect(info).toMatchObject({ taskId: "w5texn23r", summary: "演示", scriptPath: "/tmp/x/wf.js" });
  });
});

describe("sendMessageOf", () => {
  it("恢复已有子代理（resumed）", () => {
    const info = sendMessageOf(
      tool({
        name: "SendMessage",
        input: { to: "a543aa5859b5cbc4c", summary: "继续审查", message: "第一行\n第二行" },
        result: '{"success":true,"message":"Resuming agent a543aa5","resumedAgentId":"a543aa5859b5cbc4c","pin":{"id":"a543aa5859b5cbc4c","name":"a543aa5859b5cbc4c","ref":"84f8a7"}}',
        structured: {
          success: true,
          message: "Resuming agent a543aa5",
          resumedAgentId: "a543aa5859b5cbc4c",
          revivedAgentId: "a543aa5859b5cbc4c",
          pin: { id: "a543aa5859b5cbc4c", name: "a543aa5859b5cbc4c", ref: "84f8a7" },
        },
      }),
    );
    expect(info).toMatchObject({
      to: "a543aa5859b5cbc4c",
      summary: "继续审查",
      body: "第一行\n第二行",
      outcome: "resumed",
      ref: "84f8a7",
      detail: "Resuming agent a543aa5",
    });
  });

  it("排队投递（queued）", () => {
    const info = sendMessageOf(
      tool({
        name: "SendMessage",
        input: { to: "a2a1fb2592622c8a4", message: "催一下" },
        result: '{"success":true,"message":"Message queued for delivery…"}',
        structured: {
          success: true,
          message: "Message queued for delivery to a2a1fb2592622c8a4 at its next tool round.",
          queuedForAgent: true,
          pin: { id: "a2a1fb2592622c8a4", name: "a2a1fb2592622c8a4", ref: "4a124b" },
        },
      }),
    );
    expect(info.outcome).toBe("queued");
  });

  // 实测失败：`is_error` 仍是 null（false），但 structured.success === false。
  it("失败：structured.success=false、is_error 未置位也判失败", () => {
    const info = sendMessageOf(
      tool({
        name: "SendMessage",
        input: { to: "main", message: "进展" },
        result: '[{"type":"text","text":"{\\"success\\":false,\\"message\\":\\"You are the main conversation — \\\\\\"main\\\\\\" addresses you. Send to a named agent instead.\\"}"}]',
        structured: {
          success: false,
          message: 'You are the main conversation — "main" addresses you. Send to a named agent instead.',
        },
      }),
    );
    expect(info.outcome).toBe("failed");
    expect(info.detail).toContain("main");
  });

  it("还没有结果时是 pending", () => {
    expect(sendMessageOf(tool({ name: "SendMessage", input: { to: "x", message: "m" } })).outcome).toBe("pending");
  });
});

describe("worktreeOf", () => {
  it("EnterWorktree：读 worktreePath / branch", () => {
    const info = worktreeOf(
      tool({
        name: "EnterWorktree",
        input: { name: "probe-wt-1" },
        result: "Created worktree at “/tmp/probe-tools/.claude/worktrees/probe-wt-1” on branch “worktree-probe-wt-1”.",
        structured: {
          worktreePath: "/tmp/probe-tools/.claude/worktrees/probe-wt-1",
          worktreeBranch: "worktree-probe-wt-1",
          message: "Created worktree at “/tmp/probe-tools/.claude/worktrees/probe-wt-1” …",
        },
      }),
    );
    expect(info).toMatchObject({
      action: "enter",
      name: "probe-wt-1",
      worktreePath: "/tmp/probe-tools/.claude/worktrees/probe-wt-1",
      branch: "worktree-probe-wt-1",
    });
  });

  it("ExitWorktree：读 restoredCwd", () => {
    const info = worktreeOf(
      tool({
        name: "ExitWorktree",
        input: { action: "keep" },
        result: "Exited worktree. Your work is preserved at “/tmp/probe-tools/.claude/worktrees/probe-wt-2” …",
        structured: {
          action: "keep",
          originalCwd: "/tmp/probe-tools",
          worktreePath: "/tmp/probe-tools/.claude/worktrees/probe-wt-2",
          worktreeBranch: "worktree-probe-wt-2",
          restoredCwd: "/tmp/probe-tools",
          originalCwdMissing: false,
        },
      }),
    );
    expect(info).toMatchObject({
      action: "exit",
      worktreePath: "/tmp/probe-tools/.claude/worktrees/probe-wt-2",
      branch: "worktree-probe-wt-2",
      restoredCwd: "/tmp/probe-tools",
    });
  });
});

describe("findingsOf", () => {
  it("结构化 findings 优先（count / level / 各字段）", () => {
    const out = findingsOf(
      tool({
        name: "ReportFindings",
        input: {
          level: "medium",
          findings: [{ file: "README.md", line: 1, summary: "s", failure_scenario: "f", category: "c" }],
        },
        result: "1 finding reported.",
        structured: {
          count: 1,
          level: "high",
          findings: [
            {
              file: "README.md",
              line: 1,
              summary: "一条缺陷说明",
              short_summary: "缺陷标签",
              failure_scenario: "输入X得到Y",
              category: "correctness",
              severity: "important",
              verdict: "CONFIRMED",
              outcome: "fixed",
            },
          ],
        },
      }),
    );
    expect(out).toEqual({
      level: "high",
      count: 1,
      findings: [
        {
          file: "README.md",
          line: 1,
          summary: "一条缺陷说明",
          shortSummary: "缺陷标签",
          failureScenario: "输入X得到Y",
          category: "correctness",
          severity: "important",
          verdict: "CONFIRMED",
          outcome: "fixed",
        },
      ],
    });
  });

  // 结构化被裁（老转录）时从入参读 findings：那是模型自己填的那份，字段更全。
  it("结构化缺失时退回入参的 findings / level", () => {
    const out = findingsOf(
      tool({
        name: "ReportFindings",
        input: { level: "low", findings: [{ file: "a.ts", line: 3, summary: "s", failure_scenario: "f" }] },
        result: "1 finding reported.",
      }),
    );
    expect(out).toMatchObject({ level: "low", count: 1, findings: [{ file: "a.ts", line: 3, summary: "s" }] });
  });

  it("空 findings（没查出来）给 count 0", () => {
    const out = findingsOf(tool({ name: "ReportFindings", input: { findings: [] }, result: "No findings reported.", structured: { count: 0, findings: [] } }));
    expect(out.findings).toEqual([]);
    expect(out.count).toBe(0);
  });

  // 不认识的枚举值不硬塞到类型里（卡片据 `undefined` 就不画那枚胶囊）。
  it("认不出的 severity / verdict / outcome 丢掉那一项，其余照留", () => {
    const out = findingsOf(
      tool({
        name: "ReportFindings",
        input: { findings: [{ file: "a.ts", summary: "s", failure_scenario: "f", severity: "blocker", verdict: "MAYBE" }] },
        structured: { findings: [{ file: "a.ts", summary: "s", failure_scenario: "f", severity: "blocker", verdict: "MAYBE" }] },
      }),
    );
    expect(out.findings[0]?.severity).toBeUndefined();
    expect(out.findings[0]?.verdict).toBeUndefined();
  });
});

describe("findingsFromResultText / parseFindingsValue", () => {
  const payload = [
    {
      file: "frontend/src/a.tsx",
      line: 192,
      summary: "点击行会打开错文件的 diff",
      failure_scenario: "列表过滤后下标错位 → 打开别的文件",
      severity: "important",
    },
    {
      file: "backend/internal/b.go",
      line: 70,
      summary: "二进制改动被漏掉",
      failure_scenario: "覆盖 assets/model.bin → 不报告改动",
      severity: "pre_existing",
    },
  ];

  it("裸 JSON 数组与对象形态都能认出 findings", () => {
    const arr = parseFindingsValue(payload);
    expect(arr?.findings).toHaveLength(2);
    expect(arr?.count).toBe(2);
    expect(arr?.findings[0]).toMatchObject({ file: "frontend/src/a.tsx", line: 192, severity: "important" });
    const wrapped = parseFindingsValue({ level: "high", findings: payload });
    expect(wrapped?.level).toBe("high");
    expect(wrapped?.findings).toHaveLength(2);
  });

  it("普通 JSON 数组 / 缺必填字段的不当成 findings", () => {
    expect(parseFindingsValue([{ file: "a.ts" }])).toBeUndefined();
    expect(parseFindingsValue([1, 2, 3])).toBeUndefined();
    expect(parseFindingsValue([{ summary: "只有摘要" }])).toBeUndefined();
    expect(parseFindingsValue({ foo: "bar" })).toBeUndefined();
    expect(parseFindingsValue([])).toBeUndefined();
  });

  it("接受裸 JSON、```json 围栏与 Skill 结果的 Result: 包装", () => {
    const raw = JSON.stringify(payload);
    expect(findingsFromResultText(raw)?.findings).toHaveLength(2);
    expect(findingsFromResultText("```json\n" + raw + "\n```")?.findings).toHaveLength(2);
    expect(
      findingsFromResultText(`Skill "code-review" completed (forked execution).\n\nResult:\n${raw}`)?.findings,
    ).toHaveLength(2);
    // 普通文本 / 非 findings JSON 不认。
    expect(findingsFromResultText("审查完成，共 2 条")).toBeUndefined();
    expect(findingsFromResultText("Result:\n{\"a\":1}")).toBeUndefined();
  });
});
