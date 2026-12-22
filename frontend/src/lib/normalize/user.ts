// `user` 帧 → 用户气泡 / 插话 / 工具结果回填，以及本地乐观插入（`appendUser`）。
//
// 回显去重（`echoAlreadyShown`）只对实时路径成立；转录回放必须关掉它
// （`ApplyOptions.replay`），否则用户重复发送的同一句话会被吞。

import { splitContinuation } from "../continuation";
import { timelinePromptContent } from "../timeline";

import { type Item, type SubagentInfo, type UserImage, interruptReason } from "../model";

import {
  isImageAnnotation,
  isInterruptMarker,
  isLocalCommandEcho,
  isTaskNotification,
  userSlashCommandText,
} from "../transcriptRows";

import type { ApplyOptions } from "./assistant";

import { imagesOfContent, textOfContent } from "./content";

import { type Raw, asRecord, nextId, seqOf } from "./raw";

import { applyTaskNotification, forkedSkillSubagent, isAgentTool, subagentFromResult } from "./task";

/**
 * 文本类附件在转录里的两种形态（见 `protocol.UserMessageWith`）：
 *
 * 1. **路径引用**（新）：`[File "a.txt" (12 bytes): a verbatim read-only copy is saved at
 *    "/…/files/ab/abc…/a.txt". Read that path …]`——文本附件不再内联内容，只给路径。
 * 2. **内联**（旧转录，以及存储不可用时的降级）：`<file name="a.txt">…</file>`。
 *
 * **两种都要认**：只认新的，翻到旧对话时那几行内联全文会被当成用户说的话显示出来
 * （一大段文件内容铺在气泡里）；只认旧的，新消息的附件名会从气泡里消失。
 */
