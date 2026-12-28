import { InlineKeyboard } from "grammy";
import type { CardAction, FeishuCard } from "./contracts.js";
import { tailMarkdownSafe } from "./markdown-split.js";

export const TELEGRAM_HTML_LIMIT = 4096;
export const STREAMING_TAIL_LIMIT = 3300;
export const STREAMING_TAIL_PREFIX = "… (上文省略，结束后附完整文件)\n";

export interface TelegramInlineButton {
  text: string;
  callback_data: string;
}

export interface TelegramFormFieldOption {
  label: string;
  value: string;
}

export interface TelegramFormField {
  name: string;
  label: string;
  kind: "select" | "multi_select" | "text" | "number";
  required?: boolean;
  defaultValue?: string;
  options?: TelegramFormFieldOption[];
  altTextName?: string;
}

export interface TelegramFormSpec {
  formName: string;
  action: CardAction;
  sessionId: string;
  decisionId?: string;
  fields: TelegramFormField[];
}

export interface TelegramFormPick {
  sessionId: string;
  decisionId: string;
  fieldName: string;
  value: string;
}

export interface RenderTelegramMarkdownOptions {
  allowBlockquote?: boolean;
}

export interface RenderTelegramCardOptions {
  isRunning?: boolean;
  registerFormPick?: (pick: TelegramFormPick) => string;
}

export interface RenderedTelegramCard {
  html: string;
  plainText: string;
  inlineKeyboard: TelegramInlineButton[][];
  replyMarkup?: InlineKeyboard;
  formSpec?: TelegramFormSpec;
}

