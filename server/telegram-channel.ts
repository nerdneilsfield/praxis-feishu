import * as http from "node:http";
import * as https from "node:https";
import { autoRetry } from "@grammyjs/auto-retry";
import { Bot, GrammyError, InlineKeyboard, InputFile, type BotConfig, type Context } from "grammy";
import type { BotCommand, ReactionTypeEmoji } from "grammy/types";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import type {
  CardAction,
  ChannelAdapter,
  FeishuCard,
  FeishuPort,
  IncomingCardAction,
  IncomingText,
  SessionController,
  TelegramBridgeConfig,
} from "./contracts.js";
import { splitMarkdownGreedy } from "./markdown-split.js";
import { idHint, logError, logInfo, withMessageLog } from "./log.js";
import type { ImageInput } from "./rpc-types.js";
import {
  renderCardForTelegram,
  renderMarkdownToTelegramHtml,
  sliceHeadSafe,
  truncateTelegramHtml,
  type TelegramFormPick,
  type TelegramFormSpec,
} from "./telegram-render.js";

const DEFAULT_API_BASE = "https://api.telegram.org";
const TELEGRAM_WRITE_INTERVAL_MS = 1500;
const MAX_CALLBACK_ENTRIES = 2000;
const MAX_TRACKED_MESSAGES = 500;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_DOWNLOAD_REDIRECTS = 5;
const IMAGE_ONLY_TEXT = "请看这张图片。";
const LONG_REPLY_ATTACHMENT_THRESHOLD = 3500;

export const TELEGRAM_BOT_COMMANDS: readonly BotCommand[] = [
  { command: "help", description: "打开帮助菜单" },
  { command: "overview", description: "查看 Daemon 总览" },
  { command: "status", description: "查看当前会话或 Daemon 状态" },
  { command: "tasks", description: "管理共享任务、子任务和分配" },
  { command: "bots", description: "列出并切换 Praxis Bot" },
  { command: "sessions", description: "当前工作区会话（--all 查看全部）" },
  { command: "new", description: "在当前工作区新建会话" },
  { command: "workspace", description: "选择或切换工作区" },
  { command: "model", description: "查看或切换模型" },
  { command: "mode", description: "切换 build / plan 模式" },
  { command: "effort", description: "设置推理强度" },
  { command: "permissions", description: "设置沙箱与审批权限" },
  { command: "behavior", description: "设置忙时消息处理方式" },
  { command: "history", description: "查看会话历史记录" },
  { command: "outline", description: "浏览已完成回复目录" },
  { command: "queue", description: "查看或清空待交付队列" },
  { command: "btw", description: "发起旁路提问（不打断当前回合）" },
  { command: "steer", description: "向进行中的回合补充指令" },
  { command: "cancel", description: "取消当前运行中的回合" },
  { command: "attention", description: "查看待处理事项" },
];

export type PendingTelegramCallbackEntry =
  | {
    kind: "action";
    action: CardAction;
  }
  | {
    kind: "form_pick";
    sessionId: string;
    decisionId: string;
    fieldName: string;
    value: string;
  };

export type TelegramCallbackEntry = PendingTelegramCallbackEntry & {
  chatKey: string;
  messageId: string;
};

export interface TelegramChannelDeps {
  bot?: Bot;
  createBot?: (token: string, config: BotConfig<Context>) => Bot;
  downloadFile?: (url: string) => Promise<Buffer>;
  startPolling?: boolean;
  onFatalError?: (err: unknown) => void;
}

function normalizeTelegramThreadId(threadId: number | undefined): number | undefined {
  return threadId !== undefined && Number.isInteger(threadId) && threadId > 1 ? threadId : undefined;
}

export function formatTelegramChatKey(chatId: string, threadId?: number): string {
  const normalized = normalizeTelegramThreadId(threadId);
  return normalized !== undefined ? `${chatId}#${normalized}` : chatId;
}

export function parseTelegramChatKey(chatKey: string): { chatId: string; threadId?: number } {
  const sep = chatKey.indexOf("#");
  if (sep < 0) return { chatId: chatKey };
  const chatId = chatKey.slice(0, sep);
  const threadRaw = chatKey.slice(sep + 1);
  const parsed = Number(threadRaw);
  if (threadRaw !== "" && Number.isInteger(parsed)) {
    const threadId = normalizeTelegramThreadId(parsed);
    return threadId !== undefined ? { chatId, threadId } : { chatId };
  }
  return { chatId: chatKey };
}

function encodeMessageId(chatKey: string, rawMessageId: number | string): string {
  return `${chatKey}:${rawMessageId}`;
}

function decodeMessageId(
  encoded: string,
  fallbackChatKey: string,
): { chatKey: string; rawMessageId: number } {
  const sep = encoded.lastIndexOf(":");
  if (sep > 0) {
    const raw = Number(encoded.slice(sep + 1));
    if (Number.isInteger(raw)) {
      return { chatKey: encoded.slice(0, sep), rawMessageId: raw };
    }
  }
  const numeric = Number(encoded);
  return {
    chatKey: fallbackChatKey,
    rawMessageId: Number.isInteger(numeric) ? numeric : 0,
  };
}

export function resolveTelegramProxyUrl(
  explicit?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    return trimmed || undefined;
  }
  for (const key of [
    "PRAXIS_TELEGRAM_PROXY",
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
  ]) {
    const val = env[key]?.trim();
    if (val) return val;
  }
  return undefined;
}

