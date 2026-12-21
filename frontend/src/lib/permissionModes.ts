// 权限档位：菜单里有哪些、各档是什么语义、切换前要不要二次确认。
//
// 档位集合**跟着沙箱开关走**，因为两套的可行范围不同：
//
//   - 沙箱开（默认）：「仅查看」「工作区内修改」靠沙箱实现，CLI 原生的
//     `default` / `acceptEdits` 不出现 —— 它们的语义被这两档覆盖了，而且它们
//     在 Bash 上照样逐条审批，摆在一起只会让人以为「接受编辑」就是免审批。
//   - 沙箱关：退回旧行为，只留 CLI 原生那几档。
//
// **「计划」不在任何一套菜单里**（两套都撤掉了，见 PLAN_PERMISSION_MODE 的注释）：
// 它承诺的「强制只读」兑现不了 —— 沙箱那一半压根没给 plan 配（manager.sandboxFor
// 对 plan 返回 nil），CLI 的只读只写在提示词里，模型不遵守就没人拦。留一个菜单项
// 等于让界面承诺一件进程做不到的事，比少一档更糟（与 sandbox.md 同一条标准）。
//
// 专属 UI 全部保留：模型仍可能自己调 ExitPlanMode / EnterPlanMode，那两张卡片
// （PlanCard / 审批面板的 Markdown 计划）照常渲染。撤的只是「用户手动选这一档」。

import type { Locale } from "./i18n";

/**
 * 沙箱开启时可选的档位（顺序即菜单顺序）。
 *
 * `workspaceEdit` / `readOnly` 是本项目新增的组合档（见 backend 的
 * manager.ModeWorkspaceEdit / ModeReadOnly），不是 claude 原生的权限模式。
 */
export const SANDBOX_PERMISSION_MODES = ["readOnly", "workspaceEdit", "bypassPermissions"] as const;

/** 沙箱关闭时可选的档位：claude 原生那几档。 */
export const NATIVE_PERMISSION_MODES = ["default", "acceptEdits", "dontAsk", "bypassPermissions"] as const;

/**
 * 计划模式：**不在菜单里，但代码里仍要认它**。
 *
 * 三处仍然要认它：
 *   1. 老对话的记录里可能还躺着 `permission_mode: "plan"`（撤档之前选的）——
 *      `resolvePermissionMode` 原样返回它、`permissionModeOptionsFor` 把它补进选项，
 *      否则 `Select` 拿不到选中项、下拉看着是空的；
 *   2. CLI 会自己报 `plan`（模型调 EnterPlanMode、或 `--permission-mode plan`
 *      重开一条老对话），`foldReportedMode` 要原样透出它；
 *   3. 后端 `manager.IsValidPermissionMode` 仍认它 —— 上面两条都要求这个值
 *      能落盘、能被 `--permission-mode` 接受。
 *
 * 它不是「隐藏开关」：界面没有任何入口能选到它，`permissionModesFor` 也不含它。
 */
export const PLAN_PERMISSION_MODE = "plan";

/**
 * 自动审查：Claude Code 原生的 `auto` 权限模式。
 *
 * 它**不是默认权限**：只能在会话的权限菜单里选（由「设置 → CLI」的「自动审查」
 * 开关决定菜单里是否列出它），绝不能出现在设置页的默认权限菜单里，也不能落进
 * `settings.permission_mode*`。
 */
export const AUTO_PERMISSION_MODE = "auto";

/** 需要标红 + 二次确认的模式。 */
export const DANGEROUS_PERMISSION_MODES = ["dontAsk", "bypassPermissions"] as const;

export function isDangerousPermissionMode(mode: string | undefined): boolean {
  return mode === "dontAsk" || mode === "bypassPermissions";
}

/** 切换/设为默认前要不要弹确认（危险档 + 实验性的自动审查）。 */
export function requiresPermissionModeConfirm(mode: string | undefined): boolean {
  return isDangerousPermissionMode(mode) || mode === AUTO_PERMISSION_MODE;
}

/** 某套沙箱开关下的**默认权限**可选集合：永远不含自动审查。 */
export function defaultPermissionModesFor(sandboxEnabled: boolean): readonly string[] {
  return sandboxEnabled ? SANDBOX_PERMISSION_MODES : NATIVE_PERMISSION_MODES;
}

/** 按沙箱开关（与自动审查开关）取当前会话权限菜单里能选的档位。 */
export function permissionModesFor(sandboxEnabled: boolean, autoModeEnabled = false): readonly string[] {
  const base = defaultPermissionModesFor(sandboxEnabled);
  return autoModeEnabled ? [...base, AUTO_PERMISSION_MODE] : base;
}