const FILE_BLOCK_RE = /^<file name="([^"]*)">/;
/** 路径引用的形态；文件名允许含转义引号，所以用非贪婪匹配到 `" (`。 */
const FILE_HANDLE_RE = /^\[File "(.*?)" \(\d+ bytes\)/;
/**
 * 图片的**旁注**（`protocol.imageHandleText`）：图片本身已经内联在消息里了，
 * 这段只是告诉模型「同一张图的磁盘副本在哪」。
 *
 * **回放时必须整段忽略**，既不算正文、也不算附件名：图片已经在气泡里画出来了，
 * 再补一行「附件：a.png」是重复信息（而且这段是给模型看的英文说明，显示给用户
 * 只会让人莫名其妙）。
 */
const IMAGE_HANDLE_RE = /^\[Original file for the image above:/;

/**
 * 插话广播可以跨过的「刚落地的 result」窗口。
 *
 * 只护住「广播与交棒 result 一前一后到达」这个竞态（正常间隔几十毫秒，网络抖动
 * 放大到几秒）；真正的轮边界（用户隔了几秒重发同一句话）不在这个窗口里，照旧切。
 */
const RECENT_RESULT_WINDOW_MS = 5_000;

function fileNameOfBlock(block: unknown): string | undefined {
  const text = asRecord(block)?.text;
  if (typeof text !== "string") return undefined;
  const inline = FILE_BLOCK_RE.exec(text);
  if (inline?.[1]) return inline[1];
  const handle = FILE_HANDLE_RE.exec(text);
  if (!handle?.[1]) return undefined;
  // 路径引用里的名字是 Go 的 `strconv.Quote` 转义过的：先按 JSON 字符串还原
  // （`\"` → `"`、`\\` → `\`），失败就原样用——显示成 `a\"b.txt` 也比丢掉好。
  try {
    return JSON.parse(`"${handle[1]}"`) as string;
  } catch {
    return handle[1];
  }
}

/** 回显与本地气泡是否同一条消息：比提示词前缀，不比附件名（CLI 不带文件名）。 */
function samePromptEcho(lastText: string, prompt: string): boolean {
  if (!prompt) {
    // 纯附件消息的本地气泡文案跟界面语言走：中文是「附件：a.txt」，英文是
    // 「File: a.txt」；回显里没有正文（prompt 为空），两种前缀都要认。
    return (
      lastText === "附件" ||
      lastText.startsWith("附件：") ||
      lastText === "File:" ||
      lastText.startsWith("File: ")
    );
  }
  return (
    lastText === prompt ||
    lastText.startsWith(`${prompt}\n附件：`) ||
    lastText.startsWith(`${prompt}\nFile: `)
  );
}

/** 转录里的图片块能内联渲染的白名单（与后端接受的一组一致）。 */
const USER_IMAGE_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/**
 * 取用户消息里的图片块（本地发送的截图，或转录回放里的同一批）。
 *
 * CLI 的 image block 只有字节、没有文件名，回放时补 `image-N.<扩展名>`；
 * 只认 base64 内联，`source.type === "url"` 一律跳过——那会让界面去第三方拉图，
 * 等于把「这条消息被看过」暴露出去。
 *
 * **两种形态**：转录回放时后端把 `data` 清空、补了 `ccweb_sha256`（见 backend
 * `history/images.go`），那时图片本体走 `/api/history/image`。判据是「有 ref」，
 * 不是「data 非空」——后者在回放里恒为空，按它判会把用户发过的截图全丢掉。
 */
function userImagesOf(blocks: unknown[]): UserImage[] {
  const out: UserImage[] = [];
  for (const block of blocks) {
    const rec = asRecord(block);
    if (rec?.type !== "image") continue;
    const source = asRecord(rec.source);
    const mediaType = typeof source?.media_type === "string" ? source.media_type.toLowerCase() : "";
    const ext = USER_IMAGE_TYPES[mediaType];
    const data = typeof source?.data === "string" ? source.data : "";
    const ref = typeof source?.ccweb_sha256 === "string" ? source.ccweb_sha256 : "";
    if (ext === undefined || (data === "" && ref === "")) continue;
    const image: UserImage = { name: `image-${out.length + 1}.${ext}`, mediaType, data };
    // 只有外置的才带 ref：本地发的消息没有它，`imageSrcOf` 会退回 data URL。
    if (ref !== "") image.ref = ref;
    out.push(image);
  }
  return out;
}

export function applyUser(items: Item[], m: Raw, at: number, opts: ApplyOptions = {}): Item[] {
  const message = asRecord(m.message);
  const content = message?.content;
  const blocks = Array.isArray(content) ? content : [];
  const images = userImagesOf(blocks);
  const results = blocks.filter((b) => asRecord(b)?.type === "tool_result");
  // 上下文压缩后 CLI 会把续接提示**拼在用户下一句话前面**写成同一条 user 行
  // （见 lib/continuation.ts）。摘要是给模型看的，界面只该留用户真敲的那段；
  // 一个字的用户正文都没剩下时整条丢掉。
  const split = splitContinuation(textOfContent(content));
  if (split.injected && split.rest === "" && images.length === 0) return items;

  if (results.length > 0) {
    // tool_use_result 是**整条消息**上的单值；一条 user 行里出现多个 tool_result 时
    // 它只属于其中一个，套到其它卡片上会让 Edit 画出别的文件的 diff。
    const structured = results.length === 1 ? (m.tool_use_result ?? m.toolUseResult) : undefined;
    let out = items;
    for (const r of results) {
      const block = asRecord(r)!;
      const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
      const text = textOfContent(block.content);
      const images = imagesOfContent(block.content);
      const isError = block.is_error === true;
      out = out.map((it) => {
        if (it.kind !== "tool" || it.toolUseId !== toolUseId) return it;
        // Agent 工具的最终报告里带着 agentId 与 <usage>：回放历史时没有 task 事件，
        // 靠它把卡片补成「已完成 + 用量 + 可查看对话」。
        // `Skill`（context: fork）同理：结构化 toolUseResult 里有 status=forked 与
        // agentId，不认它就会在刷新后丢掉子代理身份、再补出一张假 Agent 卡。
        const sub = isAgentTool(it.name)
          ? subagentFromResult(text, isError)
          : it.name === "Skill"
            ? forkedSkillSubagent(structured, text, isError, it.input)
            : undefined;
        const subagent: SubagentInfo | undefined = sub
          ? {
              taskId: it.subagent?.taskId ?? sub.agentId ?? "",
              ...it.subagent,
              ...sub,
              status: sub.status ?? it.subagent?.status ?? "running",
            }
          : it.subagent;
        return {
          ...it,
          result: text,
          isError,
          // 结果落地时刻：轨迹面板画工具耗时就靠它（`ts` 是调用开始的时刻）。
          doneAt: at,
          structured: structured ?? it.structured,
          ...(images.length > 0 ? { images } : {}),
          ...(subagent ? { subagent } : {}),
        };
      });
    }
    return out;
  }

  // 用户真的敲的那条斜杠命令（`/goal <条件>`）先还原成气泡。
  //
  // CLI 把**所有**斜杠命令都写成 `<command-name>/x</command-name>` 包装的 user 行，
  // 其中绝大多数（`/model`、`/clear`、`/compact`）在界面上有等价入口、用户敲的那句
  // 也没有信息量，按回显丢掉是对的。但 `/goal <条件>` 不一样：**条件原文是用户写的，
  // 别处一个字都看不到**（`goal_status` attachment 只有它的一份副本，而且只在回放里
  // 出现）。丢掉之后刷新页面，整条对话就以「目标已设定」横幅开头——用户会以为自己
  // 的提问被吞了（实测截图报的就是这个：刷新前有气泡没横幅，刷新后有横幅没气泡）。
  //
  // 名单在 `transcriptRows.USER_INPUT_COMMANDS`，判据与 `PINNED_COMMANDS` 同一条：
  // 「界面上有没有等价入口」。
  const slash = userSlashCommandText(textOfContent(content));
  if (slash !== undefined) {
    if (!opts.replay && echoAlreadyShown(items, slash)) return items;
    return [
      ...items,
      {
        id: nextId(),
        seq: seqOf(items),
        ts: at,
        kind: "user",
        text: slash,
        ...(opts.interjected ? { interjected: true } : {}),
      },
    ];
  }

  // 本地命令回显（/model 之类的 stdout、斜杠命令包装）整条丢弃：
  // 它不是用户说的话，也不是模型输出，渲染成气泡只会污染会话。
  if (isLocalCommandEcho(textOfContent(content))) return items;

  // 附图注解（`[Image: source: …]` / `[Image: original …, displayed at …]`）：
  // 转录里它带 `isMeta`，实时流里**没有**（见 isImageAnnotation 上的注释），
  // 不挡的话每次 Read 一张图，用户气泡里就凭空多出一条英文注解。
  if (isImageAnnotation(textOfContent(content))) return items;

  // 后台任务通知同样是 CLI 注入的 user 行（`isMeta` 是 null，绕过顶上那道过滤）。
  // 不挡的话，停进对话里就多出一坨 `<task-notification>` 的原始 XML，还带着一串
  // task-id 与英文说明。
  //
  // 结论折进卡片后，**只有真的开了新一轮时才留 `wake`**（见 WakeItem）：CLI 自己在
  // turnIndex 上也是这么记的，丢掉 completed 的 wake 会让等待子代理的那几段并进
  // 上一个回合，界面上来回挂 / 撤「已完成」。
  //
  // **但 `stopped` 不是新一轮**（2026-12 修正，实测 2.1.337）：手动停止后台任务、
  // 以及「上个会话残留任务」的补发，都可能写一条 `<status>stopped</status>` 的
  // user 行，可 CLI 之后**没有新 init、没有正文、没有 result**——它并不是在回答什么。
  // 早先这里假设「转录里有这条 user 行 = 确实开了一轮」，被那条残留补发推翻：
  // 重进对话就会多出一个「后台命令已停止」的唤醒框、轮次也多一格（用户多次截图）。
  // 现在这类通知在 `applyTaskNotification` 里**不产生任何消息项**（只把状态折进
  // 工具卡片），详见那里的注释。
  if (isTaskNotification(textOfContent(content))) {
    // 被吸收进当前回合的通知根本不写 user 行（只留一条 queued_command，见
    // `applyTaskEvent` 的注释），所以走到这里的一定是落了盘的那条——
    // 是否切轮由 `opensTurn`（`applyTaskNotification` 内部）按 status 判定。
    return applyTaskNotification(items, textOfContent(content), at);
  }

  // CLI 的中断标记：单独渲染成一句中性的「已中断」，不占用户气泡。
  // 连续中断（用户连按 Esc）只留一条，否则每按一次多一行。
  const marker = textOfContent(content).trim();
  if (isInterruptMarker(marker)) {
    const last = items[items.length - 1];
    if (last && last.kind === "interrupt") return items;
    return [
      ...items,
      { id: nextId(), seq: seqOf(items), ts: at, kind: "interrupt", marker, reason: interruptReason(marker) },
    ];
  }

  // 附件消息会被 CLI 原样回显（图片/PDF 是 image/document block，文本文件是
  // 额外的 text block）。回放历史时没有本地气泡兜底，这里必须自己拼出
  // 「提示词 + 附件名」——否则内联的文件全文会当成用户说的话显示出来。
  const textBlocks = blocks.filter((b) => asRecord(b)?.type === "text");
  // 图片旁注（见 `IMAGE_HANDLE_RE`）先剔掉：它既不是正文，也不该变成「附件：」。
  const isImageNote = (b: unknown) => {
    const text = asRecord(b)?.text;
    return typeof text === "string" && IMAGE_HANDLE_RE.test(text);
  };
  const contentBlocks = textBlocks.filter((b) => !isImageNote(b));
  const fileBlocks = contentBlocks.filter((b) => fileNameOfBlock(b) !== undefined);
  const promptBlocks = contentBlocks.filter((b) => fileNameOfBlock(b) === undefined);
  const documentCount = blocks.filter((b) => asRecord(b)?.type === "document").length;
  // 认不出来的图片（url 来源、缺 data）：不能内联渲染，但仍要告诉用户「这里有过一张图」，
  // 否则整条消息会因为既没有正文、也没有可画的图而被丢掉。
  const imageBlockCount = blocks.filter((b) => asRecord(b)?.type === "image").length;
  const unrenderableImages = Math.max(0, imageBlockCount - images.length);
  const attachmentEcho =
    images.length > 0 || unrenderableImages > 0 || documentCount > 0 || contentBlocks.length > 1 || fileBlocks.length > 0;
  if (attachmentEcho) {
    // 空数组不能走 textOfContent：它会把「无可读文本」降级成 JSON 预览（"[]"），
    // 拼出来的气泡就变成 "[]\n附件：a.txt"。
    const raw = promptBlocks.length > 0 ? textOfContent(promptBlocks) : "";
    // 续接提示与用户这句话拼在同一条里时，只留用户真敲的那段（见 applyUser 开头）。
    const rawPrompt = splitContinuation(raw).rest;
    // 时间线讨论 / 控制请求的气泡只显示「内容」；完整包装留给模型。
    const prompt = timelinePromptContent(rawPrompt) ?? rawPrompt;
    const names = fileBlocks
      .map(fileNameOfBlock)
      .filter((n): n is string => typeof n === "string" && n !== "");
    const binaries = documentCount + unrenderableImages;
    if (binaries > 0) names.push(`${binaries} 个图片/PDF`);
    // 图片不进正文：气泡里直接画出来，再写一行「附件：a.png」是重复信息。
    const display = [prompt, ...names.map((n) => `附件：${n}`)].filter(Boolean).join("\n");
    const last = items[items.length - 1];
    // 只有「本地刚插入的那条就是这条回显」时才丢弃。原先只看最后一条是不是 user：
    // 上一轮被中断（没有 assistant 行）时，下一条带附件的消息会被整条吞掉。
    // 比对只能比提示词前缀：CLI 的 image/document block 不带文件名，本地气泡对
    // 不可内联的附件写的是「附件：a.pdf」，回显只能拼出「附件：1 个图片/PDF」。
    // 只发了一张图、没有正文时两边 text 都是空串，只能靠「都有图片」认出来。
    //
    // **转录回放不做这套判定**（`opts.replay`）：那边没有本地乐观气泡，每一条 user 行
    // 都是真的发过的，附件消息尤其容易被「上一轮同样那句话」吞掉。
    if (!opts.replay) {
      const onlyImages = prompt === "" && last?.kind === "user" && last.text === "" && (last.images?.length ?? 0) > 0;
      if (last && last.kind === "user" && (samePromptEcho(last.text, prompt) || (images.length > 0 && onlyImages))) {
        return items;
      }
    }
    return [
      ...items,
      {
        id: nextId(),
        seq: seqOf(items),
        ts: at,
        kind: "user",
        text: display,
        ...(images.length > 0 ? { images } : {}),
        ...(opts.interjected ? { interjected: true } : {}),
      },
    ];
  }

  // 纯用户文本：本地发送时已经插过一条，这里按内容去重，避免重复。
  // 转录回放例外（见 `ApplyOptions.replay`）：那里的每条 user 行都是真的发过的。
  const rawText = split.rest;
  const text = timelinePromptContent(rawText) ?? rawText;
  if (!text) return items;
  if (!opts.replay && echoAlreadyShown(items, text)) return items;
  return [
    ...items,
    {
      id: nextId(),
      seq: seqOf(items),
      ts: at,
      kind: "user",
      text,
      ...(opts.interjected ? { interjected: true } : {}),
    },
  ];
}

/**
 * 本地是不是已经插过这条用户消息了（CLI 回显 / 后端广播都走这一份判定）。
 *
 * **不能只看最后一条**：`items` 尾项是 thinking / tool 时（回合已经跑起来了）
 * 原来的判定直接失效。这在本机发的消息上不明显——那种情况回显紧跟着本地插入，
 * 尾巴就是那条气泡；但**插话**恰恰发生在回合进行中，本地气泡后面已经跟了一堆
 * 过程内容，于是回显被当成「又一条用户消息」插进来，把这一轮切成两半（前半截被
 * 当成「已完成」收起来、还冒出复制按钮）。
 *
 * 往回找的边界是**上一条 `result`**：一轮之内的本地气泡才算候选。跨过 result
 * 就是上一轮的事了，那里出现同样的话是用户真的又发了一遍，不能吞。
 * 例外见 `crossRecentResult`：交棒 result 刚落地的一小段窗口内仍允许跨过去比，
 * 否则插话广播晚于 result 到达时会被当成新一轮的回显补出第二条气泡。
 *
 * `hasImages` 为真时，两条都没有正文的空文本消息也算同一条（图片消息两边都可能
 * 没有文字，只能靠「都有图」认）。
 *
 * 只用 CLI 回显那条路（`applyUser`）：本地乐观气泡 + CLI 把 stdin 里的消息回显回来。
 * `prompt.echo` 广播走 `promptEchoShown`——它必须**精确比对**，理由见那里。
 */
function echoAlreadyShown(items: Item[], text: string, hasImages = false): boolean {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i];
    if (it.kind === "result") return false; // 出了这一轮：不跨轮比对
    if (it.kind !== "user") continue;
    if (samePromptEcho(it.text, text)) return true;
    if (hasImages && it.text === "" && (it.images?.length ?? 0) > 0) return true;
  }
  return false;
}

