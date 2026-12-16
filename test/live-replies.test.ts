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
    turns.onDelta("t", "one");
    turns.onDelta("t", " two");
    await vi.advanceTimersByTimeAsync(999);
    expect(updated).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(updated).toHaveLength(1);
    expect(updated[0]).toContain("one two");
    await turns.onFinished({ sessionId: "s", turnId: "t", chatId: "c", text: "final answer", ok: true });
    expect(updated.at(-1)).toContain("final answer");
    expect(texts[0]).toContain("回合结束");
    expect(texts[0]).toContain("final answer");
    turns.close();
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
    turns.onDelta("t", "partial");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(writes).toHaveLength(2);
    expect(await turns.refresh("t")).toBe(true);
    expect(writes).toHaveLength(3);
    expect(writes[2]).toContain("partial");
    expect(writes[2]).not.toBe(writes[1]);
    await turns.onFinished({ sessionId: "s", turnId: "t", chatId: "c", text: "final", ok: true });
    expect(writes.at(-1)).toContain("final");
    expect(await turns.refresh("t")).toBe(false);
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
    turns.onReasoningDelta("t", "think ");
    turns.onReasoningDelta("t", "more");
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
});
