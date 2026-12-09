import { afterEach, describe, expect, it } from "vitest";
import { canFrameUrl, isSameOriginAsApp, normalizeBrowserUrl } from "./browserUrl";

// 对话里的链接是**模型输出**：它可以是 `javascript:`、可以是相对路径、也可以
// 是一条纯文本 URL。归一化是「把字符串交给 iframe 之前」唯一的一道门。

describe("normalizeBrowserUrl", () => {
  it("http(s) 原样通过并归一化成绝对地址", () => {
    expect(normalizeBrowserUrl("https://news.qq.com/rain/a/1")).toBe("https://news.qq.com/rain/a/1");
    expect(normalizeBrowserUrl("http://192.168.1.5:8080/x")).toBe("http://192.168.1.5:8080/x");
    // 两头的空白是复制粘贴带来的，不该让地址变成非法。
    expect(normalizeBrowserUrl("  https://example.com/a?b=1  ")).toBe("https://example.com/a?b=1");
  });

  it("没写协议的域名补 https", () => {
    expect(normalizeBrowserUrl("example.com")).toBe("https://example.com/");
    expect(normalizeBrowserUrl("news.qq.com/rain/a/1")).toBe("https://news.qq.com/rain/a/1");
    expect(normalizeBrowserUrl("www.example.com:8443/a")).toBe("https://www.example.com:8443/a");
  });

  // IP 与单标签主机名几乎一定是局域网设备 / 开发服务器，没有证书。补 https 的结果
  // 是「明明开着的服务打不开」，而错误页上看不出是协议猜错了。
  it("没写协议的 IP / 本机 / 单标签主机名补 http", () => {
    expect(normalizeBrowserUrl("192.168.1.5")).toBe("http://192.168.1.5/");
    expect(normalizeBrowserUrl("192.168.1.5:8080")).toBe("http://192.168.1.5:8080/");
    expect(normalizeBrowserUrl("10.0.0.1/x?y=1")).toBe("http://10.0.0.1/x?y=1");
    expect(normalizeBrowserUrl("127.0.0.1:3000")).toBe("http://127.0.0.1:3000/");
    expect(normalizeBrowserUrl("localhost:3000")).toBe("http://localhost:3000/");
    expect(normalizeBrowserUrl("localhost")).toBe("http://localhost/");
    // 单标签主机名（NAS 上很常见）：`nas:5000`。
    expect(normalizeBrowserUrl("nas:5000")).toBe("http://nas:5000/");
    expect(normalizeBrowserUrl("[::1]:8080")).toBe("http://[::1]:8080/");
  });

  // 显式协议一律照用，不被上面那条默认值覆盖。
  it("显式 http / https 不被改写", () => {
    expect(normalizeBrowserUrl("http://example.com/")).toBe("http://example.com/");
    expect(normalizeBrowserUrl("https://192.168.1.5:8080/")).toBe("https://192.168.1.5:8080/");
  });

  it("危险协议与相对路径一律拒绝", () => {
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "about:blank",
      "chrome://settings",
      "./a.md",
      "/api/fs/raw?cwd=/w",
      "#anchor",
      "mailto:a@b.c",
      "",
      "   ",
    ]) {
      expect(normalizeBrowserUrl(bad), bad).toBeNull();
    }
  });

  it("空主机名拒绝", () => {
    // `https://` 单独一个协议头：解析就失败。
    expect(normalizeBrowserUrl("https://")).toBeNull();
    // `https:///path` 会被 `new URL` 归一化成 `https://path/`——它确实是一个地址，
    // 照它自己那句话去解析就好，这里不额外改造。
    expect(normalizeBrowserUrl("https:///path")).toBe("https://path/");
  });
});

// iframe 必须带 `allow-same-origin` 才跑得起来（不带时 localStorage 直接
// SecurityError，Next.js 那类站点整页崩成「Application error」）。而同源 +
// `allow-scripts` 是 sandbox 的已知逃逸口，所以**本应用自身的地址不能进 iframe**。
describe("isSameOriginAsApp / canFrameUrl", () => {
  const origin = window.location.origin;

  afterEach(() => {
    // 每个用例自己会改 location；这里只兜底说明用的是什么源。
    expect(window.location.origin).toBe(origin);
  });

  it("本应用自身的地址认作同源", () => {
    expect(isSameOriginAsApp(`${origin}/`)).toBe(true);
    expect(isSameOriginAsApp(`${origin}/app/ClaudeCode/`)).toBe(true);
    // 端口不同就是另一个源：同一台 NAS 上别的服务可以内嵌。
    expect(isSameOriginAsApp("https://example.com:8443/")).toBe(false);
  });

  it("canFrameUrl：http(s) 且不是本应用自身", () => {
    expect(canFrameUrl("https://example.com")).toBe(true);
    expect(canFrameUrl(`${origin}/`)).toBe(false);
    expect(canFrameUrl("javascript:alert(1)")).toBe(false);
    expect(canFrameUrl("./a.md")).toBe(false);
  });
});
