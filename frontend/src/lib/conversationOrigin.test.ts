import { describe, expect, it } from "vitest";
import { conversationOrigins, originsTitle } from "./conversationOrigin";

const t = (zh: string, _en: string) => zh;

describe("conversationOrigins", () => {
  it("普通对话没有任何来源标记", () => {
    expect(conversationOrigins({}, t)).toEqual([]);
    expect(conversationOrigins({ bot: "", schedule: "" }, t)).toEqual([]);
  });

  it("机器人对话只有 bot 一枚", () => {
    const got = conversationOrigins({ bot: "运维助手 · 运维群" }, t);
    expect(got.map((o) => o.kind)).toEqual(["bot"]);
    expect(got[0].label).toBe("来自聊天：运维助手 · 运维群");
  });

  it("自动化任务的对话只有 schedule 一枚", () => {
    const got = conversationOrigins({ schedule: "每日巡检" }, t);
    expect(got.map((o) => o.kind)).toEqual(["schedule"]);
    // 说的是「投递到这条对话」而不是「创建」：任务也可能投给用户自己选的已有对话。
    expect(got[0].label).toBe("自动化任务：每日巡检");
  });

  // 两个标记是独立的：任务投给一条绑过聊天的对话时，两者必须一起出现。
  it("两者并存时两枚一起返回，bot 在前", () => {
    const got = conversationOrigins({ bot: "运维助手 · 运维群", schedule: "每日巡检" }, t);
    expect(got.map((o) => o.kind)).toEqual(["bot", "schedule"]);
    expect(originsTitle(got)).toBe("来自聊天：运维助手 · 运维群\n自动化任务：每日巡检");
  });

  it("空白名字不画标记", () => {
    expect(conversationOrigins({ bot: "   ", schedule: "\t" }, t)).toEqual([]);
    expect(originsTitle([])).toBeUndefined();
  });
});
