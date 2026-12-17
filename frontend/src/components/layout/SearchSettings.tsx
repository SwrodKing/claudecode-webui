// 「设置 → MCP → 内置搜索」：搜索与抓取的配置。
//
// 它和下面那些 MCP server 不是一回事：这里配的是本应用自带的
// `ccweb mcp-web` 子命令，由它去调网关的 /search 与 /fetch。
// 一次搜索是一次 HTTP 请求，不额外花模型回合；密钥与对话用的分开填。
//
// **这一块没有「注册 / 移除」，也没有单独的启停开关**：这条服务与自动化任务、
// 内置浏览器一样由后端维护（`EnsureSearchMCP`），而且它**永远注册**——没填密钥
// 也能搜，只是落到免费引擎（DuckDuckGo / Bing）。以前注册按钮与一个
// `search_enabled` 布尔同时存在，同一份配置有了三个入口，删完设置里还写着
// 「已启用」而工具已经没了——那正是要避免的状态。
//
// 密钥不再是开关：填了 = 主路用 DeepSeek（有模型向摘要），没填 = 免费档。
// 所以文案不能说「未配置密钥 = 不可用」，那是免费兜底之前的说法。
import { useEffect, useState } from "react";
import { NO_AUTOFILL } from "../../lib/autofill";
import { useT } from "../../lib/i18n";
import { useSearchStore } from "../../store/useSearchStore";
import { Button } from "../common/Button";
import { Select } from "../common/Select";
import { Collapsible } from "../common/Collapsible";
import { IconAlert, IconGlobe, IconTrash } from "../common/Icons";

const inputClass =
  "w-full rounded-lg border border-line-strong bg-canvas px-2.5 py-1.5 text-[12.5px] text-ink outline-none placeholder:text-faint focus-visible:border-brand/60";

