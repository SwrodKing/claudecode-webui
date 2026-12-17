// 工作区外文件的读取通道（`readFile` / `readBytes` 的 `host` 选项）。
//
// 为什么有这一组：思维链里读写的常常是 `/tmp` 下的临时产物，而飞牛文件管理器只认
// 存储卷、打不开系统盘上的路径——所以工作区外的文件也在右侧栏预览，只是接口换一组
// （`/api/fs/host-read`、`/api/fs/host-blob`）。这几条钉住的是「换的到底是哪一条」：
// 工作区内那条走 `cwd + 相对路径`，工作区外那条走**绝对路径、不带 cwd**。
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.fn(async (_path: string): Promise<unknown> => ({
  path: "/tmp/report.docx",
  size: 3,
  binary: true,
  truncated: false,
  content: "",
}));
const apiFetchBytes = vi.fn(async (_path: string): Promise<ArrayBuffer> => new ArrayBuffer(0));

vi.mock("../lib/runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/runtime")>();
  return { ...actual, apiFetch, apiFetchBytes };
});

const { useSidebarStore } = await import("./useSidebarStore");

beforeEach(() => {
  apiFetch.mockClear();
  apiFetchBytes.mockClear();
  useSidebarStore.setState({ cwd: "/ws" });
});

describe("工作区外文件的读取通道", () => {
  it("readFile(host) 走 /api/fs/host-read，只带绝对路径、不带 cwd", async () => {
    await useSidebarStore.getState().readFile("/tmp/report.docx", { host: true });
    const url = String(apiFetch.mock.calls[0]?.[0]);
    expect(url.startsWith("/api/fs/host-read?")).toBe(true);
    const query = new URL(url, "http://localhost").searchParams;
    expect(query.get("path")).toBe("/tmp/report.docx");
    // 带 cwd 会被后端当成「工作区内那条」的写法；这组接口不认它。
    expect(query.has("cwd")).toBe(false);
  });

  it("readBytes(host) 走 /api/fs/host-blob，同样不带 cwd", async () => {
    await useSidebarStore.getState().readBytes("/tmp/report.docx", { host: true });
    const url = String(apiFetchBytes.mock.calls[0]?.[0]);
    expect(url.startsWith("/api/fs/host-blob?")).toBe(true);
    const query = new URL(url, "http://localhost").searchParams;
    expect(query.get("path")).toBe("/tmp/report.docx");
    expect(query.has("cwd")).toBe(false);
  });

  it("没有工作区时 host 那条照样能读（它不依赖 cwd）", async () => {
    useSidebarStore.setState({ cwd: "" });
    await useSidebarStore.getState().readFile("/tmp/a.md", { host: true });
    expect(String(apiFetch.mock.calls[0]?.[0])).toContain("/api/fs/host-read");
  });

  it("不带 host 时仍是工作区内那条（cwd + 相对路径）", async () => {
    await useSidebarStore.getState().readFile("src/a.ts");
    const url = String(apiFetch.mock.calls[0]?.[0]);
    expect(url.startsWith("/api/fs/file?")).toBe(true);
    const query = new URL(url, "http://localhost").searchParams;
    expect(query.get("cwd")).toBe("/ws");
    expect(query.get("path")).toBe("src/a.ts");
  });
});

// 面板传了自己的 cwd 时以它为准：切工作区的一瞬间 store 的当前目录可能已经换了。
it("readFile 接受显式 cwd，不被 store 的当前目录带偏", async () => {
  useSidebarStore.setState({ cwd: "/ws-b" });
  await useSidebarStore.getState().readFile("src/a.ts", { cwd: "/ws-a" });
  const query = new URL(String(apiFetch.mock.calls[0]?.[0]), "http://localhost").searchParams;
  expect(query.get("cwd")).toBe("/ws-a");
});
