import { useCallback, useEffect, useState } from "react";
import { IconChevronRight, IconInject } from "../common/Icons";
import { useT } from "../../lib/i18n";
import { injectLabel, type InjectItem } from "../../lib/model";
import { apiFetch } from "../../lib/runtime";
import { injectRowGroups, stripSystemReminder } from "../../lib/injection";
import { Markdown } from "../common/Markdown";

/**
 * 一整组「上下文注入」：**至多三行**（MCP 说明 / 技能清单 / 项目说明文件）。
 *
 * 形状对齐 DSH 的 `ContextInjectionRow`：**行标题恒定**（这里是三类各自的固定标题），
 * 行上不挂摘要——摘要会说「22 个」「等 2 个」，那是把名单压成一个数字之后再换个说法，
 * 点开就能看到真实名单，没有必要先在行上复述一遍。
 *
 * 其余类型的注入**完全不渲染**（理由见 `lib/injection.ts`）。
 *
 * 展开某一行 = 该行条目按物理行号回源拉正文，正文按 Markdown 铺开（单条最大 2 万字符，
 * 不随转录下发）。
 */
export function InjectGroup({ items, sessionId }: { items: InjectItem[]; sessionId?: string }) {
  const groups = injectRowGroups(items);
  return (
    <div className="space-y-0.5">
      {groups.map((group) => (
        <InjectGroupRow key={group.type} group={group} sessionId={sessionId} />
      ))}
    </div>
  );
}

/** 一行注入：标题 + 展开看正文。 */
function InjectGroupRow({
  group,
  sessionId,
}: {
  group: ReturnType<typeof injectRowGroups>[number];
  sessionId?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);

  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="group flex w-full items-center gap-1.5 rounded-lg px-1.5 py-0.5 text-left chat-tertiary text-faint hover:bg-panel-strong/60 hover:text-muted"
      >
        <IconChevronRight size={11} className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`} />
        <IconInject size={11} className="shrink-0" />
        <span className="shrink-0">{t("上下文注入", "Context injection")}</span>
        {/* 与 DSH 的 `.sep` 同一个形状：2px 圆点，让两段可读内容分开，不进无障碍名。 */}
        <span aria-hidden className="size-0.5 shrink-0 rounded-full bg-faint" />
        <span className="min-w-0 flex-1 truncate text-muted">{injectLabel({ injectType: group.type })}</span>
      </button>
      {open && (
        <div className="space-y-1 pb-1 pl-[19px]">
          {group.items.map((item) => (
            <InjectBody key={item.id} item={item} sessionId={sessionId} />
          ))}
        </div>
      )}
    </div>
  );
}

/** 一条注入的展开体：**只有正文块**，不列名单、不写来源。 */
function InjectBody({ item, sessionId }: { item: InjectItem; sessionId?: string }) {
  const t = useT();
  const [body, setBody] = useState<InjectionBody | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "missing">("idle");

  const load = useCallback(async () => {
    // 没有行号（老数据、或本轮还没有物理行号）就没法按行取正文。
    if (item.row === undefined || !sessionId) {
      setState("missing");
      return;
    }
    setState("loading");
    try {
      const res = await apiFetch<InjectionBody>(
        `/api/history/injection-body?id=${encodeURIComponent(sessionId)}&row=${item.row}`,
      );
      setBody(res ?? null);
      setState(res?.text ? "idle" : "missing");
    } catch {
      // 404 是常态：文件可能已被压缩改写（行号对不上）。界面说「正文不可用」比报错好。
      setBody(null);
      setState("missing");
    }
  }, [item.row, sessionId]);

  useEffect(() => {
    // 只在第一次展开时拉；收起再展开不重复请求。
    if (state === "idle" && body === null) void load();
  }, [state, body, load]);

  if (state === "loading") {
    return <p className="chat-caption text-faint">{t("正在读取正文…", "Loading body…")}</p>;
  }
  if (state === "missing" || !body?.text) {
    return <p className="chat-caption text-faint">{t("正文不可用（转录已被改写）", "Body unavailable (transcript was rewritten)")}</p>;
  }
  return (
    <>
      {/* 正文是 Markdown（技能清单是 `- 名字: 描述` 列表、AGENTS.md 整份是标题 + 围栏），
          外层还裹着 CLI 的 `<system-reminder>` 边界标记。按等宽纯文本铺开时，读者看到的是
          「一坨尖括号 + 一堆没排版的标记」，与思考块里同样内容的观感差一截。
          所以走同一个 `common/Markdown`，只把边界标记剥掉（`stripSystemReminder`）。

          限高从 141px 提到 280px：141 是按 10.5px 等宽正文定的（约 8 行），换成 11.5px
          Markdown 之后标题与列表间距把行数压到 4 行左右，展开一次几乎什么都看不到。 */}
      <div className="thin-scroll max-h-[280px] overflow-auto rounded-lg bg-panel-strong/60 px-3 py-2">
        <Markdown
          text={stripSystemReminder(body.text)}
          // 字号走「阅读」档（与思考正文同一档）：这里是要读的正文，不是工具行那种 chrome。
          // `text-muted` 留着——注入是背景信息，不该和回答正文抢同一档颜色。
          className="chat-reading leading-relaxed text-muted [&_strong]:text-ink-2 [&_h1]:text-ink-2 [&_h2]:text-ink-2 [&_h3]:text-ink-2"
        />
      </div>
      {body.truncated && (
        <p className="text-[10px] text-faint">
          {t(`已截断（原文 ${body.total} 字符）`, `Truncated (${body.total} chars)`)}
        </p>
      )}
    </>
  );
}

/** 一条注入的正文（`GET /api/history/injection-body` 的回包，见后端 `history.InjectionBody`）。 */
interface InjectionBody {
  row: number;
  type: string;
  role?: string;
  text: string;
  truncated?: boolean;
  total?: number;
  /** 涉及的文件路径（`instructions` 才有）。 */
  files?: string[];
}
