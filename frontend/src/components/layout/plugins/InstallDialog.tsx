// 安装确认弹窗：点任何一处「安装」都会经过它，装到哪一档在这里选。
//
// 为什么从工具条挪到弹窗：市场页的「装到 用户级」看着像筛选条件，实际上是**安装
// 动作的参数**——它只在点下安装的那一刻才有意义。摆在列表上方时，用户先看到它、
// 再看到几千条列表、最后才点安装，中间隔了一整屏，很容易以为那是「现在只看用户级
// 的插件」。收进弹窗之后，选择与后果在同一处出现。
//
// **项目级还要选工作区**：项目级配置写进 `<工作区>/.claude/settings.json`，而「当前
// 对话在哪个工作区」只是个默认值——多工作区下经常要把插件装到另一个仓库。所以选中
// 项目级时下面再给一条工作区下拉（与 MCP / 技能两页同一条规矩，见 lib/workspaceTarget）。
//
// **由调用方按目标挂载**（`key={pluginId}`）：每次打开都是新组件，作用域初值直接取
// `defaultScope`，不用在组件里盯 props 变化再 setState。

import { useState } from "react";
import { useT } from "../../../lib/i18n";
import { Button } from "../../common/Button";
import { Dialog } from "../../common/Dialog";
import { Select } from "../../common/Select";
import { initialTarget, workspaceOptions } from "../../../lib/workspaceTarget";
import { IconAlert, IconCheck, IconPlugin } from "../../common/Icons";
import type { WorkspaceEntry } from "../../../transport/types";

/** 一次安装的候选目标：市场条目，或详情页里那条（可能还没有 marketplace）。 */
export interface InstallTarget {
  pluginId: string;
  marketplace: string;
  /** 已经在已安装列表里：按钮语义从「安装」变成「重装」。 */
  installed: boolean;
  /** 已安装那条自己的作用域：重装时用它作初值，默认落回原地。 */
  scope?: string;
}

export type InstallScope = "user" | "project";

export function InstallDialog({
  target,
  busy,
  workspaces,
  cwd,
  onClose,
  onConfirm,
}: {
  target: InstallTarget;
  busy: boolean;
  /** 已授权目录：项目级那一档要从里面挑一个。 */
  workspaces: WorkspaceEntry[];
  /** 当前对话所在的目录：只用来给项目级那一档选默认工作区。 */
  cwd: string;
  onClose: () => void;
  /** `projectPath` 只在项目级时有值。 */
  onConfirm: (scope: InstallScope, projectPath: string) => void;
}) {
  const t = useT();
  const options = workspaceOptions(workspaces);
  const [scope, setScope] = useState<InstallScope>(target.scope === "project" ? "project" : "user");
  // 已装过的那条按它自己所在的工作区作初值（重装默认落回原地），其余取默认工作区。
  const [projectPath, setProjectPath] = useState(() => initialTarget(cwd, workspaces));

  const noWorkspace = options.length === 0;
  const blocked = busy || (scope === "project" && projectPath === "");
  const current = options.find((o) => o.value === projectPath);

  const choices: { value: InstallScope; title: string; desc: string; disabled: boolean }[] = [
    {
      value: "user",
      title: t("用户级", "User scope"),
      desc: t("写进 claude 的用户配置，所有项目里的会话都能用。", "Written to claude's user config: every project sees it."),
      disabled: false,
    },
    {
      value: "project",
      title: t("项目级", "Project scope"),
      desc: noWorkspace
        ? t("还没有已授权的工作区，先去「设置 → 目录」添加一个。", "No authorized workspace yet: add one under Settings → Folders.")
        : t("只写进下面这个工作区。", "Written into the workspace picked below only."),
      disabled: noWorkspace,
    },
  ];

  return (
    <Dialog
      open
      onClose={onClose}
      label={t("安装插件", "Install plugin")}
      title={target.installed ? t("重新安装插件", "Reinstall plugin") : t("安装插件", "Install plugin")}
      icon={<IconPlugin size={16} />}
      size="md"
      bodyClassName="px-4 py-3.5"
      footer={
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{t("取消", "Cancel")}</Button>
          <Button variant="primary" disabled={blocked} onClick={() => onConfirm(scope, scope === "project" ? projectPath : "")}>
            {target.installed ? t("重新安装", "Reinstall") : t("安装", "Install")}
          </Button>
        </div>
      }
    >
      <div className="space-y-3.5">
        {/* 只显示完整 id：市场条目的 id 就是 `名字@市场`，再单独写一行名字是重复。 */}
        <div className="min-w-0 break-all font-mono text-[13px] text-ink">{target.pluginId}</div>

        <div>
          <p className="mb-1.5 text-[11.5px] text-muted">{t("安装到", "Install to")}</p>
          <div role="radiogroup" aria-label={t("安装位置", "Install location")} className="space-y-1.5">
            {choices.map((choice) => {
              const active = scope === choice.value;
              return (
                <button
                  key={choice.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={choice.disabled}
                  onClick={() => setScope(choice.value)}
                  className={`flex w-full items-start gap-2.5 rounded-[10px] border px-3 py-2.5 text-left transition disabled:cursor-not-allowed disabled:opacity-50 ${
                    active ? "border-brand/50 bg-brand-soft" : "border-line hover:bg-panel"
                  }`}
                >
                  {/* 单选标记：选中是品牌色实心圆 + 对勾，未选中是空心环。 */}
                  <span
                    aria-hidden
                    className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                      active ? "border-brand bg-brand text-white" : "border-line-strong"
                    }`}
                  >
                    {active && <IconCheck size={11} />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[12.5px] font-medium text-ink">{choice.title}</span>
                    <span className="mt-0.5 block break-all text-[11px] leading-relaxed text-muted">{choice.desc}</span>
                  </span>
                </button>
              );
            })}
          </div>

          {/* 项目级的工作区下拉：只在真的选了项目级时出现，与那一段「写进哪个目录」
              挨在一起。用户级的路径没有可选项，所以不摆一个永远不动的灰下拉。 */}
          {scope === "project" && !noWorkspace && (
            <div className="mt-2 flex items-center gap-2">
              <span className="shrink-0 text-[11px] text-muted">{t("工作区", "Workspace")}</span>
              <Select
                ariaLabel={t("工作区", "Workspace")}
                value={projectPath}
                onChange={setProjectPath}
                options={options}
                className="min-w-0 flex-1"
              />
            </div>
          )}
          {scope === "project" && current && (
            <p className="mt-1 break-all font-mono text-[10.5px] text-faint">{current.value}</p>
          )}
        </div>

        <p className="flex items-start gap-1.5 rounded-lg border border-danger/40 bg-danger/5 px-2.5 py-2 text-[11px] leading-relaxed text-danger">
          <IconAlert size={12} className="mt-0.5 shrink-0" />
          <span>
            {t(
              "插件能执行命令（hooks）或起进程（自带 MCP server），安装等于运行第三方代码：只装你信任的来源。装完之后要重开会话才生效。",
              "Plugins can run commands (hooks) or spawn processes (bundled MCP servers). Installing runs third-party code: only install from sources you trust. Reopen the conversation afterwards.",
            )}
          </span>
        </p>
      </div>
    </Dialog>
  );
}