type ExternalAbortSignal = {
  aborted?: boolean;
  reason?: unknown;
  addEventListener?: (type: string, listener: () => void, options?: { once?: boolean }) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
};

function bridgeNonNativeSignal(rawSignal: unknown): { signal: AbortSignal; cleanup: () => void } | undefined {
  if (!rawSignal || rawSignal instanceof AbortSignal) return undefined;
  const ext = rawSignal as ExternalAbortSignal;
  const controller = new AbortController();
  if (ext.aborted) {
    controller.abort(ext.reason);
    return { signal: controller.signal, cleanup: () => undefined };
  }
  const onAbort = (): void => {
    controller.abort(ext.reason);
  };
  ext.addEventListener?.("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      ext.removeEventListener?.("abort", onAbort);
    },
  };
}

export function createTelegramProxyFetch(proxyUrl: string): typeof fetch {
  if (!/^https?:\/\//i.test(proxyUrl)) {
    throw new Error(`praxis-telegram: Bun proxy fetch requires http(s) URL: ${proxyUrl}`);
  }
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const { agent: _agent, compress: _compress, signal, ...rest } = (init ?? {}) as NonNullable<Parameters<typeof fetch>[1]> & {
      agent?: unknown;
      compress?: unknown;
      signal?: unknown;
    };
    const bridged = bridgeNonNativeSignal(signal);
    const nextInit = {
      ...rest,
      ...(bridged ? { signal: bridged.signal } : signal !== undefined ? { signal: signal as AbortSignal } : {}),
      proxy: proxyUrl,
    } as Parameters<typeof fetch>[1];
    try {
      return await globalThis.fetch(input, nextInit);
    } catch (err) {
      // Keep { once: true } listener alive when fetch resolves so abort during res.json() still aborts the stream.
      bridged?.cleanup();
      throw err;
    }
  }) as typeof fetch;
}

function createProxyAgent(proxyUrl: string): http.Agent {
  if (/^socks/i.test(proxyUrl)) {
    return new SocksProxyAgent(proxyUrl);
  }
  if (/^https?:\/\//i.test(proxyUrl)) {
    return new HttpsProxyAgent(proxyUrl);
  }
  throw new Error(`praxis-telegram: unsupported proxy URL protocol: ${proxyUrl}`);
}

async function downloadWithFetch(url: string, fetchFn: typeof fetch, maxBytes: number): Promise<Buffer> {
  const res = await fetchFn(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!res.ok) {
    throw new Error(`telegram file download failed: HTTP ${res.status}`);
  }
  const lenHeader = Number(res.headers.get("content-length"));
  if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
    throw new Error(`image exceeds ${maxBytes} byte limit`);
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`image exceeds ${maxBytes} byte limit`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`image exceeds ${maxBytes} byte limit`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

function downloadWithAgent(
  url: string,
  agent: http.Agent | undefined,
  maxBytes: number,
  redirectsLeft = MAX_DOWNLOAD_REDIRECTS,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === "http:" ? http : https;
    let settled = false;
    let req: http.ClientRequest;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req?.destroy(new Error(`telegram file download timed out after ${DOWNLOAD_TIMEOUT_MS}ms`));
      reject(new Error(`telegram file download timed out after ${DOWNLOAD_TIMEOUT_MS}ms`));
    }, DOWNLOAD_TIMEOUT_MS);
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    req = client.get(parsed, agent ? { agent } : {}, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        const location = res.headers.location;
        res.resume();
        if (!location) {
          done(() => reject(new Error(`telegram file download failed: HTTP ${status}`)));
          return;
        }
        if (redirectsLeft <= 0) {
          done(() => reject(new Error("telegram file download failed: too many redirects")));
          return;
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, parsed);
        } catch {
          done(() => reject(new Error(`telegram file download failed: invalid redirect URL`)));
          return;
        }
        if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
          done(() => reject(new Error(`telegram file download failed: unsupported redirect protocol ${nextUrl.protocol}`)));
          return;
        }
        done(() => resolve(downloadWithAgent(nextUrl.toString(), agent, maxBytes, redirectsLeft - 1)));
        return;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        done(() => reject(new Error(`telegram file download failed: HTTP ${status}`)));
        return;
      }
      const lenHeader = Number(res.headers["content-length"]);
      if (Number.isFinite(lenHeader) && lenHeader > maxBytes) {
        res.destroy();
        done(() => reject(new Error(`image exceeds ${maxBytes} byte limit`)));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy();
          done(() => reject(new Error(`image exceeds ${maxBytes} byte limit`)));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => done(() => resolve(Buffer.concat(chunks))));
      res.on("error", (err) => done(() => reject(err)));
    });
    req.on("error", (err) => done(() => reject(err)));
  });
}

function sanitizeTelegramFileName(fileName: string): string {
  const cleaned = fileName.replace(/[\x00-\x1f\x7f]/g, "").trim();
  return cleaned || "attachment";
}

function isFatalPollingError(err: unknown): boolean {
  if (err instanceof GrammyError) {
    return err.error_code === 401 || err.error_code === 409;
  }
  if (err && typeof err === "object" && "error_code" in err) {
    const code = (err as { error_code?: unknown }).error_code;
    return code === 401 || code === 409;
  }
  return false;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function stripBotMentionFromCommand(text: string, botUsername?: string): string {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return text;
  if (botUsername) {
    const pattern = new RegExp(`^(\\s*\\/[a-zA-Z0-9_-]+)@${escapeRegExp(botUsername)}(?=\\s|$)`, "i");
    return text.replace(pattern, "$1");
  }
  return text.replace(/^(\s*\/[a-zA-Z0-9_-]+)@[a-zA-Z0-9_]+(?=\s|$)/, "$1");
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "description" in err) {
    return String((err as { description?: unknown }).description ?? "");
  }
  return String(err);
}

