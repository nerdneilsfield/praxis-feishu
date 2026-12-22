import { Bot, type BotConfig, type Context } from "grammy";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createCardBuilders } from "../server/cards.js";
import type { SessionController, TelegramBridgeConfig } from "../server/contracts.js";
import { logError } from "../server/log.js";
import {
  createTelegramChannel,
  formatTelegramChatKey,
} from "../server/telegram-channel.js";
import { defaultTelegramStateFile, readTelegramConfig, telegramCliUsage } from "../telegram.server.js";

const OWNER_ID = "10001";
const OTHER_ID = "20002";
const TOPICS_CHAT_ID = "-100999888";
const BOT_TOKEN = "123456:SECRET_TEST_TOKEN";

interface ApiCall {
  method: string;
  payload: Record<string, unknown>;
}

function makeBotWithSpy(overrides?: {
  onCall?: (method: string, payload: Record<string, unknown>) => unknown;
}) {
  const calls: ApiCall[] = [];
  let nextMsgId = 100;
  const bot = new Bot(BOT_TOKEN, {
    botInfo: {
      id: 999,
      is_bot: true,
      first_name: "PraxisBot",
      username: "PraxisTestBot",
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
    } as unknown as NonNullable<BotConfig<Context>["botInfo"]>,
  });

  bot.api.config.use(async (_prev, method, payload) => {
    const rec = payload as Record<string, unknown>;
    calls.push({ method, payload: rec });
    if (overrides?.onCall) {
      const custom = overrides.onCall(method, rec);
      if (custom !== undefined) return custom as never;
    }
    if (method === "sendMessage" || method === "sendDocument") {
      nextMsgId += 1;
      return {
        ok: true,
        result: {
          message_id: nextMsgId,
          date: 1700000000,
          chat: { id: Number(rec.chat_id ?? OWNER_ID), type: "private" },
          text: String(rec.text ?? ""),
        },
      } as never;
    }
    if (method === "getFile") {
      return {
        ok: true,
        result: { file_id: String(rec.file_id), file_unique_id: "u1", file_size: 128, file_path: "photos/pic.png" },
      } as never;
    }
    return { ok: true, result: true } as never;
  });

  return { bot, calls };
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

let updateSeq = 1;
function privateTextUpdate(text: string, fromId = Number(OWNER_ID), opts?: {
  isBot?: boolean;
  replyToMessageId?: number;
  chatType?: "private" | "group" | "supergroup";
  chatId?: number;
  threadId?: number;
}) {
  const msgId = updateSeq++;
  const chatId = opts?.chatId ?? fromId;
  const chatType = opts?.chatType ?? "private";
  return {
    update_id: updateSeq++,
    message: {
      message_id: msgId,
      date: 1700000000,
      chat: { id: chatId, type: chatType },
      from: { id: fromId, is_bot: opts?.isBot ?? false, first_name: "User" },
      text,
      ...(opts?.threadId !== undefined ? { message_thread_id: opts.threadId, is_topic_message: true } : {}),
      ...(opts?.replyToMessageId !== undefined
        ? {
          reply_to_message: {
            message_id: opts.replyToMessageId,
            date: 1700000000,
            chat: { id: chatId, type: chatType },
            from: { id: 999, is_bot: true, first_name: "PraxisBot" },
            text: "prev",
          },
        }
        : {}),
    },
  };
}

function callbackUpdate(data: string, messageId: number, fromId = Number(OWNER_ID), opts?: {
  chatId?: number;
  chatType?: "private" | "supergroup";
  threadId?: number;
}) {
  const chatId = opts?.chatId ?? fromId;
  const chatType = opts?.chatType ?? "private";
  return {
    update_id: updateSeq++,
    callback_query: {
      id: `cb_${updateSeq++}`,
      from: { id: fromId, is_bot: false, first_name: "User" },
      chat_instance: "ci",
      data,
      message: {
        message_id: messageId,
        date: 1700000000,
        chat: { id: chatId, type: chatType },
        from: { id: 999, is_bot: true, first_name: "PraxisBot" },
        text: "card",
        ...(opts?.threadId !== undefined ? { message_thread_id: opts.threadId } : {}),
      },
    },
  };
}

function baseConfig(over: Partial<TelegramBridgeConfig> = {}): TelegramBridgeConfig {
  return {
    telegramBotToken: BOT_TOKEN,
    ownerUserId: OWNER_ID,
    proxyUrl: "",
    stateFile: "/tmp/tg-state.json",
    ...over,
  };
}

const savedEnv = new Map<string, string | undefined>();

function stubEnv(key: string, value: string): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  process.env[key] = value;
}

