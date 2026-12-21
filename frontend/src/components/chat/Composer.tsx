import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { CommandInfo, WireAttachment } from "../../transport/types";
import { useAppStore } from "../../store/useAppStore";
import { commandDescription, commandLabel, permissionLabel } from "../../lib/labels";
import { commandKind, matchCommands, sortCommands, userCommands } from "../../lib/commands";
import { canPickFnos, fnosHostAvailable, pickFnosFiles } from "../../lib/fnos";
import { applyMention, formatMention, mentionPath, type MentionToken } from "../../lib/mention";
import { blocksToPrompt, blocksText, fromDraftForEditor, hasContent, quoteTextsOf, type ComposerValue } from "../../lib/composerValue";
import { ComposerEditor, type ComposerEditorHandle, type ComposerKeyEvent } from "./ComposerEditor";
import { MentionMenu } from "./MentionMenu";
import { CommandMenu } from "./CommandMenu";
import { commandIcon } from "./commandIcons";
import { useMention, type MentionKeyEvent } from "./useMention";
import { draftKeyFor, readDraft, readDraftContent, writeDraftContent } from "../../lib/drafts";
import {
  readDraftAttachments,
  writeDraftAttachments,
  type DraftAttachmentRef,
} from "../../lib/draftAttachments";
import {
  fetchDraftAttachment,
  releaseDraftAttachment,
  uploadDraftAttachment,
} from "../../lib/draftAttachmentStore";
import { resolveBusySubmit, useBusyEnter } from "../../lib/busyEnter";
import { hasTouchPointer } from "../../lib/pointer";
import { HIDDEN_FILE_INPUT } from "../../lib/platform";
import { useLocale, useT } from "../../lib/i18n";
import type { ModelOption } from "../../lib/providerForm";
import {
  attachmentDataUrl,
  attachmentFromBase64,
  clipboardFiles,
  formatBytes,
  readAttachment,
  withPastedName,
  toWireAttachment,
  type PendingAttachment,
} from "../../lib/attachments";
import { Button } from "../common/Button";
import { Select } from "../common/Select";
import { askConfirm } from "../common/SystemDialogs";
import {
  isDangerousPermissionMode,
  permissionModeWarning,
  permissionModeOptionsFor,
  requiresPermissionModeConfirm,
  sandboxModesUsable,
  sandboxProfile,
} from "../../lib/permissionModes";
import { permissionModeIcon } from "../common/PermissionModeIcon";
import { Menu, toggleAnchor, type MenuItem } from "../common/Menu";
import { IconClock, IconClose, IconFile, IconFolder, IconPlus, IconSend, IconStop, IconTrash } from "../common/Icons";
import { ModelMenu } from "./ModelMenu";
import { ImageLightbox } from "./ImageLightbox";
import type { QueuedPrompt } from "../../lib/queue";

interface Props {
  disabled: boolean;
  /** 这条对话发不出去（目录未授权）：只禁用发送，保留输入框里的草稿与焦点。 */
  sendBlocked: boolean;
  /**
   * 「为什么发不出去」的那句话，由 `ChatPane` 统一算（它在手边有全部上下文：
   * 连接状态、这条对话的 cwd 有没有授权、是不是新对话页正在起进程）。
   *
   * 只给 `sendBlocked` 那一档用——「这条对话的目录根本没授权」不是断线也不会重连，
   * 说成「正在重连…」是假话。
   */
  connHint?: string;
  starting: boolean;
  commands: CommandInfo[];
  busy: boolean;
  /** 待发送队列（回合进行中提交的消息），显示在输入框上方，可改可删。 */
  queued: QueuedPrompt[];
  placeholder?: string;
  /**
   * 草稿的键（`lib/drafts.ts` 的 `draftKeyFor(activeId, workspace)`）。
   * 每次改动都按它落盘，重进前端（页面重载 / APP 被杀）之后还能捡回来。
   */
  draftKey: string;
  modelOptions: ModelOption[];
  selectedKey: string;
  selectedEffort: string;
  permissionMode: string;
  onSelectModel: (provider: string, model: string) => void;
  onSelectEffort: (effort: string) => void;
  onPermissionMode: (mode: string) => void;
  /**
   * `@` 补全的根：会话 cwd（新对话时是当前工作区）。空串表示还没有授权目录，
   * 此时只保留「从飞牛选择」那一行。
   */
  cwd: string;
  /**
   * 禁用 `@` 文件引用（聊天模式）：那个模式没有文件工具，`@路径` 发出去模型读不到，
   * 只会在正文里留下一条不可能执行的指令（见 docs/pitfalls/session-modes.md 4.24）。
   * 菜单照常不弹、`@` 当普通字符。
   */
  mentionDisabled?: boolean;
  /** 返回 false 表示没发出去（连接断开等），此时输入框必须保留草稿与附件。 */
  onSend: (
    text: string,
    attachments: WireAttachment[],
    opts?: { priority?: "now" },
  ) => Promise<boolean>;
  /** 只入队，不立刻写给 claude（回合进行中按 Enter 走这里）。 */
  onQueue: (text: string, attachments: WireAttachment[]) => boolean;
  onDropQueued: (id: string) => void;
  /** 改一条待发送（位置不变）；正文与附件都清空时后端会把它删掉。 */
  onEditQueued: (id: string, text: string, attachments: WireAttachment[]) => void;
  /** 进入/退出某条待发送的编辑态（编辑期间后端按住自动发送）。 */
  onEditingQueued: (id: string | null) => void;
  /** 把一条待发送消息立刻写进 stdin（插话，CLI 会在下一个工具边界并入本轮）。 */
  onSteerQueued: (id: string) => void;
  onInterrupt: () => void;
  footer?: ReactNode;
}

/**
 * 权限模式选项由沙箱开关决定（见 lib/permissionModes）。
 *
 * 没有「空模式」：空值与 default 等价，单列一项只会让人以为有两种默认。
 */

/**
 * 输入框（与待发送队列的编辑框）的最大高度，px。
 *
 * **必须与 `styles.css` 里 `.composer-editable` / `.composer-textarea` 的 `max-height`
 * 是同一个值**：编辑器那边由 CSS 封顶（`contentEditable` 不能用 `scrollHeight` 手法
 * 控制高度），textarea 这边由 `Math.min(scrollHeight, …)` 现算，两个数字对不上时
 * 表现是「写到一半就不长了」或者「长过了头再被 CSS 压回去」。
 */
const COMPOSER_MAX_HEIGHT = 200;

/** 内容地址（`sha256:<hex>`）——服务端存的附件 id；本地随机 id 不是这个形状。 */
function isContentId(id: string): boolean {
  return /^sha256:[0-9a-f]{64}$/.test(id);
}

/**
 * 当前这一格草稿的键：优先读 store 里的最新 activeId / workspace。
 *
 * `draftKeyRef` 要等新 `draftKey` 渲染后的 effect 才更新，而 `submit` 里
 * `await onSend` 可能在这次渲染**之前**就落定——新对话页发首条消息正是这样：
 * `materializeNewChat` 在 `onSend` 里同步换了 `activeId`，并把草稿
 * `moveDraft(ws:<目录>, 新 id)` 搬到了新键下。若这里仍拿旧的 `ws:<目录>` 当
 * 「发送后的键」，就会误判成「键没变」：新键下那份刚发出去的正文没被清掉，
 * 随后换键 effect 又把它恢复进输入框（用户报的「发送后输入框内容残留」）。
 * 这里直接取与 `ChatPane` 算 `draftKey` 同一个源的最新值；组件独立渲染
 * （store 里没有状态）时退回传入的键。
 */
function currentDraftKey(fallback: string): string {
  const s = useAppStore.getState();
  return draftKeyFor(s.activeId, s.currentWorkspace) || fallback;
}

/** 把某一格草稿读成编辑器值（首次挂载的懒初始化与换键 effect 共用）。 */
function draftValueFor(key: string): ComposerValue {
  return fromDraftForEditor(key ? readDraftContent(key) : { text: "", quotes: [] });
}

/** 草稿附件无法恢复 / 卸载时仍未传完的提示（对齐 DSH 的 `attachments.unavailable`）。 */
const ATTACHMENTS_UNAVAILABLE_ZH = "部分草稿附件已失效，请重新添加";
const ATTACHMENTS_UNAVAILABLE_EN = "Some draft attachments are no longer available; add them again";

/**
 * 页面卸载时还有没传完的附件，它们只存在内存里、刷新后必然丢失。
 * 对齐 DSH 的 `pagehide` 标记：记下草稿键，下次挂载时给一句提示，别让附件无声消失。
 */
const UNLOAD_MARK_PREFIX = "ccweb-draft-attachments-unloaded:";

function writeUnloadMark(key: string): void {
  try {
    localStorage.setItem(`${UNLOAD_MARK_PREFIX}${key}`, "1");
  } catch {
    // localStorage 不可用：只是少一条提示，不影响草稿与发送。
  }
}

function takeUnloadMark(key: string): boolean {
  try {
    const k = `${UNLOAD_MARK_PREFIX}${key}`;
    const marked = localStorage.getItem(k) !== null;
    localStorage.removeItem(k);
    return marked;
  } catch {
    return false;
  }
}

function dropUnloadMark(key: string): void {
  try {
    localStorage.removeItem(`${UNLOAD_MARK_PREFIX}${key}`);
  } catch {
    // 同上：清不掉标记最多在下次打开时说一句，不能影响页面本身。
  }
}

/** 把一份附件折成草稿清单里的那条记录（不含字节）。 */
function refOf(attachment: PendingAttachment): DraftAttachmentRef {
  return {
    id: attachment.id,
    name: attachment.name,
    mediaType: attachment.mediaType,
    size: attachment.size,
    at: Date.now(),
  };
}

