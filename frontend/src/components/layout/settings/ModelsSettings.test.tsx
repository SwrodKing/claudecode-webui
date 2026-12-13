import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ModelsSettings } from "./ModelsSettings";
import { useAppStore } from "../../../store/useAppStore";

// 模型页是左侧栏功能区的一整页视图（FeaturePage），所以这里直接渲染页面本体。
//
// 凭证类输入框（API 地址 / 密钥）必须在第一帧就带上忽略标记：
// 只靠 MutationObserver 会晚一步，1Password 会先弹出填充浮层。
describe("模型页凭证输入框的自动填充", () => {
  beforeEach(() => {
    useAppStore.setState({
      settings: {
        providers: [
          {
            id: "gw",
            name: "网关",
            protocol: "anthropic-messages",
            base_url: "https://gw.example",
            models: [],
            model_meta: {},
          },
        ],
        selected: { provider: "gw", model: "", effort: "" },
        permission_mode: "default",
        locale: "zh",
        font_size: 15,
      } as never,
      info: null,
      settingsSaving: false,
    });
  });

  // 页面里可能有拉模型列表之类的请求；这里把 fetch 打桩，免得它们的 setState
  // 落在 act 之外。
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("API 地址与 API 密钥都带 data-1p-ignore / autocomplete=off", async () => {
    await act(async () => {
      render(<ModelsSettings />);
    });
    const url = await screen.findByPlaceholderText("https://api.deepseek.com/anthropic");
    expect(url.getAttribute("autocomplete")).toBe("off");
    expect(url.getAttribute("data-1p-ignore")).toBe("true");
    expect(url.getAttribute("data-lpignore")).toBe("true");

    const key = screen.getByPlaceholderText("未设置");
    expect(key.getAttribute("data-1p-ignore")).toBe("true");
    expect(["off", "new-password"]).toContain(key.getAttribute("autocomplete"));
    // 明文显示：填密钥的人要能自己核对粘贴结果，不能遮成圆点。
    expect(key.getAttribute("type")).toBe("text");
  });

  // 密钥只看「是否已设置」：脱敏串会在截图/录屏里流出密钥的尾巴，同样不该出现。
  it("已保存的 API 密钥只提示「已设置」，不回显脱敏串", async () => {
    useAppStore.setState({
      settings: {
        providers: [
          {
            id: "gw",
            name: "网关",
            protocol: "anthropic-messages",
            base_url: "",
            api_key_set: true,
            api_key_masked: "sk-gw••••••1234",
            models: [],
            model_meta: {},
          },
        ],
        selected: { provider: "gw", model: "", effort: "" },
        permission_mode: "default",
        locale: "zh",
        font_size: 15,
      } as never,
      info: null,
      settingsSaving: false,
    });
    await act(async () => {
      render(<ModelsSettings />);
    });
    const key = await screen.findByPlaceholderText("已设置（留空不修改）");
    expect(key.getAttribute("placeholder")).not.toContain("sk-gw");
    expect(screen.queryByText(/sk-gw/)).toBeNull();
    expect(screen.queryByDisplayValue(/sk-gw/)).toBeNull();
  });

  it("手动添加的模型默认勾上「支持图片输入」", async () => {
    await act(async () => {
      render(<ModelsSettings />);
    });
    const manual = await screen.findByPlaceholderText("手动添加模型 ID");
    await act(async () => {
      fireEvent.change(manual, { target: { value: "my-model" } });
    });
    await act(async () => {
      fireEvent.keyDown(manual, { key: "Enter" });
    });
    // 展开该模型的能力设置
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /my-model/ }));
    });
    expect(screen.getByRole("checkbox", { name: /支持图片输入/ })).toBeChecked();
  });

  // 子代理模型是**每个提供商**各一个：子代理与主对话共用 baseURL 与密钥，
  // 跨提供商的模型名在这里没有意义。
  it("每个提供商可以从已添加的模型里选一个作为子代理模型", async () => {
    const saveSettings = vi.fn(async () => true);
    useAppStore.setState({
      settings: {
        providers: [
          {
            id: "gw",
            name: "网关",
            base_url: "https://gw.example",
            models: ["m1", "m2"],
            model_meta: {},
          },
        ],
        selected: { provider: "gw", model: "m1", effort: "" },
        permission_mode: "default",
        locale: "zh",
        font_size: 15,
      } as never,
      saveSettings: saveSettings as never,
      settingsSaving: false,
    });
    await act(async () => {
      render(<ModelsSettings />);
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "子代理模型" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("option", { name: "m2" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存" }));
    });
    expect(saveSettings).toHaveBeenCalledWith({
      providers: [expect.objectContaining({ subagent_model: "m2" })],
    });
  });

  // 「获取可用模型」从内联小面板改成弹窗（选择区要拿到整块高度，几十条目录在
  // 卡片里那条 max-h-52 里根本看不清），并用全选/取消全选。
  describe("获取可用模型的弹窗", () => {
    const catalog = () =>
      new Response(
        JSON.stringify({
          models: [
            { id: "cn:hy4std", context_length: 960000, display_name: "Hy4" },
            { id: "cn:hy4flash-free", context_length: 960000, display_name: "Hy4 flash" },
            { id: "global:hy4std", context_length: 960000, display_name: "Hy4" },
          ],
          attempts: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    it("点「获取可用模型」弹出弹窗，全选只作用于筛选结果，确认后只加勾选的", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => (String(input).includes("/api/settings/models") ? catalog() : new Response("{}", { status: 200 }))),
      );
      await act(async () => {
        render(<ModelsSettings />);
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /获取可用模型/ }));
      });

      const dialog = await screen.findByRole("dialog", { name: "选择模型" });
      expect(dialog).toBeInTheDocument();
      // 三条都没加过 → 默认全不勾，按钮是「全选」
      const all = screen.getByRole("button", { name: "全选" });
      await act(async () => {
        fireEvent.click(all);
      });
      expect(screen.getByText("已选 3 个")).toBeInTheDocument();

      // 取消全选清空
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "取消全选" }));
      });
      expect(screen.getByText("已选 0 个")).toBeInTheDocument();

      // 搜 "flash" 后全选：只该勾上命中筛选的那一条
      await act(async () => {
        fireEvent.change(screen.getByLabelText("搜索模型"), { target: { value: "flash" } });
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "全选" }));
      });
      expect(screen.getByText("已选 1 个")).toBeInTheDocument();

      // 清空搜索后再点全选：这次补齐其余两条
      await act(async () => {
        fireEvent.change(screen.getByLabelText("搜索模型"), { target: { value: "" } });
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "全选" }));
      });
      expect(screen.getByText("已选 3 个")).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "添加所选" }));
      });
      // 弹窗关闭，三条都进了提供商的模型列表
      expect(screen.queryByRole("dialog", { name: "选择模型" })).toBeNull();
      for (const id of ["cn:hy4std", "cn:hy4flash-free", "global:hy4std"]) {
        expect(screen.getByText(id)).toBeInTheDocument();
      }
    });

    // 已经在列表里的模型默认勾上：否则「再点一次获取」等于把原有选择清零。
    it("已添加的模型在弹窗里默认勾选", async () => {
      useAppStore.setState({
        settings: {
          providers: [{ id: "gw", name: "网关", base_url: "https://gw.example", models: ["cn:hy4std"], model_meta: {} }],
          selected: { provider: "gw", model: "", effort: "" },
          permission_mode: "default",
          locale: "zh",
          font_size: 15,
        } as never,
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => (String(input).includes("/api/settings/models") ? catalog() : new Response("{}", { status: 200 }))),
      );
      await act(async () => {
        render(<ModelsSettings />);
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /获取可用模型/ }));
      });
      expect(await screen.findByRole("dialog", { name: "选择模型" })).toBeInTheDocument();
      expect(screen.getByText("已选 1 个")).toBeInTheDocument();
    });
  });

  // 选预置只该填「这家是谁、端点在哪」：模型留到获取时逐条挑（对齐 DSH）。
  // 以前一选预置就把整份目录灌进表单，几十条里有一堆未必开通、也没人用的模型。
  it("选预置只填端点，不预填模型", async () => {
    await act(async () => {
      render(<ModelsSettings />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "预置提供商" }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("option", { name: "Xiaomi" }));
    });

    expect(screen.getByDisplayValue("https://api.xiaomimimo.com/anthropic")).toBeInTheDocument();
    // 模型一条都不该被预填：没有模型行，计数是 0
    expect(screen.queryByText("mimo-v2.6-pro")).toBeNull();
    // 两张卡片（原有的 gw + 新建的 Xiaomi）都是 0 个模型
    expect(screen.getAllByText("0 个模型")).toHaveLength(2);
  });

  // 没填密钥或地址时端点是问不出东西的（只会回 401 / 地址不合法），
  // 这时「获取可用模型」直接用本地预置目录，且不向后端发请求。
  it("缺密钥时从本地预置目录取候选，不请求端点", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => {
      render(<ModelsSettings />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "预置提供商" }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("option", { name: "Xiaomi" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /获取可用模型/ }));
    });

    expect(await screen.findByRole("dialog", { name: "选择模型" })).toBeInTheDocument();
    expect(screen.getByText(/本地预置目录/)).toBeInTheDocument();
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes("/api/settings/models"))).toBe(false);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "全选" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "添加所选" }));
    });
    for (const id of ["mimo-v2.6-flash", "mimo-v2.6-pro", "mimo-v2.6-pro-ultraspeed"]) {
      expect(screen.getByText(id)).toBeInTheDocument();
    }
  });

  // 认证方式跟着预置走：同一把密钥放进哪个头由端点决定，选预置就该预选对。
  it("选预置后认证方式跟着切换", async () => {
    await act(async () => {
      render(<ModelsSettings />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "预置提供商" }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("option", { name: "Xiaomi" }));
    });
    // Bearer 预置会自动展开高级设置；文案固定，展开与否看 aria-expanded。
    const advanced = screen.getByRole("button", { name: "高级设置（认证方式）" });
    if (advanced.getAttribute("aria-expanded") !== "true") {
      await act(async () => {
        fireEvent.click(advanced);
      });
    }
    const trigger = screen.getByRole("button", { name: "认证方式" });
    expect(trigger.textContent).toContain("Bearer");
  });

  // 对话请求由 CLI 发出、没有换头重试的机会：验证发现「换个头才成功」必须
  // 写回配置，否则界面上写着条绿字，下一次对话照旧 401。
  it("验证模型提示要换认证方式时，自动改配置并提示保存", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("/api/settings/verify")) {
          return new Response(
            JSON.stringify({
              ok: true,
              endpoint: "https://relay.example",
              method: "POST /v1/messages",
              status: 200,
              latency_ms: 5,
              detail: "模型 deepseek-flash 可用（Bearer 认证）",
              auth_switched_to: "bearer",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );
    await act(async () => {
      render(<ModelsSettings />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
    });
    // 手填一个模型，再点它的验证按钮（对话级验证只认具体模型）。
    const manual = screen.getByPlaceholderText("手动添加模型 ID");
    await act(async () => {
      fireEvent.change(manual, { target: { value: "deepseek-flash" } });
    });
    await act(async () => {
      fireEvent.keyDown(manual, { key: "Enter" });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "验证模型" }));
    });
    expect(await screen.findByText(/认证方式已改成 Bearer/)).toBeTruthy();
    const advanced = screen.getByRole("button", { name: "高级设置（认证方式）" });
    if (advanced.getAttribute("aria-expanded") !== "true") {
      await act(async () => {
        fireEvent.click(advanced);
      });
    }
    expect(screen.getByRole("button", { name: "认证方式" }).textContent).toContain("Bearer");
  });

  // 自定义中转没有地址就没有可问的端点：获取按钮该禁用。密钥不拦——
  // 本机匿名中转是合法的。
  it("自定义提供商没填地址时禁用获取与测试", async () => {
    await act(async () => {
      render(<ModelsSettings />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
    });
    expect(screen.getByRole("button", { name: /获取可用模型/ })).toBeDisabled();

    // 只填地址、不填密钥：恢复（匿名中转合法）
    const url = screen.getByPlaceholderText("https://api.deepseek.com/anthropic");
    await act(async () => {
      fireEvent.change(url, { target: { value: "https://relay.example" } });
    });
    expect(screen.getByRole("button", { name: /获取可用模型/ })).not.toBeDisabled();
  });

  // 预置端点缺密钥时仍能挑模型：获取走本地预置目录，不需要端点做任何事。
  it("预置缺密钥时获取仍走本地目录", async () => {
    await act(async () => {
      render(<ModelsSettings />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "预置提供商" }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("option", { name: "Xiaomi" }));
    });
    expect(screen.getByRole("button", { name: /获取可用模型/ })).not.toBeDisabled();
  });

  // 验证是唯一会真的发对话请求的地方：失败原因必须留在那一行，而不是弹个 toast
  // 就消失——用户要照它去改地址/密钥/认证方式。
  //
  // 且**要说人话**：后端 `detail` 是「模型 X 不可用：<原始 JSON>」，原样贴出来
  // 是一坨转义过的 JSON（用户截图报的就是这个）。现在走对话里同一张
  // `ApiErrorCard`，字段拆开摆。
  it("验证模型失败时在行内拆成字段", async () => {
    const gateway429 = {
      code: 6004,
      msg: "您的使用量已超出频率限制，请稍后再试。",
      requestId: "01a2563721d403dc0a4ded43c843baa8",
      resetAt: 1796788840,
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("/api/settings/verify")) {
          return new Response(
            JSON.stringify({
              ok: false,
              endpoint: "https://relay.example",
              method: "POST /v1/messages",
              status: 429,
              latency_ms: 12,
              detail: "模型 v-model 不可用：{\"code\":6004,\"msg\":\"您的使用量已超出频率限制，请稍后再试。\"}",
              // 后端另给的一份完整响应体：`detail` 里那份被截到 200 字符，JSON 早断了。
              raw: JSON.stringify(gateway429),
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("{}", { status: 200 });
      }),
    );
    await act(async () => {
      render(<ModelsSettings />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
    });
    const manual = screen.getByPlaceholderText("手动添加模型 ID");
    await act(async () => {
      fireEvent.change(manual, { target: { value: "v-model" } });
    });
    await act(async () => {
      fireEvent.keyDown(manual, { key: "Enter" });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "验证模型" }));
    });
    // 人话、状态码、业务码、请求 id 都在；转义过的 JSON 与键名不在。
    expect(await screen.findByText(/您的使用量已超出频率限制/)).toBeTruthy();
    expect(screen.getByText("HTTP 429")).toBeTruthy();
    expect(screen.getByText("6004")).toBeTruthy();
    expect(screen.getByText("01a2563721d403dc0a4ded43c843baa8")).toBeTruthy();
    expect(document.body.textContent).not.toContain('"code"');
    expect(document.body.textContent).not.toContain("\\");
  });

  // 验证要发一次真实请求、手机上那颗图标又在整页视图中间：光看图标从时钟变回勾
  // 太不明显，结果必须补一条 toast 说「这次点按有结果」。失败也弹——行内说明
  // 照样留着（用户要照着改），toast 只是那一下的回执。
  describe("验证模型的 toast 回执", () => {
    const stubVerify = (result: Record<string, unknown>) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          if (String(input).includes("/api/settings/verify")) {
            return new Response(JSON.stringify({ endpoint: "", method: "POST /v1/messages", status: 200, latency_ms: 0, ...result }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response("{}", { status: 200 });
        }),
      );
    };

    const verifyOnce = async (model: string) => {
      await act(async () => {
        render(<ModelsSettings />);
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
      });
      const manual = screen.getByPlaceholderText("手动添加模型 ID");
      await act(async () => {
        fireEvent.change(manual, { target: { value: model } });
      });
      await act(async () => {
        fireEvent.keyDown(manual, { key: "Enter" });
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "验证模型" }));
      });
    };

    beforeEach(() => {
      act(() => useAppStore.getState().clearToast());
    });

    it("成功时弹一条「可用」并带延迟", async () => {
      stubVerify({ ok: true, status: 200, latency_ms: 42, detail: "模型 v-model 可用" });
      await verifyOnce("v-model");
      expect(useAppStore.getState().toast?.text).toContain("模型 v-model 可用");
      expect(useAppStore.getState().toast?.text).toContain("42ms");
    });

    it("失败时同样弹一条，行内卡片不撤", async () => {
      stubVerify({
        ok: false,
        status: 429,
        latency_ms: 12,
        detail: "模型 v-model 不可用：{\"code\":6004,\"msg\":\"您的使用量已超出频率限制\"}",
        raw: JSON.stringify({ code: 6004, msg: "您的使用量已超出频率限制", resetAt: 1796788840 }),
      });
      await verifyOnce("v-model");
      // toast 只放一句话（摘要），完整字段留给行内那张卡片——把 200 字符的
      // JSON 塞进 toast 就是用户截图里那条溢出半屏的橙色条。
      const toast = useAppStore.getState().toast?.text ?? "";
      expect(toast).toContain("您的使用量已超出频率限制");
      expect(toast).not.toContain("{");
      expect(toast.length).toBeLessThan(200);
      expect(await screen.findByText(/您的使用量已超出频率限制/)).toBeTruthy();
    });

    // 认证类错误的正文常回显密钥的一部分「帮忙排查」，那是凭据。摘要走
    // `apiErrorSummary`（认证类给固定文案），**不能**退回 `detail` ——那正是
    // 把密钥从载荷前面那半句捞回来的入口。
    it("认证类失败时 toast 与行内都不回显密钥", async () => {
      stubVerify({
        ok: false,
        status: 401,
        latency_ms: 8,
        detail: '模型 v-model 不可用：{"error":{"type":"authentication_error","message":"invalid x-api-key sk-ant-SECRET"}}',
        raw: '{"error":{"type":"authentication_error","message":"invalid x-api-key sk-ant-SECRET"}}',
      });
      await verifyOnce("v-model");
      expect(useAppStore.getState().toast?.text).toContain("认证失败");
      expect(document.body.textContent).not.toContain("SECRET");
      expect(document.body.textContent).not.toContain("sk-ant");
    });
  });

  // 卡片头部只读标题（ID 与显示名的编辑挪进了展开区）。头部必须回答「这是哪家」：
  // 显示名优先、留空就回落到 ID——与保存时的回落（`buildProviderPatches` 的
  // `name || id`、后端 `mergeProviders`）同一套规则。
  describe("卡片头部与身份字段", () => {
    const settingsWith = (provider: Record<string, unknown>) =>
      ({
        providers: [{ base_url: "https://gw.example", models: [], model_meta: {}, ...provider }],
        selected: { provider: String(provider.id ?? "gw"), model: "", effort: "" },
        permission_mode: "default",
        locale: "zh",
        font_size: 15,
      }) as never;

    it("显示名留空时头部显示提供商 ID", async () => {
      useAppStore.setState({ settings: settingsWith({ id: "workbuddy", name: "" }), info: null, settingsSaving: false });
      await act(async () => {
        render(<ModelsSettings />);
      });
      const header = screen.getByRole("button", { name: "收起提供商" }).parentElement as HTMLElement;
      expect(header.textContent).toBe("workbuddy0 个模型");
      // 显示名输入框的占位符也回落成 ID，用户能看出「空着就是它」。
      expect(screen.getByLabelText("显示名").getAttribute("placeholder")).toBe("workbuddy");
    });

    it("有显示名时头部只显示显示名", async () => {
      useAppStore.setState({ settings: settingsWith({ id: "workbuddy", name: "中转网关" }), info: null, settingsSaving: false });
      await act(async () => {
        render(<ModelsSettings />);
      });
      const header = screen.getByRole("button", { name: "收起提供商" }).parentElement as HTMLElement;
      expect(header.textContent).toContain("中转网关");
      // 头部只有一个名字：ID 不再跟着重复一遍（它在展开区的输入框里）。
      expect(header.textContent).not.toContain("workbuddy");
    });

    // ID 是配置键：后端按它匹配旧记录，改 ID 等于删旧建新、密钥跟不过去。
    // 所以保存后连输入框都不留，而不是给一个「看着能改、其实改不了」的只读框。
    it("已保存的卡片没有提供商 ID 输入框", async () => {
      useAppStore.setState({ settings: settingsWith({ id: "gw", name: "网关" }), info: null, settingsSaving: false });
      await act(async () => {
        render(<ModelsSettings />);
      });
      expect(screen.queryByText("提供商 ID（必填）")).toBeNull();
      expect(screen.queryByLabelText("提供商 ID")).toBeNull();
      expect(screen.getByLabelText("显示名")).toHaveValue("网关");
    });

    it("新建提供商的 ID 可编辑，空值时提示必填", async () => {
      useAppStore.setState({ settings: settingsWith({ id: "gw", name: "网关" }), info: null, settingsSaving: false });
      await act(async () => {
        render(<ModelsSettings />);
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "添加提供商" }));
      });
      const idInput = screen.getByLabelText("提供商 ID");
      expect(idInput).toHaveValue("");
      expect(idInput.getAttribute("aria-required")).toBe("true");
      // 空 ID 时「添加」后的保存会被拦下，提示里点名 ID 必填。
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "保存" }));
      });
      expect(await screen.findByText(/提供商 ID 不能为空/)).toBeInTheDocument();
    });
  });

  // 右侧那圈空白：右内边距给在**滚动容器自己**身上，不能留在外层
  // `SETTINGS_PANE_FLEX`（否则滚动条停在离面板右沿 16/32px 处，看着像多画了一条）。
  it("右内边距长在滚动容器上，滚动条贴着面板右沿", async () => {
    await act(async () => {
      render(<ModelsSettings />);
    });
    const scroller = document.querySelector(".dsh-scroll") as HTMLElement;
    const classes = scroller.className.split(/\s+/);
    expect(classes).toContain("pr-4");
    expect(classes).toContain("md:pr-6");
  });
});
