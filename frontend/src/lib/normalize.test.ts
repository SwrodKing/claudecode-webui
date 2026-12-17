import { describe, expect, it, beforeEach } from "vitest";
import {
  applyCLI,
  attachTurnUsage,
  turnsFromTranscript,
  appendUser,
  appendPromptEcho,
  __resetIds,
  commandsChanged,
  imagesOfContent,
  isInterruptMarker,
  interjectedPromptRows,
  mergeReplayed,
  isLocalCommandEcho,
  isImageAnnotation,
  isTaskNotification,
  settleSubagents,
  subagentFromResult,
  prependSystem,
  stripAnsi,
  subagentFrame,
  carryTurnUsage,
  stampTurnUsage,
  textOfContent,
} from "./normalize";

import type { Item } from "./model";
import { goalLabel, wakeLabel } from "./model";
import { turnSpans } from "./process";
import { itemsFromTranscript } from "./transcript";
import { usageFromTranscript } from "./usage";
import { subagentsOnly } from "./backgroundTasks";

function assistantText(text: string) {
  return { type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } };
}

function delta(text: string) {
  return { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } };
}

describe("normalize", () => {
  beforeEach(() => __resetIds());

  it("流式增量累积到一个 streaming 气泡里", () => {
    let items: Item[] = [];
    items = applyCLI(items, delta("中继"));
    items = applyCLI(items, delta("测试"));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "assistant", text: "中继测试", streaming: true });
  });

  // 这是最容易踩的坑：--include-partial-messages 会先给逐字增量，再给一次完整消息。
  // 若两套都追加，UI 上每句话出现两遍。
  it("完整 assistant 消息替换流式气泡而不是追加", () => {
    let items: Item[] = [];
    items = applyCLI(items, delta("中继"));
    items = applyCLI(items, delta("测试"));
    items = applyCLI(items, assistantText("中继测试通过。"));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "assistant", text: "中继测试通过。", streaming: false });
  });

  it("没有流式前置时，完整消息直接入列", () => {
    const items = applyCLI([], assistantText("你好"));
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe("assistant");
  });

  it("tool_use 生成工具卡片，tool_result 按 id 回填", () => {
    let items: Item[] = [];
    items = applyCLI(items, {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "echo hi" } }],
      },
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "tool", toolUseId: "tu1", name: "Bash" });
    expect((items[0] as Extract<Item, { kind: "tool" }>).result).toBeUndefined();

    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tu1", content: "hi", is_error: false }],
      },
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "tool", result: "hi", isError: false });
  });

  it("tool_result 携带结构化补丁时保留 structured", () => {
    let items: Item[] = applyCLI([], {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "e1", name: "Edit", input: {} }] },
    });
    const patch = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] }];
    items = applyCLI(items, {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "e1", content: "ok" }] },
      tool_use_result: { structuredPatch: patch },
    });
    expect((items[0] as Extract<Item, { kind: "tool" }>).structured).toEqual({ structuredPatch: patch });
  });

  // 同一 tool_use_id 重复到达（重连回放 / CLI 重试）不应生成两张卡片，
  // 否则 tool_result 会被回填到两张卡上，UI 出现「两张都完成」的假象。
  it("重复的 tool_use_id 只生成一张卡片", () => {
    const msg = {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "dup", name: "Bash", input: { command: "ls" } }] },
    };
    let items: Item[] = applyCLI([], msg);
    items = applyCLI(items, msg);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "tool", toolUseId: "dup" });
  });

  it("thinking 块独立成项", () => {
    const items = applyCLI([], {
      type: "assistant",
      message: { content: [{ type: "thinking", thinking: "先想想" }] },
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "thinking", text: "先想想" });
  });

  // 上游在工具调用之间常发一个纯空白的 thinking 块（实测一次会话里 57 条 `" "`）：
  // 渲染出来是一行「思考过程 · 1 字」，点开只有个空格。
  it("纯空白的 thinking 块直接丢掉", () => {
    const items = applyCLI([], {
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: " " },
          { type: "thinking", thinking: "\n  \t" },
          { type: "thinking", thinking: "" },
          { type: "text", text: "真正的回答" },
        ],
      },
    });
    expect(items.map((i) => i.kind)).toEqual(["assistant"]);
  });

  // 上游中继（Anthropic 兼容代理）会把同一段内容重放多份：实测一次 /doctor 回复里
  // 一个 message 的 thinking 与 text 各被复制了三份，界面与导出就出现「同一段回答三遍」。
  // 同一条消息内「紧邻且逐字相同」的同类块只保留一份。
  it("同一消息里被重放的 thinking/text 块只渲染一次", () => {
    const items = applyCLI([], {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "我先跑只读检查" },
          { type: "thinking", thinking: "我先跑只读检查" },
          { type: "thinking", thinking: "我先跑只读检查" },
          { type: "text", text: "I'll run the doctor checks." },
          { type: "text", text: "I'll run the doctor checks." },
          { type: "text", text: "I'll run the doctor checks." },
        ],
      },
    });
    expect(items.map((i) => i.kind)).toEqual(["thinking", "assistant"]);
    expect(items[1]).toMatchObject({ text: "I'll run the doctor checks." });
  });

  it("相邻但内容不同、或中间隔着工具的块仍然各自成段", () => {
    const items = applyCLI([], {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "先看文件" },
          { type: "text", text: "再跑测试" },
          { type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } },
          { type: "text", text: "再跑测试" },
        ],
      },
    });
    expect(items.map((i) => i.kind)).toEqual(["assistant", "assistant", "tool", "assistant"]);
  });

  // tok/s 用**本回合**的 Σ输出 ÷ Σ生成耗时（turnGenMs/turnGenTokens）：result 的整轮
  // 累计里没有生成耗时，必须从流式阶段那份快照借过来，否则实时回合的回答下面永远少
  // 一段「· N tok/s」。
  it("result 的用量会带上流式阶段量到的本回合生成速度", () => {
    let items = applyCLI([], {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "答案" }] },
    });
    items = applyCLI(
      items,
      {
        type: "result",
        subtype: "success",
        duration_ms: 4000,
        usage: { input_tokens: 10, output_tokens: 900 },
      },
      Date.now(),
      { contextTokens: 1000, turnGenMs: 5000, turnGenTokens: 1000 },
    );
    const answer = items.find((i) => i.kind === "assistant") as { turn?: { usage?: Record<string, number> } };
    expect(answer.turn?.usage).toMatchObject({ turnGenMs: 5000, turnGenTokens: 1000, outputTokens: 900 });
  });

  // 本回合一次都没量到（中转不发增量帧、或整段合并下发）时退回最近一次真量到的请求：
  // 那是测出来的数，只是不含这一轮的其它请求。
  it("本回合没量到生成耗时的时候退回最近一次请求的速度", () => {
    let items = applyCLI([], {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "答案" }] },
    });
    items = applyCLI(
      items,
      { type: "result", subtype: "success", duration_ms: 4000, usage: { input_tokens: 10, output_tokens: 900 } },
      Date.now(),
      { contextTokens: 1000, genMs: 2000, genTokens: 400 },
    );
    const answer = items.find((i) => i.kind === "assistant") as { turn?: { usage?: Record<string, number> } };
    expect(answer.turn?.usage).toMatchObject({ genMs: 2000, genTokens: 400 });
  });

  // 「本轮花了多少」挂在回答那一行最顺手：result 来时把用量回填到该回合
  // **最后一条**已完成的 assistant 上，中间过渡正文不挂，免得同一个回合到处是耗时。
  it("result 把本轮用量回填到最后一条回答上", () => {
    let items = applyCLI([], {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "先看代码" },
          { type: "tool_use", id: "tu1", name: "Read", input: {} },
          { type: "text", text: "结论如下" },
        ],
      },
    });
    items = applyCLI(items, {
      type: "result",
      subtype: "success",
      duration_ms: 5000,
      duration_api_ms: 4900,
      usage: { input_tokens: 10, output_tokens: 900, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    });

    const answers = items.filter((i) => i.kind === "assistant");
    expect(answers[0]).toMatchObject({ text: "先看代码" });
    expect((answers[0] as { turn?: unknown }).turn).toBeUndefined();
    expect((answers[1] as { turn?: unknown }).turn).toMatchObject({
      durationMs: 5000,
      usage: { outputTokens: 900, apiMs: 4900 },
    });
    // result 条自身仍保留 duration_ms：转录回放与底部统计都靠它。
    expect(items[items.length - 1]).toMatchObject({ kind: "result", durationMs: 5000 });
  });

  // 纯工具回合没有可挂的正文时，不能一路往前扫到**上一回合**的答案上：
  // 否则第一个答案会显示成第二次提问的耗时。
  it("纯工具回合不会改写上一回合的耗时", () => {
    let items = applyCLI([], {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "第一回合的答案" }] },
    });
    items = applyCLI(items, { type: "result", subtype: "success", duration_ms: 1000 });
    items = applyCLI(items, { type: "user", message: { role: "user", content: "再跑个工具" } });
    items = applyCLI(items, {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", id: "tu9", name: "Bash", input: {} }] },
    });
    items = applyCLI(items, { type: "result", subtype: "success", duration_ms: 9000 });

    const answers = items.filter((i) => i.kind === "assistant");
    expect(answers).toHaveLength(1);
    expect((answers[0] as { turn?: unknown }).turn).toMatchObject({ durationMs: 1000 });
    expect(items[items.length - 1]).toMatchObject({ kind: "result", durationMs: 9000 });
  });

  it("纯工具回合没有回答可挂时不影响 result", () => {
    let items = applyCLI([], {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: {} }] },
    });
    items = applyCLI(items, { type: "result", subtype: "success", duration_ms: 800 });
    expect(items.map((i) => i.kind)).toEqual(["tool", "result"]);
    expect(items[1]).toMatchObject({ kind: "result", durationMs: 800 });
  });

  it("result 记录成本、耗时与被拒工具数", () => {
    const items = applyCLI([], {
      type: "result",
      subtype: "success",
      total_cost_usd: 0.0123,
      duration_ms: 1500,
      permission_denials: [{ tool_name: "Bash" }],
    });
    expect(items[0]).toMatchObject({ kind: "result", costUsd: 0.0123, durationMs: 1500 });
    expect((items[0] as Extract<Item, { kind: "result" }>).denials).toHaveLength(1);
  });

  it("system/init 不进消息流，hooks 输出进且清洗 ANSI", () => {
    let items = applyCLI([], { type: "system", subtype: "init", model: "x" });
    expect(items).toHaveLength(0);

    items = applyCLI(items, { type: "system", content: "\u001b[31mhook 输出\u001b[0m" });
    expect(items).toHaveLength(1);
    expect((items[0] as Extract<Item, { kind: "system" }>).text).toBe("hook 输出");
  });

  it("本地已插入的用户消息不会被回显重复", () => {
    let items = appendUser([], "你好");
    items = applyCLI(items, { type: "user", message: { role: "user", content: "你好" } });
    expect(items).toHaveLength(1);
  });

  it("未知消息类型被忽略而不是抛错", () => {
    const items = applyCLI([], { type: "some_future_event", payload: 1 });
    expect(items).toEqual([]);
  });

  // 纯工具回合（正文还没落地就先发了 tool_use）不能留一个永远转圈的气泡。
  // 现在收尾时按内容块顺序重建：已收到的流式文字补回原位、streaming 置 false。
  it("纯工具回合不会留下悬着的流式气泡", () => {
    let items: Item[] = applyCLI([], delta("先读文件"));
    items = applyCLI(items, {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "t", name: "Read", input: {} }] },
    });
    expect(items.filter((i) => i.kind === "assistant" && i.streaming)).toHaveLength(0);
    expect(items.map((i) => i.kind)).toEqual(["assistant", "tool"]);
  });
});

describe("textOfContent", () => {
  it("支持字符串、内容块数组与空值", () => {
    expect(textOfContent("hi")).toBe("hi");
    expect(textOfContent([{ type: "text", text: "a" }, { type: "text", text: "b" }])).toBe("a\nb");
    expect(textOfContent(undefined)).toBe("");
  });
});

describe("stripAnsi", () => {
  it("去掉颜色转义", () => {
    expect(stripAnsi("\u001b[32mok\u001b[0m")).toBe("ok");
  });
});

describe("附件回显去重", () => {
  it("文件/图片用户消息回显不重复追加本地气泡", () => {
    let items: Item[] = [];
    items = appendUser(items, "看看这张图\n附件：a.png");
    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "看看这张图" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } },
        ],
      },
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "user", text: "看看这张图\n附件：a.png" });
  });

  it("只发了一张图（没有正文）时回显也不重复", () => {
    const images = [{ name: "shot.png", mediaType: "image/png", data: "AA" }];
    let items = appendUser([], "", images);
    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA" } }],
      },
    });
    expect(items).toHaveLength(1);
    expect((items[0] as Extract<Item, { kind: "user" }>).images?.[0].name).toBe("shot.png");
  });

  it("仅文本文件、无提示词时也不重复", () => {
    let items: Item[] = appendUser([], "附件：a.txt");
    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text", text: '<file name="a.txt">\nhi\n</file>' }],
      },
    });
    expect(items).toHaveLength(1);
  });

  it("文本文件回显（多个 text block）同样不重复", () => {
    let items: Item[] = appendUser([], "读一下\n附件：a.txt");
    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "读一下" },
          { type: "text", text: '<file name="a.txt">\nhi\n</file>' },
        ],
      },
    });
    expect(items).toHaveLength(1);
  });

  // 新形态：文本附件不再内联内容，消息里只有一条路径指令（见 protocol.fileHandleText）。
  // 回放必须把它认成「附件：名字」，否则那整段指令文字会当成用户说的话铺在气泡里。
  it("路径引用的附件也能从气泡里认回名字", () => {
    const handle =
      '[File "a.txt" (12 bytes): a verbatim read-only copy is saved at ' +
      '"/data/attachments/files/ab/abc/a.txt". Read that path with your file tools ' +
      'when its contents are needed; copy it to a writable location before modifying it. ' +
      'Do not claim to have inspected it before reading.]';
    let items: Item[] = appendUser([], "读一下\n附件：a.txt");
    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "读一下" },
          { type: "text", text: handle },
        ],
      },
    });
    expect(items).toHaveLength(1);
  });

  // 图片的旁注（`protocol.imageHandleText`）只是告诉模型磁盘副本在哪；
  // 图片本身已经内联在消息里，回放时这段必须整段忽略——显示了就是给用户看
  // 一段莫名其妙的英文，还会多出一行重复的「附件：a.png」。
  it("图片的路径旁注不进气泡文字，也不变成「附件：」", () => {
    const note =
      '[Original file for the image above: "a.png" (image/png), a verbatim read-only ' +
      'copy saved at "/data/files/ab/a.png". You can already see the image itself; ' +
      'do not read it again to view it. Use that path when you need to modify it.]';
    let items: Item[] = [];
    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "看看这张图" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
          { type: "text", text: note },
        ],
      },
    });
    expect(items).toHaveLength(1);
    const user = items[0] as Extract<Item, { kind: "user" }>;
    // 正文只有用户敲的那句，没有旁注、也没有「附件：」。
    expect(user.text).toBe("看看这张图");
    expect(user.text).not.toContain("Original file");
    expect(user.text).not.toContain("附件：");
    // 图仍然在气泡里。
    expect(user.images?.[0]?.name).toBe("image-1.png");
  });

  it("路径引用里的转义引号能还原成真名字", () => {
    const handle =
      '[File "a\\"b.txt" (3 bytes): a verbatim read-only copy is saved at "/x".]';
    let items: Item[] = [];
    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text", text: handle }],
      },
    });
    // 只有附件、没有正文：气泡里写「附件：a"b.txt」。
    expect(items).toHaveLength(1);
    expect((items[0] as Extract<Item, { kind: "user" }>).text).toBe('附件：a"b.txt');
  });
});

describe("applyCLI timestamp", () => {
  it("回放转录时可保留原始时间", () => {
    const items = applyCLI([], { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } }, 123456);
    expect(items[0]?.ts).toBe(123456);
  });
});

// CLI 把本地斜杠命令（/model、/clear）的输入与输出也当成 user 消息写进会话流。
// 界面里它们会变成用户气泡，看起来像用户自己说了句 "Set model to ..."。
describe("本地命令回显", () => {
  beforeEach(() => __resetIds());

  const userText = (text: string) => ({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });

  it("整条丢弃 /model 的 stdout", () => {
    const items = applyCLI([], userText("<local-command-stdout>Set model to `cn:glm-5.3-flash`</local-command-stdout>"));
    expect(items).toHaveLength(0);
  });

  it("整条丢弃斜杠命令包装（command-name / message / args）", () => {
    const wrapped = "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>";
    expect(isLocalCommandEcho(wrapped)).toBe(true);
    expect(applyCLI([], userText(wrapped))).toHaveLength(0);
  });

  it("字符串形态的 content 同样过滤", () => {
    const items = applyCLI([], { type: "user", message: { role: "user", content: "<local-command-stderr>boom</local-command-stderr>" } });
    expect(items).toHaveLength(0);
  });

  it("用户正文里提到标签时不能误删", () => {
    const text = "帮我看下 <local-command-stdout> 这个标签是谁写的";
    expect(isLocalCommandEcho(text)).toBe(false);
    const items = applyCLI([], userText(text));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "user", text });
  });

  it("标签后面还有自己的话时保留", () => {
    const text = "<command-name>/model</command-name>\n这条是我想问的";
    expect(isLocalCommandEcho(text)).toBe(false);
    expect(applyCLI([], userText(text))).toHaveLength(1);
  });

  it("`assistant` 通道的本地命令回执也丢弃（`/goal` 的 `Goal set:` 就是它）", () => {
    // 回归（实测截图）：实时流里 CLI 把 `/goal` 的结果包成一条 assistant 帧
    // （`model: "<synthetic>"` + `local_command_source`），`applyAssistant` 不认识它，
    // 界面上就多出一条模型"说的" `Goal set: 找1篇新闻`——**刷新后消失**（转录里它是
    // `system/local_command`，被下面的分支丢掉）。
    const line = {
      type: "assistant",
      local_command_source: "<local-command-stdout>Goal set: 找1篇新闻</local-command-stdout>",
      message: {
        role: "assistant",
        model: "<synthetic>",
        content: [{ type: "text", text: "Goal set: 找1篇新闻" }],
      },
    };
    expect(applyCLI([], line as never)).toEqual([]);
  });

  it("普通 assistant 帧带别的 local_command_source 也按回显处理", () => {
    // `/model` / `/clear` 同理：回执都不该当成模型正文。
    const line = {
      type: "assistant",
      local_command_source: "<local-command-stdout>Set model to `x`</local-command-stdout>",
      message: { role: "assistant", content: [{ type: "text", text: "Set model to `x`" }] },
    };
    expect(applyCLI([], line as never)).toEqual([]);
  });

  // 回归（用户截图）：中断 → 重启进程 → 再发一条消息之后，刷新界面会冒出一句
  // `No response requested.`。它是 CLI 写的合成 assistant 行（`model: "<synthetic>"`、
  // usage 全 0），**从不下发实时流**，所以「刷新前没有、刷新后有」。
  it("CLI 的合成回答 `No response requested.` 不进消息流", () => {
    const line = {
      type: "assistant",
      message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "No response requested." }] },
    };
    expect(applyCLI([], line as never)).toEqual([]);
  });

  it("真正的回答恰好是这句话时照常显示", () => {
    // 用户问「你刚才说了什么」时就可能这样：判据必须带 `model: "<synthetic>"`。
    const line = {
      type: "assistant",
      message: { role: "assistant", model: "claude-sonnet-4", content: [{ type: "text", text: "No response requested." }] },
    };
    expect(applyCLI([], line as never)).toHaveLength(1);
  });

  it("合成的报错消息（API Error）不能被当成空回答吞掉", () => {
    const line = {
      type: "assistant",
      isApiErrorMessage: true,
      message: {
        role: "assistant",
        model: "<synthetic>",
        content: [{ type: "text", text: "API Error: 429 rate limit" }],
      },
    };
    expect(applyCLI([], line as never)).toHaveLength(1);
  });

  it("system 通道的命令回显也丢弃", () => {
    const items = applyCLI([], { type: "system", subtype: "local_command", content: "<local-command-stdout>Set model to `x`</local-command-stdout>" });
    expect(items).toHaveLength(0);
  });

  it("普通文本不命中", () => {
    for (const text of ["", "hello", "<div>hi</div>", "Set model to `x`"]) {
      expect(isLocalCommandEcho(text)).toBe(false);
    }
  });
});

describe("result 的用量", () => {
  it("把 result 的窗口 / 耗时 / 输出挂到 Item 上，供回放时显示", () => {
    const items = applyCLI([], {
      type: "result",
      subtype: "success",
      duration_ms: 341,
      duration_api_ms: 22,
      usage: { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 9000, output_tokens: 7 },
      modelUsage: { "claude-sonnet-4-5": { contextWindow: 200000 } },
    });
    const last = items[items.length - 1];
    expect(last.kind).toBe("result");
    if (last.kind !== "result") return;
    // result.usage 是整轮累计，不是任何一次请求的上下文：这里只能挂整轮这一层成立的数。
    expect(last.usage?.contextTokens).toBe(0);
    expect(last.usage?.outputTokens).toBe(7);
    expect(last.usage?.contextWindow).toBe(200000);
    expect(last.usage?.apiMs).toBe(22);
  });
});

describe("内容块保真", () => {
  beforeEach(() => __resetIds());

  it("同一条消息里的多个 text 块都保留", () => {
    const items = applyCLI([], {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "先看文件" },
          { type: "tool_use", id: "tu1", name: "Read", input: { file_path: "a.ts" } },
          { type: "text", text: "读完了，结论如下" },
        ],
      },
    });
    expect(items.map((i) => i.kind)).toEqual(["assistant", "tool", "assistant"]);
    expect(items[2]).toMatchObject({ text: "读完了，结论如下" });
  });

  it("thinking 按内容块顺序排在正文之前", () => {
    const items = applyCLI([], {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "先想想" },
          { type: "text", text: "答案" },
        ],
      },
    });
    expect(items.map((i) => i.kind)).toEqual(["thinking", "assistant"]);
  });

  it("流式气泡收尾时仍按块顺序重建", () => {
    let items: Item[] = [];
    items = applyCLI(items, delta("答"));
    items = applyCLI(items, {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "想" },
          { type: "text", text: "答案" },
        ],
      },
    });
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.kind)).toEqual(["thinking", "assistant"]);
    expect(items[1]).toMatchObject({ text: "答案", streaming: false });
  });

  it("只有流式增量、没有正文块时补回原位置", () => {
    let items: Item[] = [];
    items = applyCLI(items, delta("半句"));
    items = applyCLI(items, {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
    });
    expect(items.map((i) => i.kind)).toEqual(["assistant", "tool"]);
    expect(items[0]).toMatchObject({ text: "半句", streaming: false });
  });
});

describe("result 失败原因", () => {
  beforeEach(() => __resetIds());

  it("出错回合带出 CLI 给的 result 文本", () => {
    const items = applyCLI([], {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      result: "API Error: 400 bad request",
      duration_ms: 1200,
    });
    expect(items[0]).toMatchObject({
      kind: "result",
      isError: true,
      text: "API Error: 400 bad request",
      subtype: "error_during_execution",
    });
  });

  it("成功回合不重复展示 result 文本", () => {
    const items = applyCLI([], { type: "result", subtype: "success", is_error: false, result: "答案" });
    expect((items[0] as Extract<Item, { kind: "result" }>).text).toBeUndefined();
  });
});

describe("compact_boundary", () => {
  beforeEach(() => __resetIds());

  it("上下文压缩留下一条系统提示", () => {
    const items = applyCLI([], {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "auto", pre_tokens: 200000 },
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "system", subtype: "compact_boundary" });
    const text = (items[0] as Extract<Item, { kind: "system" }>).text;
    expect(text).toContain("上下文已自动压缩");
    expect(text).toContain("200K");
  });

  // 转录里落盘的是 camelCase（`compactMetadata` / `preTokens`），实时帧才是 snake_case。
  // 只认一个的话，这条提示在「实时看得见、重开对话后消失」之间来回切。
  it("转录里的 camelCase 元数据同样认（重开对话后提示还在）", () => {
    const items = applyCLI([], {
      type: "system",
      subtype: "compact_boundary",
      content: "Conversation compacted",
      compactMetadata: { trigger: "manual", preTokens: 368934, postTokens: 9254 },
    });
    expect(items).toHaveLength(1);
    const text = (items[0] as Extract<Item, { kind: "system" }>).text;
    expect(text).toContain("上下文已手动压缩");
    expect(text).toContain("368.9K");
  });
});

describe("tool_result 里的图片", () => {
  it("base64 不再当正文，改占位符", () => {
    const content = [{ type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(4000) } }];
    const text = textOfContent(content);
    expect(text).toBe("[图片 image/png，约 3 KB]");
    expect(text).not.toContain("AAAA");
  });

  it("图片挂到工具卡片上", () => {
    let items: Item[] = applyCLI([], {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Read", input: {} }] },
    });
    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu1",
            content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }],
          },
        ],
      },
    });
    const tool = items[0] as Extract<Item, { kind: "tool" }>;
    expect(tool.images).toHaveLength(1);
    expect(tool.images?.[0].mediaType).toBe("image/png");
    expect(tool.result).toContain("[图片 image/png");
  });

  it("非图片媒体类型不渲染", () => {
    expect(
      imagesOfContent([{ type: "image", source: { type: "base64", media_type: "image/svg+xml", data: "AA" } }]),
    ).toHaveLength(0);
  });

  // 与用户气泡同一个坑：回放时 `data` 是空串，只认 data 的话所有工具卡片里的图
  // 在刷新之后都会消失（实时流里看得见、刷新就没了）。
  it("外置的工具结果图片（data 为空 + ccweb_sha256）仍然认出来", () => {
    const ref = "b".repeat(64);
    const images = imagesOfContent([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "", ccweb_sha256: ref } },
    ]);
    expect(images).toHaveLength(1);
    expect(images[0].ref).toBe(ref);
    expect(images[0].data).toBe("");
  });
});

