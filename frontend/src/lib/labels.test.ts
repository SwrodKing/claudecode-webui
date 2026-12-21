import { describe, expect, it } from "vitest";
import {
  baseName,
  clockTime,
  conversationStatusLabel,
  conversationTitle,
  permissionLabel,
  relativeTime,
  sessionTitle,
  stateLabel,
  commandDescription,
  commandLabel,
} from "./labels";
import type { Item } from "./model";

describe("labels", () => {
  it("baseName 取路径末段", () => {
    expect(baseName("/a/b/c")).toBe("c");
    expect(baseName("/")).toBe("/");
  });

  it("sessionTitle 用第一条用户消息", () => {
    const items: Item[] = [
      { id: "1", seq: 0, ts: 0, kind: "assistant", text: "hi", streaming: false },
      { id: "2", seq: 1, ts: 0, kind: "user", text: "  帮我修一下构建  " },
    ];
    expect(sessionTitle("/data/proj", items)).toBe("帮我修一下构建");
  });

  it("sessionTitle 没有消息时用目录名", () => {
    expect(sessionTitle("/data/proj", [])).toBe("proj");
  });

  it("conversationTitle 优先自定义标题，其次首条消息，最后新对话", () => {
    expect(conversationTitle("自定义", [])).toBe("自定义");
    expect(conversationTitle("", [{ id: "1", seq: 0, ts: 0, kind: "user", text: "问题" }])).toBe("问题");
    expect(conversationTitle("", [])).toBe("新对话");
  });

  /**
   * 只发了图片 / PDF 的对话：转录里没有可命名的正文（后端 `summarize` 不再拿 id
   * 兜底），但它确实发过消息。按「新对话」显示会让用户以为这条没发出去，
   * 而且它和真正的空对话（可以复用、可以删掉）是两回事。
   */
  it("有消息但没有可命名的正文时显示「未命名」，不是「新对话」", () => {
    const imageOnly: Item[] = [
      { id: "1", seq: 0, ts: 0, kind: "user", text: "", images: [{ name: "shot.png", mediaType: "image/png", data: "AA" }] },
      { id: "2", seq: 1, ts: 1, kind: "assistant", text: "这张图没有任何内容", streaming: false },
    ];
    expect(conversationTitle("", imageOnly, "zh", 2)).toBe("未命名");
    expect(conversationTitle("", imageOnly, "en", 2)).toBe("Untitled");
    // 一条消息都没有的才是「新对话」。
    expect(conversationTitle("", [], "zh", 0)).toBe("新对话");
    // 有文字就还是用文字，与 messages 无关。
    expect(conversationTitle("", "看看这张图", "zh", 2)).toBe("看看这张图");
  });

  /**
   * 用户手改的名字永远优先——哪怕它长得像 id（旧版本会把 id 写成标题，
   * 那种脏数据由后端在打开时清掉，前端不猜）。
   */
  it("自定义标题优先于「未命名」", () => {
    expect(conversationTitle("我的标题", [], "zh", 5)).toBe("我的标题");
  });

  it("relativeTime 覆盖分钟/小时/天", () => {
    const now = Date.parse("2026-01-02T00:00:00Z");
    expect(relativeTime("2026-01-01T23:59:30Z", now)).toBe("刚刚");
    expect(relativeTime("2026-01-01T23:30:00Z", now)).toBe("30 分钟前");
    expect(relativeTime("2026-01-01T21:00:00Z", now)).toBe("3 小时前");
    expect(relativeTime("2025-12-31T00:00:00Z", now)).toBe("2 天前");
  });

  it("conversationStatusLabel 覆盖五种会话状态", () => {
    expect(conversationStatusLabel("approval")).toBe("待审批");
    expect(conversationStatusLabel("ongoing")).toBe("运行中");
    expect(conversationStatusLabel("done")).toBe("已完成");
    expect(conversationStatusLabel("active")).toBe("空闲");
    expect(conversationStatusLabel("off")).toBe("未运行");
  });

  it("permissionLabel 映射已知模式", () => {
    // 空值 = 没显式指定，显示成默认模式（曾经是单独的「标准模式」，和默认模式重复）。
    expect(permissionLabel("")).toBe("默认模式");
    expect(permissionLabel(undefined)).toBe("默认模式");
    expect(permissionLabel("")).toBe(permissionLabel("default"));
    expect(permissionLabel("acceptEdits")).toBe("接受编辑");
    expect(permissionLabel("auto")).toBe("自动审查");
    expect(permissionLabel("auto", "en")).toBe("Auto review");
    expect(permissionLabel("custom")).toBe("custom");
  });

  // 这一档有两个名字，取决于有没有沙箱：有沙箱时它按字面兑现「完全权限」（跳出
  // 沙箱），没有沙箱时它给的只是「不再过审批」——叫「完全权限」会夸大它。
  it("bypassPermissions 的名字跟着沙箱走", () => {
    expect(permissionLabel("bypassPermissions", "zh", true)).toBe("完全权限");
    expect(permissionLabel("bypassPermissions", "zh", false)).toBe("跳过权限");
    expect(permissionLabel("bypassPermissions", "en", true)).toBe("Full access");
    expect(permissionLabel("bypassPermissions", "en", false)).toBe("Bypass permissions");
    // 不传按「有沙箱」算：绝大多数机器上是这一档，漏传时显示的也是既有的那个名字。
    expect(permissionLabel("bypassPermissions")).toBe("完全权限");
  });
});

