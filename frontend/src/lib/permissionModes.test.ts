import { describe, expect, it } from "vitest";
import {
  AUTO_PERMISSION_MODE,
  defaultPermissionModesFor,
  defaultPermissionModeOptionsFor,
  isDangerousPermissionMode,
  NATIVE_PERMISSION_MODES,
  PLAN_PERMISSION_MODE,
  requiresPermissionModeConfirm,
  resolveDefaultPermissionMode,
  permissionModeHint,
  permissionModeOptionsFor,
  permissionModeWarning,
  permissionModesFor,
  resolvePermissionMode,
  SANDBOX_PERMISSION_MODES,
  sandboxModesUsable,
  sandboxProfile,
  defaultPermissionMode,
  foldReportedMode,
  newSessionPermissionMode,
} from "./permissionModes";

describe("permissionModes", () => {
  it("只把不询问与跳过权限当成危险模式", () => {
    expect(isDangerousPermissionMode("dontAsk")).toBe(true);
    expect(isDangerousPermissionMode("bypassPermissions")).toBe(true);
    for (const mode of ["", "default", "acceptEdits", "plan", "unknown"]) {
      expect(isDangerousPermissionMode(mode)).toBe(false);
    }
    expect(isDangerousPermissionMode(undefined)).toBe(false);
  });

  it("两个危险模式都有中英文的一句话说明", () => {
    for (const mode of ["dontAsk", "bypassPermissions"]) {
      const zh = permissionModeWarning(mode, "zh");
      const en = permissionModeWarning(mode, "en");
      expect(zh.title).not.toBe("");
      expect(zh.message.length).toBeGreaterThan(10);
      expect(en.title).not.toBe("");
      expect(en.message.length).toBeGreaterThan(10);
      expect(zh.message).not.toBe(en.message);
    }
  });

  it("安全模式不需要警告文案", () => {
    expect(permissionModeWarning("default", "zh")).toEqual({ title: "", message: "" });
  });
});

