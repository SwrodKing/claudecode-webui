import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LINK_OPEN, linkOpen, opensInBrowserTab, parseLinkOpen, resetLinkOpenCache, setLinkOpen } from "./linkOpen";

// 对话里链接的去处：默认走右侧栏的浏览器标签，关掉退回浏览器新标签页
// （这条功能之前的行为）。只存本机，localStorage 是不可信输入。

describe("parseLinkOpen", () => {
  it("认不出的值折回默认档（默认在侧栏标签里打开）", () => {
    expect(parseLinkOpen(null)).toBe(DEFAULT_LINK_OPEN);
    expect(parseLinkOpen("")).toBe(DEFAULT_LINK_OPEN);
    expect(parseLinkOpen("system")).toBe(DEFAULT_LINK_OPEN);
    expect(parseLinkOpen("TAB")).toBe(DEFAULT_LINK_OPEN);
    expect(DEFAULT_LINK_OPEN).toBe("tab");
  });

  it("两档原样通过", () => {
    expect(parseLinkOpen("tab")).toBe("tab");
    expect(parseLinkOpen("browser")).toBe("browser");
  });
});

describe("opensInBrowserTab", () => {
  it("只有 tab 档才交给侧栏的浏览器标签", () => {
    expect(opensInBrowserTab("tab")).toBe(true);
    expect(opensInBrowserTab("browser")).toBe(false);
  });
});

describe("读写本机偏好", () => {
  beforeEach(() => {
    localStorage.clear();
    resetLinkOpenCache();
  });

  it("默认开；写进去之后读得回来", () => {
    expect(linkOpen()).toBe("tab");
    setLinkOpen("browser");
    expect(localStorage.getItem("ccweb2-link-open")).toBe("browser");
    expect(linkOpen()).toBe("browser");
    setLinkOpen("tab");
    expect(linkOpen()).toBe("tab");
  });

  it("盘上被手改成一个不认识的值时回到默认档", () => {
    localStorage.setItem("ccweb2-link-open", "whatever");
    resetLinkOpenCache();
    expect(linkOpen()).toBe("tab");
  });

  it("写不进去（隐私模式）也不抛，当前会话仍按新值生效", () => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      throw new Error("quota");
    };
    try {
      setLinkOpen("browser");
      expect(linkOpen()).toBe("browser");
    } finally {
      Storage.prototype.setItem = original;
    }
  });
});
