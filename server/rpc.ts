// NDJSON 上的 JSON-RPC 2.0。一条连接先 initialize，再发别的方法。
// 订阅的结果是 subscription id；通知形如
// { method, params: { subscription, result } }。
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import { PROTOCOL_VERSION, type InitializeResult } from "./rpc-types.js";

export { PROTOCOL_VERSION };
const CLIENT_NAME = "praxis-feishu";
const MAX_QUEUED_PER_KEY = 512;
const MAX_QUEUED_KEYS = 64;

export class RpcCallError extends Error {
  readonly rpcCode: number;
  readonly dataCode: string | undefined;

  constructor(message: string, rpcCode: number, dataCode?: string) {
    super(message);
    this.name = "RpcCallError";
    this.rpcCode = rpcCode;
    this.dataCode = dataCode;
  }
}

export interface RpcSubscription {
  id: string;
  unsubscribe(): Promise<void>;
}

export interface RpcClient {
  call<T>(method: string, params?: unknown): Promise<T>;
  subscribe(
    method: string,
    params: unknown,
    onNotification: (payload: unknown) => void,
  ): Promise<RpcSubscription>;
  onDisconnect?(listener: (error: Error) => void): void;
  close(): void;
}

const UNSUBSCRIBE: Record<string, { notification: string; unsubscribe: string }> = {
  "events/watch": { notification: "events/notification", unsubscribe: "events/unwatch" },
  "session/subscribe": { notification: "session/notification", unsubscribe: "session/unsubscribe" },
};

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onResult?: (result: unknown) => void;
}

interface RpcMessage {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: unknown; data?: { code?: unknown } };
  params?: { subscription?: unknown; result?: unknown };
}

function parseFirstFrame(trimmed: string): RpcMessage | null {
  let pos = trimmed.indexOf("{");
  while (pos !== -1) {
    try {
      const parsed = JSON.parse(trimmed.slice(pos)) as unknown;
      if (
        parsed !== null
        && typeof parsed === "object"
        && (parsed as RpcMessage).jsonrpc === "2.0"
      ) {
        return parsed as RpcMessage;
      }
    } catch {
      // Non-JSON banner or prefix before the first JSON-RPC frame.
    }
    pos = trimmed.indexOf("{", pos + 1);
  }
  return null;
}

