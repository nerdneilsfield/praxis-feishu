import { Bot, GrammyError, type BotConfig, type Context } from "grammy";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { createCardBuilders } from "../server/cards.js";
import { emptyState, type ChannelAdapter, type SessionController, type Store, type TelegramBridgeConfig } from "../server/contracts.js";
import { logError } from "../server/log.js";
import type { RpcClient } from "../server/rpc.js";
import {
  createTelegramChannel,
  createTelegramProxyFetch,
  formatTelegramChatKey,
  parseTelegramChatKey,
  parseFormReply,
} from "../server/telegram-channel.js";
import { defaultTelegramStateFile, parseTelegramCliArgs, readTelegramConfig, startTelegramBridge, telegramCliUsage } from "../telegram.server.js";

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
  test("work forms keep defaults, allow clearing and support sparse multi-line changes", () => {
    const form={formName:"work",action:{action:"work_action" as const,ref:"k"},sessionId:"",fields:[{name:"body",label:"原文",kind:"text" as const,defaultValue:"original"}]};
    expect(parseFormReply(form,"-")).toEqual({body:"original"});
    expect(parseFormReply(form,"默认")).toEqual({body:"original"});
    form.fields.push({...form.fields[0]!,name:"comment"});
    expect(parseFormReply(form,"#2=/tmp/data\nmore")).toEqual({body:"original",comment:"/tmp/data\nmore"});
    expect(parseFormReply(form,"~\n-")).toEqual({body:"",comment:"original"});
    expect(parseFormReply(form,"1=1\n10=20")).toEqual({body:"1=1",comment:"10=20"});
    expect(parseFormReply(form,"#2=原文\n1=A\n10=20")).toEqual({body:"original",comment:"原文\n1=A\n10=20"});
    expect(()=>parseFormReply(form,"#5=bad")).toThrow();
  });

  test("custom Telegram root preserves proxy prefixes and is shared by Bot calls", () => {
    const {apiBase}=parseTelegramCliArgs(["--api-base","https://example.com/tg/"]);
    const {bot}=makeBotWithSpy();
    let root:string|undefined;
    createTelegramChannel({...baseConfig(),apiBase},{createBot:(_,opts)=>{root=opts.client?.apiRoot;return bot}});
    expect(root).toBe("https://example.com/tg");
    expect(()=>createTelegramChannel({...baseConfig(),apiBase:"https://example.com/?secret=x"},{bot})).toThrow(/api-base/);
  });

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

  test("optional workbench link preserves action buttons when Telegram rejects it", async () => {
    const webUrl = "https://desk.example.org/praxis/#/bots";
    const {bot,calls}=makeBotWithSpy({onCall(method,payload){
      if(["sendMessage","editMessageText"].includes(method)&&JSON.stringify(payload.reply_markup).includes(webUrl)){
        throw new Error("Bad Request: BUTTON_URL_INVALID");
      }
    }});
    const channel=createTelegramChannel(baseConfig({webUrl}),{bot,startPolling:false});
    await channel.start(makeSession());
    const cards=createCardBuilders();
    const msg=await channel.port.sendCard(OWNER_ID,cards.help("home",{pending:0}));
    await channel.port.updateCard(msg,cards.help("sessions",{pending:0}));
    for(const method of ["sendMessage","editMessageText"]){
      const attempts=calls.filter(c=>c.method===method).map(c=>JSON.stringify(c.payload.reply_markup));
      expect(attempts).toHaveLength(2);
      expect(attempts[0]).toContain(webUrl);
      expect(attempts[1]).not.toContain(webUrl);
      expect(attempts[1]).toContain("callback_data");
    }
  });

  test("topic keyboard returns to the bound workspace and switches the next message target", async () => {
    const { bot, calls } = makeBotWithSpy();
    const config = baseConfig({ topicsChatId: TOPICS_CHAT_ID });
    const channel = createTelegramChannel(config, { bot, startPolling: false });
    const topic = { chatId: Number(TOPICS_CHAT_ID), chatType: "supergroup" as const, threadId: 17 };
    const state = emptyState();
    const delivered: unknown[] = [];
    const rpc: RpcClient = {
      async call<T>(method: string, params?: unknown) {
        if (method === "initialize") return { protocol: 2 } as T;
        if (method === "workspace/list") return { workspaces: ["/a", "/b"] } as T;
        if (method === "sessions/list") {
          const { workspace } = params as { workspace?: string };
          const names = workspace === "/a" ? ["alpha", "beta"] : ["wrong"];
          return { sessions: names.map(name => ({ name, workspace, session_id: name,
            ...(name === "alpha" ? { state: "running", turn_id: "original" } : { state: "idle" }),
          })) } as T;
        }
        if (method === "inbox/steer") delivered.push(params);
        if (method === "turn/start") {
          delivered.push(params);
          return { session_id: "beta", turn_id: "t" } as T;
        }
        return {} as T;
      },
      async subscribe() { return { id: "sub", async unsubscribe() {} }; },
      close() {},
    };
    const stop = await startTelegramBridge(config, {
      channel, rpc, store: { load: async () => structuredClone(state), save: async next => { Object.assign(state, next); } },
    });
    const send = (text: string) => bot.handleUpdate(privateTextUpdate(text, Number(OWNER_ID), topic) as never);
    const click = async (label: string) => {
      const last = calls.filter(c => c.method === "editMessageText" || c.method === "sendMessage").at(-1)!;
      const kb = last.payload.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] };
      const token = kb.inline_keyboard.flat().find(b => b.text === label)!.callback_data;
      expect(Buffer.byteLength(token)).toBeLessThanOrEqual(64);
      await bot.handleUpdate(callbackUpdate(token, 101, Number(OWNER_ID), topic) as never);
      return token;
    };
    try {
      await send("/workspace");
      await click("1 · a");
      const old = await click("切换到 1 · alpha");
      await click("当前工作区会话");
      expect(state.sessions[`${TOPICS_CHAT_ID}#17`]?.session_id).toBe("alpha");
      await click("切换到 2 · beta");
      await bot.handleUpdate(callbackUpdate(old, 101, Number(OWNER_ID), topic) as never);
      expect(calls.at(-1)?.payload.text).toContain("过期");
      await bot.handleUpdate(privateTextUpdate("add tests", Number(OWNER_ID), { ...topic, replyToMessageId: 102 }) as never);
      await send("hello");
      expect(delivered).toMatchObject([
        { session_id: "alpha", turn_id: "original", text: "add tests" },
        { workspace: "/a", session_id: "beta", origin: { channel: "telegram", user: OWNER_ID } },
      ]);
    } finally {
      await stop();
    }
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

    // General topic (message_thread_id === 1) normalizes to bare chatId without threadId
    expect(parseTelegramChatKey(`${TOPICS_CHAT_ID}#1`)).toEqual({ chatId: TOPICS_CHAT_ID });
    expect(formatTelegramChatKey(TOPICS_CHAT_ID, 1)).toBe(TOPICS_CHAT_ID);
    await bot.handleUpdate(
      privateTextUpdate("hello general", Number(OWNER_ID), {
        chatType: "supergroup",
        chatId: Number(TOPICS_CHAT_ID),
        threadId: 1,
      }) as never,
    );
    expect(session.handleText).toHaveBeenLastCalledWith(expect.objectContaining({
      chatId: TOPICS_CHAT_ID,
      text: "hello general",
    }));
    await channel.port.sendText(TOPICS_CHAT_ID, "reply in general");
    const sentGeneral = calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === TOPICS_CHAT_ID).at(-1);
    expect(sentGeneral?.payload.message_thread_id).toBeUndefined();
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

    // /start and /start@bot with optional payload rewrite to /help
    await bot.handleUpdate(privateTextUpdate("/start") as never);
    await bot.handleUpdate(privateTextUpdate("/start@PraxisTestBot ref_123") as never);
    expect(session.handleText).toHaveBeenNthCalledWith(4, expect.objectContaining({ text: "/help" }));
    expect(session.handleText).toHaveBeenNthCalledWith(5, expect.objectContaining({ text: "/help" }));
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

  test("sends .md attachment on long finished reply, reacts 👍/👎, and ignores 'message is not modified'", async () => {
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
    expect(JSON.stringify(reactDone?.payload.reaction)).toContain("👍");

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

    // Failed turn reacts 👎 without sending attachment
    await channel.port.onTurnLifecycle?.({
      phase: "failed",
      chatId: OWNER_ID,
      sessionId: "s1",
      turnId: "turn-fail1234",
      messageId: `${OWNER_ID}:102`,
      text: "boom",
    });
    const reactFail = calls.filter((c) => c.method === "setMessageReaction").at(-1);
    expect(JSON.stringify(reactFail?.payload.reaction)).toContain("👎");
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
    const channel = createTelegramChannel(baseConfig({apiBase:"https://example.org/tg/"}), {
      bot,
      startPolling: false,
      downloadFile: async (url) => {
        expect(url).toBe(`https://example.org/tg/file/bot${BOT_TOKEN}/photos/pic.png`);
        return Buffer.from("fake-png-bytes");
      },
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

  test("handles single-field select form key, form guard for /command & captionless photo, and captionless photo steer", async () => {
    const { bot } = makeBotWithSpy();
    const cards = createCardBuilders();
    const session = makeSession();
    const channel = createTelegramChannel(baseConfig(), {
      bot,
      startPolling: false,
      downloadFile: async () => Buffer.from("fake-png-bytes"),
    });
    await channel.start(session);

    // 1. Single structured select field (q0f0, no altTextName) stores reply under field.name
    const structuredCard = cards.decision({
      sessionId: "sess-struct",
      decisionId: "dec-struct",
      kind: "question",
      summary: "",
      paths: [],
      diff: "",
      questions: [
        {
          question: "Pick env",
          multi: false,
          fields: [
            { name: "env", label: "Env", type: "select", options: [{ label: "Dev", value: "dev" }] },
          ],
        },
      ],
    });
    const structMsg = await channel.port.sendCard(OWNER_ID, structuredCard);
    const rawStructId = Number(structMsg.split(":").at(-1));

    // Slash command reply to pending form is NOT hijacked as a form answer
    await bot.handleUpdate(privateTextUpdate("/cancel", Number(OWNER_ID), { replyToMessageId: rawStructId }) as never);
    expect(session.handleText).toHaveBeenLastCalledWith(expect.objectContaining({ text: "/cancel" }));
    expect(session.handleCardAction).not.toHaveBeenCalled();

    // Captionless photo reply to pending form is NOT hijacked as an empty form answer
    await bot.handleUpdate({
      update_id: updateSeq++,
      message: {
        message_id: updateSeq++,
        date: 1700000000,
        chat: { id: Number(OWNER_ID), type: "private" },
        from: { id: Number(OWNER_ID), is_bot: false, first_name: "Owner" },
        reply_to_message: {
          message_id: rawStructId,
          date: 1700000000,
          chat: { id: Number(OWNER_ID), type: "private" },
          from: { id: 999, is_bot: true, first_name: "PraxisBot" },
          text: "form",
        },
        photo: [{ file_id: "f_form", file_unique_id: "u_form", width: 10, height: 10, file_size: 10 }],
      },
    } as never);
    expect(session.handleText).toHaveBeenLastCalledWith(expect.objectContaining({
      text: "请看这张图片。",
      images: [expect.any(Object)],
    }));
    expect(session.handleCardAction).not.toHaveBeenCalled();

    // Free-text reply to q0f0 stores under q0f0 (not q0f0t)
    await bot.handleUpdate(privateTextUpdate("staging", Number(OWNER_ID), { replyToMessageId: rawStructId }) as never);
    expect(session.handleCardAction).toHaveBeenLastCalledWith({
      messageId: structMsg,
      chatId: OWNER_ID,
      action: { action: "decide", sessionId: "sess-struct", decisionId: "dec-struct", accepted: true },
      formValue: { q0f0: "staging" },
    });

    // 2. Captionless photo reply to running card steers with IMAGE_ONLY_TEXT
    const runMsg = await channel.port.sendCard(OWNER_ID, cards.reply("working", "running", {
      sessionId: "s-run",
      turnId: "t-run",
      live: true,
    }));
    const rawRunId = Number(runMsg.split(":").at(-1));
    await channel.port.onTurnLifecycle?.({
      phase: "started",
      chatId: OWNER_ID,
      sessionId: "s-run",
      turnId: "t-run",
      messageId: runMsg,
    });
    await bot.handleUpdate({
      update_id: updateSeq++,
      message: {
        message_id: updateSeq++,
        date: 1700000000,
        chat: { id: Number(OWNER_ID), type: "private" },
        from: { id: Number(OWNER_ID), is_bot: false, first_name: "Owner" },
        reply_to_message: {
          message_id: rawRunId,
          date: 1700000000,
          chat: { id: Number(OWNER_ID), type: "private" },
          from: { id: 999, is_bot: true, first_name: "PraxisBot" },
          text: "running",
        },
        photo: [{ file_id: "f_steer", file_unique_id: "u_steer", width: 10, height: 10, file_size: 10 }],
      },
    } as never);
    expect(session.handleText).toHaveBeenLastCalledWith(expect.objectContaining({
      text: "/steer 请看这张图片。",
      images: [expect.any(Object)],
    }));
  });

  test("evicts prior message callback tokens on updateCard, truncates callback toast safely, and sanitizes sendFile name", async () => {
    const { bot, calls } = makeBotWithSpy();
    const cards = createCardBuilders();
    const longSurrogateToast = "A".repeat(199) + "😀";
    const session = makeSession({
      handleCardAction: mock().mockResolvedValue({ toast: { type: "success", content: longSurrogateToast } }),
    });
    const channel = createTelegramChannel(baseConfig(), { bot, startPolling: false });
    await channel.start(session);

    // Send menu card (msg1) and capture its button callback token
    const menuMsg = await channel.port.sendCard(OWNER_ID, cards.help("home", { pending: 0 }));
    const rawMenuId = Number(menuMsg.split(":").at(-1));
    const menuSend = calls.filter((c) => c.method === "sendMessage").at(-1)!;
    const menuBtn = (menuSend.payload.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
      .inline_keyboard.flat()[0]!.callback_data;

    // Send running card (msg2) and capture its initial button token, then updateCard msg2
    const runMsg = await channel.port.sendCard(OWNER_ID, cards.reply("tick 1", "running", {
      sessionId: "s1",
      turnId: "t1",
      live: true,
    }));
    const rawRunId = Number(runMsg.split(":").at(-1));
    const runSend = calls.filter((c) => c.method === "sendMessage").at(-1)!;
    const oldRunBtn = (runSend.payload.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
      .inline_keyboard.flat()[0]!.callback_data;

    await channel.port.updateCard(runMsg, cards.reply("tick 2", "running", {
      sessionId: "s1",
      turnId: "t1",
      live: true,
    }));

    // Old token for runMsg was replaced and is now expired
    await bot.handleUpdate(callbackUpdate(oldRunBtn, rawRunId) as never);
    expect(session.handleCardAction).not.toHaveBeenCalled();

    // Unrelated menuMsg button still works and toast truncation does not split surrogate pair
    await bot.handleUpdate(callbackUpdate(menuBtn, rawMenuId) as never);
    expect(session.handleCardAction).toHaveBeenCalledTimes(1);
    const toast = calls.filter((c) => c.method === "answerCallbackQuery").at(-1)?.payload.text as string;
    expect(toast.length).toBe(199);
    expect(toast.endsWith("A")).toBe(true);

    // sendFile strips CR/LF and control characters
    await channel.port.sendFile?.(OWNER_ID, "bad\r\nname\x00.txt", Buffer.from("hi"));
    const doc = calls.find((c) => c.method === "sendDocument");
    expect((doc?.payload.document as { filename?: string }).filename).toBe("badname.txt");
  });

  test("triggers onFatalError on 401/409 polling errors and configures Bun proxy fetch vs SocksProxyAgent", async () => {
    const { bot } = makeBotWithSpy();
    const fatalErr = new GrammyError(
      "Conflict",
      { ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" },
      "getUpdates",
      {},
    );
    bot.start = mock().mockRejectedValue(fatalErr);
    const onFatalError = mock();
    const channel = createTelegramChannel(baseConfig(), { bot, startPolling: true, onFatalError });
    await channel.start(makeSession());
    await new Promise((r) => setTimeout(r, 10));
    expect(onFatalError).toHaveBeenCalledWith(fatalErr);
    await channel.stop();

    // Proxy wiring check: HTTP(S) proxy uses client.fetch on Bun; SOCKS uses baseFetchConfig.agent
    const seenConfigs: Array<BotConfig<Context>> = [];
    createTelegramChannel(baseConfig({ proxyUrl: "http://127.0.0.1:7890" }), {
      startPolling: false,
      createBot: (token, cfg) => {
        seenConfigs.push(cfg);
        return new Bot(token, {
          ...cfg,
          botInfo: { id: 1, is_bot: true, first_name: "B", username: "B", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } as never,
        });
      },
    });
    expect(typeof seenConfigs[0]?.client?.fetch).toBe("function");
    expect((seenConfigs[0]?.client?.baseFetchConfig as Record<string, unknown> | undefined)?.agent).toBeUndefined();

    createTelegramChannel(baseConfig({ proxyUrl: "socks5://127.0.0.1:1080" }), {
      startPolling: false,
      createBot: (token, cfg) => {
        seenConfigs.push(cfg);
        return new Bot(token, {
          ...cfg,
          botInfo: { id: 1, is_bot: true, first_name: "B", username: "B", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false } as never,
        });
      },
    });
    expect(seenConfigs[1]?.client?.fetch).toBeUndefined();
    expect((seenConfigs[1]?.client?.baseFetchConfig as Record<string, unknown> | undefined)?.agent).toBeDefined();

    // createTelegramProxyFetch strips agent/compress and injects proxy
    const origFetch = globalThis.fetch;
    let capturedInit: Record<string, unknown> | undefined;
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      capturedInit = init as Record<string, unknown>;
      return new Response(JSON.stringify({ ok: true, result: true }));
    }) as typeof fetch;
    try {
      const proxyFetch = createTelegramProxyFetch("http://127.0.0.1:7890");
      await proxyFetch("https://api.telegram.org/botx/getMe", {
        method: "POST",
        agent: {},
        compress: true,
      } as RequestInit);
      expect(capturedInit?.proxy).toBe("http://127.0.0.1:7890");
      expect(capturedInit?.agent).toBeUndefined();
      expect(capturedInit?.compress).toBeUndefined();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("createTelegramProxyFetch bridges non-native AbortSignal polyfill cleanly on Bun (non-aborted and aborted)", async () => {
    // Non-native EventTarget signal (mimics npm abort-controller shim.node.js where !(signal instanceof AbortSignal)).
    class PolyfillAbortSignal extends EventTarget {
      aborted = false;
      reason: unknown = undefined;
    }
    class PolyfillAbortController {
      readonly signal = new PolyfillAbortSignal();
      abort(reason?: unknown): void {
        if (this.signal.aborted) return;
        this.signal.aborted = true;
        this.signal.reason = reason ?? new Error("Aborted");
        this.signal.dispatchEvent(new Event("abort"));
      }
    }

    // 1. Real Bun.serve HTTP proxy + real globalThis.fetch with non-native signal does NOT throw TypeError.
    const server = Bun.serve({
      port: 0,
      fetch() {
        return new Response(JSON.stringify({ ok: true, result: { id: 1 } }), {
          headers: { "content-type": "application/json" },
        });
      },
    });
    try {
      const proxyFetch = createTelegramProxyFetch(`http://127.0.0.1:${server.port}`);
      const extAc1 = new PolyfillAbortController();
      expect(extAc1.signal instanceof AbortSignal).toBe(false);
      // Confirm raw Bun Request rejects non-native signal while proxyFetch succeeds cleanly.
      expect(() => new Request("http://example.test/", { signal: extAc1.signal as unknown as AbortSignal })).toThrow();

      const res = await proxyFetch("http://example.test/bot/getMe", {
        method: "GET",
        signal: extAc1.signal as unknown as AbortSignal,
      });
      expect(res.ok).toBe(true);
      expect(await res.json()).toEqual({ ok: true, result: { id: 1 } });

      // 2. Pre-aborted external signal immediately aborts the bridged native signal.
      const extAc2 = new PolyfillAbortController();
      extAc2.abort("pre-aborted");
      await expect(
        proxyFetch("http://example.test/bot/getMe", {
          method: "GET",
          signal: extAc2.signal as unknown as AbortSignal,
        }),
      ).rejects.toThrow();

      // 3. Aborting external signal mid-flight aborts the bridged native signal and cleans up on rejection.
      const extAc3 = new PolyfillAbortController();
      const origFetch = globalThis.fetch;
      let bridgedSignal: AbortSignal | undefined;
      globalThis.fetch = ((_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        bridgedSignal = init?.signal as AbortSignal | undefined;
        return new Promise<Response>((_resolve, reject) => {
          bridgedSignal?.addEventListener("abort", () => reject(new Error("aborted-in-flight")), { once: true });
        });
      }) as typeof fetch;
      try {
        const pending = proxyFetch("http://example.test/bot/getMe", {
          method: "GET",
          signal: extAc3.signal as unknown as AbortSignal,
        });
        expect(bridgedSignal instanceof AbortSignal).toBe(true);
        expect(bridgedSignal?.aborted).toBe(false);
        extAc3.abort();
        expect(bridgedSignal?.aborted).toBe(true);
        await expect(pending).rejects.toThrow("aborted-in-flight");
      } finally {
        globalThis.fetch = origFetch;
      }
    } finally {
      server.stop(true);
    }
  });

  test("redacts telegramBotToken in photo download errors while preserving size-limit messages", async () => {
    const errorLog = spyOn(console, "error").mockImplementation(() => {});
    try {
      // 1. Raw network/URL error containing BOT_TOKEN falls back to clean message without leaking token.
      const { bot: bot1, calls: calls1 } = makeBotWithSpy();
      const ch1 = createTelegramChannel(baseConfig(), {
        bot: bot1,
        startPolling: false,
        downloadFile: async () => {
          throw new Error(`request to https://api.telegram.org/file/bot${BOT_TOKEN}/photos/pic.png failed: ECONNREFUSED`);
        },
      });
      await ch1.start(makeSession());
      await bot1.handleUpdate({
        update_id: updateSeq++,
        message: {
          message_id: updateSeq++,
          date: 1700000000,
          chat: { id: Number(OWNER_ID), type: "private" },
          from: { id: Number(OWNER_ID), is_bot: false, first_name: "Owner" },
          photo: [{ file_id: "f1", file_unique_id: "u1", width: 10, height: 10, file_size: 10 }],
        },
      } as never);
      const sent1 = calls1.filter((c) => c.method === "sendMessage").at(-1)?.payload.text as string;
      expect(sent1).toBe("图片下载失败，请检查网络或重试。");
      expect(sent1).not.toContain(BOT_TOKEN);

      // 2. Clean size-limit error message is preserved.
      const { bot: bot2, calls: calls2 } = makeBotWithSpy();
      const ch2 = createTelegramChannel(baseConfig(), {
        bot: bot2,
        startPolling: false,
        downloadFile: async () => {
          throw new Error("image exceeds 10485760 byte limit");
        },
      });
      await ch2.start(makeSession());
      await bot2.handleUpdate({
        update_id: updateSeq++,
        message: {
          message_id: updateSeq++,
          date: 1700000000,
          chat: { id: Number(OWNER_ID), type: "private" },
          from: { id: Number(OWNER_ID), is_bot: false, first_name: "Owner" },
          photo: [{ file_id: "f2", file_unique_id: "u2", width: 10, height: 10, file_size: 10 }],
        },
      } as never);
      const sent2 = calls2.filter((c) => c.method === "sendMessage").at(-1)?.payload.text as string;
      expect(sent2).toBe("图片大小超过 10 MiB 限制，请压缩后再发送。");
    } finally {
      errorLog.mockRestore();
    }
  });

  test("serializes concurrent updateCard calls per messageId so callback tokens are not overwritten out of order", async () => {
    const editOrder: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    const { bot, calls } = makeBotWithSpy({
      onCall: (method, payload) => {
        if (method === "editMessageText") {
          const text = String(payload.text ?? "");
          editOrder.push(text.includes("first") ? "first" : "second");
          if (text.includes("first")) {
            return firstGate.then(() => ({ ok: true, result: true })) as never;
          }
        }
        return undefined;
      },
    });
    const cards = createCardBuilders();
    const session = makeSession();
    const channel = createTelegramChannel(baseConfig(), { bot, startPolling: false });
    await channel.start(session);

    const msgId = await channel.port.sendCard(OWNER_ID, cards.reply("init", "running", {
      sessionId: "s1",
      turnId: "t1",
      live: true,
    }));
    const rawMsgId = Number(msgId.split(":").at(-1));

    const p1 = channel.port.updateCard(msgId, cards.reply("first", "running", {
      sessionId: "s1",
      turnId: "t1",
      live: true,
    }));
    const p2 = channel.port.updateCard(msgId, cards.reply("second", "running", {
      sessionId: "s1",
      turnId: "t2",
      live: true,
    }));

    // Even after a microtask tick, second update must wait for first to complete.
    await new Promise((r) => setTimeout(r, 10));
    expect(editOrder).toEqual(["first"]);

    releaseFirst();
    await Promise.all([p1, p2]);
    expect(editOrder).toEqual(["first", "second"]);

    const edits = calls.filter((c) => c.method === "editMessageText");
    const firstBtn = (edits[0]!.payload.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
      .inline_keyboard.flat()[0]!.callback_data;
    const secondBtn = (edits[1]!.payload.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> })
      .inline_keyboard.flat()[0]!.callback_data;

    // First update's token must be expired; second update's token must be active.
    await bot.handleUpdate(callbackUpdate(firstBtn, rawMsgId) as never);
    expect(session.handleCardAction).not.toHaveBeenCalled();

    await bot.handleUpdate(callbackUpdate(secondBtn, rawMsgId) as never);
    expect(session.handleCardAction).toHaveBeenCalledTimes(1);
    expect(session.handleCardAction).toHaveBeenCalledWith(expect.objectContaining({
      action: expect.objectContaining({ turnId: "t2" }),
    }));
  });

  test("startTelegramBridge calls session.startup() before channel.start() and rolls back on failure", async () => {
    const events: string[] = [];
    const rpcClose = mock(() => {
      events.push("rpc.close");
    });
    const makeRpc = (failInit = false): RpcClient => ({
      call: mock(async (method: string) => {
        events.push(`rpc.call:${method}`);
        if (method === "initialize" && failInit) {
          throw new Error("init failed");
        }
        return { protocol: 2, server_version: "0.0.0" } as never;
      }),
      subscribe: mock(async (method: string) => {
        events.push(`rpc.subscribe:${method}`);
        return {
          id: "sub-1",
          unsubscribe: mock(async () => {
            events.push("rpc.unsubscribe");
          }),
        };
      }),
      onDisconnect: mock(() => undefined),
      close: rpcClose,
    });
    const store: Store = {
      load: mock(async () => emptyState()),
      save: mock(async () => undefined),
    };

    // 1. Normal startup order: rpc initialize + events/watch BEFORE channel.start(), then shutdown closes all.
    const channel1: ChannelAdapter = {
      port: {
        sendText: mock().mockResolvedValue(undefined),
        sendCard: mock().mockResolvedValue("1:1"),
        updateCard: mock().mockResolvedValue(undefined),
      },
      start: mock(async () => {
        events.push("channel.start");
      }),
      stop: mock(async () => {
        events.push("channel.stop");
      }),
    };
    const stop = await startTelegramBridge(baseConfig(), {
      rpc: makeRpc(false),
      channel: channel1,
      store,
    });
    const watchIdx = events.indexOf("rpc.subscribe:events/watch");
    const startIdx = events.indexOf("channel.start");
    expect(watchIdx).toBeGreaterThan(-1);
    expect(startIdx).toBeGreaterThan(watchIdx);
    await stop();
    expect(events).toContain("channel.stop");
    expect(events).toContain("rpc.close");

    // 2. Rollback when session.startup() fails before channel.start().
    events.length = 0;
    const channel2: ChannelAdapter = {
      port: channel1.port,
      start: mock(async () => {
        events.push("channel.start");
      }),
      stop: mock(async () => {
        events.push("channel.stop");
      }),
    };
    await expect(
      startTelegramBridge(baseConfig(), { rpc: makeRpc(true), channel: channel2, store }),
    ).rejects.toThrow("init failed");
    expect(events).not.toContain("channel.start");
    expect(events).not.toContain("channel.stop");
    expect(events).toContain("rpc.close");

    // 3. Rollback when channel.start() fails after session.startup().
    events.length = 0;
    const channel3: ChannelAdapter = {
      port: channel1.port,
      start: mock(async () => {
        events.push("channel.start");
        throw new Error("telegram start failed");
      }),
      stop: mock(async () => {
        events.push("channel.stop");
      }),
    };
    await expect(
      startTelegramBridge(baseConfig(), { rpc: makeRpc(false), channel: channel3, store }),
    ).rejects.toThrow("telegram start failed");
    expect(events).toContain("channel.stop");
    expect(events).toContain("rpc.unsubscribe");
    expect(events).toContain("rpc.close");
  });
});
