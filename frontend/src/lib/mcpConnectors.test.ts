import { describe, expect, it } from "vitest";
import { MCP_CONNECTORS, buildConnectorServer, connectorGroups, connectorOf, connectorSecretOf } from "./mcpConnectors";

describe("连接器目录", () => {
  it("服务名唯一且符合 claude 的命名规则", () => {
    const names = MCP_CONNECTORS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
  });

  it("不收录 NAS 上必然失败的条目（腾讯文档的 DCR 只认 localhost 与自家域名）", () => {
    expect(MCP_CONNECTORS.some((c) => c.name === "tencent-docs")).toBe(false);
  });

  it("每条都有中文与英文说明", () => {
    for (const c of MCP_CONNECTORS) {
      expect(c.desc.zh.length).toBeGreaterThan(0);
      expect(c.desc.en.length).toBeGreaterThan(0);
    }
  });
});

describe("buildConnectorServer", () => {
  it("OAuth 形态只写地址，不写 headers", () => {
    const s = buildConnectorServer(connectorOf("notion")!, "");
    expect(s).toEqual({ name: "notion", type: "http", url: "https://mcp.notion.com/mcp" });
  });

  it("header 形态把凭据写进指定的头", () => {
    const s = buildConnectorServer(connectorOf("tencent-meeting")!, "tok-123");
    expect(s.url).toBe("https://mcp.meeting.tencent.com/mcp/wemeet-open/v1");
    expect(s.headers).toEqual({ "X-Skill-Version": "1.0.18", "X-Tencent-Meeting-Token": "tok-123" });
  });

  it("queryKey 形态把凭据拼进 URL（企业微信的 apikey）", () => {
    const s = buildConnectorServer(connectorOf("wecom")!, "abc def");
    expect(s.url).toBe("https://qyapi.weixin.qq.com/mcp/v2/bot/msg?apikey=abc%20def");
    // apikey 在 query 里，就不该再往 headers 里塞一个同名凭据。
    expect(s.headers ?? {}).not.toHaveProperty("Authorization");
  });

  it("飞书即使没填 token 也要带上 Allowed-Tools，否则 tools/list 是空的", () => {
    const s = buildConnectorServer(connectorOf("feishu")!, "");
    expect(s.headers?.["X-Lark-MCP-Allowed-Tools"]).toBeTruthy();
    expect(s.headers).not.toHaveProperty("X-Lark-MCP-TAT");
    expect(s.always_load).toBe(true);
  });
});

describe("connectorSecretOf", () => {
  it("从已保存的服务里取回凭据（编辑时回填）", () => {
    expect(connectorSecretOf(connectorOf("tencent-meeting")!, { headers: { "X-Tencent-Meeting-Token": "t1" } })).toBe("t1");
    expect(connectorSecretOf(connectorOf("wecom")!, { url: "https://x/y?apikey=k1" })).toBe("k1");
    expect(connectorSecretOf(connectorOf("notion")!, { url: "https://mcp.notion.com/mcp" })).toBe("");
  });

  it("掩码原样返回（等于「沿用旧值」）", () => {
    expect(connectorSecretOf(connectorOf("tencent-meeting")!, { headers: { "X-Tencent-Meeting-Token": "redacted" } })).toBe("redacted");
  });
});

describe("URL query 里的凭据", () => {
  it("列表被后端掩码后，connectorSecretOf 取回的是掩码本身（= 沿用旧值）", () => {
    const c = connectorOf("wecom")!;
    expect(connectorSecretOf(c, { url: "https://qyapi.weixin.qq.com/mcp/v2/bot/msg?apikey=redacted" })).toBe("redacted");
  });

  it("重新保存时掩码原样回传，class 后端认它", () => {
    const c = connectorOf("wecom")!;
    const s = buildConnectorServer(c, "redacted");
    expect(s.url).toContain("apikey=");
    // 掩码要原样带上（后端按「值等于掩码」还原真值），不能被 URL 编码成别的写法。
    expect(decodeURIComponent(s.url)).toContain("apikey=redacted");
  });
});

describe("connectorGroups", () => {
  it("无 group 的条目归一段且保持在原顺序", () => {
    const g = connectorGroups();
    expect(g[0].title).toBeUndefined();
    expect(g[0].items.map((c) => c.name)).toEqual(["notion", "linear", "wecom", "tencent-meeting", "feishu"]);
  });

  it("钉钉的 12 个服务归到同一段，且都是 OAuth", () => {
    const ding = connectorGroups().find((g) => g.title === "钉钉");
    expect(ding).toBeTruthy();
    expect(ding!.items).toHaveLength(12);
    for (const c of ding!.items) {
      expect(c.auth.kind).toBe("oauth");
      expect(c.url).toMatch(/^https:\/\/mcp-gw\.dingtalk\.com\/oauth\/server\//);
    }
    // 名字唯一（否则 claude 配置里会互相覆盖）。
    expect(new Set(ding!.items.map((c) => c.name)).size).toBe(12);
  });

  it("分组不丢条目", () => {
    const total = connectorGroups().reduce((n, g) => n + g.items.length, 0);
    expect(total).toBe(MCP_CONNECTORS.length);
  });
});
