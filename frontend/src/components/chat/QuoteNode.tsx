// 行内引用节点：输入框里的一枚「引用芯片」，与被引正文混排在同一段里。
//
// 对齐 dsh 的 `QuoteNode`（Lexical 的行内 atom）：引用不是 textarea 里的一段 `> `
// 文本，而是编辑器里的一个**节点**——可以插在正文任意位置、和前后文字同一行、
// 一键删除、悬停看全文、主题色。这些在 textarea 里一样都做不到（它只有一种颜色、
// 没有节点）。旧的实现是「输入卡顶部一排 chip + 正文分开存」，位置固定在顶部，
// 无法与正文混排——那条路已被这条取代（见坑库 conversation-flow 规则 35）。
//
// 三件事必须在这个节点里说清：
//
// - **`isInline()` 返回 true**：这是「和文字同一行」的全部含义。返回 false 的话
//   Lexical 会把它当块级元素，前后文字各占一段，混排就没了。
// - **`exportJSON` 要带上原文**：草稿落盘（`lib/drafts` 的 `DraftContent`）靠它，
//   刷新页面 / 切对话回来要能原样还原。`importJSON` 是它的逆。
// - **`getTextContent()` 返回带 `> ` 的 Markdown 引用块**：发送时用的是「把编辑器
//   转成 prompt 文本」这条路（`lib/composerValue`），它走 `getTextContent`。所以
//   引用在这儿就要变成模型看得懂的 Markdown，位置也自然正确（混排在哪就是哪）。
import { DecoratorNode, type EditorConfig, type LexicalEditor, type NodeKey, type SerializedLexicalNode } from "lexical";
import { createContext } from "react";
import { QuoteChip } from "./QuoteChip";
import { formatQuoteText } from "../../lib/selectionQuote";

export interface SerializedQuoteNode extends SerializedLexicalNode {
  /** 引用原文（未加 `> ` 的原始形态，与 `selection.toString()` 一致）。 */
  text: string;
  type: "quote";
  version: 1;
}

/**
 * 芯片的交互回调。
 *
 * 用 context 而不是往节点里塞 setState：节点是编辑器状态的一部分（要能被
 * `exportJSON` 序列化），塞进 React 回调就不可序列化、也没法跨渲染稳定。
 * 与 Lexical 官方 playbook 里 decorator 传回调的做法一致。
 *
 * **必须给默认值**：`QuoteChip` 在没有 onRemove 时是只读的（已发送消息里也可能用到
 * 同一个组件），但输入框里这枚芯片一旦渲染出来就必须能删——默认值只用于
 * 「节点在编辑器外被渲染」这种不该发生的情形。
 */
export interface QuoteNodeHandlers {
  /** 删除这一枚引用（删的是编辑器里的节点，不是 React state）。 */
  remove: (key: NodeKey) => void;
}

export const QuoteHandlersContext = createContext<QuoteNodeHandlers>({
  remove: () => {},
});

export class QuoteNode extends DecoratorNode<React.JSX.Element> {
  /** 引用原文。 */
  __text: string;

  static getType(): string {
    return "quote";
  }

  static clone(node: QuoteNode): QuoteNode {
    return new QuoteNode(node.__text, node.__key);
  }

  /**
   * 从草稿 / 序列化数据还原。
   *
   * 对坏数据要**宽容**：草稿是 localStorage 里的、可能被手改或被旧版本写过。拿到
   * 非字符串就当空串，别让一条坏草稿让整个输入框炸掉（`TextNode` 也是这个口径）。
   */
  static importJSON(serialized: SerializedLexicalNode): QuoteNode {
    // 0.54 的签名把 `SerializedLexicalNode` 当入参、具体字段靠运行时收窄：草稿是
    // localStorage 里的、可能被手改或被旧版本写过，这里对坏数据要宽容（非字符串当
    // 空串），别让一条坏草稿把整个输入框炸掉。
    const raw = (serialized as { text?: unknown }).text;
    const text = typeof raw === "string" ? raw : "";
    return $createQuoteNode(text);
  }

  constructor(text: string, key?: NodeKey) {
    super(key);
    this.__text = text;
  }

  exportJSON(): SerializedQuoteNode {
    return { type: "quote", version: 1, text: this.__text };
  }

