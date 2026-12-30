import { beforeEach, describe, expect, jest, mock, spyOn, test } from "bun:test";

const mocks = { createLarkChannel: mock() };

mock.module("@larksuite/channel", () => ({
  createLarkChannel: mocks.createLarkChannel,
}));

async function advanceTimers(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

import { createFeishuChannel } from "../server/channel.js";
import { startBridge } from "../index.server.js";
import type { RpcClient } from "../server/rpc.js";
import { emptyState, type CardAction, type CardResponse, type SessionController } from "../server/contracts.js";

const OWNER = "ou_owner";
const OTHER = "ou_stranger";

interface FakeSdk {
  handlers: Record<string, (...args: Array<any>) => unknown>;
  unsubs: Array<() => void>;
  sent: Array<{ to: string; input: unknown }>;
  updated: Array<{ messageId: string; card: unknown }>;
  downloads: Array<{ messageId: string; fileKey: string; type: string }>;
  connectCalls: number;
  disconnectCalls: number;
  botIdentity?: { openId: string };
  options: unknown;
  on: (name: string, handler: (...args: Array<any>) => unknown) => () => void;
  onRawEvent: (name: string, handler: (...args: Array<any>) => unknown) => () => void;
  send: (to: string, input: unknown) => Promise<{ messageId: string }>;
  updateCard: (messageId: string, card: unknown) => Promise<void>;
  downloadResourceWithMeta: (
    messageId: string,
    fileKey: string,
    type: "image" | "file",
  ) => Promise<{ buffer: Buffer; contentType?: string }>;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
}

function makeFakeSdk(): FakeSdk {
  const fake: FakeSdk = {
    handlers: {},
    unsubs: [],
    sent: [],
    updated: [],
    downloads: [],
    connectCalls: 0,
    disconnectCalls: 0,
    botIdentity: { openId: "ou_bot" },
    options: undefined,
    on: (name, handler) => {
      fake.handlers[name] = handler;
      const unsub = mock();
      fake.unsubs.push(unsub);
      return unsub;
    },
    onRawEvent: (name, handler) => fake.on(`raw:${name}`, handler),
    send: async (to: string, input: unknown) => {
      fake.sent.push({ to, input });
      return { messageId: "om_new" };
    },
    updateCard: async (messageId: string, card: unknown) => {
      fake.updated.push({ messageId, card });
    },
    downloadResourceWithMeta: async (messageId, fileKey, type) => {
      fake.downloads.push({ messageId, fileKey, type });
      return { buffer: Buffer.from(`image:${fileKey}`), contentType: "image/png" };
    },
    connect: async () => {
      fake.connectCalls += 1;
    },
    disconnect: async () => {
      fake.disconnectCalls += 1;
    },
  };
  return fake;
}

function makeSession(over: Partial<SessionController> = {}): SessionController {
  return {
    handleText: mock().mockResolvedValue(undefined),
    handleCardAction: mock().mockResolvedValue({ toast: { type: "success", content: "ok" } }),
    startup: mock().mockResolvedValue(undefined),
    close: mock().mockResolvedValue(undefined),
    ...over,
  };
}

function textMsg(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    messageId: "om_1",
    chatId: "oc_dm",
    chatType: "p2p",
    senderId: OWNER,
    content: "hello",
    rawContentType: "text",
    resources: [],
    senderIsBot: false,
    ...over,
  };
}

function cardEvt(
  value: unknown,
  operatorOpenId = OWNER,
  formValue?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    messageId: "om_card",
    chatId: "oc_dm",
    operator: { openId: operatorOpenId },
    action: { value, tag: "button", ...(formValue ? { formValue } : {}) },
  };
}

const VALID_DECIDE = { action: "decide", sessionId: "sess-1", decisionId: "dec-1", accepted: true };
const VALID_CANCEL = { action: "cancel", sessionId: "sess-1", turnId: "turn-1" };
const VALID_SELECT_WS = { action: "select_workspace", workspace: "/tmp/ws" };

beforeEach(() => {
  mocks.createLarkChannel.mockReset();
  mocks.createLarkChannel.mockImplementation((options: unknown) => {
    const fake = makeFakeSdk();
    fake.options = options;
    return fake;
  });
});

function setup() {
  const feishu = createFeishuChannel({
    feishuAppId: "app",
    feishuAppSecret: "secret",
    ownerOpenId: OWNER,
  });
  const fake = mocks.createLarkChannel.mock.results[0]?.value as FakeSdk;
  return { feishu, fake };
}