/**
 * `prompt.echo` 广播对应的那条**本机**气泡是不是已经在了。
 *
 * **只认本机乐观插入的那条**（`item.local === true`）。回放出来的历史气泡与
 * 广播补进来的气泡都不算候选——它们只是「以前也说过一样的话」或「以前也发过
 * 同名附件」。把它当候选的话（用户报的「在对话里时图片 / 表情包 / 附件不出现，
 * 刷新后才有」）：
 *   - 转录回放里没有 `result` 行，按 `result` 划的轮边界永远触发不到，往回扫
 *     会一路扫到上一轮的历史气泡；
 *   - QQ 表情包的占位文本 `<faceType=6,…>` **每条都一样**，同一个文件连发两次
 *     附件名也一样——逐字比对就会命中那条旧气泡，新广播被整条吞掉。
 *
 * 也不能复用 `samePromptEcho`：它把「没有正文的附件消息」当通配符（`prompt === ""`
 * 时只比 `startsWith("附件：")`），那是给 CLI 回显用的（回显的附件文案与本地气泡
 * 本来就不同，只能放宽）。这里两边文案是同一套拼法，精确比对即可：文字相同、
 * 图片按字节相同（`sameUserImages`）。
 * 允许跨过刚落地的交棒 result（插话打断回合时 CLI 几毫秒内就发 result，广播落在
 * 它后面到达）——窗口之外 result 就是真正的轮边界，不跨。
 */
