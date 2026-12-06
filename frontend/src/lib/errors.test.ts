import { describe, expect, it } from "vitest";
import { errText, httpStatusOf } from "./errors";
import { ApiError } from "./runtime";

describe("errText", () => {
  it("Error 取 message，其余 String()", () => {
    expect(errText(new Error("boom"))).toBe("boom");
    expect(errText("boom")).toBe("boom");
  });
});

describe("httpStatusOf", () => {
  it("取 ApiError 的状态码", () => {
    expect(httpStatusOf(new ApiError(404, "不存在", null))).toBe(404);
  });

  // 按形状判而不是 instanceof：好几个 store / 组件测试整体 mock 了 lib/runtime，
  // 那里没有 ApiError 导出，instanceof 会抛 TypeError。
  it("长得像就行（mock 过的 runtime 里没有 ApiError 类）", () => {
    expect(httpStatusOf({ status: 409, body: {} })).toBe(409);
  });

  it("网络故障 / 本地抛的 Error / 杂项都返回 null", () => {
    expect(httpStatusOf(new Error("fetch failed"))).toBeNull();
    expect(httpStatusOf(null)).toBeNull();
    expect(httpStatusOf("500")).toBeNull();
    expect(httpStatusOf({ status: "404" })).toBeNull();
  });
});
