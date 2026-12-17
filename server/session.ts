import { workspaceName } from "./cards.js";
import type {
  CardAction,
  ControlKind,
  CardBuilders,
  CardResponse,
  ChatBinding,
  DecisionQuestion,
  FeishuPort,
  IncomingCardAction,
  IncomingText,
  ModelsListResult,
  PersistedState,
  SessionController,
  SessionShow,
  Store,
} from "./contracts.js";
import { logError, logInfo } from "./log.js";
import { createTurnCards, type TurnCards } from "./live-replies.js";
import type { RpcClient, RpcSubscription } from "./rpc.js";
import { initializeRpc, RpcCallError } from "./rpc.js";
import type {
  ControlApplyParams,
  ControlApplyResult,
  ControlOp,
  DaemonStatusParams,
  DaemonStatusResult,
  DecisionAnswerParams,
  DecisionAnswerResult,
  ImageInput,
  InboxQueueParams,
  InboxQueueResult,
  InboxRedirectParams,
  InboxSteerParams,
  InboxSteerResult,
  ModelsListParams,
  Origin,
  QuestionAnswer,
  SessionIdParams,
  SessionNotification,
  TurnCancelParams,
  TurnStartParams,
  TurnStartResult,
  WatchNotification,
  WorkspaceListParams,
  WorkspaceListResult,
} from "./rpc-types.js";

// Praxis `REASONING_EFFORTS`（src/config.rs）。RPC 不提供这份列表。
const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const MODES = ["build", "plan"];
const MODEL_PAGE_SIZE = 10;

type WatchEvent = Extract<WatchNotification, { type: "event" }>;

export interface SessionDeps {
  ownerOpenId: string;
  store: Store;
  rpc: RpcClient;
  feishu: FeishuPort;
  cards: CardBuilders;
  version: string;
  turns?: TurnCards;
  reconnect?: () => Promise<RpcClient>;
  reconnectDelayMs?: number;
}

interface DecisionCard {
  messageId: string;
  kind: string;
  questions: DecisionQuestion[];
}

