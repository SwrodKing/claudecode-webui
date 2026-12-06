# 提供商与协议

> 从根 AGENTS.md「踩过的坑」拆出。这里的每一条都已在代码里修好——**别改回去**。

## 提供商没有「协议」这个选项（`internal/settings` 的 `ProtocolAnthropic`）

- **对话协议不可配置**：claude CLI 只发 `POST {ANTHROPIC_BASE_URL}/v1/messages`，
  请求体是 Anthropic Messages。没有环境变量、没有控制请求、没有启动参数能把它换成
  OpenAI Chat Completions / OpenAI Responses / Gemini —— 那需要在 CLI 外面做协议翻译。
- **以前的「协议」四选一是个假开关**：`Provider.Protocol` 只影响两件事——拉模型列表的
  地址（`ListingURL`）与鉴权头（`authKind`）——对对话零影响。用户选了
  `openai-completions`，请求照旧打到 `{base}/v1/messages`，对面 404。它摆在 API 地址
  正上方、排最显眼的位置，读起来就是「选了这个就能用这个协议」，这是误导。
  现在字段全删（`Provider` / `ProviderPatch` / `PublicProvider` /
  `gateway.providerRef` / `ModelsResult.protocol`），只留常量 `ProtocolAnthropic`。
  旧 `settings.json` 里的 `protocol` / `api_protocol` 键被 Go 忽略，写盘时消失。
- **预置目录按「能不能对话」筛，不按「能不能拉列表」筛**：`frontend/src/lib/providerCatalog.ts`
  只收录 Anthropic 兼容端点。原生非 Anthropic 的（OpenAI / xAI / Groq / Mistral /
  Gemini / Bedrock / Azure / Together / Cerebras / NVIDIA / HuggingFace / Meta /
  ant-ling / kimi-coding / cloudflare-workers-ai 等 19 个）**已整批删除**——
  留着它们等于在下拉里摆一堆选中后必然 404 的项，`chatCompatible` 那个标记也是
  同一类谎话（标 false 但照样能被选中、能保存）。想接这类模型只有两条路：
  服务商自己提供 `/anthropic` 端点，或用户自架中转。
- **列表地址与对话地址必须同源**：`stripVersionSuffix` 一处剥 `/v1`，`ChatBaseURL` 与
  `ListBaseURL` 都走它。以前只有对话剥、列表对 anthropic 不剥，于是「列表拉得到、
  对话 404」（或反过来）取决于用户填的地址带不带 `/v1`。现在填不填都一样。
  `ListingURL` 因此只剩一个签名 `(baseURL, override)`，override 仍然原样拼。
- **列表路径要按候选依次试，不能只拼 `{base}/v1/models`**（`listingCandidates`）：
  Anthropic 兼容端点把**对话**放在 `/anthropic`、`/apps/anthropic` 这类子路径上，
  而**模型列表**在同一主机根。实测（2026-11）：DeepSeek / Moonshot / MiniMax / 小米
  的 `/anthropic/v1/models` 都是 404（DeepSeek 带真密钥复现），真正的列表在
  `/v1/models`；百炼 coding 的 base 是 `/apps/anthropic`，列表也在主机根；Copilot 是
  `/models`；智谱（`api.z.ai` / `open.bigmodel.cn`）连主机根 `/v1/models` 都没有，
  列表在 `/api/paas/v4/models`（Coding Plan 是 `/api/coding/paas/v4/models`）。
  所以顺序是「base 底下 → 主机 `/v1/models` → 主机 `/models` → 按主机登记的
  `hostListingPaths`」，**用户填了 `models_path` 时以它为准**（先按 API 地址拼、
  再按主机根拼一次——手填 `/v1/models` 在 `…/anthropic` 这类 base 上也要能用，
  否则那个输入框等于摆设），但不再去猜别的路径名。以前只拼一条，
  预置里一半提供商「获取模型列表」永远失败，界面只说「未能获取模型列表」。
  - **单条候选有自己的 3 秒上限**（`perListingTimeout`）：候选最多 5 条，整体预算
    只有 15 秒，一条不响应的路径就能把后面的候选全变成 `context deadline exceeded`
    ——「点一下转 15 秒然后请求失败」，比不修还差。单条超时只跳过这一条（后面继续问），
    只有**调用方的 ctx** 到期才算 `deadline`。
  - **401 的处理要分 base 有没有子路径**：子路径 base 上「路径不存在」也可能回 401
    （MiniMax 的 `/anthropic/*` 实测如此），当场判鉴权失败会把一把有效密钥说成无效；
    只有主机根的 base 才「401 即结论」，当场换另一种头重试一次（单地址时代的兜底）。
  - **「鉴权失败」的结论要求每条候选都被拒**（`allAuthRejected`）：某条 401 + 别的
    404 只能说明「不知道列表在哪」，交给对话探测回答「地址+凭据」。同理
    **每条候选都栽在网络层**（`netFailed`，DNS / 证书 / 连接被拒）时直接报网络故障，
    不要落到对话探测（白等 15 秒，原因还会变成 POST 的错误）。
  - 失败时 `attempts` 要把每条路径的状态与说明都带上（前端逐条列出来），
    只报最后一条的话，用户看不出「列表不在对话 base 底下」这件事。
- **鉴权按「认证方式」只发一个头**（`doAuth`）：`x-api-key` 与 `Authorization: Bearer`
  是二选一，由 `Provider.Auth` 决定——同一把密钥两个头都塞会让这个选择失去意义，也与对话
  路径不一致（CLI 只发一个头）。**只有拉列表 / 探测时**才在被 401/403 拒后换另一种头重试
  一次，结论经 `AuthInfo.SwitchedTo`（探测是 `ProbeResult.auth_switched_to`）带回界面，
  提示用户把「认证方式」改过来——对话没有重试的机会。
  Gemini 的 `x-goog-api-key` 随协议一起删掉了。
- **`context_window` 是对象时取 `supported` 的最大值、不是 `default`**（`contextLengthOf`）：
  wb2api 这类网关对每个模型都回
  `"context_window":{"default":300000,"supported":[300000,1000000]}`，
  `default` 是「客户端没声明窗口时网关替你选哪一档」，`supported` 的最大值才是模型能力
  上限。拿 default 当容量会把 1M 的模型记成 300K，这条值再经 `settings.Env()` 注入
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS`，CLI 就按 300K 提前压缩——界面上只是显示小了一档，
  行为上却真的少了一半上下文。`supported` 缺失或不是数组时才退回 `default`（有的网关只
  报档位不报上限）。
  - 对照 DSH：`dsh-llm-pi-ai/src/discovery.ts` 的 `capacity()` **只认标量**，对象一律当
    「没声明」，于是回落到它自己的 `DEFAULT_CONTEXT_WINDOW = 1_000_000`——它显示 1M 不是
    因为解析对了，而是默认值碰巧等于上限。所以「DSH 显示 1M」不能作为我们解析正确的证据。
  - 同一份响应里 `context_length` / `limit.context` 这类**标量**优先于对象形态，
    它们的语义就是上限。

