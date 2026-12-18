import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BotPage } from "./BotPage";
import { useBotsStore } from "../../store/useBotsStore";
import { useAppStore } from "../../store/useAppStore";
import type { BotsPayload } from "../../transport/types";

vi.mock("../../lib/runtime", () => ({
  apiFetch: vi.fn(),
  apiUrl: (p: string) => p,
  runtimeBase: () => "",
}));

import { apiFetch } from "../../lib/runtime";

const EMPTY: BotsPayload = { bots: [], platforms: ["dingtalk", "qq"] };

beforeEach(() => {
  vi.mocked(apiFetch).mockReset();
  useBotsStore.setState({ data: EMPTY, error: null, busy: false });
  useAppStore.setState({
    conversations: [],
    workspaces: [{ path: "/w/demo", name: "demo", last_used: "", exists: true }],
    currentWorkspace: "/w/demo",
    activeId: null,
  });
});

describe("BOT 页", () => {
  it("没有机器人时给出空态与添加入口", async () => {
    vi.mocked(apiFetch).mockResolvedValue(EMPTY);
    render(<BotPage onClose={() => {}} />);
    expect(await screen.findByText(/还没有机器人/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "添加" })).toBeInTheDocument();
  });

  it("列出机器人：显示平台、状态、默认设置与脱敏后的密钥，不显示明文", async () => {
    const payload: BotsPayload = {
      platforms: ["dingtalk", "qq"],
      bots: [
        {
          id: "b1",
          platform: "dingtalk",
          label: "运维群",
          app_id: "ding-app",
          secret_set: true,
          secret_mask: "super••••••••alue",
          enabled: true,
          state: "online",
          defaults: { workspace: "/w/demo", permission_mode: "readOnly", model: "m1", effort: "high" },
          bindings: [],
        },
      ],
    };
    vi.mocked(apiFetch).mockResolvedValue(payload);
    render(<BotPage onClose={() => {}} />);
    expect(await screen.findByText("运维群")).toBeInTheDocument();
    expect(screen.getByText("已连接")).toBeInTheDocument();
    expect(screen.getByText("ding-app")).toBeInTheDocument();
    // 默认设置要露出来（IM 那边来消息就按它起对话）。
    expect(screen.getByText(/demo/)).toBeInTheDocument();
    expect(screen.getByText(/仅查看/)).toBeInTheDocument();
    expect(screen.getByText(/m1/)).toBeInTheDocument();
    expect(screen.queryByText(/TOP-SECRET/)).toBeNull();
  });

  it("没配默认工作区时给出黄条提示", async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      platforms: ["qq"],
      bots: [
        {
          id: "b1", platform: "qq", label: "QQ", app_id: "app", secret_set: true, enabled: true,
          state: "online", defaults: {}, bindings: [],
        },
      ],
    } satisfies BotsPayload);
    render(<BotPage onClose={() => {}} />);
    expect(await screen.findByText(/还没选默认工作区/)).toBeInTheDocument();
  });

  it("添加机器人：表单里有默认工作区 / 权限 / 模型，提交时一起带上", async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots" && init?.method === "POST") {
        return { id: "new", platform: "qq", label: "QQ", app_id: "app", secret_set: true, enabled: true, state: "offline", defaults: {}, bindings: [] };
      }
      if (path === "/api/bots") return EMPTY;
      return {};
    });
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "添加" }));

    const dialog = await screen.findByRole("dialog", { name: "添加机器人" });
    // 平台下拉切到 QQ（默认是 platforms[0] = 钉钉）。
    fireEvent.click(within(dialog).getByRole("button", { name: "平台" }));
    fireEvent.click(await screen.findByRole("option", { name: "QQ" }));
    fireEvent.change(within(dialog).getByPlaceholderText("运维群机器人"), { target: { value: "QQ 机器人" } });
    fireEvent.change(within(dialog).getByPlaceholderText("102xxxxxx"), { target: { value: "app-123" } });
    fireEvent.change(within(dialog).getByLabelText(/AppSecret|clientSecret/), { target: { value: "TOP-SECRET" } });
    // 默认权限选「仅查看」。
    fireEvent.click(within(dialog).getByRole("button", { name: "默认权限" }));
    fireEvent.click(await screen.findByRole("option", { name: "仅查看" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));

    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith(
        "/api/bots",
        expect.objectContaining({
          method: "POST",
          body: expect.stringContaining("TOP-SECRET"),
        }),
      ),
    );
    const body = String(vi.mocked(apiFetch).mock.calls.find(([p, i]) => p === "/api/bots" && i?.method === "POST")?.[1]?.body);
    const parsed = JSON.parse(body);
    // 默认工作区预填当前工作区，权限跟着表单走。
    expect(parsed.defaults).toMatchObject({ workspace: "/w/demo", permission_mode: "readOnly" });
  });

  it("机器人列表与已接入的聊天分页签显示：默认停在机器人，切换后只显示当前页签", async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      platforms: ["qq"],
      bots: [
        {
          id: "b1", platform: "qq", label: "QQ", app_id: "app", secret_set: true, enabled: true,
          state: "online",
          defaults: { workspace: "/w/demo" },
          bindings: [
            { id: "bind-1", bot_id: "b1", chat_id: "g-openid", kind: "group", title: "运维群", created_at: "" },
          ],
        },
      ],
    } satisfies BotsPayload);
    render(<BotPage onClose={() => {}} />);
    const botsTab = await screen.findByRole("tab", { name: /^机器人/ });
    const chatsTab = screen.getByRole("tab", { name: /^已接入的聊天/ });
    expect(botsTab).toHaveAttribute("aria-selected", "true");
    expect(chatsTab).toHaveAttribute("aria-selected", "false");
    // 两个页签各自带条数。
    expect(botsTab.textContent).toContain("1");
    expect(chatsTab.textContent).toContain("1");
    // 默认页签只有机器人列表，已接入聊天的行不在 DOM 里（反之亦然）。
    expect(document.querySelector('[data-bot="b1"]')).not.toBeNull();
    expect(document.querySelector('[data-bind="bind-1"]')).toBeNull();

    fireEvent.click(chatsTab);
    expect(chatsTab).toHaveAttribute("aria-selected", "true");
    expect(document.querySelector('[data-bot="b1"]')).toBeNull();
    expect(document.querySelector('[data-bind="bind-1"]')).not.toBeNull();
    expect(screen.getByText("运维群")).toBeInTheDocument();

    fireEvent.click(botsTab);
    expect(document.querySelector('[data-bot="b1"]')).not.toBeNull();
    expect(document.querySelector('[data-bind="bind-1"]')).toBeNull();
  });

  it("已接入的聊天：显示聊天名、工作区与对话状态，聊天 id 打码", async () => {
    const chatID = "F1920F1D2070E03A570824C121669A17";
    vi.mocked(apiFetch).mockResolvedValue({
      platforms: ["dingtalk", "qq"],
      bots: [
        {
          id: "b1", platform: "qq", label: "QQ", app_id: "app", secret_set: true, enabled: true,
          state: "online",
          defaults: { workspace: "/w/demo" },
          bindings: [
            { id: "bind-1", bot_id: "b1", chat_id: chatID, kind: "group", title: "运维群", created_at: "" },
          ],
        },
      ],
    } satisfies BotsPayload);
    render(<BotPage onClose={() => {}} />);
    // 机器人列表与已接入的聊天分页签：聊天在第二个页签里。
    fireEvent.click(await screen.findByRole("tab", { name: /已接入的聊天/ }));
    expect(screen.getByRole("tab", { name: /已接入的聊天/ })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("运维群")).toBeInTheDocument();
    // 「默认工作区」既是这张聊天的来源标记，也出现在卡片那一行，所以用 getAllByText。
    expect(screen.getAllByText(/默认工作区/).length).toBeGreaterThan(0);
    expect(screen.getByText(/第一条消息时自动新建/)).toBeInTheDocument();
    // **整串聊天 id 不该出现在界面上**：它是能拿去平台后台定位真实群的凭据。
    expect(screen.queryByText(chatID)).toBeNull();
    expect(screen.getByText("F1920F••••••9A17")).toBeInTheDocument();
    // 每一行要标出平台：机器人可以重名，聊天 id 又读不出来历，不标就分不清哪条是 QQ。
    expect(within(document.querySelector('[data-bind="bind-1"]') as HTMLElement).getByText("QQ")).toBeInTheDocument();

    // 打码旁边的小眼睛：点开看明文（排障时要拿整串去平台后台核对是哪个群），
    // 再点一次收回去。
    const eye = screen.getByRole("button", { name: "显示聊天 id" });
    fireEvent.click(eye);
    expect(screen.getByText(chatID)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "隐藏聊天 id" }));
    expect(screen.queryByText(chatID)).toBeNull();
    expect(screen.getByText("F1920F••••••9A17")).toBeInTheDocument();
  });

  it("模型跟随全局默认时，推理等级也能设（不再整行消失）", async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      platforms: ["qq"],
      bots: [
        {
          id: "b1", platform: "qq", label: "QQ", app_id: "app", secret_set: true, enabled: true,
          state: "online", defaults: { workspace: "/w/demo" }, bindings: [],
        },
      ],
    } satisfies BotsPayload);
    // 全局选中的模型声明了推理档位：机器人没单独选模型时，档位要按它给。
    useAppStore.setState({
      settings: {
        providers: [
          {
            id: "p1", name: "P1", base_url: "", api_key_set: true, api_key_masked: "",
            models_path: "", models: ["m1"],
            model_meta: { m1: { reasoning_efforts: ["low", "high"] } },
          },
        ],
        selected: { provider: "p1", model: "m1", effort: "high" },
      },
    } as never);

    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑机器人" });
    const effort = within(dialog).getByRole("button", { name: "推理等级" });
    // 空值那一项要说清「跟随全局」，并带上全局现在是什么档。
    fireEvent.click(effort);
    expect(await screen.findByRole("option", { name: "跟随设置里的默认（High）" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Low" })).toBeInTheDocument();
  });

  it("给某个聊天换工作区走 POST /api/bots/bind", async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots/bind" && init?.method === "POST") return { id: "bind-1" };
      if (path === "/api/bots") {
        return {
          platforms: ["qq"],
          bots: [
            {
              id: "b1", platform: "qq", label: "QQ", app_id: "app", secret_set: true, enabled: true,
              state: "online",
              defaults: { workspace: "/w/demo" },
              bindings: [
                { id: "bind-1", bot_id: "b1", chat_id: "g-openid", kind: "group", title: "运维群", created_at: "" },
              ],
            },
          ],
        } satisfies BotsPayload;
      }
      return {};
    });
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("tab", { name: /已接入的聊天/ }));
    fireEvent.click(await screen.findByRole("button", { name: "改工作区" }));

    const dialog = await screen.findByRole("dialog", { name: "聊天的工作区" });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));

    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith(
        "/api/bots/bind",
        expect.objectContaining({ method: "POST", body: expect.stringContaining("g-openid") }),
      ),
    );
    const body = String(vi.mocked(apiFetch).mock.calls.find(([p]) => p === "/api/bots/bind")?.[1]?.body);
    expect(JSON.parse(body)).toMatchObject({ bot_id: "b1", chat_id: "g-openid", workspace: "/w/demo" });
  });
});

