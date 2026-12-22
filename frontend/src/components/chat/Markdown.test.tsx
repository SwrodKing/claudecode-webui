import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  Markdown,
  MarkdownFileScopeContext,
  MarkdownLinkContext,
  MarkdownMediaContext,
  fenceBanner,
  parseBlocks,
  renderInline,
  splitFences,
} from "../common/Markdown";
import { resetFileRefCache } from "../../lib/fileRef";

const { statProbe } = vi.hoisted(() => ({
  statProbe: vi.fn(async (_url: string): Promise<unknown> => ({ dir: false })),
}));
vi.mock("../../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/runtime")>();
  return { ...actual, apiFetch: (url: string) => statProbe(url) };
});

describe("splitFences", () => {
  it("分隔代码块与正文", () => {
    const segs = splitFences("前\n```go\nfmt.Println()\n```\n后");
    expect(segs.map((s) => s.type)).toEqual(["text", "code", "text"]);
    expect(segs[1].lang).toBe("go");
    expect(segs[1].content).toContain("fmt.Println()");
  });

  it("没有代码块时整体当正文", () => {
    expect(splitFences("纯文本")).toEqual([{ type: "text", content: "纯文本" }]);
  });
});

describe("renderInline", () => {
  it("渲染行内代码与加粗", () => {
    render(<div>{renderInline("用 `go test` 跑 **全部** 用例")}</div>);
    expect(screen.getByText("go test").tagName).toBe("CODE");
    expect(screen.getByText("全部").tagName).toBe("STRONG");
  });
});

describe("Markdown", () => {
  it("代码块渲染为 pre/code", () => {
    const { container } = render(<Markdown text={"```js\nconst a = 1;\n```"} />);
    const code = container.querySelector("pre code");
    expect(code?.textContent).toBe("const a = 1;");
  });

  it("多段正文拆成多个 p", () => {
    const { container } = render(<Markdown text={"第一段\n\n第二段"} />);
    expect(container.querySelectorAll("p")).toHaveLength(2);
  });

  // 模型常无视「用 ```json 包起来」直接吐整段 JSON（code-review 子代理的审查报告
  // 实测就是这样）：按普通段落渲染会在手机上折成一团、也没有等宽。
  it("整段裸 JSON 按代码块渲染", () => {
    const { container } = render(<Markdown text={'[\n  {\n    "file": "a.ts",\n    "line": 1\n  }\n]'} />);
    expect(container.querySelector("pre code")?.textContent).toContain('"file": "a.ts"');
    expect(container.querySelector("p")).toBeNull();
  });

  it("带说明文字的 JSON / 非法 JSON 仍按正文渲染", () => {
    const withProse = render(<Markdown text={'结果如下：\n[1, 2, 3]'} />);
    expect(withProse.container.querySelector("pre")).toBeNull();
    expect(withProse.container.textContent).toContain("[1, 2, 3]");
    const broken = render(<Markdown text={'[\n  {"a": 1}'} />);
    expect(broken.container.querySelector("pre")).toBeNull();
  });

  // 审查结论（findings 数组）是结构化数据：摊成代码块在手机上要横向滚，拆成
  // 卡片（严重度 + 文件路径 + 摘要 + 触发场景）才读得完。
  it("审查结论 JSON（裸 JSON 或 ```json）渲染成卡片而不是代码块", () => {
    const findings = [
      {
        file: "frontend/src/a.tsx",
        line: 192,
        summary: "点击行会打开错文件的 diff",
        failure_scenario: "列表过滤后下标错位 → 打开别的文件",
        severity: "important",
      },
    ];
    for (const text of [JSON.stringify(findings), "```json\n" + JSON.stringify(findings) + "\n```"]) {
      const { container, unmount } = render(<Markdown text={text} />);
      expect(container.querySelector("pre")).toBeNull();
      expect(screen.getByText("重要")).toBeInTheDocument();
      expect(screen.getByText("点击行会打开错文件的 diff")).toBeInTheDocument();
      expect(screen.getByText("frontend/src/a.tsx")).toBeInTheDocument();
      expect(screen.getByText(":192")).toBeInTheDocument();
      expect(screen.getByText("触发场景")).toBeInTheDocument();
      unmount();
    }
  });
});

