import type {
  CardAction,
  CardBuilders,
  CardResponse,
  FeishuPort,
  IncomingCardAction,
  IncomingText,
  PersistedState,
  SessionController,
  Store,
} from "./contracts.js";
import { logError } from "./log.js";
import { createTurnCards, type TurnCards } from "./live-replies.js";
import type { RpcClient, RpcSubscription } from "./rpc.js";
import { initializeRpc, RpcCallError } from "./rpc.js";
import type {
  DecisionAnswerParams,
  DecisionAnswerResult,
  InboxQueueParams,
  InboxQueueResult,
  InboxRedirectParams,
  InboxSteerParams,
  InboxSteerResult,
  Origin,
  SessionNotification,
  TurnCancelParams,
  TurnStartParams,
  TurnStartResult,
  WatchNotification,
} from "./rpc-types.js";

type WatchEvent = Extract<WatchNotification, { type: "event" }>;

export interface SessionDeps {
  ownerOpenId: string;
  workspace: string;
  store: Store;
  rpc: RpcClient;
  feishu: FeishuPort;
  cards: CardBuilders;
  version: string;
  modelBaseUrl?: string;
  modelConfig?: string;
  turns?: TurnCards;
}

interface DecisionCard {
  messageId: string;
}

export async function createSession(deps: SessionDeps): Promise<SessionController> {
  const origin: Origin = { channel: "feishu", user: deps.ownerOpenId };
  const turns = deps.turns ?? createTurnCards({ feishu: deps.feishu, cards: deps.cards });
  let state = await deps.store.load();
  const bySession = new Map<string, string>();
  for (const [chatId, sessionId] of Object.entries(state.sessions)) bySession.set(sessionId, chatId);

  const busy = new Map<string, string>();
  const decisions = new Map<string, DecisionCard>();
  const early = new Map<string, WatchEvent[]>();
  const followed = new Set<string>();
  const subs: Array<{ unsubscribe(): Promise<void> }> = [];
  let pendingStarts = 0;
  let started = false;
  let saving: Promise<void> = Promise.resolve();
  const chatChain = new Map<string, Promise<void>>();

  const persist = (): Promise<void> => {
    const snap: PersistedState = {
      version: 4,
      cursor: state.cursor,
      sessions: { ...state.sessions },
    };
    saving = saving.then(() => deps.store.save(snap), () => deps.store.save(snap));
    return saving;
  };

  const bind = (chatId: string, sessionId: string): void => {
    state.sessions[chatId] = sessionId;
    bySession.set(sessionId, chatId);
    void persist();
  };

  const modelFields = (): { base_url?: string; config?: string } => {
    const extra: { base_url?: string; config?: string } = {};
    if (deps.modelBaseUrl) extra.base_url = deps.modelBaseUrl;
    if (deps.modelConfig) extra.config = deps.modelConfig;
    return extra;
  };

  const follow = async (sessionId: string): Promise<void> => {
    if (followed.has(sessionId)) return;
    followed.add(sessionId);
    let live = false;
    let sub: RpcSubscription;
    try {
      sub = await deps.rpc.subscribe(
      "session/subscribe",
      { session_id: sessionId, after: 0, origin },
      (payload) => {
        const note = payload as SessionNotification;
        if (note.type === "state") {
          if (note.caught_up) live = true;
          return;
        }
        if (!live || note.type !== "delta" || !note.turn_id) return;
        turns.onDelta(note.turn_id, note.delta);
      },
    );
    } catch (err) {
      followed.delete(sessionId);
      throw err;
    }
    subs.push(sub);
  };

  const openTurn = async (chatId: string, sessionId: string, turnId: string): Promise<void> => {
    busy.set(sessionId, turnId);
    await follow(sessionId);
    if (!turns.isSealed(turnId)) {
      await turns.onStarted({ sessionId, turnId, chatId });
    }
  };

  const applyWatch = async (chatId: string, note: WatchEvent): Promise<void> => {
    const sessionId = note.session_id;
    if (note.kind === "turn_started") {
      await openTurn(chatId, sessionId, note.turn_id);
      return;
    }
    if (note.kind === "turn_finished" || note.kind === "turn_failed" || note.kind === "turn_cancelled") {
      if (busy.get(sessionId) === note.turn_id) busy.delete(sessionId);
      const ok = note.kind === "turn_finished";
      const text = ok ? payloadString(note.payload, "text") : payloadString(note.payload, "reason") || note.kind;
      await turns.onFinished({ sessionId, turnId: note.turn_id, chatId, text, ok });
      return;
    }
    if (note.kind === "decision_opened") {
      const decisionId = payloadString(note.payload, "decision_id");
      if (!decisionId || decisions.has(decisionId)) return;
      const paths = payloadStrings(note.payload, "paths");
      const messageId = await deps.feishu.sendCard(chatId, deps.cards.decision({
        sessionId,
        decisionId,
        summary: payloadString(note.payload, "summary"),
        paths,
        diff: payloadString(note.payload, "diff"),
      }));
      decisions.set(decisionId, { messageId });
      return;
    }
    if (note.kind === "decision_resolved") {
      const decisionId = payloadString(note.payload, "decision_id");
      const card = decisionId ? decisions.get(decisionId) : undefined;
      if (!card) return;
      const accepted = payloadBool(note.payload, "accepted");
      await deps.feishu.updateCard(card.messageId, deps.cards.decisionDone(accepted ? "已允许写入" : "已拒绝"));
    }
  };

  const noteCursor = (cursor: number): void => {
    if (cursor > state.cursor) state.cursor = cursor;
  };

  const onWatch = (payload: unknown): void => {
    const note = payload as WatchNotification;
    if (note.type !== "event") return;
    if (note.cursor <= state.cursor) return;
    const chatId = bySession.get(note.session_id);
    if (!chatId) {
      if (pendingStarts > 0) {
        const list = early.get(note.session_id) ?? [];
        list.push(note);
        early.set(note.session_id, list);
        return;
      }
      noteCursor(note.cursor);
      void persist();
      return;
    }
    void (async () => {
      try {
        await applyWatch(chatId, note);
        noteCursor(note.cursor);
        await persist();
      } catch (err) {
        logError("watch.apply.failed", err);
      }
    })();
  };

  const takeEarly = async (chatId: string, sessionId: string): Promise<void> => {
    const list = early.get(sessionId) ?? [];
    early.delete(sessionId);
    for (const note of list) {
      await applyWatch(chatId, note);
      noteCursor(note.cursor);
    }
    if (list.length > 0) await persist();
  };

  const lock = (chatId: string, job: () => Promise<void>): Promise<void> => {
    const prev = chatChain.get(chatId) ?? Promise.resolve();
    const run = prev.then(job, job);
    chatChain.set(chatId, run.then(() => undefined, () => undefined));
    return run;
  };

  const tell = (chatId: string, text: string): Promise<void> => deps.feishu.sendText(chatId, text);

  const startTurn = async (chatId: string, messageId: string, turn: TurnStartParams["turn"], sessionId: string | null): Promise<void> => {
    pendingStarts += 1;
    try {
      const params: TurnStartParams = {
        workspace: deps.workspace,
        turn,
        session_id: sessionId,
        origin,
        client_msg_id: messageId,
        ...modelFields(),
      };
      const result = await deps.rpc.call<TurnStartResult>("turn/start", params);
      bind(chatId, result.session_id);
      await takeEarly(chatId, result.session_id);
      if (result.duplicate) return;
      await openTurn(chatId, result.session_id, result.turn_id);
    } finally {
      pendingStarts -= 1;
      if (pendingStarts === 0 && early.size > 0) {
        for (const list of early.values()) {
          for (const note of list) noteCursor(note.cursor);
        }
        early.clear();
        await persist();
      }
    }
  };

  const handleText = (incoming: IncomingText): Promise<void> => lock(incoming.chatId, async () => {
    if (!started) throw new Error("bridge is not started");
    const command = parseCommand(incoming.text);
    const sessionId = state.sessions[incoming.chatId] ?? null;
    try {
      if (command.kind === "help") {
        await deps.feishu.sendCard(incoming.chatId, deps.cards.help());
        return;
      }
      if (command.kind === "cancel") {
        if (!sessionId) {
          await tell(incoming.chatId, "还没有会话。");
          return;
        }
        const params: TurnCancelParams = {
          session_id: sessionId,
          turn_id: busy.get(sessionId) ?? null,
          origin,
        };
        await deps.rpc.call("turn/cancel", params);
        await tell(incoming.chatId, "已请求取消。");
        return;
      }
      if (command.kind === "steer") {
        if (!sessionId) {
          await tell(incoming.chatId, "还没有会话。先发一条普通消息。");
          return;
        }
        if (!command.text) {
          await tell(incoming.chatId, "用法：/steer 后面写要插入的内容");
          return;
        }
        const params: InboxSteerParams = {
          session_id: sessionId,
          text: command.text,
          turn_id: busy.get(sessionId) ?? null,
          origin,
          client_msg_id: incoming.messageId,
        };
        const result = await deps.rpc.call<InboxSteerResult>("inbox/steer", params);
        await tell(incoming.chatId, result.retained ? "已留下。当前没有进行中的回合，不会因此开始新回合。" : "已插入当前回合。");
        return;
      }
      if (command.kind === "redirect") {
        if (!sessionId || !busy.has(sessionId)) {
          await tell(incoming.chatId, "当前没有进行中的回合，不能改道。");
          return;
        }
        if (!command.text) {
          await tell(incoming.chatId, "用法：/redirect 后面写改道后的内容");
          return;
        }
        const params: InboxRedirectParams = {
          session_id: sessionId,
          text: command.text,
          turn_id: busy.get(sessionId) ?? null,
          origin,
          client_msg_id: incoming.messageId,
        };
        await deps.rpc.call("inbox/redirect", params);
        await tell(incoming.chatId, "已改道。");
        return;
      }
      if (command.kind === "refine") {
        await startTurn(incoming.chatId, incoming.messageId, { refine: { global: false } }, sessionId);
        return;
      }
      if (sessionId && busy.has(sessionId)) {
        const params: InboxQueueParams = {
          session_id: sessionId,
          text: command.text,
          origin,
          client_msg_id: incoming.messageId,
          workspace: deps.workspace,
          ...modelFields(),
        };
        const queued = await deps.rpc.call<InboxQueueResult>("inbox/queue", params);
        if (queued.turn_id) await openTurn(incoming.chatId, sessionId, queued.turn_id);
        else await tell(incoming.chatId, "已进入收件箱，当前回合结束后开始。");
        return;
      }
      await startTurn(incoming.chatId, incoming.messageId, { message: command.text }, sessionId);
    } catch (err) {
      logError("session.text.failed", err, { messageId: incoming.messageId });
      await tell(incoming.chatId, err instanceof Error ? err.message : String(err));
    }
  });

  const updateDecision = async (messageId: string, text: string): Promise<void> => {
    await deps.feishu.updateCard(messageId, deps.cards.decisionDone(text));
  };

  const handleCardAction = async (incoming: IncomingCardAction): Promise<CardResponse> => {
    const action: CardAction = incoming.action;
    try {
      if (action.action === "cancel") {
        const params: TurnCancelParams = { session_id: action.sessionId, turn_id: action.turnId, origin };
        await deps.rpc.call("turn/cancel", params);
        return { toast: { type: "info", content: "已请求取消" } };
      }
      const params: DecisionAnswerParams = {
        session_id: action.sessionId,
        decision_id: action.decisionId,
        accepted: action.accepted,
        origin,
      };
      await deps.rpc.call<DecisionAnswerResult>("decision/answer", params);
      await updateDecision(incoming.messageId, action.accepted ? "已允许写入" : "已拒绝");
      return { toast: { type: "success", content: action.accepted ? "已允许" : "已拒绝" } };
    } catch (err) {
      if (err instanceof RpcCallError && err.dataCode === "already_resolved") {
        await updateDecision(incoming.messageId, "已经有人回答了");
        return { toast: { type: "info", content: "已经有人回答了" } };
      }
      logError("session.card.failed", err, { messageId: incoming.messageId });
      return { toast: { type: "error", content: err instanceof Error ? err.message : "处理失败" } };
    }
  };

  return {
    handleText,
    handleCardAction,
    async startup() {
      if (started) return;
      await initializeRpc(deps.rpc, deps.version);
      const sub = await deps.rpc.subscribe(
        "events/watch",
        { after: state.cursor, workspace: deps.workspace, origin },
        onWatch,
      );
      subs.push(sub);
      started = true;
    },
    async close() {
      turns.close();
      await Promise.allSettled(subs.map((sub) => sub.unsubscribe()));
      subs.length = 0;
      started = false;
    },
  };
}

