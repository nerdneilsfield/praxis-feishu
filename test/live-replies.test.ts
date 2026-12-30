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
    const beforeHeartbeat = writes.length;
    await advanceTimers(29001); // 1 s for the first update plus 29 s to reach the second tick.
    expect(writes.length).toBeGreaterThan(beforeHeartbeat);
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
    expect(sentCards[4]).toContain("完整 Markdown 文件将另行发送");
    expect(sentCards[4]).toContain("从此分叉");
    expect(files).toHaveLength(1);
    expect(files[0]!.name).toBe("reply-turn-123.md");
    expect(files[0]!.content).toBe(hugeText);
    expect(lifecycle.at(-1)).toEqual({ phase: "done", attachmentSent: true });
    turns.close();
  });

  test("streaming 230099 error immediately retries once with sanitization and updates lastWrite (no tight loop)", async () => {
    jest.useFakeTimers();
    const updates: string[] = [];
    let rejectAll = false;
    const feishu: FeishuPort = {
      async sendText() {},
      async sendCard() { return "om_stream"; },
      async updateCard(_id, card) {
        const json = JSON.stringify(card);
        updates.push(json);
        if (rejectAll || json.includes("<bad>")) {
          throw Object.assign(new Error("230099 invalid markdown"), { code: "format_error" });
        }
      },
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders(), retryDelayMs: 0 });
    await turns.onStarted({ sessionId: "s", turnId: "t", chatId: "c" });
    turns.onDelta("s", "t", "hello <bad> world");
    await advanceTimers(1000);
    // Immediate single retry succeeds in sanitized mode at t=1000ms.
    expect(updates).toHaveLength(2);
    expect(updates[0]).toContain("<bad>");
    expect(updates[1]).toContain("&lt;bad>");

    // No extra timer loop after successful immediate retry.
    await advanceTimers(2000);
    expect(updates).toHaveLength(2);

    // Subsequent delta stays in sanitized streaming mode.
    turns.onDelta("s", "t", " <more>");
    await advanceTimers(1000);
    expect(updates).toHaveLength(3);
    expect(updates[2]).toContain("&lt;more>");

    // Even if sanitized card also fails, it must not enter a tight loop.
    rejectAll = true;
    turns.onDelta("s", "t", " <again>");
    await advanceTimers(1000);
    expect(updates).toHaveLength(4);
    await advanceTimers(2000);
    expect(updates).toHaveLength(4);
    turns.close();
  });

  test("manual refresh() and setLive() recover from 230099 immediately when live === false", async () => {
    const updates: string[] = [];
    const feishu: FeishuPort = {
      async sendText() {},
      async sendCard() { return "om_manual"; },
      async updateCard(_id, card) {
        const json = JSON.stringify(card);
        updates.push(json);
        if (json.includes("<bad>")) {
          throw Object.assign(new Error("230099 invalid markdown"), { code: "format_error" });
        }
      },
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders(), live: false, retryDelayMs: 0 });
    await turns.onStarted({ sessionId: "s", turnId: "t", chatId: "c" });
    turns.onDelta("s", "t", "manual <bad> text");
    expect(await turns.refresh("s", "t")).toBe(true);
    expect(updates).toHaveLength(2);
    expect(updates[0]).toContain("<bad>");
    expect(updates[1]).toContain("&lt;bad>");

    // setLive(true) also stays sanitized and succeeds.
    await turns.setLive(true);
    expect(updates).toHaveLength(3);
    expect(updates[2]).toContain("&lt;bad>");
    turns.close();
  });

  test("keeps reasoning raw in normal cards (un-inflated header) and sanitizes reasoning only on 230099 fallback", async () => {
    const sent: string[] = [];
    const updated: string[] = [];
    let failRaw = false;
    const feishu: FeishuPort = {
      async sendText() {},
      async sendCard(_chatId, card) {
        const json = JSON.stringify(card);
        if (failRaw && json.includes("<think>")) {
          throw Object.assign(new Error("230099"), { code: "format_error" });
        }
        sent.push(json);
        return `om_${sent.length}`;
      },
      async updateCard(_id, card) {
        const json = JSON.stringify(card);
        if (failRaw && json.includes("<think>")) {
          throw Object.assign(new Error("230099"), { code: "format_error" });
        }
        updated.push(json);
      },
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders(), retryDelayMs: 0 });
    await turns.onStarted({ sessionId: "s", turnId: "t-raw", chatId: "c" });
    const rawReasoning = "Think <tag>";
    turns.onReasoningDelta("s", "t-raw", rawReasoning);
    await turns.onFinished({ sessionId: "s", turnId: "t-raw", chatId: "c", text: "done", ok: true });
    expect(updated.at(-1)).toContain(`思考 · ${rawReasoning.length} 字`);
    expect(updated.at(-1)).toContain("Think <tag>");

    // On 230099 fallback, reasoning is sanitized with tablesAsCode.
    failRaw = true;
    await turns.onStarted({ sessionId: "s", turnId: "t-san", chatId: "c" });
    turns.onReasoningDelta("s", "t-san", "Check <think>\n\n| a | b |\n| --- | --- |\n| 1 | 2 |");
    await turns.onFinished({ sessionId: "s", turnId: "t-san", chatId: "c", text: "done", ok: true });
    expect(updated.at(-1)).toContain("&lt;think>");
    expect(updated.at(-1)).toContain("```text");
    turns.close();
  });

  test("sendChunkWithFallback adjusts part.index/part.total monotonically when sanitization splits multi-card chunks", async () => {
    const sentTitles: string[] = [];
    const sentCards: string[] = [];
    const feishu: FeishuPort = {
      async sendText() {},
      async sendCard(_chatId, card) {
        const json = JSON.stringify(card);
        if (json.includes("<") && !json.includes("&lt;")) {
          throw Object.assign(new Error("230099 raw angle"), { code: "format_error" });
        }
        sentCards.push(json);
        sentTitles.push(((card.header as { title: { content: string } }).title).content);
        return `om_${sentCards.length}`;
      },
      async updateCard() {},
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders(), retryDelayMs: 0 });

    // Chunk 0 fits 1 card raw (1200 chars), but expands to 4800 chars when '<' -> '&lt;' and splits into 2 sub-chunks;
    // Chunk 1 stays 1 card. Total should be 1/3, 2/3, 3/3 (no duplicate 2/3 or shrinking 2/2).
    const chunk0 = "<".repeat(1200);
    const chunk1 = "SECOND_CHUNK " + "b".repeat(1600);
    await turns.onFinished({
      sessionId: "s",
      turnId: "t-split0",
      chatId: "c",
      text: `${chunk0}\n\n${chunk1}`,
      ok: true,
    });
    expect(sentTitles).toEqual([
      "praxis · 已完成 (1/3)",
      "praxis · 续 (2/3)",
      "praxis · 续 (3/3)",
    ]);
    expect(sentCards[0]).not.toContain("preview_fork");
    expect(sentCards[1]).not.toContain("preview_fork");
    expect(sentCards[2]).toContain("preview_fork");

    // Case 2: Chunk 0 succeeds (1/3), Chunk 1 splits into 2 sub-chunks -> 2/4, 3/4, then Chunk 2 -> 4/4.
    sentTitles.length = 0;
    sentCards.length = 0;
    const c0 = "FIRST_CHUNK " + "a".repeat(2200);
    const c1 = "<".repeat(1200);
    const c2 = "THIRD_CHUNK " + "c".repeat(1600);
    await turns.onFinished({
      sessionId: "s",
      turnId: "t-split1",
      chatId: "c",
      text: `${c0}\n\n${c1}\n\n${c2}`,
      ok: true,
    });
    expect(sentTitles).toEqual([
      "praxis · 已完成 (1/3)",
      "praxis · 续 (2/4)",
      "praxis · 续 (3/4)",
      "praxis · 续 (4/4)",
    ]);
    expect(sentCards[1]).not.toContain("preview_fork");
    expect(sentCards[2]).not.toContain("preview_fork");
    expect(sentCards[3]).toContain("preview_fork");
    turns.close();
  });

  test("onFinished rebuilds part-0 with sanitization on 230099 and updates original message in-place (splitting overflow if needed)", async () => {
    const sentCards: string[] = [];
    const updatedCards: string[] = [];
    const feishu: FeishuPort = {
      async sendText() {},
      async sendCard(_chatId, card) {
        const json = JSON.stringify(card);
        sentCards.push(json);
        return `om_${sentCards.length}`;
      },
      async updateCard(_id, card) {
        const json = JSON.stringify(card);
        updatedCards.push(json);
        if (json.includes("| col1 |") && !json.includes("```text")) {
          throw Object.assign(new Error("230099 card validation"), {
            response: { data: { code: 230099, msg: "card validation failed" } },
          });
        }
      },
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders(), retryDelayMs: 0 });
    await turns.onStarted({ sessionId: "s", turnId: "t", chatId: "c" });
    const text = "Result <int>:\n\n| col1 | col2 |\n| --- | --- |\n| a | b |";
    await turns.onFinished({ sessionId: "s", turnId: "t", chatId: "c", text, ok: true });

    expect(sentCards).toHaveLength(1); // original running card only — updated in-place!
    expect(updatedCards).toHaveLength(2); // 1st raw attempt fails 230099 -> 2nd sanitized update succeeds in-place
    expect(updatedCards[1]).toContain("```text");
    expect(updatedCards[1]).toContain("&lt;int>");
    turns.close();
  });

  test("sendChunkWithFallback splits sanitized output if < -> &lt; expansion exceeds byte limit, and includes reasoning in text fallback", async () => {
    const sentCards: string[] = [];
    const texts: string[] = [];
    const feishu: FeishuPort = {
      async sendText(_chatId, text) {
        texts.push(text);
      },
      async sendCard(_chatId, card) {
        const json = JSON.stringify(card);
        if (Buffer.byteLength(json, "utf8") > 28_000) {
          throw new Error("230099 exceeds 30KB");
        }
        if (json.includes("<")) {
          throw new Error("230099 raw angle");
        }
        sentCards.push(json);
        return `om_${sentCards.length}`;
      },
      async updateCard() {},
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders(), retryDelayMs: 0 });
    // 2550 '<' chars fits within CARD_TEXT_LIMIT (2600) raw, but expands to 10200 chars/bytes (&lt;) > 10000 byte limit!
    const manyAngles = "<".repeat(2550);
    await turns.onFinished({ sessionId: "s", turnId: "t-exp", chatId: "c", text: manyAngles, ok: true });
    expect(texts).toEqual([]);
    expect(sentCards.length).toBeGreaterThanOrEqual(2);

    // When all cards fail (both raw and sanitized), plain text fallback preserves compact reasoning summary.
    const alwaysFailFeishu: FeishuPort = {
      async sendText(_chatId, text) {
        texts.push(text);
      },
      async sendCard() {
        throw new Error("card rejected");
      },
      async updateCard() {},
    };
    const turns2 = createTurnCards({ feishu: alwaysFailFeishu, cards: createCardBuilders(), retryDelayMs: 0 });
    await turns2.onStarted({ sessionId: "s2", turnId: "t2", chatId: "c" }).catch(() => undefined);
    // Simulate reasoning directly via onSnapshot + onFinished when initial sendCard succeeded
    const texts2: string[] = [];
    const turns3 = createTurnCards({
      feishu: {
        async sendText(_chatId, text) { texts2.push(text); },
        async sendCard(_chatId, card) {
          if (JSON.stringify(card).includes("RUNNING") || JSON.stringify(card).includes("进行中")) return "om_r";
          throw new Error("card rejected");
        },
        async updateCard() { throw new Error("patch rejected"); },
      },
      cards: createCardBuilders(),
      retryDelayMs: 0,
    });
    await turns3.onStarted({ sessionId: "s3", turnId: "t3", chatId: "c" });
    turns3.onReasoningDelta("s3", "t3", "step-by-step analysis");
    await turns3.onFinished({ sessionId: "s3", turnId: "t3", chatId: "c", text: "final output", ok: true });
    expect(texts2.join("\n")).toContain("思考摘要");
    expect(texts2.join("\n")).toContain("step-by-step analysis");
    expect(texts2.join("\n")).toContain("final output");
    turns.close();
    turns2.close();
    turns3.close();
  });

  test("notifies user via sendText when >6 page .md file attachment upload fails", async () => {
    const texts: string[] = [];
    const feishu: FeishuPort = {
      async sendText(_chatId, text) {
        texts.push(text);
      },
      async sendCard() { return "om_1"; },
      async updateCard() {},
      async sendFile() {
        throw new Error("upload failed");
      },
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders(), retryDelayMs: 0 });
    const chunks = Array.from({ length: 8 }, (_, i) => `CHUNK_${i + 1} ` + "z".repeat(2200));
    await turns.onFinished({ sessionId: "s", turnId: "turn-fail-file", chatId: "c", text: chunks.join("\n\n"), ok: true });
    expect(texts.some((t) => t.includes("附件上传失败") && t.includes("/outline"))).toBe(true);
    turns.close();
  });

  test("does not leak heartbeat or typingHeartbeat timers when initial sendCard fails in onStarted", async () => {
    jest.useFakeTimers();
    const actions: string[] = [];
    const updates: string[] = [];
    const feishu: FeishuPort = {
      async sendText() {},
      async sendCard() { throw new Error("initial send failed"); },
      async updateCard(_id, card) { updates.push(JSON.stringify(card)); },
      async sendChatAction(_chatId, action) { actions.push(action); },
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders(), retryDelayMs: 0 });
    await expect(turns.onStarted({ sessionId: "s", turnId: "t", chatId: "c" })).rejects.toThrow("initial send failed");
    await advanceTimers(60_000);
    expect(actions).toEqual([]);
    expect(updates).toEqual([]);
    turns.close();
  });

  test("evicts oldest sealed turns when turns Map exceeds 500", async () => {
    const feishu: FeishuPort = {
      async sendText() {},
      async sendCard() { return "om_1"; },
      async updateCard() {},
    };
    const turns = createTurnCards({ feishu, cards: createCardBuilders(), retryDelayMs: 0 });
    for (let i = 0; i < 505; i += 1) {
      await turns.onFinished({ sessionId: "s", turnId: `t_${i}`, chatId: "c", text: "ok", ok: true });
    }
    expect(turns.isSealed("s", "t_0")).toBe(false);
    expect(turns.isSealed("s", "t_4")).toBe(false);
    expect(turns.isSealed("s", "t_5")).toBe(true);
    expect(turns.isSealed("s", "t_504")).toBe(true);
    turns.close();
  });
});
