// 输入框的富文本编辑器：正文与引用芯片**混排**在同一段里。
//
// 为什么不再是 textarea（旧的实现见 git 历史，坑库 conversation-flow 规则 35 记着
// 当初为什么选 textarea + 顶部 chip）：那套把引用画在输入卡顶部、与正文分开存，
// 位置固定在顶部，无法「引用一段 → 接着写 → 再引一段」这种自然写法。对齐 dsh 的
// 做法是**引用当行内 atom**，所以编辑区必须是真正的编辑器而不是 textarea——textarea
// 只有一种颜色、没有节点，做不到「和一个彩色芯片混排」。
//
// ## 为什么用 Lexical 而不是手写 contentEditable
//
// 手写 contentEditable 要自己处理：输入法组合期、撤销栈、跨浏览器的光标位置、
// 粘贴清洗、`beforeinput` 的各种 `inputType`……这些是长期 bug 源。Lexical 把这些
// 都做了，且 dsh 用的就是它（对齐它的行为比对齐某个自研实现更省事）。
//
// ## 本文件负责什么
//
// - 首次挂载时按 `initial` 建树；`value` 由外部（`Composer`）持有，编辑器只上报变更。
// - **单向数据流**：编辑器 change → `onChange(blocks)`；外部改 `value`（切对话、
//   发送后清空、程序化插入）→ 通过 `revision` 生效。不用双向绑定的 `value` 直接
//   比对节点树——那会让每次输入都触发一次「重建整棵树」，光标会跳。
// - 键盘：Enter 发送 / Shift+Enter 换行 / `@` 补全与 `/` 命令由外部钩子仲裁。
//
// ## 几处必须说清的边界
//
// - **Enter 的默认行为要自己接管**：Lexical 的 RichTextPlugin 默认在 Enter 时插
//   新段落。这里 `Enter`（无 Shift）是「发送」，所以要先 `preventDefault` 再调
//   `onSubmit`；Shift+Enter 才让它走默认的换行。
// - **`keydown` 要在 Lexical 之前仲裁**：`@` 菜单开着时 ↑↓/Tab/Enter/Esc 归它，
//   不能让 Lexical 先动光标（顺序反了会出现「菜单选了上一条、光标也移了一行」）。
// - **提案的新文本不要走 `value` 比对**：程序化插入（`@` 选中、斜杠命令、右侧栏
//   「引用到对话」）必须保留用户此刻的光标，所以走命令式 `insert`，而不是让外部
//   换一整个 `value`。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $isElementNode,
  $isTextNode,
  $createRangeSelection,
  $createParagraphNode,
  $createTextNode,
  $setSelection,
  $flushSyncAfterUpdate,
  CLEAR_HISTORY_COMMAND,
  COMMAND_PRIORITY_HIGH,
  HISTORY_MERGE_TAG,
  KEY_DOWN_COMMAND,
  PASTE_COMMAND,
  PASTE_TAG,
  SKIP_SELECTION_FOCUS_TAG,
  SKIP_SCROLL_INTO_VIEW_TAG,
  type LexicalEditor,
  type ElementNode,
  type LexicalNode,
  type NodeKey,
} from "lexical";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { RichTextPlugin } from "@lexical/react/LexicalRichTextPlugin";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { QuoteNode, $createQuoteNode, $isQuoteNode, QuoteRemoveSink } from "./QuoteNode";
import type { ComposerBlock, ComposerValue } from "../../lib/composerValue";
import { blocksToPrompt } from "../../lib/composerValue";

/** 编辑器 heading 的语义：这里只有一种节点（无标题/列表），所以主题只留最基本的。 */
const THEME = {
  paragraph: "composer-paragraph",
  quote: "inline-quote-slot",
};

/** 一次按键里本组件关心的字段（与 `useMention` 的 `MentionKeyEvent` 对齐）。 */
export interface ComposerKeyEvent {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  nativeEvent: { isComposing: boolean };
  preventDefault: () => void;
}

export interface ComposerEditorProps {
  /** 初次挂载时的内容（草稿恢复）。挂载后再改它**不生效**——重挂请换 `key`。 */
  initial: ComposerValue;
  /**
   * 外部要求「把内容换成这一份」的序号。
   *
   * 每次递增都会让编辑器按 `value` 重建一次。用于切对话（另一份草稿）、发送后清空。
   * **不要用 `value` 本身做依赖**：用户每敲一个字 `value` 都变，那样会把光标重置到
   * 开头（这是这类编辑器的经典 bug）。
   */
  revision: number;
  /** 这一版的内容（`revision` 变化时按它重建）。 */
  value: ComposerValue;
  /** 编辑器内容变化（用户输入、引用插入/删除）。 */
  onChange: (value: ComposerValue) => void;
  /** Enter（无 Shift，且不在输入法组合期）：主发送手势。 */
  onSubmit: (accelerated: boolean) => void;
  /** 键盘先交给 `@` 补全 / `/` 命令仲裁；返回 true 表示已处理，编辑器不再处理。 */
  onKey: (event: ComposerKeyEvent) => boolean;
  /** 粘贴文件（截图、从文件管理器粘贴）——非文本内容由外部收成附件。 */
  onPasteFiles?: (data: DataTransfer | null) => void;
  /**
   * 光标位置变化（**纯文本下标**）。
   *
   * `@` 补全靠它：`mentionAt(text, caret)` 从光标往前扫 token，光标不动就不会弹出
   * 新候选、也不会因为离开 token 而收菜单。旧 textarea 实现里这是 `onSelect` /
   * `onClick` / `onKeyUp` 三个回调干的事，contentEditable 里统一成「选区变了就报」。
   */
  onCaret?: (offset: number) => void;
  disabled?: boolean;
  placeholder: string;
  ariaLabel: string;
}