export function SearchSettings() {
  const t = useT();
  const status = useSearchStore((s) => s.status);
  const error = useSearchStore((s) => s.error);
  const busy = useSearchStore((s) => s.busy);
  const testing = useSearchStore((s) => s.testing);
  const test = useSearchStore((s) => s.test);
  const load = useSearchStore((s) => s.load);
  const save = useSearchStore((s) => s.save);
  const runTest = useSearchStore((s) => s.runTest);

  const [base, setBase] = useState("");
  const [count, setCount] = useState("10");
  const [key, setKey] = useState("");
  const [market, setMarket] = useState("");

  useEffect(() => {
    void load();
  }, [load]);

  // 只在后端状态变化时回填（保存/注册后都会拿到新状态）；
  // 密钥框永远留空——它只用于「换一把新的」，回填明文既无必要也不安全。
  // 标签旁也不显示脱敏串：截图、录屏、共享屏幕时那几个尾巴同样是泄漏，
  // 「已保存，留空则不修改」这个 placeholder 已经说明了一切。
  useEffect(() => {
    if (!status) return;
    setBase(status.base_url);
    setCount(String(status.search_count));
    setMarket(status.search_bing_market ?? "");
  }, [status]);

  const ready = status?.search_api_key_set ?? false;

  // 折叠成一行时要能看出「现在是什么状态」：否则收起来之后既不知道配没配好，
  // 用户还得点开确认一遍，省空间的代价就白付了。
  //
  // 只报用户能改变的那件事（有没有密钥 / 是不是被停用）：
  //  - 不报「已注册」——注册由后端维护，用户既改不了也不该关心（填了密钥就会注册，
  //    这是同一件事的两种说法）；
  //  - 状态还没读到时不写「未配置」——那是把「不知道」说成了「没配」。
  // 「已停用」必须留着：它和「没密钥」是两个不同的答案——前者是用户亲手关的、
  // 点一下就能恢复，后者只是降级到免费档。混成一句话，用户就查不到
  // 「搜索为什么没了」。
  //
  // 「没密钥」不是错误态：那时搜索照样能用（免费引擎兜底），只是结果质量低一档。
  // 写成「未配置密钥」会让人以为搜索坏了，于是去填一个他其实不需要的密钥。
  const summary = status
    ? [
        ...(status.disabled
          ? [t("已停用", "Disabled")]
          : ready
            ? [t("已就绪", "Ready")]
            : [t("免费引擎兜底", "Free engines only")]),
        ...(error ? [t("出错", "Error")] : []),
      ].join(" · ")
    : "";

  const submit = async () => {
    const n = Number.parseInt(count, 10);
    if (!Number.isFinite(n) || n < 1 || n > 50) {
      useSearchStore.getState().setError(t("结果条数必须在 1–50 之间", "Result count must be between 1 and 50"));
      return;
    }
    await save({
      base_url: base,
      count: n,
      api_key: key.trim() ? key.trim() : undefined,
      search_bing_market: market,
    });
    setKey("");
  };

  return (
    // 折叠成一行：这块是「设置 → MCP」页最上面的一块，但它只有配好之后才需要动，
    // 平时占掉的大半屏把下面的服务列表推到了看不见的地方（手机上尤其明显）。
    // 用库里已有的 Collapsible（与工具卡片、思考过程同一套外观与键盘行为）。
    //
    // **标题行右侧没有启停开关**：填了密钥就是启用、清空就是关掉，那颗按钮与
    // 表单里的「保存 / 清除密钥」是同一件事的第三种说法（见下面的说明文字）。
    <div className="mb-5">
      <Collapsible
        title={t("内置搜索（DeepSeek + 免费引擎）", "Built-in search (DeepSeek + free engines)")}
        icon={<IconGlobe size={13} />}
        summary={summary}
        tone="muted"
      >
        <p className="mb-2 text-[11px] leading-relaxed text-muted">
          {t(
            "搜索与抓取都优先走 DeepSeek，部分中转或反代也支持 DeepSeek 搜索端点；没填密钥或调用失败时自动降级到免费引擎（DuckDuckGo / Bing 搜索、直连抓取）。",
            "Search and fetch both prefer DeepSeek — some relays/proxies also support the DeepSeek search endpoint; without a key or on failure they fall back to free engines (DuckDuckGo / Bing) and a direct fetch.",
          )}
        </p>

        {error && (
          <div className="mb-2 flex items-start gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-danger dark:border-rose-900/60 dark:bg-rose-950/30">
            <IconAlert size={12} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        <div className="grid gap-2 md:grid-cols-2">
          <label className="block md:col-span-2">
            <span className="mb-1 block text-[11px] text-muted">{t("网关基地址", "API base URL")}</span>
            <input
              {...NO_AUTOFILL}
              className={`${inputClass} font-mono`}
              value={base}
              disabled={busy}
              onChange={(e) => setBase(e.target.value)}
              placeholder="https://api.deepseek.com/v1/tools"
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] text-muted">{t("搜索密钥", "Search API key")}</span>
            {/* 明文显示：密钥要自己核对粘贴结果，遮成圆点反而没法确认。
                已保存的密钥不回显（placeholder 只说「已保存」），所以它只是一个
                输入框、不是密码表单；自动填充仍由 NO_AUTOFILL 挡掉。 */}
            <input
              {...NO_AUTOFILL}
              className={`${inputClass} font-mono`}
              type="text"
              value={key}
              disabled={busy}
              onChange={(e) => setKey(e.target.value)}
              placeholder={status?.search_api_key_set ? t("已保存，留空则不修改", "Saved — leave empty to keep") : "sk-..."}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] text-muted">{t("结果条数（1–50）", "Results per search (1–50)")}</span>
            <input className={inputClass} value={count} disabled={busy} onChange={(e) => setCount(e.target.value)} inputMode="numeric" />
          </label>
          {/* 地区只对免费档有意义：DeepSeek 的 Search API 没有地区参数。
              放在这里的原因不是「顺手」，而是免费档出问题的头号原因是
              mkt 与语言不匹配 → Bing 稳定返回 0 条，用户只能靠这个下拉修。 */}
          <label className="block md:col-span-2">
            <span className="mb-1 block text-[11px] text-muted">
              {t("搜索地区（只影响免费引擎）", "Search region (free engines only)")}
            </span>
            <Select
              value={market}
              disabled={busy}
              onChange={setMarket}
              ariaLabel={t("搜索地区", "Search region")}
              className="w-full"
              options={[
                { value: "", label: t("自动（跟随界面语言）", "Auto (follow UI language)") },
                { value: "zh-CN", label: t("中国大陆（zh-CN）", "China (zh-CN)") },
                { value: "en-US", label: t("美国 / 英语（en-US）", "US / English (en-US)") },
                { value: "ja-JP", label: t("日本（ja-JP）", "Japan (ja-JP)") },
                { value: "ko-KR", label: t("韩国（ko-KR）", "Korea (ko-KR)") },
                { value: "ru-RU", label: t("俄语（ru-RU）", "Russian (ru-RU)") },
                { value: "de-DE", label: t("德语（de-DE）", "German (de-DE)") },
                { value: "fr-FR", label: t("法语（fr-FR）", "French (fr-FR)") },
                { value: "es-ES", label: t("西班牙语（es-ES）", "Spanish (es-ES)") },
                { value: "pt-BR", label: t("葡语（pt-BR）", "Portuguese (pt-BR)") },
              ]}
            />
            <span className="mt-1 block text-[10.5px] leading-relaxed text-faint">
              {t("选错时 Bing 可能一条都不给；不确定就留「自动」。", "A wrong pick can make Bing return nothing; leave it on Auto unless results look off.")}
            </span>
          </label>
        </div>

        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button size="sm" variant="primary" disabled={busy} onClick={() => void submit()}>
            {t("保存", "Save")}
          </Button>
          {/* 没填密钥也能测：那时测的是免费档通不通。禁用的话，没密钥的用户
              永远点不下去，也就永远不知道兜底到底能不能用。 */}
          <Button size="sm" variant="secondary" disabled={testing || busy} onClick={() => void runTest()}>
            {testing ? t("测试中…", "Testing…") : t("测试连接", "Test connection")}
          </Button>
          {status?.search_api_key_set && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void save({ clear_key: true })}
              icon={<IconTrash size={12} />}
            >
              {t("清除密钥", "Clear key")}
            </Button>
          )}
          {test && (
            <span className={`text-[11px] ${test.ok ? "text-muted" : "text-danger"}`}>
              {test.ok
                ? t(
                    `连接正常${test.engine ? `（${test.engine}）` : ""} · ${test.count ?? 0} 条结果 · ${test.latency_ms}ms`,
                    `OK${test.engine ? ` (${test.engine})` : ""} · ${test.count ?? 0} results · ${test.latency_ms}ms`,
                  )
                : test.error}
            </span>
          )}
        </div>

        {/* 这里只说「现在是什么状态 / 还能怎么改」，不再解释注册细节：
            这条服务永远注册（免费兜底之后密钥不再是开关），唯一能摘掉它的是
            MCP 页的「停用」——那是 MCP 的通用语义，不是这里的第二个开关。 */}
        {status && (
          <div className="mt-3 border-t border-line pt-2 text-[11px] leading-relaxed text-muted">
            {!status.mcp_supported ? (
              <span>{t("这套部署没有启用 MCP 管理，无法注册到 Claude。", "MCP management is not enabled in this deployment.")}</span>
            ) : status.disabled ? (
              // 用户在 MCP 页点过「停用」：配置已经摘进本应用的暂存，会话连不上。
              // 这一行不能写「已就绪」——那会让「搜索为什么用不了」变成一个谜。
              <span className="text-warn">
                {t(
                  "已停用——下面的用户级列表里「启用」它，搜索工具才会重新接上。",
                  "Disabled — use Enable on it in the user-scope list below to bring the search tools back.",
                )}
              </span>
            ) : ready && !status.attached ? (
              // 有密钥却不在配置里：正常路径上不会停在这（保存即同步）。
              // 说清楚怎么补，而不是留一句「正在注册」永远转下去。
              <span className="text-warn">
                {t(
                  "密钥已保存，但这条服务还不在 MCP 配置里——再保存一次即可补上。",
                  "The key is saved but the server is not in the MCP config yet — save once more to add it.",
                )}
              </span>
            ) : (
              <span>
                {ready
                  ? t(
                      "清空密钥不会关掉搜索，只会降级到免费引擎；想彻底停掉去下面的列表里「停用」。",
                      "Clearing the key does not disable search — it only falls back to the free engines; use Disable below to switch it off entirely.",
                    )
                  : t("不填也能用，只是降级到免费引擎，结果质量低一档。", "Usable without a key, but only via the free engines, at lower quality.")}
              </span>
            )}
          </div>
        )}
      </Collapsible>
    </div>
  );
}
