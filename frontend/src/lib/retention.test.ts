import { describe, expect, it } from "vitest";
import {
  DAY_MS,
  EXPIRY_SOON_DAYS,
  expiryLabel,
  expirySoon,
  retentionExpiry,
  retentionStats,
  sortByRetention,
  sortByTitle,
  sortHistory,
} from "./retention";
import type { ConversationInfo } from "../transport/types";

const NOW = Date.parse("2026-06-01T00:00:00Z");

function conv(id: string, over: Partial<ConversationInfo> = {}): ConversationInfo {
  return {
    id,
    cwd: "/w/demo",
    title: id,
    created_at: "2026-01-01T00:00:00Z",
    last_active: "2026-01-01T00:00:00Z",
    messages: 1,
    archived: false,
    live: false,
    ...over,
  };
}

/** 距今 days 天前写过的转录。 */
function modDaysAgo(days: number): string {
  return new Date(NOW - days * DAY_MS).toISOString();
}

describe("retentionExpiry", () => {
  it("按文件 mtime + 保留期算剩几天", () => {
    // 180 天窗口、179 天前写过 → 还剩 1 天。
    expect(retentionExpiry(conv("a", { file_mod_time: modDaysAgo(179) }), 180, NOW)).toEqual({
      daysLeft: 1,
      expired: false,
    });
    // 170 天前 → 还剩 10 天。
    expect(retentionExpiry(conv("a", { file_mod_time: modDaysAgo(170) }), 180, NOW)?.daysLeft).toBe(10);
  });

  it("不足一天按一天算（向上取整），不会显示「还剩 0 天」却没过期", () => {
    // 只剩 0.4 天。
    const at = new Date(NOW - (180 * DAY_MS - 0.4 * DAY_MS)).toISOString();
    const got = retentionExpiry(conv("a", { file_mod_time: at }), 180, NOW)!;
    expect(got.daysLeft).toBe(1);
    expect(got.expired).toBe(false);
  });

  it("超过保留期报 expired，天数夹到 0", () => {
    expect(retentionExpiry(conv("a", { file_mod_time: modDaysAgo(200) }), 180, NOW)).toEqual({
      daysLeft: 0,
      expired: true,
    });
  });

  // 没有转录的条目（新建的空对话、已被 claude 清掉转录的空壳）没有倒计时。
  // 算成「已过期」是撒谎：那两条根本没有文件可删。
  it("没有 file_mod_time 时返回 null", () => {
    expect(retentionExpiry(conv("a"), 180, NOW)).toBeNull();
    expect(retentionExpiry(conv("a", { file_mod_time: "" }), 180, NOW)).toBeNull();
  });

  it("保留期非法（0 / 负数）时返回 null，不把每条都算成今天过期", () => {
    expect(retentionExpiry(conv("a", { file_mod_time: modDaysAgo(1) }), 0, NOW)).toBeNull();
    expect(retentionExpiry(conv("a", { file_mod_time: modDaysAgo(1) }), -5, NOW)).toBeNull();
  });

  // 保留期只认 mtime：打开对话不改 mtime（我们只回放不写入），所以点开一条旧对话
  // 不该让倒计时变长。这条钉住的是「别改用 last_active」。
  it("改用 last_active 就会算出错误的值——只用 file_mod_time", () => {
    const c = conv("a", { file_mod_time: modDaysAgo(179), last_active: modDaysAgo(0) });
    expect(retentionExpiry(c, 180, NOW)?.daysLeft).toBe(1);
  });
});

describe("expiryLabel / expirySoon", () => {
  it("文案随剩余天数变化", () => {
    expect(expiryLabel(null)).toBe("");
    expect(expiryLabel({ daysLeft: 0, expired: true })).toBe("已过保留期");
    expect(expiryLabel({ daysLeft: 1, expired: false })).toBe("今天过期");
    expect(expiryLabel({ daysLeft: 9, expired: false })).toBe("还剩 9 天过期");
    expect(expiryLabel({ daysLeft: 9, expired: false }, "en")).toBe("9 d to expiry");
  });

  it("快过期只认阈值以内或已过期", () => {
    expect(expirySoon(null)).toBe(false);
    expect(expirySoon({ daysLeft: EXPIRY_SOON_DAYS, expired: false })).toBe(true);
    expect(expirySoon({ daysLeft: EXPIRY_SOON_DAYS + 1, expired: false })).toBe(false);
    expect(expirySoon({ daysLeft: 0, expired: true })).toBe(true);
  });
});

describe("retentionStats", () => {
  it("统计总数与快过期的条数，没有转录的不计入", () => {
    const list = [
      conv("soon", { file_mod_time: modDaysAgo(175) }), // 还剩 5 天
      conv("edge", { file_mod_time: modDaysAgo(165) }), // 还剩 15 天（算）
      conv("later", { file_mod_time: modDaysAgo(100) }), // 还剩 80 天
      conv("gone", { file_mod_time: modDaysAgo(400) }), // 已过期
      conv("empty"), // 没有转录
    ];
    expect(retentionStats(list, 180, NOW)).toEqual({ total: 5, expiringSoon: 3 });
  });
});

describe("排序", () => {
  it("按名称：中文按拼音而不是码位", () => {
    const list = [conv("c", { title: "张三" }), conv("a", { title: "李四" }), conv("b", { title: "王五" })];
    // 拼音序：李(li) < 王(wang) < 张(zhang)。按 UTF-16 码位则是 张 < 李 < 王。
    expect(sortByTitle(list).map((c) => c.id)).toEqual(["a", "b", "c"]);
  });

  it("按名称：数字按大小而不是字面量", () => {
    const list = [conv("10", { title: "会话 10" }), conv("2", { title: "会话 2" })];
    expect(sortByTitle(list).map((c) => c.id)).toEqual(["2", "10"]);
  });

  it("按保留期：快过期的在最上面，没有倒计时的沉到最后", () => {
    const list = [
      conv("mid", { file_mod_time: modDaysAgo(150) }),
      conv("empty"),
      conv("soon", { file_mod_time: modDaysAgo(178) }),
      conv("expired", { file_mod_time: modDaysAgo(300) }),
    ];
    expect(sortByRetention(list, 180).map((c) => c.id)).toEqual(["expired", "soon", "mid", "empty"]);
  });

  it("sortHistory 派发到三种模式", () => {
    const list = [
      conv("z", { title: "乙", created_at: "2026-05-20T00:00:00Z", file_mod_time: modDaysAgo(10) }),
      conv("y", { title: "甲", created_at: "2026-01-02T00:00:00Z", file_mod_time: modDaysAgo(170) }),
    ];
    // 快过期的排最前（乙还剩 170 天、甲还剩 10 天）；按拼音则是「甲(jiǎ)」在「乙(yǐ)」
    // 前面；最近更新看 created_at，乙更新。
    expect(sortHistory(list, "retention", { periodDays: 180 }).map((c) => c.id)).toEqual(["y", "z"]);
    expect(sortHistory(list, "title", { periodDays: 180 }).map((c) => c.id)).toEqual(["y", "z"]);
    expect(sortHistory(list, "recent", { periodDays: 180 }).map((c) => c.id)).toEqual(["z", "y"]);
  });
});