describe("BOT 页 · 飞书与审批", () => {
  it("飞书机器人：显示平台名与域名，表单里有 App ID / App Secret 与域名选择", async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      platforms: ["dingtalk", "lark", "qq"],
      bots: [
        {
          id: "b1", platform: "lark", domain: "lark", label: "海外飞书", app_id: "cli_abc",
          secret_set: true, enabled: true, state: "online",
          defaults: { workspace: "/w/demo" }, bindings: [],
        },
      ],
    } satisfies BotsPayload);
    render(<BotPage onClose={() => {}} />);
    // 域名是 lark 时卡片上写「Lark」，不写「飞书」——两套 AppID 互不相通。
    const card = await screen.findByText("海外飞书");
    expect(within(card.closest("[data-bot]") as HTMLElement).getByText("Lark")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑机器人" });
    // 三个平台的 id / 密钥叫法不一样，飞书是 App ID / App Secret。
    expect(within(dialog).getByText("App ID")).toBeInTheDocument();
    expect(within(dialog).getByText("App Secret")).toBeInTheDocument();
    // 域名选择器只在飞书下出现，且带着当前值。
    expect(within(dialog).getByRole("button", { name: "域名" })).toBeInTheDocument();
  });

  it("钉钉 / QQ 不显示域名选择器（那个字段对它们没有意义）", async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      platforms: ["dingtalk", "lark", "qq"],
      bots: [
        {
          id: "b1", platform: "dingtalk", label: "钉钉", app_id: "ding-app",
          secret_set: true, enabled: true, state: "online",
          defaults: { workspace: "/w/demo" }, bindings: [],
        },
      ],
    } satisfies BotsPayload);
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑机器人" });
    expect(within(dialog).queryByRole("button", { name: "域名" })).toBeNull();
    expect(within(dialog).getByText("clientId / AppKey")).toBeInTheDocument();
  });

  it("入站媒体：默认 10MB / 9 条，改完跟着 defaults.media 提交", async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots" && init?.method === "PATCH") return {};
      return {
        platforms: ["qq"],
        bots: [
          {
            id: "b1", platform: "qq", label: "QQ", app_id: "app",
            secret_set: true, enabled: true, state: "online",
            defaults: { workspace: "/w/demo" }, bindings: [],
          },
        ],
      } satisfies BotsPayload;
    });
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑机器人" });
    const mb = within(dialog).getByLabelText("单个媒体上限（MB）") as HTMLInputElement;
    const items = within(dialog).getByLabelText("每条消息最多几个媒体") as HTMLInputElement;
    expect(mb.value).toBe("10");
    expect(items.value).toBe("9");

    // 输入框是本地草稿：清空 / 打到 `0` 不被守卫按回去，失焦才提交。
    fireEvent.change(mb, { target: { value: "4" } });
    fireEvent.blur(mb);
    fireEvent.change(items, { target: { value: "3" } });
    fireEvent.blur(items);
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith(
        expect.stringContaining("/api/bots?id=b1"),
        expect.objectContaining({ method: "PATCH" }),
      ),
    );
    const body = String(
      vi.mocked(apiFetch).mock.calls.find(([p, i]) => p === "/api/bots?id=b1" && i?.method === "PATCH")?.[1]?.body,
    );
    expect(JSON.parse(body).defaults.media).toEqual({ max_bytes: 4 * 1024 * 1024, max_items: 3 });
  });

  it("「单聊里审批」在有按钮能力的平台说明群聊不发按钮，并可随表单保存", async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots" && init?.method === "PATCH") return {};
      return {
        platforms: ["dingtalk", "lark", "qq"],
        bots: [
          {
            id: "b1", platform: "lark", domain: "feishu", label: "飞书", app_id: "cli_a",
            secret_set: true, enabled: true, state: "online",
            defaults: { workspace: "/w/demo" }, bindings: [],
            supports_actions: true,
          },
        ],
      } satisfies BotsPayload;
    });
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑机器人" });
    expect(within(dialog).getByText("单聊里审批")).toBeInTheDocument();
    expect(within(dialog).getByText(/群聊永远只发一句提醒/)).toBeInTheDocument();

    // 打开它并保存：approve_in_chat 要跟着 defaults 一起提交。
    fireEvent.click(within(dialog).getByRole("switch", { name: "单聊里审批" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith(
        expect.stringContaining("/api/bots?id=b1"),
        expect.objectContaining({ method: "PATCH" }),
      ),
    );
    const body = String(
      vi.mocked(apiFetch).mock.calls.find(([p, i]) => String(p).startsWith("/api/bots?id=") && i?.method === "PATCH")?.[1]?.body,
    );
    expect(JSON.parse(body).defaults).toMatchObject({ approve_in_chat: true });
  });

  it("QQ 也支持按钮：能显示「单聊里审批」开关", async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      platforms: ["dingtalk", "lark", "qq"],
      bots: [
        {
          id: "b1", platform: "qq", label: "QQ", app_id: "102",
          secret_set: true, enabled: true, state: "online",
          defaults: { workspace: "/w/demo" }, bindings: [],
          supports_actions: true,
        },
      ],
    } satisfies BotsPayload);
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑机器人" });
    // 开关的判据来自后端的 supports_actions，不是前端按平台名写死的表。
    expect(within(dialog).getByText("单聊里审批")).toBeInTheDocument();
  });

  it("钉钉没有卡片按钮能力：也渲染「单聊里审批」，并说明用文字回复", async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      platforms: ["dingtalk", "lark", "qq"],
      bots: [
        {
          id: "b1", platform: "dingtalk", label: "钉钉", app_id: "ding-app",
          secret_set: true, enabled: true, state: "online",
          defaults: { workspace: "/w/demo" }, bindings: [],
          supports_actions: false,
        },
      ],
    } satisfies BotsPayload);
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑机器人" });
    expect(within(dialog).getByText("单聊里审批")).toBeInTheDocument();
    expect(within(dialog).getByText(/通过文字回复「批准 \/ 拒绝」/)).toBeInTheDocument();
  });
});