/**
 * 当前会话下拉要渲染的档位：开关决定的菜单项，当前值若是 `plan` 或关闭开关后
 * 遗留的 `auto` 也补进选项（否则 `Select` 拿不到选中项）。
 *
 * 为什么不能直接折成别的档：老对话里可能还躺着 `plan`，CLI 也可能自己报 `plan`；
 * `auto` 也可能是关闭「自动审查」开关前选的。折成别的档就是界面与进程各说各话。
 * 其它不在本套集合里的值（`default` / `acceptEdits` / `dontAsk`）按不可用回落默认。
 */
export function permissionModeOptionsFor(
  current: string | undefined,
  sandboxEnabled: boolean,
  autoModeEnabled = false,
): readonly string[] {
  const modes = permissionModesFor(sandboxEnabled, autoModeEnabled);
  // 自动审查关闭后，已选过它的老对话仍要如实显示当前档位（与 plan 同理，
  // 不把下拉折成别的档而让界面与进程各说各话）。
  if (
    (current === PLAN_PERMISSION_MODE || current === AUTO_PERMISSION_MODE)
    && !modes.includes(current)
  ) {
    return [...modes, current];
  }
  return modes;
}

/**
 * 设置页「默认权限」下拉的选项：**永远不含自动审查**，只保留老的 plan 显示例外。
 */
export function defaultPermissionModeOptionsFor(
  current: string | undefined,
  sandboxEnabled: boolean,
): readonly string[] {
  const modes = defaultPermissionModesFor(sandboxEnabled);
  if (current === PLAN_PERMISSION_MODE && !modes.includes(current)) {
    return [...modes, PLAN_PERMISSION_MODE];
  }
  return modes;
}

/**
 * 沙箱这一套档位到底能不能用。
 *
 * 两个条件缺一不可：设置里开着 **且** 依赖（bubblewrap）真的装上了。只看开关的话，
 * 缺 bwrap 时菜单会摆出「工作区内修改」，而那个会话里命令照样逐条审批——界面说的
 * 与进程做的相反，比少一档更糟。
 *
 * `available` 为 undefined 表示状态还没拉到：按**可用**处理（乐观）。反过来的话，
 * 首屏那一下会把菜单闪成原生档位，而绝大多数机器上沙箱是可用的。
 */
export function sandboxModesUsable(enabled: boolean, available: boolean | undefined): boolean {
  if (!enabled) return false;
  return available !== false;
}

/**
 * 当前档位在给定集合里是否可选。
 *
 * 设置页的默认值可能停在另一套集合里的值（用户关掉沙箱之后默认值仍是
 * `workspaceEdit`）。这时下拉不能显示一个列表里没有的项，要回落第一档。
 *
 * **唯一的例外是 `plan`**：它不在任何一套菜单里（见 PLAN_PERMISSION_MODE），
 * 但它代表进程此刻真的在计划模式（老对话的记录 / 模型自己 EnterPlanMode）。
 * 折成别的档就是让界面撒谎——「工作区内修改」承诺工作区内免审批，而进程实际
 * 只读。调用方要用 `permissionModeOptionsFor` 把它补进菜单项，否则 `Select`
 * 拿不到选中项、下拉看着是空的。
 */
export function resolvePermissionMode(
  mode: string | undefined,
  sandboxEnabled: boolean,
  autoModeEnabled = false,
): string {
  const modes = permissionModesFor(sandboxEnabled, autoModeEnabled);
  if (mode && modes.includes(mode)) return mode;
  // plan / auto 可能是老记录或开关关闭前的当前值：如实显示，不折成别的档。
  if (mode === PLAN_PERMISSION_MODE || mode === AUTO_PERMISSION_MODE) return mode;
  return defaultPermissionMode(sandboxEnabled);
}

/**
 * 设置页「默认权限」与新建会话默认值的回落：自动审查**永远不能**作为默认。
 */
export function resolveDefaultPermissionMode(mode: string | undefined, sandboxEnabled: boolean): string {
  const modes = defaultPermissionModesFor(sandboxEnabled);
  if (mode && modes.includes(mode)) return mode;
  if (mode === PLAN_PERMISSION_MODE) return mode;
  return defaultPermissionMode(sandboxEnabled);
}

/**
 * 每一套档位的**内置默认值**：全新部署（用户从没在设置里动过这一套）时用哪一档。
 *
 * 不是「列表第一项」——那会把「仅查看」当默认，新对话一开就不能改文件。
 * 沙箱开着时默认「工作区内修改」（这正是加沙箱的用意：工作区内别问），
 * 关掉时退回 CLI 原生的 `default`（每步都问）。
 *
 * **两份默认各存各的**（`settings.permission_mode` / `permission_mode_no_sandbox`），
 * 与后端 `settings.DefaultPermissionMode` 是同一对值。切换沙箱开关**不动任何一份**
 * ——以前合一并收敛，用户显式选过的档位会被回落值吃掉。
 */