describe("权限档位随沙箱开关切换", () => {
  it("沙箱开启时给出工作区那两档，不出现原生 default/acceptEdits", () => {
    expect(permissionModesFor(true)).toEqual(SANDBOX_PERMISSION_MODES);
    // 这两档靠沙箱实现，原生那两档在 Bash 上照样逐条审批——摆在一起会误导。
    expect(SANDBOX_PERMISSION_MODES).toContain("workspaceEdit");
    expect(SANDBOX_PERMISSION_MODES).toContain("readOnly");
    expect(SANDBOX_PERMISSION_MODES).not.toContain("default");
    expect(SANDBOX_PERMISSION_MODES).not.toContain("acceptEdits");
    expect(SANDBOX_PERMISSION_MODES).not.toContain("dontAsk");
  });

  it("计划模式两套菜单里都没有（撤档）", () => {
    // 撤档的理由：沙箱那一半没给 plan 配（manager.sandboxFor 对 plan 返回 nil），
    // CLI 的只读只写在提示词里 —— 菜单留着它就是承诺一件进程做不到的事。
    expect(SANDBOX_PERMISSION_MODES).not.toContain(PLAN_PERMISSION_MODE);
    expect(NATIVE_PERMISSION_MODES).not.toContain(PLAN_PERMISSION_MODE);
    expect(permissionModesFor(true)).not.toContain(PLAN_PERMISSION_MODE);
    expect(permissionModesFor(false)).not.toContain(PLAN_PERMISSION_MODE);
  });

  it("当前值是不在菜单里的 plan 时，把它补进选项（否则下拉空选中项）", () => {
    // 老对话记录里可能还躺着 plan：折成「工作区内修改」就是让界面撒谎
    // （那一档承诺工作区内免审批，而进程实际只读）。
    expect(resolvePermissionMode("plan", true)).toBe("plan");
    expect(resolvePermissionMode("plan", false)).toBe("plan");
    expect(permissionModeOptionsFor("plan", true)).toEqual([...SANDBOX_PERMISSION_MODES, "plan"]);
    expect(permissionModeOptionsFor("plan", false)).toEqual([...NATIVE_PERMISSION_MODES, "plan"]);
    // 当前值本来就在菜单里时不多出任何项（干净的菜单，用户选不到 plan）。
    expect(permissionModeOptionsFor("workspaceEdit", true)).toEqual(SANDBOX_PERMISSION_MODES);
    expect(permissionModeOptionsFor("", true)).toEqual(SANDBOX_PERMISSION_MODES);
    expect(permissionModeOptionsFor(undefined, false)).toEqual(NATIVE_PERMISSION_MODES);
  });

  it("沙箱关闭时退回原生档位", () => {
    expect(permissionModesFor(false)).toEqual(NATIVE_PERMISSION_MODES);
    expect(NATIVE_PERMISSION_MODES).not.toContain("workspaceEdit");
    expect(NATIVE_PERMISSION_MODES).not.toContain("readOnly");
  });

  it("当前档位不在本套集合里时回落到**本套的默认值**，不是列表第一项", () => {
    // 用户关掉沙箱，默认值仍停在「工作区内修改」——下拉不能显示一个列表里没有的项。
    // 落点是「默认模式」而不是列表第一项：把「仅查看」当默认，新对话一开就写不了文件。
    expect(defaultPermissionMode(true)).toBe("workspaceEdit");
    expect(defaultPermissionMode(false)).toBe("default");
    expect(resolvePermissionMode("workspaceEdit", false)).toBe("default");
    expect(resolvePermissionMode("default", true)).toBe("workspaceEdit");
    expect(resolvePermissionMode("", true)).toBe("workspaceEdit");
    expect(resolvePermissionMode("", false)).toBe("default");
    // 在本套集合里就原样返回。
    expect(resolvePermissionMode("plan", false)).toBe("plan");
    expect(resolvePermissionMode("readOnly", true)).toBe("readOnly");
  });

  it("沙箱配置指纹：只有真正换沙箱的那几档才需要重开会话", () => {
    // 仅查看与工作区内修改各是一套沙箱（denyWrite vs 自动放行）。
    expect(sandboxProfile("readOnly")).not.toBe(sandboxProfile("workspaceEdit"));
    // 这两档都带沙箱；其余都不带（完全权限还要跳出沙箱）。
    expect(sandboxProfile("workspaceEdit")).not.toBe(sandboxProfile("default"));
    expect(sandboxProfile("readOnly")).not.toBe(sandboxProfile("bypassPermissions"));
    // 同为「不带沙箱」：计划 → 完全权限只是控制请求的事，不该打断一轮。
    expect(sandboxProfile("plan")).toBe(sandboxProfile("bypassPermissions"));
    expect(sandboxProfile("plan")).toBe(sandboxProfile("acceptEdits"));
  });

  it("每一档都有一句中英文说明，且两档工作区模式的说法不同", () => {
    for (const mode of [...SANDBOX_PERMISSION_MODES, ...NATIVE_PERMISSION_MODES]) {
      expect(permissionModeHint(mode, "zh").length).toBeGreaterThan(0);
      expect(permissionModeHint(mode, "en").length).toBeGreaterThan(0);
      expect(permissionModeHint(mode, "zh")).not.toBe(permissionModeHint(mode, "en"));
    }
    // 「仅查看」与「工作区内修改」的差别只在越界时怎么处置，说明必须区分开。
    expect(permissionModeHint("readOnly", "zh")).not.toBe(permissionModeHint("workspaceEdit", "zh"));
  });

  it("完全权限的警告要点明它连沙箱一起关掉", () => {
    const warn = permissionModeWarning("bypassPermissions", "zh", true);
    expect(warn.message).toContain("沙箱");
    expect(permissionModeWarning("bypassPermissions", "en", true).message).toContain("sandbox");
  });

  // 沙箱没生效时那句「命令沙箱也不再启用」是假的（本来就没开）。真正的风险只有
  // 一条——不再有人过目，警告要说的正是这个；标题也跟着叫「跳过权限」。
  it("没有沙箱时不提沙箱，标题也不叫「完全权限」", () => {
    const zh = permissionModeWarning("bypassPermissions", "zh", false);
    expect(zh.title).toContain("跳过权限");
    expect(zh.message).not.toContain("沙箱");
    expect(zh.message).toContain("过目");
    const en = permissionModeWarning("bypassPermissions", "en", false);
    expect(en.title).toContain("Bypass permissions");
    expect(en.message).not.toContain("sandbox");
  });

  it("说明里的「跳出沙箱」只在真的有沙箱时出现", () => {
    expect(permissionModeHint("bypassPermissions", "zh", true)).toContain("沙箱");
    expect(permissionModeHint("bypassPermissions", "zh", false)).not.toContain("沙箱");
    expect(permissionModeHint("bypassPermissions", "en", true)).toContain("sandbox");
    expect(permissionModeHint("bypassPermissions", "en", false)).not.toContain("sandbox");
    // 其它档的说明与沙箱开关无关（只影响这一行的措辞）。
    expect(permissionModeHint("readOnly", "zh", false)).toBe(permissionModeHint("readOnly", "zh", true));
  });
});