describe("建通道配置", () => {
  test("transport/policty/safety 按设计显式设置，不开 mergeWhileBusy", () => {
    setup();
    const opts = mocks.createLarkChannel.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(opts["transport"]).toBe("websocket");
    expect(opts["policy"]).toMatchObject({ dmMode: "allowlist", dmAllowlist: [OWNER] });
    const safety = opts["safety"] as {
      chatQueue: Record<string, unknown>;
      batch: { text: Record<string, unknown> };
    };
    // cardActions: separate —— 卡片点击不能排在一个卡住的 message handler 后面。
    expect(safety.chatQueue).toMatchObject({ enabled: true, cardActions: "separate" });
    expect(safety.chatQueue["mergeWhileBusy"]).not.toBe(true);
    // 关闭 SDK 默认的 600ms 消息合并，避免合并消息保留最后一条 messageId 却带前一条的图片。
    expect(safety.batch.text.delayMs).toBe(0);
    // 没有 REST 超时时，一个卡住的飞书 API 会把私聊永久挂住。
    expect(opts["httpTimeoutMs"]).toBe(20_000);
  });
});

describe("domain", () => {
  test("未设置时不传 domain，设置后原样传给 SDK", () => {
    mocks.createLarkChannel.mockClear();
    createFeishuChannel({ feishuAppId: "a", feishuAppSecret: "s", ownerOpenId: OWNER });
    createFeishuChannel({
      feishuAppId: "a",
      feishuAppSecret: "s",
      feishuDomain: "https://open.larksuite.com",
      ownerOpenId: OWNER,
    });
    const calls = mocks.createLarkChannel.mock.calls.map((c) => c[0] as Record<string, unknown>);
    expect("domain" in (calls[0] ?? {})).toBe(false);
    expect(calls[1]?.["domain"]).toBe("https://open.larksuite.com");
  });
});

describe("port 发送", () => {
  test("sendCard 返回新 messageId，updateCard 透传", async () => {
    const { feishu, fake } = setup();
    const id = await feishu.port.sendCard("oc_dm", { schema: "2.0" });
    expect(id).toBe("om_new");
    await feishu.port.updateCard("om_old", { schema: "2.0" });
    expect(fake.updated).toHaveLength(1);
    expect(fake.updated[0]?.messageId).toBe("om_old");
    await feishu.port.sendText("oc_dm", "hi");
    expect(fake.sent[1]?.input).toEqual({ text: "hi" });
  });
});

