import { describe, expect, it } from "vitest";
import { MAX_BASH_PREFIX_LEN, MAX_BASH_PREFIXES, normalizeBashPrefixes } from "./bashPrefix";

// 与后端 settings.NormalizeBashPrefixes 同一套规则：畸形规则会被 CLI 静默忽略，
// 这里挡住的每一条都是「用户以为生效了、其实没有」的那一类。
describe("normalizeBashPrefixes", () => {
  it("去空行、截掉首尾空白、去重（保序）", () => {
    expect(normalizeBashPrefixes([" python3 ", "", "go", "python3", "  "])).toEqual({
      ok: true,
      list: ["python3", "go"],
    });
  });

  it("空列表合法：用户可以把预填的几条全删掉", () => {
    expect(normalizeBashPrefixes(["", "  "])).toEqual({ ok: true, list: [] });
  });

  it.each(["python3(py", "a:b", "rm -rf *", "x,y", '"q"', "'q'", "back\\slash"])(
    "挡住会拼出畸形规则的字符：%s",
    (value) => {
      const result = normalizeBashPrefixes([value]);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toEqual({ kind: "unsafe", value });
    },
  );

  // 空白必须挡住：--allowedTools 是逗号拼接的单个参数，`git status` 会被 CLI 切成
  // 两条规则、结果两条都失效，而界面上显示「已保存」——静默失效比报错更难查。
  // 与后端 settings.NormalizeBashPrefixes 是同一份规则，两边要一起改。
  it.each(["git status", "go  test", "npm\trun"])("挡住带空白的前缀：%s", (value) => {
    const result = normalizeBashPrefixes([value]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toEqual({ kind: "unsafe", value });
  });

  it("单条超长报错并给出是哪一条", () => {
    const value = "a".repeat(MAX_BASH_PREFIX_LEN + 1);
    const result = normalizeBashPrefixes([value]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toEqual({ kind: "too-long", value });
  });

  it("条数到上限仍然通过，超一条才报错", () => {
    const ok = Array.from({ length: MAX_BASH_PREFIXES }, (_, i) => `cmd${i}`);
    expect(normalizeBashPrefixes(ok).ok).toBe(true);

    const tooMany = normalizeBashPrefixes([...ok, "extra"]);
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.error).toEqual({ kind: "too-many", limit: MAX_BASH_PREFIXES });
  });
});
