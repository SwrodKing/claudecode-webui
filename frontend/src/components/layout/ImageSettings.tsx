// 「设置 → MCP → 内置生图」：从已添加的模型里选一个生图模型。
//
// 它与内置搜索 / 浏览器那几块同属「内置能力」一排，折叠形态一致。**默认停用**：
// 设置里没有选模型时，服务 `ccweb-image` 不会注册进 claude 的 mcpServers；
// 在这里选好模型保存后，后端 EnsureImageMCP 立刻写入注册，不用重开会话。
// 凭据与端点复用「模型」页里该提供商的配置，这里不收集任何密钥。
import { useState } from "react";
import { useT } from "../../lib/i18n";
import { useAppStore } from "../../store/useAppStore";
import { useMcpStore } from "../../store/useMcpStore";
import { Collapsible } from "../common/Collapsible";
import { Select } from "../common/Select";
import { IconAlert, IconImage } from "../common/Icons";
import { useSettingsSaveToast } from "./settings/SettingsToast";

/** 后端 gateway.ImageMCPServer 的名字（也是工具名前缀）。 */
const IMAGE_MCP_SERVER = "ccweb-image";

function encodeModel(provider: string, model: string): string {
  return JSON.stringify([provider, model]);
}

function decodeModel(value: string): { provider: string; model: string } | null {
  try {
    const arr: unknown = JSON.parse(value);
    if (Array.isArray(arr) && typeof arr[0] === "string" && typeof arr[1] === "string") {
      return { provider: arr[0], model: arr[1] };
    }
  } catch {
    /* 非法值按未选择处理 */
  }
  return null;
}

export function ImageSettings() {
  const t = useT();
  const settings = useAppStore((s) => s.settings);
  const saving = useAppStore((s) => s.settingsSaving);
  const saveSettings = useAppStore((s) => s.saveSettings);
  const mcpUser = useMcpStore((s) => s.data.user);
  const saveToast = useSettingsSaveToast(saving);
  const [error, setError] = useState<string | null>(null);

  const providers = settings?.providers ?? [];
  const current = settings?.image_gen ?? { provider: "", model: "" };
  const configured = Boolean(current.provider && current.model);
  const selected = configured ? encodeModel(current.provider, current.model) : "";

  const options = [
    { value: "", label: t("不选择（默认停用）", "None (disabled by default)") },
  ];
  for (const p of providers) {
    for (const model of p.models ?? []) {
      const label = p.model_meta?.[model]?.name || model;
      options.push({
        value: encodeModel(p.id, model),
        label: `${p.name || p.id} · ${label}`,
      });
    }
  }
  const hasModels = options.length > 1;
  // 在 MCP 页的用户级列表里手动「停用」之后，也要如实说停用了，而不是已就绪。
  // 状态只报这一档（与内置搜索 / 浏览器 / Office 同一口径）：选中的是哪个模型
  // 展开后看下拉，摘要里重复一遍只会挤占标题行。
  const mcpServer = mcpUser.find((x) => x.name === IMAGE_MCP_SERVER);
  const summary = !settings
    ? ""
    : !configured
      ? t("默认停用", "Disabled by default")
      : mcpServer?.disabled
        ? t("已停用", "Disabled")
        : t("已就绪", "Ready");

  const change = async (value: string) => {
    setError(null);
    const next = value ? decodeModel(value) : null;
    const sel = next ?? { provider: "", model: "" };
    if (sel.provider === current.provider && sel.model === current.model) return;
    const ok = await saveSettings({ image_gen: sel });
    if (!ok) {
      setError(t("保存失败，请重试", "Save failed, please retry"));
      return;
    }
    saveToast.saved();
    // 后端按新选择增删 `ccweb-image`；刷新下方用户级列表，让它立刻出现/消失。
    const store = useMcpStore.getState();
    void store.load(store.cwd);
  };

  return (
    <div className="mb-5" data-mcp-card="image">
      <Collapsible
        title={t("内置生图", "Built-in image generation")}
        icon={<IconImage size={13} />}
        summary={summary}
        tone="muted"
      >
        <p className="mb-2 text-[11px] leading-relaxed text-muted">
          {t(
            "用已添加的模型生成或修改图片，保存到当前工作区；不选时停用，选后新对话生效。",
            "Generate or edit images with an added model and save them to the workspace; disabled until selected, active in new conversations.",
          )}
        </p>

        {error && (
          <div className="mb-2 flex items-start gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-[11px] text-danger dark:border-rose-900/60 dark:bg-rose-950/30">
            <IconAlert size={12} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}

        {hasModels ? (
          <Select
            ariaLabel={t("生图模型", "Image model")}
            value={selected}
            disabled={saving}
            onChange={(v) => void change(v)}
            options={options}
          />
        ) : (
          <p className="text-[11px] text-faint">
            {t(
              "还没有已添加的模型：先到「模型」页添加提供商与模型。",
              "No models added yet. Add a provider and models on the Models page first.",
            )}
          </p>
        )}
      </Collapsible>
    </div>
  );
}