export async function createSession(deps: SessionDeps): Promise<SessionController> {
  const origin: Origin = { channel: "feishu", user: deps.ownerOpenId };
  let state = await deps.store.load();
  const turns = deps.turns ?? createTurnCards({ feishu: deps.feishu, cards: deps.cards, live: state.liveRefresh });
  const bySession = new Map<string, string>();
  for (const [chatId, binding] of Object.entries(state.sessions)) {
    if (binding.session_id) bySession.set(binding.session_id, chatId);
  }

  const busy = new Map<string, string>();
  const decisions = new Map<string, DecisionCard>();
  const early = new Map<string, WatchEvent[]>();
  const followed = new Set<string>();
  const subs: Array<{ unsubscribe(): Promise<void> }> = [];
  let rpc = deps.rpc;
  let pendingRpc: RpcClient | null = null;
  let pendingStarts = 0;
  let started = false;
  let connected = true;
  let closing = false;
  let reconnecting = false;
  let cursorBlocked = false;
  let deferredCursor = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  const initialDelayMs = deps.reconnectDelayMs ?? 1000;
  let delayMs = initialDelayMs;
  let saving: Promise<void> = Promise.resolve();
  let watchChain: Promise<void> = Promise.resolve();
  const chatChain = new Map<string, Promise<void>>();

  const disconnectedMessage = (withRetryHint: boolean): string => {
    if (deps.reconnect) {
      return withRetryHint
        ? "与 Praxis daemon 的连接已断开，正在重连，请稍后再试。"
        : "与 Praxis daemon 的连接已断开，正在重连";
    }
    return withRetryHint ? "与 Praxis daemon 的连接已断开。" : "与 Praxis daemon 的连接已断开";
  };

  const persist = (): Promise<void> => {
    const snap: PersistedState = {
      version: 5,
      cursor: state.cursor,
      sessions: Object.fromEntries(
        Object.entries(state.sessions).map(([chatId, binding]) => [chatId, { ...binding }]),
      ),
      liveRefresh: state.liveRefresh,
    };
    saving = saving.then(() => deps.store.save(snap), () => deps.store.save(snap));
    return saving;
  };

  const setBinding = (chatId: string, workspace: string, sessionId: string | null): Promise<void> => {
    const prev = state.sessions[chatId];
    if (prev?.session_id && prev.session_id !== sessionId && bySession.get(prev.session_id) === chatId) {
      bySession.delete(prev.session_id);
    }
    state.sessions[chatId] = { workspace, session_id: sessionId };
    if (sessionId) bySession.set(sessionId, chatId);
    return persist();
  };

  const listWorkspaces = async (): Promise<string[]> => {
    const params: WorkspaceListParams = { origin };
    const result = await rpc.call<WorkspaceListResult>("workspace/list", params);
    return result.workspaces;
  };

  const sessionShow = (sessionId: string, workspace: string): Promise<SessionShow> => {
    const params: SessionIdParams = { session_id: sessionId, workspace, origin };
    return rpc.call<SessionShow>("session/show", params);
  };

  const applyControl = async (sessionId: string, kind: ControlKind, value: string): Promise<string> => {
    if (kind === "mode" && !MODES.includes(value)) throw new Error("用法：/mode build 或 /mode plan");
    const control: ControlOp = kind === "model" ? { set_model: value }
      : kind === "effort" ? { set_effort: value }
      : { set_mode: value as "build" | "plan" };
    const params: ControlApplyParams = { session_id: sessionId, control, origin };
    return (await rpc.call<ControlApplyResult>("control/apply", params)).report;
  };

  const choiceCard = async (kind: ControlKind, sessionId: string, workspace: string) => {
    const show = await sessionShow(sessionId, workspace);
    if (kind === "mode") {
      return deps.cards.choice({
        kind,
        title: "praxis · 模式",
        current: show.mode,
        options: MODES.map((value) => ({ label: value, value })),
      });
    }
    if (kind === "effort") {
      return deps.cards.choice({
        kind,
        title: "praxis · effort",
        current: show.effort,
        options: EFFORTS.map((value) => ({ label: value, value })),
      });
    }
    return modelCard(sessionId, workspace, "");
  };

  const listModels = (workspace: string): Promise<ModelsListResult> => {
    const params: ModelsListParams = { workspace, origin };
    return rpc.call<ModelsListResult>("models/list", params);
  };

  /** page 省略时打开含当前模型的那一页。 */
  const modelCard = async (sessionId: string, workspace: string, filter: string, page?: number) => {
    const [show, list] = await Promise.all([sessionShow(sessionId, workspace), listModels(workspace)]);
    const current = show.model ?? list.current;
    const models = filterModels(list.models, filter);
    const { items, page: at, pages } = pageOf(models, MODEL_PAGE_SIZE, page ?? Math.floor(Math.max(models.findIndex((m) => m.key === current), 0) / MODEL_PAGE_SIZE));
    return deps.cards.choice({
      kind: "model",
      title: "praxis · 模型",
      current,
      options: items.map((model) => ({ label: model.key, value: model.key })),
      pager: { page: at, pages, filter },
    });
  };

  const resolveBinding = async (chatId: string): Promise<ChatBinding | null> => {
    const existing = state.sessions[chatId];
    if (existing) return existing;
    const workspaces = await listWorkspaces();
    if (workspaces.length === 0) {
      await tell(chatId, "还没有可用的工作区。请先在电脑上进入项目目录运行 `praxis trust allow`。");
      return null;
    }
    if (workspaces.length === 1) {
      const workspace = workspaces[0]!;
      await setBinding(chatId, workspace, null);
      return state.sessions[chatId]!;
    }
    await deps.feishu.sendCard(
      chatId,
      deps.cards.workspacePicker({ workspaces, current: null, prompt: "有多个可用工作区，请先选择；选好后再发一次。" }),
    );
    return null;
  };

  const follow = async (sessionId: string): Promise<void> => {
    if (followed.has(sessionId)) return;
    followed.add(sessionId);
    let live = false;
    let sub: RpcSubscription;
    try {
      sub = await rpc.subscribe(
      "session/subscribe",
      { session_id: sessionId, after: 0, origin },
      (payload) => {
        const note = payload as SessionNotification;
        if (note.type === "state") {
          if (note.caught_up) live = true;
          return;
        }
        if (!live || !note.turn_id) return;
        if (note.type === "delta") turns.onDelta(note.turn_id, note.delta);
        else if (note.type === "reasoning_delta") turns.onReasoningDelta(note.turn_id, note.delta);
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
      const kind = payloadString(note.payload, "kind") || "write";
      const questions = kind === "question" ? payloadQuestions(note.payload) : [];
      const messageId = await deps.feishu.sendCard(chatId, deps.cards.decision({
        sessionId,
        decisionId,
        kind,
        summary: payloadString(note.payload, "summary"),
        paths: payloadStrings(note.payload, "paths"),
        diff: payloadString(note.payload, "diff"),
        questions,
      }));
      decisions.set(decisionId, { messageId, kind, questions });
      return;
    }
    if (note.kind === "decision_resolved") {
      const decisionId = payloadString(note.payload, "decision_id");
      const open = decisionId ? decisions.get(decisionId) : undefined;
      if (!open) return;
      const accepted = payloadBool(note.payload, "accepted");
      await deps.feishu.updateCard(open.messageId, deps.cards.decisionDone(
        decisionTitle(open.kind),
        decisionText(open.kind, accepted),
      ));
    }
  };

  const minEarlyCursor = (): number | null => {
    let min: number | null = null;
    for (const list of early.values()) {
      for (const note of list) {
        if (min === null || note.cursor < min) min = note.cursor;
      }
    }
    return min;
  };

  const advanceCursor = async (cursor: number): Promise<void> => {
    if (cursorBlocked) return;
    const target = Math.max(cursor, deferredCursor);
    if (target <= state.cursor) return;
    const blockedAt = minEarlyCursor();
    if (blockedAt !== null && target >= blockedAt) {
      deferredCursor = target;
      if (cursor < blockedAt && cursor > state.cursor) {
        const prev = state.cursor;
        state.cursor = cursor;
        try {
          await persist();
        } catch (err) {
          state.cursor = prev;
          throw err;
        }
      }
      return;
    }
    const prev = state.cursor;
    state.cursor = target;
    try {
      await persist();
      deferredCursor = 0;
    } catch (err) {
      state.cursor = prev;
      throw err;
    }
  };

  const onWatch = (payload: unknown): void => {
    const note = payload as WatchNotification;
    if (note.type !== "event") return;
    if (note.cursor <= state.cursor) return;
    const chatId = bySession.get(note.session_id);
    if (!chatId && pendingStarts > 0) {
      const list = early.get(note.session_id) ?? [];
      list.push(note);
      early.set(note.session_id, list);
      return;
    }
    watchChain = watchChain.then(async () => {
      if (note.cursor <= state.cursor) return;
      const resolvedChat = bySession.get(note.session_id);
      try {
        if (resolvedChat) await applyWatch(resolvedChat, note);
        await advanceCursor(note.cursor);
      } catch (err) {
        cursorBlocked = true;
        logError("watch.apply.failed", err);
      }
    });
  };

  const takeEarly = (chatId: string, sessionId: string): Promise<void> => {
    if (!early.has(sessionId)) return Promise.resolve();
    const run = watchChain.then(async () => {
      const list = early.get(sessionId) ?? [];
      if (list.length === 0) {
        early.delete(sessionId);
        return;
      }
      let maxCursor = state.cursor;
      try {
        for (const note of list) {
          await applyWatch(chatId, note);
          if (note.cursor > maxCursor) maxCursor = note.cursor;
        }
        early.delete(sessionId);
        await advanceCursor(maxCursor);
      } catch (err) {
        early.delete(sessionId);
        cursorBlocked = true;
        logError("watch.apply.failed", err);
      }
    });
    watchChain = run;
    return run;
  };

  const lock = (chatId: string, job: () => Promise<void>): Promise<void> => {
    const prev = chatChain.get(chatId) ?? Promise.resolve();
    const run = prev.then(job, job);
    chatChain.set(chatId, run.then(() => undefined, () => undefined));
    return run;
  };

  const tell = (chatId: string, text: string): Promise<void> => deps.feishu.sendText(chatId, text);

  const startTurn = async (
    chatId: string,
    messageId: string,
    workspace: string,
    turn: TurnStartParams["turn"],
    sessionId: string | null,
    images?: ImageInput[],
  ): Promise<void> => {
    pendingStarts += 1;
    try {
      const params: TurnStartParams = {
        workspace,
        turn,
        session_id: sessionId,
        origin,
        client_msg_id: messageId,
        ...(images && images.length > 0 ? { images } : {}),
      };
      const result = await rpc.call<TurnStartResult>("turn/start", params);
      void setBinding(chatId, workspace, result.session_id);
      await takeEarly(chatId, result.session_id);
      if (result.duplicate) return;
      await openTurn(chatId, result.session_id, result.turn_id);
    } finally {
      pendingStarts -= 1;
      if (pendingStarts === 0 && early.size > 0) {
        const run = watchChain.then(async () => {
          if (pendingStarts > 0 || early.size === 0) return;
          let maxCursor = state.cursor;
          for (const list of early.values()) {
            for (const note of list) {
              if (note.cursor > maxCursor) maxCursor = note.cursor;
            }
          }
          early.clear();
          try {
            await advanceCursor(maxCursor);
          } catch (err) {
            cursorBlocked = true;
            logError("watch.apply.failed", err);
          }
        });
        watchChain = run;
        await run;
      }
    }
  };

  const handleText = (incoming: IncomingText): Promise<void> => lock(incoming.chatId, async () => {
    if (!started) throw new Error("bridge is not started");
    const command = parseCommand(incoming.text);
    const binding = state.sessions[incoming.chatId] ?? null;
    const sessionId = binding?.session_id ?? null;
    const images = incoming.images ?? [];
    try {
      if (command.kind === "help") {
        await deps.feishu.sendCard(incoming.chatId, deps.cards.help());
        return;
      }
      if (!connected) {
        await tell(incoming.chatId, disconnectedMessage(true));
        return;
      }
      if (command.kind === "status") {
        const params: DaemonStatusParams = { origin };
        const status = await rpc.call<DaemonStatusResult>("daemon/status", params);
        const show = binding && sessionId ? await sessionShow(sessionId, binding.workspace) : undefined;
        await deps.feishu.sendCard(incoming.chatId, deps.cards.status(status, show));
        return;
      }
      if (command.kind === "control") {
        if (!binding || !sessionId) {
          await tell(incoming.chatId, "还没有会话。先发一条普通消息。");
          return;
        }
        if (command.field === "model" && command.value) {
          const { models } = await listModels(binding.workspace);
          if (!models.some((m) => m.key === command.value || m.id === command.value)) {
            if (filterModels(models, command.value).length === 0) {
              await tell(incoming.chatId, `没有匹配“${command.value}”的模型。`);
              return;
            }
            await deps.feishu.sendCard(incoming.chatId, await modelCard(sessionId, binding.workspace, command.value, 0));
            return;
          }
        }
        if (command.value) {
          await tell(incoming.chatId, await applyControl(sessionId, command.field, command.value));
          return;
        }
        await deps.feishu.sendCard(incoming.chatId, await choiceCard(command.field, sessionId, binding.workspace));
        return;
      }
      if (command.kind === "workspace") {
        const workspaces = await listWorkspaces();
        await deps.feishu.sendCard(
          incoming.chatId,
          deps.cards.workspacePicker({ workspaces, current: binding?.workspace ?? null }),
        );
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
        await rpc.call("turn/cancel", params);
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
          ...(images.length > 0 ? { images } : {}),
        };
        const result = await rpc.call<InboxSteerResult>("inbox/steer", params);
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
          ...(images.length > 0 ? { images } : {}),
        };
        await rpc.call("inbox/redirect", params);
        await tell(incoming.chatId, "已改道。");
        return;
      }
      const target = await resolveBinding(incoming.chatId);
      if (!target) return;
      if (command.kind === "refine") {
        await startTurn(incoming.chatId, incoming.messageId, target.workspace, { refine: { global: false } }, target.session_id);
        return;
      }
      if (target.session_id && busy.has(target.session_id)) {
        const params: InboxQueueParams = {
          session_id: target.session_id,
          text: command.text,
          origin,
          client_msg_id: incoming.messageId,
          workspace: target.workspace,
          ...(images.length > 0 ? { images } : {}),
        };
        const queued = await rpc.call<InboxQueueResult>("inbox/queue", params);
        if (queued.turn_id) await openTurn(incoming.chatId, target.session_id, queued.turn_id);
        else await tell(incoming.chatId, "已进入收件箱，当前回合结束后开始。");
        return;
      }
      await startTurn(incoming.chatId, incoming.messageId, target.workspace, { message: command.text }, target.session_id, images);
    } catch (err) {
      logError("session.text.failed", err, { messageId: incoming.messageId });
      await tell(incoming.chatId, err instanceof Error ? err.message : String(err));
    }
  });

  const updateDecision = async (messageId: string, kind: string, text: string): Promise<void> => {
    await deps.feishu.updateCard(messageId, deps.cards.decisionDone(decisionTitle(kind), text));
  };

  const handleCardAction = async (incoming: IncomingCardAction): Promise<CardResponse> => {
    const action: CardAction = incoming.action;
    const open = action.action === "decide" ? decisions.get(action.decisionId) : undefined;
    const kind = open?.kind ?? "write";
    try {
      if (!connected && action.action !== "reply_refresh" && action.action !== "reply_live" && action.action !== "select_workspace") {
        return { toast: { type: "error", content: disconnectedMessage(false) } };
      }
      if (action.action === "cancel") {
        const params: TurnCancelParams = { session_id: action.sessionId, turn_id: action.turnId, origin };
        await rpc.call("turn/cancel", params);
        return { toast: { type: "info", content: "已请求取消" } };
      }
      if (action.action === "reply_refresh") {
        if (!await turns.refresh(action.turnId)) {
          return { toast: { type: "info", content: "这一轮已结束，卡上是最终内容" } };
        }
        return { toast: { type: "success", content: "已刷新" } };
      }
      if (action.action === "reply_live") {
        state.liveRefresh = action.live;
        await persist();
        await turns.setLive(action.live);
        return { toast: { type: "success", content: action.live ? "已改为实时刷新" : "已改为手动刷新：点“刷新”更新内容" } };
      }
      if (action.action === "select_workspace") {
        await setBinding(incoming.chatId, action.workspace, null);
        await deps.feishu.updateCard(incoming.messageId, deps.cards.workspaceSwitched(action.workspace));
        return { toast: { type: "success", content: `已切换到 ${workspaceName(action.workspace)}` } };
      }
      if (action.action === "model_page") {
        const binding = state.sessions[incoming.chatId];
        if (!binding?.session_id) return { toast: { type: "info", content: "还没有会话" } };
        await deps.feishu.updateCard(
          incoming.messageId,
          await modelCard(binding.session_id, binding.workspace, action.filter, action.page),
        );
        return { toast: { type: "info", content: `第 ${action.page + 1} 页` } };
      }
      if (action.action === "set_control") {
        const sessionId = state.sessions[incoming.chatId]?.session_id;
        if (!sessionId) return { toast: { type: "info", content: "还没有会话" } };
        const report = await applyControl(sessionId, action.kind, action.value);
        await deps.feishu.updateCard(incoming.messageId, deps.cards.decisionDone("praxis · 已设置", report));
        return { toast: { type: "success", content: report } };
      }
      const params: DecisionAnswerParams = {
        session_id: action.sessionId,
        decision_id: action.decisionId,
        accepted: action.accepted,
        origin,
      };
      if (kind === "question" && action.accepted) {
        params.answers = questionAnswers(open?.questions ?? [], incoming.formValue ?? {});
      }
      await rpc.call<DecisionAnswerResult>("decision/answer", params);
      await updateDecision(incoming.messageId, kind, decisionText(kind, action.accepted));
      return { toast: { type: "success", content: decisionToast(kind, action.accepted) } };
    } catch (err) {
      if (err instanceof RpcCallError && err.dataCode === "already_resolved") {
        await updateDecision(incoming.messageId, kind, "已经有人回答了");
        return { toast: { type: "info", content: "已经有人回答了" } };
      }
      logError("session.card.failed", err, { messageId: incoming.messageId });
      return { toast: { type: "error", content: err instanceof Error ? err.message : "处理失败" } };
    }
  };

  const scheduleReconnect = (): void => {
    if (closing || connected || reconnecting || reconnectTimer || !deps.reconnect) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void attemptReconnect();
    }, delayMs);
  };

  const attachDisconnect = (client: RpcClient): void => {
    client.onDisconnect?.((err) => {
      if (closing || client !== rpc) return;
      connected = false;
      subs.length = 0;
      followed.clear();
      logError("rpc.disconnected", err);
      if (deps.reconnect) scheduleReconnect();
    });
  };

  const attemptReconnect = async (): Promise<void> => {
    if (closing || connected || reconnecting || !deps.reconnect) return;
    reconnecting = true;
    let next: RpcClient | null = null;
    try {
      next = await deps.reconnect();
      pendingRpc = next;
      if (closing) {
        pendingRpc = null;
        next.close();
        return;
      }
      await initializeRpc(next, deps.version);
      if (closing) {
        pendingRpc = null;
        next.close();
        return;
      }
      let watchReady = false;
      const bufferedWatch: unknown[] = [];
      const sub = await next.subscribe(
        "events/watch",
        { after: state.cursor, origin },
        (payload) => {
          if (closing) return;
          if (!watchReady) {
            bufferedWatch.push(payload);
            return;
          }
          onWatch(payload);
        },
      );
      if (closing) {
        pendingRpc = null;
        next.close();
        return;
      }
      rpc = next;
      pendingRpc = null;
      subs.push(sub);
      connected = true;
      cursorBlocked = false;
      deferredCursor = 0;
      delayMs = initialDelayMs;
      attachDisconnect(next);
      logInfo("rpc.reconnected");
      reconnecting = false;
      watchReady = true;
      for (const payload of bufferedWatch) onWatch(payload);
      await Promise.allSettled([...busy.keys()].map((id) => follow(id)));
    } catch (err) {
      pendingRpc = null;
      next?.close();
      reconnecting = false;
      if (!closing) {
        logError("rpc.reconnect.failed", err, { retryInMs: delayMs });
        delayMs = Math.min(delayMs * 2, 30_000);
        scheduleReconnect();
      }
    } finally {
      reconnecting = false;
    }
  };

  return {
    handleText,
    handleCardAction,
    async startup() {
      if (started) return;
      await initializeRpc(rpc, deps.version);
      const sub = await rpc.subscribe(
        "events/watch",
        { after: state.cursor, origin },
        onWatch,
      );
      subs.push(sub);
      attachDisconnect(rpc);
      started = true;
    },
    async close() {
      closing = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (pendingRpc) {
        pendingRpc.close();
        pendingRpc = null;
      }
      turns.close();
      await Promise.allSettled(subs.map((sub) => sub.unsubscribe()));
      subs.length = 0;
      followed.clear();
      started = false;
      rpc.close();
    },
  };
}