export function attachRpc(stream: Duplex, onClose?: () => void): RpcClient {
  let nextId = 1;
  let closed = false;
  let started = false;
  const pending = new Map<string, Pending>();
  const subscriptions = new Map<string, (payload: unknown) => void>();
  // 订阅 id 要等响应才知道。同一段数据里的通知可能先到，先按 id 留下。
  const queued = new Map<string, unknown[]>();
  const unsubscribing = new Map<string, number>();
  const disconnectListeners = new Set<(error: Error) => void>();
  const lines = createInterface({ input: stream });

  const failAll = (error: Error): void => {
    for (const item of pending.values()) item.reject(error);
    pending.clear();
  };

  const closeTransport = (error: Error): boolean => {
    if (closed) return false;
    closed = true;
    lines.close();
    stream.destroy();
    onClose?.();
    subscriptions.clear();
    queued.clear();
    unsubscribing.clear();
    failAll(error);
    return true;
  };

  const shutdown = (): void => {
    closeTransport(new Error("rpc connection closed"));
  };

  const drop = (error: Error): void => {
    if (!closeTransport(error)) return;
    for (const listener of disconnectListeners) listener(error);
  };

  lines.on("error", (err) => {
    drop(err);
  });

  lines.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let message: RpcMessage;
    if (!started) {
      const first = parseFirstFrame(trimmed);
      if (!first) return;
      started = true;
      message = first;
    } else {
      try {
        message = JSON.parse(trimmed) as RpcMessage;
      } catch (err) {
        drop(err instanceof Error ? err : new Error(String(err)));
        return;
      }
    }
    if (typeof message.method === "string") {
      const sub = message.params?.subscription;
      const key = `${message.method}\0${String(sub)}`;
      const handler = subscriptions.get(key);
      if (handler) handler(message.params?.result);
      else if (!unsubscribing.has(key)) {
        let list = queued.get(key);
        if (!list) {
          if (queued.size >= MAX_QUEUED_KEYS) {
            const oldestKey = queued.keys().next().value;
            if (oldestKey !== undefined) queued.delete(oldestKey);
          }
          list = [];
          queued.set(key, list);
        }
        if (list.length >= MAX_QUEUED_PER_KEY) list.shift();
        list.push(message.params?.result);
      }
      return;
    }
    if (message.id === undefined || message.id === null) return;
    const item = pending.get(String(message.id));
    if (!item) return;
    pending.delete(String(message.id));
    if (message.error) {
      const code = typeof message.error.code === "number" ? message.error.code : -32000;
      const dataCode = typeof message.error.data?.code === "string" ? message.error.data.code : undefined;
      const msg = typeof message.error.message === "string" ? message.error.message : "rpc error";
      item.reject(new RpcCallError(msg, code, dataCode));
      return;
    }
    item.onResult?.(message.result);
    item.resolve(message.result);
  });

  stream.on("error", (err) => {
    drop(err);
  });
  stream.on("end", () => {
    drop(new Error("rpc connection closed"));
  });
  stream.on("close", () => {
    drop(new Error("rpc connection closed"));
  });

  const send = (value: unknown): void => {
    stream.write(`${JSON.stringify(value)}\n`);
  };

  const sendCall = <T>(method: string, params?: unknown, onResult?: (result: unknown) => void): Promise<T> => {
    if (closed) return Promise.reject(new Error("rpc connection closed"));
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(String(id), {
        resolve: (value) => resolve(value as T),
        reject,
        ...(onResult ? { onResult } : {}),
      });
      const body: Record<string, unknown> = { jsonrpc: "2.0", id, method };
      if (params !== undefined) body.params = params;
      send(body);
    });
  };

  const call = <T>(method: string, params?: unknown): Promise<T> => sendCall<T>(method, params);

  return {
    call,
    async subscribe(method, params, onNotification) {
      const routes = UNSUBSCRIBE[method];
      if (!routes) throw new Error(`unknown subscription ${method}`);
      let registeredKey: string | undefined;
      const raw = await sendCall<unknown>(method, params, (result) => {
        const id = String(result);
        const key = `${routes.notification}\0${id}`;
        registeredKey = key;
        unsubscribing.delete(key);
        subscriptions.set(key, onNotification);
        const buffered = queued.get(key) ?? [];
        queued.delete(key);
        for (const note of buffered) onNotification(note);
      });
      const id = String(raw);
      const key = registeredKey ?? `${routes.notification}\0${id}`;
      return {
        id,
        async unsubscribe() {
          subscriptions.delete(key);
          queued.delete(key);
          unsubscribing.set(key, (unsubscribing.get(key) ?? 0) + 1);
          try {
            await call(routes.unsubscribe, { subscription: raw });
          } finally {
            const remaining = (unsubscribing.get(key) ?? 0) - 1;
            if (remaining <= 0) unsubscribing.delete(key);
            else unsubscribing.set(key, remaining);
            queued.delete(key);
          }
        },
      };
    },
    onDisconnect(listener) {
      disconnectListeners.add(listener);
    },
    close: shutdown,
  };
}

/** 连接后的第一个调用。协议与生成的类型不匹配时断开连接。 */
export async function initializeRpc(
  rpc: RpcClient,
  version: string,
  clientName = CLIENT_NAME,
): Promise<InitializeResult> {
  const info = await rpc.call<InitializeResult>("initialize", {
    client: { name: clientName, version },
  });
  if (info.protocol !== PROTOCOL_VERSION) {
    rpc.close();
    throw new Error(`praxis protocol ${info.protocol} is not supported; this bridge requires protocol ${PROTOCOL_VERSION}`);
  }
  return info;
}
