import { beforeEach, describe, expect, it } from "vitest";
import { useAppStore } from "./useAppStore";

/**
 * prompt.echo：同一会话的别的设备发出的提示词。
 *
 * CLI 不带 `--replay-user-messages` 时不回显 stdin 里的消息，而用户气泡是发送方
 * 本地乐观插入的——不补这条，另一台设备上只会看到模型突然开始思考，用户刚发的
 * 那句话凭空消失。
 */
describe("prompt.echo", () => {
  beforeEach(() => {
    useAppStore.setState({ items: {}, settings: null });
  });

  it("把别的设备发的提示词补成用户气泡", () => {
    useAppStore.getState().applyEvent("s1", {
      kind: "prompt.echo",
      data: { text: "跑一遍测试", files: ["a.log"] },
    });
    const items = useAppStore.getState().items.s1;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "user", text: "跑一遍测试\n附件：a.log" });
  });

  it("英文界面用「File: 」前缀（与发送方拼接的文案一致）", () => {
    useAppStore.setState({ settings: { locale: "en" } as never });
    useAppStore.getState().applyEvent("s1", { kind: "prompt.echo", data: { text: "run", files: ["a.log"] } });
    expect(useAppStore.getState().items.s1[0]).toMatchObject({ text: "run\nFile: a.log" });
  });

  it("图片按 data URL 需要的样子存进气泡", () => {
    useAppStore.getState().applyEvent("s1", {
      kind: "prompt.echo",
      data: { text: "", images: [{ name: "a.png", media_type: "image/png", data: "AAAA" }] },
    });
    expect(useAppStore.getState().items.s1[0]).toMatchObject({
      kind: "user",
      images: [{ name: "a.png", mediaType: "image/png", data: "AAAA" }],
    });
  });
});

// 进程刚被拉起时前端才收到 conversation.state、去连会话 WS：prompt.echo 的广播
// 常常早于订阅建立。后端把最近几条 echo 随 session.snapshot 一起发来，这里必须
// 补出用户气泡，否则「在对话里看不到自己刚发的那句话，刷新后才出现」。
describe("session.snapshot 携带的 prompt_echoes", () => {
  beforeEach(() => {
    useAppStore.setState({ items: {}, settings: null });
  });

  function snapshot(echoes: unknown[]) {
    useAppStore.getState().applyEvent("s1", {
      kind: "session.snapshot",
      data: {
        info: { state: "busy" },
        seq: 3,
        epoch: "e1",
        prompt_echoes: echoes,
      },
    });
  }

  it("快照里的 echo 补成用户气泡（带 id / at）", () => {
    snapshot([
      {
        id: "u-1",
        text: "高清修复一下",
        at: 1700000000000,
        images: [{ name: "a.png", media_type: "image/png", data: "AAAA" }],
      },
    ]);
    const items = useAppStore.getState().items.s1;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: "user",
      text: "高清修复一下",
      rowKey: "u-1",
      ts: 1700000000000,
      images: [{ name: "a.png", mediaType: "image/png", data: "AAAA" }],
    });
  });

  it("转录回放里已有同 uuid 的气泡时不重复", () => {
    useAppStore.setState({
      items: {
        s1: [{ id: "row-1", seq: 0, ts: 1, kind: "user", text: "高清修复一下", rowKey: "u-1" }],
      },
    });
    snapshot([{ id: "u-1", text: "高清修复一下", at: 1700000000000 }]);
    expect(useAppStore.getState().items.s1.filter((i) => i.kind === "user")).toHaveLength(1);
  });

  it("同一条实时广播与快照各来一次也只出一条", () => {
    useAppStore.getState().applyEvent("s1", {
      kind: "prompt.echo",
      data: { id: "u-1", text: "继续", at: 1700000000000 },
    });
    snapshot([{ id: "u-1", text: "继续", at: 1700000000000 }]);
    expect(useAppStore.getState().items.s1.filter((i) => i.kind === "user")).toHaveLength(1);
  });

  it("已有更晚的实时条目时，补进的气泡按时间插回原位", () => {
    useAppStore.setState({
      items: {
        s1: [
          { id: "old", seq: 0, ts: 1000, kind: "user", text: "上一句" },
          { id: "live", seq: 1, ts: 2000, kind: "assistant", text: "已经在回答", streaming: false },
        ],
      },
    });
    snapshot([{ id: "u-2", text: "这一句", at: 1500 }]);
    const items = useAppStore.getState().items.s1;
    expect(items.map((i) => i.kind)).toEqual(["user", "user", "assistant"]);
    expect(items[1]).toMatchObject({ text: "这一句", rowKey: "u-2" });
    expect(items.map((i) => i.seq)).toEqual([0, 1, 2]);
  });
});