describe("附件回放", () => {
  beforeEach(() => __resetIds());

  it("文本文件附件不再把全文当用户消息", () => {
    const items = applyCLI([], {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "读一下" },
          { type: "text", text: '<file name="a.txt">\n机密内容\n</file>' },
        ],
      },
    });
    expect(items).toHaveLength(1);
    expect((items[0] as Extract<Item, { kind: "user" }>).text).toBe("读一下\n附件：a.txt");
  });

  it("图片附件进 item.images，正文里不再写一行数量", () => {
    const items = applyCLI([], {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "看图" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AA" } },
        ],
      },
    });
    const user = items[0] as Extract<Item, { kind: "user" }>;
    expect(user.text).toBe("看图");
    expect(user.images).toEqual([{ name: "image-1.png", mediaType: "image/png", data: "AA" }]);
  });

  it("只发图片（没有正文）时气泡里只有图，没有占位文字", () => {
    const items = applyCLI([], {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "BB" } }],
      },
    });
    const user = items[0] as Extract<Item, { kind: "user" }>;
    expect(user.text).toBe("");
    expect(user.images).toHaveLength(1);
    expect(user.images?.[0].mediaType).toBe("image/jpeg");
  });

  // 转录回放时后端把图片外置了（`data` 清空 + `ccweb_sha256`，见 backend
  // `history/images.go`）。**判据必须是「有 ref」而不是「data 非空」**：后者在回放里
  // 恒为空，按它判会让用户发过的截图在刷新之后全部消失。
  it("外置图片（data 为空 + ccweb_sha256）仍然进 item.images，并带上 ref", () => {
    const ref = "a".repeat(64);
    const items = applyCLI([], {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "看图" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "", ccweb_sha256: ref } },
        ],
      },
    });
    const user = items[0] as Extract<Item, { kind: "user" }>;
    expect(user.images).toHaveLength(1);
    expect(user.images?.[0].data).toBe("");
    expect(user.images?.[0].ref).toBe(ref);
  });

  it("内联图片不带 ref 字段（本地发的消息走 data URL）", () => {
    const items = applyCLI([], {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA" } }],
      },
    });
    const user = items[0] as Extract<Item, { kind: "user" }>;
    expect(user.images?.[0].ref).toBeUndefined();
  });

  it("PDF 附件仍然写一行占位（只有图片进气泡）", () => {
    const items = applyCLI([], {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "看这两份" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AA" } },
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: "CC" } },
        ],
      },
    });
    const user = items[0] as Extract<Item, { kind: "user" }>;
    expect(user.text).toBe("看这两份\n附件：1 个图片/PDF");
    expect(user.images).toHaveLength(1);
  });

  it("url 来源的图片不内联（不让界面去第三方拉图），但仍写一行占位", () => {
    const items = applyCLI([], {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "看图" },
          { type: "image", source: { type: "url", url: "https://example.com/a.png" } },
        ],
      },
    });
    const user = items[0] as Extract<Item, { kind: "user" }>;
    expect(user.images).toBeUndefined();
    // 没有可画的字节时不能把整条消息吞掉。
    expect(user.text).toBe("看图\n附件：1 个图片/PDF");
  });
});

describe("stripAnsi 扩展", () => {
  it("清掉光标/清屏/OSC 等非颜色转义", () => {
    expect(stripAnsi("\u001b[2K\u001b[1G处理中")).toBe("处理中");
    expect(stripAnsi("\u001b]0;title\u0007ok")).toBe("ok");
  });

  it("回车覆盖只保留最后一次", () => {
    expect(stripAnsi("进度 10%\r进度 100%\r完成")).toBe("完成");
    expect(stripAnsi("a\r\nb")).toBe("a\nb");
  });
});

describe("prependSystem", () => {
  it("在开头插入系统提示", () => {
    const items = prependSystem([{ id: "x", seq: 0, ts: 1, kind: "user", text: "hi" }], "更早的消息已被省略");
    expect(items[0]).toMatchObject({ kind: "system", text: "更早的消息已被省略" });
    expect(items[1]).toMatchObject({ kind: "user", text: "hi" });
  });
});

