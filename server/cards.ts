import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type {
  CardBuilders,
  DecisionQuestion,
  FeishuCard,
  HelpPage,
  ReplyStatus,
  SessionPermissions,
  SessionShow,
  SessionUsageInfo,
} from "./contracts.js";
import { excerpt, messageSender, pageOf } from "./history.js";
import { splitMarkdownGreedy, tailMarkdownSafe } from "./markdown-split.js";
import type { AgentProfileInfo, DaemonStatusResult, JobInfo, JobsReadResult, SessionSummary, WebSearchRecord } from "./rpc-types.js";

export function workspaceName(workspace: string): string {
  return path.basename(workspace) || workspace;
}

export function permissionsPreset(p: SessionPermissions): "read-only" | "low" | "auto" | "full-access" | null {
  if (p.mode === "off") return "full-access";
  if (p.mode === "read-only") return "read-only";
  if (p.mode === "workspace-write") {
    return p.approval === "auto" ? "auto" : p.approval === "on-request" ? "low" : null;
  }
  return null;
}

export function formatPermissionsLabel(p: SessionPermissions): string {
  const preset = permissionsPreset(p);
  const base = preset === "read-only" ? "只读 (read-only)"
    : preset === "low" ? "低权限模式 (low)"
    : preset === "auto" ? "自动 (auto)"
    : preset === "full-access" ? "完全访问 (full-access)"
    : `${p.mode} · ${p.approval}`;
  if (p.mode === "off") return base;
  const extras: string[] = [];
  if (p.network === true) extras.push("网络");
  if (p.gpu === true) extras.push("GPU");
  if (p.writable_roots && p.writable_roots.length > 0) extras.push(`+${p.writable_roots.length}目录`);
  return extras.length > 0 ? `${base} · ${extras.join(" · ")}` : base;
}

function sessionLabel(session: Pick<SessionSummary, "session_id" | "name" | "title">): string {
  const short = session.session_id.slice(0, 8);
  const main = session.name?.trim() || session.title?.trim() || short;
  return `${main} (\`${short}\`)`;
}

function sessionBadge(session: SessionSummary): string {
  const parts: string[] = [];
  if (session.backend === "acp") {
    const profile = session.backend_profile?.trim();
    parts.push(profile ? `acp:${profile}` : "acp");
  }
  if (session.waiting) parts.push("⚠️ 等待决定");
  else if (session.state === "running") parts.push("🔵 运行中");
  else if (session.failed) parts.push("🔴 失败");
  else parts.push("空闲");
  if (session.pending > 0) parts.push(`${session.pending} 待交付`);
  if (session.children > 0) parts.push(`${session.children} 子会话`);
  return parts.join(" · ");
}

function switchChats() {
  return button("切换会话", { action: "open_sessions", current: true });
}

function rowLabel(index: number, name: string): string {
  return `${index + 1} · ${name.length > 12 ? sliceSafe(name, 12) + "…" : name}`;
}

export function menuCard(title: string, template: string, elements: FeishuCard[], category?: HelpPage): FeishuCard {
  const sections:Record<HelpPage,string>={home:"工作台",sessions:"会话菜单",turns:"消息与文件",settings:"设置",tools:"运行状态",automation:"任务与 Bot",knowledge:"搜索与记忆"};
  if (category && category !== "sessions") elements.push(switchChats());
  if (category) elements.push(button(`返回${sections[category]}`, {action:"open_help",page:category}));
  elements.push(button("返回帮助首页", {action:"open_help",page:"home"}));
  return card(title, template, elements);
}

// 飞书 Card JSON 2.0。按钮值放在 behaviors，不放顶层 value。

const SCHEMA = "2.0";
export const CARD_TEXT_LIMIT = 2600;
export const CARD_TEXT_BYTE_LIMIT = 10_000;
/** Feishu Card JSON 2.0 markdown blocks break/fail when too many tables land in one card. */
export const FEISHU_MAX_TABLES_PER_CARD = 2;

// Structure-aware greedy Markdown pagination: keeps tables/code fences intact when possible,
// repeats GFM table header+separator on row splits, closes/reopens code fences, and caps tables/bytes per card.
export function replyPages(text: string): string[] {
  return splitMarkdownGreedy(text, {
    maxChars: CARD_TEXT_LIMIT,
    maxBytes: CARD_TEXT_BYTE_LIMIT,
    maxTablesPerChunk: FEISHU_MAX_TABLES_PER_CARD,
  });
}

export function md(content: string): Record<string, unknown> {
  return { tag: "markdown", content };
}

function plain(content: string): Record<string, unknown> {
  return { tag: "plain_text", content };
}

export function button(content: string, value: Record<string, unknown>, type = "default"): Record<string, unknown> {
  return {
    tag: "button",
    text: plain(content),
    type,
    width: "fill",
    // SDK 仅用 value 前 128 个字符去重。同一按钮重绘后应能再次点击。
    behaviors: [{ type: "callback", value: { revision: randomUUID(), ...value } }],
  };
}

function decideValue(input: { sessionId: string; decisionId: string }, accepted: boolean): Record<string, unknown> {
  return {
    action: "decide",
    sessionId: input.sessionId,
    decisionId: input.decisionId,
    accepted,
  };
}

function card(title: string, template: string, elements: Array<Record<string, unknown>>): FeishuCard {
  const rows: FeishuCard[] = [];
  for (let i = 0; i < elements.length;) {
    const first = elements[i++]!;
    if (first.tag !== "button" || elements[i]?.tag !== "button") {
      rows.push(first);
      continue;
    }
    rows.push({
      tag: "column_set",
      flex_mode: "none",
      columns: [first, elements[i++]].map((item) => ({
        tag: "column", width: "weighted", weight: 1, elements: [item],
      })),
    });
  }
  return {
    schema: SCHEMA,
    config: { update_multi: true },
    header: { title: { tag: "plain_text", content: title }, template },
    body: { elements: rows },
  };
}

const STATUS_LABEL: Record<ReplyStatus, string> = {
  running: "进行中",
  done: "已完成",
  failed: "失败",
};

const STATUS_TITLE: Record<ReplyStatus, string> = {
  running: "praxis · 进行中",
  done: "praxis · 已完成",
  failed: "praxis · 失败",
};

const STATUS_TEMPLATE: Record<ReplyStatus, string> = {
  running: "blue",
  done: "green",
  failed: "red",
};

function escalateCard(input: {
  sessionId: string;
  decisionId: string;
  summary: string;
  diff: string;
}): FeishuCard {
  const elements: Array<Record<string, unknown>> = [
    md(`会话 \`${input.sessionId.slice(0, 8)}\``),
    md(excerpt(input.summary || "模型请求在 sandbox 外运行一段程序", 500)),
  ];
  if (input.diff) elements.push(md(`\`\`\`\n${excerpt(input.diff, 1200)}\n\`\`\``));
  elements.push(button("允许一次", decideValue(input, true), "primary"));
  elements.push(button("本会话记住", { ...decideValue(input, true), remember: true }));
  elements.push(button("拒绝", decideValue(input, false), "danger"));
  return card("praxis · 在 sandbox 外运行", "orange", elements);
}

function questionCard(input: {
  sessionId: string;
  decisionId: string;
  summary: string;
  questions?: DecisionQuestion[];
}): FeishuCard {
  const questions = input.questions ?? [];
  const fields: Array<Record<string, unknown>> = [];
  if (questions.length === 0 && input.summary) fields.push(md(excerpt(input.summary, 500)));
  questions.forEach((item, index) => {
    const heading = item.header ? `**${item.header}**\n${item.question}` : item.question;
    const lines = [excerpt(heading, 500)];
    const options = item.options ?? [];
    for (const option of options) {
      lines.push(option.description ? `- ${option.label} — ${option.description}` : `- ${option.label}`);
    }
    fields.push(md(lines.join("\n")));
    if (item.fields) {
      item.fields.forEach((field, i) => {
        const base = { name: `q${index}f${i}`, required: field.required, width: "fill" };
        const initial = field.default == null ? undefined : String(field.default);
        fields.push(md(field.label));
        if (field.type === "select" && field.options && field.options.length > 0) {
          fields.push({ ...base, tag: "select_static", initial_option: initial, placeholder: plain("请选择"),
            options: field.options.map(o => ({ text: plain(o.label), value: o.value ?? o.label })) });
        } else {
          fields.push({ ...base, tag: "input", default_value: initial,
            placeholder: plain(field.type === "number" ? "请输入数值" : "请输入") });
        }
      });
    } else if (options.length > 0) {
      fields.push({
        tag: item.multi ? "multi_select_static" : "select_static",
        name: `q${index}`,
        placeholder: plain("请选择"),
        width: "fill",
        options: options.map((option) => ({
          text: plain(option.label),
          value: option.value ?? option.label,
        })),
      });
      fields.push({
        tag: "input",
        name: `q${index}t`,
        label: plain("其他"),
        placeholder: plain("其他"),
        width: "fill",
      });
    } else {
      fields.push({
        tag: "input",
        name: `q${index}t`,
        input_type: "multiline_text",
        rows: 4,
        placeholder: plain("请输入"),
        width: "fill",
      });
    }
  });
  fields.push({
    ...button("提交", decideValue(input, true), "primary"),
    name: "submit",
    form_action_type: "submit",
  });
  return card("praxis · 回答问题", "orange", [
    md(`会话 \`${input.sessionId.slice(0, 8)}\``),
    { tag: "form", name: "ask", elements: fields },
    button("拒绝回答", decideValue(input, false), "danger"),
  ]);
}