function promptEchoShown(items: Item[], text: string, images: UserImage[]): number {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i];
    if (it.kind === "result") {
      if (crossRecentResult(it)) continue;
      return -1; // 出了这一轮：不跨轮比对
    }
    if (it.kind !== "user" || !it.local) continue;
    if (it.text !== text) continue;
    // 文字对上了，还要确认图片也是同一组：同一条占位文本（表情包）配不同的图是两条消息。
    if (images.length > 0 || (it.images?.length ?? 0) > 0) {
      if (sameUserImages(it.images, images)) return i;
      continue;
    }
    return i;
  }
  return -1;
}

/**
 * 两张图片附件是不是同一份字节。
 *
 * 广播里的 `data` 一定非空（网关 base64 了存储里的字节），而转录回放外置的图片
 * `data` 是空串、只有 `ref`（见 `lib/imageRef`）——所以这里用「`data` 非空且相等」
 * 判，回放出来的旧图片气泡不会误命中新广播。
 */
function sameUserImages(a: UserImage[] | undefined, b: UserImage[]): boolean {
  if (!a || a.length !== b.length) return false;
  return a.every((img, i) => img.data !== "" && img.data === b[i].data);
}

/**
 * 这条 result 是不是「刚刚」落地的交棒 result。
 *
 * 插话打断一个正在跑的回合时，CLI 在几毫秒内就发 `result`（交棒）——比网关的
 * `prompt.echo` 广播还快（广播要排在写盘/记账之后时更慢，见 gateway 的 dispatch）。
 * 本地气泡乐观插入在前、result 与广播相继到达：去重要是被这条 result 拦住，
 * 广播就补出第二条气泡，而转录里只有一条（刷新后又只剩一条）。给一个**几秒**的
 * 宽限窗：窗口内 result 不算边界。窗口必须短——它是「同一条消息的两个到达时刻」
 * 之间的正常间隔，不是「用户隔了几秒重发同一句话」的豁免；后者跨过真正的轮边界，
 * 该显示成两条。
 */