describe("子代理任务事件", () => {
  beforeEach(() => __resetIds());

  const toolUse = {
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "toolu_01",
          name: "Agent",
          input: { description: "probe child", prompt: "say hi", subagent_type: "general-purpose" },
        },
      ],
    },
  };

  // `task_progress` 里那一行「在做什么」有两个来源。摘要（agentProgressSummaries）
  // 需要一次额外的模型请求、在自建中转上常常一条都产不出来；description +
  // last_tool_name 是 CLI 自己的活动描述，每次工具调用都变。只认前者 = 页头永久空白。
  it("task_progress 记下活动描述与工具名，作为摘要的兜底", () => {
    let items = applyCLI([], toolUse);
    items = applyCLI(items, {
      type: "system",
      subtype: "task_started",
      task_id: "task-1",
      tool_use_id: "toolu_01",
      description: "probe child",
      subagent_type: "general-purpose",
    });
    items = applyCLI(items, {
      type: "system",
      subtype: "task_progress",
      task_id: "task-1",
      tool_use_id: "toolu_01",
      description: "Reading b.txt",
      last_tool_name: "Read",
      usage: { total_tokens: 100, tool_uses: 2, duration_ms: 5000 },
    });
    let sub = (items[0] as Extract<Item, { kind: "tool" }>).subagent!;
    expect(sub.progressText).toBe("Reading b.txt");
    expect(sub.progressTool).toBe("Read");
    // 状态始终保持 running：进度帧不是结论。
    expect(sub.status).toBe("running");
    // 第一次拿到用量：累计值 = 这一次请求（不是从 0 起算的）。
    expect(sub.usage).toEqual({ totalTokens: 100, toolUses: 2, durationMs: 5000, consumedTokens: 100 });

    // 摘要到了就用它（两行文字都留着，渲染时优先前者）。
    items = applyCLI(items, {
      type: "system",
      subtype: "task_progress",
      task_id: "task-1",
      tool_use_id: "toolu_01",
      description: "Reading c.txt",
      last_tool_name: "Read",
      summary: "Reviewing the diff",
    });
    sub = (items[0] as Extract<Item, { kind: "tool" }>).subagent!;
    expect(sub.summary).toBe("Reviewing the diff");
    expect(sub.progressText).toBe("Reading c.txt");
  });

  it("task_started / task_updated / task_notification 折进 Agent 卡片", () => {
    let items = applyCLI([], toolUse);
    items = applyCLI(items, {
      type: "system",
      subtype: "task_started",
      task_id: "task-1",
      tool_use_id: "toolu_01",
      description: "probe child",
      subagent_type: "general-purpose",
      spawn_depth: 1,
      is_backgrounded: false,
    });
    expect((items[0] as Extract<Item, { kind: "tool" }>).subagent).toMatchObject({
      taskId: "task-1",
      status: "running",
      type: "general-purpose",
      spawnDepth: 1,
      background: false,
    });

    items = applyCLI(items, { type: "system", subtype: "task_updated", task_id: "task-1", patch: { status: "completed" } });
    expect((items[0] as Extract<Item, { kind: "tool" }>).subagent?.status).toBe("completed");

    items = applyCLI(items, {
      type: "system",
      subtype: "task_notification",
      task_id: "task-1",
      tool_use_id: "toolu_01",
      status: "completed",
      summary: "child says hello",
      usage: { total_tokens: 19, tool_uses: 3, duration_ms: 81 },
    });
    const sub = (items[0] as Extract<Item, { kind: "tool" }>).subagent;
    expect(sub).toMatchObject({
      status: "completed",
      summary: "child says hello",
      usage: { totalTokens: 19, toolUses: 3, durationMs: 81 },
    });
    // **这一轮已经收尾过吗**：这条用例里 `task_updated` 把状态标成 completed 了，
    // 但流里从来没有 result——`currentTurnSettled` 判 false，于是这条通知不造 wake
    // （它被吸收进了当前回合）。要造 wake 的前提是**这一轮真的收尾了**，
    // 那种情形见下面「回合已经收尾的通知照旧开新一轮」。
    expect(items).toHaveLength(1);
  });

  // 实时流里**没有** <task-notification> 那条 user 行（实测 2.1.330：整份 stdout 里
  // 一次都不出现，它只写进磁盘转录）。这一轮的 result 到了之后再来的通知，界面上
  // 必须补出那块「已完成」的触发条，否则只有刷新页面（走转录回放）才出现，
  // 轮次计数也是刷新后才 +1。
  it("实时 task_notification 在回合收尾后补一条 wake", () => {
    let items = applyCLI([], toolUse);
    items = applyCLI(items, {
      type: "system",
      subtype: "task_started",
      task_id: "task-9",
      tool_use_id: "toolu_01",
      description: "跑去查新闻",
      subagent_type: "general-purpose",
    });
    // 主任务把活交出去、这一轮收尾了（帧序：result 在通知之前）。
    items = applyCLI(items, { type: "result", subtype: "success", is_error: false, result: "已派出" });
    items = applyCLI(items, {
      type: "system",
      subtype: "task_notification",
      task_id: "task-9",
      tool_use_id: "toolu_01",
      status: "completed",
      // 实时帧的这个字段是**报告全文**（不是转录里那句 Agent "…" finished）。
      summary: "我找到了一篇近期科技新闻\n\n标题：NVIDIA 董事会恢复黄仁勋 CEO 职务",
    });
    const wake = items.find((it) => it.kind === "wake") as Extract<Item, { kind: "wake" }>;
    expect(wake).toBeDefined();
    expect(wake.origin).toBe("task");
    expect(wake.taskId).toBe("task-9");
    expect(wake.toolUseId).toBe("toolu_01");
    expect(wake.status).toBe("completed");
    // **与转录回放同一种形状**：CLI 写进 jsonl 的是 `Agent "名字" finished` 模板，
    // 实时帧的 summary 是报告全文（甚至空串），所以按卡片上的 description 拼回模板。
    // 只拼名字、不把整份报告塞进 Item 常驻内存。
    expect(wake.summary).toBe('Agent "跑去查新闻" finished');
    // 触发条上要能看见名字，而不是只有一句「已完成」（截图复现过：实时缺名字、
    // 刷新之后才补上）。
    expect(wakeLabel(wake)).toBe("子代理「跑去查新闻」已完成");
    // 实时流没有通知原文：留空串，渲染侧据此不给展开箭头。
    expect(wake.text).toBe("");
    // 它排在卡片后面（= 这一轮的开头），而不是插在卡片前面。
    expect(items[items.length - 1].kind).toBe("wake");
  });

  // **用户报过的 bug**（截图：正在跑的回合中间连排三条只有「已完成」三个字的横条，
  // 上面写着「已完成，用时 11 分 36 秒」，思考过程被劈成两段）。
  //
  // CLI 在回合**进行中**收到后台任务通知时，会把它吸收进当前回合（转录里
  // `queue-operation` 的 `remove` 记的就是 `reason: "absorbed_mid_turn"`——全库实测
  // 52 条通知全是它），不切轮。前端一律按轮首造 wake 的话，正在跑的那一轮被从中间
  // 劈开：前半截判定收尾、后半截重新开始。刷新走转录回放又恢复（那边根本没有这条
  // user 行，只有 queued_command attachment）。
  it("回合进行中的后台命令通知不造任何消息项（过程里那张卡片已经说了）", () => {
    let items = applyCLI([], { type: "user", message: { role: "user", content: "跑个后台命令" } });
    items = applyCLI(items, {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_bg", name: "Bash", input: { command: "cd /tmp && sleep 20", run_in_background: true } }],
      },
    });
    items = applyCLI(items, {
      type: "system", subtype: "task_started", task_id: "task-bg", tool_use_id: "tu_bg",
      description: "Run slow task", task_type: "local_bash",
    });
    // 这一轮还在跑（还没有 result）：通知到达。
    items = applyCLI(items, {
      type: "system", subtype: "task_notification", task_id: "task-bg", tool_use_id: "tu_bg",
      status: "completed", summary: 'Background command "cd /tmp && sleep 20" completed (exit code 0)',
    });
    // **什么都不造**：那张 Bash 卡片上已经写着「完成」，再插一条只剩「已完成」的横条
    // 是纯噪音（截图里连排三条就是这么来的）。
    expect(items.some((it) => it.kind === "wake")).toBe(false);
    // 结论仍然折进了卡片。
    const card = items.find((it) => it.kind === "tool") as Extract<Item, { kind: "tool" }>;
    expect(card.subagent?.status).toBe("completed");
    // 整段仍然只有一轮，而且这一轮还没收尾（不会先挂一条「已完成」）。
    const spans = turnSpans(items, true);
    expect(spans).toHaveLength(1);
    expect(spans[0].finished).toBe(false);
  });

  // 不唤醒主任务的**子代理**也一样：**什么都不造**。
  //
  // 试过「轮内留一行轻量标记」，用户在截图上立刻指出了它（过程中间横着的
  // 「子代理…已完成」）。它要说的信息在别处都有：卡片上的「完成」、点开卡片看对话、
  // 页头的「子智能体」列表。而且它刷新后会消失（转录里被吸收的通知根本没有 user 行），
  // 「刷新会自动消失的东西」就是不该在实时流里造出来的东西。
  it("回合进行中的子代理通知同样不造任何消息项", () => {
    let items = applyCLI([], { type: "user", message: { role: "user", content: "让子代理去查新闻" } });
    items = applyCLI(items, toolUse);
    items = applyCLI(items, {
      type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "toolu_01",
      description: "查新闻", subagent_type: "general-purpose", task_type: "local_agent",
    });
    items = applyCLI(items, {
      type: "system", subtype: "task_notification", task_id: "task-1", tool_use_id: "toolu_01",
      status: "completed", summary: "报告全文",
    });
    expect(items.some((it) => it.kind === "wake")).toBe(false);
    // 结论折进卡片：状态与名字都在那张卡上。
    const card = items.find((it) => it.kind === "tool") as Extract<Item, { kind: "tool" }>;
    expect(card.subagent).toMatchObject({ status: "completed", description: "查新闻" });
    // 整段仍然只有一轮，而且这一轮还没收尾。
    const spans = turnSpans(items, true);
    expect(spans).toHaveLength(1);
    expect(spans[0].finished).toBe(false);
  });

  it("回合已经收尾的通知照旧开新一轮（等待子代理的那段不并进上一轮）", () => {
    let items = applyCLI([], { type: "user", message: { role: "user", content: "让子代理去查新闻" } });
    items = applyCLI(items, toolUse);
    items = applyCLI(items, {
      type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "toolu_01",
      description: "查新闻", subagent_type: "general-purpose",
    });
    // 主任务先把活交出去、这一轮收尾了。
    items = applyCLI(items, { type: "result", subtype: "success", is_error: false, result: "已派出" });
    items = applyCLI(items, {
      type: "system", subtype: "task_notification", task_id: "task-1", tool_use_id: "toolu_01",
      status: "completed", summary: "报告全文",
    });
    const wake = items[items.length - 1] as Extract<Item, { kind: "wake" }>;
    expect(wake.kind).toBe("wake");
    // 收尾了 → 它真的开新一轮（这是唯一该造 wake 的情况）。
    expect(wake.summary).toBe('Agent "查新闻" finished');
    expect(turnSpans(items, true)).toHaveLength(2);
  });

  // **用户截图指出过的 bug**：一条**前台** Bash（`npx vitest run | tail -15`，
  // 没有 `run_in_background`）跑完，界面上冒出「子代理「跑全部前端测试」已完成」——
  // 那个「子代理」根本不存在，用户去找它。
  //
  // 两个成因叠在一起，都得挡住：
  // ① CLI 2.1.332 对**前台**命令也会发 `task_*`（实测一条普通 Bash 的
  //    description 就是「跑全部前端测试」），所以它确实会走到这里；
  // ② `wakeSummaryFor` 原来只看 `background` 选模板，而 `local_bash` 与子代理
  //    都带这个字段——角色词于是永远是「子代理」。
  // `task_type` 是唯一的判据，而它可能**只挂在 task_notification 上**
  // （前台命令没有 task_started），所以上面那个分支也要读它。
  it("前台 Bash 的完成通知写「后台命令」，不叫子代理", () => {
    let items = applyCLI([], { type: "user", message: { role: "user", content: "跑测试" } });
    items = applyCLI(items, {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "现在跑全量测试：" },
          { type: "tool_use", id: "tu_bash", name: "Bash", input: { command: "npx vitest run 2>&1 | tail -15", description: "跑全部前端测试" } },
        ],
      },
    });
    items = applyCLI(items, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_bash", content: "ok" }] } });
    items = applyCLI(items, { type: "result", subtype: "success", is_error: false, duration_ms: 45_000 });
    // 前台命令**没有 task_started**，task_type 直接挂在这一条通知上。
    items = applyCLI(items, {
      type: "system",
      subtype: "task_notification",
      task_id: "task-bash",
      tool_use_id: "tu_bash",
      task_type: "local_bash",
      status: "completed",
      summary: "",
    });
    const wake = items[items.length - 1] as Extract<Item, { kind: "wake" }>;
    expect(wake.kind).toBe("wake");
    expect(wake.summary).toBe('Background command "跑全部前端测试" completed (exit code 0)');
    expect(wakeLabel(wake)).toBe("后台命令「跑全部前端测试」已完成");
    expect(wakeLabel(wake)).not.toContain("子代理");
  });

  // 反过来也要钉住：真子代理不能因为这条规则被写成「后台命令」。
  it("真子代理（local_agent）仍写「子代理」", () => {
    let items = applyCLI([], { type: "user", message: { role: "user", content: "让子代理去查" } });
    items = applyCLI(items, toolUse);
    // 这一轮先收尾（result 在通知之前），通知才是「开新一轮」的那种。
    items = applyCLI(items, { type: "result", subtype: "success", is_error: false });
    items = applyCLI(items, {
      type: "system", subtype: "task_notification", task_id: "task-1", tool_use_id: "toolu_01",
      task_type: "local_agent", status: "completed", summary: "",
    });
    const wake = items[items.length - 1] as Extract<Item, { kind: "wake" }>;
    expect(wake.kind).toBe("wake");
    expect(wakeLabel(wake)).toContain("子代理");
    expect(wakeLabel(wake)).not.toContain("后台命令");
  });

  // **用户截图报过的 bug**（实测 2.1.334 复现）：子代理内部跑了一条稍久的 Bash
  // （6 秒就够），主对话里凭空长出几行「创建子智能体 Quantify title size…」。
  // 点开是空的——它们不是子代理，是子代理里那几次**命令**的任务事件。
  //
  // CLI 对子代理内部的命令同样发 `task_started` / `task_notification`，帧上带
  // `owned_by_subagent: true` 与 `parent_task_id`，`tool_use_id` 指向子代理里那次
  // tool_use。那条 tool_use 属于子代理桶（不进主消息流），所以按 tool_use_id 找不到
  // 卡片 → 走「先造一张占位卡」的分支 → 主对话多出几行假子代理。
  //
  // 位置也靠不上（system 帧不带 parent_tool_use_id，实测一律 null），判据只能用
  // CLI 自己给的 `owned_by_subagent`。
  it("子代理内部命令的 task 事件不进主消息流", () => {
    let items = applyCLI([], { type: "user", message: { role: "user", content: "审查一下" } });
    items = applyCLI(items, toolUse); // tu_01 = 真正的子代理
    const before = items.length;
    // 子代理里那次 Bash 的任务事件：tool_use_id 是子代理内部的，主链上找不到卡片。
    items = applyCLI(items, {
      type: "system",
      subtype: "task_started",
      task_id: "sub-bash-1",
      tool_use_id: "call_sub_bash_1",
      owned_by_subagent: true,
      parent_task_id: "task-1",
      task_type: "local_bash",
      description: "Quantify title size inheritance",
    });
    items = applyCLI(items, {
      type: "system",
      subtype: "task_notification",
      task_id: "sub-bash-1",
      tool_use_id: "call_sub_bash_1",
      owned_by_subagent: true,
      status: "completed",
      summary: "Quantify title size inheritance",
    });
    // 一条都没有多：既没有占位卡，也没有唤醒条。
    expect(items).toHaveLength(before);
    expect(items.some((it) => it.kind === "wake")).toBe(false);
    expect(items.filter((it) => it.kind === "tool")).toHaveLength(1);
  });

  // 反过来钉住：**没有** owned_by_subagent 的任务事件照旧建占位卡（后台子代理
  // 就是靠它先出现在界面上的，那条 tool_use 可能比 task 事件晚到）。
  it("没有 owned_by_subagent 的 task_started 仍建占位卡", () => {
    const items = applyCLI([], {
      type: "system",
      subtype: "task_started",
      task_id: "task-bg",
      tool_use_id: "tu_bg",
      description: "后台跑",
      subagent_type: "general-purpose",
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "tool", toolUseId: "tu_bg", placeholder: true });
  });

  // **用户截图报过的 bug**：一轮还没跑完，界面就以为它结束了并切了轮——刷新之后
  // 又正常（因为转录里根本没有那条通知行）。
  //
  // CLI 2.1.332 对**前台**命令也会发 task_*，而通知会落在「这一轮刚发过一条 result、
  // 但前台工具还没返回」的缝里。只看 `result` 判收尾会放行，那条 wake 就把正在进行的
  // 一轮从中间劈成两段：前半截挂上「已完成」并把思考收起、后半截从触发条重新开始。
  // `currentTurnSettled` 因此还要看有没有**前台**工具卡还挂着（`doneAt` 未回填）。
  it("前台工具还没返回时，通知不切轮（一轮没跑完就别造 wake）", () => {
    let items = applyCLI([], { type: "user", message: { role: "user", content: "跑测试" } });
    items = applyCLI(items, {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "现在跑全量测试：" },
          { type: "tool_use", id: "tu_bash", name: "Bash", input: { command: "npx vitest run", description: "跑全部前端测试" } },
        ],
      },
    });
    // 上一条 result 是**更早**那条子回合的收尾，这一轮的前台 Bash 还没回来。
    items = applyCLI(items, { type: "result", subtype: "success", is_error: false, duration_ms: 48_000 });
    items = applyCLI(items, {
      type: "system", subtype: "task_notification", task_id: "task-bash", tool_use_id: "tu_bash",
      task_type: "local_bash", status: "completed", summary: "",
    });
    // 结论折进卡片就够了，消息流里一条都不造——**这才是「别切轮」的意思**：
    // wake 是轮首，多造一条就多一轮，正在进行的这一轮会被从中间劈开。
    expect(items.some((it) => it.kind === "wake")).toBe(false);
    // 整段仍然只有一轮。
    expect(turnSpans(items, true)).toHaveLength(1);
  });

  // 前台工具**已经返回**时该切还是要切：那是真的「这一轮收尾了，通知开新一轮」。
  it("前台工具已经返回后，通知照常开新一轮", () => {
    let items = applyCLI([], { type: "user", message: { role: "user", content: "跑测试" } });
    items = applyCLI(items, {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_bash", name: "Bash", input: { command: "npx vitest run", description: "跑全部前端测试" } }],
      },
    });
    items = applyCLI(items, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_bash", content: "ok" }] } });
    items = applyCLI(items, { type: "result", subtype: "success", is_error: false, duration_ms: 48_000 });
    items = applyCLI(items, {
      type: "system", subtype: "task_notification", task_id: "task-bash", tool_use_id: "tu_bash",
      task_type: "local_bash", status: "completed", summary: "",
    });
    expect(items.some((it) => it.kind === "wake")).toBe(true);
  });

  // **用户截图报过的 bug**：插话之前起的后台命令，插话之后回报时冒出一条灰条
  // （「后台命令 … 失败了」）并把整轮切成两段——而刷新之后就消失了。
  //
  // 根因是 `currentTurnSettled` 的两处错（现在判据本体在 `lib/turnBounds`）：
  //   ① 倒序扫描时 `lastActivity` 留下的是**下标最小**那条，`lastResult > lastActivity`
  //      几乎恒真，所以「result 落在本轮中间」从来没被挡住；
  //   ② 往前找轮头会**穿过插话气泡**，于是插话打断本轮的**交棒 result** 被当成本轮收尾。
  // 后台任务卡（`task: true`）又被排除在「前台工具还挂着」之外，两条防线一起漏。
  it("插话打断之后，后台命令回报不该造唤醒条（这一轮还在跑）", () => {
    let items = applyCLI([], { type: "user", message: { role: "user", content: "大几百个老对话扫描压力大吗" } }, 1000);
    items = applyCLI(items, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "先加上限。" }] } }, 1100);
    // 插话（本地乐观气泡先落地）
    items = applyCLI(items, { type: "user", message: { role: "user", content: "15 分钟扫一次吧" } }, 1200, undefined, { interjected: true });
    // 交棒 result：插话打断本轮，几十毫秒后开新一轮
    items = applyCLI(items, {
      type: "result", subtype: "error_during_execution", is_error: true, queued_turn_count: 1, duration_ms: 183_000,
    }, 1210);
    // 新一轮继续干活：起了个后台命令，并拿到启动回执
    items = applyCLI(items, {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{
          type: "tool_use", id: "tu_bg", name: "Bash",
          input: { command: "bin/ccweb --debug", description: "后台启动服务", run_in_background: true },
        }],
      },
    }, 1300);
    items = applyCLI(items, {
      type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_bg", content: "Command running in background with ID: t1" }] },
    }, 1310);
    // 后台命令回报
    items = applyCLI(items, {
      type: "system", subtype: "task_notification", task_id: "t1", tool_use_id: "tu_bg",
      task_type: "local_bash", status: "failed", summary: 'Background command "后台启动服务" failed with exit code 144',
    }, 1400);
    // 结论折进卡片就够了，不能造 wake——那会把这一轮从中间劈开。
    expect(items.some((it) => it.kind === "wake")).toBe(false);
    // 整段仍然只有一轮。
    expect(turnSpans(items, true)).toHaveLength(1);
    // 交棒 result 也**没有**把用量贴到中途那条回答上（截图里的「23:42 · 本轮 10.4M tok」）。
    const answers = items.filter((it): it is Extract<Item, { kind: "assistant" }> => it.kind === "assistant");
    expect(answers.every((it) => it.turn === undefined)).toBe(true);
  });

  // 同一条判据的另一半：一轮里 result 落在中间、后面又跑了正文/工具。
  // 旧实现靠「前台工具还挂着」兜，后台任务卡不在那条判据里，于是直接漏。
  it("result 之后这一轮又跑起来了，后台命令回报不该造唤醒条", () => {
    let items = applyCLI([], { type: "user", message: { role: "user", content: "跑个测试" } });
    items = applyCLI(items, {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_bg", name: "Bash", input: { command: "make test", run_in_background: true } }],
      },
    });
    items = applyCLI(items, {
      type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_bg", content: "running in background" }] },
    });
    // 中途那条 result（插话落在工具之间时 CLI 发的是 success + queued_turn_count:1）
    items = applyCLI(items, { type: "result", subtype: "success", is_error: false, queued_turn_count: 1 });
    // 这一轮接着跑
    items = applyCLI(items, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "趁着跑测试，先看另一处。" }] } });
    items = applyCLI(items, {
      type: "system", subtype: "task_notification", task_id: "t1", tool_use_id: "tu_bg",
      task_type: "local_bash", status: "failed", summary: 'Background command "make test" failed',
    });
    expect(items.some((it) => it.kind === "wake")).toBe(false);
  });

  // 反过来钉住：真的收尾了就该切轮（判据不能改成一概不造）。
  it("这一轮确实收尾时照常开新一轮", () => {
    let items = applyCLI([], { type: "user", message: { role: "user", content: "跑个测试" } });
    items = applyCLI(items, {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_bg", name: "Bash", input: { command: "make test", run_in_background: true } }],
      },
    });
    items = applyCLI(items, {
      type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_bg", content: "running in background" }] },
    });
    items = applyCLI(items, { type: "result", subtype: "success", is_error: false, duration_ms: 12_000 });
    items = applyCLI(items, {
      type: "system", subtype: "task_notification", task_id: "t1", tool_use_id: "tu_bg",
      task_type: "local_bash", status: "failed", summary: 'Background command "make test" failed',
    });
    expect(items.some((it) => it.kind === "wake")).toBe(true);
  });

  // 「前台工具还挂着」这条判据**必须只看本轮**。
  //
  // 用户按「停止」中断一轮时，那条 `tool_use` 的 `tool_result` 永远不会来，卡片上
  // 没有 `doneAt`。扫整份消息流的话，这一张卡会把这之后**每一次** task_notification
  // 都压住：界面上再也造不出唤醒条（刷新之后又正常，因为转录回放走的是
  // `applyTaskNotification`，不经过这条判据）。
  it("历史轮里被中断、永远拿不到结果的前台工具，不该压住之后的唤醒", () => {
    let items = applyCLI([], { type: "user", message: { role: "user", content: "跑一次长命令" } });
    items = applyCLI(items, {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", id: "tu_old", name: "Bash", input: { command: "sleep 999" } }] },
    });
    // 用户按停止：中断那一轮，tool_result 不会再来。
    items = applyCLI(items, {
      type: "result", subtype: "error_during_execution", is_error: true,
      errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"],
    });
    // 下一轮：起一个**后台**任务并等它结束的通知。
    items = applyCLI(items, { type: "user", message: { role: "user", content: "算了，跑个测试" } });
    items = applyCLI(items, {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "tu_new", name: "Bash", input: { command: "npm test", run_in_background: true } }],
      },
    });
    items = applyCLI(items, {
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_new", content: "Command running in background with ID: t1" }] },
    });
    items = applyCLI(items, { type: "result", subtype: "success", is_error: false });
    items = applyCLI(items, {
      type: "system", subtype: "task_notification", task_id: "t1", tool_use_id: "tu_new",
      task_type: "local_bash", status: "completed", summary: "",
    });
    expect(items.some((it) => it.kind === "wake")).toBe(true);
  });

  // **用户报过的 bug**：后台子代理跑完时，实时流那条触发条只有「已完成」三个字，
  // 刷新之后才补上名字（截图复现）。
  //
  // 差异来自两边拿到的输入不同：转录里 CLI 写的是 `Agent "名字" finished` 模板，
  // 实时帧的 `task_notification.summary` 对后台子代理**常常是空串**。名字的唯一
  // 可靠来源是卡片上的 `description`（回放读的也是它），所以实时侧要按同一种模板
  // 形状拼回去——下面这条断言钉住「两条路径给同一行标签」。
  it("后台子代理：实时与转录回放给出同一行标签（名字不能刷新才出现）", () => {
    const spawn = {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "tu_bg",
            name: "Agent",
            input: { description: "Background sleep test", prompt: "sleep 20", subagent_type: "general-purpose", run_in_background: true },
          },
        ],
      },
    };
    // 实时：summary 是空串（实测二进制里就是 `summary: o?.summary ?? ""`）。
    let live = applyCLI([], { type: "user", message: { role: "user", content: "起个后台子代理" } });
    live = applyCLI(live, spawn);
    live = applyCLI(live, { type: "result", subtype: "success", is_error: false, result: "已派出" });
    live = applyCLI(live, {
      type: "system", subtype: "task_notification", task_id: "task-bg", tool_use_id: "tu_bg",
      status: "completed", summary: "",
    });
    const liveWake = live.find((it) => it.kind === "wake") as Extract<Item, { kind: "wake" }>;

    // 回放：CLI 写进 jsonl 的那条模板。
    const replay = applyCLI([], {
      type: "user",
      message: {
        role: "user",
        content: [{
          type: "text",
          text: [
            "<task-notification>",
            "<task-id>task-bg</task-id>",
            "<tool-use-id>tu_bg</tool-use-id>",
            "<status>completed</status>",
            '<summary>Agent "Background sleep test" finished</summary>',
            "</task-notification>",
          ].join("\n"),
        }],
      },
    });
    const replayWake = replay.find((it) => it.kind === "wake") as Extract<Item, { kind: "wake" }>;

    expect(liveWake).toBeDefined();
    expect(wakeLabel(liveWake)).toBe("子代理「Background sleep test」已完成");
    // 同一条通知，两条路径必须说同一句话。
    expect(wakeLabel(liveWake)).toBe(wakeLabel(replayWake));
  });

  // CLI 的 total_tokens 是「最后一次请求的窗口大小」。跑着的时候后端还没扫转录，
  // 直接把单次值报上去会把一个大任务说成「只花了 10K」（真实差距能到 70 倍）。
  it("task_progress 按新请求的 total_tokens 累加出实时消耗", () => {
    let items = applyCLI([], toolUse);
    items = applyCLI(items, {
      type: "system",
      subtype: "task_started",
      task_id: "task-1",
      tool_use_id: "toolu_01",
      description: "probe child",
    });
    const progress = (tools: number, total: number) =>
      applyCLI(items, {
        type: "system",
        subtype: "task_progress",
        task_id: "task-1",
        tool_use_id: "toolu_01",
        usage: { total_tokens: total, tool_uses: tools, duration_ms: 1000 * tools },
      });
    items = progress(1, 10_000);
    expect((items[0] as Extract<Item, { kind: "tool" }>).subagent?.usage?.consumedTokens).toBe(10_000);
    items = progress(2, 12_000);
    expect((items[0] as Extract<Item, { kind: "tool" }>).subagent?.usage?.consumedTokens).toBe(22_000);
    items = progress(3, 9_000);
    expect((items[0] as Extract<Item, { kind: "tool" }>).subagent?.usage?.consumedTokens).toBe(31_000);
    // 同一请求的多帧（tool_uses 没变）不再累加——否则一次请求会被算两三遍。
    items = progress(3, 9_000);
    expect((items[0] as Extract<Item, { kind: "tool" }>).subagent?.usage?.consumedTokens).toBe(31_000);
    // 结束通知里那个数仍是单次口径：不能把它覆盖累计值。
    items = applyCLI(items, {
      type: "system",
      subtype: "task_notification",
      task_id: "task-1",
      tool_use_id: "toolu_01",
      status: "completed",
      usage: { total_tokens: 9_500, tool_uses: 3, duration_ms: 3_000 },
    });
    const usage = (items[0] as Extract<Item, { kind: "tool" }>).subagent?.usage;
    expect(usage?.totalTokens).toBe(9_500);
    expect(usage?.consumedTokens).toBe(31_000);
  });

  // 实测 CLI 的 `tool_uses` 是**工具调用数**（最终通知里 50/117/118 恰好等于转录里
  // tool_use 块的总数，而请求数只有 30/52/59），一条消息并行多个工具时同一次请求的
  // 多条进度帧会共用一个 `total_tokens`。按 tool_uses 增长累加会把同一请求算好几遍，
  // 于是实时值偏大、刷新（后端扫转录给真值）后掉下去（截图 7.4M→6.6M / 4.5M→3.9M）。
  it("task_progress 同一请求的并行工具帧不重复累加（按 total_tokens 变化认新请求）", () => {
    let items = applyCLI([], toolUse);
    items = applyCLI(items, {
      type: "system",
      subtype: "task_started",
      task_id: "task-1",
      tool_use_id: "toolu_01",
      description: "probe child",
    });
    const progress = (tools: number, total: number) =>
      applyCLI(items, {
        type: "system",
        subtype: "task_progress",
        task_id: "task-1",
        tool_use_id: "toolu_01",
        usage: { total_tokens: total, tool_uses: tools, duration_ms: 1000 * tools },
      });
    // 同一次请求的 3 个工具依次完成：total_tokens 都是 10000，只能算一次。
    items = progress(1, 10_000);
    items = progress(2, 10_000);
    items = progress(3, 10_000);
    expect((items[0] as Extract<Item, { kind: "tool" }>).subagent?.usage?.consumedTokens).toBe(10_000);
    // 下一次请求：上下文涨到 12000，才再加一份。
    items = progress(4, 12_000);
    expect((items[0] as Extract<Item, { kind: "tool" }>).subagent?.usage?.consumedTokens).toBe(22_000);
  });

  it("任务事件先到：先造占位卡，真实入参到达时合并", () => {
    let items = applyCLI([], {
      type: "system",
      subtype: "task_started",
      task_id: "task-2",
      tool_use_id: "toolu_02",
      description: "bg child",
      subagent_type: "Explore",
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "tool", toolUseId: "toolu_02", name: "Agent" });

    items = applyCLI(items, {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "toolu_02",
            name: "Agent",
            input: { description: "bg child", prompt: "p", subagent_type: "Explore", run_in_background: true },
          },
        ],
      },
    });
    expect(items).toHaveLength(1);
    expect((items[0] as Extract<Item, { kind: "tool" }>).input).toMatchObject({ run_in_background: true });
  });

  it("回放时从 tool_result 里补 agentId 与用量", () => {
    let items = applyCLI([], toolUse);
    const text = [
      "report follows:",
      "  child says hello",
      "agentId: abc123 (use SendMessage with to: 'abc123')",
      "<usage>subagent_tokens: 15",
      "tool_uses: 2",
      "duration_ms: 83</usage>",
    ].join("\n");
    items = applyCLI(items, {
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01", content: text }] },
    });
    expect((items[0] as Extract<Item, { kind: "tool" }>).subagent).toMatchObject({
      agentId: "abc123",
      status: "completed",
      usage: { totalTokens: 15, toolUses: 2, durationMs: 83 },
    });
  });

  it("subagentFromResult 对普通工具输出返回 undefined", () => {
    expect(subagentFromResult("just output", false)).toBeUndefined();
  });

  // 后台子代理（run_in_background:true）的 tool_result 只是**启动回执**：
  // 它带 agentId 却不带 <usage>。早先一律判成 completed，卡片一出现就是绿点，
  // 「运行中转圈」那一档永远看不到（截图复现过）。
  it("后台子代理的启动回执是 running，不是 completed", () => {
    const receipt = [
      "Async agent launched successfully. (This tool result is internal metadata — never quote or paste)",
      "agentId: abc123 (internal ID - do not mention to user.)",
      "The agent is working in the background. You will be notified automatically when it completes.",
    ].join("\n");
    expect(subagentFromResult(receipt, false)).toMatchObject({
      agentId: "abc123",
      status: "running",
      background: true,
    });
    // 没有回执文案、只有 agentId 的老形态仍按「跑完了」处理（回放历史时只有最终报告）。
    expect(subagentFromResult("agentId: abc123", false)?.status).toBe("completed");
  });

  it("同步子代理的报告带 <usage>，仍判完成；失败判 failed", () => {
    const report = [
      "done",
      "agentId: abc123",
      "<usage>subagent_tokens: 15",
      "tool_uses: 2",
      "duration_ms: 83</usage>",
    ].join("\n");
    expect(subagentFromResult(report, false)?.status).toBe("completed");
    expect(subagentFromResult(report, true)?.status).toBe("failed");
  });

  it("task-notification 把后台子代理收成完成，并整条不进消息流", () => {
    let items = applyCLI([], toolUse);
    // 启动回执：卡片出现时是运行中。
    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_01",
            content: "Async agent launched successfully.\nagentId: agent-7\nthe background.",
          },
        ],
      },
    });
    expect((items[0] as Extract<Item, { kind: "tool" }>).subagent).toMatchObject({
      status: "running",
      agentId: "agent-7",
      background: true,
    });
    expect(items).toHaveLength(1);

    // 完成通知：折进卡片，且不生成用户气泡。
    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: [
              "<task-notification>",
              "<task-id>agent-7</task-id>",
              "<tool-use-id>toolu_01</tool-use-id>",
              "<status>completed</status>",
              '<summary>Agent "跑单测" finished</summary>',
              "<result>全通过</result>",
              "<usage>subagent_tokens: 40131",
              "tool_uses: 1",
              "duration_ms: 9166</usage>",
              "</task-notification>",
            ].join("\n"),
          },
        ],
      },
    });
    const sub = (items[0] as Extract<Item, { kind: "tool" }>).subagent;
    expect(sub).toMatchObject({
      status: "completed",
      summary: 'Agent "跑单测" finished',
      usage: { totalTokens: 40131, toolUses: 1, durationMs: 9166 },
    });
    // 通知本身不是用户气泡，但**要留一条 wake**：CLI 把它算作新的一轮
    // （turnPosition.turnIndex 在通知处递增），丢掉的话等待子代理的那几段会被
    // 并进上一个回合，界面上来回挂 / 撤「已完成」。
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({
      kind: "wake",
      origin: "task",
      taskId: "agent-7",
      toolUseId: "toolu_01",
      status: "completed",
      summary: 'Agent "跑单测" finished',
    });
  });

  it("task-notification 的 killed 记成被中断，不是失败", () => {
    let items = applyCLI([], toolUse);
    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: [
              "<task-notification>",
              "<task-id>agent-9</task-id>",
              "<tool-use-id>toolu_01</tool-use-id>",
              "<status>killed</status>",
              '<summary>Agent "长任务" was stopped</summary>',
              "</task-notification>",
            ].join("\n"),
          },
        ],
      },
    });
    expect((items[0] as Extract<Item, { kind: "tool" }>).subagent).toMatchObject({
      status: "stopped",
      summary: 'Agent "长任务" was stopped',
    });
    // 卡片状态照旧折进去；`stopped` **不切轮也不产生任何消息项**（不留 wake、
    // 也不留灰条——那条灰条刷新后会消失，见 `applyTaskNotification` 的注释）。
    expect(items).toHaveLength(1);
  });

  // 同一种通知也发给**后台命令**（Bash + run_in_background）与 MCP 调用。
  // 给它们补一个 `subagent` 就等于把后台命令塞进页头的「子智能体」列表——
  // 回放时尤其容易踩：转录里没有 task_started，Bash 卡片上根本没有子代理信息。
  it("task-notification 不会给后台命令凭空挂上子代理", () => {
    let items = applyCLI([], {
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_bg", name: "Bash", input: { command: "npm run mock", run_in_background: true } }],
      },
    });
    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: [
              "<task-notification>",
              "<task-id>bv3vaq2qk</task-id>",
              "<tool-use-id>call_bg</tool-use-id>",
              "<output-file>/tmp/x.output</output-file>",
              "<status>killed</status>",
              '<summary>Background command "Run mock server" was stopped</summary>',
              "</task-notification>",
            ].join("\n"),
          },
        ],
      },
    });
    expect((items[0] as Extract<Item, { kind: "tool" }>).subagent).toBeUndefined();
    // 不挂子代理；`stopped` 也不切轮、不留任何消息项。
    expect(items).toHaveLength(1);
  });

  // ── 「只有能出现在子代理列表里的才是真正的子代理」 ───────────────────────
  //
  // 用户截图报过：一条 **MCP 调用**被插话挪到后台（CLI 的启动回执是
  // `MCP tool "…" was moved to the background as task …`），结束通知到达时
  // 界面上冒出「子代理「MCP task …」已完成」，**刷新之后又消失**。
  //
  // 两个原因叠在一起：
  //   ① 实时帧上没有 `task_type`，`isSubagentTask` 把它兜底成了子代理；
  //   ② `applyTaskNotification`（回放）有 `isAgentTool(it.name)` 这道闸，
  //      `applyTaskEvent`（实时）没有——所以只有实时路径会造出那条 wake。
  // 修法：判据统一成「`taskType` 优先，缺失时看这张卡是不是 Agent 工具起的」，
  // 三处消费方（wake 标签 / 子代理列表 / 后台操作列表）共用 `isSubagentTask`。
  describe("子代理与后台操作的分界", () => {
    const toolUse = (id: string, name: string, input: unknown) => ({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
    });
    const toolResult = (id: string, text: string) => ({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] },
    });
    const result = () => ({
      type: "result", subtype: "success", is_error: false, duration_ms: 1, num_turns: 1,
      total_cost_usd: 0, usage: {}, result: "ok",
    });
    const notification = (task: string, toolUseId: string, summary: string, extra = {}) => ({
      type: "system", subtype: "task_notification", task_id: task, tool_use_id: toolUseId,
      status: "completed", summary, ...extra,
    });

    /** 起一轮、跑一次工具调用、拿到它的 tool_result、收尾，再投一条结束通知。 */
    function runWithNotification(
      name: string,
      input: unknown,
      toolResultText: string,
      summary: string,
      extra: Record<string, unknown> = {},
    ): Item[] {
      __resetIds();
      let items = applyCLI([], { type: "user", message: { role: "user", content: "干活" } });
      items = applyCLI(items, toolUse("call1", name, input) as never);
      items = applyCLI(items, toolResult("call1", toolResultText) as never);
      items = applyCLI(items, result() as never);
      return applyCLI(items, notification("task1", "call1", summary, extra) as never);
    }

    it("被挪到后台的 MCP 调用不是子代理（无 task_type）", () => {
      const items = runWithNotification(
        "mcp__ccweb-web__web_fetch",
        { url: "https://example.com" },
        'MCP tool "ccweb-web/web_fetch" was moved to the background as task task1',
        "MCP task task1 (ccweb-web/web_fetch) completed.",
      );
      const wake = items.find((it) => it.kind === "wake") as Extract<Item, { kind: "wake" }>;
      // 角色词是「MCP 调用」，不是子代理——它没有对话可看
      expect(wakeLabel(wake)).toBe("MCP 调用「ccweb-web/web_fetch」已完成");
      // **而且不能出现在子代理列表里**（与标签同一个判据）
      expect(subagentsOnly(items)).toEqual([]);
    });

    it("后台命令不是子代理（无 task_type）", () => {
      const items = runWithNotification(
        "Bash",
        { command: "sleep 20", run_in_background: true },
        "Command running in background with ID: task1",
        'Background command "sleep 20" completed (exit code 0)',
      );
      const wake = items.find((it) => it.kind === "wake") as Extract<Item, { kind: "wake" }>;
      expect(wakeLabel(wake)).toBe("后台命令「sleep 20」已完成");
      expect(subagentsOnly(items)).toEqual([]);
    });

    it("真子代理即使没有 task_type 也仍在子代理列表里", () => {
      const items = runWithNotification(
        "Agent",
        { description: "查文件", subagent_type: "Explore" },
        "agentId: abc123",
        'Agent "查文件" finished',
      );
      const wake = items.find((it) => it.kind === "wake") as Extract<Item, { kind: "wake" }>;
      expect(wakeLabel(wake)).toBe("子代理「查文件」已完成");
      // 判据的另一半：它**必须**出现在列表里，否则「子代理」这三个字是空的
      expect(subagentsOnly(items).map((e) => e.label)).toEqual(["查文件"]);
    });

    // 模板 summary 已经带着名字时**直接用**，不要再按卡片重拼一次。
    // 以前无条件重拼，`live` 本身是整句，拼出来是
    // `Background command "Background command "sleep 20" completed " completed …`，
    // 引号一摘就成了「后台命令「Background command 」已完成」（截图复现过）。
    it("已有模板 summary 时不重新拼名字（不会拼出嵌套引号）", () => {
      const items = runWithNotification(
        "Bash",
        { command: "sleep 20", run_in_background: true },
        "Command running in background with ID: task1",
        'Background command "sleep 20" completed (exit code 0)',
      );
      const wake = items.find((it) => it.kind === "wake") as Extract<Item, { kind: "wake" }>;
      expect(wake.summary).toBe('Background command "sleep 20" completed (exit code 0)');
      expect(wake.summary).not.toContain("Background command \"Background command");
    });

    // 实时帧的 `summary` 对后台任务**常常是空串**（二进制里就是 `summary: x ?? ""`），
    // 而回放那份是 CLI 写好的模板。名字因此要从卡片补——MCP 调用就退到工具名自己
    // （它的入参是 `{url}` 之类，本来没有 description）。
    // 少了这一档，同一条任务实时只剩一句「已完成」、刷新之后才出现名字。
    it("MCP 任务的实时 summary 为空时，仍给出与回放同形的模板", () => {
      const items = runWithNotification(
        "mcp__ccweb-web__web_fetch",
        { url: "https://example.com" },
        'MCP tool "ccweb-web/web_fetch" was moved to the background as task task1',
        "",
      );
      const wake = items.find((it) => it.kind === "wake") as Extract<Item, { kind: "wake" }>;
      expect(wakeLabel(wake)).toBe("MCP 调用「ccweb-web/web_fetch」已完成");
    });

    // **状态词表实时与回放必须是同一张**：后台命令被 TaskStop 杀掉时实时帧给的是
    // `killed`，只认 completed/failed/running/stopped 的话它被当成「认不出」保留旧值，
    // 卡片停在「运行中」、触发条说「已返回」，而刷新之后变成「已停止」。
    it("实时帧的 killed 也归成「已停止」（与回放同一张状态表）", () => {
      const items = runWithNotification(
        "Bash",
        { command: "sleep 20", run_in_background: true, description: "等待 20 秒" },
        "Command running in background with ID: task1",
        "",
        { status: "killed" },
      );
      const card = items.find((it) => it.kind === "tool" && it.subagent) as Extract<Item, { kind: "tool" }>;
      expect(card.subagent?.status).toBe("stopped");
      const wake = items.find((it) => it.kind === "wake") as Extract<Item, { kind: "wake" }>;
      expect(wake.status).toBe("stopped");
      expect(wakeLabel(wake)).toBe("后台命令「等待 20 秒」已停止");
    });
  });

  // 被中断（TaskStop）的子代理**不写 task-notification**：转录里只有那条启动回执。
  // 不靠 meta.json 的 finished 结算，重开对话后它永远是 running——页头一直转圈。
  // 子代理自己的转录**每一行都是 sidechain**：主消息流要丢掉它们，回放那份文件时不能丢。
  describe("子代理转录回放（sidechain）", () => {
    const line = {
      type: "assistant",
      isSidechain: true,
      message: { role: "assistant", content: [{ type: "text", text: "子代理说" }] },
    };

    it("默认丢掉 sidechain 行", () => {
      expect(applyCLI([], line)).toHaveLength(0);
    });

    it("显式打开 sidechain 时保留（子代理对话面板用）", () => {
      const out = applyCLI([], line, 1_700_000_000_000, undefined, { replay: true, sidechain: true });
      expect(out).toHaveLength(1);
      expect(out[0]).toMatchObject({ kind: "assistant", text: "子代理说" });
    });
  });

  describe("settleSubagents（回放时用 meta 的 finished 结算）", () => {
    function started(toolUseId: string, agentId: string): Item[] {
      let items = applyCLI([], {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: toolUseId, name: "Agent", input: { description: "活", subagent_type: "general-purpose" } }],
        },
      });
      items = applyCLI(items, {
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: toolUseId, content: `Async agent launched successfully.\nagentId: ${agentId}` }],
        },
      });
      return items;
    }

    it("finished 的收成 stopped，正在跑的不动", () => {
      let items = started("tu-1", "a1");
      items = applyCLI(items, {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu-2", name: "Agent", input: { description: "还在跑", subagent_type: "general-purpose" } }],
        },
      });
      items = applyCLI(items, {
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu-2", content: "Async agent launched successfully.\nagentId: a2" }],
        },
      });
      const out = settleSubagents(items, [
        { agent_id: "a1", tool_use_id: "tu-1", finished: true },
        { agent_id: "a2", tool_use_id: "tu-2", finished: false },
      ]);
      const sub = (i: number) => (out[i] as Extract<Item, { kind: "tool" }>).subagent!;
      expect(sub(0).status).toBe("stopped");
      expect(sub(1).status).toBe("running");
    });

    // 收尾 ≠ 成功：能拿到通知的早被标成 completed/failed 了，
    // 这里剩下的只能是「收尾了但没通知」，记完成会给出一个骗人的绿点。
    it("只动 running，已完成的不会被改回 stopped", () => {
      let items = started("tu-1", "a1");
      items = applyCLI(items, {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: '<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>tu-1</tool-use-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>',
            },
          ],
        },
      });
      const out = settleSubagents(items, [{ agent_id: "a1", finished: true }]);
      expect((out[0] as Extract<Item, { kind: "tool" }>).subagent!.status).toBe("completed");
    });

    // 后台子代理的用量只在 stdout 的 task_notification 里；写进主转录的那条
    // <task-notification> 不带 <usage>。重启后只能从子代理自己的转录恢复。
    it("从子代理转录恢复 token 与收尾时刻", () => {
      const items = started("tu-1", "a1");
      const endedAt = Date.now() + 27_000;
      const out = settleSubagents(items, [
        { agent_id: "a1", tool_use_id: "tu-1", finished: true, tokens: 47_200, ended_at: endedAt },
      ]);
      const sub = (out[0] as Extract<Item, { kind: "tool" }>).subagent!;
      expect(sub.usage).toEqual({ totalTokens: 47_200 });
      expect(sub.endedAt).toBe(endedAt);
    });

    // 累计消耗与「最后一次请求」是两个数，必须分开存：界面上报「消耗」用前者。
    // 实测一份 97 次请求的审查子代理：单次 232K、累计 16.4M。
    it("累计消耗单独存进 consumedTokens，不与单次口径混用", () => {
      const items = started("tu-1", "a1");
      const out = settleSubagents(items, [
        { agent_id: "a1", tool_use_id: "tu-1", finished: true, tokens: 232_346, total_tokens: 16_363_498 },
      ]);
      const sub = (out[0] as Extract<Item, { kind: "tool" }>).subagent!;
      expect(sub.usage).toEqual({ totalTokens: 232_346, consumedTokens: 16_363_498 });
    });

    // CLI 的进度帧 / 结束通知只给单次口径，累计那份要另从转录补——不能互相顶掉。
    it("已有 usage 时补上累计值，不覆盖单次口径与工具次数", () => {
      let items = started("tu-1", "a1");
      items = applyCLI(items, {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: '<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>tu-1</tool-use-id>\n<status>completed</status>\n<summary>done</summary>\n<usage>\nsubagent_tokens: 48000\ntool_uses: 3\nduration_ms: 9000\n</usage>\n</task-notification>',
            },
          ],
        },
      });
      const out = settleSubagents(items, [{ agent_id: "a1", finished: true, total_tokens: 900_000 }]);
      const sub = (out[0] as Extract<Item, { kind: "tool" }>).subagent!;
      expect(sub.usage).toEqual({
        totalTokens: 48_000,
        toolUses: 3,
        durationMs: 9_000,
        consumedTokens: 900_000,
      });
    });

    it("已有的 usage（进度帧 / 结束通知）更权威，不被恢复值覆盖", () => {
      let items = started("tu-1", "a1");
      items = applyCLI(items, {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "text",
              text: '<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>tu-1</tool-use-id>\n<status>completed</status>\n<summary>done</summary>\n<usage>\nsubagent_tokens: 48000\ntool_uses: 3\nduration_ms: 9000\n</usage>\n</task-notification>',
            },
          ],
        },
      });
      const out = settleSubagents(items, [{ agent_id: "a1", finished: true, tokens: 47_200, ended_at: Date.now() }]);
      const sub = (out[0] as Extract<Item, { kind: "tool" }>).subagent!;
      expect(sub.usage).toEqual({ totalTokens: 48_000, toolUses: 3, durationMs: 9_000 });
    });

    // 实时累加只能数到「有工具调用的请求」，纯思考的请求一条进度帧都不发
    // （实测同一份子代理：实时 236K vs 转录真值 252K）。后端给出权威值时必须覆盖，
    // 否则刷新前后两个数、而且刷新前那个偏小。
    it("后端扫转录的累计值覆盖实时估算（同口径，后者更全）", () => {
      let items = started("tu-1", "a1");
      items = applyCLI(items, {
        type: "system",
        subtype: "task_progress",
        task_id: "a1",
        tool_use_id: "tu-1",
        usage: { total_tokens: 10_000, tool_uses: 1, duration_ms: 1_000 },
      });
      const before = (items[0] as Extract<Item, { kind: "tool" }>).subagent!;
      expect(before.usage?.consumedTokens).toBe(10_000);
      const out = settleSubagents(items, [
        { agent_id: "a1", tool_use_id: "tu-1", finished: true, total_tokens: 252_192 },
      ]);
      const sub = (out[0] as Extract<Item, { kind: "tool" }>).subagent!;
      expect(sub.usage?.consumedTokens).toBe(252_192);
      // 单次口径不动（10K 就是那一次请求的真实大小）。
      expect(sub.usage?.totalTokens).toBe(10_000);
    });

    // 累计消耗单调不减：后端扫转录与磁盘落盘之间有毫秒级时差，刚结束的那次请求
    // 可能还没写进磁盘；直接覆盖会让界面数字在结算时回缩（用户报的「刷新后变少」）。
    it("后端累计值比现有值小时不回缩（累计消耗单调不减）", () => {
      let items = started("tu-1", "a1");
      items = applyCLI(items, {
        type: "system",
        subtype: "task_progress",
        task_id: "a1",
        tool_use_id: "tu-1",
        usage: { total_tokens: 252_192, tool_uses: 5, duration_ms: 5_000 },
      });
      const out = settleSubagents(items, [
        { agent_id: "a1", tool_use_id: "tu-1", finished: false, total_tokens: 240_000 },
      ]);
      const sub = (out[0] as Extract<Item, { kind: "tool" }>).subagent!;
      expect(sub.usage?.consumedTokens).toBe(252_192);
    });

    it("没有 meta（老转录 / 读不到）时原样返回", () => {
      const items = started("tu-1", "a1");
      expect(settleSubagents(items, undefined)).toBe(items);
      expect(settleSubagents(items, [])).toBe(items);
    });

    // **用户截图报过的三个症状是同一个根因**：运行中的子代理，卡片上还没有
    // `subagent`——那个字段只可能来自实时 `task_*` 帧（重进前端时早过去了）或
    // Agent 的 `tool_result`（**子代理结束才写进转录**）。而界面上「子智能体 N」
    // 计数、「查看对话」、「停止」、用量**全都读 `subagent`**，于是重进前端之后
    // 整块一起消失，直到子代理吐出下一帧才出现，而且累计用量从 0 重新算。
    //
    // 后端那份 `subagents[]` 本来就有 agent_id / tool_use_id / total_tokens，
    // 足够把卡片补成完整的一份——不能因为「卡片上还没有 subagent」就跳过。
    it("卡片上还没有 subagent 时也要补上身份与累计用量（重进前端时子代理还在跑）", () => {
      // 只有 tool_use，没有 tool_result：这正是「子代理还在跑、转录里还没回执」的样子。
      const items = applyCLI([], {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-1", name: "Agent", input: { description: "审查 PPT 预览改动", subagent_type: "general-purpose" } },
          ],
        },
      });
      expect((items[0] as Extract<Item, { kind: "tool" }>).subagent).toBeUndefined();

      const out = settleSubagents(items, [
        { agent_id: "a1", tool_use_id: "tu-1", finished: false, tokens: 213_000, total_tokens: 213_000 },
      ]);
      const card = out[0] as Extract<Item, { kind: "tool" }>;
      // 身份补上了：页头计数、「查看对话」、「停止」都靠它。
      expect(card.subagent).toMatchObject({ agentId: "a1", taskId: "a1", status: "running" });
      // 累计用量也补上了：不补的话重进之后从 0 开始，结束才跳到真值。
      expect(card.subagent?.usage?.consumedTokens).toBe(213_000);
    });

    // 反过来钉住：普通工具卡（Bash / Read …）不能被 states 认领成子代理，
    // 否则页头的「子智能体 N」里会混进一条后台命令。
    it("不是 Agent 调用的卡片不会被补成子代理", () => {
      const items = applyCLI([], {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tu-bash", name: "Bash", input: { command: "ls", run_in_background: true } }],
        },
      });
      const out = settleSubagents(items, [{ agent_id: "a9", tool_use_id: "tu-bash", finished: false, total_tokens: 5 }]);
      expect((out[0] as Extract<Item, { kind: "tool" }>).subagent).toBeUndefined();
    });

    // `context: fork` 的技能由 CLI 跑成真正的子代理（task_type local_agent），
    // 但它的 meta.json 没有 toolUseId / description，主转录里也没有 Agent 调用；
    // 唯一线索是 Skill 的 tool_result 上结构化 toolUseResult（status=forked + agentId）。
    // 不认它的话刷新之后会多出一张「创建子智能体 子代理 已停止 · 00:00」的假卡。
    it("Skill（forked execution）按 toolUseResult 挂回 Skill 卡片，不造假 Agent 卡", () => {
      let items = applyCLI([], {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "call_skill", name: "Skill", input: { skill: "code-review" } }],
        },
      });
      items = applyCLI(items, {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "call_skill",
              content: 'Skill "code-review" completed (forked execution).\n\nResult:\n[]',
            },
          ],
        },
        toolUseResult: { success: true, commandName: "code-review", status: "forked", agentId: "a386" },
      });
      const card = items.find((it) => it.kind === "tool") as Extract<Item, { kind: "tool" }>;
      expect(card.name).toBe("Skill");
      expect(card.subagent).toMatchObject({
        agentId: "a386",
        taskId: "a386",
        status: "completed",
        taskType: "local_agent",
        description: "/code-review",
      });
      // 页头「子智能体 N」也认得它（taskType=local_agent）。
      expect(subagentsOnly(items).map((e) => e.agentId)).toEqual(["a386"]);
      // 后端随转录下发的 state 继续补用量/耗时，不会把 Skill 卡冒名顶替成别的。
      const settled = settleSubagents(items, [
        { agent_id: "a386", tool_use_id: "call_skill", description: "/code-review", finished: true, total_tokens: 23_177_402, ended_at: 1_700_000_000_000 },
      ]);
      const after = settled.find((it) => it.kind === "tool") as Extract<Item, { kind: "tool" }>;
      expect(after.subagent?.agentId).toBe("a386");
      expect(after.subagent?.usage?.consumedTokens).toBe(23_177_402);
    });

    // 刷新时 forked skill 还在跑：主转录里只有 Skill 的 tool_use、没有 tool_result，
    // 后端用会话的 liveTasks 把 tool_use_id / description 补上了，这里要把它挂回
    // Skill 卡（而不是 seed 出一张占位 Agent 卡）。
    it("运行中的 forked skill：按 tool_use_id 把身份/进度补到 Skill 卡上", () => {
      const items = applyCLI([], {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "call_skill", name: "Skill", input: { skill: "code-review" } }],
        },
      });
      const out = settleSubagents(items, [
        { agent_id: "a386", tool_use_id: "call_skill", description: "/code-review", finished: false, total_tokens: 123_456 },
      ]);
      const card = out.find((it) => it.kind === "tool") as Extract<Item, { kind: "tool" }>;
      expect(card.subagent).toMatchObject({
        agentId: "a386",
        taskId: "a386",
        status: "running",
        taskType: "local_agent",
        description: "/code-review",
      });
      expect(card.subagent?.usage?.consumedTokens).toBe(123_456);
      expect(subagentsOnly(out).map((e) => e.label)).toEqual(["/code-review"]);
    });

    // 完整回放路径：state 带 tool_use_id 时 seedMissingSubagents 不能再补一张占位卡。
    it("itemsFromTranscript 回放 forked skill 不产生占位卡", () => {
      const out = itemsFromTranscript(
        {
          lines: [
            {
              type: "assistant",
              message: {
                role: "assistant",
                content: [{ type: "tool_use", id: "call_skill", name: "Skill", input: { skill: "code-review" } }],
              },
            },
          ],
          rows: [0],
          subagents: [
            { agent_id: "a386", tool_use_id: "call_skill", description: "/code-review", finished: false, total_tokens: 4200 },
          ],
        } as never,
        true,
      );
      const cards = out.filter((it) => it.kind === "tool") as Extract<Item, { kind: "tool" }>[];
      expect(cards.map((c) => c.name)).toEqual(["Skill"]);
      expect(cards[0].placeholder).toBeUndefined();
      expect(cards[0].subagent).toMatchObject({ agentId: "a386", status: "running", description: "/code-review" });
    });
  });
});