export function defaultPermissionMode(sandboxEnabled: boolean): string {
  return sandboxEnabled ? "workspaceEdit" : "default";
}

/**
 * 新建会话该用哪一档：**按当前沙箱开关取对应的那一份默认**。
 *
 * `settings` 的这两份都由后端解析成确定值（存过的优先，否则那一套的内置默认，
 * 见 `settings.Public`），所以这里只需要挑一份、再按**那一套的集合**回落一次。
 *
 * 为什么必须按开关挑：沙箱关掉之后 `permission_mode` 里躺着的可能是
 * `workspaceEdit` / `readOnly`——它们靠沙箱实现，此刻不可用。拿它当默认会显示成
 * 回落值，而下一次新建会话仍按它起（成了「工作区内修改却没有沙箱」的怪档）。
 *
 * **按开关挑，不按「依赖装没装上」挑**：开关是用户的选择，缺 bwrap 是环境事实；
 * 后者走 `resolvePermissionMode` 的可用性回落（调用方那一层），不该把用户为沙箱
 * 那套选好的档位换成另一套的名字。
 */
export function newSessionPermissionMode(
  settings: { permission_mode?: string; permission_mode_no_sandbox?: string } | null | undefined,
  sandboxEnabled: boolean,
): string {
  const raw = sandboxEnabled ? settings?.permission_mode : settings?.permission_mode_no_sandbox;
  return resolveDefaultPermissionMode(raw, sandboxEnabled);
}

/** 组合档 → CLI 原生档（与后端 `session.ClaudePermissionMode` 同一张表）。 */
export const CLAUDE_MODE_OF: Record<string, string> = {
  workspaceEdit: "acceptEdits",
  readOnly: "dontAsk",
};

/**
 * 把 CLI 报回来的原生模式折回界面上的组合档位。
 *
 * 为什么需要：切到「仅查看」时发给 CLI 的是 `dontAsk`，CLI 报回来的也是 `dontAsk`。
 * 而 `dontAsk` **不在沙箱开启那套集合里**，`Select` 拿到一个列表里没有的 value 就
 * 显示不出选中项——用户看到的是下拉空着（截图复现过）。
 *
 * 两个入口都要过它：
 *   1. `system/status` 那条（后端 `session.resolveReportedMode` 已经折过一道，
 *      前端这份是刷新页面后只拿到 `init` 时的兜底）；
 *   2. 新会话的 `init.current_permission_mode`——重启之后 `modes` 还空着，
 *      这条是唯一的来源，不折就必然空选中项。
 *
 * `wanted` 是界面上选的那一档；只有「它的折算结果正好等于报回来的值」才折回。
 * 模型自己 ExitPlanMode 报的 `plan` 不是任何组合档的折算结果，原样返回。
 */
export function foldReportedMode(reported: string | undefined, wanted: string | undefined): string {
  if (!reported) return "";
  if (!wanted) return reported;
  const mapped = CLAUDE_MODE_OF[wanted];
  return mapped && mapped === reported ? wanted : reported;
}

/**
 * 档位对应的**沙箱配置指纹**：值相同说明切档不需要重启进程。
 *
 * 沙箱是进程启动参数（`--settings`），运行中 `set_permission_mode` 只改得了
 * 「Write/Edit 这类工具按哪一档判」。所以真正的判据不是「档位名变了」，而是
 * 「沙箱那一半变了没有」：
 *   - 仅查看 = dontAsk + denyWrite[工作区]，是**另一套沙箱**；
 *   - 工作区内修改 = acceptEdits + 沙箱自动放行；
 *   - 计划 / 完全权限（沙箱关着时叫「跳过权限」）/ 原生那几档都不带沙箱。
 * 「计划 → 完全权限」这种切换指纹相同，发个控制请求就够了，不必打断一轮。
 *
 * 与后端 `manager.sandboxFor` 的判断保持一致——那边决定怎么起进程，这边只决定
 * 要不要问用户「重开会话」。
 */
export function sandboxProfile(mode: string): string {
  switch (mode) {
    case "readOnly":
      return "denyWrite";
    case "workspaceEdit":
      return "sandbox";
    default:
      return "none";
  }
}

