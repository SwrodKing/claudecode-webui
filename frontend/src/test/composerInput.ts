// 输入框测试的公共辅助：在**富文本编辑器**里打字、放光标、读内容。
//
// 为什么需要它：输入框从 textarea 换成了 Lexical 的 contentEditable（见
// `ComposerEditor`），`fireEvent.change(el, {value})` 那套在它身上不成立。而 jsdom
// 里也没有真正的输入法/选中链路，`beforeinput` 派发不会走到 Lexical 的插入路径。
//
// 所以测试统一走**编辑器自己的命令式接口**（`ComposerEditorHandle`）：产品里的
// `@` 选中、斜杠命令、右侧栏「引用到对话」本来就走的这条路，测试用它等于在验证
// 同一条代码路径，而不是绕过它。
//
// 句柄怎么拿到：`Composer` 在 `import.meta.env.MODE === "test"` 时把编辑器句柄挂到
// `globalThis.__ccwebComposerEditor`（生产代码**不 import 本文件**，避免测试辅助
// 被打进产物）。测试里用 `lastEditor()` 取。
import { act } from "@testing-library/react";
import type { ComposerEditorHandle } from "../components/chat/ComposerEditor";

/** 全局钩子：`Composer` 在 vitest 里写入，卸载时清空。 */
interface EditorHolder {
  __ccwebComposerEditor?: ComposerEditorHandle | null;
}

/** 取当前编辑器句柄；没有（还没挂载）就抛错——静默通过会让断言失去意义。 */
export function lastEditor(): ComposerEditorHandle {
  const current = (globalThis as EditorHolder).__ccwebComposerEditor;
  if (current === undefined || current === null) throw new Error("输入框编辑器还没挂载");
  return current;
}

/**
 * 把输入框内容**整体替换**成 `text`（等价于用户在空输入框里打完这段字）。
 *
 * 走 `clear` + `insertText`：与产品里「程序化写入正文」完全同一条路径
 * （`applyDraft` / `insertAtCaret`）。
 */
export function typeInto(text: string): void {
  const handle = lastEditor();
  // 两步各自一个 `act`：`clear` 与 `insertText` 是两次独立的编辑器更新，真实用户也是
  // 「先删光、再打进去」两次输入。合在一个 act 里时，第一次更新上报的光标（0）可能
  // 排在后一次之后落地，`caret` 就停在了 0——`@` 补全据此判定「光标不在 token 里」。
  act(() => {
    handle.clear();
  });
  if (text !== "") {
    act(() => {
      handle.insertText(text);
    });
  }
  act(() => {
    // 光标落到末尾：真实用户打完字光标就在那儿。
    handle.setCaret(handle.getText().length);
  });
}

/** 在光标处插入一段引用（产品里点「引用文本」走的就是这条）。 */
export function quoteInto(text: string): void {
  act(() => {
    lastEditor().insertQuote(text);
  });
}

/** 读输入框此刻的正文（纯文本投影，不含引用展开）。 */
export function inputText(): string {
  return lastEditor().getValue().blocks
    .filter((b): b is { kind: "text"; text: string } => b.kind === "text")
    .map((b) => b.text)
    .join("\n\n");
}

/** 把光标放到正文末尾（`@` 补全要从「行尾」开始敲才能命中）。 */
export function caretToEnd(): void {
  const handle = lastEditor();
  act(() => {
    handle.setCaret(handle.getText().length);
  });
}

/**
 * 在输入框里按一个键（走编辑器真实的键盘通路）。
 *
 * **必须先聚焦**：Lexical 的 `KEY_DOWN_COMMAND` 挂在编辑器的 root 元素上，键盘事件要
 * 真的经过那个元素才会进入命令链（`@` 补全的 `↑↓/Tab/Enter/Esc` 仲裁与「Enter 发送」
 * 全靠它）。真实用户按键时焦点一定在输入框里，所以这是测试该补的前提，不是产品缺陷。
 *
 * 返回事件对象，调用方需要时可以继续断言（例如 `defaultPrevented`）。
 */
export function pressKey(init: { key: string; [k: string]: unknown }): void {
  const el = document.querySelector('[role="textbox"][aria-label]') as HTMLElement | null;
  if (el === null) throw new Error("找不到输入框");
  // **只在没聚焦时补一次焦点**，不要每次都 `focus()`：`typeInto` 之后输入框本来就是
  // 聚焦的，无条件 focus 会把「发送后收起软键盘」这条路径的效果抹掉（那个用例断言的
  // 正是 blur 之后 `activeElement` 变了）。
  if (document.activeElement !== el) {
    act(() => {
      el.focus();
    });
  }
  // 用**原生** `KeyboardEvent` + `dispatchEvent`，不用 `fireEvent.keyDown`。
  //
  // 差别不是风格：Lexical 的 root 事件包装会在事件上打一个「已处理」标记
  // （`stopLexicalPropagation`），而 testing-library 的 `fireEvent` 会先跑一遍
  // 它自己的事件构造/复用逻辑，和这个标记互相干扰；实测 `fireEvent.keyDown` 的
  // 事件进不到 `KEY_DOWN_COMMAND`，而原生派发进得去。
  act(() => {
    el.dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...(init as KeyboardEventInit) }),
    );
  });
}