describe("子代理帧分流", () => {
  it("parent_tool_use_id 非空才算子代理帧，agent_id 优先作为桶键", () => {
    expect(subagentFrame({ type: "assistant", parent_tool_use_id: null })).toBeUndefined();
    expect(subagentFrame({ type: "assistant" })).toBeUndefined();
    expect(subagentFrame({ type: "assistant", parent_tool_use_id: "toolu_01", agent_id: "task-1" })).toEqual({
      agentId: "task-1",
      toolUseId: "toolu_01",
    });
    // 没有 agent_id 时用 tool_use_id 兜底，至少能分到一个桶里。
    expect(subagentFrame({ type: "user", parent_tool_use_id: "toolu_02" })).toEqual({
      agentId: "toolu_02",
      toolUseId: "toolu_02",
    });
  });
});

describe("tool_progress", () => {
  beforeEach(() => __resetIds());

  it("只更新卡片的已跑秒数，不产生新消息", () => {
    let items = applyCLI([], {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "sleep 60" } }] },
    });
    items = applyCLI(items, { type: "tool_progress", tool_use_id: "tu1", tool_name: "Bash", elapsed_time_seconds: 12 });
    expect(items).toHaveLength(1);
    expect((items[0] as Extract<Item, { kind: "tool" }>).progress).toBe(12);
  });

  it("对不上的 tool_use_id 直接忽略", () => {
    const items = applyCLI([], { type: "tool_progress", tool_use_id: "nope", elapsed_time_seconds: 3 });
    expect(items).toEqual([]);
  });
});

describe("回显去重不吞相邻消息", () => {
  it("上一条是没有回复的用户消息时，带附件的下一条仍要保留", () => {
    // 上一轮被中断（没有 assistant 行），最后一条仍是 user。
    let items: Item[] = appendUser([], "上一句");
    items = appendUser(items, "看看这张图\n附件：a.png");
    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "看看这张图" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } },
        ],
      },
    });
    // 回显与第 2 条重复 → 丢弃；第 1 条不能被牵连，也不能多出第 3 条。
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ text: "上一句" });
    expect(items[1]).toMatchObject({ text: "看看这张图\n附件：a.png" });
  });

  it("提示词不同的附件消息不会被当成上一条的回显", () => {
    let items: Item[] = appendUser([], "旧的一句\n附件：old.png");
    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "text", text: "全新的一句" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } },
        ],
      },
    });
    expect(items).toHaveLength(2);
    const second = items[1];
    expect(second.kind === "user" ? second.text : "").toContain("全新的一句");
  });
});

describe("多 tool_result 共用一条消息", () => {
  it("消息级 tool_use_result 只挂到唯一的那个结果上", () => {
    let items: Item[] = [];
    items = applyCLI(items, {
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu1", name: "Edit", input: { file_path: "/a.go", old_string: "a", new_string: "b" } },
          { type: "tool_use", id: "tu2", name: "Edit", input: { file_path: "/b.go", old_string: "c", new_string: "d" } },
        ],
      },
    });
    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu1", content: "ok" },
          { type: "tool_result", tool_use_id: "tu2", content: "ok" },
        ],
      },
      tool_use_result: { structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-a", "+b"] }] },
    });
    const tools = items.filter((i): i is Extract<Item, { kind: "tool" }> => i.kind === "tool");
    expect(tools).toHaveLength(2);
    // 两个结果同属一条消息时，结构化补丁不该被复制到两张卡片上。
    expect(tools[0].structured).toBeUndefined();
    expect(tools[1].structured).toBeUndefined();
  });
});

describe("流式气泡不在末尾时也要被替换", () => {
  it("增量与完整消息之间插入 system 行，正文不会显示两遍", () => {
    let items: Item[] = [];
    // 逐字增量
    items = applyCLI(items, {
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "你好" } },
    });
    // 中间插一条 system 行（hook 输出 / compact 提示）
    items = applyCLI(items, { type: "system", subtype: "hook", content: "hook output" });
    // 完整消息到达
    items = applyCLI(items, {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "你好，世界" }] },
    });

    const assistants = items.filter((i) => i.kind === "assistant");
    expect(assistants).toHaveLength(1);
    expect(assistants[0]).toMatchObject({ text: "你好，世界", streaming: false });
    // 半截气泡不能残留
    expect(items.some((i) => i.kind === "assistant" && i.streaming)).toBe(false);
  });
});

// 「本轮 tok」贴在哪条回答上。
//
// **用户截图报过的 bug**：插话之后冒出一行「23:42 · 本轮 10.4M tok」，而它挂在中途
// 一条过渡正文下面、这一轮明明还在跑。根因是 `stampTurnUsage` 不知道「这条 result 是
// 交棒」（只给被打断的那半截作个了结），照旧把用量贴到了「本轮最后一条回答」上。
describe("轮末用量贴在哪条回答上", () => {
  const usage = { contextTokens: 1000, turnInputTokens: 10_000, outputTokens: 500 };

  it("正常收尾：贴在最后一条回答上", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "问" },
      { id: "a1", seq: 0, ts: 0, kind: "assistant", text: "先说一句", streaming: false },
      { id: "a2", seq: 0, ts: 0, kind: "assistant", text: "答完了", streaming: false },
    ];
    const out = stampTurnUsage(items, { durationMs: 9000, usage });
    expect(out.filter((it) => it.kind === "assistant" && it.turn !== undefined)).toHaveLength(1);
    expect((out[2] as Extract<Item, { kind: "assistant" }>).turn).toMatchObject({ durationMs: 9000 });
  });

  it("交棒：一条都不贴（这一轮还在跑）", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "问" },
      { id: "a1", seq: 0, ts: 0, kind: "assistant", text: "说到一半", streaming: false },
      { id: "u2", seq: 0, ts: 0, kind: "user", text: "插话", interjected: true },
    ];
    const out = stampTurnUsage(items, { durationMs: 183_000, usage }, { handoff: true });
    expect(out.some((it) => it.kind === "assistant" && it.turn !== undefined)).toBe(false);
  });

  // 起点必须在本轮内：纯工具回合（只有工具调用、没有正文）不能把上一回合的答案
  // 挂上这一回合的耗时。
  it("本轮没有回答时不往上一轮上贴", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "第一问" },
      { id: "a1", seq: 0, ts: 0, kind: "assistant", text: "第一答", streaming: false },
      { id: "u2", seq: 0, ts: 0, kind: "user", text: "第二问" },
      { id: "t1", seq: 0, ts: 0, kind: "tool", toolUseId: "tu1", name: "Bash", input: {}, doneAt: 1 },
    ];
    const out = stampTurnUsage(items, { durationMs: 5000, usage });
    expect((out[1] as Extract<Item, { kind: "assistant" }>).turn).toBeUndefined();
  });

  // **一个回合里可能来两条 result**：插话没赶上当前回合时，CLI 先把这一轮收尾、再开
  // 一段跑插话，而插话不是轮头（`turnSpans` 把它算成同一轮）。这时第二次贴要**并进
  // 已有那份**，不能换一条回答重贴——否则同一轮里挂着两行各自的分段数（实测一段
  // 150 秒的轮里写着「60s」和「90s」两行），而收起行报的是 150 秒，三处对不上。
  it("同一轮的第二条 result 并进已有那份，只留一行", () => {
    const first: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "问" },
      { id: "a1", seq: 0, ts: 0, kind: "assistant", text: "第一段结论", streaming: false },
    ];
    const once = stampTurnUsage(first, {
      durationMs: 60_000,
      usage: { contextTokens: 1000, turnInputTokens: 10_000, outputTokens: 500 },
    });
    const longer: Item[] = [
      ...once,
      { id: "u2", seq: 0, ts: 0, kind: "user", text: "顺便改一下", interjected: true },
      { id: "a2", seq: 0, ts: 0, kind: "assistant", text: "第二段结论", streaming: false },
    ];
    const twice = stampTurnUsage(longer, {
      durationMs: 90_000,
      usage: { contextTokens: 2000, turnInputTokens: 20_000, outputTokens: 800 },
    });
    const stamped = twice.filter((it) => it.kind === "assistant" && it.turn !== undefined);
    // 只剩一行（在最后那条回答上），耗时与用量都是两段之和。
    expect(stamped).toHaveLength(1);
    expect(stamped[0].id).toBe("a2");
    expect((stamped[0] as Extract<Item, { kind: "assistant" }>).turn).toMatchObject({
      durationMs: 150_000,
      usage: { turnInputTokens: 30_000, outputTokens: 1300 },
    });
    // 快照类字段不能被相加：上下文取新的那次请求（2000），不是 3000。
    expect((stamped[0] as Extract<Item, { kind: "assistant" }>).turn?.usage?.contextTokens).toBe(2000);
  });

  // **用户截图报过的 bug**：轮末的用量与时间渲染在**最新一条过渡正文**下面。
  //
  // `stampTurnUsage` 是在 `result` 到达那一刻贴的，而**那一刻的最后一条回答不一定就是
  // 结论**：CLI 会在同一轮里多次收尾（插话落在工具之间、后台任务收尾后接着跑），
  // result 之后这一轮还在吐正文——当初贴的那条就从「结论」变成了「过渡正文」，
  // 而后面真正的结论没有徽标（`carryTurnUsage` 的注释里有完整时序）。
  it("result 之后这一轮又写了正文：用量跟着搬到新的最后一条回答上", () => {
    const headers = { role: "assistant" } as const;
    const say = (text: string) => ({ type: "assistant", message: { role: headers.role, content: [{ type: "text", text }] } });
    let items = applyCLI([], { type: "user", message: { role: "user", content: "做点事" } }, 1000);
    items = applyCLI(items, say("过渡一："), 1100);
    // 这一轮中途收了一次尾（后台任务收尾 / 插话落在工具之间）
    items = applyCLI(items, {
      type: "result", subtype: "success", is_error: false, duration_ms: 180_000,
      usage: { input_tokens: 14_000_000, output_tokens: 700_000 },
    }, 1200);
    // 但这一轮没有结束，又接着写正文与工具
    items = applyCLI(items, say("现在更新坑库文档："), 1300);
    items = applyCLI(items, {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", id: "tu_edit", name: "Edit", input: { file_path: "x" } }] },
    }, 1400);
    items = applyCLI(items, {
      type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_edit", content: "ok" }] },
    }, 1500);
    const answers = items.filter((it): it is Extract<Item, { kind: "assistant" }> => it.kind === "assistant");
    // 徽标只在最后一条（过渡正文上没有）。
    expect(answers.map((a) => a.turn !== undefined)).toEqual([false, true]);
    expect(answers[1].turn).toMatchObject({ durationMs: 180_000 });
    // 真正的收尾再来一条 result：仍然只有一行，数值是两段之和（与收起行同口径）。
    items = applyCLI(items, {
      type: "result", subtype: "success", is_error: false, duration_ms: 120_000,
      usage: { input_tokens: 15_000_000, output_tokens: 800_000 },
    }, 1600);
    const final = items.filter((it): it is Extract<Item, { kind: "assistant" }> => it.kind === "assistant");
    expect(final.filter((a) => a.turn !== undefined)).toHaveLength(1);
    expect(final[1].turn).toMatchObject({ durationMs: 300_000 });
    expect(turnSpans(items, true)).toHaveLength(1);
  });

  // 反过来：这一轮**确实**收尾了（最后一条回答之后没有新正文），徽标就留在它身上。
  it("收尾之后再没有新正文时徽标不动", () => {
    let items = applyCLI([], { type: "user", message: { role: "user", content: "问" } }, 1000);
    items = applyCLI(items, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "答" }] } }, 1100);
    items = applyCLI(items, {
      type: "result", subtype: "success", is_error: false, duration_ms: 9000, usage: { input_tokens: 100, output_tokens: 20 },
    }, 1200);
    const answers = items.filter((it): it is Extract<Item, { kind: "assistant" }> => it.kind === "assistant");
    expect(answers).toHaveLength(1);
    expect(answers[0].turn).toMatchObject({ durationMs: 9000 });
  });

  // 搬运本身要幂等、只在真的需要时才造新数组：`applyAssistant` 每一帧都调它，
  // 每次都重建消息流等于把流式渲染的 memo 全废掉。
  it("已在正确位置时不改数组引用", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "问" },
      { id: "a1", seq: 0, ts: 0, kind: "assistant", text: "过渡", streaming: false },
      {
        id: "a2", seq: 0, ts: 0, kind: "assistant", text: "结论", streaming: false,
        turn: { durationMs: 9000, usage: { contextTokens: 100, turnInputTokens: 500, outputTokens: 50 } },
      },
    ];
    expect(carryTurnUsage(items)).toBe(items);
  });

  // 流式中的那条不算「有正文」：光标还在闪，搬过去等于挂在半句话上。
  it("流式中的回答不接收徽标", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "问" },
      {
        id: "a1", seq: 0, ts: 0, kind: "assistant", text: "结论", streaming: false,
        turn: { durationMs: 9000, usage: { contextTokens: 100, turnInputTokens: 500, outputTokens: 50 } },
      },
      { id: "a2", seq: 0, ts: 0, kind: "assistant", text: "还在写", streaming: true },
    ];
    const out = carryTurnUsage(items);
    expect(out).toBe(items);
  });

  // **不越过这一段的最后一条「交棒」 result**（用户截图报的「轮末用量跟着最新的
  // 过渡正文走」，插话与模型提问的回答都会触发）。
  //
  // 交棒 = 插话没赶上当前回合，CLI 先把这一段收尾、几十毫秒后另开一段跑插话
  // （判据见 `lib/turnBounds.handoffResult`）。那之后吐的正文属于新的一段，
  // 把上一段的徽标搬过去就是「轮末用量挂在中途的过渡正文下面」。
  it("交棒 result 之后的新正文不接走徽标", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "问" },
      {
        id: "a1", seq: 0, ts: 0, kind: "assistant", text: "第一段结论", streaming: false,
        turn: { durationMs: 60_000, usage: { contextTokens: 1000, turnInputTokens: 10_000, outputTokens: 500 } },
      },
      { id: "u2", seq: 0, ts: 0, kind: "user", text: "插话", interjected: true },
      // 交棒：queued_turn_count > 0 + 中断形状（见 turnBounds 的两种形态）
      { id: "r1", seq: 0, ts: 0, kind: "result", durationMs: 60_000, denials: [], isError: true, subtype: "aborted_streaming", queuedTurns: 1 },
      // CLI 另开一段跑插话，吐的第一段正文
      { id: "a2", seq: 0, ts: 0, kind: "assistant", text: "接着处理插话：", streaming: false },
    ];
    const out = carryTurnUsage(items);
    expect(out).toBe(items);
  });

  // 反向：**中途收尾**（后台任务唤醒、插话吸收在工具之间）之后这一轮在同一段里接着跑，
  // 徽标本来就该跟着走到真正的结论上——挡掉它就是当初那个 bug 复发。
  it("中途 result 之后的新正文照常接走徽标", () => {
    const items: Item[] = [
      { id: "u1", seq: 0, ts: 0, kind: "user", text: "问" },
      {
        id: "a1", seq: 0, ts: 0, kind: "assistant", text: "过渡一：", streaming: false,
        turn: { durationMs: 60_000, usage: { contextTokens: 1000, turnInputTokens: 10_000, outputTokens: 500 } },
      },
      { id: "r1", seq: 0, ts: 0, kind: "result", durationMs: 60_000, denials: [], isError: false },
      { id: "a2", seq: 0, ts: 0, kind: "assistant", text: "现在更新文档：", streaming: false },
    ];
    const out = carryTurnUsage(items);
    const answers = out.filter((it): it is Extract<Item, { kind: "assistant" }> => it.kind === "assistant");
    expect(answers.map((a) => a.turn !== undefined)).toEqual([false, true]);
  });
});