describe("Markdown 块级结构", () => {
  it("标题、列表、表格、链接都按结构渲染", () => {
    const { container } = render(
      <Markdown
        text={"## 小标题\n\n- 一\n- 二\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n见 [文档](https://example.com)"}
      />,
    );
    expect(container.querySelector("h2")?.textContent).toBe("小标题");
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelectorAll("th")).toHaveLength(2);
    expect(container.querySelector("td")?.textContent).toBe("1");
    const a = container.querySelector("a");
    expect(a?.getAttribute("href")).toBe("https://example.com");
    expect(a?.getAttribute("rel")).toContain("noreferrer");
  });

  it("拒绝 javascript: 链接", () => {
    const { container } = render(<Markdown text={"[x](javascript:alert(1))"} />);
    expect(container.querySelector("a")).toBeNull();
  });

  // 对话区提供 `MarkdownLinkContext` 之后，点链接改成在右侧栏的浏览器标签里打开
  // ——手机从 WebView 里被丢去系统浏览器，回来还得重新找回这条对话。
  describe("链接去处", () => {
    const renderWith = (text: string, onLink: (url: string) => boolean) =>
      render(
        <MarkdownLinkContext.Provider value={onLink}>
          <Markdown text={text} />
        </MarkdownLinkContext.Provider>,
      );

    it("有处理函数时拦下 http(s) 链接、不再新开标签页", () => {
      const open = vi.fn(() => true);
      const { container } = renderWith("见 [文档](https://example.com/a)", open);
      const a = container.querySelector("a")!;
      // `target=_blank` 仍然留着：右键「在新标签页打开」「复制链接」靠它。
      expect(a.getAttribute("target")).toBe("_blank");
      const event = fireEvent.click(a);
      expect(open).toHaveBeenCalledWith("https://example.com/a");
      // 接住了才拦：`fireEvent.click` 返回 false 表示 defaultPrevented。
      expect(event).toBe(false);
    });

    // 处理函数返回 `false` = 「我不接这条」（用户把链接去处设成了浏览器）。
    // 这时**必须不拦**，否则点击被吞掉、又没人去开它 —— 用户看到的就是「点了没反应」。
    it("处理函数返回 false 时不拦，交回浏览器", () => {
      const open = vi.fn(() => false);
      const { container } = renderWith("见 [文档](https://example.com/a)", open);
      const a = container.querySelector("a")!;
      const event = fireEvent.click(a);
      expect(open).toHaveBeenCalled();
      expect(event).toBe(true); // 没被 preventDefault
    });

    it("没有处理函数时保持原样（新标签页）", () => {
      const { container } = render(<Markdown text={"见 [文档](https://example.com)"} />);
      const a = container.querySelector("a")!;
      const event = fireEvent.click(a);
      // jsdom 不会真的导航，但事件不该被拦掉（拦了就等于点了没反应）。
      expect(event).toBe(true);
      expect(a.getAttribute("href")).toBe("https://example.com");
    });

    it("相对路径与 mailto 不交给浏览器标签（那里显示不了）", () => {
      const open = vi.fn(() => true);
      const { container } = renderWith("[本地](./a.md) [写信](mailto:a@b.c)", open);
      for (const a of Array.from(container.querySelectorAll("a"))) fireEvent.click(a);
      expect(open).not.toHaveBeenCalled();
    });

    it("修饰键点击留给浏览器（新标签页 / 新窗口是用户的明确意图）", () => {
      const open = vi.fn(() => true);
      const { container } = renderWith("[文档](https://example.com)", open);
      fireEvent.click(container.querySelector("a")!, { metaKey: true });
      fireEvent.click(container.querySelector("a")!, { ctrlKey: true });
      fireEvent.click(container.querySelector("a")!, { shiftKey: true });
      expect(open).not.toHaveBeenCalled();
    });

    it("远程图片的链接也走同一条路", () => {
      const open = vi.fn(() => true);
      const { container } = renderWith("![封面](https://example.com/a.png)", open);
      fireEvent.click(container.querySelector("a")!);
      expect(open).toHaveBeenCalledWith("https://example.com/a.png");
    });
  });

  it("斜体与删除线", () => {
    const { container } = render(<Markdown text={"这是 *强调* 和 ~~删掉~~ 的内容"} />);
    expect(container.querySelector("em")?.textContent).toBe("强调");
    expect(container.querySelector("del")?.textContent).toBe("删掉");
  });

  it("文件名里的下划线不被当成斜体", () => {
    const { container } = render(<Markdown text={"看 my_file_name.txt 这个文件"} />);
    expect(container.querySelector("em")).toBeNull();
  });

  it("parseBlocks 识别分割线与引用", () => {
    const blocks = parseBlocks("前\n\n---\n\n> 引用");
    expect(blocks.map((b) => b.type)).toEqual(["para", "hr", "quote"]);
  });

  // 字号设置是一根轴（styles.css 的 --chat-font-size）：标题、表格、代码块
  // 必须跟着走，不能再写死 px——写死时 20px 正文配 19px 标题，标题比正文还小。
  // 这里钉住「用了哪几个档位类」，具体像素由 CSS 派生，jsdom 算不出来。
  it("标题与表格走字号轴的档位类，不写死 px", () => {
    const { container } = render(<Markdown text={"# 一级\n\n## 二级\n\n| a |\n|---|\n| 1 |\n"} />);
    const h1 = container.querySelector("h1")!;
    const h2 = container.querySelector("h2")!;
    expect(h1.className).toContain("chat-heading-1");
    expect(h2.className).toContain("chat-heading-2");
    expect(h1.className).not.toMatch(/text-\[\d/);
    expect(container.querySelector("table")!.className).toContain("chat-sub");
  });
});

