import { AsyncLocalStorage } from "node:async_hooks";

type Fields = Record<string, string | number | boolean | null | undefined>;
const messageContext = new AsyncLocalStorage<string>();
let logPrefix = "praxis-feishu";

export function setLogPrefix(prefix: string): void {
  logPrefix = prefix;
}

export function withMessageLog<T>(messageId: string, run: () => T): T {
  return messageContext.run(messageId, run);
}

const SECRET_ENV_KEYS = [
  "PRAXIS_FEISHU_APP_SECRET",
  "PRAXIS_TELEGRAM_BOT_TOKEN",
] as const;

const PROXY_ENV_KEYS = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
  "PRAXIS_TELEGRAM_PROXY",
  "praxis_telegram_proxy",
] as const;

function collectSecretValues(sensitive: readonly string[]): string[] {
  const secrets = new Set<string>();
  const add = (raw: string | undefined): void => {
    const trimmed = raw?.trim();
    if (!trimmed || trimmed.length < 2) return;
    secrets.add(raw!);
    secrets.add(trimmed);
  };

  for (const key of SECRET_ENV_KEYS) {
    add(process.env[key]);
  }
  for (const key of PROXY_ENV_KEYS) {
    const raw = process.env[key]?.trim();
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      if (parsed.username || parsed.password) {
        add(raw);
        if (parsed.password) {
          add(`${parsed.username}:${parsed.password}`);
          try {
            add(`${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`);
          } catch {
            // Ignore malformed percent-encoding.
          }
        }
      }
    } catch {
      if (/[^/\s@]+:[^/\s@]+@/.test(raw)) add(raw);
    }
  }
  for (const value of sensitive) {
    add(value);
  }
  return [...secrets];
}

// 只输出诊断字段，不序列化 SDK/Axios 对象（其中可能含请求正文、请求头和凭证）。
function redact(text: string, sensitive: readonly string[] = []): string {
  for (const value of collectSecretValues(sensitive)) {
    text = text.split(value).join("[redacted]");
  }
  return text
    .replace(/\/bot\d+:[^/\s"'<>]+/g, "/bot[redacted]")
    .replace(/(?:https?|wss?|socks(?:4a?|5h?)):\/\/[^\s"'<>]+/gi, (url) => {
      try {
        const parsed = new URL(url);
        return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
      } catch {
        return "[redacted-url]";
      }
    })
    .replace(/\/bot\d+:[^/\s"'<>]+/g, "/bot[redacted]")
    .replace(/(Bearer\s+)\S+/gi, "$1[redacted]")
    .replace(/((?:app_secret|bot_token|api_key|secret|access_token|refresh_token|authToken|auth_token|password)["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, "$1[redacted]")
    .slice(0, 1500);
}

function write(level: "info" | "error", event: string, fields: Fields, sensitive: readonly string[] = []): void {
  const safe = Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key, typeof value === "string" ? redact(value, sensitive) : value,
    ]),
  );
  const line = `[${logPrefix}] ${JSON.stringify({ event, sourceMessageId: messageContext.getStore(), ...safe })}`;
  if (level === "error") console.error(line);
  else console.log(line);
}

export function logInfo(event: string, fields: Fields = {}): void {
  write("info", event, fields);
}

export function idHint(id: string | undefined): string | undefined {
  return id === undefined ? undefined : `…${id.slice(-6)}`;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

function scalar(value: unknown): string | number | undefined {
  return typeof value === "string" || typeof value === "number" ? value : undefined;
}

export function logError(event: string, error: unknown, fields: Fields = {}, sensitive: readonly string[] = []): void {
  const err = record(error);
  const cause = record(err.cause);
  const response = record(err.response ?? cause.response);
  const data = record(response.data);
  const headers = record(response.headers);
  write("error", event, {
    ...fields,
    errorType: error instanceof Error ? error.name : typeof error,
    errorCode: scalar(err.code),
    errorMessage: scalar(err.message) ?? (typeof error === "string" ? error : undefined),
    causeCode: scalar(cause.code),
    causeMessage: scalar(cause.message),
    httpStatus: scalar(response.status),
    apiCode: scalar(data.code),
    apiMessage: scalar(data.msg),
    apiExt: typeof data.ext === "string" ? data.ext : data.ext != null ? JSON.stringify(data.ext) : undefined,
    requestId: scalar(headers["x-tt-logid"] ?? data.log_id),
  }, sensitive);
}