function crossRecentResult(result: Extract<Item, { kind: "result" }>): boolean {
  return Date.now() - result.ts <= RECENT_RESULT_WINDOW_MS;
}

/**
 * 本地插入一条用户消息（不等后端回显）。
 *
 * `interjected` 标出「这是插话」（`priority=now`）：它并入当前回合，**不切轮**。
 * 切轮规则见 `lib/process.turnSpans` 与 `lib/turns.turnsOf`。
 */
export function appendUser(items: Item[], text: string, images?: UserImage[], interjected = false): Item[] {
  const item: Item = {
    id: nextId(),
    seq: seqOf(items),
    ts: Date.now(),
    kind: "user",
    text,
    ...(images !== undefined && images.length > 0 ? { images } : {}),
    ...(interjected ? { interjected: true } : {}),
    // 本机乐观插入：`prompt.echo` 的去重只认它（见 `promptEchoShown`）。
    local: true,
  };
  return [...items, item];
}

/**
 * 把「别的设备发出的提示词」补进本机消息流（后端 `prompt.echo`）。
 *
 * 用户气泡是本地乐观插入的，CLI 又不回显 stdin 里的消息：不补这一步，另一台设备
 * 上只会看到模型突然开始思考，用户发的那句话不见了。
 *
 * 去重走 `promptEchoShown`：**只认本机乐观插入的那条**（`local: true`），见那里的
 * 注释（历史回放气泡与广播补进来的气泡都不算候选）。发送方自己也会收到这条广播，
 * 命中本机气泡后丢弃；补进来的 echo 带 `echoed: true`，所以「同一个设备连发两次
 * 同一句话」时，第二条广播不会命中第一条补进来的气泡被吞掉——另一台设备上就少一条。
 * `label` 是本机界面的「附件：」文案（发送方那台设备的语言可能不同，所以文案由
 * 收到的一方决定）。
 */
