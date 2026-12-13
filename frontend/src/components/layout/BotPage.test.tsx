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
    expect(await screen.findByText("已接入的聊天")).toBeInTheDocument();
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