/**
 * 把节点树读成 `ComposerValue`。
 *
 * 规则：**每个顶层段落一块**；段落里若有引用，则按「引用前正文 / 引用 / 引用后正文」
 * 拆成多块（引用是行内节点，可能夹在句子中间）。同一段拆出来的块带**同一个 `para`
 * 段号**——`$applyBlocks` 靠它把这几块放回同一段。
 *
 * **段号不能省**（用户截图报过）：只记「块的顺序」的话，重建时无从分辨
 * 「正文 + 引用 + 正文 同属一段」与「三块各是一段」——于是刷新后引用与手敲的文字
 * 变成两行，「引用和文字靠得很近」的混排当场散开。这里给每段编一个递增号、
 * 块上带着它，重建按段号分组即可原样还原。
 *
 * 为什么不按字符下标存：那要求把每个段落的纯文本与下标一起落盘，任何一处对不上就
 * 还原错位；段号足够表达「哪几块在同一段」，且对不上时只会退回「一块一段」。
 */
export function $readBlocks(): ComposerBlock[] {
  const blocks: ComposerBlock[] = [];
  let para = 0;
  for (const top of $getRoot().getChildren()) {
    if (!$isElementNode(top)) continue;
    const id = para;
    para += 1;
    let buffer = "";
    const flushText = () => {
      if (buffer !== "") {
        blocks.push({ kind: "text", text: buffer, para: id });
        buffer = "";
      }
    };
    for (const child of top.getChildren()) {
      if ($isQuoteNode(child)) {
        flushText();
        blocks.push({ kind: "quote", text: child.getText(), para: id });
      } else {
        buffer += child.getTextContent();
      }
    }
    flushText();
  }
  return blocks;
}

/**
 * 按 `value` 重建整棵树。
 *
 * 只重建**一次**（外层用 `revision` 触发），不要在每次变更时调它——那会清掉撤销栈，
 * 用户按 Ctrl+Z 就回不到上一句话了。
 *
 * **按 `para` 段号分组**：同一段号里的块（正文 / 引用 / 正文）按顺序追加进**同一个**
 * 段落，引用就还是行内的、与文字同一行。没有段号的老草稿退回「一块一段」。
 */
export function $applyBlocks(value: ComposerValue): void {
  const root = $getRoot();
  root.clear();
  const blocks = value.blocks.length > 0 ? value.blocks : [];
  if (blocks.length === 0) {
    // Lexical 不允许 root 为空（`setEditorState: the editor state is empty`）：
    // 撤销栈里一旦记下一个空 root 的状态，Ctrl+Z 还原时会抛错。清空后统一补一个
    // 空段落；它的文本是空串，不参与 `$readBlocks` 的投影。
    const paragraph = $createParagraphNode();
    root.append(paragraph);
    const selection = $createRangeSelection();
    selection.anchor.set(paragraph.getKey(), 0, "element");
    selection.focus.set(paragraph.getKey(), 0, "element");
    $setSelection(selection);
    return;
  }
  // 段号 → 段落。同一段的块共享它；没有段号的块各起一段。
  let lastPara: number | undefined;
  let paragraph: ReturnType<typeof $createParagraphNode> | null = null;
  for (const block of blocks) {
    // 段号不同（或这一块没有段号）就另起一段。`para === undefined` 的老数据因此
    // 保持「一块一段」的旧行为。
    if (paragraph === null || block.para === undefined || block.para !== lastPara) {
      paragraph = $createParagraphNode();
      root.append(paragraph);
      lastPara = block.para;
    }
    if (block.kind === "quote") {
      paragraph.append($createQuoteNode(block.text));
    } else {
      // 保留行内换行：`TextNode` 里的 `\n` 会被 Lexical 渲染成 `<br>`。
      paragraph.append($createTextNode(block.text));
    }
  }
  // **在树内就把选区建好**（最后一个段落的末尾）：重建之后的另一次 update 里设选区
  // 会被 Lexical 的规范化吃掉（实测 `getCaret()` 读回 0）。这里建在同一个 update 的
  // 同一个状态里，提交时选区与内容一起落定。
  const last = root.getLastChild();
  if (last !== null && $isElementNode(last)) {
    const selection = $createRangeSelection();
    const text = last.getChildren().filter($isTextNode).at(-1);
    if (text !== undefined) {
      const end = text.getTextContentSize();
      selection.anchor.set(text.getKey(), end, "text");
      selection.focus.set(text.getKey(), end, "text");
    } else {
      const size = last.getChildrenSize();
      selection.anchor.set(last.getKey(), size, "element");
      selection.focus.set(last.getKey(), size, "element");
    }
    $setSelection(selection);
  }
}

/**
 * 把一段引用插到**当前光标处**。
 *
 * 这是本次改造的核心能力：引用不是「挂到顶部」，而是落在光标所在的那一段里，前后
 * 文字留在原处。插完把光标移到引用之后，用户可以直接接着写。
 *
 * **没有选区时要显式造一个末尾选区再插**：`editor.update` 里 `$getSelection()` 可能
 * 是 null（输入框从没聚焦过、或这次 update 不带选区），那时直接用根节点 `append`
 * 会把它排到**新的一段**里——与本段文字分成两行，混排就没了（实测：插入的引用
 * 根本不出现，因为 `append` 到已有段落之后被后续重建覆盖）。造一个「段末光标」
 * 再 `insertNodes`，走的是与用户手打完全相同的那条路径。
 *
 * **插完把光标放到引用之后**（`node.selectNext()`），必须在**同一个** update 里做：
 * `insertNodes` 留下的选区停在引用**之前**，用户接着打字就跑到引用前面去了
 * （实测「先引用再打字」变成「正文在前、引用在后」）；而换到另一个 `editor.update`
 * 里再设也不行——那里 `getEditorState()` 还是提交前那份，按 key 找不到刚插入的节点。
 */
export function $insertQuoteAtSelection(text: string): void {
  const node = $createQuoteNode(text);
  const selection = $getSelection();
  if ($isRangeSelection(selection)) {
    selection.insertNodes([node]);
  } else {
    const last = $ensureTrailingSelection();
    if (last) last.insertNodes([node]);
  }
  node.selectNext();
}