function reasoningPanel(reasoning: string): Record<string, unknown> {
  const chunks = splitMarkdownGreedy(reasoning, { maxChars: 2000, maxBytes: 6000, maxTablesPerChunk: 1 });
  const body = chunks.length > 1 ? `${chunks[0]!}\n\n…` : (chunks[0] ?? "");
  return {
    tag: "collapsible_panel",
    expanded: false,
    background_color: "grey",
    border: { color: "grey", corner_radius: "6px" },
    header: {
      title: plain(`思考 · ${reasoning.length} 字`),
      icon: { tag: "standard_icon", token: "down-small-ccm_outlined", color: "grey", size: "14px 14px" },
      icon_position: "right",
      icon_expanded_angle: -180,
    },
    elements: [md(body)],
  };
}

export function jobsCard(sessionId: string, jobs: JobInfo[], page: number): FeishuCard {
  const elements: FeishuCard[] = [];
  const target = { sessionId, page };
  const start = page * 6;
  for (const job of jobs.slice(start, start + 6)) {
    const value = { ...target, jobId: job.id };
    elements.push({ tag: "div", text: plain(excerpt(job.name || job.command, 100) + " · " + job.state + " · " + job.id) });
    elements.push(button("查看日志", { action: "job_log", ...value }));
    if (job.running) elements.push(button("停止任务", { action: "job_stop", ...value }, "danger"));
  }
  if (!elements.length) elements.push(md("暂无任务"));
  if (page) elements.push(button("上一页", { action: "open_jobs", sessionId, page: page - 1 }));
  if (start + 6 < jobs.length) elements.push(button("下一页", { action: "open_jobs", sessionId, page: page + 1 }));
  elements.push(button("刷新", { action: "open_jobs", ...target }));
  return menuCard("持久任务 · " + sessionId.slice(0, 8), "blue", elements, "turns");
}

export function jobLogCard(job: JobInfo, log: JobsReadResult, page: number): FeishuCard {
  const target = { sessionId: job.session_id, jobId: job.id, page };
  const elements = [
    { tag: "div", text: plain(job.id + " · " + log.state) },
    { tag: "div", text: plain(log.text || "暂无输出") },
    button("刷新日志", { action: "job_log", ...target }),
  ];
  if (log.running) elements.push(button("停止任务", { action: "job_stop", ...target }, "danger"));
  elements.push(button("返回任务列表", { action: "open_jobs", sessionId: job.session_id, page }));
  return card("日志末尾 · " + excerpt(job.name || job.command, 50), "blue", elements);
}

const FILE_PAGE_LINES = 40;
const FILE_PAGE_CHAR_LIMIT = CARD_TEXT_LIMIT - 250;

function isMarkdownPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".mdx");
}

function fileFence(text: string): string {
  return text.includes("```") ? "````" : "```";
}

function sliceSafe(text: string, maxLen: number): string {
  const limit = Math.max(1, maxLen);
  if (text.length <= limit) return text;
  let end = limit;
  if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
    end = end > 1 ? end - 1 : 2;
  }
  return text.slice(0, end);
}

interface FilePage {
  startLine: number;
  endLine: number;
  text: string;
  continuation?: boolean;
}

function paginateFileLines(lines: string[], numbered: boolean): FilePage[] {
  if (lines.length === 0) return [{ startLine: 1, endLine: 1, text: "（空文件）" }];
  const pages: FilePage[] = [];
  let start = 0;
  while (start < lines.length) {
    let end = start;
    let total = 0;
    const chunk: string[] = [];
    while (end < lines.length && end - start < FILE_PAGE_LINES) {
      const lineNo = end + 1;
      const prefix = numbered ? `L${lineNo} | ` : "";
      const rawLine = lines[end]!;
      const formatted = prefix + rawLine;
      const cost = formatted.length + (chunk.length > 0 ? 1 : 0);
      if (chunk.length > 0 && total + cost > FILE_PAGE_CHAR_LIMIT) break;
      if (formatted.length > FILE_PAGE_CHAR_LIMIT) {
        let offset = 0;
        let part = 0;
        while (offset < rawLine.length) {
          const partPrefix = numbered ? (part === 0 ? `L${lineNo} | ` : `L${lineNo} (续) | `) : "";
          const piece = sliceSafe(rawLine.slice(offset), FILE_PAGE_CHAR_LIMIT - partPrefix.length);
          pages.push({
            startLine: lineNo,
            endLine: lineNo,
            text: partPrefix + piece,
            ...(part > 0 ? { continuation: true } : {}),
          });
          offset += piece.length;
          part += 1;
        }
        start = end + 1;
        end = start;
        chunk.length = 0;
        break;
      }
      chunk.push(formatted);
      total += cost;
      end += 1;
    }
    if (chunk.length > 0) {
      pages.push({ startLine: start + 1, endLine: end, text: chunk.join("\n") });
      start = end;
    }
  }
  return pages;
}

export interface SourceCardCite {
  ref: string;
  title: string;
  url: string;
}

export function sourcesCard(input: {
  sessionId: string;
  items: WebSearchRecord[];
  hasMore: boolean;
  nextBefore?: number | null;
  refs: Record<string, SourceCardCite>;
  order: string[];
}): FeishuCard {
  const safeUrl = (url: string) => url.startsWith("https://") || url.startsWith("http://");
  const cleanLabel = (text: string) => text.replace(/[\r\n[\]]+/g, " ").trim();
  const elements: Array<Record<string, unknown>> = [];
  if (input.items.length === 0) {
    elements.push(md("当前会话暂无网络搜索记录。"));
  } else {
    for (const record of input.items) {
      const ev = record.event;
      const head = [
        `**${cleanLabel(ev.query || ev.backend)}**`,
        `\`${ev.backend}\``,
        ev.provider_executed ? "Provider" : null,
        record.ok ? `${ev.results?.length ?? 0} 条结果` : `失败：${cleanLabel(ev.error ?? "未知错误")}`,
      ].filter(Boolean).join(" · ");
      const lines = [head];
      for (const hit of (ev.results ?? []).slice(0, 5)) {
        const title = cleanLabel(hit.title || hit.url);
        if (safeUrl(hit.url)) {
          lines.push(`- [${title}](${hit.url})${hit.published_at ? ` (${hit.published_at})` : ""}`);
        } else {
          lines.push(`- ${title}`);
        }
        if (hit.snippet?.trim()) {
          lines.push(`  ${excerpt(hit.snippet.trim().replace(/\s+/g, " "), 120)}`);
        }
      }
      const resultUrls = new Set((ev.results ?? []).map((r) => r.url));
      const extras = (ev.citations ?? []).filter((c) => !resultUrls.has(c.url) && safeUrl(c.url)).slice(0, 3);
      if (extras.length > 0) {
        lines.push(`- 引用：${extras.map((c) => `[${cleanLabel(c.title || c.url)}](${c.url})`).join(" · ")}`);
      }
      elements.push(md(lines.join("\n")));
    }
    for (const ref of input.order.slice(0, 6)) {
      const cite = input.refs[ref];
      if (!cite || !safeUrl(cite.url)) continue;
      elements.push(button(
        `引用：${excerpt(cleanLabel(cite.title || cite.url), 22)}`,
        { action: "cite_source", sessionId: input.sessionId, ref },
      ));
    }
  }
  if (input.hasMore && input.nextBefore) {
    elements.push(button("更早搜索", { action: "open_sources", sessionId: input.sessionId, beforeSeq: input.nextBefore }));
  }
  elements.push(button("刷新", { action: "open_sources", sessionId: input.sessionId }));
  return menuCard("搜索来源与引用", "blue", elements, "turns");
}

