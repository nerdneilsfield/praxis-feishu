import { afterEach, describe, expect, test, vi } from "vitest";
import { createCardBuilders } from "../server/cards.js";
import type { FeishuPort } from "../server/contracts.js";
import { createTurnCards } from "../server/live-replies.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("turn cards", () => {
  test("throttles deltas to one update a second and finalizes immediately", async () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const updated: string[] = [];
    const texts: string[] = [];
    const feishu: FeishuPort = {
      async sendText(_chatId, text) {
        texts.push(text);
      },
      async sendCard() {
        sent.push("card");
        return "om_card";
      },
      async updateCard(_id, card) {
        updated.push(JSON.stringify(card));
      },
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders() });
    await turns.onStarted({ sessionId: "s", turnId: "t", chatId: "c" });
    expect(sent).toEqual(["card"]);
    turns.onDelta("s", "t", "one");
    turns.onDelta("s", "t", " two");
    await vi.advanceTimersByTimeAsync(999);
    expect(updated).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(updated).toHaveLength(1);
    expect(updated[0]).toContain("one two");
    await turns.onFinished({ sessionId: "s", turnId: "t", chatId: "c", text: "final answer", ok: true });
    expect(updated.at(-1)).toContain("final answer");
    expect(texts).toEqual([]);
    turns.close();
  });

  test("follows the live tail, ticks while waiting and stops after completion", async () => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const turns = createTurnCards({ cards: createCardBuilders(), feishu: {
      async sendText() {}, async sendCard() { return "card"; },
      async updateCard(_, card) { writes.push(JSON.stringify(card)); },
    }});
    const target = {sessionId:"s",turnId:"t",chatId:"c"};
    await turns.onStarted(target);
    const text = "开头" + "x".repeat(3600) + "结尾";
    turns.onDelta("s","t",text);
    await vi.advanceTimersByTimeAsync(1000);
    expect(writes.at(-1)).toContain("结尾");
    expect(writes.at(-1)).not.toContain("开头");
    await vi.advanceTimersByTimeAsync(30001);
    expect(writes.at(-1)).toContain("30s");
    await turns.onFinished({...target,ok:true,text});
    expect(writes.at(-1)).toContain("下一页");
    expect(writes.at(-1)).toContain("开头");
    const count = writes.length;
    await vi.advanceTimersByTimeAsync(60000);
    expect(writes.length).toBe(count);
  });

  test("manual mode: deltas do not write; 刷新 repaints, finish writes the final card", async () => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const feishu: FeishuPort = {
      async sendText() {},
      async sendCard(_chatId, card) {
        writes.push(JSON.stringify(card));
        return "om_card";
      },
      async updateCard(_id, card) {
        writes.push(JSON.stringify(card));
      },
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders() });
    await turns.onStarted({ sessionId: "s", turnId: "t", chatId: "c" });
    await turns.setLive(false);
    expect(writes).toHaveLength(2);
    expect(writes[1]).toContain("手动刷新");
    turns.onDelta("s", "t", "partial");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(writes).toHaveLength(2);
    expect(await turns.refresh("s", "t")).toBe(true);
    expect(writes).toHaveLength(3);
    expect(writes[2]).toContain("partial");
    expect(writes[2]).not.toBe(writes[1]);
    await turns.onFinished({ sessionId: "s", turnId: "t", chatId: "c", text: "final", ok: true });
    expect(writes.at(-1)).toContain("final");
    expect(await turns.refresh("s", "t")).toBe(false);
    turns.close();
  });

  test("accumulates reasoning_delta into the card and preserves it on finish", async () => {
    vi.useFakeTimers();
    const updated: string[] = [];
    const feishu: FeishuPort = {
      async sendText() {},
      async sendCard() {
        return "om_card";
      },
      async updateCard(_id, card) {
        updated.push(JSON.stringify(card));
      },
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders() });
    await turns.onStarted({ sessionId: "s", turnId: "t", chatId: "c" });
    turns.onReasoningDelta("s", "t", "think ");
    turns.onReasoningDelta("s", "t", "more");
    await vi.advanceTimersByTimeAsync(1000);
    expect(updated).toHaveLength(1);
    expect(updated[0]).toContain("collapsible_panel");
    expect(updated[0]).toContain("思考 · 10 字");
    expect(updated[0]).toContain("think more");

    await turns.onFinished({ sessionId: "s", turnId: "t", chatId: "c", text: "final answer", ok: true });
    expect(updated.at(-1)).toContain("collapsible_panel");
    expect(updated.at(-1)).toContain("think more");
    expect(updated.at(-1)).toContain("final answer");
    turns.close();
  });

  test("isolates identical turnId across sessions and renders activity metadata", async () => {
    vi.useFakeTimers();
    const updates: Array<{ id: string; card: string }> = [];
    let nextId = 0;
    const feishu: FeishuPort = {
      async sendText() {},
      async sendCard() {
        nextId += 1;
        return `om_${nextId}`;
      },
      async updateCard(id, card) {
        updates.push({ id, card: JSON.stringify(card) });
      },
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders() });
    await turns.onStarted({ sessionId: "sess-a", turnId: "t1", chatId: "c", label: "alpha" });
    await turns.onStarted({ sessionId: "sess-b", turnId: "t1", chatId: "c", label: "beta" });

    turns.onDelta("sess-a", "t1", "from-a");
    turns.onDelta("sess-b", "t1", "from-b");
    turns.onActivity("sess-b", "t1", "正在运行 shell: npm test");
    await vi.advanceTimersByTimeAsync(1000);

    const aUpdates = updates.filter((u) => u.id === "om_1");
    const bUpdates = updates.filter((u) => u.id === "om_2");
    expect(aUpdates.at(-1)?.card).toContain("from-a");
    expect(aUpdates.at(-1)?.card).not.toContain("from-b");
    expect(bUpdates.at(-1)?.card).toContain("from-b");
    expect(bUpdates.at(-1)?.card).toContain("正在运行 shell: npm test");
    expect(bUpdates.at(-1)?.card).toContain("beta");

    await turns.onFinished({ sessionId: "sess-a", turnId: "t1", chatId: "c", text: "done-a", ok: true, label: "alpha" });
    expect(turns.isSealed("sess-a", "t1")).toBe(true);
    expect(turns.isSealed("sess-b", "t1")).toBe(false);
    await turns.onFinished({ sessionId: "sess-b", turnId: "t1", chatId: "c", text: "done-b", ok: true, label: "beta" });
    expect(turns.isSealed("sess-b", "t1")).toBe(true);
    turns.close();
  });

  test("honors custom writeIntervalMs, sendChatAction typing heartbeat, and onTurnLifecycle hooks", async () => {
    vi.useFakeTimers();
    const updated: string[] = [];
    const actions: string[] = [];
    const lifecycle: Array<{ phase: string; messageId?: string | null; text?: string }> = [];
    const port: FeishuPort = {
      writeIntervalMs: 1500,
      async sendText() {},
      async sendCard() { return "tg_1"; },
      async updateCard(_id, card) { updated.push(JSON.stringify(card)); },
      async sendChatAction(_chatId, action) { actions.push(action); },
      async onTurnLifecycle(event) { lifecycle.push({ phase: event.phase, messageId: event.messageId, text: event.text }); },
    };
    const turns = createTurnCards({ feishu: port, cards: createCardBuilders() });
    await turns.onStarted({ sessionId: "s", turnId: "t", chatId: "10001" });
    expect(actions).toEqual(["typing"]);
    expect(lifecycle).toEqual([{ phase: "started", messageId: "tg_1", text: undefined }]);

    turns.onDelta("s", "t", "hello");
    await vi.advanceTimersByTimeAsync(1499);
    expect(updated).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(updated).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(4000);
    expect(actions.length).toBeGreaterThanOrEqual(2);

    await turns.onFinished({ sessionId: "s", turnId: "t", chatId: "10001", text: "done text", ok: true });
    expect(lifecycle.at(-1)).toEqual({ phase: "done", messageId: "tg_1", text: "done text" });
    const countAfterFinish = actions.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(actions.length).toBe(countAfterFinish);
    turns.close();
  });
});