describe("转录回放的回合用量", () => {
  // 转录里没有 result 行（claude 只把 result 写 stdout），重开对话时靠
  // assistant / api-request 行自己推：否则刷新后「本轮耗时 · 输出 tok」全丢。
  const lines = [
    { type: "user", timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: "第一问" } },
    { type: "api-request", timestamp: "2026-01-02T00:00:01.000Z" },
    {
      type: "assistant",
      timestamp: "2026-01-02T00:00:03.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "先看代码" },
          { type: "tool_use", id: "tu1", name: "Read", input: {} },
        ],
        usage: { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
      },
    },
    {
      type: "user",
      timestamp: "2026-01-02T00:00:04.000Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "ok" }] },
    },
    { type: "api-request", timestamp: "2026-01-02T00:00:05.000Z" },
    {
      type: "assistant",
      timestamp: "2026-01-02T00:00:09.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "答案是 42" }],
        usage: { input_tokens: 300, output_tokens: 900, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    },
    { type: "user", timestamp: "2026-01-02T00:00:20.000Z", message: { role: "user", content: "第二问" } },
    { type: "api-request", timestamp: "2026-01-02T00:00:21.000Z" },
    {
      type: "assistant",
      timestamp: "2026-01-02T00:00:23.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "第二个答案" }],
        usage: { input_tokens: 10, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    },
  ];

  it("按「提问 → 本轮最后一条回答」推导耗时与本轮消耗", () => {
    const turns = turnsFromTranscript(lines);
    expect(turns).toHaveLength(2);
    // 第一轮有两次请求（一次工具调用 + 一次回答）：耗时/输入/输出都取这一轮的和，
    // 上下文仍是最新那次请求的（100 + 900 + 0 = 1000… 见下一条断言）。
    expect(turns[0].turn).toMatchObject({
      durationMs: 9000,
      usage: { outputTokens: 1100, turnInputTokens: 1300, apiMs: 6000 },
    });
    // 第二轮只有一次请求：00:00:20 → 00:00:23 = 3s。
    expect(turns[1].turn).toMatchObject({ durationMs: 3000, usage: { outputTokens: 40, turnInputTokens: 10, apiMs: 2000 } });
    expect(turns[1].ts).toBe(Date.parse("2026-01-02T00:00:23.000Z"));
  });

  it("工具回包与本地命令回显不算新的一轮", () => {
    const turns = turnsFromTranscript([
      ...lines.slice(0, 5),
      {
        type: "user",
        timestamp: "2026-01-02T00:00:06.000Z",
        message: { role: "user", content: "<local-command-stdout>Set model</local-command-stdout>" },
      },
      ...lines.slice(5, 6),
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0].turn.durationMs).toBe(9000);
  });

  // 只发了图片/PDF 的提问没有 text block，但它照样是「一轮的开始」：
  // 不认的话这一轮的用量会被并进上一轮（lib/usage.ts 的同名判定早已按这个口径）。
  it("只发图片的提问也算新的一轮", () => {
    const turns = turnsFromTranscript([
      { type: "user", timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: "第一问" } },
      { type: "api-request", timestamp: "2026-01-02T00:00:01.000Z" },
      {
        type: "assistant",
        timestamp: "2026-01-02T00:00:02.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "第一答" }],
          usage: { input_tokens: 100, output_tokens: 10 },
        },
      },
      {
        type: "user",
        timestamp: "2026-01-02T00:00:10.000Z",
        message: {
          role: "user",
          content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }],
        },
      },
      { type: "api-request", timestamp: "2026-01-02T00:00:11.000Z" },
      {
        type: "assistant",
        timestamp: "2026-01-02T00:00:13.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "第二答" }],
          usage: { input_tokens: 7, output_tokens: 3 },
        },
      },
    ]);
    expect(turns).toHaveLength(2);
    // 第二轮只算它自己的用量（1s），不把第一轮的和算进来。
    expect(turns[1].turn).toMatchObject({ durationMs: 3000, usage: { turnInputTokens: 7, outputTokens: 3 } });
  });

  // 没有 usage 的 assistant 行同样是「这次请求结束了」：不清掉 api-request，
  // 下一个回答的 API 耗时会把两次请求的时间都算进去。
  it("assistant 行没有 usage 时也结束这次请求", () => {
    const turns = turnsFromTranscript([
      { type: "user", timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: "问" } },
      { type: "api-request", timestamp: "2026-01-02T00:00:01.000Z" },
      {
        type: "assistant",
        timestamp: "2026-01-02T00:00:02.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "半条" }] },
      },
      { type: "api-request", timestamp: "2026-01-02T00:00:05.000Z" },
      {
        type: "assistant",
        timestamp: "2026-01-02T00:00:07.000Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "答案" }],
          usage: { input_tokens: 1, output_tokens: 2 },
        },
      },
    ]);
    expect(turns).toHaveLength(1);
    // 07 - 05，而不是 07 - 01。
    expect(turns[0].turn.usage?.apiMs).toBe(2000);
  });

  it("转录被截断（首轮没有提问时间）时整轮跳过，不编耗时", () => {
    const turns = turnsFromTranscript(lines.slice(1));
    // 第一条提问被截掉 → 第一个回答没有回合起点，只能推出第二轮。
    expect(turns).toHaveLength(1);
    expect(turns[0].turn.durationMs).toBe(3000);
  });

  it("贴回消息列表时只贴在每轮最后一条回答上", () => {
    let items: Item[] = [];
    for (const line of lines) {
      const rec = line as { timestamp?: string };
      items = applyCLI(items, line, Date.parse(rec.timestamp ?? ""));
    }
    const stamped = attachTurnUsage(items, turnsFromTranscript(lines));
    const answers = stamped.filter((i): i is Extract<Item, { kind: "assistant" }> => i.kind === "assistant");
    // 「先看代码」是本轮的过渡正文，不该带用量。
    expect(answers[0].turn).toBeUndefined();
    expect(answers[1].turn).toMatchObject({ durationMs: 9000 });
    expect(answers[2].turn).toMatchObject({ durationMs: 3000 });
  });

  // **同一条 assistant 消息在转录里会写成好几行**：CLI 按内容块一行一行落盘，
  // 每行都带**整条 message 的 usage**（实测一份真实转录 546 条 assistant 行只有
  // 327 个 `message.id`，同一条最多 4 行，usage 逐字相同）。
  //
  // 按行累加的话，回放算出来的「本轮消耗」是真实值的 1.5–2.3 倍——用户看到的就是
  // 「回答下面那行 1.4M tok，刷新之后变成 2.6M」（截图报过）。会话累计同理，而且
  // 它还会随 `PATCH /api/conversations {usage}` 把虚高的数写回磁盘，之后每次都错。
  //
  // 实时路径不受影响：它按 `result.usage`（CLI 已经去重过的整轮汇总）累加。
  it("同一条消息写多行时只算一次（否则刷新后本轮消耗翻倍）", () => {
    const usage = { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 };
    const dup = [
      { type: "user", timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: "问" } },
      { type: "api-request", timestamp: "2026-01-02T00:00:01.000Z" },
      // 同一条消息的三行（每行一个内容块），usage 完全一样。
      {
        type: "assistant",
        timestamp: "2026-01-02T00:00:03.000Z",
        message: { id: "msg_1", role: "assistant", content: [{ type: "thinking", thinking: "想" }], usage },
      },
      {
        type: "assistant",
        timestamp: "2026-01-02T00:00:03.000Z",
        message: { id: "msg_1", role: "assistant", content: [{ type: "text", text: "正文" }], usage },
      },
      {
        type: "assistant",
        timestamp: "2026-01-02T00:00:03.000Z",
        message: { id: "msg_1", role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Read", input: {} }], usage },
      },
    ];
    const turns = turnsFromTranscript(dup);
    expect(turns).toHaveLength(1);
    // 只算一次：输入 100 + 缓存 900，输出 200。
    expect(turns[0].turn.usage).toMatchObject({ turnInputTokens: 1000, outputTokens: 200 });

    const snap = usageFromTranscript(dup);
    expect(snap?.sessionInputTokens).toBe(1000);
    expect(snap?.sessionOutputTokens).toBe(200);
    expect(snap?.turnInputTokens).toBe(1000);
    expect(snap?.contextTokens).toBe(1000);

    // 第二条消息（另一次请求）照常累加：去重只合并「同一条消息的多行」。
    const two = [
      ...dup,
      { type: "api-request", timestamp: "2026-01-02T00:00:05.000Z" },
      {
        type: "assistant",
        timestamp: "2026-01-02T00:00:07.000Z",
        message: {
          id: "msg_2",
          role: "assistant",
          content: [{ type: "text", text: "答" }],
          usage: { input_tokens: 7, output_tokens: 3 },
        },
      },
    ];
    expect(usageFromTranscript(two)?.sessionInputTokens).toBe(1007);
    expect(turnsFromTranscript(two)[0].turn.usage).toMatchObject({ turnInputTokens: 1007, outputTokens: 203 });
  });

  // 没有 `message.id` 的极老转录照旧逐行累加：宁可多算，也不能把整段历史判成 0。
  it("没有 message.id 的老转录不去重", () => {
    const snap = usageFromTranscript([
      { type: "user", timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: "问" } },
      {
        type: "assistant",
        timestamp: "2026-01-02T00:00:03.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "答" }], usage: { input_tokens: 10, output_tokens: 1 } },
      },
      {
        type: "assistant",
        timestamp: "2026-01-02T00:00:04.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "答2" }], usage: { input_tokens: 20, output_tokens: 2 } },
      },
    ]);
    expect(snap?.sessionInputTokens).toBe(30);
  });

  // **用户截图报过的 bug**：同一份对话，实时有「本轮 tok」、刷新之后没了。
  //
  // `turnsFromTranscript` 的 `ts` 取的是该轮**最后一条 assistant 行**的时刻，而那一行
  // 经常是 `tool_use`（这一轮以工具调用收尾、没有收束正文）。按 `ts` 精确匹配的话，
  // 那条时刻落在工具卡片上，列表里没有任何 `assistant` 条目带这个 `ts` → 整轮丢数。
  it("本轮回合最后一条是 tool_use 时，用量贴在最后一条有正文的回答上", () => {
    const toolLast = [
      { type: "user", timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: "问" } },
      {
        type: "assistant",
        timestamp: "2026-01-02T00:00:03.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "先看代码" },
            { type: "tool_use", id: "tu1", name: "Bash", input: {} },
          ],
          usage: { input_tokens: 10, output_tokens: 40 },
        },
      },
      // 这一行的 tool_result 还没来（回合被打断 / 转录截到一半）——锚点就是上面那条。
      { type: "api-request", timestamp: "2026-01-02T00:00:09.000Z" },
      {
        type: "assistant",
        timestamp: "2026-01-02T00:00:12.000Z",
        message: { role: "assistant", content: [{ type: "tool_use", id: "tu2", name: "Bash", input: {} }], usage: { input_tokens: 10, output_tokens: 20 } },
      },
    ];
    let items: Item[] = [];
    for (const line of toolLast) {
      const rec = line as { timestamp?: string };
      items = applyCLI(items, line, Date.parse(rec.timestamp ?? ""));
    }
    const stamped = attachTurnUsage(items, turnsFromTranscript(toolLast));
    const answers = stamped.filter((it): it is Extract<Item, { kind: "assistant" }> => it.kind === "assistant");
    // 最后一条有正文的回答拿到了用量（以前这里是空的）。耗时按这一轮最后一条
    // assistant 行（00:00:12）减提问时刻（00:00:00）算。
    expect(answers[0].turn).toMatchObject({ durationMs: 12000 });
  });

  // **会话还在跑时不盖轮末用量**（用户截图报的「对话还没结束就冒出了轮末用量与时间」）。
  //
  // `turnsFromTranscript` 的 `closeTurn()` 在行扫完时**无条件**收尾，转录最后那一轮
  // 其实还没结束；回合进行中任何一次转录重读都会把「到目前为止的累计」贴上去，
  // 挂着的那条只是过渡正文。`running` 为真时最后一轮跳过，前面的轮照常。
  it("会话还在跑时最后一轮不贴用量", () => {
    const twoTurns = [
      { type: "user", timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: "第一问" } },
      {
        type: "assistant",
        timestamp: "2026-01-02T00:00:03.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "第一答" }], usage: { input_tokens: 10, output_tokens: 40 } },
      },
      { type: "user", timestamp: "2026-01-02T00:00:10.000Z", message: { role: "user", content: "第二问" } },
      {
        type: "assistant",
        timestamp: "2026-01-02T00:00:14.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "正在写" }], usage: { input_tokens: 5, output_tokens: 9 } },
      },
    ];
    let items: Item[] = [];
    for (const line of twoTurns) {
      const rec = line as { timestamp?: string };
      items = applyCLI(items, line, Date.parse(rec.timestamp ?? ""));
    }
    const turns = turnsFromTranscript(twoTurns);
    expect(turns).toHaveLength(2);
    const idle = attachTurnUsage(items, turns);
    // 空闲：两轮都贴。
    expect(idle.filter((it) => it.kind === "assistant" && it.turn !== undefined)).toHaveLength(2);
    const running = attachTurnUsage(items, turns, true);
    const stamped = running.filter(
      (it): it is Extract<Item, { kind: "assistant" }> => it.kind === "assistant" && it.turn !== undefined,
    );
    // 还在跑：只有第一轮那份，最后一条（未收尾的那一轮）一条都不贴。
    expect(stamped).toHaveLength(1);
    expect(stamped[0].text).toBe("第一答");
  });
});

describe("用户中断", () => {
  const marker = (text = "[Request interrupted by user]") => ({
    type: "user",
    message: { role: "user", content: [{ type: "text", text }] },
  });
  const interruptedResult = {
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    result: "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null",
  };

  it("识别 CLI 的三种中断标记形态", () => {
    expect(isInterruptMarker("[Request interrupted by user]")).toBe(true);
    expect(isInterruptMarker("[Request interrupted by user for tool use]")).toBe(true);
    expect(isInterruptMarker("[Request interrupted: the session ended before this agent finished.]")).toBe(true);
    expect(isInterruptMarker("[Agent call interrupted: the process stopped]")).toBe(true);
    // 用户正文里提到这句话不是标记。
    expect(isInterruptMarker("为什么会出现 [Request interrupted by user]？")).toBe(false);
    expect(isInterruptMarker("普通消息")).toBe(false);
  });

  // CLI 把中断标记写成一条 user 消息：渲染成气泡等于让用户以为自己发过这句。
  it("中断标记不生成用户气泡，而是一条中性的「已中断」", () => {
    const items = applyCLI(applyCLI([], marker()), assistantText("半截回答"));
    expect(items.filter((i) => i.kind === "user")).toHaveLength(0);
    expect(items[0]).toMatchObject({
      kind: "interrupt",
      marker: "[Request interrupted by user]",
      reason: "user",
    });
  });

  it("连续中断只留一条标记", () => {
    let items = applyCLI([], marker());
    items = applyCLI(items, marker("[Request interrupted by user for tool use]"));
    expect(items.filter((i) => i.kind === "interrupt")).toHaveLength(1);
  });

  it("标记按来源分类：用户 / 会话被结束 / 子代理", () => {
    const cases: Array<[string, string]> = [
      ["[Request interrupted by user]", "user"],
      ["[Request interrupted by user for tool use]", "user"],
      ["[Request interrupted: the session ended before this agent finished.]", "session"],
      ["[Agent call interrupted: the process stopped]", "agent"],
    ];
    for (const [text, reason] of cases) {
      const items = applyCLI([], marker(text));
      expect(items[0]).toMatchObject({ kind: "interrupt", reason });
    }
  });

  // 中断时上一轮的流式气泡通常没有完整 assistant 消息来收尾：光标不能永远在闪。
  it("中断的回合结束时收起流式光标", () => {
    let items = applyCLI([], delta("写到一半"));
    expect(items[0]).toMatchObject({ kind: "assistant", streaming: true });
    items = applyCLI(items, marker());
    items = applyCLI(items, interruptedResult);
    expect(items[0]).toMatchObject({ kind: "assistant", streaming: false });
  });

  // 中断时 CLI 的 result 是 is_error + error_during_execution，文本只有一段内部诊断。
  // 这不是失败：界面不该弹「本轮出错」，更不该把诊断糊到用户脸上。
  it("中断后的 result 不当作错误，也不显示诊断文本", () => {
    let items = applyCLI([], marker());
    items = applyCLI(items, interruptedResult);
    const result = items.find((i) => i.kind === "result");
    expect(result).toMatchObject({ kind: "result", isError: false, subtype: "interrupt" });
    expect(result?.kind === "result" && result.text).toBeUndefined();
  });

  // 真实形态：中断时 CLI **不写 result.result**，诊断只在 errors 数组里（2.1.327）。
  // 只查 result.result 会漏掉一整类——界面上照旧弹「本轮出错 + 诊断」。
  it("诊断只在 errors 里（没有 result 字段）也能认出中断", () => {
    const items = applyCLI([], {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"],
    });
    const result = items.find((i) => i.kind === "result");
    expect(result).toMatchObject({ kind: "result", isError: false, subtype: "interrupt" });
    expect(result?.kind === "result" && result.text).toBeUndefined();
  });

  // 判据②：本回合收到过中断标记，且 result 的原因就是标记本身。
  // 会话被结束 / 子代理被中断的标记不是「by user」开头，只认前缀会把它们当成失败。
  it("会话被结束 / 子代理中断的标记同样不算失败", () => {
    for (const text of [
      "[Request interrupted: the session ended before this agent finished.]",
      "[Agent call interrupted: the process stopped]",
    ]) {
      let items = applyCLI([], marker(text));
      items = applyCLI(items, {
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: text,
      });
      const result = items.find((i) => i.kind === "result");
      expect(result).toMatchObject({ kind: "result", isError: false, subtype: "interrupt" });
    }
  });

  it("诊断之外还有真实错误时，仍然算失败并显示原因", () => {
    const items = applyCLI([], {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: [
        "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null",
        "API Error: 500 internal server error",
      ],
    });
    const result = items.find((i) => i.kind === "result");
    expect(result).toMatchObject({ kind: "result", isError: true, subtype: "error_during_execution" });
    expect(result?.kind === "result" && result.text).toContain("API Error: 500");
  });

  // 诊断里 result_type 不是 user（例如 assistant 收尾）说明不是中断，不能吞。
  it("诊断不是「user 收尾」时仍算失败", () => {
    const items = applyCLI([], {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["[ede_diagnostic] result_type=assistant last_content_type=none stop_reason=end_turn"],
    });
    expect(items[0]).toMatchObject({ kind: "result", isError: true, subtype: "error_during_execution" });
  });

  it("中断之后的真正报错照旧显示", () => {
    let items = applyCLI([], marker());
    items = applyCLI(items, { type: "result", subtype: "error_during_execution", is_error: true, result: "API Error: 500" });
    expect(items[items.length - 1]).toMatchObject({ kind: "result", isError: true });
  });

  // 实测（2.1.337）：插话打断本轮时 CLI 发的 result 与用户按 Esc 的那条**逐字相同**
  // （is_error / subtype / terminal_reason / 诊断文本全都一样），只多一个
  // `queued_turn_count`。这里把它原样带进 ResultItem，`lib/turnBounds.handoffResult`
  // 靠它把这条交棒从「用户停手」里捞回来——丢了字段，收起行还会闪一下「已完成」。
  it("result 的 queued_turn_count 进 ResultItem（交棒判定要用）", () => {
    const items = applyCLI([], {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      terminal_reason: "aborted_streaming",
      // 实测真实帧里 errors 装的就是这条诊断（与用户按 Esc 的那条一字不差）。
      errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"],
      queued_turn_count: 1,
    });
    expect(items[0]).toMatchObject({ kind: "result", isError: false, subtype: "interrupt", queuedTurns: 1 });
  });

  it("队列数为 0 或缺席时不带这个字段", () => {
    for (const extra of [{ queued_turn_count: 0 }, {}]) {
      const items = applyCLI([], { type: "result", subtype: "success", ...extra });
      expect((items[0] as Extract<Item, { kind: "result" }>).queuedTurns).toBeUndefined();
    }
  });
});

describe("上游 API 错误", () => {
  // CLI 把「API Error: …」包装成一条 assistant 消息（isApiErrorMessage），
  // 随后 result 里再给一遍同一段原因。两处都渲染等于同一句话出现两遍。
  const apiErrorAnswer = (text: string, field = "isApiErrorMessage") => ({
    type: "assistant",
    [field]: true,
    message: { role: "assistant", content: [{ type: "text", text }] },
  });

  it("API 错误消息带 apiError 标记（camel / snake 两种写法都认）", () => {
    for (const field of ["isApiErrorMessage", "is_api_error_message"]) {
      const items = applyCLI([], apiErrorAnswer("API Error: 500 internal server error", field));
      expect(items[0]).toMatchObject({ kind: "assistant", apiError: true });
    }
  });

  it("result 的原因已被上面那条错误消息展示过时不再重复", () => {
    let items = applyCLI([], apiErrorAnswer("API Error: 500 internal server error"));
    items = applyCLI(items, {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      result: "API Error: 500 internal server error",
    });
    const result = items.find((i) => i.kind === "result");
    expect(result).toMatchObject({ kind: "result", isError: true });
    expect(result?.kind === "result" && result.text).toBeUndefined();
  });

  it("普通回答里恰好有同样的字时，result 的原因照旧显示", () => {
    let items = applyCLI([], assistantText("API Error: 500 internal server error"));
    items = applyCLI(items, {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      result: "API Error: 500 internal server error",
    });
    const result = items.find((i) => i.kind === "result");
    expect(result?.kind === "result" && result.text).toBe("API Error: 500 internal server error");
  });

  it("只有 result 没有上面那条消息时，原因照旧显示", () => {
    const items = applyCLI([], {
      type: "result",
      subtype: "success",
      is_error: true,
      result: "API Error: 429 rate limit",
    });
    expect(items[0]).toMatchObject({ kind: "result", isError: true, text: "API Error: 429 rate limit" });
  });
});

