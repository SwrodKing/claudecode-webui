// 「官方连接器」目录：几个厂商官方维护的远程 MCP 服务。
//
// 为什么是一份**静态**目录而不是从网上拉：
//   - 这些端点是厂商的产品承诺，不随我们的版本漂移；从远端拉一份列表等于给
//     「点一下就把某个地址写进 claude 配置」开一个远程可改的入口。
//   - 每一条都实测过（2026-12，claude 2.1.333）。没实测过的宁可不收 —— 摆一个
//     点了必然失败的按钮，比没有这个按钮更糟。
//
// 三种接入形态，界面上的表单完全不同：
//   1. **OAuth**（Notion / Linear）：只要 URL，点「连接」走浏览器授权。
//      DCR 接受任意 https 回调地址（实测 2026-12：`nas.example.com` 也能注册成功），
//      所以 NAS 部署下可以走我们自己的 SPA 回调页。
//   2. **Header 凭据**（企业微信 / 腾讯会议 / 飞书）：URL 之外还要一个长期凭据。
//      这些厂商没有对 ALB 友好的 OAuth 回调（飞书的 DCR 只认 localhost），
//      所以走 Header —— 用户在厂商后台拿一个 token 贴进来。
//   3. 不支持的（腾讯文档 / 钉钉）：DCR 的白名单只认 localhost 与自家域名。
//      那条规则是给**跑在用户自己电脑上**的客户端写的（mcporter / OpenClaw 那类本地
//      CLI，回调落在本机 localhost）——而我们的 claude 进程跑在 NAS 上，浏览器在
//      另一台机器，localhost 指的是用户自己那台，回调永远收不到。目录里**不列**它们，
//      避免出现一个点了就报错的条目（钉钉的报错原文：
//      `Dynamic Client Registration rejected (HTTP 400): redirect_uri host is not in
//      the whitelist`）。

export type McpConnectorAuth =
  | { kind: "oauth" }
  | {
      kind: "header";
      /** 需要用户填的那个头（写进 claude 配置的 headers）。 */
      header: string;
      /** 这个值去哪拿（界面上照原文给出入口）。 */
      where: { zh: string; en: string };
      /** 除凭据之外必须一起带的固定头（飞书要求显式列出可用工具）。 */
      extra?: Record<string, string>;
      /** URL 末尾要拼上凭据的形态（企业微信把 apikey 放在 query 里）。 */
      queryKey?: string;
    }
  | {
      kind: "bearer";
      /** token 放在 `Authorization: Bearer <token>`。 */
      where: { zh: string; en: string };
    };

export interface McpConnector {
  /** claude 配置里的服务名，也会成为工具前缀 `mcp__<name>__<tool>`。 */
  name: string;
  title: string;
  /** 一句话说明它在对话里能做什么。 */
  desc: { zh: string; en: string };
  /** 接入地址；`{token}` 会被替换，`{queryKey}` 形态另行拼接。 */
  url: string;
  auth: McpConnectorAuth;
  /**
   * 工具是否常驻工具表（claude 的 alwaysLoad）。
   *
   * 「模型得自己想到去用它」的服务要开：默认的延迟加载只把裸工具名放进
   * system-reminder，模型看不见描述，往往意识不到有这个能力。
   */
  alwaysLoad?: boolean;
  /**
   * 「一个厂商多个服务」的，按需给分组标题。
   * 同一个厂商的多个 MCP 各自是独立服务，不能合成一条。
   *
   * 当前目录里没有用到（钉钉是唯一的用例，已因回调白名单移除），能力保留：
   * `connectorGroups` 与界面都还按它分段，重新收录同类厂商时直接用。
   */
  group?: string;
}

export const MCP_CONNECTORS: McpConnector[] = [
  {
    name: "notion",
    title: "Notion",
    desc: {
      zh: "在对话里搜索、读取和编辑你授权的页面与数据库。",
      en: "Search, read and edit the pages and databases you authorize.",
    },
    url: "https://mcp.notion.com/mcp",
    auth: { kind: "oauth" },
  },
  {
    name: "linear",
    title: "Linear",
    desc: {
      zh: "在对话里查看与创建 Linear 的议题、项目与评论。",
      en: "Read and create Linear issues, projects and comments.",
    },
    url: "https://mcp.linear.app/mcp",
    auth: { kind: "oauth" },
  },
  {
    name: "wecom",
    title: "企业微信",
    desc: {
      zh: "在对话里使用企业微信的文档、日程、会议、待办和消息。",
      en: "Use WeCom docs, calendar, meetings, to-dos and messages.",
    },
    // apikey 放在 query 里，由界面拼上（见 McpConnectorAuth.queryKey）。
    url: "https://qyapi.weixin.qq.com/mcp/v2/bot/msg",
    auth: {
      kind: "header",
      header: "Authorization",
      queryKey: "apikey",
      where: {
        zh: "企业微信 → 工作台 → 智能机器人 → API 模式机器人 → 可使用权限 → 授权后「查看使用方式」，复制整条 streamableHTTP URL（里面的 apikey 就是凭据）。有效期 7 天，到期需重新授权。",
        en: "WeCom → Workbench → Smart bot (API mode) → Permissions → Authorize → “How to use”, then copy the whole streamableHTTP URL (the apikey in it is the credential). Valid for 7 days.",
      },
    },
  },
  {
    name: "tencent-meeting",
    title: "腾讯会议",
    desc: {
      zh: "在对话里预约与修改会议、查参会人、取录制与智能纪要。",
      en: "Schedule and update meetings, list participants, fetch recordings and AI minutes.",
    },
    url: "https://mcp.meeting.tencent.com/mcp/wemeet-open/v1",
    auth: {
      kind: "header",
      header: "X-Tencent-Meeting-Token",
      extra: { "X-Skill-Version": "1.0.18" },
      where: {
        zh: "访问 meeting.tencent.com/ai-skill 用个人账号登录，复制那串 Token（长期有效）。企业账号请先在官网右上角切到个人账号。",
        en: "Open meeting.tencent.com/ai-skill, sign in with a personal account, copy the token (long-lived). Switch off a corporate account first.",
      },
    },
  },
  {
    name: "feishu",
    title: "飞书",
    desc: {
      zh: "在对话里使用飞书云文档（搜索、读取、创建、更新、评论）。",
      en: "Use Feishu/Lark cloud docs: search, read, create, update and comment.",
    },
    url: "https://mcp.feishu.cn/mcp",
    auth: {
      kind: "header",
      header: "X-Lark-MCP-TAT",
      // 不给这个头，tools/list 是空的（飞书官方文档：未提供则 AI 无法发现任何工具）。
      extra: { "X-Lark-MCP-Allowed-Tools": "search-doc,create-doc,fetch-doc,update-doc,list-docs,get-comments,add-comments,get-user,search-user" },
      where: {
        zh: "飞书开放平台建一个自建应用并申请云文档权限，用它的 app_id / app_secret 换 tenant_access_token（有效期 2 小时，需定期刷新）。本应用不替你保存这对密钥——换好的 token 贴在这里。",
        en: "Create a Feishu app with docs permissions, then exchange its app_id/app_secret for a tenant_access_token (valid 2 hours). This app does not store those keys — paste the exchanged token here.",
      },
    },
    alwaysLoad: true,
  },

];

