// 草稿附件在「刷新 / 切对话」之后还能捡回来。
//
// 这一组钉住的是「字节在服务端、清单在 localStorage」这条分工的两端：
// 清单读得到，就要按内容地址把字节取回来画进输入框；取不回来的要从清单里剔掉。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Composer } from "./Composer";
import { readDraftAttachments, writeDraftAttachments } from "../../lib/draftAttachments";
import { resetBusyEnterCache } from "../../lib/busyEnter";

const calls: Array<{ url: string; init?: RequestInit }> = [];
// 内容地址 → base64 字节；不在表里的一律 404（模拟「服务端已经清掉」）。
const blobs = new Map<string, string>();
const sha = (n: string) => `sha256:${n.repeat(64)}`;

vi.mock("../../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/runtime")>();
  return {
    ...actual,
    apiFetch: vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url === "/api/attachments" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { name: string };
        const id = sha(body.name === "shot.png" ? "a" : "b");
        blobs.set(id, body.name === "shot.png" ? "iVBORw0KGgo=" : "aGVsbG8=");
        return { id, size: 8 };
      }
      if (url.startsWith("/api/attachments?id=")) {
        const id = decodeURIComponent(url.slice("/api/attachments?id=".length));
        const data = blobs.get(id);
        if (!data) throw new Error("404");
        return { id, data };
      }
      return { ok: true };
    }),
  };
});

const { apiFetch } = await import("../../lib/runtime");

type ComposerProps = React.ComponentProps<typeof Composer>;

function composerEl(overrides: Partial<ComposerProps> = {}) {
  return (
    <Composer
      disabled={false}
      sendBlocked={false}
      starting={false}
      commands={[]}
      busy={false}
      queued={[]}
      modelOptions={[]}
      selectedKey=""
      selectedEffort=""
      permissionMode=""
      cwd=""
      onSelectModel={vi.fn()}
      onSelectEffort={vi.fn()}
      onPermissionMode={vi.fn()}
      onSend={vi.fn(async () => true)}
      onQueue={vi.fn(() => true)}
      onDropQueued={vi.fn()}
      onEditQueued={vi.fn()}
      onEditingQueued={vi.fn()}
      onSteerQueued={vi.fn()}
      onInterrupt={vi.fn()}
      draftKey="s1"
      {...overrides}
    />
  );
}

const textarea = () => screen.getByLabelText("消息输入框");
const png = () => new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });

beforeEach(() => {
  localStorage.clear();
  calls.length = 0;
  blobs.clear();
  vi.mocked(apiFetch).mockClear();
  resetBusyEnterCache();
});