describe("appendPromptEcho（别的设备发的提示词）", () => {
  // CLI 不回显 stdin 里的消息，而气泡是发送方本地乐观插入的：不补这一步，
  // 另一台设备上只会看到模型突然开始思考。
  it("补一条用户气泡，带上附件名", () => {
    const items = appendPromptEcho([], { text: "跑一遍测试", files: ["a.log"] });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "user", text: "跑一遍测试\n附件：a.log" });
  });

  it("已有同一条（本机自己发的也收到广播）时不重复", () => {
    const local = appendUser([], "跑一遍测试");
    expect(appendPromptEcho(local, { text: "跑一遍测试" })).toBe(local);
  });

  it("只有图片时按图片成条", () => {
    const image = { name: "a.png", mediaType: "image/png", data: "AAAA" };
    const items = appendPromptEcho([], { text: "", images: [image] });
    expect(items[0]).toMatchObject({ kind: "user", text: "", images: [image] });
  });

  it("空载荷原样返回", () => {
    const items: Item[] = [];
    expect(appendPromptEcho(items, { text: "", files: [], images: [] })).toBe(items);
  });

  // 用户报的：IM 里只发图片或只发附件（没有文字）时，用户气泡不渲染，刷新才出现。
  // 根因是 `samePromptEcho` 把「空正文」当通配符：`prompt === ""` 时只比
  // `startsWith("附件：")`，于是这条广播命中历史里任意一条附件气泡被整条吞掉
  // （转录回放里没有 `result` 行，往回扫会一路扫到上一轮的附件气泡）。
  // 广播的载荷是两边同一个拼法，逐字比对才对；纯图片靠「都有图」认。
  it("没有文字的纯附件消息不被历史里任意一条附件气泡吞掉", () => {
    const old: Item = { id: "old-1", seq: 0, ts: 0, kind: "user", text: "附件：旧包.fpk" };
    const items = appendPromptEcho([old], { text: "", files: ["新包.fpk"] });
    expect(items.filter((i) => i.kind === "user").map((i) => (i as Extract<Item, { kind: "user" }>).text)).toEqual([
      "附件：旧包.fpk",
      "附件：新包.fpk",
    ]);
  });

  it("没有文字的纯图片消息不被历史里任意一条附件气泡吞掉", () => {
    const old: Item = { id: "old-1", seq: 0, ts: 0, kind: "user", text: "附件：旧包.fpk" };
    const image = { name: "a.png", mediaType: "image/png", data: "AAAA" };
    const items = appendPromptEcho([old], { text: "", images: [image] });
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ kind: "user", text: "", images: [image] });
  });

  // 本机发过同一条附件、自己也收到广播：要能认出是同一条。
  it("本机发的同一条纯附件消息仍然去重", () => {
    const local = appendUser([], "附件：a.fpk");
    expect(appendPromptEcho(local, { text: "", files: ["a.fpk"] })).toBe(local);
  });

  // 转录回放里没有 `result` 行，`result` 划的轮边界永远触发不到：上一条历史
  // 附件气泡不能把这一条广播吞掉（上面的 `old` 就是回放出来的那一类）。
  it("回放历史（无 result 行）里的纯图片气泡不被新广播吞掉", () => {
    const old: Item = { id: "old-1", seq: 0, ts: 0, kind: "user", text: "", images: [{ name: "旧.png", mediaType: "image/png", data: "AAAA" }] };
    const image = { name: "a.png", mediaType: "image/png", data: "BBBB" };
    const items = appendPromptEcho([old], { text: "", images: [image] });
    expect(items).toHaveLength(2);
  });

  // 用户第二轮报的：历史回放之后，**文字也一样**的新广播同样被旧气泡吞掉。
  // QQ 表情包的占位文本每条都相同（`<faceType=6,…>`），同一个文件连发两次附件名
  // 也一样——逐字比对就会命中历史里那条（它没有 `echoed` 标记，但也不是本机插入的）。
  // 去重只能认 `local`（本机乐观插入的那条）。
  it("历史里已有同样文本（表情包占位 / 同名附件）也不吞新广播", () => {
    const face = '<faceType=6,faceId="0",ext="eyJ0ZXh0IjoiIn0=">';
    const old: Item = {
      id: "old-1", seq: 0, ts: 0, kind: "user", text: face,
      images: [{ name: "a.jpg", mediaType: "image/jpeg", data: "AAAA" }],
    };
    const items = appendPromptEcho([old], { text: face, images: [{ name: "b.jpg", mediaType: "image/jpeg", data: "BBBB" }] });
    expect(items).toHaveLength(2);
  });

  it("历史里已有同名附件也不吞新广播", () => {
    const old: Item = { id: "old-1", seq: 0, ts: 0, kind: "user", text: "附件：same.fpk" };
    const items = appendPromptEcho([old], { text: "", files: ["same.fpk"] });
    expect(items).toHaveLength(2);
  });

  it("本机乐观插入的同名/同文本气泡仍然去重", () => {
    const face = '<faceType=6,faceId="0",ext="eyJ0ZXh0IjoiIn0=">';
    const local = appendUser([], face, [{ name: "a.jpg", mediaType: "image/jpeg", data: "AAAA" }]);
    expect(appendPromptEcho(local, { text: face, images: [{ name: "a.jpg", mediaType: "image/jpeg", data: "AAAA" }] })).toBe(local);
  });

  // 别的设备「立即插话」发来的那一句：标记必须跟着走，否则收到的一方会把它当成
  // 新的一轮，把发送方那一轮的思考劈成两半。
  it("插话带上 interjected 标记", () => {
    const items = appendPromptEcho([], { text: "顺便看一下日志", interjected: true });
    expect(items[0]).toMatchObject({ kind: "user", interjected: true });
  });

  it("普通消息不带这个标记", () => {
    const items = appendPromptEcho([], { text: "跑一遍测试" });
    expect(items[0].kind === "user" && items[0].interjected).toBeFalsy();
  });

  // 发送方自己也会收到自己的广播，靠「本机气泡命中」丢弃。但补进来的 echo 不能
  // 反过来参与这条去重：同一个设备连发两次「继续」，第二条广播会命中第一条补进来的
  // 气泡被吞掉，另一台设备上就少一条。
  it("别的设备连发两次同一句话：本机补两条", () => {
    let items: Item[] = [];
    items = appendPromptEcho(items, { text: "继续" });
    items = appendPromptEcho(items, { text: "继续" });
    expect(items.filter((i) => i.kind === "user")).toHaveLength(2);
    expect(items.filter((i) => i.kind === "user" && i.echoed)).toHaveLength(2);
  });

  it("本机发的那条仍然去重（发送方也会收到自己的广播）", () => {
    let items = appendUser([], "继续");
    items = appendPromptEcho(items, { text: "继续" });
    expect(items.filter((i) => i.kind === "user")).toHaveLength(1);
    expect(items.some((i) => i.kind === "user" && i.echoed)).toBe(false);
  });

  // 迟连上来的连接从 session.snapshot 重发 prompt.echo（id = 转录 user 行 uuid）：
  // 转录回放里已经有同一行（rowKey 相同）时不能再补一条；旧历史里同文本的气泡
  // 不共享这个 uuid，不能拦住新广播。
  it("带 id 的 echo 命中同 uuid 的转录行时不重复", () => {
    const row: Item = { id: "row-1", seq: 0, ts: 1000, kind: "user", text: "高清修复一下", rowKey: "u-1" };
    expect(appendPromptEcho([row], { id: "u-1", text: "高清修复一下" })).toEqual([row]);
  });

  it("带 id 的 echo 不被历史里同文本的旧气泡吞掉，并记下 rowKey 与发出时刻", () => {
    const old: Item = { id: "old-1", seq: 0, ts: 0, kind: "user", text: "高清修复一下" };
    const items = appendPromptEcho([old], { id: "u-2", text: "高清修复一下", at: 123456 });
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ kind: "user", rowKey: "u-2", ts: 123456, echoed: true });
  });

  // 发送方自己的本机气泡也补记 uuid：轮末 result 之后重连、快照重发同一条 echo 时
  // `local` 匹配已跨过轮边界，只能靠 `rowKey` 认回，不然会多补一条气泡。
  it("本机气泡命中带 id 的 echo 时补记 rowKey，之后重发同 id 不再重复", () => {
    const local = appendUser([], "继续");
    const tagged = appendPromptEcho(local, { id: "u-local", text: "继续" });
    expect(tagged).toHaveLength(1);
    expect(tagged[0]).toMatchObject({ kind: "user", text: "继续", local: true, rowKey: "u-local" });
    // 轮末 result（不在 5 秒宽限内）之后再收到同一条 echo：靠 rowKey 去重。
    const afterResult: Item[] = [...tagged, { id: "r", seq: 1, ts: 0, kind: "result" }];
    expect(appendPromptEcho(afterResult, { id: "u-local", text: "继续" })).toBe(afterResult);
  });
});

describe("applyCLI 跳过 sidechain / meta 行", () => {
  // 转录回放是逐行喂进来的：CLI 会给同一句话补一条 isMeta 的伴随行
  // （turnCompanion，把附图写成 `[Image: source: …]`）。不挡的话它会变成一个
  // 用户气泡，轮次刻度也跟着多一格。
  function userRow(text: string, extra: Record<string, unknown> = {}) {
    return { type: "user", message: { role: "user", content: [{ type: "text", text }] }, ...extra };
  }

  it("isMeta 的伴随行不进消息流", () => {
    let items = applyCLI([], userRow("看这张图"));
    items = applyCLI(items, userRow("[Image: source: /tmp/a.png]", { isMeta: true, turnCompanion: true }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "user", text: "看这张图" });
  });

  it("isSidechain 的帧同样不进主消息流", () => {
    const items = applyCLI([], userRow("子代理说的话", { isSidechain: true }));
    expect(items).toHaveLength(0);
  });

  // **实时流上的 `isSynthetic` 就是转录里的 `isMeta`**：CLI 的 stream-json 出口把
  // `isMeta` / `isVisibleInTranscriptOnly` / `isCompactSummary` 统一映射成一个
  // `isSynthetic: true`（实测 2.1.337）。模型调用 `Skill` 之后，技能正文在转录里是
  // `isMeta: true` 的 user 行、在实时帧上是 `isSynthetic: true` 的 user 行——只认
  // `isMeta` 的话，那条正文会被当作用户消息插一个气泡，而刷新之后（转录回放）又
  // 消失。用户看到的就是「技能内容被当成用户消息渲染成气泡，刷新后会消失」。
  it("实时流的 isSynthetic 帧不进消息流（技能正文走这条路）", () => {
    const skillBody =
      "Base directory for this skill: /tmp/claude-777/bundled-skills/2.1.337/claude-api\n\n" +
      "# Building LLM-Powered Applications with Claude\n\n…";
    let items = applyCLI([], userRow("用一下 claude-api 技能"));
    items = applyCLI(items, userRow(skillBody, { isSynthetic: true }));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "user", text: "用一下 claude-api 技能" });
  });

  // 反过来：`isSynthetic: false` 是普通用户消息（CLI 显式写 false 而不是省略）。
  it("isSynthetic:false 的普通提问照常渲染", () => {
    const items = applyCLI([], userRow("普通提问", { isSynthetic: false }));
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe("user");
  });
});

// 上下文压缩后 CLI 会把摘要当成一条 user 行塞回上下文（实测 2.1.329：
// `isCompactSummary: true`，转录里还多一个 `isVisibleInTranscriptOnly: true`，
// 正文开头是 "This session is being continued from a previous conversation"）。
// 它是给模型看的续接提示，不是用户说的话——不挡的话界面上就是一条占满半屏的
// 米色气泡，里面 16KB 英文摘要。
describe("压缩后的续接提示不当用户消息", () => {
  const SUMMARY =
    "This session is being continued from a previous conversation that ran out of context. " +
    "The summary below covers the earlier portion of the conversation.\n\nSummary:\n1. Primary Request";

  it("带 isCompactSummary 的整条丢掉", () => {
    const items = applyCLI([], {
      type: "user",
      isCompactSummary: true,
      message: { role: "user", content: SUMMARY },
    });
    expect(items).toHaveLength(0);
  });

  it("带 isVisibleInTranscriptOnly 的也丢掉（转录里两者同时出现）", () => {
    const items = applyCLI([], {
      type: "user",
      isCompactSummary: true,
      isVisibleInTranscriptOnly: true,
      message: { role: "user", content: SUMMARY },
    });
    expect(items).toHaveLength(0);
  });

  // 压缩正好赶上用户发消息时，CLI 把续接提示与用户那句话**拼成一条** user 行。
  // 整条丢掉等于把用户刚说的话吞了；整条显示就是一大段英文摘要。
  it("与用户那句话拼在一起时只留用户那半句", () => {
    const text =
      SUMMARY +
      "\n\nContinue the conversation from where it left off without asking the user any further questions. " +
      "Resume directly — do not acknowledge the summary, do not recap what was happening, " +
      "do not preface with \"I'll continue\" or similar. Pick up the last task as if the break never happened.\n\n" +
      "The messages after this summary are the most recent messages from before compaction, kept verbatim. " +
      "The summary was written without seeing them, so something it says has not happened yet may already have happened in them." +
      " 压缩上下文之后返回了这么一段，然后上下文占用也没小";
    const items = applyCLI([], { type: "user", message: { role: "user", content: text } });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "user", text: "压缩上下文之后返回了这么一段，然后上下文占用也没小" });
  });

  it("认不出收尾语时按整条注入处理（宁可不显示，也不糊一屏英文）", () => {
    const items = applyCLI([], {
      type: "user",
      message: { role: "user", content: SUMMARY + "\n\n（未来的版本换了措辞）" },
    });
    expect(items).toHaveLength(0);
  });

  it("普通提问照样进消息流", () => {
    const items = applyCLI([], {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "继续" }] },
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "user", text: "继续" });
  });
});

// 转录回放**不能**做回显去重：那套去重是给实时流用的（本地已经乐观插过一条气泡），
// 转录里每条 user 行都是真的发过的。而且转录没有 result 行，`echoAlreadyShown` 按
// result 划的轮边界永远触发不到，于是「上一轮说过同样一句话」会被整段历史比对吞掉
// ——实测一份真实转录里 `提交修改` 发了 4 次，回放后只剩 1 条。
describe("转录回放不做回显去重", () => {
  const opts = { replay: true } as const;
  const userRow = (text: string) => ({ type: "user", message: { role: "user", content: [{ type: "text", text }] } });
  const answer = (text: string) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });

  it("重复发送的同一句话每次都要留下", () => {
    let items: Item[] = [];
    items = applyCLI(items, userRow("提交修改"), 0, undefined, opts);
    items = applyCLI(items, answer("好"), 1000, undefined, opts);
    items = applyCLI(items, userRow("提交修改"), 2000, undefined, opts);
    items = applyCLI(items, answer("再提交"), 3000, undefined, opts);
    items = applyCLI(items, userRow("提交修改"), 4000, undefined, opts);
    expect(items.filter((i) => i.kind === "user").map((i) => i.text)).toEqual(["提交修改", "提交修改", "提交修改"]);
  });

  it("带附件的重复消息也不被吞", () => {
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } };
    const withImage = { type: "user", message: { role: "user", content: [{ type: "text", text: "看看" }, image] } };
    let items: Item[] = [];
    items = applyCLI(items, withImage, 0, undefined, opts);
    items = applyCLI(items, answer("看到了"), 1000, undefined, opts);
    items = applyCLI(items, withImage, 2000, undefined, opts);
    expect(items.filter((i) => i.kind === "user")).toHaveLength(2);
  });

  it("实时路径（不带 replay）仍然去重：本地气泡 + CLI 回显只留一条", () => {
    let items = appendUser([], "跑一遍测试");
    items = applyCLI(items, userRow("跑一遍测试"));
    expect(items).toHaveLength(1);
  });
});

// 插话发生在**回合进行中**：本地气泡后面已经跟了 thinking / tool，CLI 回显那条
// 用户消息时尾巴不是 user。原来只看最后一条，去重失效 → 回显被当成新的一条用户
// 消息插进来 → 这一轮被切成两半（前半截被当成「已完成」收起来、还冒出复制按钮）。
describe("插话回显去重（回合进行中）", () => {
  const thinking: Item = { id: "th", seq: 0, ts: 0, kind: "thinking", text: "想一下" };

  it("尾巴是过程内容时，仍能认出这条回显", () => {
    // 本地发一条、插一句，中间插进了思考。
    let items: Item[] = appendUser([], "开始干活", undefined, false);
    items = [...items, thinking];
    items = appendUser(items, "顺便看看日志", undefined, true);

    items = applyCLI(items, {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "顺便看看日志" }] },
    });

    // 没有多出第三条用户消息。
    expect(items.filter((i) => i.kind === "user")).toHaveLength(2);
  });

  it("插话之前那条的尾巴也是过程内容时同理", () => {
    let items: Item[] = appendUser([], "开始干活", undefined, false);
    items = [...items, thinking];
    items = applyCLI(items, {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "开始干活" }] },
    });
    expect(items.filter((i) => i.kind === "user")).toHaveLength(1);
  });

  // 跨过 result 就是上一轮：用户真的又说了一遍同样的话，不能被吞。
  it("不跨轮去重：上一轮说过同样的话，这一轮仍保留", () => {
    const result: Item = { id: "r1", seq: 0, ts: 0, kind: "result", durationMs: 1000 };
    let items: Item[] = appendUser([], "跑测试", undefined, false);
    items = [...items, result];
    items = applyCLI(items, {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: "跑测试" }] },
    });
    expect(items.filter((i) => i.kind === "user")).toHaveLength(2);
  });
});

// 后端 `prompt.echo` 走的是另一条去重（`appendPromptEcho`）。插话时本地气泡后面
// 已经跟上了 thinking，尾项不是 user——旧实现只看尾巴，于是广播被当成新消息补进来，
// 那条没有 interjected 标记，把这一轮切成两半。
describe("prompt.echo 插话去重（回合进行中）", () => {
  it("尾巴是 thinking 时，广播不再补一条用户消息", () => {
    let items: Item[] = appendUser([], "开始干活", undefined, false);
    items = [...items, { id: "th", seq: 0, ts: 0, kind: "thinking", text: "想一下" }];
    items = appendUser(items, "顺便看看日志", undefined, true);
    // 插话写进 stdin 之后、广播到达之前，CLI 已经在往下跑了。
    items = [...items, { id: "th2", seq: 0, ts: 0, kind: "thinking", text: "接着想" }];

    items = appendPromptEcho(items, { text: "顺便看看日志", interjected: true });
    expect(items.filter((i) => i.kind === "user")).toHaveLength(2);
  });

  it("别的设备发来的插话确实会补一条，并带上 interjected", () => {
    // 本机没有这条气泡：必须补，否则界面上只剩模型突然开始思考。
    const items = appendPromptEcho([], { text: "另一台设备插的话", interjected: true });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "user", interjected: true });
  });

  // 插话打断正在跑的回合时，CLI 几毫秒内就发交棒 result（实测 2.1.335）；
  // 广播要是排在它后面到达，没有豁免就会被 result 拦住、补出第二条气泡——
  // 转录里只有一条，刷新后又只剩一条（用户截图复现过「连发两次」）。
  it("交棒 result 刚落地时，广播仍能命中 result 之前的本地气泡", () => {
    let items: Item[] = appendUser([], "开始干活", undefined, false);
    items = appendUser(items, "顺便看看日志", undefined, true);
    // CLI 立刻中断本轮：交棒 result 在广播之前到达（ts 是刚落地的时刻）。
    items = [...items, { id: "r1", seq: 0, ts: Date.now(), kind: "result" } as Item];

    items = appendPromptEcho(items, { text: "顺便看看日志", interjected: true });
    expect(items.filter((i) => i.kind === "user")).toHaveLength(2);
  });

  // 窗口之外（result 已经不是「刚刚」）就是真正的轮边界：隔了几秒重发同一句话
  // 是用户的第二次发送，必须照常显示成两条。
  it("result 不是刚落地时照旧不跨轮，广播补成第二条", () => {
    let items: Item[] = appendUser([], "开始干活", undefined, false);
    items = appendUser(items, "顺便看看日志", undefined, true);
    items = [...items, { id: "r2", seq: 0, ts: Date.now() - 30_000, kind: "result" } as Item];

    const after = appendPromptEcho(items, { text: "顺便看看日志", interjected: true });
    expect(after.filter((i) => i.kind === "user")).toHaveLength(3);
  });
});

// 重连补不齐时整份重放转录，需要跟本地那份合并：
// 以转录为主（它完整、有序、带真实时间戳），只把本地 ts 晚于转录最后一条的接上。
describe("mergeReplayed", () => {
  const user = (text: string, ts: number): Item => ({ id: `u${ts}`, seq: 0, ts, kind: "user", text });
  const asst = (text: string, ts: number): Item => ({
    id: `a${ts}`,
    seq: 0,
    ts,
    kind: "assistant",
    text,
    streaming: false,
  });

  it("本地空时直接用转录", () => {
    const history = [user("问题", 100)];
    expect(mergeReplayed(history, [])).toBe(history);
  });

  it("转录里已经有本地那条（乐观插入的提示词）时不会出现两遍", () => {
    const history = [user("问题", 100), asst("回答", 200)];
    // 本地那份只有那条乐观插入的提示词：ts 不晚于转录最后一条，所以不接。
    const local = [user("问题", 90)];
    expect(mergeReplayed(history, local)).toHaveLength(2);
  });

  it("只接转录之后的新条目（断线时本地插的错误提示等）", () => {
    const history = [user("问题", 100), asst("回答", 200)];
    const local = [user("问题", 90), { id: "e1", seq: 1, ts: 300, kind: "error" as const, text: "连接已断开" }];
    const merged = mergeReplayed(history, local);
    expect(merged.map((i) => i.kind)).toEqual(["user", "assistant", "error"]);
  });

  it("接上去的条目重排序号（两边的 seq 都是从 0 起算的独立计数）", () => {
    // 真实转录回放出来的 seq 是递增的（applyCLI 逐条 +1）。
    const history = [{ ...user("问题", 100), seq: 0 }, { ...asst("回答", 200), seq: 1 }];
    const local = [{ id: "e1", seq: 0, ts: 300, kind: "error" as const, text: "连接已断开" }];
    const merged = mergeReplayed(history, local);
    const seqs = merged.map((i) => i.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });

  it("settle=true 时收掉本地残留的流式光标（那一轮早就结束了）", () => {
    const history = [user("问题", 100), asst("完整回答", 200)];
    const local: Item[] = [{ id: "s1", seq: 0, ts: 50, kind: "assistant", text: "半截", streaming: true }];
    const merged = mergeReplayed(history, local, true);
    expect(merged.some((i) => i.kind === "assistant" && i.streaming)).toBe(false);
  });

  // 打开一条正在跑的对话时，实时帧可能先落地、转录随后才读到：同一条消息在两边
  // 各有一份。只按 ts 切挡不住——实时帧的 ts 是到达时刻，永远晚于转录里的写盘时刻。
  it("交界处的同一条回答只留一份（实时帧 + 转录都有它）", () => {
    const now = Date.now();
    const history = [user("问题", now - 1000), asst("回放之后才有的", now)];
    // 本地那份就是这条回答的实时帧副本（ts 是到达时刻，比写盘晚几毫秒）。
    const local = [asst("回放之后才有的", now + 8)];
    const merged = mergeReplayed(history, local);
    expect(merged.map((i) => (i.kind === "assistant" ? i.text : ""))).toEqual(["", "回放之后才有的"]);
    expect(merged).toHaveLength(2);
  });

  it("交界处连续几条重复都能丢掉，真正的新内容留着", () => {
    const now = Date.now();
    const history = [
      user("问题", now - 5000),
      asst("第一段", now - 4000),
      asst("第二段", now),
    ];
    const local = [asst("第二段", now + 5), asst("第一段", now + 9), asst("真正的新内容", now + 20)];
    const texts = mergeReplayed(history, local).map((i) => ("text" in i ? i.text : ""));
    expect(texts).toEqual(["问题", "第一段", "第二段", "真正的新内容"]);
  });

  it("时间差得远的同一句话不当成重复（模型隔一会儿又说了「好的」）", () => {
    const now = Date.now();
    const history = [user("问题", now - 60000), asst("好的", now - 30000)];
    const local = [asst("好的", now)];
    expect(mergeReplayed(history, local)).toHaveLength(3);
  });

  it("同一张工具卡片不会因为回放多出一张（tool_use_id 相同）", () => {
    const now = Date.now();
    const tool = (ts: number): Item => ({
      id: `t${ts}`,
      seq: 0,
      ts,
      kind: "tool",
      toolUseId: "toolu_1",
      name: "Bash",
      input: { command: "ls" },
    });
    const history = [user("问题", now - 1000), tool(now)];
    const merged = mergeReplayed(history, [tool(now + 4)]);
    expect(merged.filter((i) => i.kind === "tool")).toHaveLength(1);
  });

  it("交界处对不上号时不吞（转录最后一条是回答，本地那条是用户气泡）", () => {
    const now = Date.now();
    const history = [user("继续", now - 1000), asst("在跑", now)];
    const local = [user("继续", now + 3)];
    // 转录最后一条是 assistant，与本地那条 user 的 kind 对不上，逆序对齐在第一步就停。
    // 注意这**不是**「user 一律不参与比对」——用户气泡在交界处也要去重，见下面两条。
    expect(mergeReplayed(history, local)).toHaveLength(3);
  });

  // 回归（用户报「发消息显示两遍、刷新后正常」）：转录里只有一条 user 行，界面上却有
  // 两条。气泡是本机乐观插入（或 `prompt.echo` 广播）落的，ts 是到达时刻；转录重读
  // 抓到的快照末尾正好是那条 user 行、后面还没有任何输出——交界去重对 user 一律返回
  // false，于是同一条消息两边各留一份。
  it("交界处的同一条用户消息只留一份（乐观气泡 + 转录里那一行）", () => {
    const now = Date.now();
    const history = [user("继续", now - 1000), user("该补的测试补上", now)];
    // 本机乐观插入的那条：ts 是到达时刻，比转录里的写盘时刻晚几毫秒。
    const local = [user("继续", now - 995), user("该补的测试补上", now + 6)];
    const merged = mergeReplayed(history, local);
    expect(merged.filter((i) => i.kind === "user")).toHaveLength(2);
    expect(merged).toHaveLength(2);
  });

  it("带附件的用户气泡也认（两边附件文案不同，只比提示词）", () => {
    const now = Date.now();
    // 本机乐观气泡：真文件名。
    const local = [user("看看这个\n附件：a.pdf", now + 4)];
    // 转录回放：document block 不带文件名，只能拼出计数（见 applyUser 的 attachmentEcho）。
    const history = [user("看看这个\n附件：1 个图片/PDF", now)];
    expect(mergeReplayed(history, local)).toHaveLength(1);
  });

  // prompt.echo 的气泡与转录 user 行共用 uuid（`rowKey`）：即便图片两边形态不同
  // （快照里是 base64、回放里已外置成 ref）且时间差超过窗口，也认得出是同一条。
  it("user 行 uuid 相同即同一条（快照 echo 与转录行图片形态不同也去重）", () => {
    const now = Date.now();
    const history: Item[] = [
      {
        id: "h", seq: 0, ts: now, kind: "user", text: "看图", rowKey: "u-row",
        images: [{ name: "image-1.jpg", mediaType: "image/jpeg", data: "", ref: "abc" }],
      },
    ];
    const local: Item[] = [
      {
        id: "l", seq: 0, ts: now + 20_000, kind: "user", text: "看图", rowKey: "u-row",
        images: [{ name: "image-1.jpg", mediaType: "image/jpeg", data: "AAAA" }],
      },
    ];
    expect(mergeReplayed(history, local)).toHaveLength(1);
  });

  it("只发图片时靠「都有图」认，不会被当成两条", () => {
    const now = Date.now();
    const withImage = (ts: number): Item => ({
      id: `u${ts}`,
      seq: 0,
      ts,
      kind: "user",
      text: "",
      images: [{ name: "a.png", mediaType: "image/png", data: "AAAA" }],
    });
    expect(mergeReplayed([withImage(now)], [withImage(now + 5)])).toHaveLength(1);
  });

  // 纯附件、正文为空：两边附件行文案必然不同（真文件名 vs 计数），又没有任何正文
  // 可以确认身份。宁可留两条，也不静默吞掉一条——这是有意的取舍。
  it("正文为空的纯附件消息不猜，宁可留两条", () => {
    const now = Date.now();
    const history = [user("附件：1 个图片/PDF", now)];
    const local = [user("附件：a.pdf", now + 4)];
    expect(mergeReplayed(history, local)).toHaveLength(2);
  });

  // 时间窗挡住「用户真的隔了一会儿又说了一遍同样的话」：那是两条消息，不能吞。
  it("隔得久的那句同样的话不当成重复（用户真的又发了一遍）", () => {
    const now = Date.now();
    const history = [user("继续", now - 30000)];
    const local = [user("继续", now)];
    expect(mergeReplayed(history, local)).toHaveLength(2);
  });

  // 回归（用户截图）：中断一轮 → 重启进程 → `session.resync` 整份重放转录，
  // 界面上出现两条「已中断」。中断标记在实时流与转录里都有，时间只差几十毫秒，
  // 而「本地 ts 晚于转录最后一条」把本地那条当成了新条目。
  it("交界处的中断标记只留一条（实时帧 + 转录都有它）", () => {
    const now = Date.now();
    const intr = (ts: number): Item => ({
      id: `i${ts}`,
      seq: 0,
      ts,
      kind: "interrupt",
      marker: "[Request interrupted by user]",
      reason: "user",
    });
    const history = [user("问题", now - 5000), intr(now)];
    const merged = mergeReplayed(history, [intr(now + 8)]);
    expect(merged.filter((i) => i.kind === "interrupt")).toHaveLength(1);
  });

  it("时间差得远的中断标记不当成重复", () => {
    const now = Date.now();
    const intr = (ts: number): Item => ({
      id: `i${ts}`,
      seq: 0,
      ts,
      kind: "interrupt",
      marker: "[Request interrupted by user]",
      reason: "user",
    });
    const history = [user("问题", now - 60000), intr(now - 30000)];
    expect(mergeReplayed(history, [intr(now)]).filter((i) => i.kind === "interrupt")).toHaveLength(2);
  });
});

function thinkingDelta(text: string) {
  return { type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: text } } };
}

