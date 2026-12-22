import { replyPages } from "./cards.js";
import type { CardBuilders, FeishuPort, ReplyMeta, ReplyStatus, TurnProgress } from "./contracts.js";
import { logError } from "./log.js";
import { sanitizeMarkdownForFeishuCard, splitMarkdownGreedy } from "./markdown-split.js";
import { notifyFinished } from "./notifications.js";

/** 同一张回复卡最多每秒更新一次。回合结束立刻定稿，不受这个间隔限制。 */
export const WRITE_INTERVAL_MS = 1000;
export const MAX_MULTI_CARDS = 6;
const DEFAULT_RETRY_DELAY_MS = 1200;

interface TurnView {
  sessionId: string;
  turnId: string;
  chatId: string;
  label?: string;
  activity?: string;
  task?: string;
  started: number;
  calls: number;
  executionId?: string | null;
  lastSeq: number;
  active: boolean;
  heartbeat: ReturnType<typeof setInterval> | null;
  typingHeartbeat: ReturnType<typeof setInterval> | null;
  updating: boolean;
  dirty: boolean;
  text: string;
  reasoning: string;
  messageId: string | null;
  sealed: boolean;
  lastWrite: number;
  timer: ReturnType<typeof setTimeout> | null;
  chain: Promise<void>;
}

export interface TurnCards {
  onStarted(input: { sessionId: string; turnId: string; chatId: string; label?: string }): Promise<void>;
  onDelta(sessionId: string, turnId: string, delta: string): void;
  onReasoningDelta(sessionId: string, turnId: string, delta: string): void;
  onSnapshot(sessionId: string, turnId: string, progress: TurnProgress, activity: string): void;
  onActivity(sessionId: string, turnId: string, activity: string, event?: { seq: number; kind: string; payload: unknown }): void;
  pause(sessionId: string): void;
  /** 切换实时/手动刷新（全局）。立刻重画所有进行中的卡，更新按钮。 */
  setLive(live: boolean): Promise<void>;
  /** 用已收到的文字重画这一轮的卡。这一轮已结束（或不认识）时返回 false。 */
  refresh(sessionId: string, turnId: string): Promise<boolean>;
  onFinished(input: { sessionId: string; turnId: string; chatId: string; text: string; ok: boolean; label?: string }): Promise<void>;
  isSealed(sessionId: string, turnId: string): boolean;
  close(): void;
}

function turnKey(sessionId: string, turnId: string): string {
  return `${sessionId}\0${turnId}`;
}

