import { describe, expect, test } from "bun:test";
import { createCardBuilders } from "../server/cards.js";
import type { CardAction, FeishuCard, FeishuPort, Store } from "../server/contracts.js";
import { emptyState } from "../server/contracts.js";
import type { RpcClient } from "../server/rpc.js";
import { RpcCallError } from "../server/rpc.js";
import { createSession } from "../server/session.js";

function memoryStore(): Store & { state: ReturnType<typeof emptyState> } {
  const state = emptyState();
  return {
    state,
    async load() {
      return structuredClone(state);
    },
    async save(next) {
      state.version = next.version;
      state.cursor = next.cursor;
      state.sessions = structuredClone(next.sessions);
      state.watched = structuredClone(next.watched);
      state.liveRefresh = next.liveRefresh;
      state.behavior = next.behavior;
    },
  };
}

function recordingFeishu() {
  const texts: string[] = [];
  const cards: FeishuCard[] = [];
  let n = 0;
  const port: FeishuPort = {
    async sendText(_chat, text) {
      texts.push(text);
    },
    async sendCard(_chat, card) {
      cards.push(card);
      n += 1;
      return `om_${n}`;
    },
    async updateCard() {},
  };
  return { port, texts, cards };
}

function findButtons(node: unknown, out: Array<{ label: string; value: Record<string, unknown> }> = []) {
  if (Array.isArray(node)) {
    for (const item of node) findButtons(item, out);
    return out;
  }
  if (!node || typeof node !== "object") return out;
  const obj = node as Record<string, unknown>;
  if (obj.tag === "button" && Array.isArray(obj.behaviors)) {
    const label = ((obj.text as Record<string, unknown> | undefined)?.content as string | undefined) ?? "";
    const first = obj.behaviors[0] as Record<string, unknown> | undefined;
    if (first?.value && typeof first.value === "object") {
      out.push({ label, value: first.value as Record<string, unknown> });
    }
  }
  for (const val of Object.values(obj)) findButtons(val, out);
  return out;
}

function stripRevision(value: Record<string, unknown>): CardAction {
  const { revision: _rev, ...rest } = value;
  return rest as unknown as CardAction;
}

function fakeRpc(handlers: Record<string, (params: unknown) => unknown>) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const client: RpcClient = {
    async call<T>(method: string, params?: unknown): Promise<T> {
      calls.push({ method, params });
      if (handlers[method]) return handlers[method](params) as T;
      if (method === "initialize") return { protocol: 1, version: "t", build: "b", build_match: true, pid: 1 } as T;
      if (method === "workspace/list") return { workspaces: ["/ws/a", "/ws/b"] } as T;
      if (method === "turn/start") {
        const body = params as { session_id?: string | null };
        return { session_id: body.session_id ?? "sess-a", turn_id: "turn-1", created: !body.session_id } as T;
      }
      if (method === "inbox/queue") return { seq: 1, turn_id: null } as T;
      return {} as T;
    },
    async subscribe() {
      return { id: "1", async unsubscribe() {} };
    },
    onDisconnect() {},
    close() {},
  };
  return { client, calls };
}

