// NDJSON 上的 JSON-RPC 2.0。一条连接先 initialize，再发别的方法。
// 订阅的结果是 subscription id；通知形如
// { method, params: { subscription, result } }。
import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import type { InitializeResult } from "./rpc-types.js";

export const PROTOCOL_VERSION = 1;
const CLIENT_NAME = "praxis-feishu";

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
  close(): void;
}

const UNSUBSCRIBE: Record<string, { notification: string; unsubscribe: string }> = {
  "events/watch": { notification: "events/notification", unsubscribe: "events/unwatch" },
  "session/subscribe": { notification: "session/notification", unsubscribe: "session/unsubscribe" },
};

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export function attachRpc(stream: Duplex, onClose?: () => void): RpcClient {
  let nextId = 1;
  let closed = false;
  const pending = new Map<string, Pending>();
  const subscriptions = new Map<string, (payload: unknown) => void>();
  // 订阅 id 要等响应才知道。同一段数据里的通知可能先到，先按 id 留下。
  const queued = new Map<string, unknown[]>();
  const lines = createInterface({ input: stream });

  const failAll = (error: Error): void => {
    for (const item of pending.values()) item.reject(error);
    pending.clear();
  };

  const shutdown = (): void => {
    if (closed) return;
    closed = true;
    lines.close();
    stream.destroy();
    onClose?.();
    failAll(new Error("rpc connection closed"));
  };

  lines.on("line", (line) => {
    const text = line.trim();
    if (text === "") return;
    let message: {
      id?: unknown;
      method?: unknown;
      result?: unknown;
      error?: { code?: unknown; message?: unknown; data?: { code?: unknown } };
      params?: { subscription?: unknown; result?: unknown };
    };
    try {
      message = JSON.parse(text) as typeof message;
    } catch (err) {
      failAll(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    if (typeof message.method === "string") {
      const sub = message.params?.subscription;
      const key = `${message.method}\0${String(sub)}`;
      const handler = subscriptions.get(key);
      if (handler) handler(message.params?.result);
      else {
        const list = queued.get(key) ?? [];
        list.push(message.params?.result);
        queued.set(key, list);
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
    item.resolve(message.result);
  });

  stream.on("error", (err) => {
    if (!closed) failAll(err);
  });
  stream.on("end", () => {
    if (!closed) failAll(new Error("rpc connection closed"));
  });

  const send = (value: unknown): void => {
    stream.write(`${JSON.stringify(value)}\n`);
  };

  const call = <T>(method: string, params?: unknown): Promise<T> => {
    if (closed) return Promise.reject(new Error("rpc connection closed"));
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(String(id), {
        resolve: (value) => resolve(value as T),
        reject,
      });
      const body: Record<string, unknown> = { jsonrpc: "2.0", id, method };
      if (params !== undefined) body.params = params;
      send(body);
    });
  };

  return {
    call,
    async subscribe(method, params, onNotification) {
      const routes = UNSUBSCRIBE[method];
      if (!routes) throw new Error(`unknown subscription ${method}`);
      const raw = await call<unknown>(method, params);
      const id = String(raw);
      const key = `${routes.notification}\0${id}`;
      subscriptions.set(key, onNotification);
      const buffered = queued.get(key) ?? [];
      queued.delete(key);
      for (const note of buffered) onNotification(note);
      return {
        id,
        async unsubscribe() {
          subscriptions.delete(key);
          queued.delete(key);
          await call(routes.unsubscribe, { subscription: raw });
        },
      };
    },
    close: shutdown,
  };
}

/** 连接后的第一个调用。协议不是 1 就关掉。 */
export async function initializeRpc(rpc: RpcClient, version: string): Promise<InitializeResult> {
  const info = await rpc.call<InitializeResult>("initialize", {
    client: { name: CLIENT_NAME, version },
  });
  if (info.protocol !== PROTOCOL_VERSION) {
    rpc.close();
    throw new Error(`praxis protocol ${info.protocol} is not supported`);
  }
  return info;
}