/** 输入卡：Enter 发送、Shift+Enter 换行；"/" 唤起命令补全。 */
export function Composer({
  disabled,
  sendBlocked,
  connHint,
  starting,
  commands,
  busy,
  queued,
  placeholder,
  draftKey,
  modelOptions,
  selectedKey,
  selectedEffort,
  permissionMode,
  cwd,
  mentionDisabled = false,
  onSelectModel,
  onSelectEffort,
  onPermissionMode,
  onSend,
  onQueue,
  onDropQueued,
  onEditQueued,
  onEditingQueued,
  onSteerQueued,
  onInterrupt,
  footer,
}: Props) {
  const t = useT();
  const locale = useLocale();
  // 回合进行中 Enter / 发送按钮是排队还是插话（设置 → 通用的「繁忙时的发送行为」）。
  const busyEnter = useBusyEnter();
  // 当前模式的显示名：窄屏下触发器只留图标，这个字符串还要给 aria-label 用。
  //
  // **名字跟着沙箱走**（`sandboxUsable`，定义在下面）：`bypassPermissions` 在沙箱
  // 生效时叫「完全权限」（它确实是唯一跳出沙箱的那一档），没生效时叫「跳过权限」
  // ——这时没有沙箱可跳，叫「完全权限」会让人以为它还多给了什么。
  const sandboxEnabled = useAppStore((s) => s.settings?.sandbox_enabled ?? true);
  const sandboxAvailable = useAppStore((s) => s.sandbox?.available);
  const sandboxUsable = sandboxModesUsable(sandboxEnabled, sandboxAvailable);
  const autoModeEnabled = useAppStore((s) => s.settings?.auto_mode_enabled ?? false);
  const modeLabel = permissionLabel(permissionMode || "default", locale, sandboxUsable);
  /**
   * 输入框的混排内容：正文与引用**按位置**排在一起（`lib/composerValue`）。
   *
   * 初始内容同步从本地草稿读出来（对齐 DSH：在首帧渲染前就恢复，不在 effect 里
   * 晚一拍补一遍，否则刷新时先闪一帧空输入框再长出草稿）。
   */
  const [value, setValue] = useState<ComposerValue>(() => draftValueFor(draftKey));
  /**
   * `text` 这一格仍然保留：它是**无引用时的正文投影**，给 `@` token 检测与「正文
   * 空不空」这些只关心文字的路径用（`mentionAt` 是纯文本函数）。两者由 `updateValue`
   * 一起更新，不会漂。
   */
  const [text, setText] = useState(() => blocksText(value));
  /**
   * 外部换内容的序号：切对话、发送后清空、程序化插入之后用它让编辑器重建。
   *
   * **不能用 `value` 本身驱动编辑器**：用户每敲一个字 `value` 都变，编辑器会随之
   * 重建、光标跳回开头。这里只在「外部要换掉整份内容」时才递增（与 `ComposerEditor`
   * 的 `revision` 约定一致）。
   */
  const [valueRevision, setValueRevision] = useState(0);
  /**
   * 正文与引用的「此刻值」，给落盘与请求消费用。
   *
   * 为什么不能只用 state 闭包：同一个事件里可能先改正文再改引用，第二次写盘拿到的
   * 会是上一次的旧值。ref 在 setter 里同步更新，两者永远一致。
   */
  const textRef = useRef(text);
  const valueRef = useRef(value);
  // 编辑器实例（程序化插入引用、聚焦、清空都走它）。
  const editorRef = useRef<ComposerEditorHandle | null>(null);
  /**
   * 测试辅助：把编辑器句柄挂到 `globalThis` 上，供 `test/composerInput` 取用。
   *
   * **生产代码不 import 任何测试模块**（那会把测试辅助打进产物，是否被 tree-shake
   * 掉完全取决于打包器）。这里只是往全局对象上写一个字段，`MODE` 不是 `test` 时
   * 整段条件恒假、字段也不会存在。
   */
  useEffect(() => {
    if (import.meta.env.MODE !== "test") return;
    const g = globalThis as { __ccwebComposerEditor?: ComposerEditorHandle | null };
    // 用 getter 而不是一次性快照：本组件挂载时子组件的 effect 还没跑完，
    // `editorRef.current` 此刻是 null；等到测试真的去取句柄时它才有值。
    Object.defineProperty(g, "__ccwebComposerEditor", {
      configurable: true,
      get: () => editorRef.current,
    });
    return () => {
      delete (g as { __ccwebComposerEditor?: unknown }).__ccwebComposerEditor;
    };
  }, []);
  // 光标是 `@` 补全的唯一输入：token 从光标往前扫，移动光标就要重新判断。
  const [caret, setCaret] = useState(0);
  const [files, setFiles] = useState<PendingAttachment[]>([]);
  // 异步链路（选文件读取、上传完成、发送）都要基于**最新**附件列表，不能读渲染
  // 闭包里的 `files`；setFiles 统一走 updateFiles 保持 ref 同步。
  const filesRef = useRef<PendingAttachment[]>([]);
  const updateFiles = (next: PendingAttachment[]) => {
    filesRef.current = next;
    setFiles(next);
  };
  const updateFilesWith = (fn: (prev: PendingAttachment[]) => PendingAttachment[]) => {
    updateFiles(fn(filesRef.current));
  };
  // 点附件缩略图看大图（只对图片有意义）。存 id 而不是快照：附件被删/被发出去时
  // `files` 一变，预览会自己关掉。
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  /** 独立 Web 下弹窗被拦时拿到的飞牛授权页地址（渲染成可点链接）。 */
  const [fnosAuthUrl, setFnosAuthUrl] = useState("");
  /**
   * 正在上传的附件进度：`附件 id（前端随机 id）→ 已传字节 / 总字节`。
   *
   * 只在「还没拿到内容地址」的那段时间里有值——上传成功后这一条就删掉，芯片上
   * 那条细进度条随之消失。**不放进 `PendingAttachment`**：那是附件的持久形状，
   * 会被写进草稿清单与服务端，进度是纯 UI 的瞬时状态，混进去会让「刷新之后还在」
   * 那条链路上多出一个永远为 0 的字段。
   *
   * 用 state 而不是 ref：进度要驱动重渲染，ref 改了不会重画。
   */
  const [uploadProgress, setUploadProgress] = useState<Record<string, { loaded: number; total: number }>>({});
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  // 待发送的面板里同一时刻只展开一个编辑框（entries 是异步来的，id 对不上就自动收起）。
  const [editingQueued, setEditingQueued] = useState<{ id: string; text: string; attachments: WireAttachment[] } | null>(
    null,
  );
  const ref = useRef<HTMLTextAreaElement>(null);
  const editRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // 添加菜单贴在这张卡上展开：同宽、左右对齐、朝上长（对齐 DSH），不盖住输入框。
  const cardRef = useRef<HTMLDivElement>(null);
  // 菜单吃掉的按键（Tab/Enter/Esc）会在 keyup 时带回**旧的** DOM 光标位置：
  // 刚把 `@REA` 换成 `@README.md `，keyup 再用旧位置同步一次就会把菜单重新弹出来。
  const skipCaretSync = useRef(false);
  // 上一次处理过的「引用到对话」请求（seq 单调递增，消费一次即止）。
  const lastMentionSeq = useRef(0);
  // 同上，「引用选中文本」的请求。
  const lastQuoteSeq = useRef(0);
  // 上一次处理过的「聚焦输入框」请求（同上，只去重、不清空）。
  const lastFocusSeq = useRef(0);
  const focusRequest = useAppStore((s) => s.focusRequest);
  const readHostFile = useAppStore((s) => s.readHostFile);
  const channel = useAppStore((s) => s.info?.channel);
  const trimApp = useAppStore((s) => s.info?.trim_app);
  const switchPermissionModeAndRestart = useAppStore((s) => s.switchPermissionModeAndRestart);
  const mentionRequest = useAppStore((s) => s.mentionRequest);
  const consumeMentionRequest = useAppStore((s) => s.consumeMentionRequest);
  const quoteRequest = useAppStore((s) => s.quoteRequest);
  const consumeQuoteRequest = useAppStore((s) => s.consumeQuoteRequest);
  // 落盘用的是「当前这一格属于哪条对话」：切对话的瞬间 text 还是旧内容，
  // 必须靠 ref 而不是 state 拼 key，否则会把 A 的草稿写进 B。
  const draftKeyRef = useRef(draftKey);

  // 重进前端 / 切对话：把输入框换成这条对话自己的草稿。写盘在 updateText 里，
  // 每次改动立刻落盘（localStorage 同步写，几 KB 的 JSON 可以忽略），
  // 不用防抖——webview 被系统直接杀掉时防抖会丢掉最后几个字。
  //
  // **附件也跟着这条对话走，但分两段加载**：清单（id/名字/类型/大小）在 localStorage
  // 里，同步读；字节在服务端，异步按 id 取回（见 lib/draftAttachments.ts 与
  // lib/draftAttachmentStore.ts）。清单里只记内容地址，所以「切回来还在」不需要
  // 把图塞进 localStorage，也不会把一张截图串到别的对话去——那正是当初用户报的
  // 「粘贴的图片草稿在切换任意对话时都在输入框」。
  //
  // 恢复是**异步**的，所以要防「恢复完之前用户已经切走了」：用序号作废上一轮的结果，
  // 否则 A 的图会补进 B 的输入框。
  //
  // **用户一动手就停**（`restoreSeq` 也由 `persistFiles` 递增）：恢复是逐张 await 的，
  // 慢网下一张图要几百毫秒。这期间用户已经往新对话里粘了别的东西，恢复完再
  // `setFiles(restored)` 就会把他的新附件整批覆盖掉。
  const restoreSeq = useRef(0);
  // 上传途中就被删掉 / 被发出去的附件 id：它们的上传回调不能再把结果写回草稿清单。
  const cancelledUploads = useRef(new Set<string>());
  // 正在发送（`await onSend`）：挡住等待期间再次 Enter / 点发送按钮的并发提交。
  // 对齐 DSH SubmitMachine 的 submitting/sending 锁：一条消息只能有一个在途尝试。
  const sendingRef = useRef(false);
  useEffect(() => {
    draftKeyRef.current = draftKey;
    // 正文与引用一起读：它们同属这一格草稿（引用也得跟对话走，切回来还在）。
    // **旧草稿里那排顶部引用直接丢弃**（`fromDraftContent`），只保留正文：升级后
    // 它们不再有对应位置，硬塞进正文开头会让用户在不知情时多引用一段话。
    const restored = draftValueFor(draftKey);
    const restoredText = blocksText(restored);
    const unloaded = draftKey ? takeUnloadMark(draftKey) : false;
    setText(restoredText);
    setValue(restored);
    // 让编辑器按这份内容重建（切对话）。
    setValueRevision((n) => n + 1);
    // 编辑器在各对话间复用，撤销栈不随换键清掉的话，在 B 里按 Ctrl+Z 会把 A 的
    // 草稿整段撤回来（还会被 onEditorChange 落进 B 的草稿）。
    editorRef.current?.resetHistory();
    // 换格时同步 ref：下一个事件就可能被调用，那时闭包里的 state 还是上一格的。
    textRef.current = restoredText;
    valueRef.current = restored;
    // 换对话后光标位置来自上一份正文，继续用会在新草稿里命中一个假的 `@` token。
    setCaret(0);
    setFileError(unloaded ? t(ATTACHMENTS_UNAVAILABLE_ZH, ATTACHMENTS_UNAVAILABLE_EN) : null);
    setPreviewId(null);
    restoreSeq.current += 1;
    const seq = restoreSeq.current;
    const refs = draftKey ? readDraftAttachments(draftKey) : [];
    // 先清空再按清单填：不清的话上一轮的附件会残留到这一格（见上面的说明）。
    updateFiles([]);
    if (refs.length === 0) return;
    void (async () => {
      const restored: PendingAttachment[] = [];
      for (const ref of refs) {
        const attachment = await fetchDraftAttachment(ref);
        if (restoreSeq.current !== seq) return; // 已经切走 / 用户已经动手了，结果作废
        if (attachment) restored.push(attachment);
      }
      if (restoreSeq.current !== seq) return;
      // 恢复期间可能有一条「切走又切回来时还在传」的附件刚完成并补进了 files，
      // 整份替换会把它冲掉：只保留不在本清单里的新条目（按内容地址去重）。
      updateFilesWith((prev) => {
        const restoredIds = new Set(restored.map((a) => a.id));
        const extra = prev.filter((a) => !restoredIds.has(a.id));
        return extra.length === 0 ? restored : [...restored, ...extra];
      });
      // 取不回来的（服务端已过期 / 换了设备 / 存储没启用）从清单里剔掉，
      // 否则每次切回来都要为同一份字节发一次必然 404 的请求。
      //
      // 只动「内容地址对不上」的那几条，不整份重写：用户可能刚刚又粘了新的
      // （它的上传还没回来、清单里暂时没有），整份重写会把那条抹掉。
      const ok = new Set(filesRef.current.map((a) => a.id));
      const missing = refs.filter((r) => !ok.has(r.id));
      if (missing.length > 0) {
        const keep = readDraftAttachments(draftKey).filter((r) => !missing.some((m) => m.id === r.id));
        writeDraftAttachments(draftKey, keep);
        setFileError(t(ATTACHMENTS_UNAVAILABLE_ZH, ATTACHMENTS_UNAVAILABLE_EN));
      }
    })();
  }, [draftKey]);

  // 页面卸载时丢掉「还没传完的附件」要能说一句（对齐 DSH 的 `pagehide` 标记）：
  // 传完的字节在服务端、清单在 localStorage，刷新后能恢复；只有仍在内存里的
  // 随机 id 附件（上传中 / 上传失败）会丢。bfcache 恢复时内存还在，把标记撤掉。
  useEffect(() => {
    const onHide = () => {
      const key = draftKeyRef.current;
      if (!key) return;
      if (filesRef.current.some((f) => !isContentId(f.id))) writeUnloadMark(key);
    };
    const onShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      const key = draftKeyRef.current;
      if (key) dropUnloadMark(key);
    };
    window.addEventListener("pagehide", onHide);
    window.addEventListener("pageshow", onShow);
    return () => {
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener("pageshow", onShow);
    };
  }, []);

  /**
   * 唯一的落盘入口：混排内容一起写。
   *
   * **必须整份写**：`writeDraftContent` 是覆盖式，只写一半就等于把另一半抹成旧值。
   * 落盘的 `quotes` 字段存的是**发出去时的引用展开文本**（`blocksToPrompt` 已经把它们
   * 排好位置了），所以草稿正文 = 混排的 prompt 文本；引用位置在「块序列」里另外记一份
   * （`ComposerValue` 的 blocks 在内存与重建时用），这样刷新后既保住混排又能原样还原。
   *
   * 取舍说明：localStorage 里存的是 `text`（含 `> ` 引用块）+ `quotes`（原始引用段）。
   * 后者只为了「还原成行内 atom」时不必再解析 Markdown。多存一份原始引用是值得的：
   * 解析 `> ` 会与用户手打的引用块混淆。
   */
  const persistDraft = (nextValue: ComposerValue) => {
    const nextText = blocksText(nextValue);
    valueRef.current = nextValue;
    textRef.current = nextText;
    writeDraftContent(draftKeyRef.current, {
      text: nextText,
      quotes: quoteTextsOf(nextValue),
      // **位置靠 blocks**：只存 `text` + `quotes` 的话，重进前端会还原成
      // 「引用在前、正文在后」（实测），混排顺序就此丢失。
      blocks: nextValue.blocks,
    });
  };

  /**
   * 编辑器上报的内容变化：写 state + 落盘。
   *
   * 这是用户输入、引用插入/删除的唯一入口（编辑器是「内容」的真源）。
   */
  const onEditorChange = (next: ComposerValue) => {
    setValue(next);
    // `text` 只作为「无引用时的正文投影」给 `@` 检测用：它必须与编辑器里的正文一致，
    // 否则 `@` token 的 caret 下标会算错。`$readBlocks` 已经把引用拆成单独的块，
    // 这里的拼接与 `mentionAt` 看到的文本是同一份。
    setText(blocksText(next));
    persistDraft(next);
  };

  /** 改「纯正文」（斜杠命令菜单、程序化替换整段文字）：走编辑器，保证两边一致。 */
  const updateText = (next: string) => {
    // 斜杠命令是「整条正文换成 /name」：清掉引用、只留这段文字。
    const nextValue: ComposerValue = next.trim() === "" ? { blocks: [] } : { blocks: [{ kind: "text", text: next }] };
    applyValue(nextValue);
  };

  /** 把整份内容换掉（切对话恢复、清空、斜杠命令替换）。 */
  const applyValue = (next: ComposerValue, key = draftKeyRef.current) => {
    setValue(next);
    setText(blocksText(next));
    valueRef.current = next;
    textRef.current = blocksText(next);
    writeDraftContent(key, {
      text: blocksText(next),
      quotes: quoteTextsOf(next),
      blocks: next.blocks,
    });
    // 编辑器按新内容重建（用户此刻的焦点与光标由编辑器自己收尾）。
    setValueRevision((n) => n + 1);
  };

  /**
   * 附件变更后同步落盘：清单进 localStorage，字节进服务端。
   *
   * 两个动作必须配对：只存清单不传字节，刷新之后清单还在但取不回来（每次切回来都是
   * 一串 404）；只传字节不存清单，字节躺在服务端没人引用，只能等 TTL 过期。
   *
   * **清单只写「已经在服务端的那一份」**：`PendingAttachment.id` 是前端随机 id，
   * 上传成功后才有内容地址。先写随机 id 再替换的话，上传失败就会在清单里留下一条
   * 永远取不回来的记录（每次切回来都发一次必然 400 的请求）。
   *
   * 上传是后台的：`addFiles` 不等它（5MB 的图走局域网也要几百毫秒，用户不该盯着
   * 转圈）。代价是「粘贴完立刻刷新」仍会丢图——但那一瞬间它本来也没存下来。
   */
  /**
   * 把一批附件写进输入框的 state 与草稿清单。
   *
   * `keepBytes` 决定「从输入框里消失的附件要不要释放服务端引用」：
   *  - **删掉（默认 false）**：用户不要了，释放引用；没有别的草稿引用时后端删字节。
   *  - **发出去（true）**：**不能释放**，见下面 `submit` 里的说明。
   */
  const persistFiles = (
    next: PendingAttachment[],
    previous: PendingAttachment[],
    key = draftKeyRef.current,
    keepBytes = false,
  ) => {
    updateFiles(next);
    // 用户动手了：作废还没回来的恢复（见上面 `restoreSeq` 的说明），否则慢网下
    // 一次恢复能把刚粘进去的附件整批覆盖掉。
    restoreSeq.current += 1;
    if (!key) return;
    const kept = new Set(next.map((f) => f.id));
    // 被移除的附件：释放服务端引用（没有别的草稿引用时后端就地删掉字节）。
    for (const gone of previous) {
      if (kept.has(gone.id)) continue;
      if (isContentId(gone.id)) {
        // 已经在服务端：删掉时释放引用；**发出去时不释放**（`keepBytes`，见 submit）。
        if (!keepBytes) void releaseDraftAttachment(key, gone.id);
      } else {
        // 还在上传中的那条（随机 id）**无论哪种情况都要登记**：上传完成时那个 then
        // 回调不能把它又塞回草稿清单——删掉的附件不该复活，发出去的更不该在输入框里
        // 留下自己的影子。这一条与 `keepBytes` 无关（它管的是字节，不是清单）。
        cancelledUploads.current.add(gone.id);
      }
    }
    // 清单按**输入框里的顺序**写，但只写已经在服务端的那几条（内容地址）。
    //
    // 正在上传的（随机 id）**不能写**：写进去就是一条每次切回来都必然 400 的记录
    // （上传失败时它会永远留在清单里）。它在上传成功时自己补进来（见下面的 then）。
    const known = new Set(readDraftAttachments(key).map((r) => r.id));
    writeDraftAttachments(
      key,
      next.filter((f) => isContentId(f.id) && known.has(f.id)).map((f) => refOf(f)),
    );
    for (const file of next) {
      if (isContentId(file.id)) continue; // 已经在服务端了
      // 进度条的分母用文件大小（XHR 的 `total` 在部分浏览器里是 0，见
      // `uploadDraftAttachment`）。**没有进度事件时也要有值**：一条 0% 的进度条
      // 比「什么都没有」更能说明「正在传」，而局域网里几毫秒就传完了，
      // 不先摆一条出来，用户只会看到芯片闪一下就变了 id。
      setUploadProgress((prev) => ({ ...prev, [file.id]: { loaded: 0, total: file.size } }));
      void uploadDraftAttachment(key, file, (loaded, total) => {
        if (cancelledUploads.current.has(file.id)) return;
        setUploadProgress((prev) => ({ ...prev, [file.id]: { loaded, total } }));
      }).then((id) => {
        // 上传结束（成功或失败）：把这条进度删掉，芯片回到常态。
        setUploadProgress((prev) => {
          if (!(file.id in prev)) return prev;
          const nextProgress = { ...prev };
          delete nextProgress[file.id];
          return nextProgress;
        });
        // 上传期间它被删掉 / 被发出去了：字节留在服务端没人引用，
        // 但绝不能补回草稿清单——那会让「已经发出去的附件」重新出现在输入框里。
        if (!id || cancelledUploads.current.has(file.id)) return;
        // 内容地址就是真正的 id（内容寻址）：按**输入框里的位置**插回清单，
        // 而不是一律 append——append 会让刷新后的顺序和发出去时的顺序对不上
        // （用户选的是「图 A 然后图 B」，恢复出来变成「B 然后 A」）。
        const current = readDraftAttachments(key);
        if (current.some((r) => r.id === id)) return;
        const ref = { ...refOf(file), id };
        const at = current.findIndex((r) => r.id === file.id);
        if (at >= 0) current[at] = ref;
        else {
          // 还没进过清单：按它在 `files` 里的次序找前一个已落盘的，插在它后面。
          const order = next.map((f) => f.id);
          const idx = order.indexOf(file.id);
          let insertAt = current.length;
          for (let i = idx - 1; i >= 0; i -= 1) {
            const prevRef = current.findIndex((r) => r.id === order[i]);
            if (prevRef >= 0) {
              insertAt = prevRef + 1;
              break;
            }
          }
          current.splice(insertAt, 0, ref);
        }
        writeDraftAttachments(key, current);
        // **`files` state 里的 id 也必须换成内容地址**。
        //
        // 踩过：这里原来只写 localStorage 清单，state 里那条一直是上传前的随机 id。
        // 后果有两个，都很隐蔽：
        //  1. 发送时 `persistFiles([], files, sendKey)` 拿到的 `gone.id` 不是内容地址，
        //     `isContentId` 为假 → 走 `cancelledUploads` 分支，**服务端引用永远不释放**；
        //  2. 附件芯片的 key 一直是随机 id，重新上传/恢复时对不上。
        // 症状是「附件目录里躺着已经发出去的字节，refs 还挂在对话上」——界面看不出来，
        // 只有翻索引才发现，而「清理草稿附件」也清不掉它（它确实有引用）。
        //
        // 用函数式更新而不是 `setFiles(next)`：这条回调是异步的，期间用户可能又加了
        // 别的附件，整份替换会把它们抹掉。
        updateFilesWith((prev) => {
          if (prev.some((f) => f.id === file.id)) {
            return prev.map((f) => (f.id === file.id ? { ...f, id } : f));
          }
          if (prev.some((f) => f.id === id)) return prev;
          // 上传途中切走过（回来时恢复只按清单取，拿不到还在传的这条）：如果此刻
          // 已经回到同一格，就把刚传完的这条补回输入框；不在同一格则等换回来时从
          // 清单恢复（对齐 DSH 的「切走再切回，上传继续、附件还在」）。
          return draftKeyRef.current === key ? [...prev, { ...file, id }] : prev;
        });
        // 预览是按 id 找的（`files.find(f => f.id === previewId)`）：id 一换，
        // 正开着的那张图会自己关掉。把预览的 id 一起换过去。
        setPreviewId((prev) => (prev === file.id ? id : prev));
      });
    }
  };

  // 主输入框的自增高交给编辑器自己（`contentEditable` 不能设 `height`，
  // 旧 textarea 那套 `scrollHeight` 手法在这里没有意义——见 `.composer-editable`）。

  useEffect(() => {
    const el = editRef.current;
    if (!el) return;
    el.style.height = "auto";
    // 上限与 `.composer-textarea` 的 `max-height` 必须是同一个值（200px，见 styles.css）：
    // 对不上时要么写到一半就停止增高、要么长得比样式允许的还高。
    el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX_HEIGHT)}px`;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [editingQueued?.id]);

  // 正在编辑的那条被发出去 / 被删掉了（队列是异步变的）：收起编辑框，别对着空行发呆。
  useEffect(() => {
    if (editingQueued && !queued.some((q) => q.id === editingQueued.id)) {
      setEditingQueued(null);
      onEditingQueued(null);
    }
  }, [queued, editingQueued, onEditingQueued]);

  // 组件卸载（切对话、关面板）时必须放开按住：否则那条消息永远不会被自动发出去。
  useEffect(() => () => onEditingQueued(null), [onEditingQueued]);

  // `/` 补全：与 `+ → 指令` 同一份 `commands`，不过滤到前 N 条——菜单本身就是
  // 「有哪些指令」的答案，截断会让人以为某条指令不存在（而 `+` 菜单里明明有）。
  const suggestions = useMemo(() => matchCommands(commands, text), [text, commands]);

  // 补全列表和「+ → 指令」共用同一份中文说明，别一个中文一个英文。
  // `kind` 决定分段（指令 / 技能），两个入口用同一个判据，菜单不会一处一个样。
  // `label` 是白名单内置指令的中文短名（「压缩」），技能没有——见 `labels.commandLabel`。
  const suggestionRows = useMemo(
    () =>
      suggestions.map((c) => ({
        name: c.name,
        argumentHint: c.argumentHint,
        label: commandLabel(c.name, locale),
        desc: commandDescription(c.name, c.description, locale),
        kind: commandKind(c),
      })),
    [suggestions, locale],
  );

  // 高亮行：`↑↓` 移动、`Enter` 插入。按**名字**记而不是下标——敲字会让列表变短，
  // 下标一挪高亮就落到另一条指令上了；`commandIndex` 每次渲染现对回来。
  const [commandHighlight, setCommandHighlight] = useState("");
  const [commandDismissed, setCommandDismissed] = useState("");
  const commandIndex = suggestionRows.findIndex((c) => c.name === commandHighlight);
  /**
   * 候选集合的**内容**签名（名字 + 顺序），不是数组引用。
   *
   * `commands` 是上层现算的数组（`ChatPane` 每次渲染都调一次 `visibleCommands`），
   * 引用每帧都变；按引用做依赖就等于「上层每重渲染一次，高亮重置回第一行」。而
   * `CommandMenu` 会把高亮行 `scrollIntoView`——于是思维链每来一帧，正翻着的菜单
   * 就被弹回顶部一次。这里只认集合本身有没有变。
   */
  const commandSetKey = useMemo(() => suggestionRows.map((c) => c.name).join("\n"), [suggestionRows]);
  // 候选集合变了（敲字 / 命令列表刷新）就回到第一行：`↑↓` 之前总得有个起点。
  // 依赖用签名而不是 `suggestionRows` 的身份，否则 ↑↓ 的成果撑不过下一次重渲染。
  useEffect(() => {
    setCommandHighlight(suggestionRows[0]?.name ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [commandSetKey]);

  // Esc 关掉的是「这一串正文」的补全：正文一变（哪怕又敲回一模一样的 `/`）就重新弹。
  // 与 `@` 菜单的 `dismissed` 同一个道理：它约束的是一次交互，不是一个位置——
  // 正文离开过这一串就把它清掉，否则「Esc → 敲个字 → 退格删回来」会再也弹不出来。
  const showSuggestions = suggestionRows.length > 0 && text !== commandDismissed;

  useEffect(() => {
    if (commandDismissed !== "" && commandDismissed !== text) setCommandDismissed("");
  }, [text, commandDismissed]);

  /** `/` 菜单开着时仲裁按键；返回 true 表示输入框不该再走自己的默认行为。 */
  const handleCommandKey = (e: MentionKeyEvent): boolean => {
    if (!showSuggestions || e.nativeEvent.isComposing) return false;
    switch (e.key) {
      case "ArrowDown":
      case "ArrowUp": {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        const from = commandIndex < 0 ? 0 : commandIndex;
        const next = (from + step + suggestionRows.length) % suggestionRows.length;
        setCommandHighlight(suggestionRows[next].name);
        return true;
      }
      case "Escape":
        e.preventDefault();
        // 只关菜单，不改正文：用户可能只是想把 `/` 当普通字符接着写完。
        setCommandDismissed(text);
        return true;
      case "Enter": {
        if (e.shiftKey) return false; // 换行照旧
        e.preventDefault();
        const row = suggestionRows[commandIndex < 0 ? 0 : commandIndex];
        if (row) updateText(`/${row.name} `);
        return true;
      }
      default:
        // Tab 不拦：这里没有「下钻」，把焦点困在输入框里只会让人切不出去。
        return false;
    }
  };

  const preview = files.find((f) => f.id === previewId && f.kind === "image") ?? null;

  /** 输入框里有没有东西（正文、引用或附件）：决定进行中时主按钮是「发送」还是「中断」。 */
  const hasDraft = hasContent(value) || files.length > 0;

  const submit = async (accelerated = false) => {
    // 真正发出去的正文 = 按阅读顺序拼出来的混排文本（引用展开成 `> ` 块）。
    // 输入框里只有引用、没写问题时也发得出去：那正是「把这段拿去看看」的用法。
    const raw = blocksToPrompt(value);
    const outgoing = raw.trim();
    const sentFiles = filesRef.current;
    // 发送期间用户可能切到别的对话：草稿要清的永远是「发出这条」的对话，
    // 输入框要不要清则要看它是否还是当前这条（否则会抹掉别人刚恢复的草稿）。
    const sendKey = draftKeyRef.current;
    // sendBlocked = 会话还没就绪 / WS 未打开。按钮的 disabled 里本来就有它，
    // 但 Enter 直接走 submit，不在这里拦一道就会出现「按了没反应还把草稿清了」。
    if ((!outgoing && sentFiles.length === 0) || disabled || sendBlocked) return;
    // **发送只带内容地址**（`id` 已经是 sha256）：字节早由流式上传通道落盘，几 GB 的
    // 附件也不经 WS 帧、不 base64 膨胀。还没拿到地址的（上传未完成/失败）退回内联
    // `data`——那是兜底，正常路径用不到。
    const wire = sentFiles.map((f) => toWireAttachment(f, isContentId(f.id) ? f.id : undefined));
    // 同一时刻只允许一条消息在途：等待 onSend 期间再按 Enter / 点发送会被这里挡住
    // （否则两次都拿到同一份正文，会写两帧 prompt）。对齐 DSH SubmitMachine 的锁。
    if (sendingRef.current) return;
    // 投递方式由「繁忙时的发送行为」决定（`lib/busyEnter.resolveBusySubmit`）：
    // 回合进行中 Enter / 主按钮走偏好那一档、Ctrl/⌘+Enter 走另一档；队列里还压着
    // 消息时新消息一律排队尾，否则会插到前面那条之前。
    const mode = resolveBusySubmit(busyEnter, { busy, accelerated, queued: queued.length });
    if (mode === "queue") {
      if (!onQueue(outgoing, wire)) return;
    } else {
      sendingRef.current = true;
      let ok = false;
      try {
        ok = await onSend(outgoing, wire, mode === "steer" ? { priority: "now" } : undefined);
      } finally {
        sendingRef.current = false;
      }
      if (!ok) return; // 失败：草稿与已读入内存的附件原样保留
    }
    // 发送期间草稿的格子可能已经换了：新对话页的第一条消息会让 store 在 `onSend` 里
    // 新建会话（`POST /api/session` → `moveDraft(ws:<目录>, 新 id)` → `setActive`），
    // Composer 换键重读草稿时，这份「已经发出去的正文」就被当成草稿搬到了新 id 下，
    // 输入框于是残留一串和刚发出的一模一样的消息。
    const afterKey = currentDraftKey(draftKeyRef.current);
    // 判据要收紧：发送那一格的草稿已经不在了（被 moveDraft 摘走），且新一格的草稿
    // 等于这次发出的内容——用户在这期间自己新打的字、别的对话自己的草稿都不会命中。
    // 比对走 `blocksToPrompt(fromDraftForEditor(...))` 而不是落盘的 `text` 字段：
    // 带引用块的消息落盘 `text` 是「不含引用展开的正文投影」，与发出的 prompt 不同。
    // 带内容地址的附件还要核对它们确实迁到了新键：纯图片消息没有正文可比对，只看正文
    // 会把「发送期间切到另一条空对话」误判成迁移，把对方刚准备好的附件清掉。
    const sentContentIds = sentFiles.filter((f) => isContentId(f.id)).map((f) => f.id);
    const afterAttachmentIds = afterKey ? readDraftAttachments(afterKey).map((r) => r.id) : [];
    const attachmentsMoved = sentContentIds.every((id) => afterAttachmentIds.includes(id));
    const movedTo =
      afterKey &&
      afterKey !== sendKey &&
      readDraft(sendKey) === "" &&
      blocksToPrompt(fromDraftForEditor(readDraftContent(afterKey))) === raw &&
      attachmentsMoved
        ? afterKey
        : "";
    writeDraftContent(sendKey, { text: "", quotes: [] });
    if (movedTo) writeDraftContent(movedTo, { text: "", quotes: [] });
    // 附件清单与正文同步清：这条消息已经带着这些附件发出去了，留在清单里会让
    // 下次打开这条对话时输入框又长出几个「已经发过的附件」。服务端的引用也一并
    // 释放。
    //
    // **键必须是 sendKey**（发送那一刻的对话），不是此刻的 `draftKeyRef`：用户
    // 可能在等 `onSend` 的时候切走了，按新键释放会去删一个根本没引用过这些字节的
    // 草稿，真正的引用就留在旧键上没人管（只能等用户在「设置 → 附件」里手动删）。
    writeDraftAttachments(sendKey, []);
    if (movedTo) writeDraftAttachments(movedTo, []);
    const clearsInput = !afterKey || afterKey === sendKey || movedTo;
    /**
     * 等待发送期间用户又打了字（新对话起进程 / 握手可能几百毫秒，输入框此刻仍可编辑）：
     * 对齐 DSH `commitDraft` 的 `retainSuffixOf`——发出去的快照若是当前内容的前缀，
     * 只清掉已发出的那段、保留后面新打的文字；内容被改得对不上前缀时整份清空。
     */
    let retained: ComposerValue | null = null;
    if (clearsInput) {
      const liveRaw = blocksToPrompt(editorRef.current?.getValue() ?? valueRef.current);
      if (liveRaw !== raw && liveRaw.startsWith(raw)) {
        const suffix = liveRaw.slice(raw.length);
        if (suffix.trim() !== "") retained = { blocks: [{ kind: "text", text: suffix }] };
      }
    }
    if (clearsInput) {
      if (retained) {
        // 发出去的正文/引用已随消息离开；保留新打的尾巴。目标格跟着这次发送迁移后的
        // 键走（新对话首条消息换键时 `draftKeyRef` 可能还没更新到新 id）。
        const targetKey = movedTo || sendKey || draftKeyRef.current;
        applyValue(retained, targetKey);
        textRef.current = blocksText(retained);
        valueRef.current = retained;
        // 没走 `clear()` 也不留撤销栈：发出去的内容不能被 Ctrl+Z 撤回来。
        editorRef.current?.resetHistory();
      } else {
        // 混排内容一起清：引用已随这条消息发出去，留在输入框里等于「下一句还带着
        // 这段引用」——用户按 Enter 接着写下一条，会莫名其妙又引一遍。
        applyValue({ blocks: [] });
        // ref 一起清：不清的话紧接着打到输入框里的第一个字会带着刚发出去的那份
        // 内容落盘，发出去的内容又被写回草稿。
        textRef.current = "";
        valueRef.current = { blocks: [] };
        editorRef.current?.clear();
      }
    }
    setCaret(retained ? blocksText(retained).length : 0);
    // **`keepBytes = true`：发出去的附件一律不释放字节**（见 `persistFiles`）。
    //
    // 三类附件现在**都有可读落盘路径**（见 `protocol.UserMessageWith`），只是用法不同：
    //   - 图片：原生 image block 照旧，路径附在旁边（改图 / 交给子代理要用）；
    //   - PDF / 文本：路径**替代**内容（不内联，模型按需 Read）。
    //
    // 所以三种都可能在历史对话里被模型引用——删掉字节就是让那条路径永久 404。
    // 与转录同寿，字节就得跟着一起留。
    //
    // 踩过：早先一视同仁地 `Unref`，而当时后端只 `Put("")`（不登记引用），于是
    // 发出去的文本附件在索引里消失、`files/` 里留下一个硬链接数从 2 变 1 的孤儿文件，
    // 谁都清不掉，而消息里那条路径已经 404。修法是后端 `attachstore.Pin` 登记
    // `sent:` 永久引用 + 前端这里的 `keepBytes`（两道都要，少一道就漏）。
    const currentKey = currentDraftKey(draftKeyRef.current);
    if (currentKey === sendKey || (movedTo && currentKey === movedTo)) {
      // 草稿键没变，或者刚被 `materializeNewChat` 从 `ws:<目录>` 迁到新会话 id：
      // 当前输入框就是发出这条消息的那一格，附件要随正文一起清空。
      //
      // **不能漏掉换键后的恢复 effect**：它按新键把刚迁过去的附件清单从服务端取回
      // 输入框（可能已经取完，也可能还在路上）。`persistFiles` 递增 `restoreSeq`
      // 作废在途恢复，并把 `files` 清掉——少了这一步，首条带图消息发出后图片会
      // 一直残留在输入框里（用户报的「发送后图片残留」）。
      persistFiles([], sentFiles, currentKey, true);
    } else {
      // 发送等待期间已经切到别的对话：不能清当前输入框的附件（会抹掉 B 刚恢复 /
      // 粘贴的），也不递增 restoreSeq；只把这条消息里还没上传完的附件标作废。
      for (const f of sentFiles) {
        if (!isContentId(f.id)) cancelledUploads.current.add(f.id);
      }
    }
    setFileError(null);
    // 手机上把软键盘收起来：消息已经交出去了（直接发或进待发送队列），而键盘还占着
    // 半屏——挡住的正是刚发出去的那条与随后的回复。桌面不 blur：按 Enter 之后
    // 接着打下一句是常态，收掉焦点就得再点一次输入框才回得来。
    // 判据是**指针精度**而不是宽度断点：平板横屏够宽，但仍然是触屏、一样是软键盘。
    //
    // **放在清空之后、且排一个微任务**：`applyValue` 会触发编辑器重建，重建那一次
    // 提交会把焦点交回输入框（Lexical 认为「内容变了、光标该在编辑区」）。当场
    // `blur()` 会被这次提交覆盖——实测「触屏进队列」那条键盘又弹回来。等这次提交
    // 落定再收焦点，才是用户看到的那一刻。
    if (hasTouchPointer()) {
      const focused = document.activeElement;
      queueMicrotask(() => {
        if (focused instanceof HTMLElement) focused.blur();
        const root = document.querySelector('.composer-editable') as HTMLElement | null;
        if (document.activeElement instanceof HTMLElement && document.activeElement === root) root.blur();
      });
    }
  };

  /** 点一下待发送消息：就地展开编辑框（位置不变，改完这一轮结束照样按原顺序发）。 */
  const startEdit = (item: QueuedPrompt) => {
    setEditingQueued({ id: item.id, text: item.text, attachments: item.attachments });
    onEditingQueued(item.id);
  };

  const stopEdit = () => {
    setEditingQueued(null);
    onEditingQueued(null);
  };

  /** 编辑态直接丢弃这一条（等价于清空后保存，但一步到位）。 */
  const deleteEditing = () => {
    if (!editingQueued) return;
    onDropQueued(editingQueued.id);
    stopEdit();
  };

  const commitEdit = () => {
    if (!editingQueued) return;
    // 正文和附件都清空 = 用户想把这条丢掉，交给 updatePrompt 删。
    onEditQueued(editingQueued.id, editingQueued.text, editingQueued.attachments);
    stopEdit();
  };

  /**
   * 切换权限模式：危险模式先二次确认。
   *
   * 「不询问」「跳过权限」会让命令不经审批直接跑，误点一次就可能已经执行完了，
   * 所以这里必须拦一道，并在弹窗里说清楚区别。
   */
  const changeMode = async (next: string) => {
    if (next !== permissionMode && requiresPermissionModeConfirm(next)) {
      const warn = permissionModeWarning(next, locale, sandboxUsable);
      const ok = await askConfirm({
        title: warn.title,
        message: warn.message,
        danger: true,
        confirmText: t("仍然切换", "Switch anyway"),
        cancelText: t("保持当前模式", "Keep current"),
      });
      if (!ok) return;
    }
    // 沙箱那一半是**进程启动参数**，切档只改得了「工具按哪一档判」。不重启的话
    // 界面写着「仅查看」而进程仍能写（实测），所以动到沙箱时要重开当前这条会话。
    //
    // 判据只看**沙箱配置指纹**（`sandboxProfile`），不看档位名：
    // 「计划 → 完全权限（沙箱关着时叫「跳过权限」）」两者都不带沙箱，发个控制请求
    // 就够，不该打断一轮。
    const needsRestart = sandboxProfile(next) !== sandboxProfile(permissionMode || "default");
    if (!needsRestart) {
      onPermissionMode(next);
      return;
    }
    // **当前这条没有存活进程时直接切，不弹窗**：没有进程需要重开，弹出来只是
    // 问了个不用问的问题。沙箱会按新档位在下一次拉起时生效（档位已落盘）。
    //
    // 判据是「**这一条**在不在跑」，不是「有没有任何会话在跑」：重开只动当前这条
    // （见 store.switchPermissionModeAndRestart），别的对话跑不跑与这次切换无关。
    const activeId = useAppStore.getState().activeId;
    const alive = useAppStore.getState().sessions.some((x) => x.id === activeId);
    if (!alive) {
      onPermissionMode(next);
      return;
    }
    const ok = await askConfirm({
      title: t("切换权限模式并重开会话？", "Switch mode and reopen the session?"),
      message: t(
        "命令沙箱是进程启动参数，只有重开会话才换得掉。重开会中断这一轮正在进行的工作，之后按新档位重新接上。",
        "The command sandbox is a process startup setting, so it only changes on reopen. Reopening interrupts the work in progress; the session comes back on the new mode.",
      ),
      confirmText: t("切换并重开", "Switch and reopen"),
      cancelText: t("取消", "Cancel"),
    });
    if (!ok) return;
    void switchPermissionModeAndRestart(next);
  };

  /**
   * 把一批文件读成附件：文件选择器与粘贴共用同一条路径。
   *
   * **不再有类型与总大小上限**（对齐 dsh）：`readAttachment` 接受任何文件，空文件
   * 之外不再拒收。字节由流式上传通道落盘，发送只带内容地址。
   */
  const addFiles = async (incoming: File[]) => {
    if (incoming.length === 0) return;
    // 读文件/读附件是异步的：操作开始时快照草稿格，期间切走就丢弃结果，
    // 否则 A 里选的文件会写进 B 的草稿与输入框。
    const key = draftKeyRef.current;
    setFileError(null);
    // 用户一开始新增附件就立即作废在途的草稿恢复（不能等异步读文件完成才作废——
    // 否则恢复可能先落地，把旧附件混进来）。
    restoreSeq.current += 1;
    const added: PendingAttachment[] = [];
    for (const file of incoming) {
      try {
        added.push(await readAttachment(file, locale));
      } catch (e) {
        if (draftKeyRef.current === key) setFileError(e instanceof Error ? e.message : String(e));
      }
    }
    if (added.length === 0 || draftKeyRef.current !== key) return;
    // 两次选择/粘贴可能并发完成：基于最新列表追加，不能拿闭包里的旧 files 覆盖。
    const latest = filesRef.current;
    persistFiles([...latest, ...added], latest, key);
  };

  const pickFiles = async (list: FileList | null) => {
    if (!list || list.length === 0) return;
    await addFiles(Array.from(list));
    if (fileRef.current) fileRef.current.value = "";
  };

  /**
   * 桌面截图直接 Ctrl+V：这是最快的一条路，不该逼用户先存盘再挑文件。
   *
   * 只接管**带文件**的剪贴板：纯文本粘贴原样交给浏览器（`clipboardFiles` 返回空）。
   * 图片/PDF/文本的校验与「+ → 本地文件」完全一致（`addFiles` 里的同一套上限）。
   *
   * **走 `clipboardFiles(dataTransfer)` 而不是直接读 `files`**：从文件管理器复制来的
   * 那一类常常只出现在 `items` 里（`files` 为空），直接读 `files` 会漏掉它们——
   * 这正是 `clipboardFiles` 存在的理由。
   */
  const pasteFiles = (data: DataTransfer | null | undefined) => {
    const pasted = clipboardFiles(data);
    if (pasted.length === 0) return;
    void addFiles(pasted.map((file) => withPastedName(file)));
  };

  /**
   * 用一段新正文替换输入框，并把光标放到指定位置（补全插入、飞牛路径回填都走这里）。
   *
   * 走编辑器重建（`applyValue` + `setCaret`）：这条路径是「整条正文被换掉」的语义
   * （`@查询` 被选中路径顶掉、斜杠命令填进正文），原地插入反而会留下一截查询串。
   * 引用在重建时**不保留**——这几个动作都只有用户正在敲的那段正文参与。
   */
  /**
   * 用一段新正文替换输入框，并把光标放到指定位置（`@` 补全进入目录、斜杠命令、
   * 飞牛路径回填都走这里）。
   *
   * 走编辑器重建（`applyValue` 会递增 `revision`，编辑器据此整棵重建）：这条路径是
   * 「整条正文被换掉」的语义（`@查询` 被选中路径顶掉、`/名字` 填进正文），原地插入
   * 反而会留下一截查询串。
   *
   * **必须同步走完「重建 → 聚焦 → 落光标」，不能排到下一帧**：`applyValue` 的重建
   * 这次提交会让编辑器把焦点交出去（旧段落被替换、可编辑节点换了一批）。等
   * `requestAnimationFrame` 再聚焦时，用户点的那一下（比如 `@` 菜单的「进入目录」）
   * 已经把焦点给了别处，`@` 的 token 判定读到「选区不在编辑器里」——菜单就此关掉
   * （用户报的「点进入按钮菜单就没了」）。这里连续做：先把焦点拿回来、再重建、再
   * 落光标、最后再确认一次焦点，中间不给别的事件插进来。
   */
  /**
   * 用一段新正文替换输入框（`@` 补全进入目录/选文件、斜杠命令、飞牛路径回填）。
   *
   * 走编辑器重建（`applyValue` 递增 `revision`）：这些动作都是「整条正文被换掉」，
   * 原地插入反而会留下半截查询串。
   *
   * **光标由重建负责，这里不再补 `setCaret`**：编辑器重建时会把选区建在新内容的
   * 末尾（见 `$applyBlocks`）。在这里再设一次 `setCaret(pos)` 不解决问题——重建是
   * 在下一次提交里跑的，那时外面设的光标已经被换掉；真正起作用的是 `applyBlocks`
   * 里那次「在树内建选区」。
   *
   * **`focus()` 要放在重建之前**：重建会替换可编辑节点，焦点可能随之丢失；而
   * `@` 补全靠「选区仍在编辑器里」判断 token，焦点一走菜单就关（用户报的
   * 「点目录的进入按钮，选择器就关了」）。
   */
  const applyDraft = (next: string, pos: number) => {
    const handle = editorRef.current;
    handle?.focus();
    applyValue(next.trim() === "" ? { blocks: [] } : { blocks: [{ kind: "text", text: next }] });
    // UI 侧的 caret 跟着更新（`@` token 检测用它）；编辑器里的真实选区由重建建好。
    setCaret(pos);
  };

  /**
   * 在光标处插入片段（命令、路径引用），并把光标停在片段之后。
   *
   * 命令式插入：不重建整棵树，所以**用户已经排好的引用与光标位置都保住**。
   *
   * **插入之后立刻同步光标**（不等 `requestAnimationFrame`）：`insertText` 走的是
   * 编辑器里**当前选区**，而选区在插入后由 Lexical 异步更新。紧接着再来一次插入
   * （右侧栏连点两次「引用到对话」、或 `@` 选完文件马上又被程序化插一段）时，
   * 第二次读到的还是插入前的旧选区，片段会插到第一次的前面（实测：顺序反了）。
   * 同步 `setCaret(handle.getCaret())` 把选区钉在插入点之后，第二次就接在它后面。
   */
  const insertAtCaret = (snippet: string) => {
    const handle = editorRef.current;
    if (!handle) {
      // 编辑器还没挂上（理论上不会：输入卡一直挂着）：退回整份替换。
      applyDraft(`${text}${snippet}`, text.length + snippet.length);
      return;
    }
    handle.insertText(snippet);
    // **不要再调 `handle.setCaret(...)`**：`insertText` 内部已经把光标落定在片段之后
    // （见 `ComposerEditor` 的 `insertText`：插入 + 下一次 update 里定位）。在外面
    // 再读一次 `getCaret()` 并重设，等于用「插入前读到的那次状态」覆盖它——实测
    // 会让连点两次「引用到对话」的第二段跑到第一段前面。
    setCaret(handle.getCaret());
    handle.focus();
  };

  /**
   * 「从飞牛选择」：选择器挑完即授权给本应用，返回 NAS 上的绝对路径。
   *
   * 图片/PDF 由后端读成附件（只放行这两类，见 /api/fs/host-file）；其余类型
   * 作为路径引用写进消息，让 claude 自己用 Read 工具去读——不做任意宿主文件读取。
   *
   * `mention` 非空表示这次从 `@` 菜单进来：用户敲下的那段 `@查询` 要被选中的路径顶掉，
   * 否则正文里会留下半截查询串。从「+」菜单进来时仍按旧行为插在光标处。
   */
  const pickFromFnos = async (mention?: MentionToken) => {
    setFileError(null);
    setFnosAuthUrl("");
    const picked = await pickFnosFiles({
      appName: trimApp,
      onNeedClick: setFnosAuthUrl,
      title: t("选择文件", "Choose files"),
      okText: t("选择", "Choose"),
    });
    if (picked.state === "skipped") {
      setFileError(
        picked.reason === "bridge"
          ? t("飞牛宿主连接不可用，请稍后重试，或改用「本地文件/图片」。", "The fnOS host is not responding; retry later or use a local file.")
          : t("当前不在飞牛宿主中，无法打开飞牛文件选择器；可以用「本地文件/图片」。", "Not running inside fnOS, so the fnOS picker is unavailable; use a local file instead."),
      );
      return;
    }
    if (picked.state === "denied") {
      if (picked.reason === "message") setFileError(t(`飞牛文件选择失败：${picked.message}`, `fnOS file pick failed: ${picked.message}`));
      return;
    }

    const next = [...files];
    for (const path of picked.paths) {
      try {
        const host = await readHostFile(path);
        next.push(attachmentFromBase64(host, locale));
      } catch (e) {
        setFileError(e instanceof Error ? e.message : String(e));
      }
    }
    persistFiles(next, files);
    if (mention) {
      const applied = applyMention(text, mention, "");
      applyDraft(applied.text, applied.caret);
      return;
    }
  };

  // 右侧栏「引用到对话」：把 NAS 路径折成相对会话 cwd 的 `@…`，插到光标处。
  // 输入框没焦点时插到末尾——用户的目光还在右侧栏，没有「当前光标」可言。
  useEffect(() => {
    if (!mentionRequest || mentionRequest.seq <= lastMentionSeq.current) return;
    lastMentionSeq.current = mentionRequest.seq;
    consumeMentionRequest();
    const snippet = formatMention(mentionPath(mentionRequest.path, cwd), mentionRequest.kind);
    if (snippet === undefined) return;
    // 输入框有焦点就插在光标处，没有就落到末尾——用户的目光还在右侧栏，此时没有
    // 「当前光标」可言。走编辑器的命令式插入，保住已经排好的引用。
    //
    // **从这里读句柄，不要依赖 `insertAtCaret` 的闭包**（这个 effect 的依赖里
    // 没有它）：effect 只在首次渲染 + 请求到来时跑，闭包里那个 `insertAtCaret`
    // 可能是「编辑器还没挂上」那一版，于是走 `applyDraft` 整份替换——那会把
    // 前一段插入的内容按旧文本重写，表现为「第二段跑到第一段前面」。
    const handle = editorRef.current;
    if (!handle) {
      applyDraft(`${text}${snippet} `, text.length + snippet.length + 1);
      return;
    }
    handle.insertText(`${snippet} `);
    setCaret(handle.getCaret());
  }, [mentionRequest, cwd, consumeMentionRequest, text]);

  /**
   * 对话区「引用文本」：把选中的正文插到**光标处**，与正文混排。
   *
   * 这是与旧实现最本质的区别：以前引用挂在输入卡顶部一排 chip 上（位置固定在顶部，
   * 和正文分属两个存储），现在它是编辑器里的一个行内 atom（`QuoteNode`）——落在
   * 用户此刻的光标位置，前后文字留在原处，可以「引用一段 → 接着写 → 再引一段」。
   *
   * 插完把焦点交给输入框：引用的下一步永远是「接着写自己的问题」。光标此时就在
   * 引用之后，用户可以直接敲字。
   *
   * **同一段文字重复引用直接忽略**（连点两下「引用文本」不该插两枚一样的芯片）。
   * 判据是当前混排内容里有没有完全相同的引用块——引用块可以在任意位置，所以要扫全。
   */
  useEffect(() => {
    if (!quoteRequest || quoteRequest.seq <= lastQuoteSeq.current) return;
    lastQuoteSeq.current = quoteRequest.seq;
    consumeQuoteRequest();
    const incoming = quoteRequest.text;
    const exists = valueRef.current.blocks.some((b) => b.kind === "quote" && b.text === incoming);
    if (!exists) {
      // 命令式插入：走编辑器，落在光标处，不重建整棵树（重建会丢掉用户此刻的光标）。
      editorRef.current?.insertQuote(incoming);
    }
    editorRef.current?.focus();
  }, [quoteRequest, consumeQuoteRequest]);

  /**
   * 快捷键「聚焦输入框」（`Mod+Alt+E`）。
   *
   * 按 seq 去重、**不清空请求**（见 store 里 `focusRequest` 的说明）：输入框在
   * 「新对话」页与设置抽屉打开时都还挂着，但对话区被功能区盖住时是 `hidden`，
   * 那时 focus 会失败——留着请求，下一次切回来还能接上。
   * 光标放到末尾：这是一种「我要继续打字」的意图，不是回到某个旧位置。
   */
  useEffect(() => {
    if (focusRequest <= 0 || focusRequest === lastFocusSeq.current) return;
    lastFocusSeq.current = focusRequest;
    const handle = editorRef.current;
    if (!handle) return;
    handle.focus();
    // 光标放到末尾：这与旧的 textarea 行为一致（`setSelectionRange(end, end)`），
    // 只是这里要先把「末尾」换算成纯文本下标。
    handle.setCaret(handle.getText().length);
    setCaret(handle.getCaret());
  }, [focusRequest]);

  // 不在飞牛宿主里（独立浏览器 / TCP 直连端口）就别摆一个点了必然报错的入口；
  // 判定与页头「在飞牛打开工作区」共用 lib/fnos 的同一条规则。独立 Web（挂在飞牛
  // 网关下）走官方路由授权，所以那种形态也给入口；直连端口（channel=tcp）不给。
  const fnosPickable = canPickFnos({ channel, inHost: fnosHostAvailable() });

  // `@` 补全：候选与键盘仲裁都在 useMention 里，这里只把它接到输入框上。
  const mention = useMention({
    cwd,
    text,
    caret,
    apply: applyDraft,
    onFnos: (token) => void pickFromFnos(token),
    fnos: fnosPickable,
    disabled: mentionDisabled,
  });

  const addItems: MenuItem[] = [
    {
      id: "local",
      group: t("添加", "Add"),
      label: t("本地文件/图片", "Local file or image"),
      hint: "file",
      icon: <IconFile size={13} />,
      onSelect: () => fileRef.current?.click(),
    },
    {
      id: "fnos",
      label: t("从飞牛选择", "Choose in fnOS"),
      hint: "fnos",
      icon: <IconFolder size={13} />,
      onSelect: () => void pickFromFnos(),
    },
  ];

  // 「+ → 指令」与 `/` 补全同一份候选、同一个分段（`lib/commands` 的 `sortCommands`
  // + `commandKind`）：指令在前、技能在后，`Menu` 只在 `group` 变化处画一次标题。
  // 两边顺序不一致的话，同一条指令会在一处排在第一屏、另一处要翻半天。
  // 行首图标与中文短名两个入口也一致（`CommandMenu` 里是同一套映射）。
  const commandItems: MenuItem[] = sortCommands(userCommands(commands)).map((c) => {
    const desc = commandDescription(c.name, c.description, locale);
    const label = commandLabel(c.name, locale);
    return {
      id: `cmd:${c.name}`,
      group: commandKind(c) === "skill" ? t("技能", "Skills") : t("指令", "Commands"),
      icon: commandIcon(c.name, commandKind(c)),
      label: (
        <span className="flex min-w-0 items-baseline gap-2">
          {label && <span className="shrink-0 text-ink">{label}</span>}
          <span className={`shrink-0 font-mono ${label ? "text-muted" : "text-ink"}`}>/{c.name}</span>
          {desc && <span className="min-w-0 truncate text-[10.5px] text-faint">{desc}</span>}
        </span>
      ),
      hint: c.argumentHint,
      onSelect: () => insertAtCaret(`/${c.name} `),
    };
  });

  /** 待发送的一行（只读态）：点正文进入编辑，右侧删除 / 立即发。 */
  const queuedRow = (q: QueuedPrompt) => (
    <li key={q.id} className="flex items-center gap-1.5 rounded-md px-1 py-1 hover:bg-panel-strong/60">
      <button
        type="button"
        onClick={() => startEdit(q)}
        className="min-w-0 flex-1 text-left"
        title={t("点一下编辑这条", "Click to edit")}
      >
        <span className="chat-text line-clamp-2 block whitespace-pre-wrap [overflow-wrap:anywhere] leading-5 text-ink">
          {q.text || t("（仅附件）", "(attachments only)")}
        </span>
        {q.attachments.length > 0 && (
          <span className="mt-0.5 flex items-center gap-1 text-[10px] text-faint">
            <IconFile size={10} />
            {t(`${q.attachments.length} 个附件`, `${q.attachments.length} attachments`)}
          </span>
        )}
      </button>
      {/* 两颗图标按钮在手机上各占 36px：原来的 13px 图标 + 2px 内边距只有 17px，
          手指根本点不中（一行正文也才 20px 高）。桌面有鼠标，留 28px 省空间。
          顺序是「删除在前、发送在后」：发送是这一行的主操作，钉在行尾固定位置，
          手指从右边扫过来先碰到的是发送，删除退到它左边，不容易误触。 */}
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          onClick={() => onDropQueued(q.id)}
          className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-muted hover:bg-danger/10 hover:text-danger md:h-7 md:w-7"
          aria-label={t("删除这条待发送", "Remove this queued message")}
          title={t("删除这条", "Delete this")}
        >
          <IconTrash size={16} />
        </button>
        <button
          type="button"
          onClick={() => onSteerQueued(q.id)}
          disabled={sendBlocked}
          className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-muted hover:text-brand disabled:opacity-40 md:h-7 md:w-7"
          aria-label={busy ? t("立即插话", "Interject now") : t("发送这条", "Send this now")}
          title={
            busy
              ? t(
                  "立即插话：写进 stdin，CLI 会在下一个工具边界并入本轮",
                  "Interject now: written to stdin, merged at the next tool boundary",
                )
              : t("发送这条", "Send this now")
          }
        >
          <IconSend size={16} />
        </button>
      </div>
    </li>
  );

  /** 待发送的一行（编辑态）：Enter 保存、Shift+Enter 换行、Esc 取消；附件可逐个移除。 */
  const editingRow = (q: QueuedPrompt) => {
    if (!editingQueued) return null;
    return (
      <li key={q.id} className="my-1 rounded-md border border-line-strong bg-canvas/60 px-1.5 py-1">
        <textarea
          ref={editRef}
          rows={1}
          value={editingQueued.text}
          aria-label={t("编辑待发送消息", "Edit queued message")}
          onChange={(e) => setEditingQueued({ ...editingQueued, text: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              stopEdit();
              return;
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              commitEdit();
            }
          }}
          className="chat-text w-full resize-none bg-transparent px-1 leading-5 text-ink outline-none"
        />
        {editingQueued.attachments.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-1">
            {editingQueued.attachments.map((a, i) => (
              <span
                key={`${a.name}-${i}`}
                className="flex max-w-full items-center gap-1 rounded border border-line bg-canvas/60 px-1.5 py-0.5 text-[10px] text-muted"
              >
                <IconFile size={10} />
                <span className="max-w-[9rem] truncate">{a.name}</span>
                <button
                  type="button"
                  onClick={() =>
                    setEditingQueued({
                      ...editingQueued,
                      attachments: editingQueued.attachments.filter((_, j) => j !== i),
                    })
                  }
                  className="rounded text-faint hover:text-danger"
                  aria-label={t(`移除附件 ${a.name}`, `Remove attachment ${a.name}`)}
                >
                  <IconClose size={10} />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="mt-1 flex items-center gap-1.5">
          <Button size="sm" variant="primary" onClick={commitEdit}>
            {t("保存", "Save")}
          </Button>
          <Button size="sm" variant="ghost" onClick={stopEdit}>
            {t("取消", "Cancel")}
          </Button>
          {/* 编辑态里也要能删：清空正文再保存也是一种删法，但那要两步，这里给一步的入口。 */}
          <button
            type="button"
            onClick={deleteEditing}
            className="ml-1 inline-flex shrink-0 items-center gap-1 rounded-[10px] px-2.5 py-1.5 text-[11.5px] font-medium text-danger hover:bg-danger/10"
            aria-label={t("删除这条待发送", "Remove this queued message")}
            title={t("删除这条", "Delete this")}
          >
            <IconTrash size={12} />
            {t("删除", "Delete")}
          </button>
          <span className="ml-auto text-[10px] text-faint">{t("Enter 保存 · Esc 取消", "Enter saves · Esc cancels")}</span>
        </div>
      </li>
    );
  };

  // 占位符按当前模式说「能做什么」：
  //   - 聊天模式没有 `@` 文件引用：写「/ 命令，@ 文件」是在教它点不动的东西，
  //     而且 `visibleCommands` 在 `--bare` 下本来就返回空，`/` 也提不出候选；
  //   - 其它模式保持原来那一句。
  const hint = starting
    ? t("正在启动 Claude…", "Starting Claude…")
    : sendBlocked
      ? // 调用方给了说法就用它（目录未授权既不是断线、也不会自己重连）。
        (connHint ?? t("这条对话暂时发不出去", "This conversation cannot send right now"))
      : disabled
        ? (placeholder ?? t("连接未就绪", "Connection not ready"))
        : mentionDisabled
          ? t("输入消息", "Message")
          : t("输入消息，/ 命令，@ 文件", "Message, / commands, @ files");

  return (
    <div className="w-full">
      {mention.open && (
        <MentionMenu
          rows={mention.rows}
          crumbs={mention.crumbs}
          highlight={mention.highlight}
          loading={mention.loading}
          error={mention.error}
          onHover={mention.hover}
          onPick={mention.pick}
          onDrill={mention.drill}
          onCrumb={mention.jumpTo}
        />
      )}
      {showSuggestions && (
        <CommandMenu
          rows={suggestionRows}
          highlight={commandHighlight}
          onHover={setCommandHighlight}
          onPick={(name) => {
            updateText(`/${name} `);
            ref.current?.focus();
          }}
        />
      )}

      <div ref={cardRef} className="composer-card px-3 pb-2.5 pt-2">
        {/* 待发送：回合进行中提交的消息。放在输入框上方；点正文就地改，右侧箭头立刻发。 */}
        {queued.length > 0 && (
          <div className="mb-2 rounded-lg border border-line bg-panel/40">
            <div className="flex items-center gap-1.5 px-2 pt-1.5 text-[10px] text-faint">
              <IconClock size={11} className="shrink-0" />
              <span className="min-w-0 truncate">
                {t(`待发送 ${queued.length} 条`, `${queued.length} queued`)}
                {" · "}
                {busy
                  ? t("本轮结束后自动发送", "sent when this turn ends")
                  : t("空闲中，点右侧箭头逐条发送", "idle — the arrow sends it now")}
              </span>
            </div>
            <ul className="px-1 pb-1 pt-0.5">
              {queued.map((q) => (editingQueued?.id === q.id ? editingRow(q) : queuedRow(q)))}
            </ul>
          </div>
        )}
        {files.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-1.5">
            {files.map((f) => {
              // 正在上传：芯片底部画一条细进度条（对齐 dsh 的 FileCard）。
              // 没有这条进度时，局域网里传得快、大文件传得慢，用户分不出「在传」
              // 与「卡住了」——而这个芯片本来就是唯一的上传状态显示。
              const progress = uploadProgress[f.id];
              const percent = progress && progress.total > 0
                ? Math.min(100, Math.round((progress.loaded / progress.total) * 100))
                : 0;
              return (
                <div
                  key={f.id}
                  className="relative flex max-w-full items-center gap-1.5 overflow-hidden rounded-lg border border-line bg-panel/60 px-1.5 py-1"
                  aria-busy={progress !== undefined}
                >
                  {f.kind === "image" ? (
                    <button
                      type="button"
                      onClick={() => setPreviewId(f.id)}
                      className="shrink-0 cursor-zoom-in rounded"
                      aria-label={t(`预览 ${f.name}`, `Preview ${f.name}`)}
                      title={t("点开看大图", "Open a larger view")}
                    >
                      <img src={attachmentDataUrl(f)} alt="" className="h-7 w-7 rounded object-cover" />
                    </button>
                  ) : (
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-canvas text-muted">
                      <IconFile size={15} />
                    </span>
                  )}
                  <span className="min-w-0">
                    <span className="block max-w-[10rem] truncate text-[10.5px] text-ink">{f.name}</span>
                    <span className="block text-[9px] text-faint">
                      {progress
                        ? t(`上传中 ${percent}%`, `Uploading ${percent}%`)
                        : formatBytes(f.size)}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      persistFiles(
                        files.filter((x) => x.id !== f.id),
                        files,
                      );
                      setFileError(null);
                    }}
                    className="rounded p-0.5 text-faint hover:text-danger"
                    aria-label={t(`移除 ${f.name}`, `Remove ${f.name}`)}
                  >
                    <IconClose size={12} />
                  </button>
                  {progress && (
                    // 细到 2px：芯片本来就小，再粗就喧宾夺主。`bottom-0` 贴边，
                    // 父级 `overflow-hidden` 保证它不会溢出圆角。
                    <span className="absolute inset-x-0 bottom-0 h-0.5 bg-line/50" aria-hidden>
                      <span
                        className="block h-full bg-brand transition-[width] duration-150"
                        style={{ width: `${percent}%` }}
                      />
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {fileError && <p className="mb-1.5 text-[10.5px] text-danger">{fileError}</p>}
        {fnosAuthUrl && (
          <p className="mb-1.5 text-[10.5px] leading-relaxed text-muted">
            {t("已生成飞牛授权页，但浏览器拦下了新窗口：", "The fnOS authorization page is ready, but the browser blocked the popup:")}
            <a href={fnosAuthUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-brand underline underline-offset-2">
              {t("点这里打开", "open it here")}
            </a>
          </p>
        )}
        {/*
          用 `HIDDEN_FILE_INPUT`（视觉隐藏）而不是 `hidden` 属性：`hidden` / `display:none`
          会让元素退出可访问性树，**移动端浏览器会因此切断 `click()` 的交互能力**
          （iOS Safari、安卓 WebView 都这样）。视觉隐藏既看不到，又保住原生行为。
        */}
        <input
          ref={fileRef}
          type="file"
          multiple
          className={HIDDEN_FILE_INPUT}
          // **不设 `accept`**：任意文件都能选中。设过一份扩展名白名单，代价是无扩展名的
          // 文本文件（`manifest`、`Dockerfile`、`.gitignore`…）在选择器里根本不出现，
          // 而这类文件在 `accept` 里也没有可写的匹配项——只能整体放开。
          // 类型判定交给 `readAttachment`：名字/MIME 认不出时按文件头嗅探；任何类型都收。
          // 详见 `lib/attachments` 的文件头。
          disabled={disabled}
          onChange={(e) => void pickFiles(e.target.files)}
        />
        <ComposerEditor
          handleRef={editorRef}
          initial={value}
          revision={valueRevision}
          value={value}
          onChange={onEditorChange}
          onSubmit={(accelerated) => void submit(accelerated)}
          onKey={(e: ComposerKeyEvent) => {
            // `@` 菜单开着时先由它仲裁：↑↓ 选候选、Tab 进目录、Enter 引用、Esc 关闭。
            // 两者的 token 语法互斥（`@` 后允许有正文，`/` 只在整条正文是 `/名字` 时才成立），
            // 但顺序仍要固定，免得两边都认领同一次 Esc。
            if (mention.handleKey(e)) {
              skipCaretSync.current = true;
              return true;
            }
            if (handleCommandKey(e)) {
              skipCaretSync.current = true;
              return true;
            }
            return false;
          }}
          onPasteFiles={pasteFiles}
          // 编辑器报光标位置：`@` 补全的 token 检测依赖它。旧 textarea 实现里是
          // `onSelect` / `onClick` / `onKeyUp` 三处同步，现在统一由编辑器上报。
          onCaret={setCaret}
          disabled={disabled}
          placeholder={hint}
          ariaLabel={t("消息输入框", "Message input")}
        />

        {/* 工具条是容器查询的容器：权限模式按钮按**这一行的宽度**折叠文本（不是视口），
            侧栏拖宽 / 分屏 / 手机上都跟着实际可用空间走。 */}
        <div className="@container mt-1.5 flex items-center gap-1 sm:gap-1.5">
          <button
            type="button"
            // 循环开合：菜单开着时再点这颗 `+` 要收起来（`toggleAnchor` 的说明）。
            onClick={(e) => {
              // 先同步取出再进更新函数：等更新函数真跑时事件对象已经回收（见 `toggleAnchor`）。
              const anchor = e.currentTarget;
              setMenuAnchor((prev) => toggleAnchor(prev, anchor));
            }}
            disabled={disabled}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted hover:bg-panel-strong hover:text-ink disabled:opacity-40"
            aria-label={t("添加", "Add")}
            aria-haspopup="menu"
            aria-expanded={menuAnchor !== null}
            // 聊天模式没有指令可加（`commands` 是空的），标题别说「指令」。
            title={mentionDisabled ? t("添加文件或图片", "Add files or images") : t("添加文件、图片或指令", "Add files, images or commands")}
          >
            <IconPlus size={17} />
          </button>
          <Menu
            open={menuAnchor !== null}
            anchor={menuAnchor}
            attachTo={cardRef.current}
            items={[...addItems, ...commandItems]}
            onClose={() => setMenuAnchor(null)}
          />

          <span className="shrink-0" title={t("权限模式", "Permission mode")}>
            {/* 窄屏只留档位图标 + 箭头（对齐 DSH）：中文「接受编辑」这类文本会把
                模型名挤成省略号。图标本身跟着当前档位换（`permissionModeIcon`），
                文本折掉之后它是「现在是哪一档」唯一的可见线索；文本隐藏时靠
                aria-label 带上当前模式。 */}
            <Select
              variant="ghost"
              ariaLabel={`${t("权限模式", "Permission mode")} ${modeLabel}`}
              labelClassName="@max-[460px]:hidden"
              value={permissionMode || "default"}
              onChange={(next) => void changeMode(next)}
              disabled={disabled}
              leading={permissionModeIcon(permissionMode || "default", 13)}
              options={permissionModeOptionsFor(permissionMode || "default", sandboxUsable, autoModeEnabled).map((m) => ({
                value: m,
                label: permissionLabel(m, locale, sandboxUsable),
                // 输入框工具条这份菜单**不带说明行**（对齐 DSH 的权限菜单）：它每一轮
                // 都会打开一次，两行一个选项会把四个档位撑成一屏；差别靠图标 + 名字说，
                // 完整说明留在「设置 → CLI」那一份里。
                icon: permissionModeIcon(m),
                danger: isDangerousPermissionMode(m),
              }))}
              menuWidth={200}
            />
          </span>

          <span className="min-w-0 flex-1" title={t("模型与推理等级", "Model and reasoning level")}>
            <ModelMenu
              options={modelOptions}
              selectedKey={selectedKey}
              selectedEffort={selectedEffort}
              disabled={disabled}
              onSelectModel={onSelectModel}
              onSelectEffort={onSelectEffort}
            />
          </span>

          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {/* 回合进行中：草稿一有内容，主按钮就从「中断」换成「发送」——手机键盘上的回车
                是换行，没有这个按钮就没法插话；中断退成左边的小圆钮，输入框里打着字也照样
                能停。主按钮投递成排队还是插话跟 Enter 一致（设置 → 通用），文案与悬停说明
                都跟着那一档走。 */}
            {busy && (
              <button
                type="button"
                onClick={onInterrupt}
                disabled={sendBlocked}
                className={`send-button is-stop disabled:opacity-40 ${hasDraft ? "is-compact" : ""}`}
                aria-label={t("中断本轮", "Stop this turn")}
                title={t("中断本轮（已经完成的工作会保留）", "Stop this turn (finished work is kept)")}
              >
                <IconStop size={hasDraft ? 12 : 15} />
              </button>
            )}
            {(!busy || hasDraft) && (
              <button
                type="button"
                onClick={() => void submit()}
                disabled={disabled || sendBlocked || !hasDraft}
                className="send-button"
                aria-label={
                  busy
                    ? busyEnter === "steer"
                      ? t("发送并插话", "Send and steer")
                      : t("发送并排队", "Send, queued for this turn")
                    : t("发送", "Send")
                }
                title={
                  busy
                    ? busyEnter === "steer"
                      ? t(
                          "发送：立刻插话，本轮在下一个工具边界接住（Ctrl/⌘+Enter 排队）",
                          "Send: interjects now, merged at the next tool boundary (Ctrl/⌘+Enter queues)",
                        )
                      : t(
                          "发送：本轮结束后自动发出（Ctrl/⌘+Enter 立即插话）",
                          "Send: delivered when this turn ends (Ctrl/⌘+Enter interjects now)",
                        )
                    : t("发送（Enter）", "Send (Enter)")
                }
              >
                <IconSend size={17} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 底栏：桌面端「左边操作提示 + 右边用量」两端对齐；手机上左边那格整个不渲染
          （见 `ChatPane` 的 footer），只剩用量——这一行于是居中，并放大一档：10px 的
          一行小字贴在最底下，手机上是整屏最小的一处字。
          `justify-center` 只对「只剩用量」那一档成立；桌面端两边都有内容，居中会把
          中间的空白摊成两半，读起来像两个不相关的东西。 */}
      {footer && (
        <div className="mt-1.5 flex items-center justify-center gap-3 px-1 text-[11.5px] text-faint sm:justify-between sm:text-[10px]">{footer}</div>
      )}

      {/* 附件预览：内联图片没有工作区路径，所以不挂「在右侧栏打开」。key 按附件复位缩放。 */}
      {preview && (
        <ImageLightbox
          key={preview.id}
          src={attachmentDataUrl(preview)}
          alt={preview.name}
          onClose={() => setPreviewId(null)}
        />
      )}
    </div>
  );
}
