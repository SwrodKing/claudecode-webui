// 设置跨设备同步：别的设备改了设置，本机要自己跟上。
//
// 回归的是这条报障：设备 A 添加了一个提供商，设备 B（前端没有刷新）进模型页
// 看不到它。根因是设置只在 `bootstrap` 里拉一次，本设备保存靠 `PUT` 的回包写回
// store——别的设备既收不到通知、也没有任何地方会去重拉。
//
// 与对话列表（`conversations.changed`）是同一类问题：后端的设置是**现算的**，
// 「别的设备发生了什么」必须由后端说一声。这里守两件事：
//   ① `settings.changed` 真的会重拉一份并写进 store；
//   ② 重拉与保存撞车时，**较旧的那份不能盖掉较新的**（用户点了保存却退回旧值）。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicSettings } from "../transport/types";

const h = vi.hoisted(() => ({
  /** `GET /api/settings` 依次返回的几份；用完就一直返回最后一份。 */
  replies: [] as unknown[],
  /** `PUT /api/settings` 的回包。 */
  putReply: null as unknown,
  /** 每次 `GET /api/settings` 挂起一个 resolve，用例自己决定什么时候放行。 */
  gates: [] as Array<() => void>,
  /** 每次 GET 都排一个闸门（`gated` 为 true 时）。 */
  gated: false,
  paths: [] as string[],
}));

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (path: string, init?: { method?: string }) => {
      h.paths.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/settings" && (init?.method ?? "GET") === "GET") {
        const next = h.replies.length > 1 ? h.replies.shift() : h.replies[0];
        if (h.gated) await new Promise<void>((resolve) => h.gates.push(resolve));
        return next;
      }
      if (path === "/api/settings") return h.putReply;
      return {};
    }),
  };
});

const { useAppStore, __resetSyncState } = await import("./useAppStore");

/** 一份最小可用的 PublicSettings（只关心 providers 那条）。 */
function settingsWith(providerIds: string[]): PublicSettings {
  return {
    providers: providerIds.map((id) => ({ id, name: id, base_url: "", models: [], model_meta: {} })),
    selected: { provider: "", model: "" },
    permission_mode: "default",
    locale: "zh",
    font_size: 15,
  } as unknown as PublicSettings;
}

function providerIds(): string[] {
  return (useAppStore.getState().settings?.providers ?? []).map((p) => p.id);
}

describe("settings.changed", () => {
  beforeEach(() => {
    h.replies = [settingsWith(["gw"])];
    h.putReply = settingsWith(["gw"]);
    h.gates.length = 0;
    h.gated = false;
    h.paths.length = 0;
    __resetSyncState();
    useAppStore.setState({ settings: settingsWith(["gw"]), error: null });
  });

  it("收到推送就重拉一份并写进 store", async () => {
    h.replies = [settingsWith(["gw", "newrelay"])];
    useAppStore.getState().applyEvent("", { kind: "settings.changed" });
    await vi.waitFor(() => expect(providerIds()).toEqual(["gw", "newrelay"]));
  });

  // 保存的 PUT 回包与在途的 GET 会撞车：用户点了「保存」，恰好有一条推送触发的
  // GET 还在路上（它出发时服务端还没有这次改动）。没有序号的话，那条 GET 回来
  // 就把刚保存的列表盖回旧的——界面上写着「已保存」，内容却退回去了。
  it("在途的旧回包不会盖掉刚保存的值", async () => {
    h.gated = true;
    // 先发一条推送触发的 GET（它拿到的是旧内容），先不放行。
    h.replies = [settingsWith(["gw"]), settingsWith(["gw", "saved"])];
    useAppStore.getState().applyEvent("", { kind: "settings.changed" });
    await vi.waitFor(() => expect(h.gates).toHaveLength(1));

    // 这次保存带回新列表（"gw" + "saved"）。
    h.putReply = settingsWith(["gw", "saved"]);
    await useAppStore.getState().saveSettings({});
    expect(providerIds()).toEqual(["gw", "saved"]);

    // 旧的 GET 现在才回来：它的内容必须被丢掉。
    h.replies = [settingsWith(["gw"])];
    h.gates[0]();
    await new Promise((r) => setTimeout(r, 0));
    expect(providerIds()).toEqual(["gw", "saved"]);
  });

  // 反过来同样成立：先发的 GET 晚回来时，不能盖掉后发的那次 GET 的结果。
  it("两次重拉只认最后一次发出去的结果", async () => {
    h.gated = true;
    h.replies = [settingsWith(["old"]), settingsWith(["new"])];
    useAppStore.getState().applyEvent("", { kind: "settings.changed" });
    await vi.waitFor(() => expect(h.gates).toHaveLength(1));
    useAppStore.getState().applyEvent("", { kind: "settings.changed" });
    await vi.waitFor(() => expect(h.gates).toHaveLength(2));

    // 后发的那次先回来，先发的晚回来。
    h.gates[1]();
    await new Promise((r) => setTimeout(r, 0));
    h.gates[0]();
    await new Promise((r) => setTimeout(r, 0));
    expect(providerIds()).toEqual(["new"]);
  });
});