type Command =
  | { kind: "help" }
  | { kind: "status" }
  | { kind: "workspace" }
  | { kind: "control"; field: ControlKind; value: string }
  | { kind: "cancel" }
  | { kind: "steer"; text: string }
  | { kind: "redirect"; text: string }
  | { kind: "refine" }
  | { kind: "message"; text: string };

function parseCommand(raw: string): Command {
  const text = raw.trim();
  if (text === "/help") return { kind: "help" };
  if (text === "/status") return { kind: "status" };
  if (text === "/workspace") return { kind: "workspace" };
  const control = /^\/(model|mode|effort)(?:\s+(\S.*))?$/s.exec(text);
  if (control) return { kind: "control", field: control[1] as ControlKind, value: control[2] ?? "" };
  if (text === "/cancel") return { kind: "cancel" };
  if (text === "/refine" || text.startsWith("/refine ")) return { kind: "refine" };
  if (text === "/steer" || (text.startsWith("/steer") && /\s/.test(text.charAt("/steer".length)))) {
    return { kind: "steer", text: text.slice("/steer".length).trim() };
  }
  if (text === "/redirect" || (text.startsWith("/redirect") && /\s/.test(text.charAt("/redirect".length)))) {
    return { kind: "redirect", text: text.slice("/redirect".length).trim() };
  }
  return { kind: "message", text: raw };
}

