// `ListAgents` 这一次调用列出的子代理与对等会话。
//
// 为什么不直接显示 `item.result`：那条结果是 CLI 拼好的一段排版文本
// （`This session is tmp-d7 [2f3aab] — the name other sessions use to message it…`），
// 开头那句自我说明对读者没有信息量，而真正的清单在 `tool_use_result.sections` 里是
// 结构化的。
//
// 实测形状（2.1.326–2.1.337）：
//   sections: [
//     { kind: "subagents", total, rows: [{ id, type, status }] },
//     { kind: "sessions",  total, rows: [{ name, ref, type, status }] },
//   ]
// 两种 kind 都出现过「只有一种」与「两种都有」，也出现过 `sections: []`（一个都没有）。
// 只认这两个 kind：**新 kind 出现时忽略而不是猜**——`total` 字段说明 CLI 那边是
// 可以扩展的，猜错会让卡片写一句假话。
//
// 没有 `sections` 时（老版本 / 结果被裁剪）退回解析 `listing` 文本：它是固定格式的
// 两段（`Subagents (N):` / `Peer sessions (N):`），每段一行一条、字段用 ` · ` 分隔。
// 解析不出来就是空清单——不猜。
//
// **子代理的 id 不是给人看的**：`sections.subagents.rows` 只给 `{id, type, status}`，
// 那个 id 是 `aaef1c4e0a0c257c2` 这样的内部标识，而模型派它时写的那句描述在**本会话的
// Agent 卡片**上（`input.description`）。所以展示名要拿 id 去主消息流里查
// （`resolveAgents`），查不到才退回 id——实测 306 条列出的子代理在各自转录里
// 306 条都能对上（同一会话里一定有那张卡），所以正常情况下不会露出 id。
//
// **状态就是快照，不追实时**：这条调用记录的是「那一刻」谁在跑，读者看到的就是
// 那一刻的事实。拿主消息流里的当前状态去覆盖它属于多此一举——想看在跑什么有页头的
// 子智能体列表，那里本来就是实时的。
import type { Item, ToolItem } from "./model";
import { subagentEntries } from "./subagents";

/** 一条列出来的代理。`kind` 决定它在卡片上归到哪一段。 */
export interface ListedAgent {
  kind: "subagent" | "session";
  /**
   * 身份：子代理是 agentId（`aaef1c4e0a0c257c2`），对等会话是名字
   * （`claudecode-webui-aa`）。**不要直接显示子代理的这个值**。
   */
  id: string;
  /** 对等会话的 6 位 ref（`7c494a`）；子代理没有。 */
  ref?: string;
  /** `general-purpose` / `interactive` 这类角色词。 */
  type?: string;
  /** 调用那一刻的状态（快照，不会自己更新，见文件头的说明）。 */
  status?: string;
}

/** 补完后的行：可以直接渲染。 */
export interface ResolvedAgent extends ListedAgent {
  /** 展示名：子代理是本会话 Agent 卡片上的描述，查不到才退回 id。 */
  label: string;
}

function record(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function rowsOf(section: Record<string, unknown>, kind: ListedAgent["kind"]): ListedAgent[] {
  const rows = Array.isArray(section.rows) ? section.rows : [];
  const out: ListedAgent[] = [];
  for (const entry of rows) {
    const rec = record(entry);
    if (!rec) continue;
    // 子代理只有 id，对等会话只有 name：认错了宁可跳过这一行，也不要显示一个空标签。
    const id = kind === "subagent" ? str(rec.id) : str(rec.name);
    if (id === "") continue;
    const ref = kind === "session" ? str(rec.ref) : "";
    const type = str(rec.type);
    const status = str(rec.status);
    out.push({
      kind,
      id,
      ...(ref !== "" ? { ref } : {}),
      ...(type !== "" ? { type } : {}),
      ...(status !== "" ? { status } : {}),
    });
  }
  return out;
}

/**
 * `listing` 文本的兜底解析。
 *
 * 格式（实测）：
 *   This session is <name> [<ref>] — …
 *
 *   Subagents (2):
 *     <id>  ·  general-purpose  ·  running  ·  started 27m ago
 *
 *   Peer sessions (1):
 *     <name> [<ref>]  ·  interactive  ·  idle  ·  started 4m ago
 *
 * 只取前三个字段（名字 / 角色 / 状态）；`started …` 那段是相对时间，回放里已经过期，
 * 显示出来只会误导。
 */
function parseListing(text: string): ListedAgent[] {
  const out: ListedAgent[] = [];
  let kind: ListedAgent["kind"] | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    if (/^Subagents\s*\(\d+\):?$/i.test(line)) {
      kind = "subagent";
      continue;
    }
    if (/^Peer sessions\s*\(\d+\):?$/i.test(line)) {
      kind = "session";
      continue;
    }
    // 段落标题之外的行（开头那句自我说明、结尾那句 No reachable agents）跳过。
    if (kind === undefined) continue;
    const parts = line.split("·").map((p) => p.trim());
    const head = parts[0] ?? "";
    if (head === "") continue;
    // 对等会话的头部是 `name [ref]`，把 ref 拆出来。
    const m = /^(.*?)\s*\[([0-9a-z]+)\]$/i.exec(head);
    const id = m ? (m[1] ?? "").trim() : head;
    if (id === "") continue;
    const type = parts[1] ?? "";
    const status = parts[2] ?? "";
    out.push({
      kind,
      id,
      ...(m ? { ref: m[2] ?? "" } : {}),
      ...(type !== "" ? { type } : {}),
      ...(status !== "" ? { status } : {}),
    });
  }
  return out;
}

/** 这次调用列出了哪些代理（一个都没有 / 还在跑时是空数组）。 */
export function listedAgents(item: ToolItem): ListedAgent[] {
  const structured = record(item.structured);
  // `sections` 存在就以它为准（空数组 = 确实一个都没有），缺了才退回解析文本。
  if (Array.isArray(structured?.sections)) {
    const out: ListedAgent[] = [];
    for (const entry of structured.sections) {
      const section = record(entry);
      if (!section) continue;
      if (section.kind === "subagents") out.push(...rowsOf(section, "subagent"));
      else if (section.kind === "sessions") out.push(...rowsOf(section, "session"));
    }
    return out;
  }
  return parseListing(str(structured?.listing) || str(item.result));
}

/**
 * 把列出来的行补成可直接渲染的：子代理的**名字**从本会话的 Agent 卡片取
 * （`input.description`）——CLI 只给 `aaef1c4e0a0c257c2` 这种内部 id，模型派活时
 * 说的那句话才是人话。
 *
 * **只补名字，不动状态**：状态保持调用那一刻的快照（见文件头的说明）。
 *
 * `items` 必须是**本会话**的主消息流。传空数组时退回 id（没有更好的信息源，
 * 但至少不显示错的东西）。
 */
export function resolveAgents(listed: ListedAgent[], items: Item[]): ResolvedAgent[] {
  let byId: Map<string, string> | undefined;
  return listed.map((agent) => {
    if (agent.kind !== "subagent") {
      return { ...agent, label: agent.id };
    }
    if (!byId) {
      byId = new Map();
      for (const entry of subagentEntries(items)) byId.set(entry.agentId, entry.label);
    }
    // 查不到才退回 id：宁可显示一个内部 id，也不要凭空编一个名字。
    return { ...agent, label: byId.get(agent.id) || agent.id };
  });
}
