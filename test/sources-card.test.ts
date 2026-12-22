import { describe, expect, test } from "bun:test";
import { createCardBuilders } from "../server/cards.js";
import type { CardAction, FeishuCard, FeishuPort, Store } from "../server/contracts.js";
import { emptyState } from "../server/contracts.js";
import type { RpcClient } from "../server/rpc.js";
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
        return { session_id: body.session_id ?? "sess-a", turn_id: "turn-cite", created: !body.session_id } as T;
      }
      if (method === "inbox/queue") return { seq: 1, turn_id: null } as T;
      return {} as T;
    },
    async subscribe() {
      return { id: "sub-1", async unsubscribe() {} };
    },
    onDisconnect() {},
    close() {},
  };
  return { client, calls };
}

describe("Feishu /sources card", () => {
  test("paginates web searches, filters unsafe URLs, cites to original session, and rejects stale refs", async () => {
    const store = memoryStore();
    store.state.sessions.oc = { workspace: "/ws/a", session_id: "sess-a" };
    const feishu = recordingFeishu();
    const rpc = fakeRpc({
      "session/webSearches": (params) => {
        const p = params as { session_id: string; before?: number; limit?: number; origin?: { channel: string; user: string } };
        expect(p.session_id).toBe("sess-a");
        expect(p.origin).toEqual({ channel: "feishu", user: "ou_owner" });
        if (p.before === 10) {
          return {
            items: [
              {
                seq: 8,
                at: "2026-12-20T01:00:00Z",
                ok: true,
                event: {
                  call_id: "ws-old",
                  backend: "praxis:serper",
                  query: "older query",
                  provider_executed: false,
                  results: [
                    {
                      backend: "praxis:serper",
                      query: "older query",
                      title: "Older Doc",
                      url: "https://example.org/older",
                      snippet: "Older snippet",
                    },
                  ],
                },
              },
            ],
            has_more: false,
          };
        }
        return {
          items: [
            {
              seq: 10,
              at: "2026-12-20T01:05:00Z",
              ok: true,
              event: {
                call_id: "ws-new",
                backend: "hosted:web_search",
                query: "rust ratatui",
                provider_executed: true,
                results: [
                  {
                    backend: "hosted:web_search",
                    query: "rust ratatui",
                    title: "Ratatui Docs",
                    url: "https://ratatui.rs/docs",
                    snippet: "Terminal UI library",
                  },
                  {
                    backend: "hosted:web_search",
                    query: "rust ratatui",
                    title: "Unsafe",
                    url: "file:///etc/passwd",
                    snippet: "Must not get cite button",
                  },
                ],
                citations: [
                  { url: "https://example.org/extra", title: "Extra Cite" },
                ],
              },
            },
          ],
          has_more: true,
          next_before: 10,
        };
      },
      "session/show": () => ({ session_id: "sess-b", workspace: "/ws/b", busy: false }),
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

    await session.handleText({ messageId: "m1", chatId: "oc", text: "/sources" });
    const first = feishu.cards.at(-1)!;
    const raw = JSON.stringify(first);
    expect(raw).toContain("rust ratatui");
    expect(raw).toContain("https://ratatui.rs/docs");
    expect(raw).toContain("Extra Cite");
    expect(raw).not.toContain("file:///etc/passwd");

    const buttons = findButtons(first);
    const citeBtn = buttons.find((b) => b.label.startsWith("引用：Ratatui"))!;
    expect(Object.keys(citeBtn.value)[0]).toBe("revision");
    const olderBtn = buttons.find((b) => b.label === "更早搜索")!;
    expect(Object.keys(olderBtn.value)[0]).toBe("revision");

    // Flip to older page
    const olderRes = await session.handleCardAction({
      messageId: "c1",
      chatId: "oc",
      action: stripRevision(olderBtn.value),
    });
    expect(JSON.stringify(olderRes.card!.data)).toContain("https://example.org/older");

    // Cite original result routes URL + title to sess-a
    const citeRes = await session.handleCardAction({
      messageId: "c2",
      chatId: "oc",
      action: stripRevision(citeBtn.value),
    });
    expect(citeRes.toast?.type).toBe("success");
    const turnCall = rpc.calls.find((c) => c.method === "turn/start")!;
    expect(turnCall.params).toMatchObject({
      session_id: "sess-a",
      workspace: "/ws/a",
      origin: { channel: "feishu", user: "ou_owner" },
      turn: { message: "引用来源：[Ratatui Docs](https://ratatui.rs/docs)" },
    });

    // Reject fabricated/stale ref without starting a turn
    const turnCount = rpc.calls.filter((c) => c.method === "turn/start").length;
    const staleRes = await session.handleCardAction({
      messageId: "c3",
      chatId: "oc",
      action: { action: "cite_source", sessionId: "sess-a", ref: "stale-ref" },
    });
    expect(staleRes.toast?.type).toBe("error");
    expect(rpc.calls.filter((c) => c.method === "turn/start").length).toBe(turnCount);

    // Reject clicking old ref after switching session
    await session.handleCardAction({
      messageId: "c-switch",
      chatId: "oc",
      action: { action: "select_session", sessionId: "sess-b", workspace: "/ws/b" },
    });
    const switchedRes = await session.handleCardAction({
      messageId: "c4",
      chatId: "oc",
      action: stripRevision(citeBtn.value),
    });
    expect(switchedRes.toast?.type).toBe("error");
    expect(rpc.calls.filter((c) => c.method === "turn/start").length).toBe(turnCount);
  });
});