describe("草稿附件的持久化", () => {
  it("粘贴图片后上传到服务端，清单里记的是内容地址", async () => {
    render(composerEl({ draftKey: "s1" }));
    await act(async () => {
      fireEvent.paste(textarea(), { clipboardData: { items: [], files: [png()] } });
    });
    expect(await screen.findByText("shot.png")).toBeInTheDocument();

    await waitFor(() => {
      expect(readDraftAttachments("s1").map((r) => r.id)).toEqual([sha("a")]);
    });
    // 清单里只有元数据，没有字节：字节进 localStorage 会把配额顶满。
    expect(JSON.stringify(readDraftAttachments("s1"))).not.toContain("iVBORw0KGgo=");
  });

  it("刷新（重新挂载）后按内容地址把图片取回来", async () => {
    // 上一轮已经存好了：清单 + 服务端字节
    writeDraftAttachments("s1", [
      { id: sha("a"), name: "shot.png", mediaType: "image/png", size: 8, at: Date.now() },
    ]);
    blobs.set(sha("a"), "iVBORw0KGgo=");

    render(composerEl({ draftKey: "s1" }));
    expect(await screen.findByText("shot.png")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "预览 shot.png" })).toBeInTheDocument();
  });

  it("切到别的对话时换成那条对话自己的附件", async () => {
    writeDraftAttachments("s1", [
      { id: sha("a"), name: "shot.png", mediaType: "image/png", size: 8, at: Date.now() },
    ]);
    writeDraftAttachments("s2", [
      { id: sha("b"), name: "note.txt", mediaType: "text/plain", size: 5, at: Date.now() },
    ]);
    blobs.set(sha("a"), "iVBORw0KGgo=");
    blobs.set(sha("b"), "aGVsbG8=");

    const { rerender } = render(composerEl({ draftKey: "s1" }));
    expect(await screen.findByText("shot.png")).toBeInTheDocument();

    rerender(composerEl({ draftKey: "s2" }));
    expect(await screen.findByText("note.txt")).toBeInTheDocument();
    // 上一格的那张图不能跟过来（用户报过的「粘贴的图跟着切到别的对话」）
    expect(screen.queryByText("shot.png")).toBeNull();
  });

  it("服务端已经取不回来的那条从清单里剔掉，不再反复请求", async () => {
    writeDraftAttachments("s1", [
      { id: sha("a"), name: "gone.png", mediaType: "image/png", size: 8, at: Date.now() },
    ]);
    // blobs 里没有 → 取回 404

    render(composerEl({ draftKey: "s1" }));
    await waitFor(() => expect(readDraftAttachments("s1")).toEqual([]));
    expect(screen.queryByText("gone.png")).toBeNull();
  });

  it("切走之后才回来的取回结果不能补进新对话", async () => {
    writeDraftAttachments("s1", [
      { id: sha("a"), name: "slow.png", mediaType: "image/png", size: 8, at: Date.now() },
    ]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(apiFetch).mockImplementationOnce(async () => {
      await gate;
      return { id: sha("a"), data: "iVBORw0KGgo=" };
    });
    blobs.set(sha("a"), "iVBORw0KGgo=");

    const { rerender } = render(composerEl({ draftKey: "s1" }));
    rerender(composerEl({ draftKey: "s2" }));
    await act(async () => {
      release();
      await gate;
    });
    // s1 的图不能出现在 s2 的输入框里
    expect(screen.queryByText("slow.png")).toBeNull();
  });

  it("从输入框删掉附件时释放服务端引用", async () => {
    writeDraftAttachments("s1", [
      { id: sha("a"), name: "shot.png", mediaType: "image/png", size: 8, at: Date.now() },
    ]);
    blobs.set(sha("a"), "iVBORw0KGgo=");

    render(composerEl({ draftKey: "s1" }));
    await screen.findByText("shot.png");
    fireEvent.click(screen.getByRole("button", { name: "移除 shot.png" }));

    await waitFor(() => {
      const del = calls.find((c) => c.url === "/api/attachments" && c.init?.method === "DELETE");
      expect(del).toBeDefined();
      expect(JSON.parse(String(del?.init?.body))).toEqual({ key: "s1", id: sha("a") });
    });
    expect(readDraftAttachments("s1")).toEqual([]);
  });

  it("发送成功后清单与服务端引用一起清掉", async () => {
    writeDraftAttachments("s1", [
      { id: sha("a"), name: "shot.png", mediaType: "image/png", size: 8, at: Date.now() },
    ]);
    blobs.set(sha("a"), "iVBORw0KGgo=");
    const onSend = vi.fn(async () => true);

    render(composerEl({ draftKey: "s1", onSend }));
    await screen.findByText("shot.png");
    fireEvent.change(textarea(), { target: { value: "看这张图" } });
    fireEvent.keyDown(textarea(), { key: "Enter" });

    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(readDraftAttachments("s1")).toEqual([]);
    expect(screen.queryByText("shot.png")).toBeNull();
  });

  it("上传失败时清单里不留一条取不回来的记录", async () => {
    vi.mocked(apiFetch).mockImplementationOnce(async () => {
      throw new Error("503");
    });
    render(composerEl({ draftKey: "s1" }));
    await act(async () => {
      fireEvent.paste(textarea(), { clipboardData: { items: [], files: [png()] } });
    });
    // 输入框里还能看到（本次会话内可用），但清单是空的
    expect(await screen.findByText("shot.png")).toBeInTheDocument();
    expect(readDraftAttachments("s1")).toEqual([]);
  });

  // 恢复是逐张 await 的，慢网下一张图要几百毫秒。这期间用户往新对话里粘了别的
  // 东西，恢复完再 setFiles(restored) 就会把他的新附件整批覆盖掉。
  it("恢复还没回来时用户粘了新附件，新附件不能被恢复结果覆盖", async () => {
    writeDraftAttachments("s1", [
      { id: sha("a"), name: "old.png", mediaType: "image/png", size: 8, at: Date.now() },
    ]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(apiFetch).mockImplementationOnce(async () => {
      await gate;
      return { id: sha("a"), data: "iVBORw0KGgo=" };
    });

    render(composerEl({ draftKey: "s1" }));
    // 恢复还挂在网络上的时候，用户粘了一张新图
    await act(async () => {
      fireEvent.paste(textarea(), { clipboardData: { items: [], files: [png()] } });
    });
    await act(async () => {
      release();
      await gate;
    });
    // 恢复结果作废：用户粘的那张还在，旧的没补进来盖掉它
    expect(await screen.findByText("shot.png")).toBeInTheDocument();
    expect(screen.queryByText("old.png")).toBeNull();
  });

  // 上传还没回来就被发出去了：那个 then 回调不能把它补回草稿清单，否则「已经发出去的
  // 附件」会在下次打开这条对话时重新长在输入框里。
  it("上传途中被发出去的附件不会在清单里复活", async () => {
    let finishUpload!: (value: { id: string; size: number }) => void;
    vi.mocked(apiFetch).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishUpload = resolve as never;
        }) as never,
    );
    const onSend = vi.fn(async () => true);
    render(composerEl({ draftKey: "s1", onSend }));
    await act(async () => {
      fireEvent.paste(textarea(), { clipboardData: { items: [], files: [png()] } });
    });
    // 等附件真的进了输入框（读文件是异步的），再按 Enter
    expect(await screen.findByText("shot.png")).toBeInTheDocument();
    fireEvent.keyDown(textarea(), { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    // 发送之后上传才回来
    await act(async () => {
      finishUpload({ id: sha("a"), size: 8 });
    });
    expect(readDraftAttachments("s1")).toEqual([]);
  });

  // 用户选的是「图 A 然后图 B」，恢复出来不能变成「B 然后 A」。
  it("多张附件按输入框里的顺序写进清单", async () => {
    const pngA = () => new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
    const txt = () => new File([new Uint8Array([104, 105])], "note.txt", { type: "text/plain" });
    render(composerEl({ draftKey: "s1" }));
    await act(async () => {
      fireEvent.paste(textarea(), { clipboardData: { items: [], files: [pngA(), txt()] } });
    });
    await waitFor(() => expect(readDraftAttachments("s1")).toHaveLength(2));
    expect(readDraftAttachments("s1").map((r) => r.name)).toEqual(["shot.png", "note.txt"]);
  });
});