describe("labels (en)", () => {
  it("英文模式下时间与权限标签", () => {
    const now = Date.parse("2026-01-02T00:00:00Z");
    expect(relativeTime("2026-01-01T23:30:00Z", now, "en")).toBe("30 min ago");
    expect(permissionLabel("acceptEdits", "en")).toBe("Accept edits");
    expect(stateLabel("busy", "en")).toBe("Running");
    expect(sessionTitle("/data/proj", [], "en")).toBe("proj");
  });
});

describe("commandDescription", () => {
  it("常用命令给中文短说明", () => {
    expect(commandDescription("compact", "Compact the conversation", "zh")).toBe("压缩对话上下文");
    expect(commandDescription("model", undefined, "zh")).toBe("切换本会话模型");
  });

  it("CLI 自带的 skill 也有中文说明", () => {
    const en = "Skill — Review the changed code for cleanup opportunities and apply the fixes.";
    expect(commandDescription("simplify", en, "zh")).toBe("精简改动过的代码");
    expect(commandDescription("fewer-permission-prompts", en, "zh")).toBe("生成权限白名单，少弹审批");
    expect(commandDescription("verify", en, "zh")).toBe("跑起来确认改动生效");
  });

  it("2.1.329 里出现、以前漏收录的命令都有中文", () => {
    // 清单取自 `claude` 二进制里 `{type:"local",name:"…"}` 的定义（2.1.329 共 99 条），
    // 这里抽查几条曾经的漏网之鱼：`/` 菜单列全量之后它们都会露出来。
    expect(commandDescription("update-config", "Use this skill to configure…", "zh")).toBe(
      "修改设置：钩子、权限、环境变量",
    );
    expect(commandDescription("commit", "Create a git commit", "zh")).toBe("提交当前改动");
    expect(commandDescription("theme", "Change the theme", "zh")).toBe("切换主题");
    expect(commandDescription("remote-control", "Control this session…", "zh")).toBe("从手机或网页控制本会话");
    expect(commandDescription("tui", "Set the terminal UI renderer", "zh")).toBe("选择终端界面渲染方式");
  });

  it("没收录的命令回落 CLI 描述；英文环境直接用原文", () => {
    // 用户自己写的 skill / MCP 命令不可能有中文，只能回落原文。
    expect(commandDescription("my-own-skill", "Does my thing", "zh")).toBe("Does my thing");
    expect(commandDescription("my-own-skill", undefined, "zh")).toBe("");
    expect(commandDescription("compact", "Compact the conversation", "en")).toBe("Compact the conversation");
    expect(commandDescription("simplify", "Skill — tidy up", "en")).toBe("Skill — tidy up");
  });
});