export function escapeTelegramHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlAttr(text: string): string {
  return escapeTelegramHtml(text).replace(/"/g, "&quot;");
}

function isSafeHttpUrl(url: string): boolean {
  if (!url || /[\s"'<>]/.test(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function sliceTailSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  if (start > 0 && text.charCodeAt(start) >= 0xdc00 && text.charCodeAt(start) <= 0xdfff) {
    start += 1;
  }
  return text.slice(start);
}

export function sliceHeadSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  for (const ch of text) {
    if (Buffer.byteLength(out + ch, "utf8") > maxBytes) break;
    out += ch;
  }
  return out;
}

const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const SINGLE_COL_TABLE_SEP_RE = /^\s*\|\s*:?-{3,}:?\s*\|\s*$/;

function isTableSeparatorLine(line: string): boolean {
  return TABLE_SEP_RE.test(line) || SINGLE_COL_TABLE_SEP_RE.test(line);
}

function looksLikeTableRowLine(line: string): boolean {
  const trimmed = line.trim();
  return Boolean(trimmed && trimmed.includes("|") && !trimmed.startsWith(">"));
}

function charDisplayWidth(cp: number): number {
  if (cp === 0 || cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (
    cp === 0x200d ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) width += charDisplayWidth(cp);
  }
  return width;
}

function clipToDisplayWidth(val: string, maxWidth: number): string {
  if (displayWidth(val) <= maxWidth) return val;
  if (maxWidth <= 1) return "…";
  let out = "";
  let w = 0;
  for (const ch of val) {
    const cp = ch.codePointAt(0);
    const cw = cp !== undefined ? charDisplayWidth(cp) : 1;
    if (w + cw > maxWidth - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

function padDisplayCell(val: string, targetWidth: number, rightAlign = false): string {
  const clipped = clipToDisplayWidth(val, targetWidth);
  const padLen = Math.max(0, targetWidth - displayWidth(clipped));
  const spaces = " ".repeat(padLen);
  return rightAlign ? `${spaces}${clipped}` : `${clipped}${spaces}`;
}

function formatMonospaceTable(matrix: string[][], rightAligns?: boolean[]): string {
  if (matrix.length === 0) return "";
  const colCount = Math.max(...matrix.map((r) => r.length));
  if (colCount === 0) return "";
  const maxColWidth = Math.max(8, Math.min(24, Math.floor(56 / colCount)));
  const widths = Array.from({ length: colCount }, (_, colIdx) =>
    Math.max(1, Math.min(maxColWidth, Math.max(...matrix.map((r) => displayWidth(r[colIdx] ?? ""))))),
  );
  const lines = [
    widths.map((w, i) => padDisplayCell(matrix[0]?.[i] ?? "", w, false)).join(" | "),
    widths.map((w) => "-".repeat(w)).join("-+-"),
    ...matrix.slice(1).map((row) =>
      widths.map((w, i) => padDisplayCell(row[i] ?? "", w, rightAligns?.[i] ?? false)).join(" | "),
    ),
  ];
  return lines.join("\n");
}

function parseGfmTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let codeTickLen = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "\\" && s[i + 1] === "|" && codeTickLen === 0) {
      cur += "|";
      i += 1;
      continue;
    }
    if (ch === "`") {
      let ticks = 1;
      while (s[i + ticks] === "`") ticks += 1;
      if (codeTickLen === 0) {
        let j = i + ticks;
        let hasClose = false;
        while (j < s.length) {
          if (s[j] === "`") {
            let closeLen = 1;
            while (s[j + closeLen] === "`") closeLen += 1;
            if (closeLen === ticks) {
              hasClose = true;
              break;
            }
            j += closeLen;
          } else {
            j += 1;
          }
        }
        if (hasClose) codeTickLen = ticks;
      } else if (ticks === codeTickLen) {
        codeTickLen = 0;
      }
      cur += s.slice(i, i + ticks);
      i += ticks - 1;
      continue;
    }
    if (ch === "|" && codeTickLen === 0) {
      cells.push(cur.replace(/\s+/g, " ").trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.replace(/\s+/g, " ").trim());
  return cells;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

function replaceFencedCodeBlocks(text: string, hold: (html: string) => string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const openMatch = FENCE_OPEN_RE.exec(line);
    if (openMatch) {
      const run = openMatch[1]!;
      const fenceChar = run[0] as "`" | "~";
      const fenceLen = run.length;
      const info = openMatch[2] ?? "";
      // CommonMark: backtick info strings cannot contain backticks (prevents inline ```foo``` matching as a fence).
      if (!(fenceChar === "`" && info.includes("`"))) {
        let closeIdx = i + 1;
        while (closeIdx < lines.length) {
          const closeMatch = FENCE_CLOSE_RE.exec(lines[closeIdx]!);
          if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
            break;
          }
          closeIdx += 1;
        }
        const code = lines.slice(i + 1, closeIdx).join("\n");
        out.push(hold(`<pre><code>${escapeTelegramHtml(code)}</code></pre>`));
        i = closeIdx < lines.length ? closeIdx + 1 : lines.length;
        continue;
      }
    }
    out.push(line);
    i += 1;
  }
  return out.join("\n");
}

function replaceGfmTables(text: string, hold: (html: string) => string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (i + 1 < lines.length && looksLikeTableRowLine(line) && isTableSeparatorLine(lines[i + 1]!)) {
      const header = parseGfmTableRow(line);
      const sepCells = parseGfmTableRow(lines[i + 1]!);
      const rightAligns = sepCells.map((c) => {
        const t = c.trim();
        return t.endsWith(":") && !t.startsWith(":");
      });
      const matrix: string[][] = [header];
      i += 2;
      while (i < lines.length && looksLikeTableRowLine(lines[i]!) && !isTableSeparatorLine(lines[i]!)) {
        matrix.push(parseGfmTableRow(lines[i]!));
        i += 1;
      }
      const plain = formatMonospaceTable(matrix, rightAligns);
      out.push(hold(`<pre>${escapeTelegramHtml(plain)}</pre>`));
      continue;
    }
    out.push(line);
    i += 1;
  }
  return out.join("\n");
}

export function renderMarkdownToTelegramHtml(
  md: string,
  options?: RenderTelegramMarkdownOptions,
): string {
  if (!md) return "";
  const allowBlockquote = options?.allowBlockquote ?? true;
  // Strip NUL bytes so internal placeholder tokens cannot collide with user text.
  let text = md.replace(/\r\n/g, "\n").replace(/\0/g, "");
  const tokens: string[] = [];
  const hold = (html: string): string => {
    const idx = tokens.length;
    tokens.push(html);
    return `\0TG${idx}\0`;
  };

  // 1. Fenced code blocks (CommonMark line-based parser, including unclosed trailing fence during streaming).
  text = replaceFencedCodeBlocks(text, hold);

  // 1b. GFM tables (outside fenced code blocks) rendered as aligned <pre> monospace blocks.
  text = replaceGfmTables(text, hold);

  // 2. Inline code spans.
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => hold(`<code>${escapeTelegramHtml(code)}</code>`));

  // 3. Links: only http:// and https:// become <a>.
  text = text.replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, (full, label: string, url: string) => {
    if (!isSafeHttpUrl(url)) return full;
    return hold(`<a href="${escapeHtmlAttr(url)}">${escapeTelegramHtml(label)}</a>`);
  });

  // 4. Escape remaining HTML characters.
  text = escapeTelegramHtml(text);

  // 5. Horizontal rules.
  text = text.replace(/^[-*_]{3,}\s*$/gm, "──────────");

  // 6. Bold (**...**).
  text = text.replace(/\*\*([^\n*]+(?:\*(?!\*)[^\n*]+)*)\*\*/g, "<b>$1</b>");

  // 7. Headings (# Heading -> <b>Heading</b>).
  text = text.replace(/^#{1,6}\s+(.+)$/gm, (_m, title: string) => {
    if (
      title.startsWith("<b>") &&
      title.endsWith("</b>") &&
      title.indexOf("</b>") === title.length - 4
    ) {
      return title;
    }
    return `<b>${title}</b>`;
  });

  // 8. Blockquotes (consecutive lines starting with >).
  text = text.replace(/(?:^&gt;\s?.*(?:\n|$))+/gm, (block) => {
    const hasTrailingNewline = block.endsWith("\n");
    const lines = block
      .replace(/\n$/, "")
      .split("\n")
      .map((line) => line.replace(/^&gt;\s?/, ""));
    if (!allowBlockquote) {
      return `${lines.map((line) => (line ? `┃ ${line}` : "┃")).join("\n")}${hasTrailingNewline ? "\n" : ""}`;
    }
    return `<blockquote>${lines.join("\n")}</blockquote>${hasTrailingNewline ? "\n" : ""}`;
  });

  // 9. Restore placeholders (bounded loop handles nested tokens such as [`code`](url)).
  let out = text;
  for (let pass = 0; pass < 4 && /\0TG\d+\0/.test(out); pass += 1) {
    out = out.replace(/\0TG(\d+)\0/g, (_m, idx: string) => tokens[Number(idx)] ?? "");
  }
  return out;
}