describe("BOT 页 · 审批权限提示", () => {
  it("打开「单聊里审批」后：QQ 不弹提示，飞书提示要开「卡片回调」", async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      platforms: ["dingtalk", "lark", "qq"],
      bots: [
        {
          id: "b1", platform: "feishu", label: "飞书", app_id: "102",
          secret_set: true, enabled: true, state: "online",
          defaults: { workspace: "/w/demo" }, bindings: [],
          supports_actions: true,
        },
      ],
    } satisfies BotsPayload);
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑机器人" });

    // 关着的时候不提示（那是噪音）。
    expect(within(dialog).queryByText(/INTERACTION/)).toBeNull();
    expect(within(dialog).queryByText(/卡片回调/)).toBeNull();

    fireEvent.click(within(dialog).getByRole("switch", { name: "单聊里审批" }));
    // 飞书要提示去开发者后台开「卡片回调」——没开通时按钮能显示但点了没反应。
    const tip = await within(dialog).findByText(/卡片回调/);
    expect(tip).toBeInTheDocument();
    // 不能再说「自动降级成只收发消息」——那条降级分支只会把网络抖动误报成平台拒绝（已删）。
    expect(tip.textContent).not.toMatch(/降级/);
    // 不能出现「开通「消息按钮」/ 后台勾选」这类指路。
    expect(tip.textContent).not.toMatch(/开通「消息按钮」/);
    expect(tip.textContent).not.toMatch(/后台勾选/);
  });

  it("QQ 开「单聊里审批」不弹任何提示（消息按钮不需要后台开通）", async () => {
    vi.mocked(apiFetch).mockResolvedValue({
      platforms: ["dingtalk", "lark", "qq"],
      bots: [
        {
          id: "b1", platform: "qq", label: "QQ", app_id: "102",
          secret_set: true, enabled: true, state: "online",
          defaults: { workspace: "/w/demo" }, bindings: [],
          supports_actions: true,
        },
      ],
    } satisfies BotsPayload);
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑机器人" });

    fireEvent.click(within(dialog).getByRole("switch", { name: "单聊里审批" }));
    // QQ 后台里根本没有这些开关（消息按钮对所有机器人开放），横幅只会是噪音，已删。
    expect(within(dialog).queryByText(/不需要在后台申请/)).toBeNull();
    expect(within(dialog).queryByText(/卡片回调/)).toBeNull();
  });

  it("Telegram：表单只有一个 Bot Token 框（没有 AppID），提交时 token 走 secret", async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots" && init?.method === "POST") {
        return {
          id: "new", platform: "telegram", label: "TG", app_id: "123456",
          secret_set: true, enabled: true, state: "offline", defaults: {}, bindings: [],
          supports_actions: true,
        };
      }
      if (path === "/api/bots") return { bots: [], platforms: ["dingtalk", "telegram"] };
      return {};
    });
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "添加" }));
    const dialog = await screen.findByRole("dialog", { name: "添加机器人" });

    // 平台下拉里有 Telegram。
    fireEvent.click(within(dialog).getByRole("button", { name: "平台" }));
    fireEvent.click(await screen.findByRole("option", { name: "Telegram" }));

    // 只有一个 Token 框：没有 AppID 输入框（占位符是钉钉那套）。
    expect(within(dialog).queryByPlaceholderText("dingxxxxxx")).toBeNull();
    fireEvent.change(within(dialog).getByPlaceholderText("运维群机器人"), { target: { value: "TG 机器人" } });
    fireEvent.change(within(dialog).getByPlaceholderText("123456789:ABCdef…"), {
      target: { value: "123456:ABC-DEF" },
    });
    // 填了 token 就能保存（不要求 AppID）。
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));

    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith(
        "/api/bots",
        expect.objectContaining({ method: "POST", body: expect.stringContaining("123456:ABC-DEF") }),
      ),
    );
    const body = String(
      vi.mocked(apiFetch).mock.calls.find(([p, i]) => p === "/api/bots" && i?.method === "POST")?.[1]?.body,
    );
    const parsed = JSON.parse(body);
    expect(parsed.platform).toBe("telegram");
    expect(parsed.secret).toBe("123456:ABC-DEF");
  });

  it("微信：表单没有 AppID / 密钥框，只给一句扫码说明，填名称就能保存", async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots" && init?.method === "POST") {
        return {
          id: "new", platform: "weixin", label: "微信", app_id: "",
          secret_set: false, enabled: true, state: "offline", defaults: {}, bindings: [],
          supports_actions: false,
        };
      }
      if (path === "/api/bots") return { bots: [], platforms: ["dingtalk", "weixin"] };
      return {};
    });
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "添加" }));
    const dialog = await screen.findByRole("dialog", { name: "添加机器人" });

    fireEvent.click(within(dialog).getByRole("button", { name: "平台" }));
    fireEvent.click(await screen.findByRole("option", { name: "微信" }));

    // 没有 AppID / 密钥输入框，只有一句说明。
    expect(within(dialog).queryByPlaceholderText("dingxxxxxx")).toBeNull();
    expect(within(dialog).getByText(/没有 AppID/)).toBeInTheDocument();

    fireEvent.change(within(dialog).getByPlaceholderText("运维群机器人"), { target: { value: "微信机器人" } });
    // 没填任何凭据也能保存（扫码之后才有）。
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith(
        "/api/bots",
        expect.objectContaining({ method: "POST", body: expect.stringContaining("weixin") }),
      ),
    );
  });

  it("钉钉 / QQ / 飞书：也能空着 AppID 与密钥先保存，再扫码绑定", async () => {
    for (const platform of ["dingtalk", "qq", "lark"] as const) {
      vi.mocked(apiFetch).mockReset();
      vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
        if (path === "/api/bots" && init?.method === "POST") {
          return { id: "new", platform, label: "新机器人", app_id: "", secret_set: false, enabled: true, state: "offline", defaults: {}, bindings: [] };
        }
        if (path === "/api/bots") return { bots: [], platforms: [platform] };
        return {};
      });
      const { unmount } = render(<BotPage onClose={() => {}} />);
      fireEvent.click(await screen.findByRole("button", { name: "添加" }));
      const dialog = await screen.findByRole("dialog", { name: "添加机器人" });

      // 只填名称，不填 AppID / 密钥：保存按钮也要可点。
      fireEvent.change(within(dialog).getByPlaceholderText("运维群机器人"), { target: { value: "新机器人" } });
      const save = within(dialog).getByRole("button", { name: "保存" });
      expect(save).not.toBeDisabled();
      fireEvent.click(save);
      await waitFor(() =>
        expect(apiFetch).toHaveBeenCalledWith(
          "/api/bots",
          expect.objectContaining({ method: "POST", body: expect.stringContaining(platform) }),
        ),
      );
      unmount();
    }
  });

  it("微信：卡片上有「扫码登录」，点了会取二维码并轮询到登录成功", async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots/weixin/login" && init?.method === "POST") {
        return { session_id: "s1", qrcode_url: "https://liteapp.weixin.qq.com/q/abc" };
      }
      if (path.startsWith("/api/bots/weixin/login?")) {
        return { status: "confirmed", done: true, message: "登录成功", connected: true, bot_id: "bot@im.bot" };
      }
      if (path === "/api/bots") {
        return {
          bots: [
            {
              id: "w1", platform: "weixin", label: "微信", app_id: "",
              secret_set: false, enabled: true, state: "offline", defaults: {}, bindings: [],
              supports_actions: false,
            },
          ],
          platforms: ["weixin"],
        };
      }
      return {};
    });
    render(<BotPage onClose={() => {}} />);
    expect(await screen.findByText(/还没有扫码登录/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "扫码登录" }));
    const dialog = await screen.findByRole("dialog", { name: "扫码登录微信" });
    // 二维码（SVG）渲染出来了。
    await waitFor(() => expect(dialog.querySelector("svg")).not.toBeNull());
    // 轮询到 confirmed → 弹窗自动关闭（卡片上变「已连接」），不用点「完成」。
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "扫码登录微信" })).toBeNull());
  });

  it("QQ：卡片上有「扫码绑定」，点了会取二维码并轮询到绑定成功", async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots/qq/bind" && init?.method === "POST") {
        return { session_id: "q1", qrcode_url: "https://q.qq.com/qqbot/openclaw/connect.html?task_id=task-1" };
      }
      if (path.startsWith("/api/bots/qq/bind?")) {
        return { status: "completed", done: true, message: "绑定成功", connected: true, app_id: "102999" };
      }
      if (path === "/api/bots") {
        return {
          bots: [
            {
              id: "qq1", platform: "qq", label: "QQ", app_id: "102",
              secret_set: true, enabled: true, state: "offline", defaults: {}, bindings: [],
              supports_actions: true,
            },
          ],
          platforms: ["qq"],
        };
      }
      return {};
    });
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "扫码绑定" }));
    const dialog = await screen.findByRole("dialog", { name: "扫码绑定 QQ 机器人" });
    await waitFor(() => expect(dialog.querySelector("svg")).not.toBeNull());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "扫码绑定 QQ 机器人" })).toBeNull());
  });

  it("钉钉：卡片上有「扫码绑定」，点了会取二维码并轮询到绑定成功", async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots/dingtalk/bind" && init?.method === "POST") {
        return { session_id: "d1", qrcode_url: "https://open-dev.dingtalk.com/openapp/registration/openClaw?user_code=ABCD" };
      }
      if (path.startsWith("/api/bots/dingtalk/bind?")) {
        return { status: "SUCCESS", done: true, message: "授权成功", connected: true, app_id: "ding-client", interval: 2 };
      }
      if (path === "/api/bots") {
        return {
          bots: [
            {
              id: "ding1", platform: "dingtalk", label: "钉钉", app_id: "ding-app",
              secret_set: true, enabled: true, state: "offline", defaults: {}, bindings: [],
              supports_actions: false,
            },
          ],
          platforms: ["dingtalk"],
        };
      }
      return {};
    });
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "扫码绑定" }));
    const dialog = await screen.findByRole("dialog", { name: "扫码创建钉钉机器人" });
    await waitFor(() => expect(dialog.querySelector("svg")).not.toBeNull());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "扫码创建钉钉机器人" })).toBeNull());
  });

  it("飞书：卡片上有「扫码绑定」，点了会取二维码并轮询到绑定成功", async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/bots/lark/bind") && init?.method === "POST") {
        return { session_id: "l1", qrcode_url: "https://open.feishu.cn/page/launcher?user_code=WXYZ" };
      }
      if (path.startsWith("/api/bots/lark/bind?")) {
        return { status: "SUCCESS", done: true, message: "创建成功", connected: true, app_id: "cli_xxx", interval: 5 };
      }
      if (path === "/api/bots") {
        return {
          bots: [
            {
              id: "lark1", platform: "lark", label: "飞书", app_id: "cli_old",
              secret_set: true, enabled: true, state: "offline", defaults: {}, bindings: [],
              supports_actions: true, domain: "feishu",
            },
          ],
          platforms: ["lark"],
        };
      }
      return {};
    });
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "扫码绑定" }));
    const dialog = await screen.findByRole("dialog", { name: "扫码创建飞书应用" });
    await waitFor(() => expect(dialog.querySelector("svg")).not.toBeNull());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "扫码创建飞书应用" })).toBeNull());
    // 飞书的 start 要带 bot_id（决定用哪个账号域）。
    expect(
      vi.mocked(apiFetch).mock.calls.some(
        ([p, i]) => String(p).startsWith("/api/bots/lark/bind?bot_id=") && i?.method === "POST",
      ),
    ).toBe(true);
  });

  it("扫码弹窗：有「刷新二维码」按钮，点了会重新取一张", async () => {
    let starts = 0;
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots/qq/bind" && init?.method === "POST") {
        starts += 1;
        return { session_id: `q${starts}`, qrcode_url: `https://q.qq.com/qqbot/openclaw/connect.html?task_id=task-${starts}` };
      }
      if (path.startsWith("/api/bots/qq/bind?")) {
        // 一直等待（不完成），验证刷新按钮可用。
        return { status: "pending", done: false, message: "等待扫码", interval: 2 };
      }
      if (path === "/api/bots") {
        return {
          bots: [
            {
              id: "qq1", platform: "qq", label: "QQ", app_id: "102",
              secret_set: true, enabled: true, state: "offline", defaults: {}, bindings: [],
              supports_actions: true,
            },
          ],
          platforms: ["qq"],
        };
      }
      return {};
    });
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "扫码绑定" }));
    const dialog = await screen.findByRole("dialog", { name: "扫码绑定 QQ 机器人" });
    const refresh = await within(dialog).findByRole("button", { name: "刷新二维码" });
    fireEvent.click(refresh);
    await waitFor(() => expect(starts).toBeGreaterThanOrEqual(2));
  });

  it("飞书：卡片显示智能体代发状态，用户身份弹窗可开关代发", async () => {
    const payload: BotsPayload = {
      platforms: ["lark"],
      bots: [
        {
          id: "lark1",
          platform: "lark",
          domain: "feishu",
          label: "飞书助手",
          app_id: "cli_app",
          secret_set: true,
          enabled: true,
          state: "online",
          defaults: { workspace: "/w/demo" },
          bindings: [],
          supports_actions: true,
          lark_user: { authorized: true, enabled: true, name: "张三" },
        },
      ],
    };
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots") return payload;
      if (path === "/api/bots/lark/user-auth?bot_id=lark1" && init?.method === "PATCH") {
        return { ...payload.bots[0], lark_user: { authorized: true, enabled: false, name: "张三" } };
      }
      return {};
    });
    render(<BotPage onClose={() => {}} />);
    expect(await screen.findByText("智能体代发：已开启（张三）")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "用户身份" }));
    const dialog = await screen.findByRole("dialog", { name: "飞书用户身份（智能体代发）" });
    expect(within(dialog).getByText(/已授权用户.*张三/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("switch", { name: "以我的身份发送回答" }));
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith(
        "/api/bots/lark/user-auth?bot_id=lark1",
        expect.objectContaining({ method: "PATCH", body: JSON.stringify({ enabled: false }) }),
      ),
    );
  });

  it("飞书：未授权时点「用户身份授权」走设备流扫码，成功后显示已授权", async () => {
    let authorized = false;
    const botPayload = () => ({
      platforms: ["lark"],
      bots: [
        {
          id: "lark1",
          platform: "lark",
          domain: "feishu",
          label: "飞书助手",
          app_id: "cli_app",
          secret_set: true,
          enabled: true,
          state: "online",
          defaults: { workspace: "/w/demo" },
          bindings: [],
          supports_actions: true,
          lark_user: authorized
            ? { authorized: true, enabled: true, name: "张三" }
            : { authorized: false, enabled: false },
        },
      ],
    });
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/bots") return botPayload();
      if (path === "/api/bots/lark/user-auth?bot_id=lark1" && init?.method === "POST") {
        return {
          session_id: "ua1",
          qrcode_url: "https://accounts.feishu.cn/oauth/device?code=U-1",
          user_code: "U-1",
          interval: 1,
        };
      }
      if (path.startsWith("/api/bots/lark/user-auth?session_id=ua1")) {
        authorized = true;
        return {
          status: "SUCCESS",
          done: true,
          message: "授权成功",
          authorized: true,
          enabled: true,
          user_name: "张三",
          interval: 1,
        };
      }
      return {};
    });
    render(<BotPage onClose={() => {}} />);
    expect(await screen.findByText(/智能体代发：未授权/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "用户身份授权" }));
    const dialog = await screen.findByRole("dialog", { name: "飞书用户身份（智能体代发）" });
    await waitFor(() => expect(dialog.querySelector("svg")).not.toBeNull());
    expect(within(dialog).getByText("U-1")).toBeInTheDocument();
    await waitFor(() => expect(within(dialog).getByText(/已授权用户.*张三/)).toBeInTheDocument());
    // 轮询成功后重新拉列表，卡片上的状态跟着变。
    await waitFor(() => expect(screen.getByText("智能体代发：已开启（张三）")).toBeInTheDocument());
    expect(
      vi.mocked(apiFetch).mock.calls.some(
        ([p, i]) => p === "/api/bots/lark/user-auth?bot_id=lark1" && i?.method === "POST",
      ),
    ).toBe(true);
  });

  it("访问控制：可切到仅白名单并填写发送者 / 聊天名单，保存时一起提交", async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === "/api/bots/b1" || path.startsWith("/api/bots?id=")) {
        return {};
      }
      if (path === "/api/bots") {
        return {
          platforms: ["qq"],
          bots: [
            {
              id: "b1", platform: "qq", label: "QQ", app_id: "app", secret_set: true, enabled: true,
              state: "online", defaults: { workspace: "/w/demo" },
              access: { mode: "open", allowed_users: [], allowed_chats: [], deny_commands: false },
              bindings: [],
            },
          ],
        } satisfies BotsPayload;
      }
      return {};
    });
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
    const dialog = await screen.findByRole("dialog", { name: "编辑机器人" });
    const section = dialog.querySelector("[data-access-section]") as HTMLElement;
    expect(section).not.toBeNull();
    fireEvent.click(within(section).getByRole("button", { name: "访问模式" }));
    fireEvent.click(await screen.findByRole("option", { name: "仅白名单" }));
    // 白名单名单在切到 allowlist 后才出现。
    fireEvent.change(within(section).getByLabelText("允许的发送者 ID"), { target: { value: "u1\nu2" } });
    fireEvent.change(within(section).getByLabelText("允许的聊天 ID"), { target: { value: "g1" } });
    fireEvent.click(within(section).getByRole("switch", { name: "允许聊天命令" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith(
        "/api/bots?id=b1",
        expect.objectContaining({ method: "PATCH" }),
      ),
    );
    const body = String(
      vi.mocked(apiFetch).mock.calls.find(([p, i]) => String(p).startsWith("/api/bots?id=") && i?.method === "PATCH")?.[1]?.body,
    );
    expect(JSON.parse(body).access).toEqual({
      mode: "allowlist",
      allowed_users: ["u1", "u2"],
      allowed_chats: ["g1"],
      group_mode: "mention",
      deny_commands: true,
    });
  });

  it("已接入的聊天：显示最近说话人的 ID（默认打码，可点开）", async () => {
    const userID = "ou_1234567890abcdef";
    vi.mocked(apiFetch).mockResolvedValue({
      platforms: ["lark"],
      bots: [
        {
          id: "b1", platform: "lark", label: "飞书", app_id: "app", secret_set: true, enabled: true,
          state: "online", defaults: { workspace: "/w/demo" },
          bindings: [
            {
              id: "bind-1", bot_id: "b1", chat_id: "oc_chat", kind: "group", title: "研发群",
              user_id: userID, created_at: "",
            },
          ],
        },
      ],
    } satisfies BotsPayload);
    render(<BotPage onClose={() => {}} />);
    fireEvent.click(await screen.findByRole("tab", { name: /已接入的聊天/ }));
    expect(screen.queryByText(userID)).toBeNull();
    expect(screen.getByText("最近说话")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "显示发送者 id" }));
    expect(screen.getByText(userID)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "隐藏发送者 id" }));
    expect(screen.queryByText(userID)).toBeNull();
  });
});
