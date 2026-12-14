import type { CardBuilders, FeishuPort, ReplyStatus } from "./contracts.js";
import { notifyFinished } from "./notifications.js";

/** 同一张回复卡最多每秒更新一次。回合结束立刻定稿，不受这个间隔限制。 */
export const WRITE_INTERVAL_MS = 1000;

interface TurnView {
  sessionId: string;
  turnId: string;
  chatId: string;
  text: string;
  messageId: string | null;
  sealed: boolean;
  lastWrite: number;
  timer: ReturnType<typeof setTimeout> | null;
  chain: Promise<void>;
}

export interface TurnCards {
  onStarted(input: { sessionId: string; turnId: string; chatId: string }): Promise<void>;
  onDelta(turnId: string, delta: string): void;
  onFinished(input: { sessionId: string; turnId: string; chatId: string; text: string; ok: boolean }): Promise<void>;
  isSealed(turnId: string): boolean;
  close(): void;
}

export function createTurnCards(deps: { feishu: FeishuPort; cards: CardBuilders }): TurnCards {
  const turns = new Map<string, TurnView>();

  const enqueue = (turn: TurnView, job: () => Promise<void>): Promise<void> => {
    const run = turn.chain.then(job, job);
    turn.chain = run.then(() => undefined, () => undefined);
    return run;
  };

  const paint = (turn: TurnView, status: ReplyStatus): Promise<void> => {
    const body = deps.cards.reply(
      turn.text,
      status,
      status === "running" ? { sessionId: turn.sessionId, turnId: turn.turnId } : undefined,
    );
    if (!turn.messageId) return Promise.resolve();
    return deps.feishu.updateCard(turn.messageId, body);
  };

  const schedule = (turn: TurnView): void => {
    if (turn.sealed || turn.timer) return;
    const wait = Math.max(0, WRITE_INTERVAL_MS - (Date.now() - turn.lastWrite));
    turn.timer = setTimeout(() => {
      turn.timer = null;
      if (turn.sealed) return;
      void enqueue(turn, () => paint(turn, "running")).then(() => {
        turn.lastWrite = Date.now();
      });
    }, wait);
  };

  const ensure = (input: { sessionId: string; turnId: string; chatId: string }): TurnView => {
    const existing = turns.get(input.turnId);
    if (existing) return existing;
    const created: TurnView = {
      ...input,
      text: "",
      messageId: null,
      sealed: false,
      lastWrite: 0,
      timer: null,
      chain: Promise.resolve(),
    };
    turns.set(input.turnId, created);
    return created;
  };

  return {
    async onStarted(input) {
      const turn = ensure(input);
      if (turn.messageId || turn.sealed) return;
      await enqueue(turn, async () => {
        if (turn.messageId || turn.sealed) return;
        turn.messageId = await deps.feishu.sendCard(
          turn.chatId,
          deps.cards.reply(turn.text || "…", "running", { sessionId: turn.sessionId, turnId: turn.turnId }),
        );
        turn.lastWrite = Date.now();
      });
    },

    onDelta(turnId, delta) {
      const turn = turns.get(turnId);
      if (!turn || turn.sealed) return;
      turn.text += delta;
      schedule(turn);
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
            deps.cards.reply(turn.text || "…", input.ok ? "done" : "failed"),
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