export function fileCard(input: {
  sessionId: string;
  workspace: string;
  path: string;
  revision: string;
  ref: string;
  lines: string[];
  page: number;
  targetLine?: number | null;
}): FeishuCard {
  const markdown = isMarkdownPath(input.path);
  const pages = paginateFileLines(input.lines, !markdown);
  let pageIndex = input.page;
  if (input.targetLine && input.targetLine > 0) {
    const found = pages.findIndex((p) => input.targetLine! >= p.startLine && input.targetLine! <= p.endLine);
    if (found >= 0) pageIndex = found;
  }
  pageIndex = Math.max(0, Math.min(pageIndex, pages.length - 1));
  const current = pages[pageIndex]!;
  const body = markdown
    ? current.text
    : (() => {
      const fence = fileFence(current.text);
      return `${fence}\n${current.text}\n${fence}`;
    })();
  const rangeLabel = current.startLine === current.endLine ? `L${current.startLine}` : `L${current.startLine}-L${current.endLine}`;
  const cont = current.continuation ? "（续）" : "";
  const headerMeta = `工作区 \`${workspaceName(input.workspace)}\` · 会话 \`${input.sessionId.slice(0, 8)}\` · rev \`${input.revision.slice(0, 12)}\`\n第 ${pageIndex + 1}/${pages.length} 页 · ${rangeLabel}${cont} / 共 ${input.lines.length} 行`;
  const elements: Array<Record<string, unknown>> = [
    md(headerMeta),
    md(body),
  ];
  if (pages.length > 1) {
    if (pageIndex > 0) {
      elements.push(button("上一页", { action: "file_page", sessionId: input.sessionId, ref: input.ref, page: pageIndex - 1 }));
    }
    if (pageIndex < pages.length - 1) {
      elements.push(button("下一页", { action: "file_page", sessionId: input.sessionId, ref: input.ref, page: pageIndex + 1 }));
    }
  }
  elements.push(button(
    `引用 ${rangeLabel} 到当前会话`,
    { action: "cite_file", sessionId: input.sessionId, ref: input.ref, startLine: current.startLine, endLine: current.endLine },
    "primary",
  ));
  elements.push(button("刷新", { action: "file_page", sessionId: input.sessionId, ref: input.ref, page: pageIndex }));
  return menuCard("文件 · " + excerpt(input.path, 50), "blue", elements, "turns");
}

/** 渲染会话归档成功反馈卡，附带绑定 chat/workspace/session 的取消归档按钮。 */
export function sessionArchivedCard(input: {
  bot?: boolean;
  ref: string;
  sessionId: string;
  workspace: string;
  name?: string | null;
  archivedAt?: number | null;
}): FeishuCard {
  const label = input.name?.trim() || input.sessionId.slice(0, 8);
  const when = typeof input.archivedAt === "number" ? ` · 归档时间 ${statusTime(input.archivedAt * 1000)}` : "";
  return menuCard("praxis · 会话已归档", "grey", [
    md([
      `已归档会话：**${label}** (\`${input.sessionId.slice(0, 8)}\`)${when}`,
      `工作区：${workspaceName(input.workspace)} (\`${input.workspace}\`)`,
      "已清除当前对话的活跃会话指针；可点击“取消归档”恢复，或新建/选择其他会话。",
    ].join("\n")),
    button("取消归档", { action: "unarchive_session", ref: input.ref, sessionId: input.sessionId }, "primary"),
    ...(input.bot ? [button("查看 Bots", { action: "open_sessions", bots: true })] : [
      button("新建会话", { action: "new_session", workspace: input.workspace }),
      button("查看会话列表", { action: "open_sessions", workspace: input.workspace }),
    ]),
  ], "sessions");
}

/** 渲染取消归档成功反馈卡。 */
export function sessionUnarchivedCard(input: {
  sessionId: string;
  workspace?: string | null;
  name?: string | null;
  rebound: boolean;
  bot?: boolean;
}): FeishuCard {
  const label = input.name?.trim() || input.sessionId.slice(0, 8);
  const lines = [
    `已取消归档会话：**${label}** (\`${input.sessionId.slice(0, 8)}\`)`,
    ...(input.workspace ? [`工作区：${workspaceName(input.workspace)} (\`${input.workspace}\`)`] : []),
    input.rebound ? "已自动重新绑定为当前对话的活跃会话。" : "可点击下方按钮切换到该会话。",
  ];
  const elements: Array<Record<string, unknown>> = [md(lines.join("\n"))];
  if (input.rebound) {
    elements.push(button("查看历史", { action: "open_history", sessionId: input.sessionId }, "primary"));
    elements.push(button("当前状态", { action: "open_status", sessionId: input.sessionId }));
  } else if (input.workspace) {
    elements.push(button("切换到该会话", { action: "select_session", sessionId: input.sessionId, workspace: input.workspace }, "primary"));
  }
  elements.push(input.bot ? button("查看 Bots", { action: "open_sessions", bots: true })
    : button("查看会话列表", { action: "open_sessions", workspace: input.workspace ?? undefined }));
  return menuCard("praxis · 已取消归档", "green", elements, "sessions");
}

/** 渲染归档/取消归档失败卡片（如无 control 权限或会话不存在）。 */
export function sessionArchiveErrorCard(input: {
  command: string;
  sessionId?: string | null;
  workspace?: string | null;
  message: string;
}): FeishuCard {
  const lines: string[] = [];
  if (input.workspace) lines.push(`工作区：${workspaceName(input.workspace)}`);
  if (input.sessionId) lines.push(`会话：\`${input.sessionId.slice(0, 8)}\``);
  lines.push(`错误：${excerpt(input.message, 600)}`);
  return menuCard(`praxis · ${input.command} · 失败`, "orange", [md(lines.join("\n"))], "sessions");
}

/** 渲染可选 ACP 外部 Agent Profile 卡片。 */
export function agentProfilesCard(input: {
  workspace: string;
  profiles: AgentProfileInfo[];
}): FeishuCard {
  const elements: Array<Record<string, unknown>> = [
    md(`工作区：${workspaceName(input.workspace)} (\`${input.workspace}\`)`),
  ];
  if (input.profiles.length === 0) {
    elements.push(md("当前未配置外部 ACP Agent Profile。请在 Praxis 配置中添加 `[agents.profiles.<name>]`。"));
  } else {
    elements.push(md("点击下方按钮创建并切换到对应的外部 ACP Agent 会话（需 `control` 权限）："));
    for (const profile of input.profiles) {
      const display = profile.name?.trim() || profile.id;
      const alias = display !== profile.id ? ` (\`${profile.id}\`)` : "";
      elements.push(md(`**${display}**${alias}\n命令：\`${excerpt(profile.command, 120)}\``));
      elements.push(button(
        `启动 ${excerpt(display, 24)}`,
        { action: "select_agent_profile", profile: profile.id, workspace: input.workspace },
        "primary",
      ));
    }
  }
  elements.push(button("查看会话列表", { action: "open_sessions", workspace: input.workspace }));
  return menuCard("praxis · 外部 Agent (ACP)", "blue", elements, "sessions");
}

/** 渲染待处理事项卡片，每个会话附带切换与关注按钮。 */
export function attentionCard(input: {
  items: Array<{ session: SessionSummary; reasons: string[] }>;
  currentSessionId: string | null;
  watchedIds?: string[];
  page?: number;
}): FeishuCard {
  const { items: shown, page, pages } = pageOf(input.items, 10, input.page ?? 0);
  const elements: Array<Record<string, unknown>> = [
    md(`共 **${input.items.length}** 个非归档会话需要关注：`),
  ];
  if (pages > 1) elements.push(md(`第 ${page + 1}/${pages} 页`));
  for (const [index, { session, reasons }] of shown.entries()) {
    const isCurrent = session.session_id === input.currentSessionId;
    const isWatched = input.watchedIds?.includes(session.session_id) ?? false;
    const tags = [isCurrent ? "**[当前]**" : "", isWatched ? "**[关注]**" : ""].filter(Boolean).join(" ");
    elements.push(md(
      `${index + 1} · ${tags ? `${tags} ` : ""}**${sessionLabel(session)}**\n工作区：${workspaceName(session.workspace)} · ${reasons.join(" · ")}`,
    ));
    elements.push(button(
      `切换 ${index + 1}`,
      { action: "select_session", sessionId: session.session_id, workspace: session.workspace },
      session.waiting ? "primary" : "default",
    ));
    elements.push(button(
      `${isWatched ? "取消关注" : "关注"} ${index + 1}`,
      { action: "toggle_watch", sessionId: session.session_id, attention: true, page },
    ));
  }
  if (page > 0) elements.push(button("上一页", { action: "open_attention", page: page - 1 }));
  if (page + 1 < pages) elements.push(button("下一页", { action: "open_attention", page: page + 1 }));
  elements.push(button("全部会话", { action: "open_sessions" }));
  elements.push(button("总览", { action: "open_overview" }));
  return menuCard("praxis · 待处理事项", "orange", elements, "tools");
}

export interface TraceTurnRow {
  turnId: string;
  label?: string;
  requests: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  costUsd?: number | null;
  purposes?: string[];
}

