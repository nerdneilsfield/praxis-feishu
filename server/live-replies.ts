import type { CardBuilders, FeishuPort, ReplyStatus } from "./contracts.js";
import { notifyFinished } from "./notifications.js";

/** 同一张回复卡最多每秒更新一次。回合结束立刻定稿，不受这个间隔限制。 */
export const WRITE_INTERVAL_MS = 1000;

interface TurnView {
  sessionId: string;
  turnId: string;
  chatId: string;
  text: string;
  reasoning: string;
  messageId: string | null;
  sealed: boolean;
  lastWrite: number;
  timer: ReturnType<typeof setTimeout> | null;
  chain: Promise<void>;
  /** 写卡次数，进按钮 value，让每次写出的按钮都和上一次不同。 */
  writes: number;
}

export interface TurnCards {
  onStarted(input: { sessionId: string; turnId: string; chatId: string }): Promise<void>;
  onDelta(turnId: string, delta: string): void;
  onReasoningDelta(turnId: string, delta: string): void;
  /** 切换实时/手动刷新（全局）。立刻重画所有进行中的卡，更新按钮。 */
  setLive(live: boolean): Promise<void>;
  /** 用已收到的文字重画这一轮的卡。这一轮已结束（或不认识）时返回 false。 */
  refresh(turnId: string): Promise<boolean>;
  onFinished(input: { sessionId: string; turnId: string; chatId: string; text: string; ok: boolean }): Promise<void>;
  isSealed(turnId: string): boolean;
  close(): void;
}

export function createTurnCards(deps: { feishu: FeishuPort; cards: CardBuilders; live?: boolean }): TurnCards {
  let live = deps.live ?? true;
  const turns = new Map<string, TurnView>();

  const enqueue = (turn: TurnView, job: () => Promise<void>): Promise<void> => {
    const run = turn.chain.then(job, job);
    turn.chain = run.then(() => undefined, () => undefined);
    return run;
  };

  const running = (turn: TurnView) => (
    { sessionId: turn.sessionId, turnId: turn.turnId, live, at: ++turn.writes }
  );

  const paint = (turn: TurnView, status: ReplyStatus): Promise<void> => {
    const body = deps.cards.reply(turn.text, status, status === "running" ? running(turn) : undefined, turn.reasoning);
    if (!turn.messageId) return Promise.resolve();
    return deps.feishu.updateCard(turn.messageId, body);
  };

  /** 进行中的卡写一次；这一轮已定稿就不写，免得盖掉最终卡。 */
  const repaint = (turn: TurnView): Promise<void> => enqueue(turn, async () => {
    if (turn.sealed) return;
    await paint(turn, "running");
    turn.lastWrite = Date.now();
  });

  const schedule = (turn: TurnView): void => {
    if (!live || turn.sealed || turn.timer) return;
    const wait = Math.max(0, WRITE_INTERVAL_MS - (Date.now() - turn.lastWrite));
    turn.timer = setTimeout(() => {
      turn.timer = null;
      if (!live) return;
      void repaint(turn);
    }, wait);
  };

  const ensure = (input: { sessionId: string; turnId: string; chatId: string }): TurnView => {
    const existing = turns.get(input.turnId);
    if (existing) return existing;
    const created: TurnView = {
      ...input,
      text: "",
      reasoning: "",
      messageId: null,
      sealed: false,
      lastWrite: 0,
      timer: null,
      chain: Promise.resolve(),
      writes: 0,
    };
    turns.set(input.turnId, created);
    return created;
  };

  const append = (turnId: string, delta: string, field: "text" | "reasoning"): void => {
    const turn = turns.get(turnId);
    if (!turn || turn.sealed) return;
    turn[field] += delta;
    schedule(turn);
  };

  return {
    async onStarted(input) {
      const turn = ensure(input);
      if (turn.messageId || turn.sealed) return;
      await enqueue(turn, async () => {
        if (turn.messageId || turn.sealed) return;
        turn.messageId = await deps.feishu.sendCard(
          turn.chatId,
          deps.cards.reply(turn.text || "…", "running", running(turn), turn.reasoning),
        );
        turn.lastWrite = Date.now();
      });
    },

    onDelta(turnId, delta) {
      append(turnId, delta, "text");
    },

    onReasoningDelta(turnId, delta) {
      append(turnId, delta, "reasoning");
    },

    async setLive(next) {
      live = next;
      for (const turn of turns.values()) {
        if (turn.timer) {
          clearTimeout(turn.timer);
          turn.timer = null;
        }
      }
      await Promise.all([...turns.values()].filter((turn) => !turn.sealed && turn.messageId).map(repaint));
    },

    async refresh(turnId) {
      const turn = turns.get(turnId);
      if (!turn || turn.sealed) return false;
      await repaint(turn);
      return true;
    },

    async onFinished(input) {
      const turn = ensure(input);
      if (turn.sealed) return;
      turn.sealed = true;
      turn.text = input.text;
      if (turn.timer) {
        clearTimeout(turn.timer);
        turn.timer = null;
      }
      await enqueue(turn, async () => {
        if (!turn.messageId) {
          turn.messageId = await deps.feishu.sendCard(
            turn.chatId,
            deps.cards.reply(turn.text || "…", input.ok ? "done" : "failed", undefined, turn.reasoning),
          );
        } else {
          await paint(turn, input.ok ? "done" : "failed");
        }
        turn.lastWrite = Date.now();
      });
      await notifyFinished(deps.feishu, input.chatId, input.ok, input.text);
    },

    isSealed(turnId) {
      return turns.get(turnId)?.sealed === true;
    },

    close() {
      for (const turn of turns.values()) {
        if (turn.timer) clearTimeout(turn.timer);
      }
    },
  };
}
