import { button, md, menuCard, replyPages, workspaceName } from "./cards.js";
import type { FeishuCard } from "./contracts.js";
import { excerpt } from "./history.js";
import type {
  WebCrawlResult,
  WebFetchResult,
  WebMapResult,
  WebScrapeResult,
  WebSearchRpcResult,
} from "./rpc-types.js";

const SEARCH_PAGE_SIZE = 4;
const MAP_PAGE_SIZE = 8;
const MAP_ACTION_LIMIT = 4;
const CRAWL_PAGE_SIZE = 2;

export function isSafeHttpUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  if (/[\s<>()[\]]/.test(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function shortLabel(raw: string, max: number): string {
  const single = raw.replace(/\s+/g, " ").trim();
  if (single.length <= max) return single;
  let end = Math.max(1, max - 1);
  if (single.charCodeAt(end - 1) >= 0xd800 && single.charCodeAt(end - 1) <= 0xdbff) end -= 1;
  return `${single.slice(0, end)}…`;
}

function safeTitle(raw: string | null | undefined, fallback: string): string {
  const cleaned = (raw ?? "").replace(/[\r\n[\]]+/g, " ").trim();
  return cleaned || fallback;
}

function scopeMeta(workspace: string, sessionId: string | null): string {
  const sess = sessionId ? `会话 \`${sessionId.slice(0, 8)}\`` : "未绑定会话";
  return `工作区 \`${workspaceName(workspace)}\` · ${sess}`;
}

export function webLoadingCard(input: {
  command: string;
  target: string;
  workspace: string;
  sessionId: string | null;
  detail?: string;
}): FeishuCard {
  const lines = [
    scopeMeta(input.workspace, input.sessionId),
    `目标：\`${excerpt(input.target, 160)}\``,
    input.detail ?? "正在通过 Daemon 执行请求，完成后自动更新本卡片…",
  ];
  return menuCard(`praxis · ${input.command} · 处理中`, "blue", [md(lines.join("\n"))], "turns");
}

export function webErrorCard(input: {
  command: string;
  target: string;
  message: string;
  backend?: string | null;
  status?: number | null;
  workspace?: string | null;
  sessionId?: string | null;
  retryCrawlRef?: string | null;
}): FeishuCard {
  const metaParts: string[] = [];
  if (input.workspace) metaParts.push(scopeMeta(input.workspace, input.sessionId ?? null));
  if (input.backend) metaParts.push(`后端 \`${input.backend}\``);
  if (typeof input.status === "number" && input.status > 0) metaParts.push(`HTTP ${input.status}`);
  const lines: string[] = [];
  if (metaParts.length > 0) lines.push(metaParts.join(" · "));
  if (input.target) lines.push(`目标：\`${excerpt(input.target, 180)}\``);
  lines.push(`错误：${excerpt(input.message, 600)}`);
  const elements: Array<Record<string, unknown>> = [md(lines.join("\n"))];
  if (input.retryCrawlRef) {
    elements.push(button("重新查询状态", { action: "web_crawl_refresh", ref: input.retryCrawlRef }));
  }
  return menuCard(`praxis · ${input.command} · 失败`, "orange", elements, "turns");
}

export interface WebSearchCiteItem {
  title: string;
  url: string;
  snippet?: string;
}

export function collectSearchItems(result: WebSearchRpcResult): WebSearchCiteItem[] {
  const out: WebSearchCiteItem[] = [];
  const seen = new Set<string>();
  for (const r of result.results ?? []) {
    if (!isSafeHttpUrl(r.url) || seen.has(r.url)) continue;
    seen.add(r.url);
    out.push({
      title: safeTitle(r.title, r.url),
      url: r.url,
      ...(r.snippet ? { snippet: r.snippet } : {}),
    });
  }
  for (const c of result.citations ?? []) {
    if (!isSafeHttpUrl(c.url) || seen.has(c.url)) continue;
    seen.add(c.url);
    out.push({ title: safeTitle(c.title, c.url), url: c.url });
  }
  return out;
}

export function webSearchCard(input: {
  ref: string;
  workspace: string;
  sessionId: string | null;
  result: WebSearchRpcResult;
  items: WebSearchCiteItem[];
  page: number;
}): FeishuCard {
  const { result, items } = input;
  const totalPages = Math.max(1, Math.ceil(items.length / SEARCH_PAGE_SIZE));
  const page = Math.max(0, Math.min(input.page, totalPages - 1));
  const start = page * SEARCH_PAGE_SIZE;
  const slice = items.slice(start, start + SEARCH_PAGE_SIZE);

  const elements: Array<Record<string, unknown>> = [
    md(
      `${scopeMeta(input.workspace, input.sessionId)} · 后端 \`${result.backend}\`\n查询：\`${excerpt(result.query, 120)}\` · 共 ${items.length} 条 · 第 ${page + 1}/${totalPages} 页`,
    ),
  ];

  if (slice.length === 0) {
    elements.push(md("未找到可展示的 http/https 搜索结果。"));
  } else {
    const lines: string[] = [];
    for (let i = 0; i < slice.length; i += 1) {
      const idx = start + i;
      const item = slice[i]!;
      const title = excerpt(item.title, 80);
      const snippet = item.snippet
        ? `\n  ${excerpt(item.snippet.replace(/\s+/g, " "), 160)}`
        : "";
      lines.push(`${idx + 1}. [${title}](${item.url})${snippet}`);
    }
    elements.push(md(lines.join("\n\n")));
    for (let i = 0; i < slice.length; i += 1) {
      const idx = start + i;
      const item = slice[i]!;
      elements.push(
        button(`引用 #${idx + 1} · ${shortLabel(item.title, 28)}`, {
          action: "web_cite",
          ref: input.ref,
          index: idx,
        }, i === 0 ? "primary" : "default"),
      );
      elements.push(
        button(`抓取 #${idx + 1} · ${shortLabel(item.title, 28)}`, {
          action: "web_scrape_url",
          ref: input.ref,
          index: idx,
        }),
      );
    }
  }

  if (totalPages > 1) {
    if (page > 0) {
      elements.push(button("上一页", { action: "web_page", ref: input.ref, page: page - 1 }));
    }
    if (page + 1 < totalPages) {
      elements.push(button("下一页", { action: "web_page", ref: input.ref, page: page + 1 }));
    }
  }
  return menuCard("网页搜索 · " + shortLabel(result.query, 36), "blue", elements, "turns");
}

export function webFetchCard(input: {
  ref: string;
  workspace: string;
  sessionId: string | null;
  result: WebFetchResult;
  page: number;
}): FeishuCard {
  const { result } = input;
  const rawText = result.text?.trim();
  const safeBody = rawText || "（空正文）";
  const pages = replyPages(safeBody);
  const page = Math.max(0, Math.min(input.page, pages.length - 1));
  const statusText = typeof result.status === "number" ? `HTTP ${result.status}` : "完成";
  const ct = result.content_type ? ` · ${excerpt(result.content_type, 40)}` : "";
  const trunc = result.truncated ? " · 已截断" : "";
  const linkLine = isSafeHttpUrl(result.url) ? `[${excerpt(result.url, 100)}](${result.url})` : `\`${excerpt(result.url, 100)}\``;
  const elements: Array<Record<string, unknown>> = [
    md(`${scopeMeta(input.workspace, input.sessionId)} · ${statusText}${ct}${trunc}\n${linkLine}\n第 ${page + 1}/${pages.length} 页`),
    md(pages[page]!),
  ];
  if (pages.length > 1) {
    if (page > 0) elements.push(button("上一页", { action: "web_page", ref: input.ref, page: page - 1 }));
    if (page + 1 < pages.length) elements.push(button("下一页", { action: "web_page", ref: input.ref, page: page + 1 }));
  }
  if (result.truncated && result.output_id && input.sessionId) {
    elements.push(button("读取完整归档", { action: "web_archive_more", ref: input.ref, offset: 0 }));
  }
  if (isSafeHttpUrl(result.url)) {
    elements.push(button("引用到当前会话", { action: "web_cite", ref: input.ref }, "primary"));
  }
  return menuCard("网页读取 · " + shortLabel(result.url, 38), "blue", elements, "turns");
}

export function webScrapeCard(input: {
  ref: string;
  workspace: string;
  sessionId: string | null;
  result: WebScrapeResult;
  page: number;
}): FeishuCard {
  const { result } = input;
  const rawMarkdown = result.markdown?.trim();
  const rawHtml = result.html?.trim();
  const bodyText = rawMarkdown
    ? rawMarkdown
    : rawHtml
      ? (() => {
        let fence = "```";
        while (rawHtml.includes(fence)) fence += "`";
        return `${fence}html\n${rawHtml}\n${fence}`;
      })()
      : "（无正文内容）";
  const pages = replyPages(bodyText);
  const page = Math.max(0, Math.min(input.page, pages.length - 1));
  const url = isSafeHttpUrl(result.final_url) ? result.final_url : result.url;
  const title = safeTitle(result.title, url);
  const statusText = result.status > 0 ? `HTTP ${result.status}` : "完成";
  const trunc = result.truncated ? " · 已截断" : "";
  const metaLines = [
    `${scopeMeta(input.workspace, input.sessionId)} · 后端 \`${result.backend}\` · ${statusText}${trunc}`,
    isSafeHttpUrl(url) ? `**[${excerpt(title, 90)}](${url})**` : `**${excerpt(title, 90)}**`,
  ];
  if (result.description) {
    metaLines.push(`摘要：${excerpt(result.description.replace(/\s+/g, " "), 180)}`);
  }
  if (result.canonical && isSafeHttpUrl(result.canonical) && result.canonical !== url) {
    metaLines.push(`Canonical：${result.canonical}`);
  }
  const safeLinks = (result.links ?? []).filter((l) => isSafeHttpUrl(l.url));
  metaLines.push(`第 ${page + 1}/${pages.length} 页${safeLinks.length > 0 ? ` · 发现 ${safeLinks.length} 条链接` : ""}`);

  const elements: Array<Record<string, unknown>> = [
    md(metaLines.join("\n")),
    md(pages[page]!),
  ];
  if (page === pages.length - 1 && safeLinks.length > 0) {
    const preview = safeLinks.slice(0, 5).map((l, idx) => `${idx + 1}. [${excerpt(safeTitle(l.text ?? l.title, l.url), 60)}](${l.url})`);
    const more = safeLinks.length > 5 ? `\n… 另有 ${safeLinks.length - 5} 条链接` : "";
    elements.push(md("**页面链接**\n" + preview.join("\n") + more));
  }
  if (pages.length > 1) {
    if (page > 0) elements.push(button("上一页", { action: "web_page", ref: input.ref, page: page - 1 }));
    if (page + 1 < pages.length) elements.push(button("下一页", { action: "web_page", ref: input.ref, page: page + 1 }));
  }
  if (result.truncated && result.output_id && input.sessionId) {
    elements.push(button("读取完整归档", { action: "web_archive_more", ref: input.ref, offset: 0 }));
  }
  if (isSafeHttpUrl(url)) {
    elements.push(button("引用到当前会话", { action: "web_cite", ref: input.ref }, "primary"));
  }
  return menuCard("网页抓取 · " + shortLabel(title, 36), "blue", elements, "turns");
}

export function webMapCard(input: {
  ref: string;
  workspace: string;
  sessionId: string | null;
  result: WebMapResult;
  items: WebSearchCiteItem[];
  page: number;
}): FeishuCard {
  const { result, items } = input;
  const totalPages = Math.max(1, Math.ceil(items.length / MAP_PAGE_SIZE));
  const page = Math.max(0, Math.min(input.page, totalPages - 1));
  const start = page * MAP_PAGE_SIZE;
  const slice = items.slice(start, start + MAP_PAGE_SIZE);
  const trunc = result.truncated ? " · 已截断" : "";
  const url = isSafeHttpUrl(result.final_url) ? result.final_url : result.url;

  const elements: Array<Record<string, unknown>> = [
    md(
      `${scopeMeta(input.workspace, input.sessionId)} · 后端 \`${result.backend}\`${trunc}\n站点：\`${excerpt(url, 120)}\` · 共 ${items.length} 条链接 · 第 ${page + 1}/${totalPages} 页`,
    ),
  ];

  if (slice.length === 0) {
    elements.push(md("未发现匹配的同源链接。"));
  } else {
    const lines = slice.map((item, i) => {
      const idx = start + i;
      const desc = item.snippet
        ? ` — ${excerpt(item.snippet.replace(/\s+/g, " "), 80)}`
        : "";
      return `${idx + 1}. [${excerpt(item.title, 70)}](${item.url})${desc}`;
    });
    elements.push(md(lines.join("\n")));
    const actionCount = Math.min(slice.length, MAP_ACTION_LIMIT);
    for (let i = 0; i < actionCount; i += 1) {
      const idx = start + i;
      const item = slice[i]!;
      elements.push(
        button(`引用 #${idx + 1} · ${shortLabel(item.title, 26)}`, {
          action: "web_cite",
          ref: input.ref,
          index: idx,
        }, i === 0 ? "primary" : "default"),
      );
      elements.push(
        button(`抓取 #${idx + 1} · ${shortLabel(item.title, 26)}`, {
          action: "web_scrape_url",
          ref: input.ref,
          index: idx,
        }),
      );
    }
  }

  if (totalPages > 1) {
    if (page > 0) elements.push(button("上一页", { action: "web_page", ref: input.ref, page: page - 1 }));
    if (page + 1 < totalPages) elements.push(button("下一页", { action: "web_page", ref: input.ref, page: page + 1 }));
  }
  return menuCard("站点地图 · " + shortLabel(url, 36), "blue", elements, "turns");
}

export function webCrawlCard(input: {
  ref: string;
  workspace: string;
  sessionId: string | null;
  result: WebCrawlResult;
  items: WebSearchCiteItem[];
  page: number;
}): FeishuCard {
  const { result, items } = input;
  const status = result.status ?? (items.length > 0 ? "completed" : "queued");
  const done = ["completed", "done", "finished", "succeeded", "failed", "cancelled"].includes(status.toLowerCase());
  const progress = typeof result.completed === "number" || typeof result.total === "number"
    ? ` · 进度 ${result.completed ?? 0}/${result.total ?? "?"}`
    : "";
  const trunc = result.truncated ? " · 已截断" : "";
  const totalPages = Math.max(1, Math.ceil(items.length / CRAWL_PAGE_SIZE));
  const page = Math.max(0, Math.min(input.page, totalPages - 1));
  const start = page * CRAWL_PAGE_SIZE;
  const slice = items.slice(start, start + CRAWL_PAGE_SIZE);

  const headerLines = [
    `${scopeMeta(input.workspace, input.sessionId)} · 后端 \`${result.backend}\``,
    `状态：**${status}**${progress}${trunc}${result.job_id ? ` · job \`${result.job_id}\`` : ""}`,
  ];
  if (result.url) headerLines.push(`入口：\`${excerpt(result.url, 120)}\``);
  if (items.length > 0) headerLines.push(`已抓页面 ${items.length} 篇 · 第 ${page + 1}/${totalPages} 页`);

  const elements: Array<Record<string, unknown>> = [md(headerLines.join("\n"))];
  if (slice.length === 0) {
    elements.push(md(result.job_id ? `任务已提交，点击下方“刷新状态”或发送 \`/crawl ${result.job_id}\` 查看最新结果。` : "暂无已返回页面。"));
  } else {
    const blocks = slice.map((item, i) => {
      const idx = start + i;
      const body = item.snippet
        ? `\n${excerpt(item.snippet, 900)}`
        : "";
      return `**${idx + 1}. [${excerpt(item.title, 80)}](${item.url})**${body}`;
    });
    elements.push(md(blocks.join("\n\n---\n\n")));
    for (let i = 0; i < slice.length; i += 1) {
      const idx = start + i;
      const item = slice[i]!;
      elements.push(
        button(`引用 #${idx + 1} · ${shortLabel(item.title, 28)}`, {
          action: "web_cite",
          ref: input.ref,
          index: idx,
        }),
      );
    }
  }

  if (totalPages > 1) {
    if (page > 0) elements.push(button("上一页", { action: "web_page", ref: input.ref, page: page - 1 }));
    if (page + 1 < totalPages) elements.push(button("下一页", { action: "web_page", ref: input.ref, page: page + 1 }));
  }
  if (result.job_id) {
    elements.push(button("刷新状态", { action: "web_crawl_refresh", ref: input.ref }, done ? "default" : "primary"));
  }
  if (result.output_id && input.sessionId) {
    elements.push(button("读取完整归档", { action: "web_archive_more", ref: input.ref, offset: 0 }));
  }
  const color = done ? "green" : "blue";
  const label = result.job_id ? shortLabel(result.job_id, 28) : shortLabel(result.url ?? "crawl", 28);
  return menuCard("站点爬取 · " + label, color, elements, "turns");
}

export function webArchiveCard(input: {
  ref: string;
  workspace: string;
  sessionId: string;
  title: string;
  url: string;
  outputId: string;
  text: string;
  offset: number;
  nextOffset: number;
  eof: boolean;
  totalSize: number;
}): FeishuCard {
  const range = `${input.offset}-${input.nextOffset} / ${input.totalSize} B`;
  const elements: Array<Record<string, unknown>> = [
    md(`${scopeMeta(input.workspace, input.sessionId)} · 归档 \`${input.outputId.slice(0, 8)}\` (${range})\n${isSafeHttpUrl(input.url) ? `[${excerpt(input.title, 90)}](${input.url})` : excerpt(input.title, 90)}`),
    md(excerpt(input.text || "（空内容）", 3200)),
  ];
  if (!input.eof) {
    elements.push(button("继续读取归档", { action: "web_archive_more", ref: input.ref, offset: input.nextOffset }, "primary"));
  }
  elements.push(button("返回结果概览", { action: "web_page", ref: input.ref, page: 0 }));
  if (isSafeHttpUrl(input.url)) {
    elements.push(button("引用到当前会话", { action: "web_cite", ref: input.ref }));
  }
  return menuCard("网页归档 · " + shortLabel(input.title, 34), "blue", elements, "turns");
}
