import { describe, expect, it } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { UserBubble } from "./UserBubble";

const IMAGES = [
  { name: "shot.png", mediaType: "image/png", data: "AA" },
  { name: "photo.jpg", mediaType: "image/jpeg", data: "BB" },
];

describe("UserBubble", () => {
  it("纯文本气泡不变", () => {
    render(<UserBubble text="你好" ts={1700000000000} />);
    expect(screen.getByText("你好")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /预览图片/ })).toBeNull();
  });

  it("图片附件直接画在气泡里，正文与图片同时存在", () => {
    const { container } = render(<UserBubble text="看图" images={IMAGES} />);
    const thumbs = container.querySelectorAll("img");
    expect(thumbs).toHaveLength(2);
    expect(thumbs[0].getAttribute("src")).toBe("data:image/png;base64,AA");
    expect(thumbs[1].getAttribute("src")).toBe("data:image/jpeg;base64,BB");
    expect(screen.getByText("看图")).toBeInTheDocument();
  });

  it("点缩略图打开大图，关闭后收起", () => {
    render(<UserBubble text="" images={IMAGES} />);

    fireEvent.click(screen.getByRole("button", { name: "预览图片 shot.png" }));

    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AA");
    expect(within(dialog).getByText("shot.png")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /关闭/ }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("只发图片时气泡里没有空的文本节点", () => {
    const { container } = render(<UserBubble text="" images={IMAGES} />);
    // 只有两个缩略图，没有额外的空白正文块。
    expect(container.querySelectorAll("img")).toHaveLength(2);
    expect(container.querySelector(".whitespace-pre-wrap")).toBeNull();
  });

  // 「引用文本」插进来的是 Markdown 引用块（每行 `> `）：那是语法，不能原样摆给人看。
  it("引用块单独排版，正文不显示 > 前缀", () => {
    const { container } = render(<UserBubble text={"问个问题：\n\n> 被引用的一段\n> 第二行\n\n你看呢"} />);
    const quote = container.querySelector("blockquote");
    expect(quote?.textContent).toBe("被引用的一段\n第二行");
    expect(container.textContent).not.toContain(">");
  });

  it("没有引用的消息仍是一整段 pre-wrap 正文（渲染与改造前一致）", () => {
    const { container } = render(<UserBubble text={"  缩进的正文\n第二行"} />);
    expect(container.querySelector("blockquote")).toBeNull();
    expect(container.querySelector(".whitespace-pre-wrap")?.textContent).toBe("  缩进的正文\n第二行");
  });

  it("气泡正文带 data-quote-source（只有这里能选中引用）", () => {
    const { container } = render(<UserBubble text="你好" />);
    expect(container.querySelector(".chat-text")?.hasAttribute("data-quote-source")).toBe(true);
  });
});