function restoreEnv(): void {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
}

afterEach(() => {
  restoreEnv();
});

describe("telegram config & security validation", () => {
  test("readTelegramConfig validates required env, numeric IDs, apiBase, proxy fallback, and stateFile", () => {
    for (const k of [
      "PRAXIS_TELEGRAM_BOT_TOKEN",
      "PRAXIS_TELEGRAM_OWNER_ID",
      "PRAXIS_TELEGRAM_TOPICS_CHAT_ID",
      "PRAXIS_TELEGRAM_API_BASE",
      "PRAXIS_TELEGRAM_PROXY",
      "HTTPS_PROXY",
      "https_proxy",
      "HTTP_PROXY",
      "http_proxy",
      "ALL_PROXY",
      "all_proxy",
    ]) {
      stubEnv(k, "");
    }
    expect(() => readTelegramConfig(process.env)).toThrow(/PRAXIS_TELEGRAM_BOT_TOKEN/);
    stubEnv("PRAXIS_TELEGRAM_BOT_TOKEN", BOT_TOKEN);
    stubEnv("PRAXIS_TELEGRAM_OWNER_ID", "ou_invalid");
    expect(() => readTelegramConfig(process.env)).toThrow(/numeric/);
    stubEnv("PRAXIS_TELEGRAM_OWNER_ID", OWNER_ID);
    stubEnv("PRAXIS_TELEGRAM_TOPICS_CHAT_ID", "bad");
    expect(() => readTelegramConfig(process.env)).toThrow(/topicsChatId|PRAXIS_TELEGRAM_TOPICS_CHAT_ID/);

    stubEnv("PRAXIS_TELEGRAM_TOPICS_CHAT_ID", TOPICS_CHAT_ID);
    stubEnv("PRAXIS_TELEGRAM_API_BASE", "https://tg-proxy.example.com///");
    stubEnv("HTTPS_PROXY", "http://127.0.0.1:7890");
    const cfg = readTelegramConfig(process.env);
    expect(cfg.apiBase).toBe("https://tg-proxy.example.com");
    expect(cfg.proxyUrl).toBe("http://127.0.0.1:7890");
    expect(cfg.topicsChatId).toBe(TOPICS_CHAT_ID);
    expect(cfg.stateFile).toBe(defaultTelegramStateFile());
    expect(telegramCliUsage()).toContain("PRAXIS_TELEGRAM_TOPICS_CHAT_ID");
  });

  test("rejects non-owner, bot senders, non-private groups, and unauthorized callbacks", async () => {
    const { bot, calls } = makeBotWithSpy();
    const session = makeSession();
    const channel = createTelegramChannel(baseConfig(), { bot, startPolling: false });
    await channel.start(session);

    await bot.handleUpdate(privateTextUpdate("hi", Number(OTHER_ID)) as never);
    await bot.handleUpdate(privateTextUpdate("hi", Number(OWNER_ID), { isBot: true }) as never);
    await bot.handleUpdate(
      privateTextUpdate("hi", Number(OWNER_ID), { chatType: "group", chatId: -55555 }) as never,
    );
    expect(session.handleText).not.toHaveBeenCalled();

    await bot.handleUpdate(callbackUpdate("c:1", 101, Number(OTHER_ID)) as never);
    expect(calls.some((c) => c.method === "answerCallbackQuery" && c.payload.text === "Unauthorized")).toBe(true);
    expect(session.handleCardAction).not.toHaveBeenCalled();
  });

  test("supports optional Topics mode (chatId#threadId) for owner and rejects non-owner in Topics chat", async () => {
    const { bot, calls } = makeBotWithSpy();
    const session = makeSession();
    const channel = createTelegramChannel(
      baseConfig({ topicsChatId: TOPICS_CHAT_ID }),
      { bot, startPolling: false },
    );
    await channel.start(session);

    // Owner message in Topic 42
    await bot.handleUpdate(
      privateTextUpdate("hello topic", Number(OWNER_ID), {
        chatType: "supergroup",
        chatId: Number(TOPICS_CHAT_ID),
        threadId: 42,
      }) as never,
    );
    expect(session.handleText).toHaveBeenCalledWith(expect.objectContaining({
      chatId: formatTelegramChatKey(TOPICS_CHAT_ID, 42),
      text: "hello topic",
    }));

    // Non-owner in the same Topics chat is rejected
    await bot.handleUpdate(
      privateTextUpdate("intruder", Number(OTHER_ID), {
        chatType: "supergroup",
        chatId: Number(TOPICS_CHAT_ID),
        threadId: 42,
      }) as never,
    );
    expect(session.handleText).toHaveBeenCalledTimes(1);

    // Sending text back to Topic chatKey includes message_thread_id
    await channel.port.sendText(formatTelegramChatKey(TOPICS_CHAT_ID, 42), "reply in topic");
    const sent = calls.find((c) => c.method === "sendMessage" && c.payload.chat_id === TOPICS_CHAT_ID);
    expect(sent?.payload.message_thread_id).toBe(42);
  });
});