function isMessageNotModifiedError(err: unknown): boolean {
  return /message is not modified/i.test(errorMessageOf(err));
}

function isEntityParseError(err: unknown): boolean {
  return /can't parse entities|can't find end of the entity/i.test(errorMessageOf(err));
}

function isRunningCard(card: FeishuCard): boolean {
  const header = card.header as { title?: { content?: unknown } } | undefined;
  const title = typeof header?.title?.content === "string" ? header.title.content : "";
  if (title.endsWith("进行中")) return true;
  const body = card.body as { elements?: Array<Record<string, unknown>> } | undefined;
  const elements = Array.isArray(body?.elements) ? body.elements : [];
  for (const el of elements) {
    const behaviors = Array.isArray(el.behaviors) ? el.behaviors : [];
    for (const b of behaviors) {
      const val = (b as { value?: { action?: unknown } })?.value;
      if (val?.action === "reply_refresh" || val?.action === "cancel") return true;
    }
  }
  return false;
}

function mimeFromFilePath(filePath: string | undefined, explicit?: string): string {
  if (explicit && explicit.startsWith("image/")) return explicit;
  const lower = (filePath ?? "").toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  return "image/jpeg";
}

function resolveOptionInput(field: { options?: Array<{ label: string; value: string }> }, token: string): string | null {
  const options = field.options ?? [];
  const trimmed = token.trim();
  if (!trimmed || options.length === 0) return null;
  if (/^\d+$/.test(trimmed)) {
    const idx = Number(trimmed) - 1;
    if (idx >= 0 && idx < options.length) return options[idx]!.value;
  }
  const lower = trimmed.toLowerCase();
  const byValue = options.find((o) => o.value.toLowerCase() === lower);
  if (byValue) return byValue.value;
  const byLabel = options.find((o) => o.label.toLowerCase() === lower);
  if (byLabel) return byLabel.value;
  return null;
}

export function parseFormReply(spec: TelegramFormSpec, rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  if (spec.action.action === "send_draft") {
    return { question: trimmed };
  }
  if (spec.fields.length === 0) {
    return {};
  }
  const formValue: Record<string, unknown> = {};
  if (spec.action.action === "work_action") {
    const lines = rawText.replace(/\r\n/g, "\n").split("\n");
    // A numbered reply changes only those fields. The final field can span lines.
    const numbered = spec.fields.length > 1 && /^#\d+[=＝]/.test(lines[0] ?? "");
    const edits = new Map<number,string>();
    if (numbered) {
      let current = 0;
      for (const line of lines) {
        const match = /^#(\d+)[=＝](.*)$/.exec(line);
        if (match) {
          current = Number(match[1]);
          if(current<1||current>spec.fields.length||edits.has(current)) throw new Error(`请使用 1 到 ${spec.fields.length} 的字段编号，每项只填一次。`);
          edits.set(current,match[2]!);
        } else edits.set(current, `${edits.get(current)}\n${line}`);
      }
    }
    spec.fields.forEach((field,i)=>{
      const raw = numbered ? edits.get(i+1) : i===spec.fields.length-1 ? lines.slice(i).join("\n") : lines[i];
      const value=raw?.trim();
      if (value==="~") formValue[field.name]="";
      else if (value && value!=="-" && value!=="默认") formValue[field.name]=value;
      else if (field.defaultValue!==undefined) formValue[field.name]=field.defaultValue;
    });
    return formValue;
  }
  if (spec.fields.length === 1) {
    const field = spec.fields[0]!;
    if (field.kind === "select") {
      const matched = resolveOptionInput(field, trimmed);
      if (matched !== null) {
        formValue[field.name] = matched;
      } else if (field.altTextName) {
        formValue[field.altTextName] = trimmed;
      } else {
        formValue[field.name] = trimmed;
      }
      return formValue;
    }
    if (field.kind === "multi_select") {
      const parts = trimmed.split(/[,，\s]+/).filter(Boolean);
      const choices: string[] = [];
      const other: string[] = [];
      for (const part of parts) {
        const matched = resolveOptionInput(field, part);
        if (matched !== null) choices.push(matched);
        else other.push(part);
      }
      if (choices.length > 0) formValue[field.name] = choices;
      if (other.length > 0 && field.altTextName) formValue[field.altTextName] = other.join(" ");
      return formValue;
    }
    formValue[field.name] = trimmed;
    return formValue;
  }

  const lines = rawText.replace(/\r\n/g, "\n").split("\n");
  spec.fields.forEach((field, idx) => {
    const rawLine = (lines[idx] ?? "").trim();
    const line = rawLine === "-" || rawLine === "默认" ? "" : rawLine;
    if (!line) {
      if (field.defaultValue !== undefined) {
        formValue[field.name] = field.defaultValue;
      }
      return;
    }
    if (field.kind === "select") {
      const matched = resolveOptionInput(field, line);
      if (matched !== null) {
        formValue[field.name] = matched;
      } else if (field.altTextName) {
        formValue[field.altTextName] = line;
      } else {
        formValue[field.name] = line;
      }
      return;
    }
    if (field.kind === "multi_select") {
      const parts = line.split(/[,，\s]+/).filter(Boolean);
      const choices: string[] = [];
      const other: string[] = [];
      for (const part of parts) {
        const matched = resolveOptionInput(field, part);
        if (matched !== null) choices.push(matched);
        else other.push(part);
      }
      if (choices.length > 0) formValue[field.name] = choices;
      if (other.length > 0 && field.altTextName) formValue[field.altTextName] = other.join(" ");
      return;
    }
    formValue[field.name] = line;
  });
  return formValue;
}