export function appendPromptEcho(
  items: Item[],
  echo: { id?: string; text?: string; files?: string[]; images?: UserImage[]; interjected?: boolean; at?: number },
  label = "附件：",
): Item[] {
  const rawPrompt = (echo.text ?? "").trim();
  const prompt = timelinePromptContent(rawPrompt) ?? rawPrompt;
  const files = (echo.files ?? []).filter((name) => name !== "");
  const images = echo.images ?? [];
  const text = [prompt, ...files.map((name) => `${label}${name}`)].filter(Boolean).join("\n");
  if (!text && images.length === 0) return items;
  // 这条 broadcast 对应的 user 行已经在消息流里了（转录回放里的同一行 / 之前补过的
  // 同一条）：靠 uuid（= 转录 user 行的 `uuid`，`Item.rowKey`）认，不管它落在哪一轮、
  // 文本或附件是否与历史撞名。迟连上来的连接从 `session.snapshot` 重发 echo 时就是
  // 这一条在去重（历史里同名文本、表情包占位每条都一样，不能靠内容比）。
  const id = (echo.id ?? "").trim();
  if (id !== "" && items.some((it) => it.kind === "user" && it.rowKey === id)) return items;
  // 本机刚发过同一条：不重复。
  //
  // **往回找整轮**而不是只看最后一条，理由同 `echoAlreadyShown`：插话发生在回合
  // 进行中，本地气泡早被后续的 thinking / tool 顶走了，只看尾巴会把广播当成新消息
  // 再插一条——那条没有 `interjected` 标记，于是把这一轮切成两半。
  // 还允许跨过「刚落地的交棒 result」：插话打断正在跑的回合时 CLI 几毫秒内就发
  // result，广播要是排在它后面到达，没有这个豁免就会被 result 拦住、补出第二条
  // 气泡（转录里只有一条，刷新后又只剩一条）。
  // `promptEchoShown`（不是 `echoAlreadyShown`）：只认 `local`（本机乐观插入的那条），
  // 且精确比对文字与图片——否则历史里同样文本（QQ 表情包占位每条都一样）或同名附件
  // 会把新广播整条吞掉（见那里的注释）。
  const localAt = promptEchoShown(items, text, images);
  if (localAt >= 0) {
    // 本机那条补记 uuid（= `rowKey`）：下次重连 / 重读转录带回同一条 echo 或转录行
    // 时按 uuid 认得出它（不然跨过轮末之后 `local` 匹配不到，快照重发会补出第二条）。
    const local = items[localAt];
    if (id === "" || local.kind !== "user" || local.rowKey === id) return items;
    const tagged = items.slice();
    tagged[localAt] = { ...local, rowKey: id };
    return tagged;
  }
  const at = echo.at;
  return [
    ...items,
    {
      id: nextId(),
      seq: seqOf(items),
      // 服务端给的发出时刻优先（与转录里的原始时间戳同一口径）；缺席才用到达时刻。
      ts: typeof at === "number" && Number.isFinite(at) && at > 0 ? at : Date.now(),
      kind: "user",
      text,
      ...(images.length > 0 ? { images } : {}),
      // 别的设备插的一句话：同样并进当前回合，不切轮（跟本机发送那条一个口径）。
      ...(echo.interjected ? { interjected: true } : {}),
      // 标出来源：下一次广播不能再被这条吞掉（见上面的注释）。
      echoed: true,
      // uuid 与转录里那条 user 行相同：转录回放/快照重发都能据此认回同一条。
      ...(id !== "" ? { rowKey: id } : {}),
    },
  ];
}
