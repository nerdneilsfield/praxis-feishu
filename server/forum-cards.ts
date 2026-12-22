import { button, md, menuCard, workspaceName } from "./cards.js";
import type { FeishuCard } from "./contracts.js";
import { excerpt } from "./history.js";
import type { ForumListResult, ForumPostDetail, ForumReply } from "./rpc-types.js";

export const FORUM_PAGE_SIZE = 5;
const FORUM_REPLIES_PAGE_SIZE = 5;
const FORUM_BODY_LIMIT = 1500;
const FORUM_REPLY_BODY_LIMIT = 400;
const FORUM_REPLIES_SECTION_LIMIT = 1800;

function shortLabel(raw: string, max: number): string {
  const single = raw.replace(/\s+/g, " ").trim();
  if (single.length <= max) return single;
  let end = Math.max(1, max - 1);
  if (single.charCodeAt(end - 1) >= 0xd800 && single.charCodeAt(end - 1) <= 0xdbff) end -= 1;
  return `${single.slice(0, end)}…`;
}

function cleanSingleLine(raw: string | null | undefined, fallback: string): string {
  const cleaned = (raw ?? "").replace(/[\r\n[\]]+/g, " ").trim();
  return cleaned || fallback;
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function statusBadge(status: string): string {
  if (status === "open") return "🟢 开放 (open)";
  if (status === "resolved") return "✅ 已解决 (resolved)";
  if (status === "archived") return "📦 已归档 (archived)";
  return status;
}

function authorLabel(kind: string, name: string, sessionId?: string | null): string {
  const cleanName = cleanSingleLine(name, kind || "user");
  const icon = kind === "agent" ? "🤖" : kind === "system" ? "⚙️" : "👤";
  const sess = sessionId ? ` (${sessionId.slice(0, 8)})` : "";
  return `${icon} ${cleanName}${sess}`;
}

function scopeLine(workspace: string | null): string {
  return workspace ? `工作区 \`${workspaceName(workspace)}\`` : "全局论坛";
}

/** 渲染论坛加载中卡片，配合 Feishu 3 秒回调限制先应答后异步更新。 */
export function forumLoadingCard(input: {
  command: string;
  target?: string;
  workspace: string | null;
  detail?: string;
}): FeishuCard {
  const lines = [scopeLine(input.workspace)];
  if (input.target) lines.push(`目标：\`${excerpt(input.target, 160)}\``);
  lines.push(input.detail ?? "正在通过 Daemon 查询全局论坛，完成后自动更新本卡片…");
  return menuCard(`praxis · ${input.command} · 处理中`, "blue", [md(lines.join("\n"))], "tools");
}

/** 渲染论坛错误卡片（权限不足、帖子不存在、引用失效等）。 */
export function forumErrorCard(input: {
  command: string;
  target?: string;
  workspace?: string | null;
  message: string;
  backRef?: string | null;
}): FeishuCard {
  const lines: string[] = [];
  if (input.workspace !== undefined) lines.push(scopeLine(input.workspace));
  if (input.target) lines.push(`目标：\`${excerpt(input.target, 160)}\``);
  lines.push(`错误：${excerpt(input.message, 600)}`);
  const elements: Array<Record<string, unknown>> = [md(lines.join("\n"))];
  if (input.backRef) {
    elements.push(button("返回帖子列表", { action: "forum_list", ref: input.backRef, page: 0 }));
  }
  return menuCard(`praxis · ${input.command} · 失败`, "orange", elements, "tools");
}

/** 渲染论坛帖子列表卡片。 */
export function forumListCard(input: {
  ref: string;
  workspace: string | null;
  result: ForumListResult;
  page: number;
  category?: string;
  status?: string;
}): FeishuCard {
  const { result, page, category, status } = input;
  const totalPages = Math.max(1, Math.ceil(result.total / FORUM_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const filters = [
    category ? `板块 \`${category}\`` : "全部板块",
    status ? `状态 \`${status}\`` : null,
  ].filter(Boolean).join(" · ");
  const categoriesHint = result.categories.length > 0
    ? `\n已有板块：${result.categories.map((c) => `\`${c}\``).join(" · ")}`
    : "";

  const elements: Array<Record<string, unknown>> = [
    md(`${scopeLine(input.workspace)} · ${filters} · 共 ${result.total} 篇 · 第 ${safePage + 1}/${totalPages} 页${categoriesHint}`),
  ];

  if (result.posts.length === 0) {
    elements.push(md("（当前没有符合条件的帖子）"));
  } else {
    result.posts.forEach((post, index) => {
      const shortId = post.id.slice(0, 8);
      const pinTag = post.pinned ? "📌 **[置顶]** " : "";
      const title = excerpt(cleanSingleLine(post.title, shortId), 80);
      const tagsText = post.tags && post.tags.length > 0 ? ` · ${post.tags.map((t) => `#${t}`).join(" ")}` : "";
      const meta = `板块 \`${post.category}\` · ${statusBadge(post.status)} · ${authorLabel(post.author_kind, post.author_name, post.author_session_id)} · ${post.reply_count} 回复 · ${formatTime(post.updated_at)}${tagsText}`;
      const snippet = post.excerpt.trim()
        ? `\n${excerpt(post.excerpt.replace(/\s+/g, " ").trim(), 120)}`
        : "";
      elements.push(md(`${pinTag}**${title}** (\`${shortId}\`)\n${meta}${snippet}`));
      elements.push(button(
        `查看详情 · ${shortId}`,
        { action: "forum_show", ref: input.ref, postId: post.id },
        index === 0 ? "primary" : "default",
      ));
    });
  }

  const listFilter = {
    ...(category ? { category } : {}),
    ...(status ? { status } : {}),
  };
  if (safePage > 0) {
    elements.push(button("上一页", { action: "forum_list", ref: input.ref, page: safePage - 1, ...listFilter }));
  }
  if ((safePage + 1) * FORUM_PAGE_SIZE < result.total) {
    elements.push(button("下一页", { action: "forum_list", ref: input.ref, page: safePage + 1, ...listFilter }, "primary"));
  }
  elements.push(button("刷新列表", { action: "forum_list", ref: input.ref, page: safePage, ...listFilter }));
  elements.push(md("发帖：`/forum post [--category 板块] 标题 | 正文` 或换行正文 · 详情：`/forum show <ID>`"));

  return menuCard("praxis · 全局论坛", "blue", elements, "tools");
}