/**
 * 每一档的一句话说明（菜单里用）。
 *
 * 沙箱那两档的差别**只在越界时怎么处置**，必须说清，否则「仅查看」和
 * 「工作区内修改」看起来只是两个名字。
 *
 * `sandboxEnabled` 只影响 `bypassPermissions` 那一行：沙箱生效时它确实「跳出沙箱」，
 * 没生效时就没有沙箱可跳——那句话说出去是假的（界面在说一件进程做不到的事）。
 * 调用方按 `sandboxModesUsable` 传（开关开 **且** 依赖真的装上）。
 */
export function permissionModeHint(mode: string, locale: Locale = "zh", sandboxEnabled = true): string {
  const zh: Record<string, string> = {
    readOnly: "能看能跑只读命令，写文件会被拒绝",
    workspaceEdit: "工作区内改文件、跑命令都不问；越界时问你",
    auto: "由中转服务端分类器审查工具调用；不使用命令沙箱，会额外消耗 token",
    plan: "先给方案，确认后才动手",
    dontAsk: "只执行已允许的操作，其余直接拒绝",
    bypassPermissions: sandboxEnabled ? "跳过所有权限检查，也跳出沙箱" : "跳过所有权限检查，什么都不过审批",
    default: "每次改动都问",
    acceptEdits: "改文件不问，跑命令仍要问",
  };
  const en: Record<string, string> = {
    readOnly: "Read and run read-only commands; writes are refused",
    workspaceEdit: "Edit and run commands inside the workspace without asking; asks when it goes outside",
    auto: "Server-side classifier reviews tool calls; no command sandbox, extra tokens",
    plan: "Plan first, act after you approve",
    dontAsk: "Runs only what your settings allow; everything else is denied",
    bypassPermissions: sandboxEnabled
      ? "Skips every check, including the sandbox"
      : "Skips every permission check, nothing is approved by a person",
    default: "Asks before every change",
    acceptEdits: "Edits without asking; commands still ask",
  };
  return (locale === "en" ? en : zh)[mode] ?? "";
}

/**
 * 二次确认弹窗的标题与一句话说明（按模式区分，别让用户猜）。
 *
 * `sandboxEnabled` 与 `permissionModeHint` 同一个参数、同一个理由：沙箱没生效时
 * 那句「命令沙箱也不再启用」是假的（本来就没开），真正的风险只有一条——不再有人
 * 过目。标题跟 `permissionLabel` 走同一个名字（没有沙箱时是「跳过权限」）。
 */
export function permissionModeWarning(
  mode: string,
  locale: Locale = "zh",
  sandboxEnabled = true,
): { title: string; message: string } {
  if (mode === AUTO_PERMISSION_MODE) {
    return locale === "en"
      ? {
          title: 'Switch to "Auto review"?',
          message:
            "Auto review does not use the command sandbox: every tool call that needs a check is sent to the relay's server-side safety classifier, which can wrongly allow or deny an action and uses extra tokens. If the relay does not support safeguards, checked actions are denied.",
        }
      : {
          title: "切换到「自动审查」？",
          message:
            "自动审查不使用命令沙箱：每个需要检查的工具调用都会交给中转服务端的安全分类器判定，可能误放行或误拒绝，并会额外消耗 token。若中转未实现 safeguards，需要检查的动作会被直接拒绝。",
        };
  }
  if (mode === "dontAsk") {
    return locale === "en"
      ? {
          title: 'Switch to "Don\'t ask"?',
          message:
            "Claude stops asking for permission: only operations already allowed by your settings run, everything else is denied.",
        }
      : {
          title: "切换到「不询问」？",
          message: "claude 不再弹审批：只有设置里已允许的操作会执行，其余会被直接拒绝。",
        };
  }
  if (mode === "bypassPermissions") {
    if (locale === "en") {
      return sandboxEnabled
        ? {
            title: 'Switch to "Full access"?',
            message:
              "Every permission check is skipped, the command sandbox is off too, and any command runs immediately — including outside the workspace. Only use this in a machine you fully trust.",
          }
        : {
            title: 'Switch to "Bypass permissions"?',
            message:
              "Every permission check is skipped and any command runs immediately without asking anyone — including outside the workspace. Only use this in a machine you fully trust.",
          };
    }
    return sandboxEnabled
      ? {
          title: "切换到「完全权限」？",
          message:
            "所有权限检查都会被跳过，命令沙箱也不再启用，任何命令都会立刻执行（包括工作区之外）。请只在完全信任的机器上使用。",
        }
      : {
          title: "切换到「跳过权限」？",
          message:
            "所有权限检查都会被跳过，任何命令都会立刻执行（包括工作区之外），不会再有人过目。请只在完全信任的机器上使用。",
        };
  }
  return { title: "", message: "" };
}