export function createTurnCards(deps: {
  feishu: FeishuPort;
  cards: CardBuilders;
  live?: boolean;
  retryDelayMs?: number;
}): TurnCards {
  let live = deps.live ?? true;
  const retryDelayMs = deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const waitRetry = (): Promise<void> =>
    retryDelayMs > 0 ? new Promise((resolve) => setTimeout(resolve, retryDelayMs)) : Promise.resolve();
  const turns = new Map<string, TurnView>();

  const enqueue = (turn: TurnView, job: () => Promise<void>): Promise<void> => {
    const run = turn.chain.then(job, job);
    turn.chain = run.then(() => undefined, () => undefined);
    return run;
  };

  const running = (turn: TurnView) => (
    { sessionId: turn.sessionId, turnId: turn.turnId, live }
  );

  const meta = (turn: TurnView) => ({
    sessionId: turn.sessionId, turnId: turn.turnId, label: turn.label,
    task: turn.task, activity: turn.activity, calls: turn.calls, elapsedMs: Date.now() - turn.started,
  });

  const paint = (turn: TurnView, status: ReplyStatus): Promise<void> => {
    const body = deps.cards.reply(
      turn.text,
      status,
      status === "running" ? running(turn) : undefined,
      turn.reasoning,
      meta(turn),
    );
    if (!turn.messageId) return Promise.resolve();
    return deps.feishu.updateCard(turn.messageId, body);
  };

  /** 进行中的卡写一次；这一轮已定稿就不写，免得盖掉最终卡。 */
  const repaint = (turn: TurnView): Promise<void> => enqueue(turn, async () => {
    if (turn.sealed || !turn.active) return;
    await paint(turn, "running");
    turn.lastWrite = Date.now();
  });

  const schedule = (turn: TurnView): void => {
    if (!live || !turn.active || turn.sealed || turn.timer || !turn.messageId) return;
    if (turn.updating) {
      turn.dirty = true;
      return;
    }
    const writeIntervalMs = deps.feishu.writeIntervalMs ?? WRITE_INTERVAL_MS;
    const wait = Math.max(0, writeIntervalMs - (Date.now() - turn.lastWrite));
    turn.timer = setTimeout(() => {
      turn.timer = null;
      if (!live) return;
      turn.updating = true;
      void repaint(turn).catch((err) => logError("reply.refresh.failed", err)).finally(() => {
        turn.updating = false;
        if (turn.dirty) {
          turn.dirty = false;
          schedule(turn);
        }
      });
    }, wait);
  };

  const ensure = (input: { sessionId: string; turnId: string; chatId: string; label?: string }): TurnView => {
    const key = turnKey(input.sessionId, input.turnId);
    const existing = turns.get(key);
    if (existing) {
      if (input.label && !existing.label) existing.label = input.label;
      return existing;
    }
    const created: TurnView = {
      sessionId: input.sessionId,
      turnId: input.turnId,
      chatId: input.chatId,
      ...(input.label ? { label: input.label } : {}),
      text: "",
      reasoning: "",
      messageId: null,
      sealed: false, started: Date.now(), calls: 0, lastSeq: 0, active: true, heartbeat: null, typingHeartbeat: null, updating: false, dirty: false,
      lastWrite: 0,
      timer: null,
      chain: Promise.resolve(),
    };
    turns.set(key, created);
    return created;
  };

  const append = (sessionId: string, turnId: string, delta: string, field: "text" | "reasoning"): void => {
    const turn = turns.get(turnKey(sessionId, turnId));
    if (!turn || turn.sealed) return;
    turn.activity = field === "text" ? "正在回复" : "正在思考";
    turn[field] += delta;
    schedule(turn);
  };

  const pause = (turn: TurnView) => {
    turn.active = false;
    if (turn.heartbeat) clearInterval(turn.heartbeat);
    if (turn.typingHeartbeat) clearInterval(turn.typingHeartbeat);
    if (turn.timer) clearTimeout(turn.timer);
    turn.heartbeat = turn.typingHeartbeat = turn.timer = null;
  };

  return {
    pause(sessionId) {
      for (const turn of turns.values()) if (turn.sessionId === sessionId && turn.active) pause(turn);
    },
    async onStarted(input) {
      const turn = ensure(input);
      if (turn.sealed) return;
      turn.active = true;
      turn.heartbeat ??= setInterval(() => {
        if (Date.now() - turn.lastWrite >= 15_000) schedule(turn);
      }, 15_000);
      turn.heartbeat.unref?.();
      if (deps.feishu.sendChatAction) {
        void deps.feishu.sendChatAction(input.chatId, "typing").catch(() => undefined);
        if (!turn.typingHeartbeat) {
          turn.typingHeartbeat = setInterval(() => {
            if (turn.active && !turn.sealed) {
              void deps.feishu.sendChatAction?.(turn.chatId, "typing")?.catch(() => undefined);
            }
          }, 4_000);
          turn.typingHeartbeat.unref?.();
        }
      }
      if (turn.messageId) return;
      await enqueue(turn, async () => {
        if (turn.messageId || turn.sealed) return;
        const initial = turn.activity;
        turn.messageId = await deps.feishu.sendCard(
          turn.chatId,
          deps.cards.reply(turn.text || "…", "running", running(turn), turn.reasoning, meta(turn)),
        );
        turn.lastWrite = Date.now();
        void deps.feishu.onTurnLifecycle?.({
          phase: "started",
          chatId: turn.chatId,
          sessionId: turn.sessionId,
          turnId: turn.turnId,
          messageId: turn.messageId,
        })?.catch(() => undefined);
        if (turn.activity !== initial || turn.text || turn.reasoning) schedule(turn);
      });
    },

    onDelta(sessionId, turnId, delta) {
      append(sessionId, turnId, delta, "text");
    },

    onReasoningDelta(sessionId, turnId, delta) {
      append(sessionId, turnId, delta, "reasoning");
    },

    onSnapshot(sessionId, turnId, progress, activity) {
      const turn = turns.get(turnKey(sessionId, turnId));
      if (!turn || turn.sealed) return;
      turn.started = progress.started_at;
      if (progress.task) turn.task = progress.task;
      turn.executionId = progress.execution_id;
      turn.calls = progress.calls;
      turn.text = progress.text;
      turn.reasoning = progress.reasoning;
      turn.activity = activity;
      schedule(turn);
    },

    onActivity(sessionId, turnId, activity, event) {
      const turn = turns.get(turnKey(sessionId, turnId));
      if (!turn || turn.sealed) return;
      if (event) {
        if (event.seq <= turn.lastSeq) return;
        turn.lastSeq = event.seq;
        if (event.kind === "user_message" && !turn.task) {
          const content = (event.payload as { content?: string }).content;
          if (typeof content === "string") turn.task = Array.from(content.trim().split("\n")[0]!).slice(0, 80).join("");
        }
        const executionId = (event.payload as { execution_id?: string } | null)?.execution_id;
        if (event.kind === "execution_started") {
          turn.calls++;
          turn.executionId = executionId;
        }
        if (event.kind === "execution_finished") turn.executionId = null;
        if (event.kind === "progress_updated" && executionId && executionId !== turn.executionId) return;
        if (event.kind === "model_retry") {
          const retry = event.payload as { rollback?: boolean; text_bytes: number; reasoning_bytes: number };
          if (retry.rollback) {
            turn.text = Buffer.from(turn.text).toString("utf8", 0, retry.text_bytes);
            turn.reasoning = Buffer.from(turn.reasoning).toString("utf8", 0, retry.reasoning_bytes);
          }
        }
      } else if (turn.activity === activity) return;
      turn.activity = activity;
      schedule(turn);
    },

    async setLive(next) {
      live = next;
      for (const turn of turns.values()) {
        if (turn.timer) {
          clearTimeout(turn.timer);
          turn.timer = null;
        }
      }
      await Promise.all([...turns.values()].filter((turn) => turn.active && !turn.sealed && turn.messageId).map(repaint));
    },

    async refresh(sessionId, turnId) {
      const turn = turns.get(turnKey(sessionId, turnId));
      if (!turn || turn.sealed || !turn.active) return false;
      await repaint(turn);
      return true;
    },

    async onFinished(input) {
      const turn = ensure(input);
      if (turn.sealed) return;
      pause(turn);
      turn.sealed = true;
      turn.text = input.text;
      delete turn.activity;

      const status: ReplyStatus = input.ok ? "done" : "failed";
      const finalText = input.text || "…";
      const pages = replyPages(finalText);
      const hasAttachmentPath = pages.length > MAX_MULTI_CARDS && Boolean(deps.feishu.sendFile);
      const deliverChunks: string[] = hasAttachmentPath
        ? [
          ...pages.slice(0, 4),
          `${pages[4]!}\n\n---\n完整回复较长（共 ${pages.length} 段），已随附完整 Markdown 文件。`,
        ]
        : pages.length > MAX_MULTI_CARDS
          ? [finalText]
          : pages;
      const isMulti = deliverChunks.length > 1;
      const baseMeta = meta(turn);
      const doneTitle = turn.label
        ? `praxis · ${turn.label} · ${input.ok ? "已完成" : "失败"}`
        : (input.ok ? "praxis · 已完成" : "praxis · 失败");

      const sendChunkWithFallback = async (
        chunkText: string,
        chunkMeta: ReplyMeta,
        partIndex: number,
        fallbackText: string,
      ): Promise<string | null> => {
        const partReasoning = partIndex === 0 ? turn.reasoning : undefined;
        try {
          return await deps.feishu.sendCard(
            turn.chatId,
            deps.cards.reply(chunkText, status, undefined, partReasoning, chunkMeta),
          );
        } catch (err) {
          logError("reply.send.failed", err, { sessionId: turn.sessionId, turnId: turn.turnId, partIndex });
        }
        try {
          const sanitizedText = sanitizeMarkdownForFeishuCard(chunkText, { tablesAsCode: true });
          const sanitizedReasoning = partReasoning
            ? sanitizeMarkdownForFeishuCard(partReasoning, { tablesAsCode: true })
            : undefined;
          return await deps.feishu.sendCard(
            turn.chatId,
            deps.cards.reply(sanitizedText, status, undefined, sanitizedReasoning, chunkMeta),
          );
        } catch (err) {
          logError("reply.send.sanitized.failed", err, { sessionId: turn.sessionId, turnId: turn.turnId, partIndex });
        }
        if (partIndex === 0) {
          await notifyFinished(deps.feishu, turn.chatId, input.ok, fallbackText);
        } else {
          const textParts = splitMarkdownGreedy(fallbackText, { maxChars: 2600, maxBytes: 10_000 });
          for (const part of textParts) {
            await deps.feishu.sendText(turn.chatId, part);
          }
        }
        return null;
      };

      let attachmentSent = false;
      await enqueue(turn, async () => {
        const part0Text = deliverChunks[0]!;
        const part0Fallback = !isMulti && pages.length > MAX_MULTI_CARDS ? finalText : part0Text;
        const part0Meta: ReplyMeta = isMulti
          ? { ...baseMeta, part: { index: 0, total: deliverChunks.length } }
          : baseMeta;
        const part0Card = deps.cards.reply(part0Text, status, undefined, turn.reasoning, part0Meta);

        if (turn.messageId) {
          let updated = false;
          try {
            await deps.feishu.updateCard(turn.messageId, part0Card);
            updated = true;
          } catch (err) {
            logError("reply.finalize.update.failed", err, { sessionId: turn.sessionId, turnId: turn.turnId, attempt: 1 });
            await waitRetry();
            try {
              await deps.feishu.updateCard(turn.messageId, part0Card);
              updated = true;
            } catch (retryErr) {
              logError("reply.finalize.update.failed", retryErr, { sessionId: turn.sessionId, turnId: turn.turnId, attempt: 2 });
            }
          }
          if (!updated) {
            await deps.feishu.updateCard(
              turn.messageId,
              deps.cards.decisionDone(doneTitle, "回合已结束，完整结果见下方新消息。"),
            ).catch(() => undefined);
            turn.messageId = await sendChunkWithFallback(part0Text, part0Meta, 0, part0Fallback);
          }
        } else {
          turn.messageId = await sendChunkWithFallback(part0Text, part0Meta, 0, part0Fallback);
        }

        for (let i = 1; i < deliverChunks.length; i++) {
          const chunkText = deliverChunks[i]!;
          const partMeta: ReplyMeta = {
            ...baseMeta,
            part: { index: i, total: deliverChunks.length },
            continuation: true,
          };
          await sendChunkWithFallback(chunkText, partMeta, i, chunkText);
        }

        if (hasAttachmentPath && deps.feishu.sendFile) {
          try {
            await deps.feishu.sendFile(
              turn.chatId,
              `reply-${turn.turnId.slice(0, 8)}.md`,
              Buffer.from(finalText, "utf8"),
            );
            attachmentSent = true;
          } catch (err) {
            logError("reply.attachment.failed", err, { sessionId: turn.sessionId, turnId: turn.turnId });
          }
        }

        turn.lastWrite = Date.now();
      });

      void deps.feishu.onTurnLifecycle?.({
        phase: status,
        chatId: input.chatId,
        sessionId: input.sessionId,
        turnId: input.turnId,
        messageId: turn.messageId,
        text: input.text,
        ...(attachmentSent ? { attachmentSent: true } : {}),
      })?.catch(() => undefined);
      // Pagination reads the persisted turn. Keep only the completion marker.
      turn.text = turn.reasoning = "";
    },

    isSealed(sessionId, turnId) {
      return turns.get(turnKey(sessionId, turnId))?.sealed === true;
    },

    close() {
      for (const turn of turns.values()) pause(turn);
    },
  };
}
