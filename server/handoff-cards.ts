import { button, md, menuCard, replyPages, workspaceName } from "./cards.js";
import type { FeishuCard } from "./contracts.js";
import { excerpt } from "./history.js";
import type { ArtifactInfo, HandoffResult } from "./rpc-types.js";

const ARTIFACT_BUTTON_LIMIT = 4;

function shortLabel(raw: string, max: number): string {
  const single = raw.replace(/\s+/g, " ").trim();
  if (single.length <= max) return single;
  let end = Math.max(1, max - 1);
  if (single.charCodeAt(end - 1) >= 0xd800 && single.charCodeAt(end - 1) <= 0xdbff) end -= 1;
  return `${single.slice(0, end)}…`;
}

function scopeMeta(workspace: string, sessionId: string | null): string {
  const sess = sessionId ? `会话 \`${sessionId.slice(0, 8)}\`` : "未绑定会话";
  return `工作区 \`${workspaceName(workspace)}\` · ${sess}`;
}

function fencedBlock(text: string): string {
  let fence = "```";
  while (text.includes(fence)) fence += "`";
  return `${fence}\n${text}\n${fence}`;
}

export function handoffLoadingCard(input: {
  command: string;
  target: string;
  workspace: string;
  sessionId: string | null;
  detail?: string;
}): FeishuCard {
  const lines = [
    scopeMeta(input.workspace, input.sessionId),
    `目标：\`${excerpt(input.target, 160)}\``,
    input.detail ?? "正在通过 Daemon 处理交接请求，完成后自动更新本卡片…",
  ];
  return menuCard(`praxis · ${input.command} · 处理中`, "blue", [md(lines.join("\n"))], "turns");
}

