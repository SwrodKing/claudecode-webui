// 草稿附件在「刷新 / 切对话」之后还能捡回来。
//
// 这一组钉住的是「字节在服务端、清单在 localStorage」这条分工的两端：
// 清单读得到，就要按内容地址把字节取回来画进输入框；取不回来的要从清单里剔掉。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Composer } from "./Composer";
import { inputText, pressKey, typeInto } from "../../test/composerInput";
import { readDraftAttachments, writeDraftAttachments, moveDraftAttachments } from "../../lib/draftAttachments";
import { moveDraft, readDraft, writeDraft } from "../../lib/drafts";
import { useAppStore } from "../../store/useAppStore";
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
      // 流式上传（`POST /api/attachments/upload?key=..&name=..&mediaType=..`）。
      if (url.startsWith("/api/attachments/upload?") && init?.method === "POST") {
        const q = new URLSearchParams(url.slice(url.indexOf("?") + 1));
        const name = q.get("name") ?? "";
        const id = sha(name === "shot.png" ? "a" : "b");
        blobs.set(id, name === "shot.png" ? "iVBORw0KGgo=" : "aGVsbG8=");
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

/**
 * 带进度的上传走 XHR（`uploadDraftAttachment` 的 `onProgress` 那条路），绕过了上面
 * 对 `apiFetch` 的桩。这里把 XHR 转接到同一个 `apiFetch` 桩上：测试仍然只维护
 * 「哪个 URL 回了什么」这一份真值，不必为 XHR 再写一套假服务端。
 *
 * jsdom 自带 XMLHttpRequest，不替换的话上传会真的发请求（jsdom 里没有服务端，
 * 请求静默失败 → 附件永远拿不到内容地址，清单断言全部落空）。
 */
class BridgedXhr {
  status = 0;
  responseText = "";
  upload: { onprogress: ((e: { loaded: number; total: number; lengthComputable: boolean }) => void) | null } = {
    onprogress: null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private method = "GET";
  private url = "";
  private headers: Record<string, string> = {};

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }

  send(body: string) {
    // 进度事件不影响结果，给一次 100% 就够（进度本身在
    // `draftAttachmentStore.test.ts` 里单独测）。
    this.upload.onprogress?.({ loaded: 1, total: 1, lengthComputable: true });
    const init: RequestInit = { method: this.method, body, headers: this.headers };
    void apiFetch(this.url, init).then(
      (res) => {
        this.status = 200;
        this.responseText = JSON.stringify(res ?? {});
        this.onload?.();
      },
      () => {
        this.status = 500;
        this.responseText = "";
        this.onload?.();
      },
    );
  }
}

beforeEach(() => {
  vi.stubGlobal("XMLHttpRequest", BridgedXhr as unknown as typeof XMLHttpRequest);
  localStorage.clear();
  calls.length = 0;
  blobs.clear();
  vi.mocked(apiFetch).mockClear();
  resetBusyEnterCache();
});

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

const textarea = () => screen.getByLabelText("消息输入框") as HTMLElement;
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
    // 对齐 DSH 的 `attachments.unavailable`：别让附件无声消失，明确告诉用户重新添加。
    expect(screen.getByText("部分草稿附件已失效，请重新添加")).toBeInTheDocument();
  });

  // 对齐 DSH 的「切走再切回，上传继续、附件还在」：上传途中切到别的对话再切回来，
  // 上传完成时要补回当前输入框（否则只写了清单、界面要等到下次重进才看得到）。
  it("上传途中切走再切回来，上传完成后附件出现在当前输入框", async () => {
    let finishUpload!: (value: { id: string; size: number }) => void;
    vi.mocked(apiFetch).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishUpload = resolve as never;
        }) as never,
    );
    const { rerender } = render(composerEl({ draftKey: "s1" }));
    await act(async () => {
      fireEvent.paste(textarea(), { clipboardData: { items: [], files: [png()] } });
    });
    expect(await screen.findByText("shot.png")).toBeInTheDocument();

    rerender(composerEl({ draftKey: "s2" }));
    expect(screen.queryByText("shot.png")).toBeNull();
    rerender(composerEl({ draftKey: "s1" }));
    await act(async () => {
      finishUpload({ id: sha("a"), size: 8 });
    });
    expect(await screen.findByText("shot.png")).toBeInTheDocument();
    expect(readDraftAttachments("s1").map((r) => r.id)).toEqual([sha("a")]);
  });

  // 对齐 DSH 的 pagehide 标记：还留在内存里（随机 id、没传完）的草稿附件在刷新/
  // 关页后必然丢失，下次进来要说一句，而不是让图片凭空消失。
  it("卸载时还没传完的附件，下次挂载提示部分草稿附件已失效", async () => {
    vi.mocked(apiFetch).mockImplementationOnce(() => new Promise(() => {}) as never);
    const first = render(composerEl({ draftKey: "s1" }));
    await act(async () => {
      fireEvent.paste(textarea(), { clipboardData: { items: [], files: [png()] } });
    });
    expect(await screen.findByText("shot.png")).toBeInTheDocument();
    window.dispatchEvent(new Event("pagehide"));
    first.unmount();

    render(composerEl({ draftKey: "s1" }));
    expect(await screen.findByText("部分草稿附件已失效，请重新添加")).toBeInTheDocument();
  });

  // bfcache 回来时内存里的附件还在，刚才写的卸载标记要撤掉，不能误报失效。
  it("bfcache 恢复（pageshow persisted）会撤掉失效提示标记", async () => {
    vi.mocked(apiFetch).mockImplementationOnce(() => new Promise(() => {}) as never);
    const first = render(composerEl({ draftKey: "s1" }));
    await act(async () => {
      fireEvent.paste(textarea(), { clipboardData: { items: [], files: [png()] } });
    });
    expect(await screen.findByText("shot.png")).toBeInTheDocument();
    window.dispatchEvent(new Event("pagehide"));
    const restore = new Event("pageshow") as PageTransitionEvent;
    Object.defineProperty(restore, "persisted", { value: true });
    window.dispatchEvent(restore);
    first.unmount();

    render(composerEl({ draftKey: "s1" }));
    expect(screen.queryByText("部分草稿附件已失效，请重新添加")).toBeNull();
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
    typeInto("看这张图");
    pressKey({ key: "Enter" });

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
    pressKey({ key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    // 发送之后上传才回来
    await act(async () => {
      finishUpload({ id: sha("a"), size: 8 });
    });
    expect(readDraftAttachments("s1")).toEqual([]);
  });

  // 上传**已经完成**（清单里是内容地址）之后再发送：草稿账要清，但**字节不能删**。
  //
  // 两种附件的寿命不同：图片内联进消息（发完字节就没用了），文本的路径进了消息正文
  // （与转录同寿，删了历史对话里那条路径就永久 404）。所以发送时**不释放服务端引用**
  // ——后端在发送那一刻已经给文本类登记了 `sent:` 永久引用（`attachstore.Pin`），
  // 前端只要别去 `Unref` 就行。
  //
  // 踩过：早先发送时一视同仁 `Unref`，而当时后端只 `Put("")` 不登记引用，于是发出去
  // 的文本附件在索引里消失、`files/` 里留下一个谁都清不掉的孤儿文件。
  it("上传完成后发送：清掉草稿清单，但不释放字节", async () => {
    const onSend = vi.fn(async () => true);
    render(composerEl({ draftKey: "s1", onSend }));
    await act(async () => {
      fireEvent.paste(textarea(), { clipboardData: { items: [], files: [png()] } });
    });
    expect(await screen.findByText("shot.png")).toBeInTheDocument();
    // 等上传落定、清单里出现内容地址。
    await waitFor(() => expect(readDraftAttachments("s1").map((r) => r.id)).toEqual([sha("a")]));

    pressKey({ key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalled());

    // 清单清空（输入框不该留着已经发过的附件）。
    await waitFor(() => expect(readDraftAttachments("s1")).toEqual([]));
    // **但绝不能发 DELETE**：那会把字节连同索引条目一起删掉，而消息里那条路径
    // 还要靠它撑一辈子。
    expect(calls.some((c) => c.url === "/api/attachments" && c.init?.method === "DELETE")).toBe(false);
  });

  // 新对话页的第一条消息会让 store 在发送途中新建会话：草稿键从 `ws:<目录>` 迁到
  // 刚生成的会话 id，Composer 换键重读草稿，把刚发出去的附件从服务端又取回输入框。
  it("新对话页发出带图的首条消息后，图片不残留在输入框里", async () => {
    writeDraft("ws:/work", "看这张图");
    writeDraftAttachments("ws:/work", [
      { id: sha("a"), name: "shot.png", mediaType: "image/png", size: 8, at: Date.now() },
    ]);
    blobs.set(sha("a"), "iVBORw0KGgo=");
    let rerenderWithNewKey: () => void = () => {};
    const onSend = vi.fn(async () => {
      moveDraft("ws:/work", "s-new");
      moveDraftAttachments("ws:/work", "s-new");
      rerenderWithNewKey();
      // 真实链路里 materializeNewChat 之后还要起进程 / 等 WS 握手，换键后的恢复
      // 在这段空档里跑完——这里让出一个宏任务把那段时序带进来。
      await new Promise((resolve) => setTimeout(resolve, 0));
      return true;
    });
    const { rerender } = render(composerEl({ draftKey: "ws:/work", onSend }));
    rerenderWithNewKey = () => rerender(composerEl({ draftKey: "s-new", onSend }));
    expect(await screen.findByText("shot.png")).toBeInTheDocument();

    pressKey({ key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText("shot.png")).toBeNull());
    expect(readDraftAttachments("s-new")).toEqual([]);
  });

  // 同一件事的另一半：换键后的恢复请求还在路上时发送就结束了，晚到的恢复结果
  // 不能再把刚发出去的图片补回输入框。
  it("新对话页发出带图消息时，晚到的草稿恢复不会把图片补回输入框", async () => {
    writeDraft("ws:/work", "看这张图");
    writeDraftAttachments("ws:/work", [
      { id: sha("a"), name: "shot.png", mediaType: "image/png", size: 8, at: Date.now() },
    ]);
    blobs.set(sha("a"), "iVBORw0KGgo=");
    let rerenderWithNewKey: () => void = () => {};
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onSend = vi.fn(async () => {
      // 换键后的恢复请求挂起，模拟慢网。
      vi.mocked(apiFetch).mockImplementationOnce(async () => {
        await gate;
        return { id: sha("a"), data: "iVBORw0KGgo=" };
      });
      moveDraft("ws:/work", "s-new");
      moveDraftAttachments("ws:/work", "s-new");
      rerenderWithNewKey();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return true;
    });
    const { rerender } = render(composerEl({ draftKey: "ws:/work", onSend }));
    rerenderWithNewKey = () => rerender(composerEl({ draftKey: "s-new", onSend }));
    expect(await screen.findByText("shot.png")).toBeInTheDocument();

    pressKey({ key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    await act(async () => {
      release();
      await gate;
    });
    expect(screen.queryByText("shot.png")).toBeNull();
    expect(readDraftAttachments("s-new")).toEqual([]);
  });

  // 用户截图那次的复现时序：新对话页带图首条消息，store 已切到新 id、草稿已搬走，
  // 但 React 还没把新 draftKey 传下来发送就完成了；之后换键渲染、再刷新重挂载，
  // 输入框与草稿都不能再长出刚发出去的正文或图片。
  it("换键渲染晚于发送完成时，带图首条消息的正文与图片都不残留（刷新后也没有）", async () => {
    writeDraft("ws:/work", "看这张图");
    writeDraftAttachments("ws:/work", [
      { id: sha("a"), name: "shot.png", mediaType: "image/png", size: 8, at: Date.now() },
    ]);
    blobs.set(sha("a"), "iVBORw0KGgo=");
    const onSend = vi.fn(async () => {
      moveDraft("ws:/work", "s-new");
      moveDraftAttachments("ws:/work", "s-new");
      useAppStore.setState({ activeId: "s-new", currentWorkspace: "/work" } as never);
      return true;
    });
    try {
      const { rerender, unmount } = render(composerEl({ draftKey: "ws:/work", onSend }));
      expect(await screen.findByText("shot.png")).toBeInTheDocument();
      pressKey({ key: "Enter" });
      await waitFor(() => expect(onSend).toHaveBeenCalled());
      await waitFor(() => expect(readDraft("s-new")).toBe(""));
      expect(readDraftAttachments("s-new")).toEqual([]);

      rerender(composerEl({ draftKey: "s-new", onSend }));
      await waitFor(() => expect(screen.queryByText("shot.png")).toBeNull());
      expect(inputText()).toBe("");

      // 模拟刷新：重挂载后不能再从草稿里恢复出刚发出去的内容 / 图片。
      unmount();
      render(composerEl({ draftKey: "s-new", onSend }));
      expect(inputText()).toBe("");
      expect(screen.queryByText("shot.png")).toBeNull();
    } finally {
      useAppStore.setState({ activeId: null, currentWorkspace: "" } as never);
    }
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
