import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ToolCardHost } from "./ToolCardHost";
import { ToolCwdContext, resetFileStatCache } from "./ToolFileRow";
import type { ToolItem } from "../../lib/model";
import { IMAGE_TOOLS, parseImageResult } from "../../lib/imageTools";
import { toolLabel, toolCallTitle } from "../../lib/tools";
import { toolCategory } from "../../lib/process";

const CWD = "/vol1/ws/project";

const apiFetch = vi.fn();
vi.mock("../../lib/runtime", async () => {
  const actual = await vi.importActual<typeof import("../../lib/runtime")>("../../lib/runtime");
  return { ...actual, apiFetch: (path: string) => apiFetch(path) };
});

beforeEach(() => {
  resetFileStatCache();
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string) => {
    const rel = new URLSearchParams(path.split("?")[1] ?? "").get("path") ?? "";
    if (rel === "generated-images/cat.png") return { path: rel, dir: false, size: 2048, mtime: 0 };
    throw new Error("not found");
  });
});

function tool(name: string, input: unknown = {}, over: Partial<ToolItem> = {}): ToolItem {
  return { id: "i1", seq: 0, ts: 0, kind: "tool", toolUseId: "tu1", name, input, ...over };
}

function withCwd(node: React.ReactNode) {
  return <ToolCwdContext.Provider value={CWD}>{node}</ToolCwdContext.Provider>;
}

const RESULT =
  "已生成图片并保存到：/vol1/ws/project/generated-images/cat.png（模型：raccoon-image，尺寸 1024x1024）。它是交付给用户的成品时，调用 present_files 声明这个文件。";

describe("内置生图卡片", () => {
  it("步骤标题是专属中文说法，不再显示「调用工具 generate_image」", () => {
    const zh = (a: string, _b?: string) => a;
    expect(toolLabel(IMAGE_TOOLS.generate, zh)).toBe("生成图片");
    expect(toolLabel(IMAGE_TOOLS.edit, zh)).toBe("编辑图片");
    expect(toolCallTitle(IMAGE_TOOLS.generate, zh)).toBe("生成图片");
    expect(toolCallTitle(IMAGE_TOOLS.edit, zh)).toBe("编辑图片");
    expect(toolCategory(IMAGE_TOOLS.generate)).toBe("imageGen");
    expect(toolCategory(IMAGE_TOOLS.edit)).toBe("imageEdit");
  });

  it("文生图卡片：提示词 / 尺寸 / 图片 / 保存位置都用生图的中文说法", () => {
    const item = tool(
      IMAGE_TOOLS.generate,
      { prompt: "一只微笑的猫", size: "1024x1024", output_path: "generated-images/cat.png" },
      {
        result: RESULT,
        images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }],
        doneAt: 2,
      },
    );
    const { container } = render(withCwd(<ToolCardHost item={item} />));

    expect(screen.getByText("生成图片")).toBeInTheDocument();
    expect(container.textContent).not.toContain("调用工具 generate_image");
    expect(screen.getByText("提示词")).toBeInTheDocument();
    expect(screen.getAllByText("一只微笑的猫").length).toBeGreaterThan(0);
    expect(screen.getByText("尺寸")).toBeInTheDocument();
    expect(screen.getByText("1024x1024")).toBeInTheDocument();
    expect(screen.getByText("保存到")).toBeInTheDocument();
    expect(screen.getByText("generated-images/cat.png")).toBeInTheDocument();
    expect(container.textContent).toContain("模型 raccoon-image");
    expect(container.querySelector('img[alt="工具结果图片"]')).not.toBeNull();
    // 不再把入参摊成「任务说明」或机械的 [Image: source: …] 占位。
    expect(container.textContent).not.toContain("任务说明");
    expect(container.textContent).not.toContain('[Image: source:');
  });

  it("改图卡片：原图 / 蒙版 / 提示词 / 保存位置", () => {
    const item = tool(
      IMAGE_TOOLS.edit,
      {
        prompt: "把背景换成蓝色",
        image_path: "cat.png",
        mask_path: "mask.png",
        output_path: "out/edited.png",
      },
      {
        result: "已编辑图片并保存到：/vol1/ws/project/out/edited.png（模型：raccoon-image）。",
        doneAt: 3,
        images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }],
      },
    );
    const { container } = render(withCwd(<ToolCardHost item={item} />));
    expect(screen.getByText("编辑图片")).toBeInTheDocument();
    expect(screen.getByText("原图")).toBeInTheDocument();
    expect(screen.getByText("蒙版")).toBeInTheDocument();
    expect(screen.getAllByText("把背景换成蓝色").length).toBeGreaterThan(0);
    expect(container.textContent).toContain("out/edited.png");
  });

  it("紧凑行也显示中文标题与提示词摘要", () => {
    const item = tool(IMAGE_TOOLS.generate, { prompt: "一只微笑的猫" }, { result: RESULT });
    const { container } = render(withCwd(<ToolCardHost dense item={item} />));
    expect(screen.getByText("生成图片")).toBeInTheDocument();
    expect(container.textContent).toContain("一只微笑的猫");
    expect(container.textContent).not.toContain("generate_image");
  });

  it("失败时显示上游错误原文", () => {
    const item = tool(
      IMAGE_TOOLS.generate,
      { prompt: "一只猫" },
      { result: "生图接口返回 HTTP 400：模型不支持生图", isError: true },
    );
    const { container } = render(withCwd(<ToolCardHost item={item} />));
    expect(screen.getByText("失败")).toBeInTheDocument();
    expect(container.textContent).toContain("生图接口返回 HTTP 400");
  });

  it("结果文案解析不出来时返回 null（卡片退回原文）", () => {
    expect(parseImageResult("别的东西")).toBeNull();
    expect(parseImageResult(RESULT)).toEqual({
      path: "/vol1/ws/project/generated-images/cat.png",
      model: "raccoon-image",
      size: "1024x1024",
    });
  });
});