describe("Markdown 长内容不撑破消息区", () => {
  // 手机上整屏能左右滑动、两边被裁掉，起因常常就是模型写的一条长路径 / 长文件名。
  // `break-words` 只在「单词」层面断，对这种没有断点的长串完全无效。
  it("正文、标题、列表项、行内代码都按任意点折行", () => {
    const long = "x".repeat(200);
    const { container } = render(
      <Markdown text={`看 ${long}.txt\n\n## ${long}\n\n- ${long}\n\n\`${long}\``} />,
    );
    for (const el of [
      container.querySelector("p"),
      container.querySelector("h2"),
      container.querySelector("li"),
      container.querySelector("code"),
    ]) {
      expect(el?.className).toContain("[overflow-wrap:anywhere]");
    }
  });

  it("代码块与表格各自是内层横向滚动，且不吃满消息区宽度", () => {
    const { container } = render(<Markdown text={"```js\nconst a = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |"} />);
    const pre = container.querySelector("pre")!;
    expect(pre.className).toContain("overflow-x-auto");
    expect(pre.className).toContain("max-w-full");
    const tableWrap = container.querySelector("table")!.parentElement!;
    expect(tableWrap.className).toContain("overflow-x-auto");
    expect(tableWrap.className).toContain("max-w-full");
  });

  // 以前代码块写死 `bg-[#0f1115] text-[#e5e7eb]`：浅色主题下正文里嵌着一块黑板。
  // 底色/前景必须走主题令牌，否则「跟随系统深色」只对正文生效。
  it("代码块底色走主题令牌，不写死深色", () => {
    const { container } = render(<Markdown text={"```js\nconst a = 1;\n```"} />);
    const html = container.innerHTML;
    expect(html).not.toContain("#0f1115");
    expect(html).not.toContain("#e5e7eb");
    expect(container.querySelector(".bg-code")).not.toBeNull();
    expect(container.querySelector(".text-code-ink")).not.toBeNull();
  });

  // 语言标记是围栏里写的：标了才有那条「语言 + 复制」的带子，随手写的一行
  // ``` 后面跟两行示意文字不该冒出一条空工具条。
  it("标了语言的代码块有语言栏与复制按钮，没标的没有", () => {
    const { container: withLang } = render(<Markdown text={"```ts\nconst a = 1;\n```"} />);
    expect(withLang.textContent).toContain("ts");
    expect(withLang.querySelector("button")).not.toBeNull();
    const { container: plain } = render(<Markdown text={"```\n随便几行\n```"} />);
    expect(plain.querySelector("button")).toBeNull();
  });

  // 但**大块**的无语言围栏要挂复制：模型常把一整段「贴到别处就能用」的提示词 /
  // 清单单开一个围栏丢出来（截图里那段 ccweb-wake-test 的指令），那种块唯一
  // 的用途就是被复制走。左边写「文本」，按钮的可访问名跟着换。
  it("大块的无语言围栏也给复制按钮，标签写「文本」", () => {
    const prompt = "请在 /tmp/x 下做一次测试，严格按顺序：\n\n1. 起后台任务\n2. 继续做前台的事\n3. 总结";
    const { container } = render(<Markdown text={"```\n" + prompt + "\n```"} />);
    expect(container.textContent).toContain("文本");
    expect(screen.getByRole("button", { name: "复制文本" })).toBeInTheDocument();
  });

  it("fenceBanner：标了语言一律给，没标的按块大小判", () => {
    // 标了语言：无论多短都给（那是代码，复制是主用途）。
    expect(fenceBanner("ts", "const a = 1;")).toBe(true);
    // 没标语言的两三行示意文字：不给（坑库 styles 那条「空工具条是噪音」）。
    expect(fenceBanner(undefined, "随便几行")).toBe(false);
    expect(fenceBanner(undefined, "一行\n两行")).toBe(false);
    // 三行以上 / 超长单行：给。
    expect(fenceBanner(undefined, "一\n二\n三")).toBe(true);
    expect(fenceBanner(undefined, "x".repeat(120))).toBe(true);
    expect(fenceBanner(undefined, "x".repeat(119))).toBe(false);
    // 空白围栏不占一条带子。
    expect(fenceBanner(undefined, "\n\n\n")).toBe(false);
  });
});