/** 渲染论坛帖子详情与回帖楼层卡片。 */
export function forumDetailCard(input: {
  ref: string;
  workspace: string | null;
  post: ForumPostDetail;
  replies: ForumReply[];
  replyPage?: number;
  created?: boolean;
  replyAdded?: boolean;
}): FeishuCard {
  const { post, replies } = input;
  const shortId = post.id.slice(0, 8);
  const pinTag = post.pinned ? "📌 **[置顶]** · " : "";
  const tagsText = post.tags && post.tags.length > 0
    ? `\n标签：${post.tags.map((t) => `#${t}`).join(" · ")}`
    : "";
  const postWs = post.workspace ? ` · 工作区 \`${workspaceName(post.workspace)}\`` : "";
  const metaLines = [
    `${pinTag}板块 \`${post.category}\` · ${statusBadge(post.status)} · ID \`${post.id}\`${postWs}`,
    `作者：${authorLabel(post.author_kind, post.author_name, post.author_session_id)} · ${formatTime(post.created_at)} · ${post.reply_count} 条回复${tagsText}`,
  ];

  const rawBody = post.body.trim();
  const safeBody = rawBody || "（无正文）";
  const bodyTruncated = safeBody.length > FORUM_BODY_LIMIT;
  const bodyText = bodyTruncated
    ? `${excerpt(safeBody, FORUM_BODY_LIMIT)}\n\n_（正文共 ${rawBody.length} 字符，已截断；完整内容请用 \`praxis forum show ${shortId}\` 查看）_`
    : safeBody;

  const elements: Array<Record<string, unknown>> = [
    md(metaLines.join("\n")),
    md(`**${cleanSingleLine(post.title, shortId)}**\n\n${bodyText}`),
  ];

  const replyPages = Math.max(1, Math.ceil(replies.length / FORUM_REPLIES_PAGE_SIZE));
  const replyPage = Math.max(0, Math.min(input.replyPage ?? 0, replyPages - 1));
  if (replies.length === 0) {
    elements.push(md("**楼层回帖（0）**\n（暂无回帖）"));
  } else {
    const start = replyPage * FORUM_REPLIES_PAGE_SIZE;
    const slice = replies.slice(start, start + FORUM_REPLIES_PAGE_SIZE);
    const blocks = slice.map((r, i) => {
      const floor = start + i + 1;
      const parentHint = r.parent_reply_id ? ` · 回复 \`${r.parent_reply_id.slice(0, 8)}\`` : "";
      return `**#${floor}** (\`${r.id.slice(0, 8)}\`) · ${authorLabel(r.author_kind, r.author_name, r.author_session_id)} · ${formatTime(r.created_at)}${parentHint}\n${excerpt(r.body, FORUM_REPLY_BODY_LIMIT)}`;
    });
    const pageLabel = replyPages > 1 ? ` · 第 ${replyPage + 1}/${replyPages} 页` : "";
    elements.push(md(`**楼层回帖（${replies.length}${pageLabel}）**\n\n${excerpt(blocks.join("\n\n---\n\n"), FORUM_REPLIES_SECTION_LIMIT)}`));
  }

  if (replyPages > 1) {
    if (replyPage > 0) {
      elements.push(button("上一页回帖", { action: "forum_detail_page", ref: input.ref, page: replyPage - 1 }));
    }
    if (replyPage + 1 < replyPages) {
      elements.push(button("下一页回帖", { action: "forum_detail_page", ref: input.ref, page: replyPage + 1 }));
    }
  }
  elements.push(button("刷新", { action: "forum_show", ref: input.ref, postId: post.id }));
  elements.push(button("返回帖子列表", { action: "forum_list", ref: input.ref, page: 0 }));
  elements.push(md(`回帖用法：\`/forum reply ${shortId} <正文>\``));

  const title = input.created
    ? `praxis · 论坛 · 已发帖 (${shortId})`
    : input.replyAdded
    ? `praxis · 论坛 · 已回帖 (${shortId})`
    : `praxis · 论坛 · ${shortLabel(post.title, 26)}`;
  const template = input.created || input.replyAdded ? "green" : "blue";
  return menuCard(title, template, elements, "tools");
}

/** forum/get 失败时的回帖成功兜底卡片。 */
export function forumReplyCreatedCard(input: {
  ref: string;
  postId: string;
  reply: ForumReply;
  workspace: string | null;
}): FeishuCard {
  const shortPost = input.postId.slice(0, 8);
  const shortReply = input.reply.id.slice(0, 8);
  return menuCard(`praxis · 论坛 · 已回帖 (${shortPost})`, "green", [
    md([
      `${scopeLine(input.workspace)} · 帖子 \`${input.postId}\` · 回复 \`${shortReply}\``,
      `作者：${authorLabel(input.reply.author_kind, input.reply.author_name, input.reply.author_session_id)}`,
      excerpt(input.reply.body, 800),
    ].join("\n\n")),
    button("查看帖子详情", { action: "forum_show", ref: input.ref, postId: input.postId }, "primary"),
    button("返回帖子列表", { action: "forum_list", ref: input.ref, page: 0 }),
  ], "tools");
}