export function filterModels<T extends { key: string; id: string }>(models: T[], filter: string): T[] {
  const needle = filter.toLowerCase();
  return models.filter((m) => m.key.toLowerCase().includes(needle) || m.id.toLowerCase().includes(needle));
}

/** 取第 page 页（越界或负数时夹到有效范围）。 */
export function pageOf<T>(items: T[], size: number, page: number): { items: T[]; page: number; pages: number } {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const at = Math.min(Math.max(page, 0), pages - 1);
  return { items: items.slice(at * size, (at + 1) * size), page: at, pages };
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

function decisionTitle(kind: string): string {
  if (kind === "escalate") return "praxis · 在 sandbox 外运行";
  if (kind === "question") return "praxis · 回答问题";
  return "praxis · 确认写入";
}

function decisionText(kind: string, accepted: boolean): string {
  if (!accepted) return "已拒绝";
  if (kind === "escalate") return "已允许运行";
  if (kind === "question") return "已回答";
  return "已允许写入";
}

function decisionToast(kind: string, accepted: boolean): string {
  if (kind === "write" && accepted) return "已允许";
  return decisionText(kind, accepted);
}

function payloadQuestions(payload: unknown): DecisionQuestion[] {
  const value = payloadRecord(payload)["questions"];
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (item === null || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    const question = typeof row.question === "string" ? row.question : "";
    const header = typeof row.header === "string" ? row.header : undefined;
    const options = optionList(row.options);
    return [{
      question,
      ...(header ? { header } : {}),
      ...(options.length > 0 ? { options } : {}),
      multi: row.multi === true,
    }];
  });
}

function optionList(value: unknown): Array<{ label: string; description?: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (item === null || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    if (typeof row.label !== "string" || row.label === "") return [];
    const description = typeof row.description === "string" ? row.description : undefined;
    return [{ label: row.label, ...(description ? { description } : {}) }];
  });
}

function questionAnswers(questions: DecisionQuestion[], form: Record<string, unknown>): QuestionAnswer[] {
  return questions.map((_, index) => ({
    choices: choiceList(form[`q${index}`]),
    text: textOrNull(form[`q${index}t`]),
  }));
}

function choiceList(value: unknown): string[] {
  if (typeof value === "string" && value !== "") return [value];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item !== "");
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}