describe("F6b file card pagination and citation routing", () => {
  test("paginates Markdown and CSV with origin, cites saved lines, and handles :line fallback", async () => {
    const mdContent = Array.from({ length: 45 }, (_, i) => `第 ${i + 1} 行内容`).join("\n") + "\n";
    const csvContent = "id,name\n" + Array.from({ length: 42 }, (_, i) => `${i + 1},row_${i + 1}`).join("\n") + "\n";
    const files: Record<string, { revision: string; bytes: Buffer }> = {
      "docs/plan.md": { revision: "revmd1234567890", bytes: Buffer.from(mdContent, "utf8") },
      "data/train.csv": { revision: "revcsv123456789", bytes: Buffer.from(csvContent, "utf8") },
    };
    const store = memoryStore();
    store.state.sessions.oc = { workspace: "/ws/a", session_id: "sess-a" };
    const feishu = recordingFeishu();
    const rpc = fakeRpc({
      "workspace/fileRead": (params) => {
        const p = params as { workspace: string; path: string; origin?: { channel: string; user: string } };
        expect(p.origin).toEqual({ channel: "feishu", user: "ou_owner" });
        expect(p.workspace).toBe("/ws/a");
        const hit = files[p.path];
        if (!hit) throw new RpcCallError("missing", -32000, "not_found");
        return { path: p.path, revision: hit.revision, bytes_base64: hit.bytes.toString("base64") };
      },
    });
    const session = await createSession({
      ownerOpenId: "ou_owner",
      store,
      rpc: rpc.client,
      feishu: feishu.port,
      cards: createCardBuilders(),
      version: "0",
    });
    await session.startup();

    // Open Markdown via /file docs/plan.md
    await session.handleText({ messageId: "m1", chatId: "oc", text: "/file docs/plan.md" });
    const mdPage0 = feishu.cards.at(-1)!;
    expect(JSON.stringify(mdPage0)).toContain("第 1/2 页 · L1-L40 / 共 45 行");
    const nextBtn = findButtons(mdPage0).find((b) => b.label === "下一页")!;
    expect(Object.keys(nextBtn.value)[0]).toBe("revision");
    expect(JSON.stringify(nextBtn.value).length).toBeLessThan(200);

    // Flip to page 2
    const page1Res = await session.handleCardAction({
      messageId: "c1",
      chatId: "oc",
      action: stripRevision(nextBtn.value),
    });
    const mdPage1 = page1Res.card!.data;
    expect(JSON.stringify(mdPage1)).toContain("第 2/2 页 · L41-L45 / 共 45 行");
    expect(JSON.stringify(mdPage1)).toContain("第 45 行内容");

    // Open CSV with :line fallback directly to page 2
    await session.handleText({ messageId: "m2", chatId: "oc", text: "/file data/train.csv:42" });
    const csvPage1 = feishu.cards.at(-1)!;
    expect(JSON.stringify(csvPage1)).toContain("L41 | 40,row_40");
    expect(JSON.stringify(csvPage1)).toContain("第 2/2 页 · L41-L43 / 共 43 行");

    // Cite page 2 CSV lines back to original session & workspace
    const citeBtn = findButtons(csvPage1).find((b) => b.label.startsWith("引用 "))!;
    const citeRes = await session.handleCardAction({
      messageId: "c2",
      chatId: "oc",
      action: stripRevision(citeBtn.value),
    });
    expect(citeRes.toast.type).toBe("success");
    const turnCall = rpc.calls.filter((c) => c.method === "turn/start").at(-1)!;
    expect(turnCall.params).toMatchObject({
      workspace: "/ws/a",
      session_id: "sess-a",
      origin: { channel: "feishu", user: "ou_owner" },
    });
    const msg = (turnCall.params as { turn: { message: string } }).turn.message;
    expect(msg).toContain("data/train.csv");
    expect(msg).toContain("revcsv123456");
    expect(msg).toContain("L41-L43");
    expect(msg).toContain("42,row_42");
    await session.close();
  });

  test("rejects stale buttons after session or workspace switch, disk update, and daemon denied errors", async () => {
    let rev = "rev-v1-000000";
    let body = "line-1\nline-2\n";
    let deny = false;
    const store = memoryStore();
    store.state.sessions.oc = { workspace: "/ws/a", session_id: "sess-a" };
    const feishu = recordingFeishu();
    const rpc = fakeRpc({
      "workspace/fileRead": (params) => {
        const p = params as { path: string };
        if (deny) throw new RpcCallError("denied by policy", -32000, "denied");
        if (p.path === "bin.dat") {
          return { path: p.path, revision: "rev-bin", bytes_base64: Buffer.from([0xff, 0xfe]).toString("base64") };
        }
        return { path: p.path, revision: rev, bytes_base64: Buffer.from(body, "utf8").toString("base64") };
      },
      "session/show": () => ({ model: "m1", effort: "low", mode: "build" }),
    });
    const session = await createSession({
      ownerOpenId: "ou_owner",
      store,
      rpc: rpc.client,
      feishu: feishu.port,
      cards: createCardBuilders(),
      version: "0",
    });
    await session.startup();

    await session.handleText({ messageId: "m1", chatId: "oc", text: "/file note.md" });
    const oldCard = feishu.cards.at(-1)!;
    const oldCite = stripRevision(findButtons(oldCard).find((b) => b.label.startsWith("引用 "))!.value);
    const oldRefresh = stripRevision(findButtons(oldCard).find((b) => b.label === "刷新")!.value);

    // 1. Oversized selection cites location only without leaking body.
    body = "x".repeat(2000) + "\n";
    rev = "rev-v2-000000";
    const staleRevRes = await session.handleCardAction({ messageId: "c1", chatId: "oc", action: oldCite });
    expect(staleRevRes.toast.type).toBe("error");
    expect(staleRevRes.toast.content).toContain("文件已更新");
    expect(rpc.calls.some((c) => c.method === "turn/start")).toBe(false);

    // Refresh updates revision, then oversized cite omits snippet.
    const refreshed = await session.handleCardAction({ messageId: "c2", chatId: "oc", action: oldRefresh });
    const freshCite = stripRevision(findButtons(refreshed.card!.data).find((b) => b.label.startsWith("引用 "))!.value);
    const bigCiteRes = await session.handleCardAction({ messageId: "c3", chatId: "oc", action: freshCite });
    expect(bigCiteRes.toast.type).toBe("success");
    const bigMsg = ((rpc.calls.filter((c) => c.method === "turn/start").at(-1)!.params) as { turn: { message: string } }).turn.message;
    expect(bigMsg).toContain("超过引用预算");
    expect(bigMsg).not.toContain("x".repeat(200));

    // 2. Non-UTF-8 error is surfaced cleanly.
    await session.handleText({ messageId: "m-bin", chatId: "oc", text: "/file bin.dat" });
    expect(feishu.texts.at(-1)).toContain("UTF-8");

    // 3. Daemon denied error is surfaced cleanly.
    deny = true;
    await session.handleText({ messageId: "m-deny", chatId: "oc", text: "/file secret.md" });
    expect(feishu.texts.at(-1)).toContain("denied");
    deny = false;

    // 4. Switching session makes old button refuse without calling read or turn/start.
    await session.handleCardAction({
      messageId: "sw-sess",
      chatId: "oc",
      action: { action: "select_session", sessionId: "sess-b", workspace: "/ws/a" },
    });
    const readsBefore = rpc.calls.filter((c) => c.method === "workspace/fileRead").length;
    const turnsBefore = rpc.calls.filter((c) => c.method === "turn/start").length;
    const switchedRes = await session.handleCardAction({ messageId: "c4", chatId: "oc", action: oldCite });
    expect(switchedRes.toast.type).toBe("error");
    expect(switchedRes.toast.content).toContain("会话或工作区已切换");
    expect(rpc.calls.filter((c) => c.method === "workspace/fileRead").length).toBe(readsBefore);
    expect(rpc.calls.filter((c) => c.method === "turn/start").length).toBe(turnsBefore);

    // 5. Switching workspace (even back to same session id) also refuses.
    store.state.sessions.oc = { workspace: "/ws/b", session_id: "sess-a" };
    await session.handleCardAction({
      messageId: "sw-ws",
      chatId: "oc",
      action: { action: "select_workspace", workspace: "/ws/b" },
    });
    const wsRes = await session.handleCardAction({ messageId: "c5", chatId: "oc", action: oldCite });
    expect(wsRes.toast.type).toBe("error");
    expect(wsRes.toast.content).toContain("会话或工作区已切换");
    await session.close();
  });

  test("uses immutable random refs per revision across reopen, refresh, and restart", async () => {
    let rev = "rev-a1-000000";
    let noteBody = "v1-content\n";
    const store = memoryStore();
    store.state.sessions.oc = { workspace: "/ws/a", session_id: "sess-a" };
    const feishu = recordingFeishu();
    const rpc = fakeRpc({
      "workspace/fileRead": (params) => {
        const p = params as { path: string };
        if (p.path === "other.md") {
          return { path: p.path, revision: "rev-other", bytes_base64: Buffer.from("other\n", "utf8").toString("base64") };
        }
        return { path: p.path, revision: rev, bytes_base64: Buffer.from(noteBody, "utf8").toString("base64") };
      },
    });
    const session1 = await createSession({
      ownerOpenId: "ou_owner",
      store,
      rpc: rpc.client,
      feishu: feishu.port,
      cards: createCardBuilders(),
      version: "0",
    });
    await session1.startup();

    await session1.handleText({ messageId: "o1", chatId: "oc", text: "/file note.md" });
    const cardA = feishu.cards.at(-1)!;
    const citeA = stripRevision(findButtons(cardA).find((b) => b.label.startsWith("引用 "))!.value) as Extract<CardAction, { action: "cite_file" }>;
    const refreshA = stripRevision(findButtons(cardA).find((b) => b.label === "刷新")!.value);
    expect(citeA.ref).not.toBe("f1");

    // File updates; opening /file note.md (card B) and refreshing card A (card C) MUST allocate a new ref
    // and must NOT let old card A cite v2.
    noteBody = "v2-content\n";
    rev = "rev-a2-000000";
    await session1.handleText({ messageId: "o2", chatId: "oc", text: "/file note.md" });
    const cardB = feishu.cards.at(-1)!;
    const citeB = stripRevision(findButtons(cardB).find((b) => b.label.startsWith("引用 "))!.value) as Extract<CardAction, { action: "cite_file" }>;
    expect(citeB.ref).not.toBe(citeA.ref);

    const cardCRes = await session1.handleCardAction({ messageId: "rf1", chatId: "oc", action: refreshA });
    const citeC = stripRevision(findButtons(cardCRes.card!.data).find((b) => b.label.startsWith("引用 "))!.value) as Extract<CardAction, { action: "cite_file" }>;
    expect(citeC.ref).not.toBe(citeA.ref);

    const staleARes = await session1.handleCardAction({ messageId: "ca", chatId: "oc", action: citeA });
    expect(staleARes.toast.type).toBe("error");
    expect(staleARes.toast.content).toContain("文件已更新");
    expect(rpc.calls.some((c) => c.method === "turn/start")).toBe(false);

    const okBRes = await session1.handleCardAction({ messageId: "cb", chatId: "oc", action: citeB });
    expect(okBRes.toast.type).toBe("success");
    await session1.close();

    // Restart simulation: opening a different file must never collide with old card A's ref.
    const session2 = await createSession({
      ownerOpenId: "ou_owner",
      store,
      rpc: rpc.client,
      feishu: feishu.port,
      cards: createCardBuilders(),
      version: "0",
    });
    await session2.startup();
    await session2.handleText({ messageId: "o3", chatId: "oc", text: "/file other.md" });
    const otherCite = stripRevision(findButtons(feishu.cards.at(-1)!).find((b) => b.label.startsWith("引用 "))!.value) as Extract<CardAction, { action: "cite_file" }>;
    expect(otherCite.ref).not.toBe(citeA.ref);
    const turnsBefore = rpc.calls.filter((c) => c.method === "turn/start").length;
    const afterRestartRes = await session2.handleCardAction({ messageId: "cr", chatId: "oc", action: citeA });
    expect(afterRestartRes.toast.type).toBe("error");
    expect(afterRestartRes.toast.content).toContain("会话或工作区已切换");
    expect(rpc.calls.filter((c) => c.method === "turn/start").length).toBe(turnsBefore);
    await session2.close();
  });

  test("splits a single long line across continuation pages without truncation and preserves line number", async () => {
    const longLine = "A".repeat(3244) + "😀" + "B".repeat(500) + "TAIL-END-MARKER";
    const csv = `col\n${longLine}\nnext\n`;
    const store = memoryStore();
    store.state.sessions.oc = { workspace: "/ws/a", session_id: "sess-a" };
    const feishu = recordingFeishu();
    const rpc = fakeRpc({
      "workspace/fileRead": (params) => {
        const p = params as { path: string };
        if (p.path !== "wide.csv") throw new RpcCallError("missing", -32000, "not_found");
        return {
          path: "wide.csv",
          revision: "rev-wide-0000",
          bytes_base64: Buffer.from(csv, "utf8").toString("base64"),
        };
      },
    });
    const session = await createSession({
      ownerOpenId: "ou_owner",
      store,
      rpc: rpc.client,
      feishu: feishu.port,
      cards: createCardBuilders(),
      version: "0",
    });
    await session.startup();

    await session.handleText({ messageId: "w1", chatId: "oc", text: "/file wide.csv:2" });
    const page0 = feishu.cards.at(-1)!;
    const page0Str = JSON.stringify(page0);
    expect(page0Str).toContain("L2 |");
    expect(page0Str).not.toContain("TAIL-END-MARKER");
    const nextBtn = findButtons(page0).find((b) => b.label === "下一页")!;

    const page1Res = await session.handleCardAction({
      messageId: "w2",
      chatId: "oc",
      action: stripRevision(nextBtn.value),
    });
    const page1 = page1Res.card!.data;
    const page1Str = JSON.stringify(page1);
    expect(page1Str).toContain("L2（续）");
    expect(page1Str).toContain("L2 (续) |");
    expect(page1Str).toContain("😀");
    expect(page1Str).toContain("TAIL-END-MARKER");

    const citeBtn = findButtons(page1).find((b) => b.label.startsWith("引用 "))!;
    const citeAction = stripRevision(citeBtn.value) as Extract<CardAction, { action: "cite_file" }>;
    expect(citeAction.startLine).toBe(2);
    expect(citeAction.endLine).toBe(2);
    const citeRes = await session.handleCardAction({ messageId: "w3", chatId: "oc", action: citeAction });
    expect(citeRes.toast.type).toBe("success");
    const msg = ((rpc.calls.filter((c) => c.method === "turn/start").at(-1)!.params) as { turn: { message: string } }).turn.message;
    expect(msg).toContain("L2");
    expect(msg).toContain("超过引用预算");
    await session.close();
  });
});