describe("沙箱档位要「开关 + 依赖」都成立", () => {
  it("依赖缺失时即使开关开着也不用沙箱那套档位", () => {
    // 只看开关的话，缺 bwrap 时菜单会摆出「工作区内修改」，而那个会话里
    // 命令照样逐条审批——界面说的与进程做的相反，比少一档更糟。
    expect(sandboxModesUsable(true, false)).toBe(false);
    expect(sandboxModesUsable(false, true)).toBe(false);
    expect(sandboxModesUsable(false, false)).toBe(false);
  });

  it("依赖可用且开关开着时才用沙箱那套", () => {
    expect(sandboxModesUsable(true, true)).toBe(true);
  });

  it("状态还没拉到时按可用处理（乐观）", () => {
    // 反过来的话首屏那一下会把菜单闪成原生档位，而绝大多数机器上沙箱是可用的。
    expect(sandboxModesUsable(true, undefined)).toBe(true);
    // 但开关本身关着就是关着，与状态无关。
    expect(sandboxModesUsable(false, undefined)).toBe(false);
  });
});

describe("沙箱开关切换时默认权限跟着变", () => {
  // 两套档位里的默认值不是同一个名字：开 → workspaceEdit，关 → default。
  // 只改开关不改默认的话，关掉沙箱后默认权限里躺着 workspaceEdit——它不在那一套里。
  it("开时默认工作区内修改，关时默认默认模式", () => {
    expect(defaultPermissionMode(true)).toBe("workspaceEdit");
    expect(defaultPermissionMode(false)).toBe("default");
    // 两个默认值都必须在各自的集合里，否则下拉只能显示一个回落值。
    expect(SANDBOX_PERMISSION_MODES).toContain(defaultPermissionMode(true));
    expect(NATIVE_PERMISSION_MODES).toContain(defaultPermissionMode(false));
  });
});

describe("两份默认各管一边", () => {
  // 设置里存的是两份：`permission_mode`（沙箱开）与 `permission_mode_no_sandbox`
  // （沙箱关）。**切换开关不动任何一份**，只决定用哪一份——以前合一并在切开关时
  // 收敛，用户显式选过的档位会被回落值吃掉。
  it("按沙箱开关取对应的那一份", () => {
    const s = { permission_mode: "readOnly", permission_mode_no_sandbox: "acceptEdits" };
    expect(newSessionPermissionMode(s, true)).toBe("readOnly");
    expect(newSessionPermissionMode(s, false)).toBe("acceptEdits");
  });

  it("另一套里的值在取值时回落成本套默认（老配置 / 手改文件）", () => {
    // 关掉沙箱后 `permission_mode` 里躺着 workspaceEdit：拿它当默认会显示成回落值。
    const s = { permission_mode: "workspaceEdit", permission_mode_no_sandbox: "" };
    expect(newSessionPermissionMode(s, true)).toBe("workspaceEdit");
    expect(newSessionPermissionMode(s, false)).toBe(defaultPermissionMode(false));
  });

  it("设置还没拉回来时给本套默认，不抛", () => {
    expect(newSessionPermissionMode(null, true)).toBe(defaultPermissionMode(true));
    expect(newSessionPermissionMode(undefined, false)).toBe(defaultPermissionMode(false));
  });
});

describe("CLI 报回的原生值要折回组合档位", () => {
  // 切到「仅查看」发出去是 dontAsk，CLI 也只报 dontAsk。而 dontAsk 不在沙箱那套
  // 集合里——直接丢给 Select 就是一个列表里没有的 value，下拉空着（截图复现过）。
  it("报回来的值正好是所选档的折算结果时，折回那一档", () => {
    expect(foldReportedMode("dontAsk", "readOnly")).toBe("readOnly");
    expect(foldReportedMode("acceptEdits", "workspaceEdit")).toBe("workspaceEdit");
  });

  it("折算不上时原样返回（模型自己 ExitPlanMode 报的是真事实）", () => {
    expect(foldReportedMode("plan", "readOnly")).toBe("plan");
    expect(foldReportedMode("bypassPermissions", "workspaceEdit")).toBe("bypassPermissions");
    expect(foldReportedMode("default", undefined)).toBe("default");
    expect(foldReportedMode("", "readOnly")).toBe("");
    expect(foldReportedMode(undefined, "readOnly")).toBe("");
  });

  it("原生档位互切不受影响", () => {
    // 关掉沙箱那一套里没有组合档，wanted 就是原生名，折算表里查不到 → 原样返回。
    expect(foldReportedMode("acceptEdits", "acceptEdits")).toBe("acceptEdits");
    expect(foldReportedMode("plan", "plan")).toBe("plan");
  });
});

