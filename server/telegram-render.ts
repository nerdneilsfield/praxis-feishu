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

function sliceHeadSafe(text: string, maxChars: number): string {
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

export function renderMarkdownToTelegramHtml(md: string): string {
  if (!md) return "";
  // Strip NUL bytes so internal placeholder tokens cannot collide with user text.
  let text = md.replace(/\r\n/g, "\n").replace(/\0/g, "");
  const tokens: string[] = [];
  const hold = (html: string): string => {
    const idx = tokens.length;
    tokens.push(html);
    return `\0TG${idx}\0`;
  };

  // 1. Fenced code blocks (3+ backticks or tildes), including unclosed trailing fence during streaming.
  text = text.replace(
    /(^|\n)(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\2(?=\n|$)/g,
    (_m, lead: string, _fence: string, code: string) =>
      `${lead}${hold(`<pre><code>${escapeTelegramHtml(code)}</code></pre>`)}`,
  );
  text = text.replace(
    /(^|\n)(`{3,}|~{3,})[^\n]*\n([\s\S]+)$/,
    (_m, lead: string, _fence: string, code: string) =>
      `${lead}${hold(`<pre><code>${escapeTelegramHtml(code)}</code></pre>`)}`,
  );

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
    if (title.startsWith("<b>") && title.endsWith("</b>")) return title;
    return `<b>${title}</b>`;
  });

  // 8. Blockquotes (consecutive lines starting with >).
  text = text.replace(/(?:^&gt;\s?.*(?:\n|$))+/gm, (block) => {
    const inner = block
      .replace(/\n$/, "")
      .split("\n")
      .map((line) => line.replace(/^&gt;\s?/, ""))
      .join("\n");
    return `<blockquote>${inner}</blockquote>${block.endsWith("\n") ? "\n" : ""}`;
  });

  // 9. Restore placeholders.
  return text.replace(/\0TG(\d+)\0/g, (_m, idx: string) => tokens[Number(idx)] ?? "");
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
  const widths = headers.map((_, colIdx) =>
    Math.min(24, Math.max(...matrix.map((r) => (r[colIdx] ?? "").length))),
  );
  const pad = (val: string, width: number): string => {
    const clipped = val.length > width ? `${sliceHeadSafe(val, Math.max(1, width - 1))}…` : val;
    return clipped.padEnd(width, " ");
  };
  const lines = [
    matrix[0]!.map((cell, i) => pad(cell, widths[i]!)).join(" | "),
    widths.map((w) => "-".repeat(w)).join("-+-"),
    ...matrix.slice(1).map((row) => row.map((cell, i) => pad(cell, widths[i]!)).join(" | ")),
  ];
  const plain = lines.join("\n");
  return { html: `<pre>${escapeTelegramHtml(plain)}</pre>`, plain };
}

function packButtonsIntoRows(items: TelegramInlineButton[]): TelegramInlineButton[][] {
  if (items.length === 0) return [];
  const rows: TelegramInlineButton[][] = [];
  let i = 0;
  while (i < items.length) {
    const first = items[i]!;
    if (first.text.length > 18) {
      rows.push([first]);
      i += 1;
      continue;
    }
    const second = items[i + 1];
    const third = items[i + 2];
    if (second && third && first.text.length <= 8 && second.text.length <= 8 && third.text.length <= 8) {
      rows.push([first, second, third]);
      i += 3;
      continue;
    }
    if (second && second.text.length <= 18) {
      rows.push([first, second]);
      i += 2;
      continue;
    }
    rows.push([first]);
    i += 1;
  }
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
        promptBlocks.push(content);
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

  if (submitAction.action === "decide") {
    const fieldHints = fields.length > 1
      ? "\n" + fields.map((f, idx) => {
          const def = f.defaultValue !== undefined ? `（默认: ${f.defaultValue}）` : "";
          const opts = f.options?.length ? ` [${f.options.map((o, i) => `${i + 1}.${o.label}`).join(" / ")}]` : "";
          return `${idx + 1}. ${f.label}${opts}${def}`;
        }).join("\n")
      : "";
    promptBlocks.push(`💬 直接**回复本条消息**提交回答（多题按行分隔），或点击下方按钮${fieldHints}`);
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
      const panelBodyHtml = boundedPanelRaw ? renderMarkdownToTelegramHtml(boundedPanelRaw) : "";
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
        for (let i = 0; i < rowButtons.length; i += 3) {
          keyboardRows.push(rowButtons.slice(i, i + 3));
        }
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
