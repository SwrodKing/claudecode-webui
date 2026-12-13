import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_HIDDEN,
  FEATURE_KEYS,
  hiddenFeaturesSnapshot,
  isFeatureKey,
  loadHiddenFeatures,
  parseHiddenFeatures,
  resetHiddenFeaturesCache,
  saveHiddenFeatures,
  setHiddenFeatures,
  toggleFeature,
  toggleHiddenFeature,
} from "./sidebarFeatures";

const KEY = "ccweb-sidebar-feature-hidden";

describe("侧栏功能区偏好", () => {
  beforeEach(() => {
    localStorage.clear();
    resetHiddenFeaturesCache();
  });

  // 首次安装只收起低频的四项；用户一改偏好（盘上有键，哪怕是 []）就完全按他的来。
  it("默认收起插件 / 技能中心 / 自动化任务 / 用量", () => {
    expect(new Set(loadHiddenFeatures())).toEqual(new Set(DEFAULT_HIDDEN));
    saveHiddenFeatures([]);
    expect([...loadHiddenFeatures()]).toEqual([]);
  });

  it("不认识的 id 一律忽略，坏 JSON 当作默认名单", () => {
    expect(parseHiddenFeatures(["plugins", "nope", 3, null])).toEqual(["plugins"]);
    expect(parseHiddenFeatures({ plugins: true })).toEqual([]);
    localStorage.setItem(KEY, "{oops");
    expect(new Set(loadHiddenFeatures())).toEqual(new Set(DEFAULT_HIDDEN));
  });

  it("取消固定 / 重新固定都会落盘，且按固定顺序写出", () => {
    let hidden = toggleFeature([], "history");
    hidden = toggleFeature(hidden, "plugins");
    saveHiddenFeatures(hidden);

    // 写的是隐藏名单，顺序跟 FEATURE_KEYS 走，不跟点击顺序走。
    expect(JSON.parse(localStorage.getItem(KEY) ?? "[]")).toEqual(["plugins", "history"]);
    expect([...loadHiddenFeatures()]).toEqual(["plugins", "history"]);
  });

  it("切换两次回到原状", () => {
    const hidden = toggleFeature(toggleFeature([], "mcp"), "mcp");
    expect([...hidden]).toEqual([]);
  });

  it("isFeatureKey 只认清单里的入口", () => {
    for (const key of FEATURE_KEYS) expect(isFeatureKey(key)).toBe(true);
    expect(isFeatureKey("general")).toBe(false);
  });

  // BOT 是新增的入口，且**不在默认收起名单里**：收起的四项都是低频维护页，
  // 而 BOT 是新功能，第一次进来就得看得见（用户否则永远找不到它）。
  it("BOT 是功能区入口，且默认露在外面", () => {
    expect(FEATURE_KEYS).toContain("bots");
    expect(DEFAULT_HIDDEN).not.toContain("bots");
    expect([...loadHiddenFeatures()]).not.toContain("bots");
  });

  // 默认名单只对「盘上没有键」生效。升级之后老用户盘上有键（可能不含 bots），
  // 不能被新默认名单盖掉——那会把他手动固定的入口又收起来。
  it("盘上已有名单时不再套默认收起", () => {
    localStorage.setItem(KEY, JSON.stringify(["usage"]));
    expect([...loadHiddenFeatures()]).toEqual(["usage"]);
    expect([...loadHiddenFeatures()]).not.toContain("bots");
  });

  // 侧栏同时存在两个实例（桌面常驻 + 移动端抽屉）：偏好必须共享，
  // 否则一边取消固定、另一边用自己的旧快照整体回写，选择会被抹掉。
  it("共享快照：改动对所有实例可见，且引用稳定", () => {
    // 先落一份空名单，把「首次安装的默认收起」清掉，剩下的是纯固定偏好逻辑。
    saveHiddenFeatures([]);
    toggleHiddenFeature("plugins");
    expect([...hiddenFeaturesSnapshot()]).toEqual(["plugins"]);
    expect(JSON.parse(localStorage.getItem(KEY) ?? "[]")).toEqual(["plugins"]);

    // getSnapshot 必须返回同一个引用：每次返回新 Set 会让 useSyncExternalStore 无限重渲染。
    expect(hiddenFeaturesSnapshot()).toBe(hiddenFeaturesSnapshot());

    setHiddenFeatures([]);
    expect([...hiddenFeaturesSnapshot()]).toEqual([]);
    expect(JSON.parse(localStorage.getItem(KEY) ?? "[]")).toEqual([]);
  });
});
