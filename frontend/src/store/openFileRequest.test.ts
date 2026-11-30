// 「在右侧栏打开」的请求序号。
//
// 用户报过的 bug：关掉一个独立文件标签之后，思维链里的路径要点好几次才重新打开，
// 关几次就要点几次多一下。原因是 `seq` 从 `openRequest?.seq + 1` 现算，而消费方
// 会把 `openRequest` 置空 —— 下一条请求又从 1 开始，消费方的 `handledOpenFile`
// 却还停在上次那个更大的值上，新请求被当成「已经处理过」直接忽略。
//
// 这里钉住两条：序号**只增不减**（跨消费、跨清空），同一个引用里严格递增。
import { beforeEach, describe, expect, it } from "vitest";
import { useSidebarStore } from "./useSidebarStore";

function seqOf(path: string): number {
  useSidebarStore.getState().requestOpenFile(path);
  return useSidebarStore.getState().openRequest!.seq;
}

beforeEach(() => {
  useSidebarStore.setState({ openRequest: null });
});

describe("requestOpenFile 的序号", () => {
  it("消费之后序号不回退", () => {
    const first = seqOf("a.ts");
    useSidebarStore.getState().consumeOpenFile();
    expect(useSidebarStore.getState().openRequest).toBeNull();

    // 关掉标签之后用户再点一次：序号必须比上一条大，否则消费方按 seq 去重会吞掉它。
    const second = seqOf("a.ts");
    expect(second).toBeGreaterThan(first);

    useSidebarStore.getState().consumeOpenFile();
    const third = seqOf("a.ts");
    expect(third).toBeGreaterThan(second);
  });

  it("连着请求不同文件时严格递增", () => {
    const a = seqOf("a.ts");
    const b = seqOf("b.ts");
    expect(b).toBeGreaterThan(a);
    expect(useSidebarStore.getState().openRequest!.path).toBe("b.ts");
  });

  it("空路径不占号、也不覆盖已有请求", () => {
    const first = seqOf("a.ts");
    useSidebarStore.getState().requestOpenFile("   ");
    const state = useSidebarStore.getState().openRequest!;
    expect(state.path).toBe("a.ts");
    expect(state.seq).toBe(first);
  });
});