/** 渲染当前会话用量与 Prompt Cache 追踪卡片。 */
export function traceCard(input: {
  sessionId: string;
  workspace: string;
  name?: string | null;
  usage: SessionUsageInfo;
  turns: TraceTurnRow[];
}): FeishuCard {
  const { usage } = input;
  const reqRows = Array.isArray(usage.requests) ? usage.requests : [];
  const totalRequests = Array.isArray(usage.requests) ? reqRows.length : (usage.requests ?? 0);
  const { input_tokens: inputTokens, output_tokens: outputTokens, cached_input_tokens: cachedTokens } = usage;
  const cacheRate = inputTokens && cachedTokens != null ? `${((cachedTokens / inputTokens) * 100).toFixed(1)}%` : "—";
  const costText = usageCost(usage);
  const titleLabel = input.name?.trim() || input.sessionId.slice(0, 8);

  const summaryLines = [
    `会话：**${titleLabel}** (\`${input.sessionId.slice(0, 8)}\`) · 工作区 \`${workspaceName(input.workspace)}\``,
    `累计请求（含子代理）：**${totalRequests}** 次 · 预估费用：**${costText}**`,
    `Token：输入 **${statusTokens(inputTokens)}** · 输出 **${statusTokens(outputTokens)}** · 缓存 **${statusTokens(cachedTokens)}**`,
    `Prompt Cache 命中率：**${cacheRate}**`,
  ];
  const elements: Array<Record<string, unknown>> = [md(summaryLines.join("\n"))];

  if (input.turns.length > 0) {
    const rows = input.turns.map((t) => {
      const hasTokens = t.inputTokens !== undefined || t.outputTokens !== undefined || t.cachedTokens !== undefined;
      const tokenPart = hasTokens
        ? `输入 ${statusTokens(t.inputTokens)} / 缓存 ${statusTokens(t.cachedTokens)} / 输出 ${statusTokens(t.outputTokens)}`
        : (t.purposes && t.purposes.length > 0 ? t.purposes.join(", ") : `${t.requests} 次请求`);
      const costPart = t.costUsd != null ? ` · $${t.costUsd.toFixed(4)}` : "";
      const namePart = t.label ? `「${excerpt(t.label.replace(/\s+/g, " "), 32)}」` : "";
      return `- \`${t.turnId.slice(0, 8)}\`${namePart} · ${t.requests} 次 · ${tokenPart}${costPart}`;
    });
    elements.push(md(`**本会话最近回合明细**\n${rows.join("\n")}`));
  } else {
    elements.push(md("暂无回合明细记录。"));
  }

  elements.push(button("当前状态", { action: "open_status", sessionId: input.sessionId }, "primary"));
  elements.push(button("查看历史", { action: "open_history", sessionId: input.sessionId }));
  return menuCard("praxis · 用量追踪 (Trace)", "blue", elements, "tools");
}

function statusDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

function statusBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit]}`;
}

function usageCost(usage: SessionUsageInfo): string {
  if (usage.cost_usd == null) return "—";
  const partial = usage.unpriced_requests ? `（另有 ${usage.unpriced_requests} 次未计价）` : "";
  return `$${usage.cost_usd.toFixed(4)}${partial}`;
}

function statusTokens(tokens: number | null | undefined): string {
  if (tokens == null) return "—";
  if (tokens < 1000) return String(tokens);
  const [scale, suffix] = tokens < 999_950 ? [1000, "K"] as const
    : tokens < 999_950_000 ? [1e6, "M"] as const : [1e9, "B"] as const;
  const value = tokens / scale;
  return Number(value.toFixed(value < 10 ? 2 : 1)) + suffix;
}

function statusTime(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatHostSystemLine(system?: DaemonStatusResult["system"] | null): string | null {
  if (!system || system.memory_total_bytes <= 0) return null;
  const cores = system.logical_cores > 0 ? `（${system.logical_cores} 核）` : "";
  const host = system.hostname?.trim() ? `${system.hostname.trim()} · ` : "";
  return `宿主机：${host}内存 ${statusBytes(system.memory_used_bytes)}/${statusBytes(system.memory_total_bytes)} · 负载 ${system.load_avg_1m.toFixed(2)} ${system.load_avg_5m.toFixed(2)} ${system.load_avg_15m.toFixed(2)}${cores}`;
}

function statusCard(input: DaemonStatusResult, show?: SessionShow): FeishuCard {
  const { process: proc, counts } = input;
  const hostLine = formatHostSystemLine(input.system);
  const sessions = input.sessions.length === 0
    ? ["（无）"]
    : input.sessions.map((session) => {
      const title = session.name
        ? `${session.name}（${session.session_id}）`
        : session.session_id;
      const turn = session.turn_id ? ` · 回合 ${session.turn_id}` : "";
      return `- ${title} · ${session.busy ? "运行中" : "空闲"} · ${session.subscribers} 订阅${turn}`;
    });
  const lines = [
    ...(show ? [`当前会话：模型 ${show.model ?? "默认"} · 模式 ${show.mode} · effort ${show.effort ?? "默认"}`, ""] : []),
    `进程：运行 ${statusDuration(input.uptime_ms)} · 内存 ${statusBytes(proc.resident_bytes)} · CPU ${proc.cpu_percent.toFixed(1)}% · 子进程 ${proc.children.count} 个`,
    `启动 ${statusTime(input.started_at)} · 活跃 ${statusDuration(input.busy_ms)}`,
    ...(hostLine ? [hostLine] : []),
    "",
    `工作区 ${counts.workspaces} · 已信任项目 ${counts.trusted_projects}`,
    `会话：已加载 ${counts.sessions_loaded} · 运行 ${counts.sessions_running} · 自动 ${counts.sessions_auto} · 等待 ${counts.sessions_waiting}`,
    `计划任务 ${counts.schedules_pending} · 订阅 ${counts.subscribers}`,
    "",
    "**活跃会话**",
    ...sessions,
    "",
    "**用量**",
    "| 窗口 | 请求 | Token | 费用 |",
    "| --- | ---: | ---: | ---: |",
    ...input.usage.map((row) => {
      const tokens = row.input_tokens + row.output_tokens;
      const cost = row.cost_usd == null ? "—" : `$${row.cost_usd.toFixed(4)}`;
      return `| ${row.window} | ${row.requests} | ${statusTokens(tokens)} | ${cost} |`;
    }),
  ];
  return menuCard("praxis · 状态", "blue", [md(lines.join("\n"))], "tools");
}

export function createCardBuilders(): CardBuilders {
  return {
    reply(text, status, running, reasoning, meta) {
      const elements: Array<Record<string, unknown>> = [];
      if (status === "running") {
        if (meta?.task) elements.push({ tag: "div", text: plain("任务 · " + meta.task) });
        const progress = [meta?.activity || "等待模型响应"];
        if (meta?.calls !== undefined) progress.push(`${meta.calls} 次工具调用`);
        if (meta?.elapsedMs !== undefined) progress.push(statusDuration(meta.elapsedMs));
        elements.push(md(`> ${progress.join(" · ")}`));
      }
      const part = meta?.part;
      const showReasoning = Boolean(reasoning) && (!part || part.index === 0);
      if (showReasoning) elements.push(reasoningPanel(reasoning!));
      if (status === "running") {
        if (text && text !== "…") {
          elements.push(md(tailMarkdownSafe(text, 1200, { maxTables: 3 })));
        }
      } else if (part) {
        elements.push(md(text || "…"));
      } else {
        const pages = replyPages(text || "…");
        const page = Math.min(meta?.page ?? 0, pages.length - 1);
        elements.push(md(pages[page]!));
        if (pages.length > 1 && meta?.sessionId && meta.turnId) {
          const target = { action: "reply_page", outlineBefore: meta.outlineBefore, sessionId: meta.sessionId, turnId: meta.turnId };
          elements.push(md(`第 ${page + 1} / ${pages.length} 页`));
          if (page > 0) elements.push(button("上一页", { ...target, page: page - 1 }));
          if (page + 1 < pages.length) elements.push(button("下一页", { ...target, page: page + 1 }, "primary"));
        }
      }
      if (status === "running" && running) {
        if (!running.live) elements.push(md("手动刷新：点“刷新”更新内容，本轮结束时自动更新。"));
        elements.push(
          button("刷新", { action: "reply_refresh", sessionId: running.sessionId, turnId: running.turnId }, "primary"),
          button(running.live ? "改为手动刷新" : "改为实时刷新", { action: "reply_live", sessionId: running.sessionId, turnId: running.turnId, live: !running.live }),
          button("取消", { action: "cancel", sessionId: running.sessionId, turnId: running.turnId }, "danger"),
        );
      }
      const isFinalPart = !part || part.index === part.total - 1;
      if (meta?.sessionId && meta.turnId && !running && status === "done" && isFinalPart) {
        const work={action:"open_work",sessionId:meta.sessionId,seq:meta.suggestions?.seq};
        if(meta.suggestions?.memory) elements.push(button("预览会话记忆",{...work,page:"digest"}));
        if(meta.suggestions?.forum) elements.push(button("起草论坛帖",{...work,page:"forum"}));
        const target = { action: "preview_fork", sessionId: meta.sessionId, turnId: meta.turnId };
        elements.push(button("从此分叉", { ...target, boundary: "after" }),
          button("从此重新提问", { ...target, boundary: "before" }));
      }
      if (meta?.outlineBefore !== undefined) {
        elements.push(button("返回回复目录", { action: "open_outline", sessionId: meta.sessionId, beforeSeq: meta.outlineBefore || undefined }));
      }
      if (isFinalPart && (running || meta?.sessionId)) {
        elements.push(button("切换会话", { action: "open_sessions", current: true, fromReply: true }));
      }
      const baseTitle = meta?.label ? `praxis · ${meta.label} · ${STATUS_LABEL[status]}` : STATUS_TITLE[status];
      const title = part
        ? (meta?.continuation || part.index > 0
          ? `praxis · ${meta?.label ? `${meta.label} · ` : ""}续 (${part.index + 1}/${part.total})`
          : `${baseTitle} (1/${part.total})`)
        : baseTitle;
      return card(title, STATUS_TEMPLATE[status], elements);
    },

    table(title, columns, rows) {
      const MAX_TABLE_COLUMNS = 50;
      const MAX_TABLE_CARD_BYTES = 28_000;
      const colTruncated = columns.length > MAX_TABLE_COLUMNS;
      const keptCols = colTruncated ? columns.slice(0, MAX_TABLE_COLUMNS) : columns;
      const colDefs = keptCols.map((display_name, i) => ({ name: "c" + i, display_name, data_type: "text" }));
      const mappedRows = rows.map((row) =>
        Object.fromEntries(keptCols.map((_, i) => ["c" + i, String(row[i] ?? "")])),
      );

      const buildTableCard = (rowCount: number): FeishuCard => {
        const slicedRows = mappedRows.slice(0, rowCount);
        const rowTruncated = rowCount < mappedRows.length;
        const notes: string[] = [];
        if (colTruncated) notes.push(`列数已截断至 ${keptCols.length}/${columns.length}`);
        if (rowTruncated) notes.push(`行数已截断至 ${rowCount}/${rows.length}`);
        const elements: Array<Record<string, unknown>> = [{
          tag: "table",
          page_size: 5,
          columns: colDefs,
          rows: slicedRows,
        }];
        if (notes.length > 0) elements.push(md(`_${notes.join(" · ")}_`));
        return card(title || "praxis · 表格", "grey", elements);
      };

      const fullCard = buildTableCard(mappedRows.length);
      if (Buffer.byteLength(JSON.stringify(fullCard), "utf8") <= MAX_TABLE_CARD_BYTES) {
        return fullCard;
      }

      let lo = 0;
      let hi = mappedRows.length;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (Buffer.byteLength(JSON.stringify(buildTableCard(mid)), "utf8") <= MAX_TABLE_CARD_BYTES) {
          lo = mid;
        } else {
          hi = mid - 1;
        }
      }
      return buildTableCard(lo);
    },

    panel(panel) {
      const elements = [md(`会话 \`${panel.session_id.slice(0, 8)}\` · ${panel.turn_id} · v${panel.revision}`)];
      if (panel.body) {
        elements.push(md(excerpt(panel.body, CARD_TEXT_LIMIT)));
      }
      for (const action of panel.actions ?? []) {
        elements.push(button(action.label, { action: "panel_action", sessionId: panel.session_id,
          panelId: panel.id, panelRevision: panel.revision, name: action.name }));
      }
      return card(panel.title, "blue", elements);
    },

    decision(input) {
      if (input.kind === "question") return questionCard(input);
      if (input.kind === "escalate") return escalateCard(input);
      const isAcp = input.kind === "acp_permission";
      const title = isAcp ? "praxis · ACP 权限确认" : "praxis · 确认写入";
      const fallback = isAcp ? "外部 ACP Agent 请求操作权限" : "需要确认一次写入";
      const paths = input.paths.length > 0 ? input.paths.join("\n") : isAcp ? "" : "（无路径）";
      const diff = input.diff ? `\n\`\`\`\n${excerpt(input.diff, 1200)}\n\`\`\`` : "";
      const elements: FeishuCard[] = [
        md(`会话 \`${input.sessionId.slice(0, 8)}\``),
        md(excerpt(input.summary || fallback, 500)),
      ];
      if (paths || diff) elements.push(md(paths + diff));
      elements.push(
        button("允许", decideValue(input, true), "primary"),
        button("拒绝", decideValue(input, false), "danger"),
      );
      return card(title, "orange", elements);
    },

    settingsDone(text, sessionId) {
      return menuCard("praxis · 已设置", "green", [
        md(sessionId ? `会话 \`${sessionId.slice(0, 8)}\`\n${text}` : text),
        button("继续设置", { action: "open_help", page: sessionId ? "settings" : "turns" }),
        button("当前状态", { action: "open_status", sessionId }),
        switchChats(),
      ]);
    },

    decisionDone(title, text) {
      return card(title, "grey", [md(text)]);
    },

    workspacePicker(input) {
      const { items, page, pages } = pageOf(input.workspaces, 10, input.page ?? 0);
      const elements: FeishuCard[] = [];
      if (input.prompt) elements.push(md(input.prompt));
      if (!items.length) elements.push(md("没有可用的已信任工作区。请先在电脑上进入项目目录运行 `praxis trust allow`。"));
      if (pages > 1) elements.push(md(`第 ${page + 1}/${pages} 页`));
      for (const [index, workspace] of items.entries()) {
        const current = workspace === input.current;
        elements.push(md(`${index + 1} · \`${workspace}\`${current ? " · **当前**" : ""}`));
        elements.push(button(rowLabel(index, workspaceName(workspace)),
          { action: "select_workspace", workspace }, current ? "primary" : "default"));
      }
      if (page > 0) elements.push(button("上一页", { action: "open_workspace", page: page - 1 }));
      if (page + 1 < pages) elements.push(button("下一页", { action: "open_workspace", page: page + 1 }));
      if (input.current) elements.push(switchChats());
      elements.push(button("全部会话", { action: "open_sessions" }));
      return menuCard("praxis · 选择工作区", "grey", elements, "sessions");
    },

    sessionPicker(input) {
      const elements: FeishuCard[] = [];
      const scope = input.bots ? { bots: true } : input.workspaceFilter ? { workspace: input.workspaceFilter } : {};
      const archived = input.includeArchived ? { includeArchived: true } : {};
      const filters = { ...scope, ...archived };
      if (input.prompt) elements.push(md(input.prompt));
      const label = input.bots ? "Bots" : input.workspaceFilter ? `\`${input.workspaceFilter}\`` : "全部工作区";
      const archiveFlag = input.includeArchived ? " · 含已归档" : "";
      elements.push(md(`${label}${archiveFlag} · 最近回复优先 · 第 ${input.page + 1}/${input.pages} 页`));
      if (input.currentSessionId) {
        elements.push(button(`回到当前会话 · ${input.currentSessionId.slice(0, 8)}`, { action: "open_status", sessionId: input.currentSessionId }));
      }
      if (!input.sessions.length) {
        elements.push(md(input.bots
          ? "还没有可用的 Bot。点「新建 Bot」选择模板，再设置职责和第一项任务。"
          : "没有符合条件的会话。可选择工作区或新建会话。"));
      }
      for (const [index, session] of input.sessions.entries()) {
        const current = session.session_id === input.currentSessionId;
        const watched = input.watchedIds?.includes(session.session_id);
        const ws = input.bots && session.bot_scope !== "workspace" ? "全局"
          : `${input.bots ? "当前工作区 · " : ""}${workspaceName(session.workspace)}`;
        const tags = [current && "**[当前]**", watched && "**[关注]**", session.archived_at != null && "**[已归档]**"].filter(Boolean);
        elements.push(md(`${index + 1} · ${[...tags, `**${sessionLabel(session)}**`].join(" ")}\n${ws} · ${sessionBadge(session)}`));
        const short = rowLabel(index, session.name?.trim() || session.title?.trim() || session.session_id.slice(0, 8));
        if (!current) {
          elements.push(button(`切换到 ${short}`, {
            action: "select_session", sessionId: session.session_id, workspace: session.workspace,
            page: input.workspaceFilter || input.bots ? input.page : 0, ...archived,
          }, session.waiting || session.state === "running" ? "primary" : "default"));
        }
        elements.push(button(`${watched ? "取消关注" : "关注"} ${short}`, {
          action: "toggle_watch", sessionId: session.session_id, page: input.page, ...filters,
        }));
      }
      if (input.page > 0) elements.push(button("上一页", { action: "sessions_page", page: input.page - 1, ...filters }));
      if (input.page + 1 < input.pages) elements.push(button("下一页", { action: "sessions_page", page: input.page + 1, ...filters }));
      if (input.bots) {
        elements.push(button("新建 Bot", { action: "open_work", page: "templates" }), button("任务与计划", { action: "open_work", page: "bots" }));
        elements.push(button("查看普通会话", { action: "open_sessions", current: true, ...archived }));
      } else {
        const createWs = input.workspaceFilter ?? input.currentWorkspace;
        if (createWs) elements.push(button(`新建会话 (${workspaceName(createWs)})`, { action: "new_session", workspace: createWs }, "primary"));
        if (input.workspaceFilter) elements.push(button("全部会话", { action: "open_sessions", ...archived }));
        if (input.currentWorkspace && input.workspaceFilter !== input.currentWorkspace) {
          elements.push(button("当前工作区会话", { action: "open_sessions", current: true, ...archived }));
        }
        elements.push(button("查看 Bots", { action: "open_sessions", bots: true, ...archived }));
      }
      elements.push(button("选择工作区", { action: "open_workspace" }));
      elements.push(button(input.includeArchived ? "隐藏已归档" : "查看含已归档", {
        action: "open_sessions", ...scope, includeArchived: !input.includeArchived,
      }));
      elements.push(button("刷新", { action: "sessions_page", page: input.page, ...filters }));
      return menuCard(input.bots ? "praxis · Bots" : "praxis · 选择会话", "grey", elements, "sessions");
    },

    sessionSwitched(input) {
      const label = input.name?.trim() || input.title?.trim() || input.sessionId.slice(0, 8);
      const actionText = input.bot ? "已切换到 Bot" : input.created ? "已新建并切换到会话" : "已切换到会话";
      const statusText = input.busy ? " · **进行中（已接管实时进展）**" : "";
      const watchText = input.watched ? " · 已关注" : "";
      const details = [
        `${actionText}：**${label}** (\`${input.sessionId.slice(0, 8)}\`)${statusText}${watchText}`,
        `工作区：${workspaceName(input.workspace)} (\`${input.workspace}\`)`,
      ];
      if (input.worktree || input.branch) {
        details.push(`隔离模式：git worktree${input.branch ? `（分支 \`${input.branch}\`）` : ""}`);
      }
      if (input.backend === "acp" || input.backendProfile) {
        details.push(`外部 Agent：ACP${input.backendProfile ? `（\`${input.backendProfile}\`）` : ""}`);
      }
      return menuCard("praxis · 当前会话", "green", [
        md(details.join("\n")),
        button("查看历史", { action: "open_history", sessionId: input.sessionId }, "primary"),
        button("当前状态", { action: "open_status", sessionId: input.sessionId }),
        button(input.watched ? "取消关注" : "关注此会话", { action: "toggle_watch", sessionId: input.sessionId, workspace: input.workspace }),
        button("待交付队列", { action: "open_queue", sessionId: input.sessionId }),
        button(input.bot ? "返回 Bots" : "当前工作区会话", {
          action: "open_sessions", current: !input.bot, bots: input.bot,
          page: input.page ?? 0, includeArchived: input.includeArchived,
        }, "primary"),
      ], "sessions");
    },

    overview(input) {
      const { status, sessions, currentSessionId } = input;
      const { process: proc, counts } = status;
      const waiting = sessions.filter((s) => s.waiting);
      const running = sessions.filter((s) => !s.waiting && s.state === "running");
      const idle = sessions.filter((s) => !s.waiting && s.state !== "running");
      const template = waiting.length > 0 ? "orange" : running.length > 0 ? "blue" : "green";
      const hostLine = formatHostSystemLine(status.system);
      const headerLines = [
        `Daemon v${status.version} · 运行 ${statusDuration(status.uptime_ms)} · 活跃 ${statusDuration(status.busy_ms)}`,
        `内存 ${statusBytes(proc.resident_bytes)} · CPU ${proc.cpu_percent.toFixed(1)}% · 子进程 ${proc.children.count} 个`,
        ...(hostLine ? [hostLine] : []),
        `工作区 ${counts.workspaces} · 会话：已加载 ${counts.sessions_loaded} · 运行 ${counts.sessions_running} · 等待 ${counts.sessions_waiting} · 定时 ${counts.schedules_pending}`,
      ];
      const elements: Array<Record<string, unknown>> = [md(headerLines.join("\n"))];
      if (status.usage.length > 0) {
        const table = [
          "| 窗口 | 请求 | Token | 费用 |",
          "| --- | ---: | ---: | ---: |",
          ...status.usage.map((row) => {
            const tokens = row.input_tokens + row.output_tokens;
            const cost = row.cost_usd == null ? "—" : `$${row.cost_usd.toFixed(4)}`;
            return `| ${row.window} | ${row.requests} | ${statusTokens(tokens)} | ${cost} |`;
          }),
        ].join("\n");
        elements.push(md(table));
      }
      const { items: switchable, page, pages } = pageOf(sessions, 10, input.page ?? 0);
      if (switchable.length === 0) {
        elements.push(md("**会话**：暂无历史会话"));
      } else {
        elements.push(md(`**会话概览**（等待 ${waiting.length} · 运行 ${running.length} · 空闲 ${idle.length}）`));
        for (const [index, s] of switchable.entries()) {
          const isCurrent = s.session_id === currentSessionId;
          const isWatched = input.watchedIds?.includes(s.session_id) ?? false;
          const ws = workspaceName(s.workspace);
          const tags = [isCurrent ? "**[当前]**" : "", isWatched ? "**[关注]**" : ""].filter(Boolean).join(" ");
          elements.push(md(`${index + 1} · ${tags ? `${tags} ` : ""}${sessionLabel(s)} · ${ws} · ${sessionBadge(s)}`));
          if (!isCurrent) {
            elements.push(button(
              `切换 ${rowLabel(index, s.name?.trim() || s.session_id.slice(0, 8))}`,
              { action: "select_session", sessionId: s.session_id, workspace: s.workspace },
              s.waiting ? "primary" : "default",
            ));
          }
        }
        if (pages > 1) elements.push(md(`第 ${page + 1}/${pages} 页`));
        if (page > 0) elements.push(button("上一页", { action: "open_overview", page: page - 1 }));
        if (page + 1 < pages) elements.push(button("下一页", { action: "open_overview", page: page + 1 }));
      }
      elements.push(button("待处理事项", { action: "open_attention" }));
      elements.push(button("查看 Bots", { action: "open_sessions", bots: true }));
      elements.push(button("刷新总览", { action: "open_overview", page }, "primary"));
      elements.push(button("全部会话", { action: "open_sessions" }));
      return menuCard("praxis · 总览", template, elements, "tools");
    },

    sessionStatus(input) {
      const { show, workspace, sessionId, busy, turnId, context, usage, pendingCount } = input;
      const title = show.name?.trim() || sessionId.slice(0, 8);
      const perm = show.permissions
        ? formatPermissionsLabel(show.permissions)
        : show.sandbox ?? "workspace-write";
      const lines = [
        `会话：**${title}** (\`${sessionId}\`)`,
        `工作区：${workspaceName(workspace)} (\`${workspace}\`)`,
        `状态：${busy ? `运行中${turnId ? ` · 回合 ${turnId}` : ""}` : "空闲"} · 待交付 ${pendingCount ?? show.pending ?? 0} · seq ${show.last_seq ?? 0}`,
        `模型 ${show.model ?? "默认"} · 模式 ${show.mode} · effort ${show.effort ?? "默认"}`,
        `权限：${perm}`,
      ];
      if (show.permissions?.writable_roots && show.permissions.writable_roots.length > 0) {
        lines.push(`额外可写目录：${show.permissions.writable_roots.map((p) => `\`${p}\``).join(", ")}`);
      }
      if (context) {
        const used = context.estimated_tokens ?? context.measured_input_tokens;
        const label = used == null ? "未报告" : used === context.measured_input_tokens ? "实测" : "估算";
        const threshold = context.auto_compact_at == null ? "" : ` · 自动压缩 ${statusTokens(context.auto_compact_at)}`;
        lines.push(`当前上下文（${label}）：${statusTokens(used)} / ${statusTokens(context.context_window)}${threshold}`);
      }
      const reqCount = Array.isArray(usage?.requests) ? usage.requests.length : (usage?.requests ?? 0);
      if (usage && reqCount > 0) {
        lines.push(`累计用量（含子代理）：${reqCount} 次 · 输入 ${statusTokens(usage.input_tokens)} · 输出 ${statusTokens(usage.output_tokens)} · 费用 ${usageCost(usage)}`);
      }
      if (show.goal) {
        lines.push(`目标：${show.goal.text}${show.goal.done ? " (已完成)" : ""}`);
      }
      if (show.auto) {
        const used = show.auto.turns_used ?? 0;
        const max = show.auto.budget?.turns;
        lines.push(`自主模式：已运行 ${used}${max ? `/${max}` : ""} 回合`);
      }
      return menuCard("praxis · 当前会话状态", busy ? "blue" : "grey", [
        md(lines.join("\n")),
        button("查看历史", { action: "open_history", sessionId }, "primary"),
        button("待交付队列", { action: "open_queue", sessionId }),
        button(input.watched ? "取消关注" : "关注此会话", { action: "toggle_watch", sessionId, workspace }),
        button("模型与权限", { action: "open_help", page: "settings" }),
        button("忙时行为", { action: "open_control", kind: "behavior" }),
        button("刷新", { action: "open_status", sessionId }),
      ], "tools");
    },

    artifacts(sessionId, files, page) {
      const elements = [md(`会话 \`${sessionId}\` · 共 ${files.length} 个文件`)];
      for (const file of files.slice(page * 8, page * 8 + 8)) {
        elements.push(md(`${file.name || file.id} · ${file.mime || "未知类型"} · ${file.size} B\n来源 ${file.session_id} · ${file.turn_id || "会话"}`),
          button("下载", { action: "download_artifact", sessionId, ref: file.id }));
      }
      if (page) elements.push(button("上一页", { action: "open_artifacts", sessionId, page: page - 1 }));
      if ((page + 1) * 8 < files.length) elements.push(button("下一页", { action: "open_artifacts", sessionId, page: page + 1 }));
      return menuCard("praxis · 产物清单", "grey", elements, "turns");
    },

    forkPreview(sessionId, turnId, boundary, question) {
      return card("praxis · 分叉预览", "orange", [
        md(`原会话 \`${sessionId}\`\n回合 \`${turnId}\` ${boundary === "before" ? "之前（保留问题为草稿）" : "之后（包含本轮答复）"}\n新会话，文件不回退\n${excerpt(question, 3000)}`),
        button("确认创建并切换", { action: "confirm_fork", sessionId, turnId, boundary }, "primary"),
        button("返回回复目录", { action: "open_outline", sessionId }),
      ]);
    },

    forkResult(sessionId, seq, draft) {
      const INPUT_MAX_LENGTH = 1000;
      const elements = [md(`已切换到新会话 \`${sessionId}\` · 截至 #${seq}`)];
      if (draft) {
        if (draft.images?.length) elements.push(md("原图需在聊天中重新附上，表单仅发送文字：" + draft.images.map(i => i.name || i.sha256).join("、")));
        const truncated = draft.content.length > INPUT_MAX_LENGTH;
        const defaultValue = truncated ? sliceSafe(draft.content, INPUT_MAX_LENGTH) : draft.content;
        if (truncated) {
          elements.push(md(`原草稿共 ${draft.content.length} 字，输入框上限 ${INPUT_MAX_LENGTH} 字，已截断预填。`));
        }
        elements.push({ tag: "form", name: "draft", elements: [
          { tag: "input", name: "question", input_type: "multiline_text", rows: 5, max_length: INPUT_MAX_LENGTH, default_value: defaultValue },
          { ...button("发送文字", { action: "send_draft", sessionId }, "primary"), name: "submit", form_action_type: "submit" },
        ] });
      }
      elements.push(switchChats());
      return card("praxis · 已分叉", "green", elements);
    },

    outline(sessionId, rows, before, older) {
      const elements = rows.map(row => button(`#${row.seq}  ${excerpt(row.text.replace(/\s+/g, " "), 36)}`, {
        action: "reply_page", sessionId, turnId: row.turnId, page: 0, outlineBefore: before ?? 0,
      }));
      elements.unshift(md(`会话 \`${sessionId.slice(0, 8)}\` · ${before ? "#" + before + " 之前" : "最新回复"}`));
      if (!rows.length) elements.push(md("暂无已完成的回复"));
      if (older) elements.push(button("更早回复", { action: "open_outline", sessionId, beforeSeq: older }, "primary"));
      if (before) elements.push(button("回到最新", { action: "open_outline", sessionId }));
      return menuCard("praxis · 回复目录", "grey", elements, "turns");
    },

    history(input) {
      const elements: Array<Record<string, unknown>> = [];
      const header = input.title?.trim()
        ? `**${input.title}** (\`${input.sessionId.slice(0, 8)}\`)`
        : `会话 \`${input.sessionId.slice(0, 8)}\``;
      elements.push(md(header));
      if (input.items.length === 0) {
        elements.push(md("（暂无对话记录）"));
      } else {
        const blocks = input.items.map((item) => {
          const roleLabel = item.role === "user" ? (item.sender ?? "👤 你")
            : item.role === "assistant" ? "🤖 助手"
            : item.role === "tool" ? "🔧 工具"
            : "ℹ️ 系统";
          const ts = item.at ? ` · ${item.at.slice(0, 19).replace("T", " ")}` : "";
          return `**${roleLabel}** #${item.seq}${ts}\n${excerpt(item.text, 500)}`;
        });
        elements.push(md(excerpt(blocks.join("\n\n---\n\n"), CARD_TEXT_LIMIT)));
      }
      if (input.hasMore && input.nextBeforeSeq !== undefined) {
        elements.push(button("更早记录", { action: "open_history", sessionId: input.sessionId, beforeSeq: input.nextBeforeSeq }, "primary"));
      }
      elements.push(button("回复目录", { action: "open_outline", sessionId: input.sessionId }));
      elements.push(button("跨会话检索",{action:"open_work",page:"search"}));
      elements.push(button("回到最新", { action: "open_history", sessionId: input.sessionId }));
      elements.push(button("当前状态", { action: "open_status", sessionId: input.sessionId }));
      return menuCard("praxis · 会话历史", "grey", elements, "turns");
    },

    queue(input) {
      const MAX_QUEUE_ENTRIES = 30;
      const retained = input.items.filter(item => item.retained).length;
      const elements: Array<Record<string, unknown>> = [
        md(`会话 \`${input.sessionId.slice(0, 8)}\` · 待交付消息 ${input.items.length - retained} 条${retained ? ` · 已保留 ${retained} 条` : ""}${input.paused ? " · 已暂停" : ""}`),
      ];
      if (input.items.length === 0) {
        elements.push(md("（队列为空）"));
      } else {
        const shown = input.items.slice(0, MAX_QUEUE_ENTRIES);
        for (const item of shown) {
          const kindLabel = item.retained ? "已保留" : item.kind === "steer" ? "补充" : item.kind === "redirect" ? "改向" : item.kind === "inject" ? "待注入" : "排队";
          const source = " · " + (messageSender(item.from, item.from_name) ?? "你");
          elements.push(md(`**#${item.seq}** · ${kindLabel}${source}\n${excerpt(item.text, 400)}`));
          if (item.can_route && input.turnId && (item.retained || item.kind !== "steer" || item.target_turn !== input.turnId)) {
            elements.push(button(`下一步补充 #${item.seq}`, { action: "steer_inbox", sessionId: input.sessionId, seq: item.seq, turnId: input.turnId }, "primary"));
          }
          if (item.from == null) elements.push(button(`删除 #${item.seq}`, { action: "dismiss_inbox", sessionId: input.sessionId, seq: item.seq }, "danger"));
        }
        if (input.items.length > shown.length) {
          elements.push(md(`还有 ${input.items.length - shown.length} 项未展示`));
        }
        if (input.items.some(item => item.can_route)) elements.push(md("用序号调整原消息 · /steer #12 补充 · /queue #12 排队或空闲时执行 · /redirect #12 打断并改做"));
        if (input.items.some(item => item.from == null)) elements.push(button("清除可删除消息", { action: "clear_queue", sessionId: input.sessionId }, "danger"));
      }
      elements.push(button("刷新队列", { action: "open_queue", sessionId: input.sessionId }));
      return menuCard("praxis · 待交付队列", "grey", elements, "turns");
    },

    permissions(input) {
      const p = input.permissions;
      const preset = permissionsPreset(p);
      const netOn = p.network === true;
      const gpuOn = p.gpu === true;
      const elements: Array<Record<string, unknown>> = [
        md(`会话 \`${input.sessionId.slice(0, 8)}\` · 当前权限：**${formatPermissionsLabel(p)}**`),
      ];
      if (p.writable_roots && p.writable_roots.length > 0) {
        elements.push(md(`当前额外可写目录：${p.writable_roots.map((dir) => `\`${dir}\``).join(", ")}`));
      }
      const presets: Array<{ label: string; value: string }> = [
        { label: "只读 (read-only)", value: "read-only" },
        { label: "低权限模式 (low)", value: "low" },
        { label: "自动 (auto)", value: "auto" },
        { label: "完全访问 (full-access)", value: "full-access" },
      ];
      const sid = { sessionId: input.sessionId };
      for (const option of presets) {
        elements.push(button(
          option.label,
          { action: "set_control", ...sid, kind: "permissions", value: option.value },
          option.value === preset ? "primary" : "default",
        ));
      }
      elements.push(button(
        netOn ? "自动模式 + 关闭网络" : "自动模式 + 开启网络",
        { action: "toggle_auto_grant", ...sid, field: "network", value: !netOn },
        netOn ? "primary" : "default",
      ));
      elements.push(button(
        gpuOn ? "自动模式 + 关闭 GPU" : "自动模式 + 开启 GPU",
        { action: "toggle_auto_grant", ...sid, field: "gpu", value: !gpuOn },
        gpuOn ? "primary" : "default",
      ));
      elements.push(md("需指定额外可写目录请发送文本命令：\n`/permissions auto --network --gpu --writable /data/dir`"));
      return menuCard("praxis · 权限设置", "grey", elements, "settings");
    },

    status(input, show) {
      return statusCard(input, show);
    },

    choice(input) {
      const { pager } = input;
      const sid = input.sessionId ? { sessionId: input.sessionId } : {};
      const target = input.sessionId ? `会话 \`${input.sessionId.slice(0, 8)}\` · ` : "";
      const elements: Array<Record<string, unknown>> = [md(`${target}当前：**${input.current ?? "默认"}**${pager?.filter ? ` · 筛选：\`${pager.filter}\`` : ""}`)];
      for (const option of input.options) {
        elements.push(button(
          option.label,
          { action: "set_control", ...sid, kind: input.kind, value: option.value },
          option.value === input.current ? "primary" : "default",
        ));
      }
      if (pager && pager.pages > 1) {
        elements.push(md(`第 ${pager.page + 1}/${pager.pages} 页`));
        if (pager.page > 0) elements.push(button("上一页", { action: "model_page", ...sid, page: pager.page - 1, filter: pager.filter }));
        if (pager.page < pager.pages - 1) elements.push(button("下一页", { action: "model_page", ...sid, page: pager.page + 1, filter: pager.filter }));
      }
      return menuCard(input.title, "grey", elements, input.kind === "behavior" ? "turns" : "settings");
    },

    navigationError(message) {
      return menuCard("praxis · 无法打开页面", "orange", [{ tag: "div", text: plain(excerpt(message, 500)) }, switchChats(), button("选择工作区", { action: "open_workspace" })]);
    },

    help(page = "home", context) {
      const sessionId = context?.binding?.session_id ?? undefined;
      const workspace = context?.binding?.workspace;
      const pending=context?.pending??0;
      const help=(label:string,page:HelpPage)=>button(label,{action:"open_help",page});
      const work=(label:string,page:string)=>button(label,{action:"open_work",page});
      const summary = {
        tag: "div",
        text: plain(`${context?.connected===false?"离线 · ":""}${context?.binding?.is_bot?"Bot · ":""}会话 ${sessionId?.slice(0,8)??"未选择"} · 待决定 ${pending}\n${workspace?workspaceName(workspace):"未选择工作区"} · 关注 ${context?.watched??0} · Bot 草稿 ${context?.drafts??0}`),
      };
      const taskLinks = sessionId ? [
        button("持久任务", { action: "open_jobs", sessionId, page: 0 }),
        button("产物清单", { action: "open_artifacts", sessionId, page: 0 }),
      ] : [];
      const groups = {
        automation:["任务与 Bot","`/tasks` 创建、认领、分配和跟进共享任务。`/bots` 切换、关注或创建 Bot。管理计划请先打开目标 Bot。"],
        knowledge:["搜索与记忆","`/history` 查历史 · `/search 关键词` 查网页 · `/file 路径` 查文件 · `/forum` 读讨论 · `/refine` 提炼记忆"],
        sessions: ["会话与工作区", "`/workspace` 选择工作区 · `/sessions [--all] [archived]` 切换会话 · `/bots [archived]` 选择 Bot\n`/new [--worktree]` 新建（支持 `--worktree` / `-w` 隔离工作树） · `/agent [profile]` 启动外部 ACP Agent\n`/advisor [问题]` 基于当前交接创建只读 Advisor · `/fork [名]` 派生分支 · `/name 名字` 重命名\n`/archive` 归档当前会话 · `/unarchive [id]` 取消归档 · `/watch` 关注进度 · `/unwatch [id]` 取消关注"],
        turns: ["消息与回合", "`/btw <问题>` 旁路提问（运行中可用） · `/verify [重点]` 只读核验上轮回复\n`/file 路径[:行]` 查看与引用文件 · `/handoff [--file 路径] [说明]` 生成跨 Agent 交接总结 · `/handoff show <ID>` 查看交接 · `/sources` 会话搜索来源 · `/search 关键词` 网页搜索 · `/fetch URL` 网页读取 · `/scrape URL` 正文抓取 · `/map URL` 站点链接发现 · `/crawl URL|job_id` 爬取或查状态\n`/artifacts` 产物清单 · `/jobs` 持久任务 · `/outline` 回复目录 · `/history [more]` 历史 · `/queue [clear]` 查看或清空队列 · `/drop <seq>` 删除一项\n`/behavior [queue|steer|redirect]` 设置忙时行为\n`/steer 内容` 补充 · `/redirect 内容` 改向 · `/cancel` 取消"],
        settings: ["模型与权限", "`/model [名]` 模型 · `/mode [build|plan]` 模式 · `/effort [级]` 推理强度\n`/permissions [auto --network --gpu --writable /path]` 沙箱权限\n`/goal [clear|文本]` 目标 · `/auto [unlimited] [turns=N time=1h cost=5 interval=10m] [任务]` 自主运行 · `/auto off` 停止\n`/overnight time=8h interval=10m [任务]` 夜间迭代，最小唤醒间隔 10 分钟"],
        tools: ["状态与维护", "`/overview` 总览 · `/attention` 待处理事项 · `/status` 当前状态 · `/trace` 用量与缓存追踪 · `/logs [行数]` 本机查看方法\n`/forum` 全局多 Agent 论坛（`list/show/post/reply`）\n`/compact` 压缩 · `/fold` 折叠 · `/unfold` 展开 · `/reload` 重载\n`/diff` 变更 · `/revert` 撤销 · `/refine [global]` 提炼 · `/distill [global] <目标>` 蒸馏技能"],
      } as const;
      if (page !== "home") {
        const [title, description] = groups[page];
        const actions = {
          automation:()=>[
            md("**分配和跟进** · 分配只设负责人，派发才开始执行。"),
            work("共享任务","tasks"),work("Bot 工作台","bots"),
            md("**创建自动化** · 从现有职责开始，也可以空白创建。"),
            work("模板库","templates"),
          ],
          knowledge:()=>[
            work("跨会话检索","search"),work("记忆库","memory"),
            md("查原始证据可从搜索结果打开事件，再沿关联记录回到命令或输出。"),
          ],
          sessions: () => [
            ...(workspace && context?.binding?.bot_scope !== "global" ? [switchChats()] : []),
            button("Bots", { action: "open_sessions", bots: true }),
            button("全部会话", { action: "open_sessions" }),
            button("工作区", { action: "open_workspace" }),
          ],
          turns: () => [
            ...taskLinks,
            button("回复目录", { action: "open_outline", sessionId }),
            button("历史记录", { action: "open_history", sessionId }),
            button("待交付队列", { action: "open_queue", sessionId }),
            button("忙时行为", { action: "open_control", kind: "behavior" }),
          ],
          settings: () => [
            button("模型", { action: "open_control", kind: "model", sessionId }),
            button("权限", { action: "open_control", kind: "permissions", sessionId }),
            button("模式", { action: "open_control", kind: "mode", sessionId }),
            button("推理强度", { action: "open_control", kind: "effort", sessionId }),
          ],
          tools: () => [
            button("待处理事项",{action:"open_attention"}),
            button("总览", { action: "open_overview" }),
            ...(sessionId?[button("当前状态", { action: "open_status", sessionId })]:[]),
          ],
        };
        const reference={tag:"collapsible_panel",expanded:false,header:{title:plain("查看命令说明")},elements:[md(description)]};
        return menuCard("Praxis · "+title,"blue",[summary,...actions[page](),reference]);
      }
      const tasks = pending ? [button(`处理 ${pending} 项审批或提问`, {action:"open_attention"},"primary")] : [];
      const quick = sessionId ? [button("当前状态", { action: "open_status", sessionId }), switchChats()]
        : [button("选择工作区", { action: "open_workspace" }, "primary"), workspace ? switchChats() : button("继续已有会话", { action: "open_sessions" })];
      return card("Praxis · 工作台",pending?"orange":"blue",[
        summary, ...tasks,
        md(sessionId?"直接发文字或图片继续当前对话。忙时按已选方式交付。":"先选工作区或已有会话，也可以直接发送任务。"),
        ...quick,
        md("**工作区与协作**"),help("会话与工作区","sessions"),help("任务与 Bot","automation"),
        help("消息与文件","turns"),help("搜索与记忆","knowledge"),
        md("**运行与设置**"),help("运行状态","tools"),help("模型与权限","settings"),
        md("各分类底部可展开命令说明。输入 `//` 可原样发送以斜杠开头的内容。"),
      ]);
    },
  };
}
