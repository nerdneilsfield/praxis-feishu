import { afterEach, describe, expect, jest, test } from "bun:test";
import { createCardBuilders } from "../server/cards.js";
import type { FeishuPort } from "../server/contracts.js";
import { createTurnCards } from "../server/live-replies.js";

afterEach(() => {
  jest.useRealTimers();
});

async function advanceTimers(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe("turn cards", () => {
  test("throttles deltas to one update a second and finalizes immediately", async () => {
    jest.useFakeTimers();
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
    await advanceTimers(999);
    expect(updated).toHaveLength(0);
    await advanceTimers(1);
    expect(updated).toHaveLength(1);
    expect(updated[0]).toContain("one two");
    await turns.onFinished({ sessionId: "s", turnId: "t", chatId: "c", text: "final answer", ok: true });
    expect(updated.at(-1)).toContain("final answer");
    expect(texts).toEqual([]);
    turns.close();
  });

  test("follows the live tail, ticks while waiting and stops after completion", async () => {
    jest.useFakeTimers();
    const writes: string[] = [];
    const sent: string[] = [];
    const turns = createTurnCards({ cards: createCardBuilders(), feishu: {
      async sendText() {},
      async sendCard(_, card) { sent.push(JSON.stringify(card)); return "card"; },
      async updateCard(_, card) { writes.push(JSON.stringify(card)); },
    }});
    const target = {sessionId:"s",turnId:"t",chatId:"c"};
    await turns.onStarted(target);
    const text = "开头" + "x".repeat(3600) + "结尾";
    turns.onDelta("s","t",text);
    await advanceTimers(1000);
    expect(writes.at(-1)).toContain("结尾");
    expect(writes.at(-1)).not.toContain("开头");
    await advanceTimers(30001);
    expect(writes.at(-1)).toContain("30s");
    await turns.onFinished({...target,ok:true,text});
    expect(writes.at(-1)).toContain("(1/2)");
    expect(writes.at(-1)).toContain("开头");
    expect(writes.at(-1)).not.toContain("下一页");
    expect(sent.at(-1)).toContain("续 (2/2)");
    expect(sent.at(-1)).toContain("结尾");
    const count = writes.length;
    await advanceTimers(60000);
    expect(writes.length).toBe(count);
  });

  test("manual mode: deltas do not write; 刷新 repaints, finish writes the final card", async () => {
    jest.useFakeTimers();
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
    await advanceTimers(5_000);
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
    jest.useFakeTimers();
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
    await advanceTimers(1000);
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
    jest.useFakeTimers();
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
    await advanceTimers(1000);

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
    jest.useFakeTimers();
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
    await advanceTimers(1499);
    expect(updated).toHaveLength(0);
    await advanceTimers(1);
    expect(updated).toHaveLength(1);

    await advanceTimers(4000);
    expect(actions.length).toBeGreaterThanOrEqual(2);

    await turns.onFinished({ sessionId: "s", turnId: "t", chatId: "10001", text: "done text", ok: true });
    expect(lifecycle.at(-1)).toEqual({ phase: "done", messageId: "tg_1", text: "done text" });
    const countAfterFinish = actions.length;
    await advanceTimers(10_000);
    expect(actions.length).toBe(countAfterFinish);
    turns.close();
  });

  test("delivers multi-part reply across cards with reasoning only on part 1 and fork buttons only on final card", async () => {
    const sentCards: string[] = [];
    const updatedCards: string[] = [];
    const feishu: FeishuPort = {
      async sendText() {},
      async sendCard(_chatId, card) {
        sentCards.push(JSON.stringify(card));
        return `om_${sentCards.length}`;
      },
      async updateCard(_id, card) {
        updatedCards.push(JSON.stringify(card));
      },
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders(), retryDelayMs: 0 });
    await turns.onStarted({ sessionId: "s", turnId: "t", chatId: "c", label: "alpha" });
    turns.onReasoningDelta("s", "t", "my reasoning step");
    const longText = [
      "PART_1 " + "a".repeat(2200),
      "PART_2 " + "b".repeat(2200),
      "PART_3 " + "c".repeat(1200),
    ].join("\n\n");
    await turns.onFinished({ sessionId: "s", turnId: "t", chatId: "c", text: longText, ok: true, label: "alpha" });

    // Initial running card + 2 continuation cards
    expect(sentCards).toHaveLength(3);
    const part1 = updatedCards.at(-1)!;
    const part2 = sentCards[1]!;
    const part3 = sentCards[2]!;

    expect(part1).toContain("praxis · alpha · 已完成 (1/3)");
    expect(part1).toContain("collapsible_panel");
    expect(part1).not.toContain("preview_fork");

    expect(part2).toContain("praxis · alpha · 续 (2/3)");
    expect(part2).not.toContain("collapsible_panel");
    expect(part2).not.toContain("preview_fork");

    expect(part3).toContain("praxis · alpha · 续 (3/3)");
    expect(part3).not.toContain("collapsible_panel");
    expect(part3).toContain("从此分叉");
    expect(part3).toContain("从此重新提问");
    turns.close();
  });

  test("updateCard fails twice -> closes old card with decisionDone and sends fresh card", async () => {
    const sentCards: string[] = [];
    const updatedCards: string[] = [];
    const feishu: FeishuPort = {
      async sendText() {},
      async sendCard(_chatId, card) {
        sentCards.push(JSON.stringify(card));
        return `om_${sentCards.length}`;
      },
      async updateCard(_id, card) {
        const json = JSON.stringify(card);
        updatedCards.push(json);
        if (!json.includes("回合已结束，完整结果见下方新消息。")) {
          throw new Error("PATCH failed: 230020");
        }
      },
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders(), retryDelayMs: 0 });
    await turns.onStarted({ sessionId: "s", turnId: "t", chatId: "c" });
    await turns.onFinished({ sessionId: "s", turnId: "t", chatId: "c", text: "fresh delivery", ok: true });

    expect(updatedCards).toHaveLength(3); // 2 failed final updates + 1 decisionDone cleanup
    expect(updatedCards[2]).toContain("回合已结束，完整结果见下方新消息。");
    expect(sentCards).toHaveLength(2); // 1 initial running + 1 fresh finalized card
    expect(sentCards[1]).toContain("fresh delivery");
    expect(sentCards[1]).toContain("已完成");
    turns.close();
  });

  test("sendCard rejects raw table (230099) -> retries with tablesAsCode sanitized card and succeeds", async () => {
    const sentCards: string[] = [];
    const texts: string[] = [];
    let failRawTable = true;
    const feishu: FeishuPort = {
      async sendText(_chatId, text) {
        texts.push(text);
      },
      async sendCard(_chatId, card) {
        const json = JSON.stringify(card);
        sentCards.push(json);
        if (failRawTable && json.includes("| col1 | col2 |")) {
          if (!json.includes("```text")) {
            throw new Error("230099 invalid table");
          }
        }
        return `om_${sentCards.length}`;
      },
      async updateCard() {},
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders(), retryDelayMs: 0 });
    const tableMd = "Result <int>:\n\n| col1 | col2 |\n| --- | --- |\n| a | b |";
    await turns.onFinished({ sessionId: "s", turnId: "t", chatId: "c", text: tableMd, ok: true });

    expect(texts).toEqual([]);
    expect(sentCards).toHaveLength(2);
    expect(sentCards[1]).toContain("```text");
    expect(sentCards[1]).toContain("&lt;int>");
    turns.close();
  });

  test("falls back to full chunked sendText when all card sends fail", async () => {
    const texts: string[] = [];
    const feishu: FeishuPort = {
      async sendText(_chatId, text) {
        texts.push(text);
      },
      async sendCard() {
        throw new Error("card rejected");
      },
      async updateCard() {},
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders(), retryDelayMs: 0 });
    const longText = [
      "SECTION_A " + "x".repeat(2200),
      "SECTION_B " + "y".repeat(2200) + " END_OF_REPLY",
    ].join("\n\n");
    await turns.onFinished({ sessionId: "s", turnId: "t", chatId: "c", text: longText, ok: true });

    expect(texts.length).toBeGreaterThanOrEqual(2);
    const joined = texts.join("\n");
    expect(joined).not.toContain("已截断");
    expect(joined).toContain("SECTION_A");
    expect(joined).toContain("SECTION_B");
    expect(joined).toContain("END_OF_REPLY");
    turns.close();
  });

  test("caps >6 chunks at 5 cards + .md file attachment and sets attachmentSent in lifecycle", async () => {
    const sentCards: string[] = [];
    const files: Array<{ name: string; content: string }> = [];
    const lifecycle: Array<{ phase: string; attachmentSent?: boolean }> = [];
    const feishu: FeishuPort = {
      async sendText() {},
      async sendCard(_chatId, card) {
        sentCards.push(JSON.stringify(card));
        return `om_${sentCards.length}`;
      },
      async updateCard() {},
      async sendFile(_chatId, fileName, source) {
        files.push({ name: fileName, content: source.toString("utf8") });
      },
      async onTurnLifecycle(event) {
        lifecycle.push({
          phase: event.phase,
          ...(event.attachmentSent !== undefined ? { attachmentSent: event.attachmentSent } : {}),
        });
      },
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders(), retryDelayMs: 0 });
    const chunks = Array.from({ length: 8 }, (_, i) => `CHUNK_${i + 1} ` + "z".repeat(2200));
    const hugeText = chunks.join("\n\n");
    await turns.onFinished({ sessionId: "s", turnId: "turn-12345678", chatId: "c", text: hugeText, ok: true });

    expect(sentCards).toHaveLength(5);
    expect(sentCards[0]).toContain("(1/5)");
    expect(sentCards[4]).toContain("续 (5/5)");
    expect(sentCards[4]).toContain("已随附完整 Markdown 文件");
    expect(sentCards[4]).toContain("从此分叉");
    expect(files).toHaveLength(1);
    expect(files[0]!.name).toBe("reply-turn-123.md");
    expect(files[0]!.content).toBe(hugeText);
    expect(lifecycle.at(-1)).toEqual({ phase: "done", attachmentSent: true });
    turns.close();
  });
});