function assistantThinking(thinking: string, text?: string) {
  const content: unknown[] = [{ type: "thinking", thinking }];
  if (text) content.push({ type: "text", text });
  return { type: "assistant", message: { role: "assistant", content } };
}

describe("思考流式（thinking_delta）", () => {
  beforeEach(() => __resetIds());

  // 真实帧序（2.1.329 实测）：message_start → content_block_start(thinking) →
  // 多条 thinking_delta（中间夹 system/thinking_tokens）→ signature_delta →
  // content_block_stop → assistant（完整消息）。只认 text_delta 时，这整段时间
  // 界面上什么都不动——模型思考几十秒，用户会以为会话卡死了。
  it("thinking_delta 逐字累积成一个流式思考块", () => {
    let items: Item[] = [];
    items = applyCLI(items, thinkingDelta("让我"));
    items = applyCLI(items, thinkingDelta("想想"));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "thinking", text: "让我想想", streaming: true });
  });

  it("完整消息把流式思考替换掉，不重复显示", () => {
    let items: Item[] = [];
    items = applyCLI(items, thinkingDelta("让我想想"));
    items = applyCLI(items, assistantThinking("让我想想", "答案是 42。"));
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ kind: "thinking", text: "让我想想" });
    expect(items[0]).not.toMatchObject({ streaming: true });
    expect(items[1]).toMatchObject({ kind: "assistant", text: "答案是 42。" });
  });

  it("思考与正文各自维护流式气泡，交替到达时不会互相吞掉", () => {
    let items: Item[] = [];
    items = applyCLI(items, thinkingDelta("先想"));
    items = applyCLI(items, delta("再答"));
    items = applyCLI(items, thinkingDelta("补一句"));
    expect(items.map((i) => i.kind)).toEqual(["thinking", "assistant", "thinking"]);
  });

  it("完整消息里没有 thinking 块时保留已收到的思考文字（中断的回合）", () => {
    let items: Item[] = [];
    items = applyCLI(items, thinkingDelta("想到一半被打断"));
    // 只有正文、没有 thinking 块（上游在中断后只回正文的形态）。
    items = applyCLI(items, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "好的" }] } });
    expect(items[0]).toMatchObject({ kind: "thinking", text: "想到一半被打断", streaming: false });
    expect(items[1]).toMatchObject({ kind: "assistant", text: "好的" });
  });

  // 上游在工具调用之间会发纯空白的 thinking_delta（`" "` / `"\n"`）：自己开一个
  // 气泡就是界面上那行「思考过程 · 0 字」，点开只有个空格（截图复现过）。
  it("纯空白的 thinking_delta 不开新气泡", () => {
    let items: Item[] = [];
    items = applyCLI(items, thinkingDelta(" "));
    items = applyCLI(items, thinkingDelta("\n  "));
    expect(items).toHaveLength(0);
  });

  it("已经有思考气泡时空白增量照常追加（中间的换行不能丢）", () => {
    let items: Item[] = [];
    items = applyCLI(items, thinkingDelta("第一段"));
    items = applyCLI(items, thinkingDelta("\n\n"));
    items = applyCLI(items, thinkingDelta("第二段"));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "thinking", text: "第一段\n\n第二段", streaming: true });
  });

  // 只有 thinking_delta、完整消息里却没有 thinking 块（中断形态）：leftover 要补回去，
  // 但纯空白的 leftover 补出来就是一行「0 字」。
  it("完整消息没有 thinking 块时，纯空白的残留思考不补回", () => {
    let items: Item[] = [];
    items = applyCLI(items, thinkingDelta("   "));
    items = applyCLI(items, { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "好的" }] } });
    expect(items.map((i) => i.kind)).toEqual(["assistant"]);
  });

  it("被中断时流式思考块也要收尾（否则光标一直闪）", () => {
    let items: Item[] = [];
    items = applyCLI(items, thinkingDelta("一直想"));
    items = applyCLI(items, { type: "result", subtype: "error_during_execution", is_error: true, errors: [] });
    expect(items.some((i) => i.kind === "thinking" && i.streaming)).toBe(false);
  });
});

describe("system 消息里的可显示状态", () => {
  beforeEach(() => __resetIds());

  // api_retry 的载荷全是结构化字段、没有 content，早先会静默穿过。
  it("api_retry 显示成一条重试提示", () => {
    const items = applyCLI([], {
      type: "system",
      subtype: "api_retry",
      attempt: 2,
      max_retries: 10,
      error_status: 529,
      error: "overloaded_error",
      retry_delay_ms: 1038,
    });
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe("system");
    expect((items[0] as { text: string }).text).toContain("2/10");
    expect((items[0] as { text: string }).text).toContain("529");
  });

  // compacting 会连发很多条（每次 summary 增长一条），不能叠一屏。
  it("status=compacting 只留一条提示", () => {
    let items: Item[] = [];
    for (let i = 0; i < 5; i += 1) {
      items = applyCLI(items, { type: "system", subtype: "status", status: "compacting" });
    }
    expect(items).toHaveLength(1);
    expect((items[0] as { text: string }).text).toContain("压缩");
  });

  it("压缩失败显示原因（静默失败会让人以为历史无故变短）", () => {
    const items = applyCLI([], {
      type: "system",
      subtype: "status",
      status: "requesting",
      compact_result: "failed",
      compact_error: "prompt too long",
    });
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe("error");
    expect((items[0] as { text: string }).text).toContain("prompt too long");
  });

  it("普通 status 不进消息流", () => {
    const items = applyCLI([], { type: "system", subtype: "status", status: "requesting" });
    expect(items).toHaveLength(0);
  });

  // 「正在压缩上下文…」是进行时：压缩一收尾它就不再成立。不收掉的话消息流里会永远
  // 挂着这一条，紧接着下面又出现「上下文已手动压缩」——一次 /compact 之后两句话
  // 一直叠在那里（截图复现过）。
  it("压缩结束会把「正在压缩上下文…」摘掉，不留下永远进行中的一句话", () => {
    let items: Item[] = [];
    for (let i = 0; i < 3; i += 1) {
      items = applyCLI(items, { type: "system", subtype: "status", status: "compacting", compact_output_chars: 100 * i });
    }
    expect(items).toHaveLength(1);

    items = applyCLI(items, {
      type: "system",
      subtype: "status",
      status: "requesting",
      compact_result: "success",
    });
    expect(items).toHaveLength(0);
  });

  it("压缩边界把「正在压缩上下文…」换成结果提示", () => {
    let items: Item[] = [];
    items = applyCLI(items, { type: "system", subtype: "status", status: "compacting" });
    items = applyCLI(items, {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "manual", pre_tokens: 368934, post_tokens: 9254 },
    });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "system", subtype: "compact_boundary" });
    expect((items[0] as { text: string }).text).toContain("上下文已手动压缩");
  });

  it("压缩失败也要摘掉进行中的提示", () => {
    let items: Item[] = [];
    items = applyCLI(items, { type: "system", subtype: "status", status: "compacting" });
    items = applyCLI(items, {
      type: "system",
      subtype: "status",
      status: "requesting",
      compact_result: "failed",
      compact_error: "prompt too long",
    });
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe("error");
  });

  // 自动压缩（上下文撞阈值时 CLI 自己触发）的帧序与手动不同：收尾是
  // `status: null` + `metadata.compactResult`，不是 `requesting`。
  // 而且它不经过 `/compact` 的本地命令回显。
  it("自动压缩（status:null 收尾）同样把进行中的提示摘掉", () => {
    let items: Item[] = [];
    items = applyCLI(items, { type: "system", subtype: "status", status: "compacting", compact_output_chars: 3000 });
    expect(items).toHaveLength(1);
    items = applyCLI(items, {
      type: "system",
      subtype: "status",
      status: null,
      metadata: { compactResult: "success" },
    });
    expect(items).toHaveLength(0);

    // 紧接着的边界给出压缩后的结果提示。
    items = applyCLI(items, {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "auto", pre_tokens: 900000, post_tokens: 12000 },
    });
    expect(items).toHaveLength(1);
    expect((items[0] as { text: string }).text).toContain("上下文已自动压缩");
  });

  // `microcompact_boundary` 是微观压缩（只清过期 tool_result / 冗余附件）的边界，
  // 不是一次真正的上下文压缩：没有 compactMetadata、没有前后数，CLI 自己的界面
  // 也直接不渲染。它带 content 时不能掉进通用分支变成一条假提示。
  it("microcompact_boundary 不渲染，但会结束「正在压缩」", () => {
    let items: Item[] = [];
    items = applyCLI(items, { type: "system", subtype: "status", status: "compacting" });
    items = applyCLI(items, {
      type: "system",
      subtype: "microcompact_boundary",
      content: "Conversation compacted",
    });
    expect(items).toHaveLength(0);
  });

  // hook 的输出在 output/stdout/stderr 里，没有 content，早先同样静默。
  it("hook 失败显示 hook 名与 stderr，成功的报告不显示", () => {
    const ok = applyCLI([], {
      type: "system",
      subtype: "hook_response",
      hook_name: "fmt",
      hook_event: "PostToolUse",
      outcome: "success",
      stdout: "fine",
    });
    expect(ok).toHaveLength(0);

    const bad = applyCLI([], {
      type: "system",
      subtype: "hook_response",
      hook_name: "fmt",
      hook_event: "PostToolUse",
      outcome: "error",
      exit_code: 2,
      stderr: "gofmt: no such file",
    });
    expect(bad).toHaveLength(1);
    const text = (bad[0] as { text: string }).text;
    expect(text).toContain("fmt");
    expect(text).toContain("2");
    expect(text).toContain("gofmt: no such file");
  });

  it("Stop hook 的 hookErrors 非空才显示", () => {
    const clean = applyCLI([], { type: "system", subtype: "stop_hook_summary", hookErrors: [] });
    expect(clean).toHaveLength(0);
    const bad = applyCLI([], {
      type: "system",
      subtype: "stop_hook_summary",
      hookErrors: ["JSON validation failed"],
    });
    expect(bad).toHaveLength(1);
    // 原始报错挪到 title（悬停看），正文说人话。
    expect((bad[0] as { title?: string }).title).toBe("JSON validation failed");
  });

  it("判定器返回非法 JSON 时，正文说人话、原始 zod 报错只进 title", () => {
    // 回归（实测截图）：正文里摊着 `Schema validation failed: [{"expected":"boolean",
    // "path":["ok"],"message":"Invalid input: expected boolean, received undefined"}]`，
    // 用户只会以为 ccweb 坏了。全库 8 次都出现在设了目标的会话里，但措辞不能断言
    // 一定是 goal（用户自配的 prompt Stop hook 形态相同）。
    const raw =
      'Schema validation failed: [\n  {\n    "expected": "boolean",\n    "code": "invalid_type",\n' +
      '    "path": [\n      "ok"\n    ],\n    "message": "Invalid input: expected boolean, received undefined"\n  }\n]';
    const items = applyCLI([], { type: "system", subtype: "stop_hook_summary", hookErrors: [raw] });
    const text = (items[0] as { text: string }).text;
    expect(text).not.toContain("expected");
    expect(text).not.toContain("invalid_type");
    expect(text).toContain("停止检查失败");
    // 三件事要说清：判定没生效、目标不会丢、怎么办。
    expect(text).toContain("没有生效");
    expect(text).toContain("不会因此丢失");
    expect(text).toContain("/goal clear");
    expect((items[0] as { title?: string }).title).toBe(raw);
  });

  it("别的 Stop hook 错误（超时 / 上游 429）照原文说，不套「停止检查失败」", () => {
    const items = applyCLI([], {
      type: "system",
      subtype: "stop_hook_summary",
      hookErrors: ["Hook evaluator API error: 429"],
    });
    const text = (items[0] as { text: string }).text;
    expect(text).toContain("429");
    expect(text).not.toContain("停止检查失败");
    expect((items[0] as { title?: string }).title).toBeUndefined();
  });

  // 模型回退在 ccweb 里已经用 CLAUDE_CODE_NO_MODEL_FALLBACK 关掉了，但旧版本 /
  // 环境变量失效时仍可能收到这条：它的 content 是 CLI 写好的入话，照常显示。
  it("model_fallback 的 content 照常显示", () => {
    const items = applyCLI([], {
      type: "system",
      subtype: "model_fallback",
      trigger: "overloaded",
      original_model: "a",
      fallback_model: "b",
      content: "Switched to b for this turn",
    });
    expect(items).toHaveLength(1);
    expect((items[0] as { text: string }).text).toContain("Switched to b");
  });
});

describe("commands_changed", () => {
  beforeEach(() => __resetIds());

  // CLI 的原话：clients should REPLACE their cached command list。
  // 不接的话，会话中途装的技能永远进不了 `/` 菜单。
  it("解析出完整命令列表（replace 语义）", () => {
    const cmds = commandsChanged({
      type: "system",
      subtype: "commands_changed",
      commands: [
        { name: "review", description: "审查代码", argumentHint: "<path>", builtin: false },
        { name: "clear", builtin: true },
        { 缺名字: 1 },
        "垃圾",
      ],
    });
    expect(cmds).toEqual([
      { name: "review", description: "审查代码", argumentHint: "<path>", builtin: false },
      { name: "clear", builtin: true },
    ]);
  });

  it("不是这条消息时返回 undefined", () => {
    expect(commandsChanged({ type: "system", subtype: "status" })).toBeUndefined();
    expect(commandsChanged({ type: "system", subtype: "commands_changed" })).toBeUndefined();
    expect(commandsChanged(null)).toBeUndefined();
  });

  it("不进消息流", () => {
    const items = applyCLI([], {
      type: "system",
      subtype: "commands_changed",
      commands: [{ name: "review" }],
    });
    expect(items).toHaveLength(0);
  });
});

describe("conversation_reset", () => {
  beforeEach(() => __resetIds());

  // 实测帧序（2.1.329，--input-format stream-json 的常驻会话）：
  //   result → conversation_reset{trigger:"clear"} → system/background_tasks_changed
  //   → system/init{session_id: <新 id>}
  // 它必须显示：上下文被清空了，而界面上的旧消息还在，否则
  // 「刚才说过的话模型怎么不记得了」完全无从解释。
  it("/clear 显示成一条上下文已清空的提示", () => {
    const items = applyCLI([], {
      type: "conversation_reset",
      trigger: "clear",
      new_conversation_id: "new-id",
    });
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe("system");
    expect((items[0] as { text: string }).text).toContain("清空");
  });

  it("未知 trigger 说「已重置」，不硬猜成 /clear", () => {
    const items = applyCLI([], { type: "conversation_reset", trigger: "something-new" });
    const text = (items[0] as { text: string }).text;
    expect(text).toContain("重置");
    expect(text).not.toContain("/clear");
  });
});



describe("CLI 注入的后台任务通知", () => {
  beforeEach(() => __resetIds());

  // 后台命令/子代理结束时 CLI 会写一条普通 user 行（isMeta 是 null，绕过了
  // applyCLI 顶上的 meta 过滤）。**不能渲染成用户气泡**——那就是一坨原始 XML；
  // 但也**不能整条丢掉**：CLI 把它算作新的一轮（turnPosition.turnIndex 在这里
  // 递增、promptIndex 不变），丢掉的话等待子代理的几段会并进上一个回合，
  // 界面上来回挂 / 撤「已完成」。所以它变成一条 `wake`（轮次触发条）。
  const notice =
    "<task-notification>\n<task-id>bv3vaq2qk</task-id>\n<tool-use-id>call_00_x</tool-use-id>\n" +
    "<output-file>/tmp/x.output</output-file>\n<status>killed</status>\n" +
    '<summary>Background command "Run 529 mock server" was stopped</summary>\n' +
    "<note>No completion record was found…</note>\n</task-notification>";

  // `stopped` 的通知**既不站在轮首、也不产生任何消息项**（2026-12 修正）：CLI 收到
  // 手动停止 / 补发上个会话残留任务时并不会开新轮（实测 2.1.337：只有 task_updated、
  // task_notification、background_tasks_changed，没有新 init、正文、result）。
  // 按老行为造 wake，界面上就凭空多出一个「后台命令已停止」的框、轮次也多一格。
  // 中间试过补一条 system 灰条保留信息，也撤掉了：手动停止那次 CLI 根本不往转录写
  // 这条 user 行（实测零记录），灰条「刷新后消失」——正是要避免的那种假象。
  // 停掉的状态在工具卡片的 `subagent.status` 上已经有了。
  it("不生成用户气泡，也不留任何消息项", () => {
    const items = applyCLI([], { type: "user", message: { role: "user", content: notice } });
    expect(items).toHaveLength(0);
  });

  it("内容块数组形态也认", () => {
    const items = applyCLI([], {
      type: "user",
      message: { role: "user", content: [{ type: "text", text: notice }] },
    });
    expect(items).toHaveLength(0);
  });

  // `completed` / `failed` 才真的开启新一轮：CLI 会开一轮去回答那个回报
  // （帧序：通知 → background_tasks_changed → 新 init → 正文 → result）。
  it("completed 仍然是轮首（wake）", () => {
    const done = notice.replace("<status>killed</status>", "<status>completed</status>");
    const items = applyCLI([], { type: "user", message: { role: "user", content: done } });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "wake", origin: "task" });
  });

  // CLI 在回合**进行中**收到通知时会把它吸收进当前回合（转录里
  // `queue-operation` 的 `remove` 记的就是 `reason: "absorbed_mid_turn"`，
  // 全库实测 52 条通知全是它），并把通知写成 `queued_command` attachment，
  // **不写 user 行**。所以转录里能看到这条 user 行 = 它确实开了一轮，
  // 不需要再判。这里钉住的是「别把用户正文里的 XML 当通知」那一侧。
  it("用户正文里只有后半段像通知时不吞", () => {
    const items = applyCLI([], {
      type: "user",
      message: { role: "user", content: "日志如下\n" + notice },
    });
    expect(items[0].kind).toBe("user");
  });

  it("用户正文里贴了这段 XML 时不吞（前后还有自己的话）", () => {
    const items = applyCLI([], {
      type: "user",
      message: { role: "user", content: "帮我看下这个：\n" + notice },
    });
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe("user");
  });

  it("isTaskNotification 只认整条就是这一个块", () => {
    expect(isTaskNotification(notice)).toBe(true);
    expect(isTaskNotification("  " + notice + "  ")).toBe(true);
    expect(isTaskNotification("<task-notification>缺结束标签")).toBe(false);
    expect(isTaskNotification("hello")).toBe(false);
    expect(isTaskNotification("")).toBe(false);
  });
});

// 附图注解：用户发图 / 模型 Read 一张图时，CLI 会额外写一行
// `[Image: source: …]`（带 `original …, displayed at …, Multiply coordinates by …`）
// 把尺寸与换算系数告诉模型。**转录里它带 isMeta、实时流上没有**（实测 2.1.330，
// 抓到的帧是 `{type:"user", message:{content:[{type:"text", text:"[Image: original …]"}]}}`，
// 既没有 isMeta 也没有 turnCompanion）。所以只靠顶上的 meta 过滤挡不住实时路——用户
// 看到的就是「预览图片时，图片突然变成了一串消息」。
describe("CLI 注入的附图注解", () => {
  beforeEach(() => __resetIds());

  const withSource = "[Image: source: /tmp/claude-777/x/images/1.png]";
  const sizeOnly =
    "[Image: original 2042x1406, displayed at 2000x1377. Multiply coordinates by 1.02 to map to original image.]";

  it("实时帧（没有 isMeta）也不进消息流", () => {
    for (const text of [withSource, sizeOnly]) {
      const items = applyCLI([], { type: "user", message: { role: "user", content: [{ type: "text", text }] } });
      expect(items).toHaveLength(0);
    }
  });

  it("一张消息里连着好几个注解（多图）也整条丢弃", () => {
    const items = applyCLI([], {
      type: "user",
      message: { role: "user", content: withSource + withSource },
    });
    expect(items).toHaveLength(0);
  });

  it("用户真的说了话时不吞", () => {
    const items = applyCLI([], {
      type: "user",
      message: { role: "user", content: "帮我看下这张图" + withSource },
    });
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe("user");
  });

  it("isImageAnnotation 只认整条就是注解", () => {
    expect(isImageAnnotation(withSource)).toBe(true);
    expect(isImageAnnotation(sizeOnly)).toBe(true);
    expect(isImageAnnotation("  " + withSource + "  ")).toBe(true);
    expect(isImageAnnotation(withSource + withSource)).toBe(true);
    // 用户自己打一句以 `[Image:` 开头的话：后面还有正文，不算注解。
    expect(isImageAnnotation("[Image: source: a.png] 这张好奇怪")).toBe(false);
    expect(isImageAnnotation("[Image: 随便写的]")).toBe(false);
    expect(isImageAnnotation("hello")).toBe(false);
    expect(isImageAnnotation("")).toBe(false);
  });
});

