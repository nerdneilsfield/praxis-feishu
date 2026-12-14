import { describe, expect, test } from "vitest";
import type { FeishuPort } from "../server/contracts.js";
import { notifyFinished } from "../server/notifications.js";

describe("notifyFinished", () => {
  test("sends a separate completion line", async () => {
    const texts: string[] = [];
    const feishu: FeishuPort = {
      async sendText(_chat, text) {
        texts.push(text);
      },
      async sendCard() {
        return "om";
      },
      async updateCard() {},
    };
    await notifyFinished(feishu, "c", false, "boom");
    expect(texts).toEqual(["回合失败\nboom"]);
  });
});