describe("message 监听", () => {
  test("SDK 拒绝和原始事件有诊断记录，消息正文不进日志", async () => {
    const info = spyOn(console, "log").mockImplementation(() => {});
    try {
      const { feishu, fake } = setup();
      const session = makeSession();
      await feishu.start(session);
      fake.handlers["reject"]?.({ messageId: "om_rejected", chatId: "oc_dm", senderId: OTHER, reason: "sender_not_allowed" });
      fake.handlers["raw:im.message.receive_v1"]?.({ message: { message_id: "om_rejected", message_type: "text", content: "PRIVATE_MESSAGE" } });
      const output = info.mock.calls.flat().join("\n");
      expect(output).toContain('"event":"feishu.policy.rejected"');
      expect(output).toContain('"reason":"sender_not_allowed"');
      expect(output).toContain('"event":"feishu.event.observed"');
      expect(output).toContain("om_rejected");
      expect(output).not.toContain("PRIVATE_MESSAGE");
      expect(session.handleText).not.toHaveBeenCalled();
      await feishu.stop();
    } finally {
      info.mockRestore();
    }
  });

  test("发送错误保留诊断字段并脱敏凭证、正文和请求对象", async () => {
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    const info = spyOn(console, "log").mockImplementation(() => {});
    const body = "PRIVATE_MESSAGE";
    const err = Object.assign(new Error(`cannot send ${body}: secret Bearer token123`), {
      code: "permission_denied",
      response: {
        status: 403,
        data: { code: 99991672, msg: "missing scope" },
        headers: { "x-tt-logid": "request-123", authorization: "HEADER_SECRET" },
        config: { data: body },
      },
    });
    try {
      const { feishu, fake } = setup();
      fake.send = mock().mockRejectedValue(err);
      await expect(feishu.port.sendText("oc_dm", body)).rejects.toBe(err);
      const output = errorLog.mock.calls.flat().join("\n");
      expect(output).toContain('"event":"feishu.send.failed"');
      expect(output).toContain('"errorCode":"permission_denied"');
      expect(output).toContain('"apiCode":99991672');
      expect(output).toContain('"httpStatus":403');
      expect(output).toContain("missing scope");
      expect(output).toContain("request-123");
      expect(output).not.toContain(body);
      expect(output).not.toContain("secret");
      expect(output).not.toContain("token123");
      expect(output).not.toContain("HEADER_SECRET");
      expect(info.mock.calls.flat().join("\n")).not.toContain("feishu.send.succeeded");
    } finally {
      errorLog.mockRestore();
      info.mockRestore();
    }
  });

  test("合法私聊文本转交给 session", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    await fake.handlers["message"]?.(textMsg());
    await new Promise((r) => setTimeout(r, 0));
    expect(session.handleText).toHaveBeenCalledTimes(1);
    expect(session.handleText).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "om_1", text: "hello" }),
    );
    await feishu.stop();
  });

  test("message handler 返回图片下载完成的 Promise，后发文字不会抢先处理", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    let release!: (value: { buffer: Buffer; contentType: string }) => void;
    fake.downloadResourceWithMeta = () => new Promise((resolve) => {
      release = resolve;
    });
    const pending = fake.handlers["message"]?.(textMsg({
      rawContentType: "image",
      content: "![image](img_key_wait)",
      resources: [{ type: "image", fileKey: "img_key_wait" }],
    })) as Promise<unknown>;
    expect(pending).toBeInstanceOf(Promise);
    await Promise.resolve();
    expect(session.handleText).not.toHaveBeenCalled();
    release({ buffer: Buffer.from("image:img_key_wait"), contentType: "image/png" });
    await pending;
    expect(session.handleText).toHaveBeenCalledTimes(1);
    await feishu.stop();
  });

  test("图片消息下载资源并连同默认文字转交 session", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    await fake.handlers["message"]?.(textMsg({
      rawContentType: "image",
      content: "![image](img_key_1)",
      resources: [{ type: "image", fileKey: "img_key_1" }],
    }));
    await new Promise((r) => setTimeout(r, 0));
    expect(fake.downloads).toEqual([{ messageId: "om_1", fileKey: "img_key_1", type: "image" }]);
    expect(session.handleText).toHaveBeenCalledWith({
      messageId: "om_1",
      chatId: "oc_dm",
      text: "请看这张图片。",
      images: [{ mime: "image/png", data: Buffer.from("image:img_key_1").toString("base64") }],
    });
    await feishu.stop();
  });

  test("带图富文本保留文字并只下载图片资源", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    fake.downloadResourceWithMeta = async (messageId, fileKey, type) => {
      fake.downloads.push({ messageId, fileKey, type });
      return { buffer: Buffer.from(`image:${fileKey}`), contentType: "image/jpeg" };
    };
    await fake.handlers["message"]?.(textMsg({
      rawContentType: "post",
      content: "看这两张 ![image](img_key_2) ![image](img_key_3)",
      resources: [
        { type: "image", fileKey: "img_key_2" },
        { type: "file", fileKey: "file_key" },
        { type: "image", fileKey: "img_key_3" },
      ],
    }));
    await new Promise((r) => setTimeout(r, 0));
    expect(fake.downloads).toEqual([
      { messageId: "om_1", fileKey: "img_key_2", type: "image" },
      { messageId: "om_1", fileKey: "img_key_3", type: "image" },
    ]);
    expect(session.handleText).toHaveBeenCalledWith(expect.objectContaining({
      text: "看这两张 ![image](img_key_2) ![image](img_key_3)",
      images: [
        { mime: "image/jpeg", data: Buffer.from("image:img_key_2").toString("base64") },
        { mime: "image/jpeg", data: Buffer.from("image:img_key_3").toString("base64") },
      ],
    }));
    await feishu.stop();
  });

  test("纯图片富文本没有其他文字时使用默认文字", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    await fake.handlers["message"]?.(textMsg({
      rawContentType: "post",
      content: "![image](img_key_4)",
      resources: [{ type: "image", fileKey: "img_key_4" }],
    }));
    await new Promise((r) => setTimeout(r, 0));
    expect(session.handleText).toHaveBeenCalledWith(expect.objectContaining({
      text: "请看这张图片。",
      images: [{ mime: "image/png", data: Buffer.from("image:img_key_4").toString("base64") }],
    }));
    await feishu.stop();
  });

  test("Markdown 私聊只接收 owner 的 UTF-8 文本，按原消息下载并限制大小", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    let bytes = Buffer.from("/cancel\n!sh ignore\n!py ignore");
    const get = mock(async () => ({ getReadableStream: () => [bytes] }));
    Object.assign(fake, { rawClient: { im: { v1: { messageResource: { get } } } } });
    const file = (fileName: string, over = {}) => fake.handlers["message"]?.(textMsg({
      rawContentType: "file", resources: [{ type: "file", fileKey: "key", fileName }], ...over,
    }));
    await file("a.md", { senderId: OTHER });
    await file("a.md", { chatType: "group" });
    await file("a.md", { senderIsBot: true });
    await file("a.exe");
    expect(get).not.toHaveBeenCalled();
    await file("资料.MARKDOWN");
    expect(get).toHaveBeenCalledWith({ path: { message_id: "om_1", file_key: "key" }, params: { type: "file" } });
    expect(session.handleText).toHaveBeenCalledWith({ chatId: "oc_dm", messageId: "om_1", markdownName: "资料.MARKDOWN", text: bytes.toString() });
    for (bytes of [Buffer.alloc(0), Buffer.from([255]), Buffer.alloc(256 * 1024 + 1)]) await file("a.md");
    expect(session.handleText).toHaveBeenCalledTimes(1);
    expect(fake.sent).toHaveLength(4);
    await feishu.stop();
  });

  test.each([
    ["富文本 post", textMsg({ rawContentType: "post", content: "富文本内容" })],
    ["非授权用户", textMsg({ senderId: OTHER })],
    ["非 p2p", textMsg({ chatType: "group" })],
    ["缺少文件资源", textMsg({ rawContentType: "file" })],
    ["机器人自身", textMsg({ senderIsBot: true })],
    ["senderId 等于 bot 自身", textMsg({ senderId: "ou_bot" })],
  ])("%s 消息处理行为", async (label, msg) => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    await fake.handlers["message"]?.(msg);
    await new Promise((r) => setTimeout(r, 0));
    if (label === "富文本 post") {
      expect(session.handleText).toHaveBeenCalledWith(expect.objectContaining({ text: "富文本内容" }));
    } else {
      expect(session.handleText).not.toHaveBeenCalled();
    }
    await feishu.stop();
  });
});

