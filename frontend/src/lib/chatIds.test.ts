import { describe, expect, it } from "vitest";
import { chatDisplayName, maskChatID } from "./chatIds";

describe("maskChatID", () => {
  it("长 id 留头 6 尾 4，中间打码", () => {
    const id = "F1920F1D2070E03A570824C121669A17";
    const masked = maskChatID(id);
    expect(masked.startsWith("F1920F")).toBe(true);
    expect(masked.endsWith("9A17")).toBe(true);
    // 整串不再出现，长度也不足以反推。
    expect(masked).not.toContain("2070E03A");
    expect(masked).toContain("•");
  });

  it("短 id 只留首尾各 2 位，极短的整串打码", () => {
    // 12 位以下走短分支：头 6 尾 4 在这么短的串上几乎不剩打码部分。
    const short = maskChatID("cid1234567==");
    expect(short.startsWith("ci")).toBe(true);
    expect(short.endsWith("==")).toBe(true);
    expect(short).not.toContain("d1234567");
    expect(maskChatID("abcd")).toBe("••••");
    expect(maskChatID("")).toBe("");
  });
});

describe("chatDisplayName", () => {
  it("有聊天名就用聊天名（QQ 的群事件常常没有）", () => {
    expect(chatDisplayName("运维群", "g1")).toBe("运维群");
  });

  it("没有聊天名时用打码后的 id，而不是「未命名」", () => {
    const id = "A017E4B09B79252BCED57B3165691300";
    expect(chatDisplayName(undefined, id)).toBe(maskChatID(id));
    expect(chatDisplayName("  ", id)).toBe(maskChatID(id));
  });

  it("连 id 都没有时给一个占位（英文跟随语言）", () => {
    expect(chatDisplayName(undefined, "")).toBe("未命名聊天");
    expect(chatDisplayName(undefined, "", "en")).toBe("Unnamed chat");
  });
});