describe("session.state 里的原生值不能把下拉顶成空选中项", () => {
  // 关掉沙箱之后，UI 的 value 必须落在**当前那一套**集合里。
  // 一条老对话的记录里仍可能是 workspaceEdit（沙箱开着时选的），而菜单里已经没有它
  // ——Select 拿到列表外的 value 就一个选中项都不显示，看起来像「没选任何档位」。
  it("记录里的组合档在沙箱关闭后回落到原生档", () => {
    expect(resolvePermissionMode("workspaceEdit", false)).toBe("default");
    expect(resolvePermissionMode("readOnly", false)).toBe("default");
    // 反过来：原生档在沙箱开启那套里也不存在，同样要回落。
    expect(resolvePermissionMode("acceptEdits", true)).toBe("workspaceEdit");
    expect(resolvePermissionMode("dontAsk", true)).toBe("workspaceEdit");
    // 两套都有的「计划」不该被改动。
    expect(resolvePermissionMode("plan", false)).toBe("plan");
    expect(resolvePermissionMode("plan", true)).toBe("plan");
    // 「完全权限」两套都有。
    expect(resolvePermissionMode("bypassPermissions", true)).toBe("bypassPermissions");
    expect(resolvePermissionMode("bypassPermissions", false)).toBe("bypassPermissions");
  });
});

describe("自动审查（auto）档位", () => {
  it("开关控制当前会话菜单里是否列出 auto", () => {
    expect(permissionModesFor(true)).toEqual(SANDBOX_PERMISSION_MODES);
    expect(permissionModesFor(false)).toEqual(NATIVE_PERMISSION_MODES);
    expect(permissionModesFor(true, true)).toEqual([...SANDBOX_PERMISSION_MODES, AUTO_PERMISSION_MODE]);
    expect(permissionModesFor(false, true)).toEqual([...NATIVE_PERMISSION_MODES, AUTO_PERMISSION_MODE]);
  });

  it("不能作为默认权限：默认集合与默认下拉永远不含 auto", () => {
    expect(defaultPermissionModesFor(true)).not.toContain(AUTO_PERMISSION_MODE);
    expect(defaultPermissionModesFor(false)).not.toContain(AUTO_PERMISSION_MODE);
    expect(defaultPermissionModeOptionsFor("auto", true)).not.toContain(AUTO_PERMISSION_MODE);
    expect(defaultPermissionModeOptionsFor("auto", false)).not.toContain(AUTO_PERMISSION_MODE);
    expect(resolveDefaultPermissionMode("auto", true)).toBe("workspaceEdit");
    expect(resolveDefaultPermissionMode("auto", false)).toBe("default");
    expect(newSessionPermissionMode({ permission_mode: "auto", permission_mode_no_sandbox: "auto" }, true))
      .toBe("workspaceEdit");
    expect(newSessionPermissionMode({ permission_mode: "auto", permission_mode_no_sandbox: "auto" }, false))
      .toBe("default");
  });

  it("开关关闭时，已选过 auto 的当前会话仍如实显示它", () => {
    expect(permissionModeOptionsFor("auto", true, false)).toEqual([...SANDBOX_PERMISSION_MODES, AUTO_PERMISSION_MODE]);
    expect(resolvePermissionMode("auto", true, false)).toBe("auto");
    expect(permissionModeOptionsFor("workspaceEdit", true, false)).toEqual(SANDBOX_PERMISSION_MODES);
    expect(permissionModeOptionsFor("workspaceEdit", true, true)).toContain(AUTO_PERMISSION_MODE);
  });

  it("切换前要二次确认，并有不提沙箱的说明", () => {
    expect(requiresPermissionModeConfirm(AUTO_PERMISSION_MODE)).toBe(true);
    expect(requiresPermissionModeConfirm("workspaceEdit")).toBe(false);
    const zh = permissionModeWarning("auto", "zh", true);
    const en = permissionModeWarning("auto", "en", true);
    expect(zh.title).toContain("自动审查");
    expect(zh.message).toContain("token");
    expect(en.title).toContain("Auto review");
    expect(en.message.length).toBeGreaterThan(10);
    expect(permissionModeHint("auto", "zh").length).toBeGreaterThan(0);
    expect(permissionModeHint("auto", "en").length).toBeGreaterThan(0);
  });

  it("自动审查不使用沙箱：与完全权限共享 none 指纹", () => {
    expect(sandboxProfile(AUTO_PERMISSION_MODE)).toBe(sandboxProfile("bypassPermissions"));
  });
});