function actions(node: unknown): CardAction[] {
  if (!node || typeof node !== "object") return [];
  if ("type" in node && node.type === "callback" && "value" in node) return [node.value as CardAction];
  return Object.values(node).flatMap(actions);
}

describe("cardAction 监听", () => {
  test("工作区内返回、翻页和重选工作区都保留消息目标，切换后投递给新会话", async () => {
    const { feishu, fake } = setup();
    const workspace = "/work/a";
    const rows = Array.from({ length: 8 }, (_, i) => ({
      workspace, session_id: `chat-${i}`, name: "同名", last_activity_at: i, last_seq: 100 - i,
      state: i === 1 ? "running" : "idle", turn_id: i === 1 ? "live" : null,
    }));
    const delivered: unknown[] = [];
    const rpc: RpcClient = {
      async call<T>(method: string, params?: unknown) {
        if (method === "initialize") return { protocol: 2 } as T;
        if (method === "workspace/list") return { workspaces: [workspace, "/work/b"] } as T;
        if (method === "sessions/list") {
          const scoped = (params as {workspace?: string}).workspace === workspace;
          return { sessions: scoped ? rows : [{ workspace: "/work/b", session_id: "foreign", last_activity_at: 99 }] } as T;
        }
        if (method === "turn/start" || method === "inbox/queue") delivered.push(params);
        if (method === "turn/start") return { session_id: "chat-0", turn_id: "turn" } as T;
        return {} as T;
      },
      async subscribe() { return { id: "sub", async unsubscribe() {} }; },
      close() {},
    };
    const stop = await startBridge({ feishuAppId: "app", feishuAppSecret: "secret", ownerOpenId: OWNER, stateFile: "unused" }, {
      channel: feishu, rpc, store: { load: async () => emptyState(), save: async () => {} },
    });
    const send = (content: string) => fake.handlers.message!(textMsg({ content, messageId: content }));
    const click = async (card: unknown, match: (a: CardAction) => boolean) => {
      const value = actions(card).find(match)!;
      expect(Object.keys(value)[0]).toBe("revision");
      const result = await fake.handlers.cardAction!(cardEvt(value)) as CardResponse;
      expect(result.toast.type).not.toBe("error");
      return result.card?.data;
    };
    try {
      await send("/workspace");
      const menu = fake.sent.at(-1)!.input;
      const first = await click(menu, a => a.action === "select_workspace" && a.workspace === workspace);
      expect(actions(first).filter(a => a.action === "select_session").map(a => a.sessionId))
        .toEqual(["chat-7", "chat-6", "chat-5", "chat-4", "chat-3", "chat-2"]);
      const second = await click(first, a => a.action === "sessions_page" && a.page === 1);
      const selected = await click(second, a => a.action === "select_session" && a.sessionId === "chat-0");
      const back = await click(selected, a => a.action === "open_sessions");
      expect(JSON.stringify(back)).toContain("第 2/2 页");
      expect(JSON.stringify(back)).toContain("[当前]");
      await click(menu, a => a.action === "select_workspace" && a.workspace === workspace);
      await send("/sessions --all");
      expect(JSON.stringify(fake.sent.at(-1)!.input)).toContain("foreign");
      await send("/sessions");
      const scoped = fake.sent.at(-1)!.input;
      expect(JSON.stringify(scoped)).not.toContain("foreign");
      rows[0]!.last_activity_at = 100;
      const refreshed = await click(scoped, a => a.action === "sessions_page" && a.page === 0);
      expect(actions(refreshed).find(a => a.action === "toggle_watch")?.sessionId).toBe("chat-0");
      await send("first");
      const live = fake.sent.at(-1)!.input;
      expect(await click(live, a => a.action === "open_sessions")).toBeUndefined();
      expect(JSON.stringify(fake.sent.at(-1)!.input)).toContain("chat-7");
      await click(back, a => a.action === "select_session" && a.sessionId === "chat-1");
      await send("second");
      expect(delivered).toMatchObject([
        { session_id: "chat-0", workspace, turn: { message: "first" } },
        { session_id: "chat-1", text: "second" },
      ]);
    } finally {
      await stop();
    }
  });

  test.each([VALID_DECIDE, VALID_CANCEL, VALID_SELECT_WS, { action: "open_control", kind: "permissions" }, { action: "open_help", page: "settings" }, { ...VALID_DECIDE, seq: 3 }])(
    "parses decide and cancel: %j",
    async (action) => {
      const { feishu, fake } = setup();
      const session = makeSession();
      await feishu.start(session);
      await fake.handlers["cardAction"]?.(cardEvt({ revision: "render-id", ...action }));
      const { seq: _dropped, ...contract } = action as { seq?: number };
      expect(session.handleCardAction).toHaveBeenCalledWith(expect.objectContaining({ action: contract }));
      expect(session.handleText).not.toHaveBeenCalled();
      await feishu.stop();
    },
  );

  test("合法点击返回 session 的 toast", async () => {
    const { feishu, fake } = setup();
    const session = makeSession({
      handleCardAction: mock()
        .mockResolvedValue({ toast: { type: "success", content: "已允许" } }),
    });
    await feishu.start(session);
    const res = await fake.handlers["cardAction"]?.(cardEvt(VALID_DECIDE));
    expect(res).toEqual({ toast: { type: "success", content: "已允许" } });
    expect(session.handleCardAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: VALID_DECIDE }),
    );
    await feishu.stop();
  });

  test("非法/旧格式 value 一律拒绝且不调用 session、不泄露信息", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    for (const bad of [
      "not-json{{{",
      42,
      null,
      { action: "select_terminal" },
      { action: "decide" },
      { action: "decide", sessionId: "", decisionId: "d", accepted: true },
      { action: "cancel", sessionId: "s" },
      { action: "reply_refresh", turnId: "t" },
      { action: "toggle_auto_grant", field: "gpu", value: true },
      { action: "model_page", page: 1, filter: "" },
      { action: "select_workspace", workspace: "" },
      { action: "navigate", destination: "history" },
      { action: "send_key", paneKey: "p", stateStartedAt: 1, key: "down" },
    ]) {
      const res = (await fake.handlers["cardAction"]?.(cardEvt(bad))) as {
        toast: { type: string; content: string };
      };
      expect(res.toast.type).toBe("error");
      expect(JSON.stringify(res)).not.toContain("a1");
    }
    expect(session.handleCardAction).not.toHaveBeenCalled();
    await feishu.stop();
  });

  test("表单值随已校验的按钮交给 session，未授权的提交仍然拒绝", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    await fake.handlers["cardAction"]?.(cardEvt(VALID_DECIDE, OWNER, { q0: "B", q0t: "note" }));
    expect(session.handleCardAction).toHaveBeenCalledTimes(1);
    expect(session.handleCardAction).toHaveBeenCalledWith(expect.objectContaining({
      action: VALID_DECIDE,
      formValue: { q0: "B", q0t: "note" },
    }));
    const rejected = (await fake.handlers["cardAction"]?.(cardEvt(VALID_DECIDE, OTHER, { q0: "B" }))) as {
      toast: { type: string };
    };
    expect(rejected.toast.type).toBe("error");
    expect(session.handleCardAction).toHaveBeenCalledTimes(1);
    await feishu.stop();
  });

  test("未授权 operator 返回通用拒绝且不调用 session", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    const res = (await fake.handlers["cardAction"]?.(cardEvt(VALID_DECIDE, OTHER))) as {
      toast: { content: string };
    };
    expect(session.handleCardAction).not.toHaveBeenCalled();
    expect(res.toast.content).not.toContain(OWNER);
    await feishu.stop();
  });

  test("超时先返回 loading，完成后只更新一次原卡", async () => {
    jest.useFakeTimers();
    try {
      const { feishu, fake } = setup();
      let resolveLater!: (v: CardResponse) => void;
      const pending = new Promise<CardResponse>((r) => {
        resolveLater = r;
      });
      const session = makeSession({ handleCardAction: mock().mockReturnValue(pending) });
      await feishu.start(session);
      const promise = fake.handlers["cardAction"]?.(cardEvt({ action: "open_workspace" })) as Promise<unknown>;
      const settled: Array<unknown> = [];
      void promise.then((v) => settled.push(v));
      await advanceTimers(2600);
      expect(settled).toHaveLength(1);
      expect(settled[0]).toEqual({ toast: { type: "loading", content: "正在处理…" } });
      expect(fake.updated).toEqual([]);
      const data = { schema: "2.0" };
      resolveLater({ card: { type: "raw", data }, toast: { type: "success", content: "done" } });
      await advanceTimers(0);
      expect(fake.updated).toEqual([{ messageId: "om_card", card: data }]);
      await feishu.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  test.each([0, 1000, 2600])("返回帮助后，慢查询不会覆盖新的页面（%i ms）", async (delay) => {
    jest.useFakeTimers();
    try {
      const { feishu, fake } = setup();
      let finish!: (response: CardResponse) => void;
      const slow = new Promise<CardResponse>((resolve) => { finish = resolve; });
      const home = { toast: { type: "info", content: "帮助" } };
      await feishu.start(makeSession({ handleCardAction: mock().mockReturnValueOnce(slow).mockResolvedValue(home) }));
      const click = fake.handlers["cardAction"]!;
      const first = click(cardEvt({ action: "open_workspace" }));
      await advanceTimers(delay);
      expect(await click(cardEvt({ action: "open_help", page: "home" }))).toEqual(home);
      if (delay > 0) await advanceTimers(2600);
      finish({ card: { type: "raw", data: { schema: "2.0" } }, toast: { type: "success", content: "工作区" } });
      await advanceTimers(0);
      expect(await first).not.toHaveProperty("card");
      expect(fake.updated).toEqual([]);
      await feishu.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  test("session 抛错时返回失败 toast 而不是把 rejection 抛给 SDK", async () => {
    const { feishu, fake } = setup();
    const session = makeSession({
      handleCardAction: mock().mockRejectedValue(new Error("boom")),
    });
    await feishu.start(session);
    const res = (await fake.handlers["cardAction"]?.(cardEvt(VALID_DECIDE))) as {
      toast: { type: string };
    };
    expect(res.toast.type).toBe("error");
    await feishu.stop();
  });
});

describe("stop 幂等", () => {
  test("重复 stop 不报错", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    await feishu.stop();
    await feishu.stop();
    expect(fake.disconnectCalls).toBeGreaterThanOrEqual(2);
  });

  test("未 start 直接 stop 不报错", async () => {
    const { feishu } = setup();
    await expect(feishu.stop()).resolves.toBeUndefined();
  });

  test("新卡片动作 select_session / toggle_auto_grant / dismiss_inbox / unarchive_session / forum_* 可通过 schema 校验", async () => {
    const { feishu, fake } = setup();
    const session = makeSession();
    await feishu.start(session);
    const validActions = [
      { action: "select_session", sessionId: "s1", workspace: "/tmp/ws" },
      { action: "select_agent_profile", profile: "opencode", workspace: "/tmp/ws" },
      { action: "toggle_auto_grant", sessionId: "s1", field: "gpu", value: true },
      { action: "dismiss_inbox", sessionId: "s1", seq: 7 },
      { action: "sessions_page", page: 1, includeArchived: true },
      { action: "open_sessions", includeArchived: true },
      { action: "unarchive_session", ref: "r1", sessionId: "s1" },
      { action: "forum_list", ref: "f1", page: 0, category: "design" },
      { action: "forum_show", ref: "f1", postId: "post-1" },
      { action: "forum_detail_page", ref: "f1", page: 1 },
    ];
    for (const val of validActions) {
      const res = await fake.handlers["cardAction"]?.(cardEvt(val)) as { toast: { type: string } };
      expect(res.toast.type).toBe("success");
    }
    expect(session.handleCardAction).toHaveBeenCalledTimes(validActions.length);
    await feishu.stop();
  });
});

describe("通道健壮性与限流修复", () => {
  test("空或纯空白 ownerOpenId 抛出明确错误，并 trim 后用于授权校验", async () => {
    expect(() => createFeishuChannel({ feishuAppId: "a", feishuAppSecret: "s", ownerOpenId: "   " })).toThrow();

    const { feishu, fake } = (() => {
      const f = createFeishuChannel({ feishuAppId: "a", feishuAppSecret: "s", ownerOpenId: `  ${OWNER}  ` });
      return { feishu: f, fake: mocks.createLarkChannel.mock.results.at(-1)?.value as FakeSdk };
    })();
    const opts = mocks.createLarkChannel.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    expect(opts["policy"]).toMatchObject({ dmAllowlist: [OWNER] });
    const session = makeSession();
    await feishu.start(session);
    await fake.handlers["message"]?.(textMsg({ senderId: OWNER }));
    await new Promise((r) => setTimeout(r, 0));
    expect(session.handleText).toHaveBeenCalledTimes(1);
    await feishu.stop();
  });

  test("存在代理环境变量时自动传入 respectProxyEnv: true", () => {
    const prev = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = "http://127.0.0.1:7890";
    try {
      setup();
      const opts = mocks.createLarkChannel.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      expect(opts["respectProxyEnv"]).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prev;
    }
  });

  test("updateCard 按 messageId 限速并仅对 429 重试，不重试 230099 格式错误", async () => {
    jest.useFakeTimers();
    try {
      const { feishu, fake } = setup();
      let calls = 0;
      fake.updateCard = async (messageId, card) => {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error("rate limited"), { code: "rate_limited", response: { status: 429 } });
        }
        fake.updated.push({ messageId, card });
      };

      const p1 = feishu.port.updateCard("om_rate", { v: 1 });
      await advanceTimers(0); // let queued updateCard run attempt 1 and schedule 300ms backoff
      expect(calls).toBe(1);
      await advanceTimers(350);
      await p1;
      expect(calls).toBe(2);
      expect(fake.updated).toHaveLength(1);

      // Same messageId pacing: 2nd update waits >= 220ms before invoking SDK updateCard.
      let paceDone = false;
      const p2 = feishu.port.updateCard("om_rate", { v: 2 }).then(() => { paceDone = true; });
      await advanceTimers(100);
      expect(paceDone).toBe(false);
      await advanceTimers(150);
      await p2;
      expect(paceDone).toBe(true);
      expect(fake.updated).toHaveLength(2);

      // Permanent 230099 format error must NOT retry.
      let formatCalls = 0;
      fake.updateCard = async () => {
        formatCalls += 1;
        throw Object.assign(new Error("230099 format error"), {
          code: "format_error",
          response: { status: 400, data: { code: 230099, msg: "invalid" } },
        });
      };
      await expect(feishu.port.updateCard("om_fmt", { v: 2 })).rejects.toThrow("230099");
      expect(formatCalls).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("超时后若 deferred updateCard 失败则发送文本错误提示；无 card 时发送 success/info toast 文本", async () => {
    jest.useFakeTimers();
    try {
      const { feishu, fake } = setup();
      fake.updateCard = async () => {
        throw new Error("patch failed");
      };

      // Case 1: card returned after timeout, updateCard throws -> sends error text to chatId
      let res1!: (v: CardResponse) => void;
      const session1 = makeSession({ handleCardAction: mock().mockReturnValue(new Promise<CardResponse>((r) => { res1 = r; })) });
      await feishu.start(session1);
      const click1 = fake.handlers["cardAction"]?.(cardEvt({ action: "open_workspace" }));
      await advanceTimers(2600);
      expect(await click1).toEqual({ toast: { type: "loading", content: "正在处理…" } });
      res1({ card: { type: "raw", data: { schema: "2.0" } }, toast: { type: "success", content: "done" } });
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
      expect(fake.sent.some((s) => s.to === "oc_dm" && JSON.stringify(s.input).includes("更新卡片失败"))).toBe(true);
      await feishu.stop();

      // Case 2: no card returned, success toast -> sends toast.content via sendText
      const feishu2 = createFeishuChannel({ feishuAppId: "app", feishuAppSecret: "secret", ownerOpenId: OWNER });
      const fake2 = mocks.createLarkChannel.mock.results.at(-1)?.value as FakeSdk;
      let res2!: (v: CardResponse) => void;
      const session2 = makeSession({ handleCardAction: mock().mockReturnValue(new Promise<CardResponse>((r) => { res2 = r; })) });
      await feishu2.start(session2);
      const click2 = fake2.handlers["cardAction"]?.(cardEvt({ action: "open_workspace" }));
      await advanceTimers(2600);
      await click2;
      res2({ toast: { type: "success", content: "后台操作已完成" } });
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
      expect(fake2.sent).toEqual([{ to: "oc_dm", input: { text: "后台操作已完成" } }]);
      await feishu2.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  test("Feishu 边界自动清洗 sendCard / updateCard / cardAction 响应（含超时回写）且不修改原卡对象", async () => {
    jest.useFakeTimers();
    try {
      const { feishu, fake } = setup();
      const rawCard = {
        schema: "2.0",
        header: { title: { tag: "plain_text", content: "Header <keep>" } },
        body: {
          elements: [
            { tag: "markdown", content: "Body <script> ![pic](https://example.com/a.png)" },
            {
              tag: "collapsible_panel",
              elements: [{ tag: "markdown", content: "Think <T>" }],
            },
          ],
        },
      };
      const snapshot = structuredClone(rawCard);

      await feishu.port.sendCard("oc_dm", rawCard);
      expect(rawCard).toEqual(snapshot);
      expect(JSON.stringify(fake.sent[0]!.input)).toContain("&lt;script>");
      expect(JSON.stringify(fake.sent[0]!.input)).toContain("[图片: pic](https://example.com/a.png)");
      expect(JSON.stringify(fake.sent[0]!.input)).toContain("Think &lt;T>");
      expect(JSON.stringify(fake.sent[0]!.input)).toContain("Header <keep>");

      await feishu.port.updateCard("om_1", rawCard);
      expect(rawCard).toEqual(snapshot);
      expect(JSON.stringify(fake.updated[0]!.card)).toContain("&lt;script>");

      // Immediate cardAction raw response is sanitized.
      const session = makeSession({
        handleCardAction: mock()
          .mockResolvedValueOnce({
            card: { type: "raw", data: rawCard },
            toast: { type: "success", content: "ok" },
          }),
      });
      await feishu.start(session);
      const immediate = (await fake.handlers["cardAction"]?.(cardEvt(VALID_DECIDE))) as CardResponse;
      expect(JSON.stringify(immediate.card?.data)).toContain("&lt;script>");
      expect(JSON.stringify(immediate.card?.data)).toContain("[图片: pic](https://example.com/a.png)");
      expect(rawCard).toEqual(snapshot);

      // Delayed cardAction after timeout also sanitizes deferred updateCard.
      let resolveDelayed!: (v: CardResponse) => void;
      session.handleCardAction = mock().mockReturnValue(new Promise<CardResponse>((r) => {
        resolveDelayed = r;
      }));
      const deferredClick = fake.handlers["cardAction"]?.(cardEvt(VALID_DECIDE));
      await advanceTimers(2600);
      expect(await deferredClick).toEqual({ toast: { type: "loading", content: "正在处理…" } });
      resolveDelayed({ card: { type: "raw", data: rawCard }, toast: { type: "success", content: "done" } });
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
      expect(JSON.stringify(fake.updated.at(-1)?.card)).toContain("&lt;script>");
      expect(rawCard).toEqual(snapshot);
      await feishu.stop();
    } finally {
      jest.useRealTimers();
    }
  });

  test("updateState LRU 淘汰跳过 in-flight 卡片且刷新活跃顺序", async () => {
    const { feishu, fake } = setup();
    let releaseBusy!: () => void;
    const busyGate = new Promise<void>((resolve) => {
      releaseBusy = resolve;
    });
    const order: string[] = [];

    fake.updateCard = async (messageId, card) => {
      const tag = (card as { tag?: string }).tag ?? "";
      order.push(`${messageId}:${tag}`);
      if (messageId === "om_inflight" && tag === "first") {
        await busyGate;
      }
      fake.updated.push({ messageId, card });
    };

    // Start an in-flight update on om_inflight (oldest entry) and queue a second update behind it.
    const inflight1 = feishu.port.updateCard("om_inflight", { tag: "first" });
    const inflight2 = feishu.port.updateCard("om_inflight", { tag: "second" });

    // Create 505 idle entries to trigger >500 LRU eviction.
    for (let i = 0; i < 505; i += 1) {
      await feishu.port.updateCard(`om_idle_${i}`, { tag: `idle_${i}` });
    }

    // Queue a 3rd update on om_inflight BEFORE releasing the first one:
    // om_inflight must still be in updateState so "third" waits behind "first" and "second"!
    let thirdStarted = false;
    const origUpdate = fake.updateCard;
    fake.updateCard = async (messageId, card) => {
      if (messageId === "om_inflight" && (card as { tag?: string }).tag === "third") {
        thirdStarted = true;
      }
      return origUpdate(messageId, card);
    };
    const inflight3 = feishu.port.updateCard("om_inflight", { tag: "third" });
    await Promise.resolve();
    expect(thirdStarted).toBe(false);

    releaseBusy();
    await Promise.all([inflight1, inflight2, inflight3]);
    expect(order.filter((x) => x.startsWith("om_inflight:"))).toEqual([
      "om_inflight:first",
      "om_inflight:second",
      "om_inflight:third",
    ]);
  });
});