export function isTextPreviewableArtifact(art: ArtifactInfo): boolean {
  const mime = (art.mime ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (mime.startsWith("text/")) return true;
  return (
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/javascript" ||
    mime === "application/toml" ||
    mime === "application/yaml" ||
    mime === "application/x-yaml" ||
    mime === "application/x-sh" ||
    mime === "application/x-python" ||
    mime === "application/x-rust" ||
    mime === "image/svg+xml"
  );
}

export function handoffErrorCard(input: {
  command: string;
  target: string;
  message: string;
  workspace?: string | null;
  sessionId?: string | null;
  download?: { ref: string; handoffId: string; artifactId: string; label?: string } | null;
  backRef?: string | null;
}): FeishuCard {
  const lines: string[] = [];
  if (input.workspace) lines.push(scopeMeta(input.workspace, input.sessionId ?? null));
  if (input.target) lines.push(`目标：\`${excerpt(input.target, 180)}\``);
  lines.push(`错误：${excerpt(input.message, 600)}`);
  const elements: Array<Record<string, unknown>> = [md(lines.join("\n"))];
  if (input.download) {
    const label = input.download.label ? `下载附件：${shortLabel(input.download.label, 20)}` : "下载原文件";
    elements.push(
      button(label, {
        action: "handoff_artifact_download",
        ref: input.download.ref,
        handoffId: input.download.handoffId,
        artifactId: input.download.artifactId,
      }, "primary"),
    );
  }
  if (input.backRef) {
    elements.push(button("返回交接摘要", { action: "handoff_page", ref: input.backRef, page: 0 }));
  }
  return menuCard(`praxis · ${input.command} · 失败`, "orange", elements, "turns");
}

export function handoffCard(input: {
  ref: string;
  workspace: string;
  sessionId: string;
  handoff: HandoffResult;
  page: number;
}): FeishuCard {
  const { ref, workspace, sessionId, handoff } = input;
  const pages = replyPages(handoff.prompt || "(空交接内容)");
  const page = Math.max(0, Math.min(input.page, pages.length - 1));
  const artifacts: ArtifactInfo[] = handoff.artifacts ?? [];
  const shortId = handoff.handoff_id.slice(0, 8);

  const metaLines = [
    `${scopeMeta(workspace, sessionId)} · seq \`${handoff.through_seq}\` · \`${handoff.format}\` · 附件 ${artifacts.length} 个`,
    `交接 ID：\`${handoff.handoff_id}\` · CLI：\`praxis handoff show ${handoff.handoff_id} --json\``,
    pages.length > 1
      ? `第 ${page + 1}/${pages.length} 页 · 不会自动发给未知 Agent，请点下方按钮获取可复制文本。`
      : "不会自动发给未知 Agent，请点下方按钮获取可复制文本。",
  ];

  const elements: Array<Record<string, unknown>> = [
    md(metaLines.join("\n")),
    md(pages[page] ?? ""),
    button("发送可复制文本", { action: "handoff_copy_text", ref }, "primary"),
  ];

  if (page > 0) {
    elements.push(button(`上一页 (${page}/${pages.length})`, { action: "handoff_page", ref, page: page - 1 }));
  }
  if (page + 1 < pages.length) {
    elements.push(button(`下一页 (${page + 2}/${pages.length})`, { action: "handoff_page", ref, page: page + 1 }));
  }

  for (const art of artifacts.slice(0, ARTIFACT_BUTTON_LIMIT)) {
    const label = shortLabel(art.name || art.id, 20);
    if (isTextPreviewableArtifact(art)) {
      elements.push(
        button(`预览附件：${label}`, {
          action: "handoff_artifact",
          ref,
          artifactId: art.id,
          offset: 0,
        }),
      );
    }
    elements.push(
      button(`下载附件：${label}`, {
        action: "handoff_artifact_download",
        ref,
        handoffId: handoff.handoff_id,
        artifactId: art.id,
      }),
    );
  }
  if (artifacts.length > ARTIFACT_BUTTON_LIMIT) {
    elements.push(
      md(`另有 ${artifacts.length - ARTIFACT_BUTTON_LIMIT} 个附件，可用 \`praxis artifacts read <ID>\` 查看。`),
    );
  }

  return menuCard(`praxis · 交接 · ${shortId}`, "green", elements, "turns");
}

export function handoffArtifactCard(input: {
  ref: string;
  workspace: string;
  sessionId: string;
  handoffId: string;
  artifactId: string;
  name: string;
  mime?: string | null;
  text: string;
  offset: number;
  nextOffset: number;
  eof: boolean;
  totalSize: number;
}): FeishuCard {
  const shortId = input.handoffId.slice(0, 8);
  const shownEnd = Math.min(input.totalSize, input.nextOffset);
  const lines = [
    `${scopeMeta(input.workspace, input.sessionId)} · 交接 \`${shortId}\``,
    `附件：\`${shortLabel(input.name, 48)}\` (${input.totalSize} B${input.mime ? ` · ${input.mime}` : ""}) · 已读 ${input.offset}-${shownEnd} B`,
    `CLI：\`praxis artifacts read ${input.artifactId}\``,
  ];
  const elements: Array<Record<string, unknown>> = [
    md(lines.join("\n")),
    md(fencedBlock(input.text || "(空内容)")),
  ];
  if (!input.eof && input.nextOffset > input.offset) {
    elements.push(
      button("继续读取下一段", {
        action: "handoff_artifact",
        ref: input.ref,
        artifactId: input.artifactId,
        offset: input.nextOffset,
      }, "primary"),
    );
  }
  elements.push(
    button("下载原文件", {
      action: "handoff_artifact_download",
      ref: input.ref,
      handoffId: input.handoffId,
      artifactId: input.artifactId,
    }),
  );
  elements.push(button("返回交接摘要", { action: "handoff_page", ref: input.ref, page: 0 }));
  return menuCard(`praxis · 交接附件 · ${shortLabel(input.name, 20)}`, "blue", elements, "turns");
}

export function splitPlainPromptChunks(prompt: string, maxChars = 3500): string[] {
  const trimmed = prompt.trim();
  if (!trimmed) return ["(空交接内容)"];
  if (trimmed.length <= maxChars) return [trimmed];
  const chunks: string[] = [];
  let rest = trimmed;
  while (rest.length > maxChars) {
    let splitAt = rest.lastIndexOf("\n", maxChars);
    if (splitAt < Math.floor(maxChars * 0.5)) splitAt = maxChars;
    if (splitAt > 0 && rest.charCodeAt(splitAt - 1) >= 0xd800 && rest.charCodeAt(splitAt - 1) <= 0xdbff) {
      splitAt -= 1;
    }
    chunks.push(rest.slice(0, splitAt));
    rest = rest.slice(splitAt).replace(/^\n/, "");
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}
