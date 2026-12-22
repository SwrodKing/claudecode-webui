import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { LinkIcon, linkPlatform } from "./LinkIcon";

describe("linkPlatform", () => {
  it("按域名区分常见平台", () => {
    expect(linkPlatform("https://github.com/acme/repo")).toBe("github");
    expect(linkPlatform("https://raw.githubusercontent.com/a/b/main/x.png")).toBe("github");
    expect(linkPlatform("https://gitlab.com/a/b")).toBe("gitlab");
    expect(linkPlatform("https://www.youtube.com/watch?v=1")).toBe("youtube");
    expect(linkPlatform("https://youtu.be/abc")).toBe("youtube");
    expect(linkPlatform("https://www.bilibili.com/video/BV1xx")).toBe("bilibili");
    expect(linkPlatform("https://b23.tv/abc")).toBe("bilibili");
    expect(linkPlatform("https://x.com/acme")).toBe("twitter");
    expect(linkPlatform("https://twitter.com/acme")).toBe("twitter");
    expect(linkPlatform("https://mp.weixin.qq.com/s/abc")).toBe("wechat");
    expect(linkPlatform("https://example.feishu.cn/docx/abc")).toBe("feishu");
    expect(linkPlatform("https://arxiv.org/abs/2401.00001")).toBe("arxiv");
    expect(linkPlatform("https://www.npmjs.com/package/react")).toBe("npm");
    expect(linkPlatform("https://pypi.org/project/x/")).toBe("pypi");
    expect(linkPlatform("https://www.zhihu.com/question/1")).toBe("zhihu");
    expect(linkPlatform("https://en.wikipedia.org/wiki/X")).toBe("wikipedia");
    expect(linkPlatform("https://stackoverflow.com/questions/1")).toBe("stackoverflow");
    expect(linkPlatform("https://huggingface.co/meta-llama")).toBe("huggingface");
    expect(linkPlatform("mailto:a@b.c")).toBe("mail");
  });

  it("未知域名 / 非法地址回落到通用网页", () => {
    expect(linkPlatform("https://example.com/a")).toBe("web");
    expect(linkPlatform("not a url")).toBe("web");
  });
});

describe("LinkIcon", () => {
  it("渲染对应平台标记并以 aria-hidden 隐藏", () => {
    render(<LinkIcon href="https://github.com/acme/repo" />);
    const svg = document.querySelector('svg[data-platform="github"]');
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
  });

  it("通用链接渲染地球图标", () => {
    render(<LinkIcon href="https://example.com/a" />);
    expect(document.querySelector('svg[data-platform="web"]')).not.toBeNull();
  });
});