/**
 * 在光标处插入纯文本（`@` 路径、斜杠命令），**插入后把光标停在片段之后**。
 *
 * 光标必须显式挪。踩过两次：
 * 1. `Selection.insertText` 之后 Lexical 不保证把选区留在新文本末尾——实测插入完
 *    DOM 选区是 `anchorOffset = 0`（在插入内容**之前**），连点两次「引用到对话」
 *    的第二段就插到第一段前面去（用户报的「顺序反了」）；
 * 2. 调用方（`insertAtCaret`）紧接着读 `getCaret()` 决定下一次插哪儿，读到 0 就
 *    把下一段插到开头。
 *
 * 所以这里自己控制：先算出「插入点的纯文本下标」，插入，再把选区设到「插入点 +
 * 片段长度」。
 */
export function $insertTextAtSelection(text: string): number | null {
  const selection = $getRangeSelectionOrTrailing();
  if (!$isRangeSelection(selection)) return null;
  const start = $textOffsetOfSelection();
  selection.insertText(text);
  // 返回「插入点 + 片段长度」而不是自己设光标：同一次 update 内设会被 `insertText`
  // 之后的规范化覆盖（DOM 上 `anchorOffset` 归到 0），必须由调用方在**下一次**
  // update 里设。返回值的写法同时避免了模块级可变状态——那在多实例/多测试并发时
  // 会互相污染（实测：同一文件里前一个用例的残留让后一个用例断言失败）。
  return start + text.length;
}

/**
 * 当前选区（没有就建一个段末的）。
 *
 * 单独抽出来是因为插入前后引用的 selection 可能已经换了一个实例，调用方不该
 * 自己 `$getSelection()` 再反复收窄。
 */
function $getRangeSelectionOrTrailing() {
  const selection = $getSelection();
  return $isRangeSelection(selection) ? selection : $ensureTrailingSelection();
}

/** 当前光标在整篇纯文本里的下标（按 `blocksToPrompt` 那套展开口径）。 */
function $textOffsetOfSelection(): number {
  return plainCaretOfState();
}

/**
 * 没有选区时，把光标放到「最后一段的末尾」并返回那个选区。
 *
 * 返回 `null` 表示编辑器是空的（调用方此时应先建段落）；这里顺手建好，调用方总能拿到。
 */
function $ensureTrailingSelection(): ReturnType<typeof $getSelection> | null {
  const root = $getRoot();
  const candidate = root.getLastChild();
  const last = candidate !== null && $isElementNode(candidate) ? candidate : $createParagraphNode();
  if (!last.isAttached()) root.append(last);
  // 段末落点：段落里有文本就选末尾，空的就选偏移 0（元素级落点）。
  const selection = $createRangeSelection();
  const size = last.getChildrenSize();
  const target = last.getChildAtIndex(size - 1);
  if (target !== null && $isTextNode(target)) {
    const end = target.getTextContentSize();
    selection.anchor.set(target.getKey(), end, "text");
    selection.focus.set(target.getKey(), end, "text");
  } else {
    selection.anchor.set(last.getKey(), size, "element");
    selection.focus.set(last.getKey(), size, "element");
  }
  $setSelection(selection);
  return selection;
}

/**
 * 编辑器实例的句柄：让 `Composer` 能用命令式接口做程序化插入 / 清空 / 聚焦。
 *
 * 不用 props 传一个巨大的 `value`：那会让「用户打字」与「外部改内容」走同一条路，
 * 分不清该不该重置光标（见 `ComposerEditorProps.revision` 的说明）。
 */
export interface ComposerEditorHandle {
  focus: () => void;
  /** 收起焦点（手机上发完消息要收软键盘）。 */
  blur: () => void;
  /** 在光标处插入一段引用。 */
  insertQuote: (text: string) => void;
  /** 在光标处插入纯文本。 */
  insertText: (text: string) => void;
  /** 清空并把光标放回开头（发送之后）；同时切断撤销栈，发出去的内容不能被 Ctrl+Z 撤回来。 */
  clear: () => void;
  /** 切断撤销/重做栈（换对话时用：编辑器是跨对话复用的，历史不能串到下一格）。 */
  resetHistory: () => void;
  /** 读当前的纯文本（`@` token 检测用）。 */
  getText: () => string;
  /** 光标在纯文本里的下标（`@` token 检测用）。 */
  getCaret: () => number;
  /** 把光标放到纯文本的某个下标（补全替换之后还原位置）。 */
  setCaret: (offset: number) => void;
  /** 当前的块序列。 */
  getValue: () => ComposerValue;
}

interface BridgeProps {
  handleRef: React.MutableRefObject<ComposerEditorHandle | null>;
  revision: number;
  value: ComposerValue;
  onChange: (value: ComposerValue) => void;
  onKey: (event: ComposerKeyEvent) => boolean;
  onSubmit: (accelerated: boolean) => void;
  onPasteFiles?: (data: DataTransfer | null) => void;
  onCaret?: (offset: number) => void;
}

/**
 * 编辑器与 React 之间的桥：把 Lexical 的 editor 实例暴露成命令式句柄。
 *
 * 挂在这个位置（`LexicalComposer` 内部）才拿得到 `useLexicalComposerContext()`。
 */
