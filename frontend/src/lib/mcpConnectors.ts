// 「官方连接器」目录：几个厂商官方维护的远程 MCP 服务。
//
// 为什么是一份**静态**目录而不是从网上拉：
//   - 这些端点是厂商的产品承诺，不随我们的版本漂移；从远端拉一份列表等于给
//     「点一下就把某个地址写进 claude 配置」开一个远程可改的入口。
//   - 每一条都实测过（2026-12，claude 2.1.333）。没实测过的宁可不收 —— 摆一个
//     点了必然失败的按钮，比没有这个按钮更糟。
//
// 三种接入形态，界面上的表单完全不同：
//   1. **OAuth**（Notion / Linear / 钉钉）：只要 URL，点「连接」走浏览器授权。
//      DCR 接受任意 https 回调地址，所以 NAS 部署下可以走我们自己的 SPA 回调页。
//   2. **Header 凭据**（企业微信 / 腾讯会议 / 飞书）：URL 之外还要一个长期凭据。
//      这些厂商没有对 ALB 友好的 OAuth 回调（飞书的 DCR 只认 localhost），
//      所以走 Header —— 用户在厂商后台拿一个 token 贴进来。
//   3. 不支持的（腾讯文档）：DCR 只认 localhost 与自家域名，NAS 上无解，
//      目录里**不列**它，避免出现一个点了就报错的条目。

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
   * 钉钉这类「一个厂商多个服务」的，按需给分组标题。
   * 同一个厂商的多个 MCP 各自是独立服务（日历 / 文档 / 待办…），不能合成一条。
   */
  group?: string;
}

/**
 * 钉钉的接入地址规律（实测从 `https://mcp.dingtalk.com/mcp/market/detail?mcpId=` 取到，
 * 每个都是 `https://mcp-gw.dingtalk.com/oauth/server/<serverName>`）。
 * 授权服务器是 `mcp-gw2.dingtalk.com`，DCR 接受任意 https 回调。
 */
const DING = "https://mcp-gw.dingtalk.com/oauth/server/";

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

  // 钉钉：一个厂商多个独立服务，各自一条（不能合成一条 —— 它们的工具面完全不同）。
  {
    name: "dingtalk-calendar",
    group: "钉钉",
    title: "钉钉日历",
    desc: { zh: "查询闲忙、创建与修改日程、预订会议室。", en: "Check availability, create and update events, book meeting rooms." },
    url: `${DING}calendar`,
    auth: { kind: "oauth" },
  },
  {
    name: "dingtalk-doc",
    group: "钉钉",
    title: "钉钉文档",
    desc: { zh: "读写钉钉文档与知识库。", en: "Read and write DingTalk docs and knowledge bases." },
    url: `${DING}doc`,
    auth: { kind: "oauth" },
  },
  {
    name: "dingtalk-todo",
    group: "钉钉",
    title: "钉钉待办",
    desc: { zh: "创建、查询、完成待办事项。", en: "Create, list and complete to-dos." },
    url: `${DING}todo`,
    auth: { kind: "oauth" },
  },
  {
    name: "dingtalk-contact",
    group: "钉钉",
    title: "钉钉通讯录",
    desc: { zh: "按关键词、手机号查同事与部门。", en: "Look up people and departments by keyword or phone." },
    url: `${DING}contact`,
    auth: { kind: "oauth" },
  },
  {
    name: "dingtalk-aitable",
    group: "钉钉",
    title: "钉钉 AI 表格",
    desc: { zh: "读写 AI 表格的表结构、字段与记录。", en: "Work with AI tables: schemas, fields and records." },
    url: `${DING}aitable`,
    auth: { kind: "oauth" },
  },
  {
    name: "dingtalk-sheet",
    group: "钉钉",
    title: "钉钉表格",
    desc: { zh: "读写钉钉电子表格。", en: "Read and write DingTalk spreadsheets." },
    url: `${DING}sheet`,
    auth: { kind: "oauth" },
  },
  {
    name: "dingtalk-group",
    group: "钉钉",
    title: "钉钉群聊",
    desc: { zh: "查询群会话并发送群消息。", en: "List group chats and send group messages." },
    url: `${DING}group`,
    auth: { kind: "oauth" },
  },
  {
    name: "dingtalk-conference",
    group: "钉钉",
    title: "钉钉视频会议",
    desc: { zh: "预约与管理钉钉视频会议。", en: "Schedule and manage DingTalk video meetings." },
    url: `${DING}conference`,
    auth: { kind: "oauth" },
  },
  {
    name: "dingtalk-oa",
    group: "钉钉",
    title: "钉钉 OA 审批",
    desc: { zh: "发起、同意、拒绝与撤销审批单。", en: "Submit, approve, reject and revoke approval requests." },
    url: `${DING}oa`,
    auth: { kind: "oauth" },
  },
  {
    name: "dingtalk-mail",
    group: "钉钉",
    title: "钉钉邮箱",
    desc: { zh: "收发与检索钉钉邮箱的邮件。", en: "Read, send and search DingTalk mail." },
    url: `${DING}mail`,
    auth: { kind: "oauth" },
  },
  {
    name: "dingtalk-drive",
    group: "钉钉",
    title: "钉钉钉盘",
    desc: { zh: "浏览与读写钉盘里的文件。", en: "Browse and work with files in DingTalk Drive." },
    url: `${DING}drive`,
    auth: { kind: "oauth" },
  },
  {
    name: "dingtalk-report",
    group: "钉钉",
    title: "钉钉日志",
    desc: { zh: "读取日志模板、查看与提交日志（日报周报）。", en: "List report templates, read and submit work logs." },
    url: `${DING}report`,
    auth: { kind: "oauth" },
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
