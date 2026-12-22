// 对话正文里的外链图标：按域名给不同平台的标记（对齐 DSH 的站点图标观感）。
//
// 不请求 favicon / 第三方服务：图标全部自绘内联 SVG，用 currentColor 跟随链接色，
// 不暴露「这条消息被打开了」也不受 NAS 离线环境影响。认不出的域名用地球图标兜底。
// 形状只是装饰（aria-hidden），可访问名称仍来自链接文字。
import type { ReactNode } from "react";
import { IconGitHub, IconGlobe } from "./Icons";

export type LinkPlatform =
  | "github"
  | "gitlab"
  | "youtube"
  | "bilibili"
  | "twitter"
  | "wechat"
  | "feishu"
  | "arxiv"
  | "npm"
  | "pypi"
  | "zhihu"
  | "wikipedia"
  | "stackoverflow"
  | "huggingface"
  | "mail"
  | "web";

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * 把 URL 归到平台。纯函数、方便单测；只认协议与主机名，不看路径。
 * `mailto:` 单列一档（邮箱图标），其它无法解析的地址按通用网页处理。
 */
export function linkPlatform(href: string): LinkPlatform {
  const raw = href.trim();
  if (/^mailto:/i.test(raw)) return "mail";
  let host = "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "web";
    host = parsed.hostname.toLowerCase();
  } catch {
    return "web";
  }
  if (!host) return "web";
  if (
    hostMatches(host, "github.com") ||
    hostMatches(host, "githubusercontent.com") ||
    hostMatches(host, "github.io")
  ) {
    return "github";
  }
  if (hostMatches(host, "gitlab.com")) return "gitlab";
  if (hostMatches(host, "youtube.com") || host === "youtu.be") return "youtube";
  if (hostMatches(host, "bilibili.com") || host === "b23.tv") return "bilibili";
  if (hostMatches(host, "x.com") || hostMatches(host, "twitter.com")) return "twitter";
  if (hostMatches(host, "weixin.qq.com") || hostMatches(host, "wechat.com")) return "wechat";
  if (
    hostMatches(host, "feishu.cn") ||
    hostMatches(host, "larksuite.com") ||
    hostMatches(host, "larkoffice.com")
  ) {
    return "feishu";
  }
  if (hostMatches(host, "arxiv.org")) return "arxiv";
  if (hostMatches(host, "npmjs.com") || hostMatches(host, "npmjs.org") || host === "npm.im") {
    return "npm";
  }
  if (hostMatches(host, "pypi.org")) return "pypi";
  if (hostMatches(host, "zhihu.com")) return "zhihu";
  if (hostMatches(host, "wikipedia.org")) return "wikipedia";
  if (hostMatches(host, "stackoverflow.com") || hostMatches(host, "stackexchange.com")) {
    return "stackoverflow";
  }
  if (hostMatches(host, "huggingface.co")) return "huggingface";
  return "web";
}

function Glyph({ platform }: { platform: LinkPlatform }): ReactNode {
  const line = {
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.8,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  switch (platform) {
    case "github":
      return <IconGitHub size={24} />;
    case "gitlab":
      return (
        <>
          <path {...line} d="M12 3 21 19H3z" />
          <path {...line} d="M8 12h8" />
        </>
      );
    case "youtube":
      return (
        <>
          <rect {...line} x="2.5" y="5" width="19" height="14" rx="4" />
          <path d="M10 9.2 15.2 12 10 14.8Z" fill="currentColor" stroke="none" />
        </>
      );
    case "bilibili":
      return (
        <>
          <rect {...line} x="3" y="6" width="18" height="13" rx="3" />
          <path {...line} d="m7.5 3 3 3M16.5 3l-3 3M8.5 11v2.2M15.5 11v2.2" />
        </>
      );
    case "twitter":
      return <path {...line} d="M4.5 4.5 19.5 19.5M19.5 4.5 4.5 19.5" />;
    case "wechat":
      return (
        <>
          <path {...line} d="M9.5 5C5.9 5 3 7.3 3 10.1c0 1.6 1 3 2.6 3.9L5 16.5l2.5-1.4c.6.2 1.3.3 2 .3 3.6 0 6.5-2.3 6.5-5.3S13.1 5 9.5 5Z" />
          <path {...line} d="M14.4 10.6c2.8 0 5.1 1.8 5.1 4 0 1.2-.7 2.2-1.9 2.9l.4 1.9-1.8-1c-.6.1-1.2.2-1.8.2-2.8 0-5.1-1.8-5.1-4" />
        </>
      );
    case "feishu":
      return (
        <>
          <path {...line} d="M3 12 21 4l-7 16-4-6z" />
          <path {...line} d="m10 14 11-10" />
        </>
      );
    case "arxiv":
      return (
        <>
          <circle {...line} cx="12" cy="12" r="2" />
          <ellipse {...line} cx="12" cy="12" rx="9.5" ry="4" transform="rotate(35 12 12)" />
          <ellipse {...line} cx="12" cy="12" rx="9.5" ry="4" transform="rotate(-35 12 12)" />
        </>
      );
    case "npm":
      return (
        <>
          <rect {...line} x="3" y="5" width="18" height="14" rx="2.5" />
          <path {...line} d="M7 9v6M11 9v6M15 9v6M18 9v6" />
        </>
      );
    case "pypi":
      return (
        <>
          <path {...line} d="M12 3 20 7.5v9L12 21l-8-4.5v-9z" />
          <path {...line} d="M4 7.5 12 12l8-4.5M12 12v9" />
        </>
      );
    case "zhihu":
      return (
        <>
          <rect {...line} x="3" y="4" width="18" height="16" rx="3" />
          <path {...line} d="M8 8.5h8M12 8.5v7M9 12.5h6" />
        </>
      );
    case "wikipedia":
      return (
        <>
          <path {...line} d="M3 6h5l4 12 4-12h5" />
          <path {...line} d="M8.5 6 12 18l3.5-12" />
        </>
      );
    case "stackoverflow":
      return (
        <>
          <path {...line} d="M5 14v5h14v-5" />
          <path {...line} d="M8 12.5 15.5 15M8.5 9.2l7 2.6M9.8 6.2l6 3.8M11.8 3.8l4.4 5.2" />
        </>
      );
    case "huggingface":
      return (
        <>
          <circle {...line} cx="12" cy="12" r="8.5" />
          <path {...line} d="M8.5 10v1M15.5 10v1M8.2 14.2c1.1 1.2 2.4 1.8 3.8 1.8s2.7-.6 3.8-1.8" />
        </>
      );
    case "mail":
      return (
        <>
          <rect {...line} x="3" y="5" width="18" height="14" rx="2.5" />
          <path {...line} d="m4 7 8 6 8-6" />
        </>
      );
    default:
      return <IconGlobe size={24} />;
  }
}

/** 外链平台图标；未知域名回落到地球图标。 */
export function LinkIcon({
  href,
  size = 12,
  className = "",
}: {
  href: string;
  size?: number;
  className?: string;
}) {
  const platform = linkPlatform(href);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className={className}
      data-platform={platform}
      aria-hidden="true"
      focusable="false"
    >
      <Glyph platform={platform} />
    </svg>
  );
}