function Bridge({ handleRef, revision, value, onChange, onKey, onSubmit, onPasteFiles, onCaret }: BridgeProps) {
  const [editor] = useLexicalComposerContext();
  // 最近一次上报的内容：`$readBlocks` 要在 update 回调里读，那里只能用 ref。
  const valueRef = useRef(value);
  // 上一次生效的 revision：只有它变了才重建树（见 props 的说明）。
  const revisionRef = useRef(revision);
  // 重建期间不要上报 change：否则「切对话 → 编辑器按新草稿重建 → 上报一次合并后的
  // 内容」会把刚恢复的草稿又写回去一遍（内容虽然一样，但会打乱草稿的最近编辑时间）。
  const applying = useRef(false);

  const readNow = useCallback(
    (ed: LexicalEditor): ComposerValue => {
      let blocks: ComposerBlock[] = [];
      ed.getEditorState().read(() => {
        blocks = $readBlocks();
      });
      return { blocks };
    },
    [],
  );

  // 把命令式句柄装好（只装一次：`editor` 实例在组件生命周期内稳定）。
  useEffect(() => {
    const handle: ComposerEditorHandle = {
      focus: () => editor.focus(),
      blur: () => {
        // 用 `document.activeElement` 兜一层：`rootElement.blur()` 在部分环境
        // （jsdom、以及把焦点放在内部子节点的页面）不生效，而「发完消息收软键盘」
        // 要求真的把焦点交出去。
        const root = editor.getRootElement();
        const active = document.activeElement;
        if (active instanceof HTMLElement && (root === null || root.contains(active))) active.blur();
        else root?.blur();
      },
      insertQuote: (text) => {
        // 插入 + 光标落定在**同一个** update 里（`$insertQuoteAtSelection` 内部做）。
        // 分开写的话第二次读不到刚插入的节点——`getEditorState()` 还是提交前那份。
        editor.update(() => $insertQuoteAtSelection(text), { discrete: true });
      },
      insertText: (text) => {
        // 插入本身与「光标落定」是两次 update：前者被 Lexical 的规范化覆盖掉选区，
        // 后者把光标钉在片段末尾（见 `$insertTextAtSelection` 的说明）。
        let caret: number | null = null;
        editor.update(() => { caret = $insertTextAtSelection(text); }, { discrete: true });
        if (caret !== null) setPlainCaret(editor, caret);
      },
      clear: () => {
        // 对齐 DSH 的 `commitDraft`：清空内容 + 落一个空段落（Lexical 的 root 不能为空，
        // 否则撤销栈里记下的空状态会让 Ctrl+Z 抛 `setEditorState: the editor state is empty`）
        // + 用 `history-merge` 标这次改动（不单独占一个可撤销步骤）+ 最后把撤销栈整份切掉。
        // 少了最后一步，Ctrl+Z 会把刚发出去的内容撤回来、又写回草稿。
        editor.update(() => {
          const root = $getRoot();
          root.clear();
          const paragraph = $createParagraphNode();
          root.append(paragraph);
          paragraph.selectEnd();
        }, { discrete: true, tag: HISTORY_MERGE_TAG });
        editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
      },
      resetHistory: () => {
        editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
      },
      getText: () => blocksToPrompt(readNow(editor)),
      getCaret: () => plainCaret(editor),
      setCaret: (offset) => setPlainCaret(editor, offset),
      getValue: () => readNow(editor),
    };
    handleRef.current = handle;
    return () => {
      if (handleRef.current === handle) handleRef.current = null;
    };
  }, [editor, handleRef, readNow]);

  // 内容变更上报。`registerUpdateListener` 在**每次** editor state 变化时都跑，
  // 包括光标移动——内容没变就不要上报（否则 composer 会不停落盘草稿）。
  //
  // 回调同样走 ref、effect 只依赖 `editor`：理由与键盘那条一致（见 `keyRef`），
  // 而且这里更严重——`onChange` 里会 `setState`，触发重渲染、重渲染又换 `onChange`
  // 引用、再注销重注册，等于每次输入都拆装一遍监听。
  const changeRef = useRef({ onChange, onCaret });
  useEffect(() => {
    changeRef.current = { onChange, onCaret };
  });
  useEffect(() => {
    let lastSig = "";
    return editor.registerUpdateListener(({ editorState, dirtyElements, dirtyLeaves, tags }) => {
      if (applying.current) return;
      // **内容与光标各报各的**：纯选区变化（`dirtyElements`/`dirtyLeaves` 都空）也要
      // 上报光标——`@` 补全靠它决定「光标处还有没有 token」。旧 textarea 实现里这是
      // `onSelect`/`onClick`/`onKeyUp` 三个回调，合并成这一条。
      if (dirtyElements.size === 0 && dirtyLeaves.size === 0) {
        if (changeRef.current.onCaret) {
          let caret = 0;
          editorState.read(() => {
            caret = plainCaretOfState();
          });
          changeRef.current.onCaret(caret);
        }
        return;
      }
      // `history-merge` 是我们自己标的重建（见下面的 revision effect），别上报。
      if (tags.has("history-merge") || tags.has("skip-dom-selection")) return;
      let blocks: ComposerBlock[] = [];
      let caretAfterRead = 0;
      editorState.read(() => {
        blocks = $readBlocks();
        if (changeRef.current.onCaret) caretAfterRead = plainCaretOfState();
      });
      if (changeRef.current.onCaret) changeRef.current.onCaret(caretAfterRead);
      const sig = JSON.stringify(blocks);
      // 签名去重：同一个内容不重复上报（拖动光标不会改内容，但 insert 命令会触发
      // 两次 listener：一次局部、一次最终状态）。
      if (sig === lastSig) {
        return;
      }
      lastSig = sig;
      valueRef.current = { blocks };
      changeRef.current.onChange({ blocks });
    });
  }, [editor]);

  // 外部换内容（切对话 / 发送后清空）：按 revision 重建。
  useEffect(() => {
    if (revision === revisionRef.current) return;
    revisionRef.current = revision;
    applying.current = true;
    // 光标由 `$applyBlocks` 在树内建好（新内容末尾）。以前这里先记下「重建前的
    // 光标」再在另一次 update 里落回去，但那次 update 的选区会被 Lexical 的规范化
    // 吃掉（实测读回 0 或旧长度）——`@` 补全据此判 token，进入目录后查不到
    // `@src/`，菜单不往下钻（用户报的「点进入按钮选择器就关了」）。
    editor.update(
      () => {
        $applyBlocks(value);
      },
      // `discrete` 让这次重建**同步落定**：切到另一条对话时用户可能立刻看到内容，
      // 晚一帧就是「切过去闪一下空输入框」。顺带让单测在 `render()` 之后读得到内容。
      //
      // **`SKIP_SELECTION_FOCUS_TAG` 不能省**：`$updateDOMSelection` 在「DOM 选区与
      // 目标一致、但根元素没有焦点」时会主动 `rootElement.focus()`。切对话正好是这种
      // 情形——用户在侧栏点了那一行，输入框刚被 blur 掉（桌面）或者压根没转移焦点
      // （iOS 点 `<button>` 不会给 button 焦点），而重建又把选区建在正文末尾（位置与
      // 重建前一样），于是这一次提交把焦点**抢回**可编辑区。手机上表现为「点侧栏
      // 进对话，软键盘自己弹起来」，桌面表现为「切完对话光标已经在输入框里」。
      // 这一档要的只是**换内容**，用户没有表达过「我要打字」，不该由重建替他决定。
      // 需要焦点的地方都是显式的（`Mod+Alt+E`、插入引用之后、点输入框），走
      // `ComposerEditorHandle.focus()`，那条路不带这个标签。
      { tag: ["history-merge", SKIP_SELECTION_FOCUS_TAG], discrete: true },
    );
    applying.current = false;
    // 重建之后再上报一次光标：`applying` 期间所有上报都被挡掉了，外面那个 `caret`
    // 还停在重建前的位置（甚至可能是上一次交互的残值）。不补这一次，`@` 补全读到
    // 的下标与编辑器脱节。
    if (changeRef.current.onCaret) {
      let caret = 0;
      editor.getEditorState().read(() => {
        caret = plainCaretOfState();
      });
      changeRef.current.onCaret(caret);
    }
  }, [editor, revision, value]);

  // 删除引用：`QuoteNode.decorate` 通过模块级 sink 回调到这里（见 `QuoteNode`）。
  useEffect(() => {
    const remove = (key: NodeKey) => {
      /**
       * 删除一张引用：**同一次 `discrete` update 里删节点 + 给出确定的选区落点**。
       *
       * 只 `node.remove()` 的话选区会悬空、落到段落元素上（元素级选区），
       * `$updateDOMSelection` 摆不出一个真实光标位置。照 dsh `removeQuote`
       * （`ui-conversation/.../runtime.ts`）的形状补上落点。
       *
       * **dsh 的另两步没有照抄**，都在我们这边实测出问题：
       * - `queueMicrotask(() => root.focus())`：手机上删除后输入框失焦、塌回底部、
       *   软键盘不收起。它有 `preserveExternalSelection` 一整套配套，我们没有，
       *   抄一半就是灾难。
       * - 「吃掉引用后面那个空格」：我们插入引用时后面没有空格节点（见
       *   `$insertQuoteAtSelection`），这一步无从谈起。
       *
       * 光标落点用它的算法：`min(原下标, 父节点剩余子节点数)`——删中间那枚停在原位
       * （后一枚引用/正文的开头），删最后一枚停在末尾。
       */
      editor.update(
        () => {
          const node = editor.getEditorState()._nodeMap.get(key);
          if (!node) return;
          const parent = node.getParent();
          // **先取下标再删**：`node.remove()` 之后它已经是游离节点，`getIndexWithinParent()`
          // 返回 -1，cursor 会落到段首（实测）。
          const offset = node.getIndexWithinParent();
          node.remove();
          /**
           * 删完这一段如果空了，就地补一个空文本节点，让选区有个**文本级**落点。
           *
           * 段里只剩一枚引用时，删掉它整段就空了，选区只能落在段落元素上（元素级）。
           * 补一个空 `TextNode`（`""`）让落点回到文本级——它不参与内容投影
           * （`getTextContent()` 为空），`$readBlocks` / `blocksText` / 光标下标都不用
           * 为它做特殊处理。规范化只在 `$getRoot()` 的段落级做空段合并，段落内部的
           * 空文本节点会被保留。
           *
           * **这一条没能解决 iOS 上「要点两次」的问题**（见坑库 conversation-flow 规则
           * 35 那条「未解决」的记录）：真机日志显示删除后 DOM 已经是 `slot=0 chip=0`，
           * 引擎/React/DOM 三层都正确，只是屏幕画面是过期合成。留在这里是因为它让
           * 「删空段落」的选区落点确定，本身是正确行为。
           */
          if (parent !== null && $isElementNode(parent) && parent.getChildrenSize() === 0) {
            parent.append($createTextNode(""));
          }
          // dsh 的算法：`min(原下标, 父节点剩余子节点数)`。删中间那枚停在原位
          // （后一枚引用/正文的开头），删最后一枚停在末尾。
          const caret = Math.min(offset < 0 ? 0 : offset, parent?.getChildrenSize() ?? 0);
          // 同上：这一次的落点必须是**文本节点**。段落刚补过空文本节点时 caret 就是
          // 它（`$createRangeSelection` + `set` 到段落元素上仍是元素级，等于没补）。
          if (parent !== null && $isElementNode(parent)) {
            const target = parent.getChildren()[caret];
            if (target !== undefined && $isTextNode(target)) {
              target.select(0, 0);
            } else {
              parent.select(caret, caret);
            }
          }
        },
        // **`skip-scroll-into-view`**：删除之后选区换了位置，Lexical 默认会把新选区
        // 滚进视野——手机上那就是「输入框塌回底部」的观感来源（用户报的「删除后输入框
        // 回到底部」）。删除是「就地少一块」，不该顺带滚动。
        { discrete: true, tag: [SKIP_SCROLL_INTO_VIEW_TAG] },
      );
    };
    QuoteRemoveSink.current = remove;
    return () => {
      if (QuoteRemoveSink.current === remove) QuoteRemoveSink.current = null;
    };
  }, [editor]);

  // 键盘仲裁 + Enter 发送。优先级 HIGH，确保先于 Lexical 自己的段落换行。
  //
  // **回调走 ref，effect 不依赖它们**：`onKey` / `onSubmit` 在调用方是内联箭头函数，
  // 每次渲染都是新引用。把它们放进依赖数组，等于每次渲染都「注销再注册」这条命令；
  // 而 `editor.update` 触发的重渲染就发生在按键处理的同一轮里——注销/注册的空窗期
  // 正好盖住下一次按键，表现是「有时候 ↑↓ 完全不动、有时候又能动」（实测）。
  // 用 ref 存最新回调、effect 只依赖 `editor`，注册一次活到底。
  const keyRef = useRef({ onKey, onSubmit });
  // 每次渲染后同步最新回调（写在 effect 里而不是渲染体里：渲染体里改 ref 在
  // React 19 的并发渲染下可能被丢弃/回放，ref 会停在一个永不更新的旧闭包上）。
  useEffect(() => {
    keyRef.current = { onKey, onSubmit };
  });
  useEffect(() => {
    return editor.registerCommand<KeyboardEvent>(
      KEY_DOWN_COMMAND,
      (event) => {
        // 这里拿到的是**原生** DOM 事件（Lexical 直接把 keydown 交进来），所以
        // `isComposing` 就在它身上——不是 React 合成事件那层 `nativeEvent`。
        if (event.isComposing) return false;
        // 先交给 `@` 补全 / `/` 命令：它们认领的键（↑↓/Tab/Enter/Esc）不能被
        // Lexical 拿去移动光标或插段落。
        //
        // **直接把原生事件传下去，不要展开复制**（`{ ...event }`）：`key` / `ctrlKey`
        // / `metaKey` 是 getter，展开出来的对象上它们是 `undefined`——菜单仲裁会拿
        // `undefined` 去匹配 `"ArrowDown"`，一个键都认不出来（实测：↑↓ 完全不动）。
        // 原生事件本身已经满足 `ComposerKeyEvent` 的形状，只差 `nativeEvent` 字段，
        // 这里补一个引用指向自己即可。
        if (keyRef.current.onKey(asComposerKeyEvent(event))) return true;
        if (event.key === "Enter" && !event.shiftKey) {
          event.preventDefault();
          keyRef.current.onSubmit(event.ctrlKey || event.metaKey);
          return true;
        }
        return false;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [editor]);

  // 粘贴文件：带文件的（截图 / 文件）交给外部收成附件；纯文本走下面的
  // PASTE_COMMAND 纯文本粘贴。
  //
  // 回调走 ref、监听靠 `registerRootListener` 挂：
  // - 首帧 `editor.getRootElement()` 还是 null，一次性 `addEventListener` 会挂空
  //   （表现为「粘贴截图没反应」）；
  // - 直接依赖 `onPasteFiles` 的话，调用方每次渲染都换新引用，等于每次输入都拆装一遍。
  const pasteRef = useRef(onPasteFiles);
  useEffect(() => {
    pasteRef.current = onPasteFiles;
  });
  useEffect(() => {
    return editor.registerRootListener((root) => {
      if (root === null) return;
      const onPaste = (event: ClipboardEvent) => {
        // 交给调用方判断「是不是带文件」：纯文本粘贴必须放行给命令链（在那里按
        // 纯文本插入），这里只看一眼就收会让文本粘贴也变成附件。
        const data = event.clipboardData;
        if (data === null) return;
        const hasFile = Array.from(data.items ?? []).some((item) => item.kind === "file")
          || (data.files?.length ?? 0) > 0;
        if (!hasFile) return;
        event.preventDefault();
        pasteRef.current?.(data);
      };
      root.addEventListener("paste", onPaste);
      return () => root.removeEventListener("paste", onPaste);
    });
  }, [editor]);

  // 文本粘贴只认纯文本，**不把剪贴板 HTML 交给 Lexical 的富文本粘贴**。
  //
  // 踩过的坑（用户报的「复制粘贴 `xmanrui/dsh-im` 后，后续文本变成宋体」）：从回答
  // 正文里复制一段行内代码时，剪贴板 HTML 带着 `<code>`（或 `font-family:
  // ui-monospace, …` 的内联样式）。Lexical 的默认粘贴是富文本导入，会把 `<code>`
  // 还原成 TextNode 的 IS_CODE 格式、把字体写进 inline style——输入框里按全局
  // `code { font-family: ui-monospace, … }` 渲染，紧接着敲的中文继承了这段等宽字体
  // 的 CJK 回退（Windows 上是宋体）。而输入框只存「纯文本 + 引用 atom」，没有任何
  // 富文本语义，所以这里抢在 RichTextPlugin（COMMAND_PRIORITY_EDITOR）之前直接
  // `insertRawText`，格式一点都进不来。
  //
  // 带文件的粘贴不拦：返回 false 让 root 上的 paste 监听交给 `onPasteFiles`（截图等）。
  useEffect(() => {
    return editor.registerCommand(
      PASTE_COMMAND,
      (event) => {
        if (!("clipboardData" in event)) return false;
        const data = event.clipboardData;
        if (data === null) return false;
        const hasFile = Array.from(data.items ?? []).some((item) => item.kind === "file")
          || (data.files?.length ?? 0) > 0;
        if (hasFile) return false;
        let text = data.getData("text/plain");
        if (text === "") {
          // 个别来源只给 HTML、不给 text/plain：剥成纯文本，宁可丢格式也不能把
          // 内联样式带进来。
          const html = data.getData("text/html");
          if (html === "") return false;
          const tmp = document.createElement("div");
          tmp.innerHTML = html;
          text = tmp.textContent ?? "";
        }
        event.preventDefault();
        editor.update(
          () => {
            // 空输入框（还没有段落/选区）里直接粘贴也要能落进去：没有选区就
            // 补一个段末选区（$getRangeSelectionOrTrailing 会顺手建段落）。
            const selection = $getRangeSelectionOrTrailing();
            if ($isRangeSelection(selection)) selection.insertRawText(text);
          },
          { tag: PASTE_TAG },
        );
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [editor]);

  return null;
}

/**
 * 光标在**纯文本**里的下标（供 `@` token 检测）。
 *
 * 必须在 `editor.getEditorState().read(...)` **内部**调用（它直接读 `$getSelection()`）。
 * 外面包了一层 `plainCaret(editor)` 给命令式句柄用。
 *
 * **口径必须与 `blocksText` 一致：引用节点不计入长度。** `mentionAt(text, caret)`
 * 里的 `text` 是 `blocksText(value)`（只有正文，引用展开的 `> ` 块不在里面）。
 * 这里若按 `getTextContent()` 累加，引用会把后面的正文全部往后推——实测
 * 「正文 + 引用 + 正文」时 caret 停在 2 而正文长度是 5，`@` 补全据此判 token
 * 会落到错误位置（在引用前后打字尤其明显）。
 */
function plainCaretOfState(): number {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return 0;
  const anchor = selection.anchor;
  const node = anchor.getNode();

  /**
   * 一段里的正文字数（跳过引用）。与 `blocksText` 的口径一致。
   */
  const textLen = (top: LexicalNode): number => {
    if (!$isElementNode(top)) return 0;
    return top.getChildren().reduce((n, c) => n + ($isQuoteNode(c) ? 0 : c.getTextContent().length), 0);
  };

  // 先算出「光标之前有多少正文字符」，再补上正文块之间的空行（`blocksText` 用
  // `\n\n` 连接正文块）。**只有非空的正文块才参与连接**：纯引用段落不出现在
  // `blocksText` 里，不能给它占一个分隔符（实测差了正好 2 —— 就是给引用块多记的
  // 那一个 `\n\n`）。
  let acc = 0;
  let textBlocksSeen = 0;
  for (const top of $getRoot().getChildren()) {
    const len = textLen(top);
    if (top.getKey() === node.getKey() || top === node.getParent()) {
      // 本段：按子节点顺序走，正文记长度、引用记「块边界」（`$readBlocks` 会把
      // 「文本 + 引用 + 文本」拆成三个块，`blocksText` 于是用 `\n\n` 连接两个
      // 正文块）。走到光标所在子节点就停。
      let inside = 0;
      let localBlocks = 0; // 本段内光标之前出现过的正文块数
      if ($isElementNode(top)) {
        const children = top.getChildren();
        // 元素级偏移时只走前 offset 个子节点；文本节点时走到它自己。
        const limit = top.getKey() === node.getKey() ? Math.min(anchor.offset, children.length) : children.length;
        for (let i = 0; i < limit; i += 1) {
          const c = children[i]!;
          if (c.getKey() === node.getKey() && top !== node) {
            // 光标就在这个文本节点里：加上它内部的偏移
            if (!$isQuoteNode(c)) {
              if (localBlocks > 0) inside += 2; // 与上一段正文之间的空行
              inside += anchor.offset;
              localBlocks += 1;
            }
            break;
          }
          if ($isQuoteNode(c)) continue;
          if (localBlocks > 0) inside += 2;
          inside += c.getTextContent().length;
          localBlocks += 1;
        }
      }
      acc += inside;
      break;
    }
    if (len > 0) {
      if (textBlocksSeen > 0) acc += 2;
      acc += len;
      textBlocksSeen += 1;
    }
  }
  return acc;
}

/** 句柄用的版本：自己开一次 read。 */
function plainCaret(editor: LexicalEditor): number {
  let offset = 0;
  editor.getEditorState().read(() => {
    offset = plainCaretOfState();
  });
  return offset;
}

/**
 * 把光标放到纯文本的某个下标（补全替换、聚焦输入框之后）。
 *
 * 用 `$createRangeSelection` + `$setSelection` 而不是 `node.select()`：后者只在
 * 文本节点上可用，且不会处理「下标落在段落边界」的情形；这里的累加口径与
 * `plainCaretOfState()` 严格对齐（段落之间按 2 个字符的换行计），所以设进去的下标
 * 读回来是同一个数。
 */
function setPlainCaret(editor: LexicalEditor, target: number): void {
  editor.update(
    () => {
      $setPlainCaretInState(target);
      // `$flushSyncAfterUpdate` 让这次更新**同步提交完**（含它自己的选区落定）。
      // 少了它，下面那次 update 结束后编辑器还停在中间态，调用方紧接着调用的
      // `getCaret()` 读到旧值——进入目录时正文已经换成 `@src/`，token 却只扫到 `@`，
      // 菜单留着但不往下钻（实测）。
      $flushSyncAfterUpdate();
    },
    // `discrete`：同步落定；`skip-dom-selection`：**不让 Lexical 顺手改写 DOM 选区**。
    // 少了后者，随后那次重渲染（`onCaret` → `setCaret` → render）会按「旧 DOM 选区」
    // 再同步一遍，把刚设好的光标打回 0——连点两次「引用到对话」的第二段就插到第一段
    // 前面（实测，文本对、位置错）。两个选项各解决一个失败点，缺一不可。
    { discrete: true, tag: "skip-dom-selection" },
  );
}

/**
 * `setPlainCaret` 的**状态内**版本：在 `editor.update` / `editorState.read` 回调里直接调。
 *
 * 定位口径与 `plainCaretOfState()` 严格对齐（段落之间按 2 个字符的换行计），所以
 * 设进去的下标读回来是同一个数。
 */
/**
 * 把光标放到「整篇纯文本的第 target 个字符」。
 *
 * 口径与 `plainCaretOfState()` / `blocksText` 严格对齐：**引用节点不计入长度**，
 * 段落之间按 2 个字符（空行）计。所以设进去的下标读回来是同一个数。
 *
 * **必须按子节点逐个走，不能「取段里第一个文本节点」**：一段可以是
 * 「文本 + 引用 + 文本」（引用是行内 atom，用户完全可能在引用前后都打字）。取第一个
 * 文本节点的话，`target` 落在引用之后时就只能在**第一个**文本节点里截断，
 * 甚至把光标锚到引用节点上（元素级偏移）——`plainCaretOfState` 读到的是「引用之前」
 * 的位置，`@` 补全据此判 token 直接落空（实测：引用后敲 `@` 菜单弹不出来）。
 */
function $setPlainCaretInState(target: number): void {
  const tops = $getRoot().getChildren().filter($isElementNode);
  if (tops.length === 0) return;
  const selection = $createRangeSelection();
  /** 一段里的正文字数（跳过引用），与 `blocksText` 一致。 */
  const lenOf = (top: ElementNode) =>
    top.getChildren().reduce((n, c) => n + ($isQuoteNode(c) ? 0 : c.getTextContent().length), 0);

  let acc = 0;
  let textBlocksSeen = 0;
  let placed = false;
  for (const top of tops) {
    const len = lenOf(top);
    const isLast = top === tops[tops.length - 1];
    // 正文块之间补空行（与 `plainCaretOfState` / `blocksText` 同一口径）。
    if (len > 0 && textBlocksSeen > 0) acc += 2;
    if (target <= acc + len || isLast) {
      const local = Math.max(0, Math.min(target - acc, len));
      let seen = 0;
      for (const child of top.getChildren()) {
        if ($isQuoteNode(child)) continue; // 引用不占正文位置
        const size = child.getTextContent().length;
        if (local <= seen + size) {
          selection.anchor.set(child.getKey(), local - seen, "text");
          selection.focus.set(child.getKey(), local - seen, "text");
          placed = true;
          break;
        }
        seen += size;
      }
      if (!placed) {
        // 段里没有文本节点（只有引用 / 空段）：落到段末的元素级位置。
        const size = top.getChildrenSize();
        selection.anchor.set(top.getKey(), size, "element");
        selection.focus.set(top.getKey(), size, "element");
      }
      placed = true;
      break;
    }
    acc += len;
    if (len > 0) textBlocksSeen += 1;
  }
  $setSelection(selection);
}

/**
 * 把 Lexical 交进来的原生 `KeyboardEvent` 适配成 `ComposerKeyEvent`。
 *
 * 两条都不能用：
 * - **`{ ...event }`**：`key` / `ctrlKey` / `metaKey` 在原生事件上是原型 getter，
 *   展开出来全是 `undefined`，菜单仲裁一个键都认不出来；
 * - **`Object.create(event)`**：继承来的 getter 被调用时接收者是那个代理对象，
 *   WebIDL 的 getter 会校验 `this instanceof KeyboardEvent` 并抛
 *   `'get key' called on an object that is not a valid instance of KeyboardEvent`
 *   （实测：整个按键处理直接异常，Lexical 吞掉后表现为「按了没反应」）。
 *
 * 所以显式把需要的字段读出来重新定义成**自有属性**：读的是原事件（getter 在真
 * 实例上求值，安全），写的是一个普通对象，下游随便访问。
 */
function asComposerKeyEvent(event: KeyboardEvent): ComposerKeyEvent {
  return {
    key: event.key,
    shiftKey: event.shiftKey,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    // 下游（`useMention` / 斜杠命令）用 `nativeEvent.isComposing`，这里指向原事件。
    nativeEvent: event,
    preventDefault: () => event.preventDefault(),
  };
}

/**
 * 编辑器组件。
 *
 * `initial` 只在**首次**建树时用；之后的内容变化走 `revision` + `value`（见 props）。
 */
export function ComposerEditor({
  initial,
  revision,
  value,
  onChange,
  onSubmit,
  onKey,
  onPasteFiles,
  onCaret,
  disabled,
  placeholder,
  ariaLabel,
  handleRef,
}: ComposerEditorProps & { handleRef: React.MutableRefObject<ComposerEditorHandle | null> }) {
  // 初次内容：用 `initial` 建一次树，之后由 `revision` 驱动。
  const initialConfig = useMemo(
    () => ({
      namespace: "ccweb-composer",
      theme: THEME,
      nodes: [QuoteNode],
      editable: !disabled,
      onError(error: Error) {
        // 编辑器崩了不能让整个对话页白屏：报出来即可，用户仍能刷新重试。
        // eslint-disable-next-line no-console
        console.error("[composer]", error);
      },
    }),
    // 只在挂载时算一次：`editable` 的变化走下面的 effect（重建整棵编辑器会丢光标）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  return (
    <LexicalComposer initialConfig={initialConfig}>
      <div className="composer-editor relative w-full">
        <RichTextPlugin
          contentEditable={
            <ContentEditable
              className="composer-editable chat-text w-full bg-transparent px-1 leading-6 text-ink outline-none"
              // `role="textbox"` + `aria-multiline`：contentEditable 的 div 默认**没有**
              // 任何 role，读屏软件不会把它当输入框，`getByRole("textbox")` 也找不到
              // （测试与无障碍都受影响）。这两个属性和 textarea 的原生语义对齐。
              role="textbox"
              aria-multiline="true"
              aria-label={ariaLabel}
              aria-placeholder={placeholder}
              placeholder={<div className="composer-placeholder pointer-events-none absolute left-1 top-0 chat-text leading-6 text-faint">{placeholder}</div>}
            />
          }
          ErrorBoundary={LexicalErrorBoundary}
        />
        <HistoryPlugin />
        <Bridge
          handleRef={handleRef}
          revision={revision}
          value={value}
          onChange={onChange}
          onKey={onKey}
          onSubmit={onSubmit}
          onPasteFiles={onPasteFiles}
          onCaret={onCaret}
        />
        <InitialContent initial={initial} />
        <EditableSync disabled={disabled} />
      </div>
    </LexicalComposer>
  );
}

/**
 * 首次挂载时把 `initial` 铺进编辑器。
 *
 * 必须用 `useLayoutEffect` 而不是 `useEffect`：`useEffect` 在首帧绘制之后才跑，
 * 用户会看到一帧空输入框再闪出草稿；更要紧的是单测里 `render()` 返回后立刻断言，
 * `useEffect` 那时可能还没跑（React 19 的被动效应是异步刷的），内容读不到。
 *
 * `editor.update` 在 Lexical 里是同步排进一个微任务队列，配合 `DiscreteUpdate`
 * 会在本帧内落定，所以布局阶段铺完、绘制时已经在了。
 */
function InitialContent({ initial }: { initial: ComposerValue }) {
  const [editor] = useLexicalComposerContext();
  const done = useRef(false);
  useLayoutEffect(() => {
    if (done.current) return;
    done.current = true;
    if (initial.blocks.length === 0) return;
    editor.update(() => $applyBlocks(initial), { tag: "history-merge", discrete: true });
  }, [editor, initial]);
  return null;
}

/** `disabled` 变化时同步编辑器的可编辑状态（不重建整棵编辑器，光标不丢）。 */
function EditableSync({ disabled }: { disabled?: boolean }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    editor.setEditable(!disabled);
  }, [editor, disabled]);
  return null;
}
