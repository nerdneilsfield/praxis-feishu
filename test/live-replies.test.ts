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
});