function formatImageDownloadError(err: unknown, botToken: string): string {
  const raw = err instanceof Error ? err.message : "";
  if (!raw) return "图片下载失败，请检查网络或重试。";
  if (/10 MiB 限制|exceeds \d+ byte limit/i.test(raw)) {
    return "图片大小超过 10 MiB 限制，请压缩后再发送。";
  }
  if (raw === "Telegram 未返回图片文件路径。") {
    return raw;
  }
  const hasToken = Boolean(botToken) && raw.includes(botToken);
  const looksLikeNetworkOrUrl =
    hasToken ||
    /\/bot\d+:[^/\s"'<>]+/i.test(raw) ||
    /(?:https?|wss?|socks(?:4a?|5h?)):\/\//i.test(raw) ||
    /\b(?:ECONN\w+|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|EPIPE|ECONNRESET)\b/i.test(raw) ||
    /\b(?:fetch|network|socket|timed out|timeout|telegram file download|HTTP \d{3})\b/i.test(raw);
  if (looksLikeNetworkOrUrl) {
    return "图片下载失败，请检查网络或重试。";
  }
  const safe = botToken ? raw.split(botToken).join("[redacted]") : raw;
  return safe || "图片下载失败，请检查网络或重试。";
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (!map.has(key) && map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function createTelegramChannel(
  config: TelegramBridgeConfig,
  deps?: TelegramChannelDeps,
): ChannelAdapter {
  if (!/^\d+$/.test(config.ownerUserId)) {
    throw new Error("praxis-telegram: ownerUserId must be a numeric Telegram user ID");
  }
  if (config.topicsChatId !== undefined && !/^-?\d+$/.test(config.topicsChatId)) {
    throw new Error("praxis-telegram: topicsChatId must be a numeric Telegram chat ID");
  }

  const root = URL.parse(config.apiBase?.trim() || DEFAULT_API_BASE);
  if (!root || !["http:", "https:"].includes(root.protocol) || root.search || root.hash || root.username || root.password) {
    throw new Error("--api-base / PRAXIS_TELEGRAM_API_BASE must be an HTTP(S) Bot API root without credentials, query or fragment");
  }
  const apiRoot = root.href.replace(/\/+$/, "");
  const web = config.webUrl ? URL.parse(config.webUrl) : null;
  if (config.webUrl && (!web || !["https:", "http:"].includes(web.protocol) || web.username || web.password)) {
    throw new Error("--web-url / PRAXIS_TELEGRAM_WEB_URL must be an HTTP(S) workbench URL");
  }
  const proxyUrl = resolveTelegramProxyUrl(config.proxyUrl);
  const useBunHttpProxy = Boolean(proxyUrl && /^https?:\/\//i.test(proxyUrl) && typeof Bun !== "undefined");
  const proxyFetch = useBunHttpProxy && proxyUrl ? createTelegramProxyFetch(proxyUrl) : undefined;
  const proxyAgent = !useBunHttpProxy && proxyUrl ? createProxyAgent(proxyUrl) : undefined;

  const clientOptions: BotConfig<Context>["client"] = {
    apiRoot,
    ...(proxyFetch ? { fetch: proxyFetch as NonNullable<BotConfig<Context>["client"]>["fetch"] } : {}),
    ...(proxyAgent ? { baseFetchConfig: { agent: proxyAgent } as Record<string, unknown> } : {}),
  };

  const bot = deps?.bot
    ?? (deps?.createBot
      ? deps.createBot(config.telegramBotToken, { client: clientOptions })
      : new Bot(config.telegramBotToken, { client: clientOptions }));

  if (bot.api?.config?.use) {
    bot.api.config.use(autoRetry({ maxRetryAttempts: 5, maxDelaySeconds: 30 }));
  }

  const downloadFile = deps?.downloadFile
    ?? (proxyFetch
      ? (url: string) => downloadWithFetch(url, proxyFetch, MAX_IMAGE_BYTES)
      : (url: string) => downloadWithAgent(url, proxyAgent, MAX_IMAGE_BYTES));

  const callbackStore = new Map<string, TelegramCallbackEntry>();
  const tokensByMessage = new Map<string, string[]>();
  const pendingForms = new Map<string, TelegramFormSpec>();
  const runningTurnMessages = new Map<string, { sessionId: string; turnId: string }>();
  const updateQueues = new Map<string, { tail: Promise<void>; inFlight: number }>();
  let callbackSeq = 0;

  const evictIdleUpdateQueues = (): void => {
    for (const [k, v] of updateQueues) {
      if (updateQueues.size <= MAX_TRACKED_MESSAGES) break;
      if (v.inFlight === 0) updateQueues.delete(k);
    }
  };

  const serializeMessageUpdate = async (messageId: string, task: () => Promise<void>): Promise<void> => {
    let entry = updateQueues.get(messageId);
    if (entry) {
      updateQueues.delete(messageId);
      updateQueues.set(messageId, entry);
    } else {
      if (updateQueues.size >= MAX_TRACKED_MESSAGES) {
        for (const [k, v] of updateQueues) {
          if (v.inFlight === 0) {
            updateQueues.delete(k);
            break;
          }
        }
      }
      entry = { tail: Promise.resolve(), inFlight: 0 };
      updateQueues.set(messageId, entry);
    }
    entry.inFlight += 1;
    const run = entry.tail.then(task, task);
    entry.tail = run.then(
      () => undefined,
      () => undefined,
    );
    try {
      await run;
    } finally {
      entry.inFlight -= 1;
      if (entry.inFlight === 0 && updateQueues.get(messageId) === entry) {
        updateQueues.delete(messageId);
        updateQueues.set(messageId, entry);
        if (updateQueues.size > MAX_TRACKED_MESSAGES) {
          evictIdleUpdateQueues();
        }
      }
    }
  };

  const nextCallbackToken = (prefix: "c" | "p"): string => {
    callbackSeq += 1;
    return `${prefix}:${callbackSeq}`;
  };

  const deleteMessageTokens = (messageId: string): void => {
    const prev = tokensByMessage.get(messageId);
    if (!prev) return;
    for (const tok of prev) {
      callbackStore.delete(tok);
    }
    tokensByMessage.delete(messageId);
  };

  const renderCardWithStore = (
    chatKey: string,
    card: FeishuCard,
  ) => {
    const pendingEntries: Array<{ token: string; entry: PendingTelegramCallbackEntry }> = [];
    const registerAction = (action: CardAction): string => {
      const token = nextCallbackToken("c");
      pendingEntries.push({ token, entry: { kind: "action", action } });
      return token;
    };
    const registerFormPick = (pick: TelegramFormPick): string => {
      const token = nextCallbackToken("p");
      pendingEntries.push({
        token,
        entry: {
          kind: "form_pick",
          sessionId: pick.sessionId,
          decisionId: pick.decisionId,
          fieldName: pick.fieldName,
          value: pick.value,
        },
      });
      return token;
    };
    const rendered = renderCardForTelegram(card, registerAction, {
      isRunning: isRunningCard(card),
      registerFormPick,
    });
    const showWeb = web && !rendered.formSpec && !isRunningCard(card) && pendingEntries.some(({ entry }) =>
      entry.kind === "action" && entry.action.action === "open_help" && ["automation", "sessions", "home"].includes(entry.action.page));
    // Keep the callback keyboard intact if the server rejects this particular URL.
    const withMenu = async <T>(write: (keyboard: typeof rendered.replyMarkup) => Promise<T>): Promise<T> => {
      if (!showWeb || !web) return write(rendered.replyMarkup);
      const menu = new InlineKeyboard([...(rendered.replyMarkup?.inline_keyboard ?? []),
        [{ text: "打开 Web 工作台", url: web.href }]]);
      try {
        return await write(menu);
      } catch (err) {
        if (!/BUTTON_URL_INVALID|button URL .+ is invalid/i.test(errorMessageOf(err))) throw err;
        logInfo("telegram.workbench.link_rejected", {});
        return write(rendered.replyMarkup);
      }
    };
    const commit = (messageId: string): void => {
      deleteMessageTokens(messageId);
      if (pendingEntries.length > 0) {
        const newTokens: string[] = [];
        for (const item of pendingEntries) {
          setBounded(
            callbackStore,
            item.token,
            { ...item.entry, chatKey, messageId },
            MAX_CALLBACK_ENTRIES,
          );
          newTokens.push(item.token);
        }
        if (!tokensByMessage.has(messageId) && tokensByMessage.size >= MAX_TRACKED_MESSAGES) {
          const oldestMsgId = tokensByMessage.keys().next().value;
          if (oldestMsgId !== undefined) deleteMessageTokens(oldestMsgId);
        }
        tokensByMessage.set(messageId, newTokens);
      }
      if (rendered.formSpec) {
        setBounded(pendingForms, messageId, rendered.formSpec, MAX_TRACKED_MESSAGES);
      } else {
        pendingForms.delete(messageId);
      }
    };
    return { rendered, commit, withMenu };
  };

  const reactBestEffort = async (
    chatKey: string,
    rawMessageId: number,
    emoji: ReactionTypeEmoji["emoji"],
  ): Promise<void> => {
    const { chatId } = parseTelegramChatKey(chatKey);
    await bot.api
      .setMessageReaction(chatId, rawMessageId, [{ type: "emoji", emoji }])
      .catch(() => undefined);
  };

  const sendHtmlWithFallback = async (
    chatKey: string,
    html: string,
    plainFallback: string,
    replyMarkup?: ReturnType<typeof renderCardForTelegram>["replyMarkup"],
  ): Promise<number> => {
    const { chatId, threadId } = parseTelegramChatKey(chatKey);
    const extra = {
      ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    };
    try {
      const res = await bot.api.sendMessage(chatId, html, { parse_mode: "HTML", ...extra });
      return res.message_id;
    } catch (err) {
      if (!isEntityParseError(err)) throw err;
      const res = await bot.api.sendMessage(chatId, plainFallback || "…", extra);
      return res.message_id;
    }
  };

  const editHtmlWithFallback = async (
    chatId: string,
    rawMessageId: number,
    html: string,
    plainFallback: string,
    replyMarkup?: ReturnType<typeof renderCardForTelegram>["replyMarkup"],
  ): Promise<boolean> => {
    const extra = { reply_markup: replyMarkup ?? new InlineKeyboard() };
    try {
      await bot.api.editMessageText(chatId, rawMessageId, html, { parse_mode: "HTML", ...extra });
      return true;
    } catch (err) {
      if (isMessageNotModifiedError(err)) return false;
      if (!isEntityParseError(err)) throw err;
      try {
        await bot.api.editMessageText(chatId, rawMessageId, plainFallback || "…", extra);
        return true;
      } catch (fallbackErr) {
        if (isMessageNotModifiedError(fallbackErr)) return false;
        throw fallbackErr;
      }
    }
  };

  const port: FeishuPort = {
    writeIntervalMs: TELEGRAM_WRITE_INTERVAL_MS,

    async sendChatAction(chatKey, action) {
      const { chatId, threadId } = parseTelegramChatKey(chatKey);
      await bot.api
        .sendChatAction(chatId, action, threadId !== undefined ? { message_thread_id: threadId } : undefined)
        .catch(() => undefined);
    },

    async sendFile(chatKey, fileName, source) {
      const { chatId, threadId } = parseTelegramChatKey(chatKey);
      const safeName = sanitizeTelegramFileName(fileName);
      await bot.api
        .sendChatAction(chatId, "upload_document", threadId !== undefined ? { message_thread_id: threadId } : undefined)
        .catch(() => undefined);
      await bot.api.sendDocument(
        chatId,
        new InputFile(source, safeName),
        threadId !== undefined ? { message_thread_id: threadId } : undefined,
      );
    },

    async sendText(chatKey, text) {
      const started = Date.now();
      logInfo("telegram.send.started", { kind: "text", chatId: idHint(chatKey) });
      try {
        const chunks = splitMarkdownGreedy(text || "…", { maxChars: 3500 });
        for (const chunk of chunks) {
          const html = truncateTelegramHtml(renderMarkdownToTelegramHtml(chunk) || "…");
          await sendHtmlWithFallback(chatKey, html, chunk);
        }
        logInfo("telegram.send.succeeded", { kind: "text", chatId: idHint(chatKey), elapsedMs: Date.now() - started });
      } catch (err) {
        logError("telegram.send.failed", err, { kind: "text", chatId: idHint(chatKey), elapsedMs: Date.now() - started }, [
          text,
          config.telegramBotToken,
        ]);
        throw err;
      }
    },

    async sendCard(chatKey, card) {
      const started = Date.now();
      logInfo("telegram.send.started", { kind: "card", chatId: idHint(chatKey) });
      try {
        const { rendered, commit, withMenu } = renderCardWithStore(chatKey, card);
        const rawMsgId = await withMenu(markup => sendHtmlWithFallback(chatKey, rendered.html, rendered.plainText, markup));
        const messageId = encodeMessageId(chatKey, rawMsgId);
        commit(messageId);
        logInfo("telegram.send.succeeded", {
          kind: "card",
          chatId: idHint(chatKey),
          messageId,
          elapsedMs: Date.now() - started,
        });
        return messageId;
      } catch (err) {
        logError("telegram.send.failed", err, { kind: "card", chatId: idHint(chatKey), elapsedMs: Date.now() - started }, [
          config.telegramBotToken,
        ]);
        throw err;
      }
    },

    async updateCard(messageId, card) {
      await serializeMessageUpdate(messageId, async () => {
        const started = Date.now();
        const { chatKey, rawMessageId } = decodeMessageId(messageId, config.ownerUserId);
        const { chatId } = parseTelegramChatKey(chatKey);
        logInfo("telegram.card.update.started", { messageId });
        try {
          const { rendered, commit, withMenu } = renderCardWithStore(chatKey, card);
          const modified = await withMenu(markup => editHtmlWithFallback(
            chatId, rawMessageId, rendered.html, rendered.plainText, markup,
          ));
          if (modified) commit(messageId);
          logInfo("telegram.card.update.succeeded", { messageId, elapsedMs: Date.now() - started });
        } catch (err) {
          logError("telegram.card.update.failed", err, { messageId, elapsedMs: Date.now() - started }, [
            config.telegramBotToken,
          ]);
          throw err;
        }
      });
    },

    async onTurnLifecycle(event) {
      if (event.phase === "started") {
        if (event.messageId) {
          setBounded(
            runningTurnMessages,
            event.messageId,
            { sessionId: event.sessionId, turnId: event.turnId },
            MAX_TRACKED_MESSAGES,
          );
        }
        return;
      }

      if (event.messageId) {
        runningTurnMessages.delete(event.messageId);
        const { chatKey, rawMessageId } = decodeMessageId(event.messageId, event.chatId);
        if (rawMessageId > 0) {
          void reactBestEffort(chatKey, rawMessageId, event.phase === "done" ? "👍" : "👎");
        }
      }

      if (event.phase === "done" && !event.attachmentSent && event.text && event.text.length > LONG_REPLY_ATTACHMENT_THRESHOLD) {
        const fileName = `reply-${event.turnId.slice(0, 8)}.md`;
        await port.sendFile?.(event.chatId, fileName, Buffer.from(event.text, "utf8")).catch((err) => {
          logError("telegram.attachment.failed", err, { chatId: idHint(event.chatId), turnId: event.turnId }, [
            config.telegramBotToken,
          ]);
        });
      }
    },
  };

  let session!: SessionController;
  let botUsername: string | undefined;
  let pollingPromise: Promise<void> | null = null;
  let handlersInstalled = false;
  let stopped = false;

  const authorizeChatKey = (ctx: Context): { chatKey: string; threadId?: number } | null => {
    const from = ctx.from;
    const chat = ctx.chat ?? ctx.callbackQuery?.message?.chat;
    let reason: string | null = null;
    if (!from) reason = "missing_sender";
    else if (from.is_bot) reason = "bot_sender";
    else if (String(from.id) !== config.ownerUserId) reason = "sender_not_allowed";
    else if (!chat) reason = "missing_chat";
    else if (chat.type === "private" && String(chat.id) === config.ownerUserId) {
      return { chatKey: String(chat.id) };
    } else if (config.topicsChatId !== undefined && String(chat.id) === config.topicsChatId) {
      const threadId = normalizeTelegramThreadId(
        ctx.msg?.message_thread_id ?? ctx.callbackQuery?.message?.message_thread_id,
      );
      return { chatKey: formatTelegramChatKey(String(chat.id), threadId), threadId };
    } else {
      reason = "chat_not_allowed";
    }
    logInfo("telegram.update.rejected", {
      reason,
      senderId: from ? idHint(String(from.id)) : undefined,
      chatId: chat ? idHint(String(chat.id)) : undefined,
      chatType: chat?.type,
    });
    return null;
  };

  const downloadIncomingImages = async (ctx: Context): Promise<ImageInput[]> => {
    const msg = ctx.message;
    if (!msg) return [];
    const candidates: Array<{ fileId: string; fileSize?: number; mime?: string; name?: string }> = [];
    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
      const best = msg.photo[msg.photo.length - 1]!;
      candidates.push({ fileId: best.file_id, fileSize: best.file_size });
    }
    if (msg.document?.mime_type?.startsWith("image/")) {
      candidates.push({
        fileId: msg.document.file_id,
        fileSize: msg.document.file_size,
        mime: msg.document.mime_type,
        name: msg.document.file_name,
      });
    }
    const images: ImageInput[] = [];
    for (const item of candidates) {
      if (item.fileSize !== undefined && item.fileSize > MAX_IMAGE_BYTES) {
        throw new Error("图片大小超过 10 MiB 限制，请压缩后再发送。");
      }
      const file = await bot.api.getFile(item.fileId);
      if (file.file_size !== undefined && file.file_size > MAX_IMAGE_BYTES) {
        throw new Error("图片大小超过 10 MiB 限制，请压缩后再发送。");
      }
      if (!file.file_path) {
        throw new Error("Telegram 未返回图片文件路径。");
      }
      const fileUrl = `${apiRoot}/file/bot${config.telegramBotToken}/${file.file_path.replace(/^\/+/, "")}`;
      const buf = await downloadFile(fileUrl);
      if (buf.length > MAX_IMAGE_BYTES) {
        throw new Error("图片大小超过 10 MiB 限制，请压缩后再发送。");
      }
      images.push({
        mime: mimeFromFilePath(file.file_path, item.mime),
        data: buf.toString("base64"),
        ...(item.name ? { name: item.name } : {}),
      });
    }
    return images;
  };

  const installHandlers = (): void => {
    if (handlersInstalled) return;
    handlersInstalled = true;

    bot.catch((err) => {
      logError("telegram.bot.error", err.error, {}, [config.telegramBotToken]);
    });

    // Top-level strict owner + private/topics chat security boundary.
    bot.use(async (ctx, next) => {
      const authorized = authorizeChatKey(ctx);
      if (!authorized) {
        if (ctx.callbackQuery) {
          await ctx.answerCallbackQuery({ text: "Unauthorized" }).catch(() => undefined);
        }
        return;
      }
      (ctx as Context & { praxisChatKey?: string }).praxisChatKey = authorized.chatKey;
      await next();
    });

    bot.on("message", async (ctx) => {
      const chatKey = (ctx as Context & { praxisChatKey?: string }).praxisChatKey!;
      const msg = ctx.message;
      const hasPhoto = Array.isArray(msg.photo) && msg.photo.length > 0;
      const hasImageDoc = Boolean(msg.document?.mime_type?.startsWith("image/"));
      const rawContent = msg.text ?? msg.caption ?? "";
      if (!rawContent && !hasPhoto && !hasImageDoc) return;

      const messageId = encodeMessageId(chatKey, msg.message_id);
      await withMessageLog(messageId, async () => {
        const effectiveBotName = botUsername ?? ctx.me?.username;
        const strippedText = stripBotMentionFromCommand(rawContent, effectiveBotName);
        const normalizedText = /^\/start(?=\s|$)/i.test(strippedText.trimStart()) ? "/help" : strippedText;

        const replyTo = msg.reply_to_message;
        const replyKey = replyTo ? encodeMessageId(chatKey, replyTo.message_id) : undefined;

        // 1. Reply to pending decision / draft form message (let commands and captionless images route normally).
        if (
          replyKey &&
          pendingForms.has(replyKey) &&
          rawContent.trim() !== "" &&
          (pendingForms.get(replyKey)?.action.action === "work_action" || !normalizedText.trimStart().startsWith("/"))
        ) {
          const spec = pendingForms.get(replyKey)!;
          let formValue: Record<string,unknown>;
          try { formValue = parseFormReply(spec, rawContent); }
          catch (err) {
            await port.sendText(chatKey, err instanceof Error ? err.message : "请检查表单内容");
            return;
          }
          const res = await session.handleCardAction({
            messageId: replyKey,
            chatId: chatKey,
            action: spec.action,
            formValue,
          });
          if (res.toast.type === "error") {
            await port.sendText(chatKey, `❌ ${res.toast.content}`);
            return;
          }
          pendingForms.delete(replyKey);
          if (res.card) {
            await port.updateCard(replyKey, res.card.data);
          }
          void reactBestEffort(chatKey, msg.message_id, "👍");
          return;
        }

        let images: ImageInput[] = [];
        try {
          images = await downloadIncomingImages(ctx);
        } catch (err) {
          logError("telegram.image.failed", err, { messageId }, [config.telegramBotToken]);
          await port.sendText(chatKey, formatImageDownloadError(err, config.telegramBotToken));
          return;
        }

        // 2. Reply to an active running turn's reply card -> auto /steer.
        let text = normalizedText;
        const replyToTurn = replyKey && !normalizedText.trimStart().startsWith("/")
          ? runningTurnMessages.get(replyKey) : undefined;
        if (replyToTurn) {
          const steerBody = rawContent.trim() || (images.length > 0 ? IMAGE_ONLY_TEXT : "");
          text = `/steer ${steerBody}`;
        } else if (images.length > 0 && text.trim() === "") {
          text = IMAGE_ONLY_TEXT;
        }

        void reactBestEffort(chatKey, msg.message_id, replyToTurn ? "⚡" : "👀");
        logInfo("telegram.message.accepted", { messageId, chatId: idHint(chatKey), steered: Boolean(replyToTurn) });
        const incoming: IncomingText = {
          messageId,
          chatId: chatKey,
          text,
          ...(replyToTurn ? { replyToTurn } : {}),
          ...(images.length > 0 ? { images } : {}),
        };
        await session.handleText(incoming);
        logInfo("telegram.message.handled", { messageId });
      }).catch((err) => {
        logError("telegram.message.failed", err, { messageId }, [rawContent, config.telegramBotToken]);
      });
    });

    bot.on("callback_query:data", async (ctx) => {
      const chatKey = (ctx as Context & { praxisChatKey?: string }).praxisChatKey!;
      const cb = ctx.callbackQuery;
      const entry = callbackStore.get(cb.data);
      const rawMsgId = cb.message?.message_id;
      const messageId = rawMsgId !== undefined ? encodeMessageId(chatKey, rawMsgId) : undefined;

      if (!entry || !messageId || entry.chatKey !== chatKey || entry.messageId !== messageId) {
        await ctx.answerCallbackQuery({ text: "按钮已过期，请重新打开菜单" }).catch(() => undefined);
        return;
      }

      const incoming: IncomingCardAction = entry.kind === "form_pick"
        ? {
          messageId,
          chatId: chatKey,
          action: {
            action: "decide",
            sessionId: entry.sessionId,
            decisionId: entry.decisionId,
            accepted: true,
          },
          formValue: { [entry.fieldName]: entry.value },
        }
        : {
          messageId,
          chatId: chatKey,
          action: entry.action,
        };

      await withMessageLog(messageId, async () => {
        const res = await session.handleCardAction(incoming);
        await ctx.answerCallbackQuery({ text: sliceHeadSafe(res.toast.content, 200) }).catch(() => undefined);
        if (res.card) {
          await port.updateCard(messageId, res.card.data);
        }
      }).catch(async (err) => {
        logError("telegram.callback.failed", err, { messageId }, [config.telegramBotToken]);
        await ctx.answerCallbackQuery({ text: "处理失败，请稍后重试" }).catch(() => undefined);
      });
    });
  };

  return {
    port,

    async start(created: SessionController): Promise<void> {
      stopped = false;
      session = created;
      installHandlers();
      logInfo("telegram.connect.started", {
        customApi: apiRoot !== DEFAULT_API_BASE,
        ownerId: idHint(config.ownerUserId),
        topicsChatId: config.topicsChatId ? idHint(config.topicsChatId) : undefined,
        proxied: Boolean(proxyUrl),
      });
      if (deps?.startPolling !== false) {
        if (!bot.isInited()) {
          await bot.init();
        }
        if (stopped) return;
        botUsername = bot.botInfo?.username;
        await bot.api.setMyCommands([...TELEGRAM_BOT_COMMANDS]).catch((err) => {
          logError("telegram.commands.failed", err, {}, [config.telegramBotToken]);
        });
        if (stopped) return;
        pollingPromise = bot
          .start({
            onStart: (info) => {
              botUsername = info.username;
              logInfo("telegram.connected", { username: info.username });
            },
          })
          .catch((err) => {
            logError("telegram.polling.failed", err, {}, [config.telegramBotToken]);
            if (isFatalPollingError(err)) {
              deps?.onFatalError?.(err);
            }
          });
      } else {
        botUsername = bot.isInited() ? bot.botInfo?.username : undefined;
      }
    },

    async stop(): Promise<void> {
      stopped = true;
      logInfo("telegram.disconnect.started");
      await bot.stop().catch(() => undefined);
      await pollingPromise;
      pollingPromise = null;
      logInfo("telegram.disconnected");
    },
  };
}