const CLOSING_OVERHEAD: Record<string, number> = {
  b: 4,
  i: 4,
  code: 7,
  pre: 6,
  a: 4,
  blockquote: 13,
};

function stackCloseLen(stack: string[]): number {
  let len = 0;
  for (const tag of stack) len += CLOSING_OVERHEAD[tag] ?? tag.length + 3;
  return len;
}

export function truncateTelegramHtml(html: string, maxLen = TELEGRAM_HTML_LIMIT): string {
  if (html.length <= maxLen) return html;
  if (maxLen <= 0) return "";
  const suffix = "…";
  const tokens: Array<
    | { kind: "open"; tag: string; raw: string }
    | { kind: "close"; tag: string; raw: string }
    | { kind: "text"; raw: string }
  > = [];

  const tagOrEntity = /<(\/?)([a-zA-Z]+)(?:\s[^>]*)?>|&[a-zA-Z0-9#]+;/g;
  let cursor = 0;
  for (const match of html.matchAll(tagOrEntity)) {
    const idx = match.index ?? 0;
    if (idx > cursor) {
      for (const ch of html.slice(cursor, idx)) {
        tokens.push({ kind: "text", raw: ch });
      }
    }
    const raw = match[0];
    const tagName = match[2]?.toLowerCase();
    if (tagName) {
      tokens.push({ kind: match[1] === "/" ? "close" : "open", tag: tagName, raw });
    } else {
      tokens.push({ kind: "text", raw });
    }
    cursor = idx + raw.length;
  }
  if (cursor < html.length) {
    for (const ch of html.slice(cursor)) {
      tokens.push({ kind: "text", raw: ch });
    }
  }

  let out = "";
  const stack: string[] = [];
  for (const tok of tokens) {
    if (tok.kind === "open") {
      const nextStack = [...stack, tok.tag];
      // Ensure room for the opening tag, suffix, and all closing tags.
      if (out.length + tok.raw.length + suffix.length + stackCloseLen(nextStack) > maxLen) {
        break;
      }
      out += tok.raw;
      stack.push(tok.tag);
    } else if (tok.kind === "close") {
      const nextStack = [...stack];
      const pos = nextStack.lastIndexOf(tok.tag);
      if (pos >= 0) nextStack.splice(pos, 1);
      if (out.length + tok.raw.length + stackCloseLen(nextStack) > maxLen) {
        break;
      }
      out += tok.raw;
      stack.length = 0;
      stack.push(...nextStack);
    } else {
      if (out.length + tok.raw.length + suffix.length + stackCloseLen(stack) > maxLen) {
        break;
      }
      out += tok.raw;
    }
  }

  if (out.length + suffix.length + stackCloseLen(stack) <= maxLen) {
    out += suffix;
  }
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    out += `</${stack[i]}>`;
  }
  return out;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function textContent(node: unknown): string {
  const obj = record(node);
  if (typeof obj.content === "string") return obj.content;
  if (obj.text && typeof obj.text === "object") {
    const inner = record(obj.text);
    if (typeof inner.content === "string") return inner.content;
  }
  return "";
}

function extractCallbackAction(buttonEl: Record<string, unknown>): CardAction | null {
  const behaviors = Array.isArray(buttonEl.behaviors) ? buttonEl.behaviors : [];
  for (const raw of behaviors) {
    const b = record(raw);
    if (b.type === "callback" && b.value && typeof b.value === "object") {
      const value = { ...(b.value as Record<string, unknown>) };
      delete value.revision;
      if (typeof value.action === "string") return value as CardAction;
    }
  }
  if (buttonEl.value && typeof buttonEl.value === "object") {
    const value = { ...(buttonEl.value as Record<string, unknown>) };
    delete value.revision;
    if (typeof value.action === "string") return value as CardAction;
  }
  return null;
}

function renderTableToHtml(el: Record<string, unknown>): { html: string; plain: string } {
  const columns = Array.isArray(el.columns) ? el.columns.map((c) => record(c)) : [];
  const rows = Array.isArray(el.rows) ? el.rows.map((r) => record(r)) : [];
  if (columns.length === 0) return { html: "", plain: "" };
  const headers = columns.map((c, idx) => String(c.display_name ?? c.name ?? `col${idx}`));
  const colKeys = columns.map((c, idx) => String(c.name ?? `c${idx}`));
  const matrix: string[][] = [
    headers,
    ...rows.map((row) => colKeys.map((k) => String(row[k] ?? "").replace(/\s+/g, " ").trim())),
  ];
  const plain = formatMonospaceTable(matrix);
  return { html: `<pre>${escapeTelegramHtml(plain)}</pre>`, plain };
}

function packButtonsIntoRows(items: TelegramInlineButton[]): TelegramInlineButton[][] {
  const rows: TelegramInlineButton[][] = [];
  let pending: TelegramInlineButton[] = [];
  const flush = () => { if (pending.length) rows.push(pending); pending = []; };
  for (const button of items) {
    const width = Array.from(button.text).reduce((n,c)=>n+(c.codePointAt(0)!>255?2:1),0);
    if (width>13 || /^(?:返回帮助|处理 \d+ 项|删除|派发执行|确认删除|发布到)/.test(button.text)) {
      flush(); rows.push([button]);
    } else {
      pending.push(button);
      if (pending.length === 2) flush();
    }
  }
  flush();
  return rows;
}

function parseFormElement(
  formEl: Record<string, unknown>,
  registerFormPick?: (pick: TelegramFormPick) => string,
): {
  promptBlocks: string[];
  formSpec?: TelegramFormSpec;
  quickButtons: TelegramInlineButton[];
} {
  const formName = typeof formEl.name === "string" ? formEl.name : "form";
  const formElements = Array.isArray(formEl.elements) ? formEl.elements.map((e) => record(e)) : [];
  let submitAction: CardAction | null = null;
  for (const el of formElements) {
    if (el.tag === "button" && (el.form_action_type === "submit" || el.name === "submit")) {
      submitAction = extractCallbackAction(el);
      if (submitAction) break;
    }
  }
  if (!submitAction) {
    return { promptBlocks: [], quickButtons: [] };
  }

  const sessionId = "sessionId" in submitAction && typeof submitAction.sessionId === "string"
    ? submitAction.sessionId
    : "";
  const decisionId = submitAction.action === "decide" ? submitAction.decisionId : undefined;

  const promptBlocks: string[] = [];
  const fields: TelegramFormField[] = [];
  let lastPrompt = "";

  for (const el of formElements) {
    const tag = el.tag;
    if (tag === "markdown" || tag === "div") {
      const content = textContent(el).trim();
      if (content) {
        if (submitAction.action !== "work_action" || content.includes("留空保留全部")) promptBlocks.push(content);
        lastPrompt = content.split("\n")[0]!.replace(/\*\*/g, "").trim();
      }
      continue;
    }
    if (tag === "select_static" || tag === "multi_select_static") {
      const name = typeof el.name === "string" ? el.name : `q${fields.length}`;
      const rawOptions = Array.isArray(el.options) ? el.options.map((o) => record(o)) : [];
      const options: TelegramFormFieldOption[] = rawOptions
        .map((o) => {
          const label = textContent(o.text) || String(o.value ?? "");
          const value = o.value != null ? String(o.value) : label;
          return { label, value };
        })
        .filter((o) => o.label !== "");
      fields.push({
        name,
        label: lastPrompt || name,
        kind: tag === "multi_select_static" ? "multi_select" : "select",
        ...(el.required === true ? { required: true } : {}),
        ...(typeof el.initial_option === "string" ? { defaultValue: el.initial_option } : {}),
        options,
      });
      continue;
    }
    if (tag === "input") {
      const name = typeof el.name === "string" ? el.name : `q${fields.length}`;
      const prev = fields[fields.length - 1];
      // Companion "其他" input (`q0t`) belongs to the preceding select field (`q0`).
      if (prev && (prev.kind === "select" || prev.kind === "multi_select") && name === `${prev.name}t`) {
        prev.altTextName = name;
        continue;
      }
      const placeholder = textContent(el.placeholder);
      const isNumber = placeholder.includes("数值");
      const defaultVal = typeof el.default_value === "string" ? el.default_value : undefined;
      fields.push({
        name,
        label: lastPrompt || placeholder || name,
        kind: isNumber ? "number" : "text",
        ...(el.required === true ? { required: true } : {}),
        ...(defaultVal !== undefined ? { defaultValue: defaultVal } : {}),
      });
    }
  }

  const formSpec: TelegramFormSpec = {
    formName,
    action: submitAction,
    sessionId,
    ...(decisionId ? { decisionId } : {}),
    fields,
  };

  // Single non-multi choice question: emit direct inline option buttons alongside reject.
  const quickButtons: TelegramInlineButton[] = [];
  if (
    submitAction.action === "decide" &&
    decisionId &&
    fields.length === 1 &&
    fields[0]?.kind === "select" &&
    fields[0].options &&
    fields[0].options.length > 0
  ) {
    const field = fields[0];
    field.options!.forEach((opt, idx) => {
      const callbackData = registerFormPick
        ? registerFormPick({
            sessionId,
            decisionId,
            fieldName: field.name,
            value: opt.value,
          })
        : truncateUtf8Bytes(`tg_form_pick:${idx}:${opt.value}`, 64);
      quickButtons.push({
        text: sliceHeadSafe(opt.label, 32),
        callback_data: callbackData,
      });
    });
  }

  if (submitAction.action === "decide" || submitAction.action === "work_action") {
    const fieldHints = fields.length > 1 || submitAction.action === "work_action"
      ? "\n" + fields.map((f, idx) => {
          const preview = f.defaultValue?.replace(/\s+/g, " ").trim();
          const def = preview ? ` · ${sliceHeadSafe(preview,100)}${preview.length>100?"…":""}` : "";
          const opts = f.options?.length ? ` [${f.options.map((o, i) => `${i + 1}.${o.label}`).join(" / ")}]` : "";
          return `${idx + 1}. ${f.label}${opts}${def}`;
        }).join("\n")
      : "";
    promptBlocks.push(submitAction.action === "work_action" ? `${fieldHints}\n\n**回复本条消息**${fields.length>1?"，每项一行，末项可多行。也可只改一项，例如 `#2=新内容`。":"，输入要保存的内容。"}\n` + "`-` 保留原值，`~` 清空。" : `💬 直接**回复本条消息**提交回答（多题按行分隔），或点击下方按钮${fieldHints}`);
  } else if (submitAction.action === "send_draft") {
    promptBlocks.push("💬 直接**回复本条消息**发送新内容。");
  }

  return { promptBlocks, formSpec, quickButtons };
}

export function renderCardForTelegram(
  card: FeishuCard,
  registerAction: (action: CardAction) => string,
  options?: RenderTelegramCardOptions,
): RenderedTelegramCard {
  const header = record(card.header);
  const title = textContent(header.title).trim();
  const subtitle = textContent(header.subtitle).trim();
  const body = record(card.body);
  const elements = Array.isArray(body.elements) ? body.elements.map((e) => record(e)) : [];

  const htmlSections: string[] = [];
  const plainSections: string[] = [];
  if (title) {
    htmlSections.push(`<b>${escapeTelegramHtml(title)}</b>`);
    plainSections.push(title);
  }
  if (subtitle) {
    htmlSections.push(`<i>${escapeTelegramHtml(subtitle)}</i>`);
    plainSections.push(subtitle);
  }

  const keyboardRows: TelegramInlineButton[][] = [];
  let standaloneButtons: TelegramInlineButton[] = [];
  const flushButtons = (): void => {
    if (standaloneButtons.length === 0) return;
    keyboardRows.push(...packButtonsIntoRows(standaloneButtons));
    standaloneButtons = [];
  };

  let formSpec: TelegramFormSpec | undefined;
  const bodyMarkdownChunks: Array<{ index: number; raw: string }> = [];

  const pushMarkdown = (rawMd: string, trackForStreamingTail = true): void => {
    const trimmed = rawMd.trim();
    if (!trimmed) return;
    const idx = htmlSections.length;
    htmlSections.push(renderMarkdownToTelegramHtml(trimmed));
    plainSections.push(trimmed);
    if (trackForStreamingTail) {
      bodyMarkdownChunks.push({ index: idx, raw: trimmed });
    }
  };

  for (const el of elements) {
    const tag = el.tag;
    if (tag === "markdown" || tag === "div") {
      flushButtons();
      const content = textContent(el);
      const isProgressMeta = Boolean(
        options?.isRunning &&
        !content.includes("\n") &&
        (content.startsWith("> ") || content.startsWith("任务 · ")),
      );
      pushMarkdown(content, !isProgressMeta);
      continue;
    }
    if (tag === "hr") {
      htmlSections.push("──────────");
      plainSections.push("──────────");
      continue;
    }
    if (tag === "collapsible_panel") {
      const panelHeader = record(el.header);
      const panelTitle = textContent(panelHeader.title).trim() || "详情";
      const panelElements = Array.isArray(el.elements) ? el.elements.map((p) => record(p)) : [];
      const panelRaw = panelElements.map((p) => textContent(p).trim()).filter(Boolean).join("\n\n");
      const boundedPanelRaw = options?.isRunning && panelRaw.length > 900
        ? `…\n${sliceTailSafe(panelRaw, 900)}`
        : panelRaw;
      const panelBodyHtml = boundedPanelRaw
        ? renderMarkdownToTelegramHtml(boundedPanelRaw, { allowBlockquote: false })
        : "";
      htmlSections.push(
        `<blockquote expandable><b>${escapeTelegramHtml(panelTitle)}</b>${panelBodyHtml ? `\n${panelBodyHtml}` : ""}</blockquote>`,
      );
      plainSections.push(`${panelTitle}\n${boundedPanelRaw}`);
      continue;
    }
    if (tag === "table") {
      const rendered = renderTableToHtml(el);
      if (rendered.html) {
        htmlSections.push(rendered.html);
        plainSections.push(rendered.plain);
      }
      continue;
    }
    if (tag === "form") {
      const parsed = parseFormElement(el, options?.registerFormPick);
      for (const block of parsed.promptBlocks) {
        pushMarkdown(block, false);
      }
      if (parsed.formSpec) formSpec = parsed.formSpec;
      if (parsed.quickButtons.length > 0) {
        standaloneButtons.push(...parsed.quickButtons);
      }
      continue;
    }
    if (tag === "button") {
      const label = textContent(el).trim();
      const action = extractCallbackAction(el);
      if (label && action) {
        standaloneButtons.push({
          text: sliceHeadSafe(label, 32),
          callback_data: truncateUtf8Bytes(registerAction(action), 64),
        });
      }
      continue;
    }
    if (tag === "column_set") {
      const cols = Array.isArray(el.columns) ? el.columns.map((c) => record(c)) : [];
      const rowButtons: TelegramInlineButton[] = [];
      for (const col of cols) {
        const colEls = Array.isArray(col.elements) ? col.elements.map((ce) => record(ce)) : [];
        for (const ce of colEls) {
          if (ce.tag === "button") {
            const label = textContent(ce).trim();
            const action = extractCallbackAction(ce);
            if (label && action) {
              rowButtons.push({
                text: sliceHeadSafe(label, 32),
                callback_data: truncateUtf8Bytes(registerAction(action), 64),
              });
            }
          } else if (ce.tag === "markdown" || ce.tag === "div") {
            pushMarkdown(textContent(ce), false);
          }
        }
      }
      if (rowButtons.length > 0) {
        flushButtons();
        keyboardRows.push(...packButtonsIntoRows(rowButtons));
      }
      continue;
    }
  }
  flushButtons();

  // Streaming tail window: keep the live tail when running output grows long.
  if (options?.isRunning && bodyMarkdownChunks.length > 0) {
    const combinedRaw = bodyMarkdownChunks.map((c) => c.raw).join("\n\n");
    if (combinedRaw.length > STREAMING_TAIL_LIMIT) {
      const tailBudget = Math.max(400, STREAMING_TAIL_LIMIT - STREAMING_TAIL_PREFIX.length);
      const safeTail = tailMarkdownSafe(combinedRaw, tailBudget).replace(/^…\n/, "");
      const tailRaw = `${STREAMING_TAIL_PREFIX}${safeTail}`;
      const firstIdx = bodyMarkdownChunks[0]!.index;
      htmlSections[firstIdx] = renderMarkdownToTelegramHtml(tailRaw);
      plainSections[firstIdx] = tailRaw;
      for (let i = 1; i < bodyMarkdownChunks.length; i += 1) {
        const idx = bodyMarkdownChunks[i]!.index;
        htmlSections[idx] = "";
        plainSections[idx] = "";
      }
    }
  }

  const compactHtml = htmlSections.filter(Boolean).join("\n\n") || "…";
  const compactPlain = plainSections.filter(Boolean).join("\n\n") || "…";
  const html = truncateTelegramHtml(compactHtml, TELEGRAM_HTML_LIMIT);
  const plainText = compactPlain.length > TELEGRAM_HTML_LIMIT
    ? `${sliceHeadSafe(compactPlain, TELEGRAM_HTML_LIMIT - 1)}…`
    : compactPlain;

  let replyMarkup: InlineKeyboard | undefined;
  if (keyboardRows.length > 0) {
    replyMarkup = new InlineKeyboard(keyboardRows);
  }

  return {
    html,
    plainText,
    inlineKeyboard: keyboardRows,
    ...(replyMarkup ? { replyMarkup } : {}),
    ...(formSpec ? { formSpec } : {}),
  };
}