describe("Markdown 正文图片", () => {
  const CWD = "/vol1/@appshare/ClaudeCode";
  const PNG = "data:image/png;base64,iVBORw0KGgo=";

  function withMedia(node: React.ReactNode, open: (image: { src: string; alt: string; rel?: string }) => void = () => {}) {
    return render(
      <MarkdownMediaContext.Provider value={{ cwd: CWD, open }}>{node}</MarkdownMediaContext.Provider>,
    );
  }

  it("相对路径渲染成 /api/fs/raw 的 img", () => {
    const { container } = withMedia(<Markdown text={"![四色](probe/quad.png)"} />);
    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toContain("/api/fs/raw");
    expect(img?.getAttribute("src")).toContain(encodeURIComponent("probe/quad.png"));
    expect(img?.getAttribute("alt")).toBe("四色");
    // 不能把 ! 和链接留成残渣
    expect(container.textContent).toBe("");
  });

  it("工作区内的绝对路径换算成相对路径后请求", () => {
    const { container } = withMedia(<Markdown text={`![](${CWD}/probe/quad.png)`} />);
    const src = container.querySelector("img")?.getAttribute("src") ?? "";
    const path = new URL(src, "http://x").searchParams.get("path");
    // 后端拒绝绝对路径，必须是相对 cwd 的写法
    expect(path).toBe("probe/quad.png");
  });

  it("位图 data URI 直接内联", () => {
    const { container } = withMedia(<Markdown text={`![红](${PNG})`} />);
    expect(container.querySelector("img")?.getAttribute("src")).toBe(PNG);
  });

  it("SVG data URI 不内联，退回字面文本", () => {
    const src = "data:image/svg+xml,%3Csvg%3E%3C/svg%3E";
    const { container } = withMedia(<Markdown text={`![图](${src})`} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe(`![图](${src})`);
  });

  it("远程图片不自动加载，只给链接", () => {
    const { container } = withMedia(<Markdown text={"![x](https://example.com/a.png)"} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://example.com/a.png");
  });

  it("工作区外的绝对路径退回字面文本", () => {
    const { container } = withMedia(<Markdown text={"![x](/etc/passwd)"} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("![x](/etc/passwd)");
  });

  it("没有 provider 时保持旧行为（不渲染 img）", () => {
    const { container } = render(<Markdown text={"![x](probe/quad.png)"} />);
    expect(container.querySelector("img")).toBeNull();
  });

  it("图片加载失败时退回字面语法，不显示破图", () => {
    const { container } = withMedia(<Markdown text={"![x](probe/missing.png)"} />);
    fireEvent.error(container.querySelector("img")!);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("![x](probe/missing.png)");
  });

  it("工作区图片把相对路径一起交给 open（右侧栏要靠它打开）", () => {
    const seen: { src: string; rel?: string }[] = [];
    const { container } = withMedia(<Markdown text={"![四色](probe/quad.png)"} />, (image) => seen.push(image));
    fireEvent.click(container.querySelector("img")!);
    expect(seen[0]?.rel).toBe("probe/quad.png");
  });

  it("内联 data URI 不带 rel：没有可打开的文件", () => {
    const seen: { src: string; rel?: string }[] = [];
    const { container } = withMedia(<Markdown text={`![红](${PNG})`} />, (image) => seen.push(image));
    fireEvent.click(container.querySelector("img")!);
    expect(seen[0]?.rel).toBeUndefined();
  });

  it("点击图片调用 open 传可用的 src", () => {
    const seen: string[] = [];
    const { container } = withMedia(<Markdown text={"![四色](probe/quad.png)"} />, (image) => seen.push(image.src));
    fireEvent.click(container.querySelector("img")!);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("/api/fs/raw");
  });
});

describe("Markdown 正文图片默认折叠", () => {
  const CWD = "/vol1/@appshare/ClaudeCode";
  const PNG = "data:image/png;base64,iVBORw0KGgo=";

  function withMedia(node: React.ReactNode, open: (image: { src: string; alt: string; rel?: string }) => void = () => {}) {
    return render(
      <MarkdownMediaContext.Provider value={{ cwd: CWD, open }}>{node}</MarkdownMediaContext.Provider>,
    );
  }

  it("默认折叠，折叠态不渲染 img（不发起图片请求）", () => {
    const { container } = withMedia(<Markdown text={"![四色](probe/quad.png)"} collapsibleImages />);
    expect(container.querySelector("img")).toBeNull();
    const toggle = screen.getByRole("button", { name: /四色/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    // 未展开时只显示占位文案，不把图片地址塞进 DOM 的 img。
    expect(toggle.textContent).toContain("展开");
  });

  it("点展开才挂 img，收起时再卸载", () => {
    const { container } = withMedia(<Markdown text={"![四色](probe/quad.png)"} collapsibleImages />);
    fireEvent.click(screen.getByRole("button", { name: /四色/ }));
    const img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toContain("/api/fs/raw");
    expect(img.getAttribute("alt")).toBe("四色");
    fireEvent.click(screen.getByRole("button", { name: "收起图片" }));
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("button", { name: /四色/ }).getAttribute("aria-expanded")).toBe("false");
  });

  it("展开后点图片仍走放大查看，并带上工作区相对路径", () => {
    const seen: { src: string; rel?: string }[] = [];
    const { container } = withMedia(
      <Markdown text={"![四色](probe/quad.png)"} collapsibleImages />,
      (image) => seen.push(image),
    );
    fireEvent.click(screen.getByRole("button", { name: /四色/ }));
    fireEvent.click(container.querySelector("img")!);
    expect(seen[0]?.rel).toBe("probe/quad.png");
  });

  it("位图 data URI 折叠态同样不挂 img", () => {
    const { container } = withMedia(<Markdown text={`![红](${PNG})`} collapsibleImages />);
    expect(container.querySelector("img")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /红/ }));
    expect(container.querySelector("img")?.getAttribute("src")).toBe(PNG);
  });

  it("展开后发现图片损坏，仍退回字面语法", () => {
    const { container } = withMedia(<Markdown text={"![x](probe/missing.png)"} collapsibleImages />);
    fireEvent.click(screen.getByRole("button", { name: /x/ }));
    fireEvent.error(container.querySelector("img")!);
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("![x](probe/missing.png)");
  });

  it("未开启 collapsibleImages 时保持直接渲染 img", () => {
    const { container } = withMedia(<Markdown text={"![四色](probe/quad.png)"} />);
    expect(container.querySelector("img")).not.toBeNull();
  });
});


describe("Markdown 文件引用", () => {
  const CWD = "/data/ws";

  beforeEach(() => {
    statProbe.mockReset();
    statProbe.mockImplementation(async () => ({ dir: false }));
    resetFileRefCache();
  });

  function withFiles(
    node: React.ReactNode,
    { openFile = vi.fn(), scope = new Set<string>() }: { openFile?: (path: string) => void; scope?: ReadonlySet<string> } = {},
  ) {
    const view = render(
      <MarkdownMediaContext.Provider value={{ cwd: CWD, open: () => {}, openFile }}>
        <MarkdownFileScopeContext.Provider value={scope}>{node}</MarkdownFileScopeContext.Provider>
      </MarkdownMediaContext.Provider>,
    );
    return { ...view, openFile };
  }

  it("行内代码里的本轮文档产物经 stat 确认后变成按钮，点击打开右侧栏预览", async () => {
    const scope = new Set(["docs/guide.md"]);
    const { openFile } = withFiles(<Markdown text={"改的是 `docs/guide.md`，另有 `plain` 代码"} fileLinks />, { scope });
    expect(statProbe).toHaveBeenCalledWith(
      `/api/fs/stat?cwd=${encodeURIComponent(CWD)}&path=${encodeURIComponent("docs/guide.md")}`,
    );
    const button = await screen.findByRole("button", { name: "在右侧栏预览 docs/guide.md" });
    // 静止态就与普通行内代码区分开（品牌色 + 暖底 + 虚线底边），不只靠 hover。
    expect(button.className).toContain("text-brand");
    expect(button.className).toContain("bg-brand-soft");
    expect(button.className).toContain("border-dashed");
    // 文件引用带按扩展名着色的文件图标（普通行内代码没有）。
    expect(button.querySelector("svg")).not.toBeNull();
    expect(screen.getByText("plain").querySelector("svg")).toBeNull();
    expect(screen.getByText("plain").className).not.toContain("text-brand");
    fireEvent.click(button);
    expect(openFile).toHaveBeenCalledWith("docs/guide.md");
  });

  it("工作区绝对路径归一化成相对路径再打开", async () => {
    const scope = new Set(["docs/guide.md"]);
    const { openFile } = withFiles(<Markdown text={`看 \`${CWD}/docs/guide.md\``} fileLinks />, { scope });
    const button = await screen.findByRole("button", { name: "在右侧栏预览 docs/guide.md" });
    fireEvent.click(button);
    expect(openFile).toHaveBeenCalledWith("docs/guide.md");
  });

  it("带行号后缀的行内代码仍可点，打开的是文件本身", async () => {
    const scope = new Set(["docs/guide.md"]);
    const { openFile } = withFiles(<Markdown text={"看 `docs/guide.md:42`"} fileLinks />, { scope });
    const button = await screen.findByRole("button", { name: "在右侧栏预览 docs/guide.md" });
    expect(button.textContent).toBe("docs/guide.md:42");
    fireEvent.click(button);
    expect(openFile).toHaveBeenCalledWith("docs/guide.md");
  });

  it("裸文件名按本轮产物里唯一 basename 命中；同名多个保持普通代码", async () => {
    withFiles(<Markdown text={"看 `guide.md`"} fileLinks />, { scope: new Set(["docs/guide.md"]) });
    const button = await screen.findByRole("button", { name: "在右侧栏预览 docs/guide.md" });
    expect(button.textContent).toBe("guide.md");
    expect(statProbe).toHaveBeenCalledWith(
      `/api/fs/stat?cwd=${encodeURIComponent(CWD)}&path=${encodeURIComponent("docs/guide.md")}`,
    );
    cleanup();
    resetFileRefCache();
    statProbe.mockClear();
    withFiles(<Markdown text={"看 `a.md`"} fileLinks />, { scope: new Set(["docs/a.md", "other/a.md"]) });
    expect(statProbe).not.toHaveBeenCalled();
    expect(screen.getByText("a.md").tagName).toBe("CODE");
  });

  it("代码文件即使在本轮改动里也不自动识别", () => {
    withFiles(<Markdown text={"改了 `src/a.ts`"} fileLinks />, { scope: new Set(["src/a.ts"]) });
    expect(statProbe).not.toHaveBeenCalled();
    expect(screen.getByText("src/a.ts").tagName).toBe("CODE");
  });

  it("不在本轮产物里的文件、stat 不存在或目录时保持普通行内代码", async () => {
    statProbe.mockImplementation(async (url: string) =>
      url.includes("missing") ? Promise.reject(new Error("404")) : { dir: true },
    );
    withFiles(
      <Markdown text={"`docs/other.md` `docs/missing.md` 和 `docs/dir.md`"} fileLinks />,
      { scope: new Set(["docs/missing.md", "docs/dir.md"]) },
    );
    await waitFor(() => expect(statProbe).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: /在右侧栏预览/ })).toBeNull();
    expect(screen.getByText("docs/other.md").tagName).toBe("CODE");
    expect(screen.getByText("docs/missing.md").tagName).toBe("CODE");
    expect(screen.getByText("docs/dir.md").tagName).toBe("CODE");
  });

  it("未开启 fileLinks / 没有 openFile / 没有本轮 scope 时保持纯文本且不发 stat", () => {
    const scope = new Set(["docs/guide.md"]);
    withFiles(<Markdown text={"看 `docs/guide.md`"} />, { scope });
    expect(statProbe).not.toHaveBeenCalled();
    expect(screen.getByText("docs/guide.md").tagName).toBe("CODE");

    render(<Markdown text={"看 `docs/guide.md`"} fileLinks />);
    expect(statProbe).not.toHaveBeenCalled();

    withFiles(<Markdown text={"看 `docs/guide.md`"} fileLinks />);
    expect(statProbe).not.toHaveBeenCalled();
  });

  it("工作区外的路径与代码片段不会发 stat", () => {
    withFiles(
      <Markdown text={"`/etc/passwd` `useState` `go test ./...`"} fileLinks />,
      { scope: new Set(["docs/guide.md"]) },
    );
    expect(statProbe).not.toHaveBeenCalled();
  });

  it("指向工作区文件的相对 Markdown 链接点击打开右侧栏预览，而不是浏览器导航", async () => {
    const { openFile } = withFiles(<Markdown text={"[入口](docs/guide.md)"} fileLinks />);
    await waitFor(() =>
      expect(screen.getByText("入口").closest("a")!.getAttribute("title")).toBe("在右侧栏预览 docs/guide.md"),
    );
    const event = fireEvent.click(screen.getByText("入口").closest("a")!);
    expect(event).toBe(false); // defaultPrevented
    expect(openFile).toHaveBeenCalledWith("docs/guide.md");
  });

  it("外部链接仍走普通链接，带平台图标，不发给 openFile", async () => {
    const open = vi.fn(() => true);
    const openFile = vi.fn();
    render(
      <MarkdownMediaContext.Provider value={{ cwd: CWD, open: () => {}, openFile }}>
        <MarkdownLinkContext.Provider value={open}>
          <Markdown text={"[项目](https://github.com/acme/repo)"} fileLinks />
        </MarkdownLinkContext.Provider>
      </MarkdownMediaContext.Provider>,
    );
    const link = screen.getByText("项目").closest("a")!;
    expect(link.querySelector('svg[data-platform="github"]')).not.toBeNull();
    fireEvent.click(link);
    expect(open).toHaveBeenCalledWith("https://github.com/acme/repo");
    expect(openFile).not.toHaveBeenCalled();
  });
});
