import { describe, expect, test } from "vitest";
import type { FeishuPort } from "../server/contracts.js";
import { createTurnCards } from "../server/live-replies.js";
import { createCardBuilders } from "../server/cards.js";

describe("notifyFinished", () => {
  test("delivers text when the final card cannot be sent", async () => {
    const texts: string[] = [];
    const feishu: FeishuPort = {
      async sendText(_chat, text) {
        texts.push(text);
      },
      async sendCard() {
        throw new Error("send failed");
      },
      async updateCard() {},
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders() });
    await turns.onFinished({ chatId: "c", sessionId: "s", turnId: "t", ok: false, text: "boom" });
    expect(texts).toEqual(["回合失败\nboom"]);
  });
});
