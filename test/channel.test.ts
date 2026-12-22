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
import type { CardResponse, SessionController } from "../server/contracts.js";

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

  test.each([
    ["富文本 post", textMsg({ rawContentType: "post", content: "富文本内容" })],
    ["非授权用户", textMsg({ senderId: OTHER })],
    ["非 p2p", textMsg({ chatType: "group" })],
    ["非 text/post/image", textMsg({ rawContentType: "file" })],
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

describe("cardAction 监听", () => {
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