type Command =
  | { kind: "help" }
  | { kind: "cancel" }
  | { kind: "steer"; text: string }
  | { kind: "redirect"; text: string }
  | { kind: "refine" }
  | { kind: "message"; text: string };

function parseCommand(raw: string): Command {
  const text = raw.trim();
  if (text === "/help") return { kind: "help" };
  if (text === "/cancel") return { kind: "cancel" };
  if (text === "/refine" || text.startsWith("/refine ")) return { kind: "refine" };
  if (text === "/steer" || text.startsWith("/steer ")) {
    return { kind: "steer", text: text.slice("/steer".length).trim() };
  }
  if (text === "/redirect" || text.startsWith("/redirect ")) {
    return { kind: "redirect", text: text.slice("/redirect".length).trim() };
  }
  return { kind: "message", text: raw };
}

function payloadRecord(payload: unknown): Record<string, unknown> {
  return payload !== null && typeof payload === "object" ? payload as Record<string, unknown> : {};
}

function payloadString(payload: unknown, key: string): string {
  const value = payloadRecord(payload)[key];
  return typeof value === "string" ? value : "";
}

function payloadBool(payload: unknown, key: string): boolean {
  return payloadRecord(payload)[key] === true;
}

function payloadStrings(payload: unknown, key: string): string[] {
  const value = payloadRecord(payload)[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}