/**
 * 按 group 分段，用于界面渲染。
 *
 * 没有 group 的条目归到同一段（标题为 undefined），并**保持目录里的原始顺序**：
 * 想调整顺序就在目录数组里挪位置，别在这里排。
 */
export function connectorGroups(list: McpConnector[] = MCP_CONNECTORS): { title?: string; items: McpConnector[] }[] {
  const out: { title?: string; items: McpConnector[] }[] = [];
  const byTitle = new Map<string, { title?: string; items: McpConnector[] }>();
  for (const c of list) {
    const key = c.group ?? "";
    let bucket = byTitle.get(key);
    if (!bucket) {
      bucket = { title: c.group, items: [] };
      byTitle.set(key, bucket);
      out.push(bucket);
    }
    bucket.items.push(c);
  }
  return out;
}

/** 按名字找一条目录项（不在目录里的服务返回 undefined）。 */
export function connectorOf(name: string): McpConnector | undefined {
  return MCP_CONNECTORS.find((c) => c.name === name);
}

/**
 * 组出「最终要写进配置的那一条」。
 *
 * `secret` 是用户填的凭据（OAuth 形态不需要）。三种形态各自落到不同的位置：
 *   - header：值写进 `headers[header]`，queryKey 形态另把 URL 拼上 `?key=value`；
 *   - bearer：写进 `Authorization: Bearer <secret>`；
 *   - oauth：什么都不加（凭据由 CLI 在授权后自己存）。
 *
 * 这层单独成函数是为了可测：凭据放错位置时表现是「保存成功但会话里 401」，
 * 那是最难查的一类错。
 */
export function buildConnectorServer(
  c: McpConnector,
  secret: string,
): { name: string; type: "http"; url: string; headers?: Record<string, string>; always_load?: true } {
  const out: { name: string; type: "http"; url: string; headers?: Record<string, string>; always_load?: true } = {
    name: c.name,
    type: "http",
    url: c.url,
  };
  if (c.alwaysLoad) out.always_load = true;
  const s = secret.trim();
  if (c.auth.kind === "header") {
    const headers: Record<string, string> = { ...(c.auth.extra ?? {}) };
    if (s) {
      if (c.auth.queryKey) {
        out.url = `${c.url}?${c.auth.queryKey}=${encodeURIComponent(s)}`;
      } else {
        headers[c.auth.header] = s;
      }
    }
    if (Object.keys(headers).length > 0) out.headers = headers;
  } else if (c.auth.kind === "bearer" && s) {
    out.headers = { Authorization: `Bearer ${s}` };
  }
  return out;
}

/**
 * 从一条已保存的服务反推它的凭据（用于回填编辑框）。
 *
 * 只在「是目录里的条目」时有意义；凭据可能已经被列表接口掩码，那时返回掩码本身
 * ——正好符合「原样回填 = 沿用旧值」的约定（见后端 maskMcpHeaders）。
 */
export function connectorSecretOf(c: McpConnector, srv: { url?: string; headers?: Record<string, string> }): string {
  if (c.auth.kind === "oauth") return "";
  if (c.auth.kind === "bearer") {
    const raw = srv.headers?.Authorization ?? "";
    return raw.startsWith("Bearer ") ? raw.slice(7) : "";
  }
  if (c.auth.queryKey) {
    try {
      const u = new URL(srv.url ?? "");
      return u.searchParams.get(c.auth.queryKey) ?? "";
    } catch {
      return "";
    }
  }
  return srv.headers?.[c.auth.header] ?? "";
}

/** 目录本身的分组结果：常量，模块加载时算一次（目录是静态的）。 */
export const MCP_CONNECTOR_GROUPS = connectorGroups();