// 转录里没有 `priority`，也没有 `prompt.echo`：插话只能按「它落在这一轮的哪一段里」认。
// 不认的话，重进前端时插话被当成新一轮的起点，把整轮劈成两半（截图复现过）。
describe("转录回放里的插话判定", () => {
  /** 一条 user 行。`uuid` 是插话记账用的关联键（CLI 原样写进转录，实测 2.1.330）。 */
  const user = (text: string, at: string, uuid?: string) => ({
    type: "user",
    timestamp: at,
    ...(uuid ? { uuid } : {}),
    message: { role: "user", content: [{ type: "text", text }] },
  });
  const asst = (at: string, stop: string | null, text = "答案") => ({
    type: "assistant",
    timestamp: at,
    message: { role: "assistant", stop_reason: stop, content: [{ type: "text", text }] },
  });
  const toolUse = (at: string) => ({
    type: "assistant",
    timestamp: at,
    message: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "tu1", name: "Read", input: {} }],
    },
  });
  const queue = (at: string, operation: string) => ({ type: "queue-operation", operation, timestamp: at });

  // 判据是**宿主机记账的 uuid 名单**，不是任何形状推断。
  it("按 uuid 名单元判定，与行的形状无关", () => {
    const lines = [
      user("第一问", "2026-01-02T00:00:00.000Z", "u-1"),
      toolUse("2026-01-02T00:00:01.000Z"),
      user("插一句", "2026-01-02T00:00:02.000Z", "u-2"),
      asst("2026-01-02T00:00:03.000Z", "end_turn"),
      user("第二问", "2026-01-02T00:00:04.000Z", "u-3"),
      asst("2026-01-02T00:00:05.000Z", "end_turn"),
    ];
    expect([...interjectedPromptRows(lines, ["u-2"])]).toEqual([2]);
    // 名单为空（老会话没有记账文件）→ 一条都不认，插话算新一轮。
    expect(interjectedPromptRows(lines, []).size).toBe(0);
    expect(interjectedPromptRows(lines).size).toBe(0);
  });

  // 这条是那个曾经的 bug 的根：**排队投递与插话在转录里完全同形**。
  // 旧的启发式（「一轮 = 提问 → 终止性 stop_reason，中间出现的提问就是插话」）
  // 会把下面这条排队投递的消息判成插话，于是两轮折成一轮、耗时相加，
  // 而「仅最终回答」会把上一轮真正的结论藏掉。实测 162 份真实转录里 14 条判定
  // 全是这种误判、真插话 0 条。
  it("排队投递在转录里与插话同形，没有 uuid 名单时绝不能靠形状认出来", () => {
    const lines = [
      user("第一问", "2026-01-02T00:00:00.000Z", "u-1"),
      toolUse("2026-01-02T00:00:01.000Z"),
      queue("2026-01-02T00:00:01.500Z", "enqueue"),
      queue("2026-01-02T00:00:01.600Z", "dequeue"),
      // 形状与插话一模一样：全新的提问、human 来源、没有终止性 stop_reason 在前。
      user("排队投递的第二问", "2026-01-02T00:00:02.000Z", "u-2"),
      asst("2026-01-02T00:00:03.000Z", "end_turn"),
    ];
    // 没有记账名单 → 不许认（认了就是把两轮折成一整轮）。
    expect(interjectedPromptRows(lines).size).toBe(0);
    // 只有宿主机明确记过它是插话时才认。
    expect([...interjectedPromptRows(lines, ["u-2"])]).toEqual([4]);
  });

  // **被 `absorbed_mid_turn` 吸收的插话不写 user 行**（实测 2.1.334，全库 54 条里
  // 16 条走这条）：CLI 把它写成一条 `type: "attachment"` 的 `queued_command`，
  // 插话的 uuid 在 `attachment.source_uuid`，顶层 `uuid` 是 attachment 自己的 id。
  // 只认顶层的话，这类插话回放时整条消失——用户看到的就是「有些插话刷新后正常、
  // 有些会丢」。
  it("被吸收的插话写成 attachment/queued_command，靠 source_uuid 认", () => {
    const absorbed = {
      type: "attachment",
      uuid: "att-own-id",
      timestamp: "2026-12-02T04:31:06.488Z",
      attachment: {
        type: "queued_command",
        prompt: [{ type: "text", text: "顺便跑一下 lint" }],
        source_uuid: "u-2",
        origin: { kind: "human" },
        humanTurn: true,
      },
    };
    const lines = [
      user("第一问", "2026-12-02T04:30:00.000Z", "u-1"),
      asst("2026-12-02T04:30:01.000Z", null),
      absorbed,
      asst("2026-12-02T04:31:10.000Z", "end_turn"),
    ];
    expect([...interjectedPromptRows(lines, ["u-2"])]).toEqual([2]);
    // 没有记账名单时同样不认（不能靠形状猜）。
    expect(interjectedPromptRows(lines).size).toBe(0);
  });

  it("被吸收的插话还原成一条插话气泡，不切轮", () => {
    const absorbed = {
      type: "attachment",
      uuid: "att-own-id",
      attachment: {
        type: "queued_command",
        prompt: [{ type: "text", text: "顺便跑一下 lint" }],
        source_uuid: "u-2",
      },
    };
    const lines = [
      user("第一问", "2026-12-02T04:30:00.000Z", "u-1"),
      toolUse("2026-12-02T04:30:01.000Z"),
      absorbed,
      asst("2026-12-02T04:31:10.000Z", "end_turn"),
    ];
    let items: Item[] = [];
    lines.forEach((line) => {
      items = applyCLI(items, line, Date.parse((line as { timestamp: string }).timestamp), undefined, { replay: true });
    });
    const users = items.filter((it) => it.kind === "user") as Array<{ text: string; interjected?: boolean }>;
    expect(users).toHaveLength(2);
    expect(users[1]).toMatchObject({ text: "顺便跑一下 lint", interjected: true });
    // 插话并进当前回合：仍然只有一轮。
    expect(turnSpans(items, true)).toHaveLength(1);
  });

  // **后台子代理的通知走的就是这种 attachment**，而且 `prompt` 是**字符串**不是数组
  // （实测 2.1.337：`{"type":"attachment","attachment":{"type":"queued_command",
  // "prompt":"<task-notification>…","source_uuid":"…"}}`，转录里**没有**对应的 user 行）。
  // 只认数组形态时，这条 attachment 会被 attachment 分支整条丢掉：卡片停在 `running`，
  // 再由 `settleSubagents` 收成「已停止」——表现是**刷新之后所有后台子代理都变成已停止**
  // （实时流没事，那条路走 `system/task_*`）。用户报过一次，这条用例钉住。
  it("字符串形态的 queued_command（后台子代理通知）折进卡片，不画成气泡", () => {
    const noticeText = [
      "<task-notification>",
      "<task-id>agent-bg-1</task-id>",
      "<tool-use-id>tu-bg-1</tool-use-id>",
      "<status>completed</status>",
      '<summary>Agent "审计 README" finished</summary>',
      "</task-notification>",
    ].join("\n");
    const lines = [
      user("派个子代理", "2026-12-02T04:30:00.000Z", "u-1"),
      {
        type: "assistant",
        timestamp: "2026-12-02T04:30:01.000Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "tu-bg-1",
              name: "Agent",
              input: { description: "审计 README", run_in_background: true },
            },
          ],
        },
      },
      // 后台 Agent 的 tool_result 只是启动回执（没有 <usage>），不代表跑完。
      {
        type: "user",
        timestamp: "2026-12-02T04:30:02.000Z",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu-bg-1",
              content: "Async agent launched successfully.\nagentId: agent-bg-1",
            },
          ],
        },
      },
      {
        type: "attachment",
        uuid: "att-notice",
        timestamp: "2026-12-02T04:35:00.000Z",
        attachment: { type: "queued_command", prompt: noticeText, source_uuid: "u-2" },
      },
    ];
    let items: Item[] = [];
    lines.forEach((line) => {
      items = applyCLI(items, line, Date.parse((line as { timestamp?: string }).timestamp ?? "") || 1, undefined, { replay: true });
    });
    // 通知绝不能变成用户气泡（它不是用户说的话）。
    const users = items.filter((it) => it.kind === "user");
    expect(users).toHaveLength(1);
    expect((users[0] as { text: string }).text).toBe("派个子代理");
    // 结论折进了那张卡片。
    const card = items.find((it) => it.kind === "tool") as { subagent?: { status?: string } };
    expect(card.subagent?.status).toBe("completed");
    // **这种形态的通知不开轮**：转录里 CLI 只把「回合进行中收到、并进当前回合」的通知
    // 写成 attachment/queued_command（`queue-operation` 的 remove 记
    // `reason: "absorbed_mid_turn"`），真开了新轮的一定有 `<task-notification>` user 行。
    // 全库实测：168 条 attachment 通知与 82 条 user 行通知的 task-id 零重叠。
    // 造 wake 的话正在跑的一轮会被从中间劈开（用户截图：「这条通知唤醒了本轮」横在
    // 一轮还在跑的中间）。实时路径按 `currentTurnSettled` 判、轮内一条都不造。
    expect(items.some((it) => it.kind === "wake")).toBe(false);
  });

  it("字符串形态但不是通知时（老形态的插话正文）仍按插话处理", () => {
    const lines = [
      user("第一问", "2026-12-02T04:30:00.000Z", "u-1"),
      {
        type: "attachment",
        uuid: "att-x",
        timestamp: "2026-12-02T04:30:05.000Z",
        attachment: { type: "queued_command", prompt: "顺便跑一下 lint", source_uuid: "u-2" },
      },
    ];
    let items: Item[] = [];
    lines.forEach((line) => {
      items = applyCLI(items, line, Date.parse((line as { timestamp?: string }).timestamp ?? "") || 1, undefined, { replay: true });
    });
    const users = items.filter((it) => it.kind === "user") as Array<{ text: string; interjected?: boolean }>;
    expect(users).toHaveLength(2);
    expect(users[1]).toMatchObject({ text: "顺便跑一下 lint", interjected: true });
  });

  it("别的 attachment 类型不受影响（deferred_tools_record 等不进消息流）", () => {    const lines = [
      user("问", "2026-12-02T04:30:00.000Z", "u-1"),
      { type: "attachment", uuid: "a1", attachment: { type: "deferred_tools_record", entries: [] } },
    ];
    let items: Item[] = [];
    lines.forEach((line) => {
      items = applyCLI(items, line, Date.parse((line as { timestamp?: string }).timestamp ?? "") || 1, undefined, { replay: true });
    });
    expect(items.filter((it) => it.kind === "user")).toHaveLength(1);
  });

  // 真插话同样会带 queue-operation enqueue/dequeue（实测 priority=now 的样本：
  // L22 enqueue、L24 dequeue、L25 user）。所以「有 dequeue 就不是插话」也是错的判据。
  it("真插话同样经过 queue-operation，dequeue 不能用来排除", () => {
    const lines = [
      user("第一问", "2026-01-02T00:00:00.000Z", "u-1"),
      asst("2026-01-02T00:00:01.000Z", null),
      queue("2026-01-02T00:00:05.000Z", "enqueue"),
      queue("2026-01-02T00:00:05.100Z", "dequeue"),
      user("插话", "2026-01-02T00:00:05.200Z", "u-2"),
      asst("2026-01-02T00:00:09.000Z", "end_turn"),
    ];
    expect([...interjectedPromptRows(lines, ["u-2"])]).toEqual([4]);
  });

  it("回放时打上 interjected，这一轮不被劈成两段", () => {
    const lines = [
      user("第一问", "2026-01-02T00:00:00.000Z", "u-1"),
      toolUse("2026-01-02T00:00:01.000Z"),
      user("插一句", "2026-01-02T00:00:02.000Z", "u-2"),
      asst("2026-01-02T00:00:03.000Z", "end_turn"),
    ];
    const flagged = interjectedPromptRows(lines, ["u-2"]);
    let items: Item[] = [];
    lines.forEach((line, index) => {
      items = applyCLI(items, line, Date.parse(line.timestamp), undefined, {
        replay: true,
        interjected: flagged.has(index),
      });
    });
    const users = items.filter((it) => it.kind === "user");
    expect(users).toHaveLength(2);
    expect(users[0]).not.toMatchObject({ interjected: true });
    expect(users[1]).toMatchObject({ text: "插一句", interjected: true });
    // 一整轮：turnSpans 只切出一段（插话不切轮）。
    expect(turnSpans(items, true)).toHaveLength(1);
  });

  // 反过来：没有名单时同一个形状必须切成两段——宁可多一格轮次刻度，
  // 也不要把两轮折成一整轮（那会藏掉上一轮的回答）。
  it("没有名单时插话退化成新一轮，不会误伤", () => {
    const lines = [
      user("第一问", "2026-01-02T00:00:00.000Z", "u-1"),
      toolUse("2026-01-02T00:00:01.000Z"),
      user("第二轮", "2026-01-02T00:00:02.000Z", "u-2"),
      asst("2026-01-02T00:00:03.000Z", "end_turn"),
    ];
    let items: Item[] = [];
    lines.forEach((line) => {
      items = applyCLI(items, line, Date.parse(line.timestamp), undefined, { replay: true });
    });
    expect(turnSpans(items, true)).toHaveLength(2);
  });
});

// 实时帧造出来的条目要带上「转录行身份」（CLI 每行的 `uuid`）：回合结束后拿它去
// 后端换行号，「从这条回复分叉」按钮才能立刻出现（不必刷新页面）。
describe("applyCLI 的转录行身份", () => {
  it("assistant 条目带上 uuid", () => {
    const items = applyCLI([], {
      type: "assistant",
      uuid: "u-abc",
      message: { role: "assistant", content: [{ type: "text", text: "回答" }] },
    });
    expect(items).toHaveLength(1);
    expect(items[0].rowKey).toBe("u-abc");
  });

  it("user 条目也带", () => {
    const items = applyCLI([], {
      type: "user",
      uuid: "u-1",
      message: { role: "user", content: [{ type: "text", text: "问" }] },
    });
    expect(items[0].rowKey).toBe("u-1");
  });

  // 没有 uuid（`prompt.echo` 这类网关自己造的帧）就不打：查也查不到。
  it("没有 uuid 时不带", () => {
    const items = applyCLI([], {
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "回答" }] },
    });
    expect(items[0].rowKey).toBeUndefined();
  });

  // 已经带 rowKey 的条目（流式气泡 → 完整消息那一类合并）不重复覆盖，
  // 保留它第一次出现时的身份。
  it("已有的 rowKey 不被覆盖", () => {
    const first = applyCLI([], {
      type: "assistant",
      uuid: "u-first",
      message: { role: "assistant", content: [{ type: "text", text: "回答" }] },
    });
    const second = applyCLI(first, {
      type: "assistant",
      uuid: "u-second",
      message: { role: "assistant", content: [{ type: "text", text: "回答（补全）" }] },
    });
    expect(second[0].rowKey).toBe("u-first");
  });
});

describe("实时流的 stopped 通知：不切轮，但要留一条灰条", () => {
  beforeEach(() => __resetIds());

  const toolUse = (id: string, name: string, input: unknown) => ({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
  });
  const toolResult = (id: string, text: string) => ({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] },
  });
  const result = () => ({
    type: "result", subtype: "success", is_error: false, duration_ms: 1, num_turns: 1,
    total_cost_usd: 0, usage: {}, result: "ok",
  });

  // `stopped` 在实时流里**不产生任何消息项**：既不造 wake（不切轮），也不造灰条。
  // 灰条曾经加过又撤掉——CLI 手动停止时不往转录写对应的 user 行，灰条「刷新就消失」。
  // 停掉的状态已经在工具卡片的 `subagent.status` 上（那是磁盘上真实存在的信息）。
  it("stopped 通知不产生任何消息项", () => {
    __resetIds();
    let items = applyCLI([], { type: "user", message: { role: "user", content: "跑个后台命令" } });
    items = applyCLI(items, toolUse("call1", "Bash", { command: "sleep 300", run_in_background: true }) as never);
    items = applyCLI(items, toolResult("call1", "Command running in background with ID: t1") as never);
    items = applyCLI(items, result() as never);
    const before = items.length;
    items = applyCLI(items, {
      type: "system", subtype: "task_notification", task_id: "t1", tool_use_id: "call1",
      status: "stopped",
      summary: "Background shell command didn't finish before the previous session ended",
    } as never);
    expect(items).toHaveLength(before);
    expect(items.some((i) => i.kind === "wake")).toBe(false);
    expect(
      items.some((i) => i.kind === "system" && (i as { subtype?: string }).subtype === "task_notification"),
    ).toBe(false);
  });

  it("completed 通知仍然是 wake（真的开了新一轮）", () => {
    __resetIds();
    let items = applyCLI([], { type: "user", message: { role: "user", content: "跑个后台命令" } });
    items = applyCLI(items, toolUse("call1", "Bash", { command: "sleep 1", run_in_background: true }) as never);
    items = applyCLI(items, toolResult("call1", "Command running in background with ID: t1") as never);
    items = applyCLI(items, result() as never);
    items = applyCLI(items, {
      type: "system", subtype: "task_notification", task_id: "t1", tool_use_id: "call1",
      status: "completed", summary: "Background command done",
    } as never);
    expect(items.some((i) => i.kind === "wake")).toBe(true);
  });
});

/**
 * `/goal` 的目标状态（`attachment/goal_status`）。
 *
 * 结构取自真实转录（2.1.337，`entrypoint: "sdk-cli"`，就是本项目这条通道）：
 *
 *   {"type":"attachment","attachment":{"type":"goal_status",
 *    "met":false,"sentinel":true,"condition":"分阶段找50篇新闻"}}
 *
 * 四种形态的字段组合见 `transcriptRows.goalStatusOf` 那张表。
 */
describe("normalize：/goal 的目标状态", () => {
  const goalRow = (att: Record<string, unknown>) =>
    ({ type: "attachment", attachment: { type: "goal_status", ...att } }) as never;
  const goalItems = (items: Item[]) => items.filter((it) => it.kind === "goal") as Extract<Item, { kind: "goal" }>[];

  it("快照行（设 / 清目标的回执）不产出 Item——条件已经在用户气泡里", () => {
    // 回归（实测截图）：横幅与用户气泡并排重复同一句话。CLI 自己的 TUI 对 sentinel
    // 行也是直接 `return null`。
    expect(applyCLI([], goalRow({ met: false, sentinel: true, condition: "分阶段找50篇新闻" }))).toEqual([]);
    // `/goal clear` 写的 {met:true, sentinel:true} 同样是回执（哨兵构造函数里 met 的
    // 位置含义是「目标还算不算数」），也不能画成「目标已达成」。
    expect(applyCLI([], goalRow({ met: true, sentinel: true, condition: "分阶段找50篇新闻" }))).toEqual([]);
  });

  it("达成行进 Item，并带上 CLI 给的统计", () => {
    const items = applyCLI(
      [],
      goalRow({ met: true, sentinel: false, condition: "找满 50 篇", iterations: 7, durationMs: 900000, tokens: 134900 }),
    );
    const [goal] = goalItems(items);
    expect(goal.met).toBe(true);
    expect(goal.iterations).toBe(7);
    expect(goal.durationMs).toBe(900000);
    expect(goal.tokens).toBe(134900);
    expect(goalLabel(goal, "zh")).toBe("目标已达成");
  });

  it("既没达成也不是快照 → 本轮未达成（判定器给的 reason 要带上）", () => {
    const items = applyCLI(
      [],
      goalRow({ met: false, sentinel: false, condition: "写完全部测试", reason: "还有 3 个文件没写" }),
    );
    const [goal] = goalItems(items);
    expect(goal.reason).toBe("还有 3 个文件没写");
    expect(goalLabel(goal, "zh")).toBe("本轮未达成，继续");
    expect(goalLabel(goal, "en")).toBe("Not met yet, still going");
  });

  it("failed（判定器说不可能达成）单独一档，并带 reason", () => {
    // CLI 在 failed 之后会清掉 activeGoal——这条就是目标的收尾，不是「继续」。
    const items = applyCLI(
      [],
      goalRow({
        met: false,
        sentinel: false,
        failed: true,
        condition: "等一个不会出现的文件",
        reason: "impossible",
        iterations: 3,
      }),
    );
    const [goal] = goalItems(items);
    expect(goal.failed).toBe(true);
    expect(goal.reason).toBe("impossible");
    expect(goalLabel(goal, "zh")).toBe("目标无法达成");
    expect(goalLabel(goal, "en")).toBe("Goal can't be achieved");
  });

  it("没有 condition 的行不算目标状态（别造一条空横条）", () => {
    const items = applyCLI([], goalRow({ met: true, sentinel: false }));
    expect(goalItems(items)).toEqual([]);
  });

  it("别的 attachment 不受影响（仍然被过滤掉）", () => {
    const items = applyCLI([], { type: "attachment", attachment: { type: "some_future_thing" } } as never);
    expect(items).toEqual([]);
  });

  it("插话那条 attachment 照旧还原成用户气泡", () => {
    // 同一个入口分了两条路，别让 goal 的接入把 queued_command 挤掉。
    const items = applyCLI([], {
      type: "attachment",
      attachment: { type: "queued_command", prompt: [{ type: "text", text: "补一句" }], source_uuid: "u1" },
    } as never);
    expect(items).toHaveLength(1);
    expect(items[0].kind).toBe("user");
  });

  it("`/goal <条件>` 的包装行还原成用户气泡（刷新后不能只剩横幅）", () => {
    // 回归（实测截图）：CLI 把所有斜杠命令都写成 `<command-name>/x</command-name>`
    // 包装的 user 行，`isLocalCommandEcho` 把 `/goal` 一起丢了。于是刷新前有气泡
    // 没横幅、刷新后有横幅没气泡——用户会以为自己的提问被吞了。
    const wrapped =
      "<command-name>/goal</command-name>\n            <command-message>goal</command-message>\n" +
      "            <command-args>分阶段找10篇新闻</command-args>";
    const items = applyCLI([], { type: "user", message: { role: "user", content: wrapped } } as never);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "user", text: "/goal 分阶段找10篇新闻" });
  });

  it("`/goal` 不带参数时还原成 `/goal`（回显里没有 args）", () => {
    const wrapped =
      "<command-name>/goal</command-name>\n            <command-message>goal</command-message>\n" +
      "            <command-args></command-args>";
    const items = applyCLI([], { type: "user", message: { role: "user", content: wrapped } } as never);
    expect(items[0]).toMatchObject({ kind: "user", text: "/goal" });
  });

  it("别的斜杠命令包装仍然整条丢掉（`/model`、`/compact` 没有信息量）", () => {
    for (const name of ["model", "compact", "clear"]) {
      const wrapped = `<command-name>/${name}</command-name>\n<command-message>${name}</command-message>\n<command-args></command-args>`;
      const items = applyCLI([], { type: "user", message: { role: "user", content: wrapped } } as never);
      expect(items, name).toEqual([]);
    }
  });

  it("`/goal` 包装行算一轮的开始（否则这一轮的耗时并进上一轮）", () => {
    const wrapped =
      "<command-name>/goal</command-name>\n<command-message>goal</command-message>\n<command-args>找新闻</command-args>";
    const rows = [
      { type: "user", message: { role: "user", content: "先问一句" }, uuid: "u1", timestamp: "2026-12-05T23:00:00.000Z" },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "答" }], usage: { input_tokens: 10, output_tokens: 5 } }, uuid: "a1", timestamp: "2026-12-05T23:00:05.000Z" },
      { type: "user", message: { role: "user", content: wrapped }, uuid: "u2", timestamp: "2026-12-05T23:00:30.000Z" },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "开始" }], usage: { input_tokens: 20, output_tokens: 8 } }, uuid: "a2", timestamp: "2026-12-05T23:00:40.000Z" },
    ];
    const turns = turnsFromTranscript(rows as never);
    expect(turns).toHaveLength(2);
    // 第二轮的耗时从 `/goal` 那一行算起（10 秒），不是从上一轮提问算（40 秒）。
    expect(turns[1].turn.durationMs).toBe(10_000);
  });

  it("不切轮：判定结果跟着回合末尾出现，不是轮首锚点", () => {
    // 按它切轮会把一轮的收尾劈成两半（见 GoalItem 的注释）。
    const items = applyCLI([], { type: "user", message: { role: "user", content: "/goal 找新闻" } } as never);
    const after = applyCLI(items, goalRow({ met: false, sentinel: false, condition: "找新闻" }));
    expect(turnSpans(after).length).toBe(turnSpans(items).length);
  });

  it("转录回放走同一条路径（itemsFromTranscript 也能出 goal）", () => {
    // 实时与回放必须是同一份口径，否则「刷新之后目标条就没了」。
    const rows = [
      { type: "user", message: { role: "user", content: "/goal 找新闻" }, uuid: "r1", timestamp: "2026-12-05T23:06:00.000Z" },
      {
        type: "attachment",
        attachment: { type: "goal_status", met: true, sentinel: false, condition: "找新闻", iterations: 3 },
        uuid: "r2",
        timestamp: "2026-12-05T23:06:40.000Z",
      },
    ];
    // `itemsFromTranscript` 收的是 `TranscriptPayload`（`{ lines, rows?, ... }`），
    // 不是裸行数组——传裸数组进去 `tr.lines ?? []` 是空的，什么都不会出来。
    const items = itemsFromTranscript({ lines: rows } as never);
    expect(goalItems(items).map((g) => g.condition)).toEqual(["找新闻"]);
  });
});

describe("applyCLI 行身份只给本帧新条目", () => {
  beforeEach(() => __resetIds());

  it("当前帧的 uuid 不写到历史条目上", () => {
    let items: Item[] = [
      { id: "old-result", seq: 0, ts: 1, kind: "result", text: "" } as Item,
      { id: "old-user", seq: 1, ts: 2, kind: "user", text: "旧消息" } as Item,
    ];
    items = applyCLI(items, {
      type: "assistant",
      uuid: "row-uuid-1",
      message: { role: "assistant", content: [{ type: "text", text: "新回答" }], model: "m" },
    });
    const old = items.filter((it) => it.id === "old-result" || it.id === "old-user");
    expect(old.every((it) => it.rowKey === undefined)).toBe(true);
    const fresh = items.find((it) => it.kind === "assistant" && it.text === "新回答");
    expect(fresh?.rowKey).toBe("row-uuid-1");
  });
});

describe("英文界面纯附件回显去重", () => {
  it("File: 前缀的本地气泡能被空正文回显认出", () => {
    let items: Item[] = appendUser([], "File: a.txt");
    items = applyCLI(items, {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text", text: '<file name="a.txt">\nhi\n</file>' }],
      },
    });
    expect(items).toHaveLength(1);
  });
});
