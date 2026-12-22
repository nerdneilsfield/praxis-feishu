import { describe, expect, test } from "bun:test";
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

  test("delivers complete long text across chunked sendText messages without 500-char truncation", async () => {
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
    const turns = createTurnCards({ feishu, cards: createCardBuilders(), retryDelayMs: 0 });
    const longParagraphs = [
      "第一段：" + "中文内容".repeat(400),
      "第二段：" + "详细说明".repeat(400),
      "END_MARKER",
    ].join("\n\n");
    await turns.onFinished({ chatId: "c", sessionId: "s", turnId: "t2", ok: true, text: longParagraphs });
    expect(texts.length).toBeGreaterThanOrEqual(2);
    const combined = texts.join("\n");
    expect(combined).not.toContain("已截断");
    expect(combined).toContain("第一段：");
    expect(combined).toContain("第二段：");
    expect(combined).toContain("END_MARKER");
  });
});
