import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { OrphanTranscripts } from "./OrphanTranscripts";
import { askConfirm } from "../common/SystemDialogs";
import type { OrphanConversation } from "../../transport/types";

const apiFetch = vi.fn();
vi.mock("../../lib/runtime", () => ({
  apiFetch: (path: string, init?: unknown) => apiFetch(path, init),
}));
vi.mock("../common/SystemDialogs", () => ({ askConfirm: vi.fn(), askPrompt: vi.fn() }));

const askConfirmMock = vi.mocked(askConfirm);

const ORPHANS: OrphanConversation[] = [
  { id: "aaaa1111-2222-4333-8444-555555555555", cwd: "/w/demo", title: "旧对话甲", last_active: "2026-01-02T00:00:00Z", size: 2048, messages: 7 },
  { id: "bbbb1111-2222-4333-8444-555555555555", cwd: "/w/demo", last_active: "2026-01-01T00:00:00Z", size: 1024 },
];

function mount(orphans: OrphanConversation[] = ORPHANS, purgeResult?: { purged: string[]; failed: { id: string; error: string }[] }) {
  let current = orphans;
  apiFetch.mockImplementation((path: string, init?: { body?: string }) => {
    if (path === "/api/conversations/orphans") return Promise.resolve({ orphans: current });
    if (path === "/api/conversations/orphans/purge") {
      if (purgeResult) {
        current = current.filter((o) => !purgeResult.purged.includes(o.id));
        return Promise.resolve({ ok: true, ...purgeResult });
      }
      const req = JSON.parse(init?.body ?? "{}") as { ids?: string[] };
      const ids = req.ids?.length ? req.ids : current.map((o) => o.id);
      current = current.filter((o) => !ids.includes(o.id));
      return Promise.resolve({ ok: true, purged: ids, failed: [] });
    }
    return Promise.resolve({});
  });
  return render(<OrphanTranscripts />);
}

beforeEach(() => {
  apiFetch.mockReset();
  askConfirmMock.mockReset();
});

// 新装 / 从没用过旧版本的人永远不该看到这一块：它是升级兜底，不是常驻功能。
describe("OrphanTranscripts", () => {
  it("一条残骸都没有时整块不渲染", async () => {
    mount([]);
    // 拉列表是异步的，等一轮 microtask 之后再断言，避免「还没回来」被当成「没有」。
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/conversations/orphans", undefined));
    expect(screen.queryByText("残留转录")).toBeNull();
  });

  it("有残骸时默认收起，摘要报条数与总体积", async () => {
    mount();
    const header = await screen.findByRole("button", { name: /残留转录/ });
    // 收起态：明细不在 DOM 里（省空间就是这个入口的目的）。
    expect(screen.queryByText("旧对话甲")).toBeNull();
    expect(header).toHaveTextContent("2 份 · 3.0 KB");
    expect(header).toHaveAttribute("aria-expanded", "false");
  });

  it("展开后逐条列出标题、体积与消息数；没有标题时用 id 前 8 位", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /残留转录/ }));

    expect(await screen.findByText("旧对话甲")).toBeInTheDocument();
    expect(screen.getByText(/2\.0 KB · 7 条/)).toBeInTheDocument();
    // 墓碑上没有标题的那条：显示「已删除的对话 + id 前 8 位」，不然整行只有时间。
    expect(screen.getByText("已删除的对话 bbbb1111")).toBeInTheDocument();
  });

  it("单条删除要先确认，确认后按 id 清掉并从列表消失", async () => {
    askConfirmMock.mockResolvedValue(false);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /残留转录/ }));

    fireEvent.click(screen.getByRole("button", { name: "删除残留转录 旧对话甲" }));
    await waitFor(() => expect(askConfirmMock).toHaveBeenCalledWith(expect.objectContaining({ danger: true })));
    expect(apiFetch).not.toHaveBeenCalledWith("/api/conversations/orphans/purge", expect.anything());

    askConfirmMock.mockResolvedValue(true);
    fireEvent.click(screen.getByRole("button", { name: "删除残留转录 旧对话甲" }));
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith("/api/conversations/orphans/purge", {
        method: "POST",
        body: JSON.stringify({ ids: ["aaaa1111-2222-4333-8444-555555555555"] }),
      }),
    );
    await waitFor(() => expect(screen.queryByText("旧对话甲")).toBeNull());
    // 另一条还在。
    expect(screen.getByText("已删除的对话 bbbb1111")).toBeInTheDocument();
  });

  it("「全部清理」发空 ids（后端据此理解为全部），清完整块消失", async () => {
    askConfirmMock.mockResolvedValue(true);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /残留转录/ }));

    fireEvent.click(screen.getByRole("button", { name: "全部清理" }));
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith("/api/conversations/orphans/purge", {
        method: "POST",
        body: JSON.stringify({ ids: [] }),
      }),
    );
    await waitFor(() => expect(screen.queryByText("残留转录")).toBeNull());
  });

  // 逐条说清哪条没清掉：糊成一句「清理失败」用户不知道该重试哪个。
  it("部分失败时把原因摆出来，成功的那些照常从列表消失", async () => {
    askConfirmMock.mockResolvedValue(true);
    mount(ORPHANS, {
      purged: [ORPHANS[0].id],
      failed: [{ id: ORPHANS[1].id, error: "permission denied" }],
    });
    fireEvent.click(await screen.findByRole("button", { name: /残留转录/ }));

    fireEvent.click(screen.getByRole("button", { name: "全部清理" }));

    expect(await screen.findByText(/1 条失败：permission denied/)).toBeInTheDocument();
    // 成功的那条消失，失败的那条还在（不能假装全部清掉了）。
    await waitFor(() => expect(screen.queryByText("旧对话甲")).toBeNull());
    expect(screen.getByText("已删除的对话 bbbb1111")).toBeInTheDocument();
  });
});