// 时刻文案的约定都钉在这里。都用**本地时区**构造时间戳，测试机器在哪个时区都成立。
describe("labels.clockTime", () => {
  const at = (h: number, m: number) => new Date(2026, 0, 2, h, m, 0).getTime();
  // 「当天」由 now 显式给出，别依赖跑测试的那一天。
  const sameDay = new Date(2026, 0, 2, 23, 0, 0).getTime();

  it("中英文都是 24 小时制", () => {
    // 英文界面默认是 12 小时制：漏了 `hour12: false` 这里会得到「02:23 PM」，
    // 同一个界面上中文写 14:23、英文写 02:23 PM，两种时间语言并存。
    expect(clockTime(at(14, 23), "zh", sameDay)).toBe("14:23");
    expect(clockTime(at(14, 23), "en", sameDay)).toBe("14:23");
  });

  it("午夜是 00:00，不是 24:00", () => {
    // `hourCycle: "h24"` 会把午夜渲染成 24:xx（不是合法时刻），`hour12: false` 才是 00:xx。
    expect(clockTime(at(0, 5), "zh", sameDay)).toBe("00:05");
    expect(clockTime(at(0, 5), "en", sameDay)).toBe("00:05");
  });

  it("个位数小时补零（宽度不抖）", () => {
    expect(clockTime(at(9, 5), "zh", sameDay)).toBe("09:05");
  });

  // 当天的消息只写时分：一眼就是刚发的，再挂一段日期只是噪音。
  it("当天只写时分", () => {
    expect(clockTime(at(14, 23), "zh", new Date(2026, 0, 2, 0, 1).getTime())).toBe("14:23");
    expect(clockTime(at(14, 23), "en", new Date(2026, 0, 2, 23, 59).getTime())).toBe("14:23");
  });

  // 历史对话里隔夜/隔年的消息只写「14:23」会读成今天发的，所以要带日期。
  it("不是当天就补月日（英文用缩写）", () => {
    const now = new Date(2026, 0, 5, 9, 0).getTime();
    expect(clockTime(at(14, 23), "zh", now)).toBe("1月2日 14:23");
    expect(clockTime(at(14, 23), "en", now)).toBe("Jan 2 14:23");
  });

  // 只有不是当年才补年份：同一年的消息再加年份是多余的。
  it("不是当年才补年份", () => {
    const now = new Date(2027, 2, 1, 9, 0).getTime();
    expect(clockTime(at(14, 23), "zh", now)).toBe("2026年1月2日 14:23");
    expect(clockTime(at(14, 23), "en", now)).toBe("Jan 2, 2026 14:23");
  });

  // 时区跟随浏览器：后端给的是绝对时刻（转录里的 RFC3339 带偏移，`Date.parse`
  // 在那一步就把偏移消化掉了），同一个时间戳在哪个时区打开就显示那边的钟点。
  // 断言用本地的 `getHours/getMinutes` 算期望值——这么写不依赖跑测试的机器在哪个时区。
  it("按浏览器时区渲染同一个绝对时刻", () => {
    const ts = Date.parse("2026-01-02T06:23:45Z");
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, "0");
    // 用这个时刻自己当「现在」，就落在当天，只剩时分。
    expect(clockTime(ts, "zh", ts)).toBe(`${pad(d.getHours())}:${pad(d.getMinutes())}`);
  });

  it("无效值给空串，不画出一个 NaN:NaN", () => {
    expect(clockTime(NaN, "zh", sameDay)).toBe("");
    expect(clockTime(Infinity, "zh", sameDay)).toBe("");
  });
});

describe("commandLabel（菜单行首的中文短名）", () => {
  it("白名单那三条给短名，中文界面才有", () => {
    expect(commandLabel("compact", "zh")).toBe("压缩");
    expect(commandLabel("context", "zh")).toBe("上下文");
    expect(commandLabel("usage", "zh")).toBe("用量");
    // 英文界面返回空：`/compact` 本身就是英文，再配一个 Compact 是同词重复。
    expect(commandLabel("compact", "en")).toBe("");
  });

  it("技能与未收录的指令一律空串（不画半截中文）", () => {
    // 名字来自磁盘、随时装删，没有能覆盖它们的短名表——硬编映射必然过期。
    expect(commandLabel("vue-best-practices", "zh")).toBe("");
    expect(commandLabel("model", "zh")).toBe("");
  });
});
