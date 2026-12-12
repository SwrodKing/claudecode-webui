import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { LostConversations } from "./LostConversations";
import { askConfirm } from "../common/SystemDialogs";
import type { LostConversation } from "../../transport/types";

const apiFetch = vi.fn();
vi.mock("../../lib/runtime", () => ({
  apiFetch: (path: string, init?: unknown) => apiFetch(path, init),
}));
vi.mock("../common/SystemDialogs", () => ({ askConfirm: vi.fn(), askPrompt: vi.fn() }));

const askConfirmMock = vi.mocked(askConfirm);

const LOST: LostConversation[] = [
  { id: "aaaa1111-2222-4333-8444-555555555555", cwd: "/w/demo", title: "有标题的空壳", last_active: "2026-01-02T00:00:00Z", archived: true },
  { id: "bbbb1111-2222-4333-8444-555555555555", cwd: "/w/demo", last_active: "2026-01-01T00:00:00Z" },
  { id: "cccc1111-2222-4333-8444-555555555555", cwd: "/w/demo", last_active: "2025-12-31T00:00:00Z", deleted: true },
];

function mount(lost: LostConversation[] = LOST) {
  let current = lost;
  apiFetch.mockImplementation((path: string, init?: { body?: string }) => {
    if (path === "/api/conversations/lost") return Promise.resolve({ lost: current });
    if (path === "/api/conversations/lost/purge") {
      const req = JSON.parse(init?.body ?? "{}") as { ids?: string[] };
      const ids = req.ids?.length ? req.ids : current.map((o) => o.id);
      current = current.filter((o) => !ids.includes(o.id));
      return Promise.resolve({ ok: true, purged: ids, failed: [] });
    }
    return Promise.resolve({});
  });
  return render(<LostConversations />);
}

beforeEach(() => {
  apiFetch.mockReset();
  askConfirmMock.mockReset();
});

// 新装的人永远不该看到这一块：它是「转录被保留期清掉了」的兜底入口。
describe("LostConversations", () => {
  it("一条都没有时整块不渲染", async () => {
    mount([]);
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith("/api/conversations/lost", undefined));
    expect(screen.queryByText("空壳对话记录")).toBeNull();
  });

  it("有残骸时显示条数摘要", async () => {
    mount();
    expect(await screen.findByText("空壳对话记录")).toBeInTheDocument();
    expect(screen.getByText("3 条")).toBeInTheDocument();
  });

  // 三种状态各要标出来，用户才敢点清理：
  //   - 有标题：直接显示标题（不然一堆同名的「新对话」看不出是什么）；
  //   - 已归档：那一类曾表现成「取消归档后显示成新对话」；
  //   - 已删除过：墓碑 + 转录都没了，清掉不丢任何内容。
  it("显示标题、归档标记与删除墓碑标记", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /空壳对话记录/ }));
    expect(await screen.findByText("有标题的空壳")).toBeInTheDocument();
    expect(screen.getByText(/已归档/)).toBeInTheDocument();
    expect(screen.getByText(/已删除过/)).toBeInTheDocument();
    // 没有标题的那条退到「新对话 + id 前 8 位」。
    expect(screen.getByText("新对话 bbbb1111")).toBeInTheDocument();
  });

  // 「全部清理」要给一句确认，而且文案必须说清「只删记录、不碰磁盘」——
  // 这句是用户判断风险的全部依据（另一个入口 OrphanTranscripts 才是删文件的）。
  it("全部清理先确认，且文案说明不删磁盘文件", async () => {
    askConfirmMock.mockResolvedValue(false);
    mount();
    fireEvent.click(await screen.findByRole("button", { name: /空壳对话记录/ }));
    screen.getByRole("button", { name: "全部清理" }).click();
    await waitFor(() => expect(askConfirmMock).toHaveBeenCalled());
    const arg = askConfirmMock.mock.calls[0][0] as { message: string };
    expect(arg.message).toContain("不会碰磁盘");
    // 用户取消：不发请求。
    await waitFor(() =>
      expect(apiFetch).not.toHaveBeenCalledWith("/api/conversations/lost/purge", expect.anything()),
    );
  });
});