describe("telegram native UX, callbacks, images, and redaction", () => {
  test("strips @bot from slash commands while preserving // literal commands", async () => {
    const { bot } = makeBotWithSpy();
    const session = makeSession();
    const channel = createTelegramChannel(baseConfig(), { bot, startPolling: false });
    await channel.start(session);

    await bot.handleUpdate(privateTextUpdate("/status@PraxisTestBot") as never);
    await bot.handleUpdate(privateTextUpdate("/model@PraxisTestBot gpt-5") as never);
    await bot.handleUpdate(privateTextUpdate("//path@PraxisTestBot") as never);

    expect(session.handleText).toHaveBeenNthCalledWith(1, expect.objectContaining({ text: "/status" }));
    expect(session.handleText).toHaveBeenNthCalledWith(2, expect.objectContaining({ text: "/model gpt-5" }));
    expect(session.handleText).toHaveBeenNthCalledWith(3, expect.objectContaining({ text: "//path@PraxisTestBot" }));
  });

  test("reply-to-running-turn auto-routes as /steer with lightning reaction unless starting with /", async () => {
    const { bot, calls } = makeBotWithSpy();
    const session = makeSession();
    const channel = createTelegramChannel(baseConfig(), { bot, startPolling: false });
    await channel.start(session);

    const cardMsgId = await channel.port.sendCard(OWNER_ID, createCardBuilders().reply("working", "running", {
      sessionId: "s1",
      turnId: "t1",
      live: true,
    }));
    const rawMsgId = Number(cardMsgId.split(":").at(-1));
    await channel.port.onTurnLifecycle?.({
      phase: "started",
      chatId: OWNER_ID,
      sessionId: "s1",
      turnId: "t1",
      messageId: cardMsgId,
    });

    await bot.handleUpdate(
      privateTextUpdate("focus on tests", Number(OWNER_ID), { replyToMessageId: rawMsgId }) as never,
    );
    expect(session.handleText).toHaveBeenLastCalledWith(expect.objectContaining({
      text: "/steer focus on tests",
    }));
    const steerReaction = calls.find((c) => c.method === "setMessageReaction");
    expect(JSON.stringify(steerReaction?.payload.reaction)).toContain("⚡");

    // Replying with a /command does NOT get rewritten to /steer
    await bot.handleUpdate(
      privateTextUpdate("/cancel", Number(OWNER_ID), { replyToMessageId: rawMsgId }) as never,
    );
    expect(session.handleText).toHaveBeenLastCalledWith(expect.objectContaining({ text: "/cancel" }));
  });

  test("reply-to-form and single-choice tg_form_pick submit decision/answer cleanly", async () => {
    const { bot, calls } = makeBotWithSpy();
    const cards = createCardBuilders();
    const session = makeSession();
    const channel = createTelegramChannel(baseConfig(), { bot, startPolling: false });
    await channel.start(session);

    // 1. Single-choice decision via inline button pick
    const q1Card = cards.decision({
      sessionId: "sess-1",
      decisionId: "dec-1",
      kind: "question",
      summary: "",
      paths: [],
      diff: "",
      questions: [{ question: "Choose", options: [{ label: "Alpha", value: "alpha" }, { label: "Beta", value: "beta" }], multi: false }],
    });
    const msg1 = await channel.port.sendCard(OWNER_ID, q1Card);
    const rawMsg1 = Number(msg1.split(":").at(-1));
    const send1 = calls.filter((c) => c.method === "sendMessage").at(-1)!;
    const kb1 = (send1.payload.reply_markup as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }).inline_keyboard;
    const betaData = kb1.flat().find((b) => b.text === "Beta")!.callback_data;

    await bot.handleUpdate(callbackUpdate(betaData, rawMsg1) as never);
    expect(session.handleCardAction).toHaveBeenCalledWith({
      messageId: msg1,
      chatId: OWNER_ID,
      action: { action: "decide", sessionId: "sess-1", decisionId: "dec-1", accepted: true },
      formValue: { q0: "beta" },
    });

    // 2. Multi-question reply-to-message form submission
    const q2Card = cards.decision({
      sessionId: "sess-2",
      decisionId: "dec-2",
      kind: "question",
      summary: "",
      paths: [],
      diff: "",
      questions: [
        { question: "Pick one", options: [{ label: "A", value: "a" }, { label: "B", value: "b" }], multi: false },
        { question: "Note", multi: false },
      ],
    });
    const msg2 = await channel.port.sendCard(OWNER_ID, q2Card);
    const rawMsg2 = Number(msg2.split(":").at(-1));
    await bot.handleUpdate(
      privateTextUpdate("2\ncustom note", Number(OWNER_ID), { replyToMessageId: rawMsg2 }) as never,
    );
    expect(session.handleCardAction).toHaveBeenLastCalledWith({
      messageId: msg2,
      chatId: OWNER_ID,
      action: { action: "decide", sessionId: "sess-2", decisionId: "dec-2", accepted: true },
      formValue: { q0: "b", q1t: "custom note" },
    });
  });

  test("sends .md attachment on long finished reply, reacts ✅/❌, and ignores 'message is not modified'", async () => {
    const { bot, calls } = makeBotWithSpy({
      onCall: (method) => {
        if (method === "editMessageText") {
          throw new Error("400: Bad Request: message is not modified");
        }
        if (method === "setMessageReaction") {
          throw new Error("400: Bad Request: REACTION_INVALID");
        }
        return undefined;
      },
    });
    const session = makeSession();
    const channel = createTelegramChannel(baseConfig(), { bot, startPolling: false });
    await channel.start(session);

    // updateCard swallows "message is not modified"
    await expect(channel.port.updateCard(`${OWNER_ID}:101`, createCardBuilders().settingsDone("ok"))).resolves.toBeUndefined();

    // Long done reply triggers .md upload and swallows reaction error
    const longText = "# Report\n" + "line\n".repeat(1000);
    await channel.port.onTurnLifecycle?.({
      phase: "done",
      chatId: OWNER_ID,
      sessionId: "s1",
      turnId: "turn-abcdef12",
      messageId: `${OWNER_ID}:101`,
      text: longText,
    });
    const docCall = calls.find((c) => c.method === "sendDocument");
    expect(docCall).toBeDefined();
    const reactDone = calls.find((c) => c.method === "setMessageReaction");
    expect(JSON.stringify(reactDone?.payload.reaction)).toContain("✅");

    // Skips duplicate .md upload when attachmentSent is already true
    const docCountBefore = calls.filter((c) => c.method === "sendDocument").length;
    await channel.port.onTurnLifecycle?.({
      phase: "done",
      chatId: OWNER_ID,
      sessionId: "s1",
      turnId: "turn-dedup12",
      messageId: `${OWNER_ID}:101`,
      text: longText,
      attachmentSent: true,
    });
    expect(calls.filter((c) => c.method === "sendDocument").length).toBe(docCountBefore);

    // Failed turn reacts ❌ without sending attachment
    await channel.port.onTurnLifecycle?.({
      phase: "failed",
      chatId: OWNER_ID,
      sessionId: "s1",
      turnId: "turn-fail1234",
      messageId: `${OWNER_ID}:102`,
      text: "boom",
    });
    const reactFail = calls.filter((c) => c.method === "setMessageReaction").at(-1);
    expect(JSON.stringify(reactFail?.payload.reaction)).toContain("❌");
  });

  test("falls back to plain text on Telegram entity parse error and handles photo download + expired callbacks", async () => {
    let editCalls = 0;
    const { bot, calls } = makeBotWithSpy({
      onCall: (method, payload) => {
        if (method === "sendMessage" && payload.parse_mode === "HTML" && String(payload.text).includes("bad-entities")) {
          throw new Error("400: Bad Request: can't parse entities");
        }
        if (method === "editMessageText") {
          editCalls += 1;
        }
        return undefined;
      },
    });
    const session = makeSession();
    const channel = createTelegramChannel(baseConfig(), {
      bot,
      startPolling: false,
      downloadFile: async () => Buffer.from("fake-png-bytes"),
    });
    await channel.start(session);

    await channel.port.sendText(OWNER_ID, "bad-entities");
    const plainFallback = calls.filter((c) => c.method === "sendMessage").at(-1);
    expect(plainFallback?.payload.parse_mode).toBeUndefined();
    expect(plainFallback?.payload.text).toBe("bad-entities");

    // Photo without caption defaults to 请看这张图片。
    await bot.handleUpdate({
      update_id: updateSeq++,
      message: {
        message_id: updateSeq++,
        date: 1700000000,
        chat: { id: Number(OWNER_ID), type: "private" },
        from: { id: Number(OWNER_ID), is_bot: false, first_name: "Owner" },
        photo: [{ file_id: "f_small", file_unique_id: "u1", width: 10, height: 10, file_size: 10 }, { file_id: "f_big", file_unique_id: "u2", width: 100, height: 100, file_size: 128 }],
      },
    } as never);
    expect(session.handleText).toHaveBeenLastCalledWith(expect.objectContaining({
      text: "请看这张图片。",
      images: [expect.objectContaining({ mime: "image/png", data: Buffer.from("fake-png-bytes").toString("base64") })],
    }));

    // Expired callback
    await bot.handleUpdate(callbackUpdate("c:99999", 101) as never);
    const expiredToast = calls.filter((c) => c.method === "answerCallbackQuery").at(-1);
    expect(expiredToast?.payload.text).toBe("按钮已过期，请重新打开菜单");
    expect(editCalls).toBe(0);
  });

  test("registers bot commands on start() and redacts bot token + /bot<token>/ in error logs", async () => {
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    const { bot, calls } = makeBotWithSpy();
    bot.start = mock().mockResolvedValue(undefined);
    const channel = createTelegramChannel(baseConfig(), { bot, startPolling: true });
    await channel.start(makeSession());
    expect(calls.some((c) => c.method === "setMyCommands")).toBe(true);
    await channel.stop();

    stubEnv("PRAXIS_TELEGRAM_BOT_TOKEN", BOT_TOKEN);
    logError("telegram.test.error", new Error(`failed calling https://api.telegram.org/bot${BOT_TOKEN}/sendMessage with ${BOT_TOKEN}`));
    const logged = errorLog.mock.calls.flat().join("\n");
    expect(logged).not.toContain(BOT_TOKEN);
    expect(logged).toContain("[redacted]");
    errorLog.mockRestore();
  });
});