  /** 引用是**行内**的：与被引正文混排在同一行，这是本次改造的全部意义所在。 */
  isInline(): boolean {
    return true;
  }

  /**
   * 不隔离：让方向键能跨过这枚芯片、退格能删掉它。
   *
   * `isIsolated()` 返回 true 的话光标会在它旁边停住，只能靠鼠标点、也只能靠鼠标
   * 选中——键盘用户就没法删掉自己插错了的引用。默认值（false）给的正是「当成一个
   * 字符对待」的语义，与 dsh 的 QuoteNode 一致。
   */
  isIsolated(): boolean {
    return false;
  }

  /**
   * 发出去的文本：这一段引用展开成 Markdown 引用块。
   *
   * **每行一个 `> `**（`formatQuoteText`），所以混排时它周围的正文自然接在引用块
   * 后面——模型看到的与用户手写 `> ` 一字不差。这也是「不额外拼装 prompt」的前提：
   * 发送路径直接把整棵树的 `getTextContent()` 当正文用。
   */
  getTextContent(): string {
    return formatQuoteText(this.__text);
  }

  createDOM(_config: EditorConfig): HTMLElement {
    // 行内节点必须返回 inline 元素，否则它会独占一行——混排在这里断掉。
    const span = document.createElement("span");
    span.className = "inline-quote-slot";
    /**
     * **必须显式声明不可编辑**（对齐 dsh `QuoteNode.createDOM` 的
     * `setAttribute('contenteditable', 'false')`）。
     *
     * Lexical 自己在 `$createNode` 的路径上也会给 decorator 的 DOM 补一个
     * `contentEditable = 'false'`（见 `Lexical.dev.js` 的 `$createNode` 里
     * 「Decorators are always non editable」），但那是**建 DOM 那一次**——而
     * `createDOM` 是我们自己写的，这条路在部分 WebView 上不够：浏览器把这块当成
     * 可编辑区的一部分，手指落在里面的按钮上时，第一下会先被拿去「放光标 / 建选区」，
     * 手势随即被原生接管（`pointercancel`），`click` 不再派发。
     *
     * 与 dsh 的 `createDOM` 对齐（它写死了这个属性）。**注意：这一条不是**
     * 「iOS 上删除要点两次」的成因——真机日志证明那次的问题在合成层（见坑库
     * conversation-flow 规则 35 的「未解决」记录）。留在这里是因为 decorator 的宿主
     * 本来就该声明不可编辑，语义上正确。
     */
    span.setAttribute("contenteditable", "false");
    return span;
  }

  updateDOM(): false {
    // 引用原文一变就是新节点（`clone` 带 text），这里无须做增量更新。
    return false;
  }

  getText(): string {
    return this.__text;
  }

  decorate(_editor: LexicalEditor, _config: EditorConfig): React.JSX.Element {
    return (
      <QuoteChip
        text={this.__text}
        // 删除走编辑器：`remove(key)` 由 `Composer` 注册进 context。
        onRemove={() => this.removeByKey()}
        inline
      />
    );
  }

  /**
   * 删掉自己。
   *
   * 不能在 `decorate` 的渲染期直接调 `this.remove()`：那会在 React 渲染过程中改
   * 编辑器状态（Lexical 会警告「update during render」）。所以由 context 里的回调
   * 在**事件里**执行——`Composer` 拿到 key 后走一次正常的 editor.update。
   */
  private removeByKey(): void {
    QuoteRemoveSink.current?.(this.__key);
  }
}

/**
 * 删除请求的出口。
 *
 * `decorate` 拿不到外层组件的 setter，而 context 的 Provider 必须在编辑器树外，
 * 这里用一个模块级 sink 把它接上。看起来比 context 脏，但换来的是：**只有输入框
 * 挂载期间**才有值（`Composer` 挂载时设置、卸载时清空），所以已发送消息里的只读
 * 芯片不会误删什么东西。单测里没设 sink 时点击是无害的 no-op。
 */
export const QuoteRemoveSink: { current: ((key: NodeKey) => void) | null } = { current: null };

export function $createQuoteNode(text: string): QuoteNode {
  return new QuoteNode(text);
}

/** 判定一个节点是不是行内引用（`node instanceof QuoteNode` 对子类化场景不够稳）。 */
export function $isQuoteNode(node: unknown): node is QuoteNode {
  return node instanceof QuoteNode;
}
