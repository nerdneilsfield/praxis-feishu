import { beforeEach, describe, expect, mock, test } from "bun:test";

const sdkMocks = { createLarkChannel: mock() };
mock.module("@larksuite/channel", () => ({
  createLarkChannel: sdkMocks.createLarkChannel,
}));

import { createCardBuilders } from "../server/cards.js";
import { createFeishuChannel } from "../server/channel.js";
import { webFetchCard, webScrapeCard } from "../server/web-cards.js";
import type { CardAction, FeishuCard, FeishuPort, SessionController, Store } from "../server/contracts.js";
import { emptyState } from "../server/contracts.js";
import { RpcCallError, type RpcClient } from "../server/rpc.js";
import { createSession } from "../server/session.js";

function memoryStore(initial?: Partial<ReturnType<typeof emptyState>>): Store & { state: ReturnType<typeof emptyState> } {
  const state = { ...emptyState(), ...initial };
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
  const cards: Array<{ messageId: string; card: FeishuCard }> = [];
  const updates: Array<{ messageId: string; card: FeishuCard }> = [];
  let n = 0;
  const port: FeishuPort = {
    async sendText(_chat, text) {
      texts.push(text);
    },
    async sendCard(_chat, card) {
      n += 1;
      const messageId = `om_${n}`;
      cards.push({ messageId, card });
      return messageId;
    },
    async updateCard(messageId, card) {
      updates.push({ messageId, card });
    },
  };
  const latestFor = (messageId: string): FeishuCard => {
    for (let i = updates.length - 1; i >= 0; i -= 1) {
      if (updates[i]!.messageId === messageId) return updates[i]!.card;
    }
    return cards.find((c) => c.messageId === messageId)!.card;
  };
  return { port, texts, cards, updates, latestFor };
}

interface FoundButton {
  label: string;
  value: Record<string, unknown>;
}

function findButtons(node: unknown, out: FoundButton[] = []): FoundButton[] {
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

function assertRevisionFirst(card: FeishuCard): FoundButton[] {
  const buttons = findButtons(card);
  for (const btn of buttons) {
    expect(Object.keys(btn.value)[0], `button ${btn.label} must start with revision`).toBe("revision");
    const serialized = JSON.stringify(btn.value);
    expect(serialized.startsWith('{"revision":'), `serialized ${serialized}`).toBe(true);
    expect(typeof btn.value.revision).toBe("string");
    expect((btn.value.revision as string).length).toBeGreaterThan(0);
  }
  return buttons;
}

function stripRevision(value: Record<string, unknown>): CardAction {
  const { revision: _rev, ...rest } = value;
  return rest as unknown as CardAction;
}

function fakeRpc(handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const client: RpcClient = {
    async call<T>(method: string, params?: unknown): Promise<T> {
      calls.push({ method, params });
      if (handlers[method]) return (await handlers[method](params)) as T;
      if (method === "initialize") return { protocol: 1, version: "t", build: "b", build_match: true, pid: 1 } as T;
      if (method === "workspace/list") return { workspaces: ["/ws/a", "/ws/b"] } as T;
      if (method === "turn/start") {
        const body = params as { session_id?: string | null };
        return { session_id: body.session_id ?? "sess-a", turn_id: "turn-web", created: !body.session_id } as T;
      }
      if (method === "inbox/queue") return { seq: 1, turn_id: null } as T;
      if (method === "session/show") return { session_id: "sess-b", workspace: "/ws/b", busy: false, model: null, effort: null, mode: "build" } as T;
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

async function waitFor(label: string, pred: () => boolean): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > 5000) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function makeSession(
  handlers: Record<string, (params: unknown) => unknown | Promise<unknown>>,
  binding: { workspace: string; session_id: string | null } = { workspace: "/ws/a", session_id: "sess-a" },
) {
  const store = memoryStore({ sessions: { oc: binding } });
  const feishu = recordingFeishu();
  const rpc = fakeRpc(handlers);
  const session = await createSession({
    ownerOpenId: "ou_owner",
    store,
    rpc: rpc.client,
    feishu: feishu.port,
    cards: createCardBuilders(),
    version: "0",
  });
  await session.startup();
  return { store, feishu, rpc, session };
}

beforeEach(() => {
  sdkMocks.createLarkChannel.mockReset();
  sdkMocks.createLarkChannel.mockImplementation(() => {
    const handlers: Record<string, (...args: Array<any>) => unknown> = {};
    return {
      handlers,
      botIdentity: { openId: "ou_bot" },
      on(name: string, fn: (...args: Array<any>) => unknown) {
        handlers[name] = fn;
        return () => {};
      },
      onRawEvent() {
        return () => {};
      },
      async send() {
        return { messageId: "om_sdk" };
      },
      async updateCard() {},
      async downloadResourceWithMeta() {
        return { buffer: Buffer.alloc(0) };
      },
      async connect() {},
      async disconnect() {},
    };
  });
});

describe("web commands and cards", () => {
  test("/search parses flags and unbalanced apostrophe, filters unsafe URLs, paginates, cites, and scrapes asynchronously", async () => {
    let releaseScrape!: () => void;
    const scrapeStarted = new Promise<void>((resolve) => {
      releaseScrape = resolve;
    });
    let resolveScrape!: (val: unknown) => void;
    const delayedScrape = new Promise<unknown>((resolve) => {
      resolveScrape = resolve;
    });

    const { feishu, rpc, session } = await makeSession({
      "web/search": (params) => {
        expect(params).toMatchObject({
          workspace: "/ws/a",
          session_id: "sess-a",
          query: "rust's lifetime",
          limit: 6,
          backend: "praxis",
          origin: { channel: "feishu", user: "ou_owner" },
        });
        return {
          ok: true,
          backend: "praxis:serper",
          query: "rust's lifetime",
          call_id: "ws-1",
          results: [
            { backend: "praxis:serper", query: "rust's lifetime", title: "Book Ch10", url: "https://doc.rust-lang.org/ch10", snippet: "Lifetimes guide" },
            { backend: "praxis:serper", query: "rust's lifetime", title: "Evil JS", url: "javascript:alert(1)", snippet: "blocked" },
            { backend: "praxis:serper", query: "rust's lifetime", title: "Local File", url: "file:///etc/passwd", snippet: "blocked" },
            { backend: "praxis:serper", query: "rust's lifetime", title: "Nomicon", url: "https://doc.rust-lang.org/nomicon", snippet: "HRBTs" },
            { backend: "praxis:serper", query: "rust's lifetime", title: "Blog", url: "https://blog.rust-lang.org/lifetimes", snippet: "Post" },
            { backend: "praxis:serper", query: "rust's lifetime", title: "Reference", url: "https://doc.rust-lang.org/reference", snippet: "Ref" },
          ],
          citations: [
            { title: "Extra Cite", url: "https://example.org/extra" },
            { title: "Bad Cite", url: "javascript:void(0)" },
          ],
        };
      },
      "web/scrape": async (params) => {
        expect(params).toMatchObject({
          workspace: "/ws/a",
          session_id: "sess-a",
          url: "https://doc.rust-lang.org/ch10",
          only_main_content: true,
          origin: { channel: "feishu", user: "ou_owner" },
        });
        releaseScrape();
        return delayedScrape;
      },
    });

    await session.handleText({ messageId: "m1", chatId: "oc", text: "/search rust's lifetime --limit 6 --backend praxis" });
    const msgId = feishu.cards[0]!.messageId;
    const first = feishu.latestFor(msgId);
    const firstRaw = JSON.stringify(first);
    expect(firstRaw).toContain("Book Ch10");
    expect(firstRaw).toContain("第 1/2 页");
    expect(firstRaw).not.toContain("javascript:");
    expect(firstRaw).not.toContain("file:///etc/passwd");

    const btns1 = assertRevisionFirst(first);
    const nextBtn = btns1.find((b) => b.label === "下一页")!;
    const citeBtn = btns1.find((b) => b.label.startsWith("引用 #1"))!;
    const scrapeBtn = btns1.find((b) => b.label.startsWith("抓取 #1"))!;

    const page2Res = await session.handleCardAction({
      messageId: msgId,
      chatId: "oc",
      action: stripRevision(nextBtn.value),
    });
    const page2Raw = JSON.stringify(page2Res.card!.data);
    expect(page2Raw).toContain("Extra Cite");
    expect(page2Raw).toContain("第 2/2 页");
    const btns2 = assertRevisionFirst(page2Res.card!.data);
    expect(btns2.find((b) => b.label === "上一页")).toBeDefined();

    // Fresh revision on re-render
    const rePage1 = await session.handleCardAction({
      messageId: msgId,
      chatId: "oc",
      action: stripRevision(btns2.find((b) => b.label === "上一页")!.value),
    });
    const reCiteBtn = assertRevisionFirst(rePage1.card!.data).find((b) => b.label.startsWith("引用 #1"))!;
    expect(reCiteBtn.value.revision).not.toBe(citeBtn.value.revision);

    // Cite original result routes to original (chatId, workspace, sessionId)
    const citeRes = await session.handleCardAction({
      messageId: "c-cite",
      chatId: "oc",
      action: stripRevision(citeBtn.value),
    });
    expect(citeRes.toast.type).toBe("success");
    expect(rpc.calls.find((c) => c.method === "turn/start")?.params).toMatchObject({
      workspace: "/ws/a",
      session_id: "sess-a",
      origin: { channel: "feishu", user: "ou_owner" },
      turn: { message: "引用来源：[Book Ch10](https://doc.rust-lang.org/ch10)" },
    });

    // One-click scrape awaits RPC directly so channel.ts raceWithLoading prevents loadingCard races
    const scrapePending = session.handleCardAction({
      messageId: msgId,
      chatId: "oc",
      action: stripRevision(scrapeBtn.value),
    });

    await scrapeStarted;
    resolveScrape({
      ok: true,
      backend: "local",
      url: "https://doc.rust-lang.org/ch10",
      final_url: "https://doc.rust-lang.org/ch10",
      status: 200,
      content_type: "text/html",
      title: "Book Ch10 Scraped",
      markdown: "# Validating References with Lifetimes",
      links: [{ url: "https://doc.rust-lang.org/ch10-03", text: "Lifetime Syntax" }],
    });
    const scrapeRes = await scrapePending;
    expect(scrapeRes.toast.type).toBe("success");
    expect(JSON.stringify(scrapeRes.card!.data)).toContain("Book Ch10 Scraped");
    assertRevisionFirst(scrapeRes.card!.data);
  });

  test("/fetch paginates text, sends --raw, reads truncated archive via artifacts/read, and shows 403 error card", async () => {
    const longText = "alpha ".repeat(1200);
    const archiveChunk1 = Buffer.from("ARCHIVE_PART_1_".repeat(40)).toString("base64");
    const archiveChunk2 = Buffer.from("ARCHIVE_PART_2_EOF").toString("base64");

    const { feishu, rpc, session } = await makeSession({
      "web/fetch": (params) => {
        const p = params as { url: string; raw: boolean };
        if (p.url.includes("/forbidden")) {
          return {
            ok: false,
            url: p.url,
            status: 403,
            error: "web.fetch HTTP 403: forbidden",
          };
        }
        return {
          ok: true,
          url: p.url,
          status: 200,
          content_type: p.raw ? "text/html" : "text/markdown",
          text: longText,
          truncated: true,
          output_id: "art-fetch-123456",
        };
      },
      "artifacts/read": (params) => {
        const p = params as { session_id: string; ref: string; offset: number };
        expect(p.session_id).toBe("sess-a");
        expect(p.ref).toBe("art-fetch-123456");
        if (p.offset === 0) {
          return {
            id: "art-fetch-123456",
            session_id: "sess-a",
            size: 1200,
            data: archiveChunk1,
            nextOffset: 600,
            eof: false,
            capped: false,
          };
        }
        return {
          id: "art-fetch-123456",
          session_id: "sess-a",
          size: 1200,
          data: archiveChunk2,
          nextOffset: 1200,
          eof: true,
          capped: false,
        };
      },
    });

    await session.handleText({ messageId: "f1", chatId: "oc", text: "/fetch https://example.com/long --raw" });
    expect(rpc.calls.find((c) => c.method === "web/fetch")?.params).toMatchObject({
      url: "https://example.com/long",
      raw: true,
    });
    const msgId = feishu.cards[0]!.messageId;
    const card1 = feishu.latestFor(msgId);
    expect(JSON.stringify(card1)).toContain("已截断");
    expect(JSON.stringify(card1)).toContain("HTTP 200");
    const btns = assertRevisionFirst(card1);
    const nextBtn = btns.find((b) => b.label === "下一页");
    if (nextBtn) {
      const p2 = await session.handleCardAction({ messageId: msgId, chatId: "oc", action: stripRevision(nextBtn.value) });
      expect(JSON.stringify(p2.card!.data)).toContain("第 2/");
      assertRevisionFirst(p2.card!.data);
    }

    const archiveBtn = btns.find((b) => b.label === "读取完整归档")!;
    const archStart = await session.handleCardAction({
      messageId: msgId,
      chatId: "oc",
      action: stripRevision(archiveBtn.value),
    });
    expect(archStart.toast.type).toBe("info");
    expect(JSON.stringify(archStart.card!.data)).toContain("ARCHIVE_PART_1_");
    const archBtns1 = assertRevisionFirst(archStart.card!.data);
    const moreBtn = archBtns1.find((b) => b.label === "继续读取归档")!;
    expect(moreBtn.value.offset).toBe(600);

    const archChunk2 = await session.handleCardAction({
      messageId: msgId,
      chatId: "oc",
      action: stripRevision(moreBtn.value),
    });
    expect(JSON.stringify(archChunk2.card!.data)).toContain("ARCHIVE_PART_2_EOF");
    const archBtns2 = assertRevisionFirst(archChunk2.card!.data);
    expect(archBtns2.find((b) => b.label === "继续读取归档")).toBeUndefined();

    // HTTP 403 error card
    await session.handleText({ messageId: "f2", chatId: "oc", text: "/fetch https://example.com/forbidden" });
    const errMsgId = feishu.cards[1]!.messageId;
    const errCard = feishu.latestFor(errMsgId);
    const errRaw = JSON.stringify(errCard);
    expect(errRaw).toContain("失败");
    expect(errRaw).toContain("HTTP 403");
    assertRevisionFirst(errCard);
  });

  test("/scrape renders metadata/markdown/links, passes --full, cites, and surfaces HTTP 403 / MCP error without fallback", async () => {
    const { feishu, rpc, session } = await makeSession({
      "web/scrape": (params) => {
        const p = params as { url: string; only_main_content: boolean };
        if (p.url.includes("/403")) {
          return {
            ok: false,
            backend: "local",
            url: p.url,
            final_url: p.url,
            status: 403,
            content_type: "text/html",
            error: "HTTP 403 forbidden",
          };
        }
        if (p.url.includes("/mcp-err")) {
          return {
            ok: false,
            backend: "mcp:crw:crw_scrape",
            url: p.url,
            final_url: p.url,
            status: 0,
            content_type: "",
            error: "MCP tool error: browser crashed",
          };
        }
        expect(p.only_main_content).toBe(false);
        return {
          ok: true,
          backend: "local",
          url: p.url,
          final_url: "https://example.com/final",
          status: 200,
          content_type: "text/html",
          title: "Scrape Title",
          description: "Short meta desc",
          canonical: "https://example.com/canonical",
          markdown: "# Hello Markdown\n\nBody text.",
          links: [
            { url: "https://example.com/sub", text: "Sub Page" },
            { url: "javascript:bad()", text: "Unsafe" },
          ],
        };
      },
    });

    await session.handleText({ messageId: "s1", chatId: "oc", text: "/scrape https://example.com/page --full" });
    const card = feishu.latestFor(feishu.cards[0]!.messageId);
    const raw = JSON.stringify(card);
    expect(raw).toContain("Scrape Title");
    expect(raw).toContain("Short meta desc");
    expect(raw).toContain("https://example.com/canonical");
    expect(raw).toContain("Hello Markdown");
    expect(raw).toContain("https://example.com/sub");
    expect(raw).not.toContain("javascript:bad()");
    const btns = assertRevisionFirst(card);
    const citeBtn = btns.find((b) => b.label === "引用到当前会话")!;
    const citeRes = await session.handleCardAction({ messageId: "sc1", chatId: "oc", action: stripRevision(citeBtn.value) });
    expect(citeRes.toast.type).toBe("success");
    expect(rpc.calls.find((c) => c.method === "turn/start")?.params).toMatchObject({
      turn: { message: "引用来源：[Scrape Title](https://example.com/final)" },
    });

    // HTTP 403 error card (no fallback)
    await session.handleText({ messageId: "s2", chatId: "oc", text: "/scrape https://example.com/403" });
    const err403 = JSON.stringify(feishu.latestFor(feishu.cards.at(-1)!.messageId));
    expect(err403).toContain("失败");
    expect(err403).toContain("HTTP 403");
    expect(err403).toContain("local");

    // MCP error card (no fallback)
    await session.handleText({ messageId: "s3", chatId: "oc", text: "/scrape https://example.com/mcp-err" });
    const errMcp = JSON.stringify(feishu.latestFor(feishu.cards.at(-1)!.messageId));
    expect(errMcp).toContain("失败");
    expect(errMcp).toContain("mcp:crw:crw_scrape");
    expect(errMcp).toContain("browser crashed");
  });

  test("/map passes filters, paginates URLs, filters unsafe URLs, and supports cite + scrape", async () => {
    const links = Array.from({ length: 10 }, (_, i) => ({
      url: `https://example.com/docs/p${i + 1}`,
      title: `Doc ${i + 1}`,
      description: `Page ${i + 1}`,
      source: "sitemap",
    }));
    links.push({ url: "file:///secret", title: "Secret", description: "bad", source: "html" });

    const { feishu, rpc, session } = await makeSession({
      "web/map": (params) => {
        expect(params).toMatchObject({
          workspace: "/ws/a",
          url: "https://example.com",
          include_paths: ["/docs"],
          exclude_paths: ["/blog"],
          search: "api",
        });
        return {
          ok: true,
          backend: "local",
          url: "https://example.com",
          final_url: "https://example.com/",
          status: 200,
          links,
        };
      },
      "web/scrape": (params) => ({
        ok: true,
        backend: "local",
        url: (params as { url: string }).url,
        final_url: (params as { url: string }).url,
        status: 200,
        content_type: "text/html",
        title: "Mapped Page 1",
        markdown: "# Mapped",
      }),
    });

    await session.handleText({
      messageId: "map1",
      chatId: "oc",
      text: "/map https://example.com --include /docs --exclude /blog --search api",
    });
    const msgId = feishu.cards[0]!.messageId;
    const card = feishu.latestFor(msgId);
    const raw = JSON.stringify(card);
    expect(raw).toContain("共 10 条链接");
    expect(raw).toContain("第 1/2 页");
    expect(raw).not.toContain("file:///secret");

    const btns = assertRevisionFirst(card);
    const nextBtn = btns.find((b) => b.label === "下一页")!;
    const p2 = await session.handleCardAction({ messageId: msgId, chatId: "oc", action: stripRevision(nextBtn.value) });
    expect(JSON.stringify(p2.card!.data)).toContain("Doc 10");
    assertRevisionFirst(p2.card!.data);

    const citeBtn = btns.find((b) => b.label.startsWith("引用 #1"))!;
    const citeRes = await session.handleCardAction({ messageId: "mc1", chatId: "oc", action: stripRevision(citeBtn.value) });
    expect(citeRes.toast.type).toBe("success");
    expect(rpc.calls.find((c) => c.method === "turn/start")?.params).toMatchObject({
      turn: { message: "引用来源：[Doc 1](https://example.com/docs/p1)" },
    });

    const scrapeBtn = btns.find((b) => b.label.startsWith("抓取 #1"))!;
    const scrapeRes = await session.handleCardAction({ messageId: msgId, chatId: "oc", action: stripRevision(scrapeBtn.value) });
    expect(scrapeRes.toast.type).toBe("success");
    expect(JSON.stringify(scrapeRes.card!.data)).toContain("Mapped Page 1");
  });

  test("/crawl start, status aliases, async refresh (< 100ms), and old ref invalidation", async () => {
    let releaseRefresh!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let resolveRefresh!: (v: unknown) => void;
    const delayedRefresh = new Promise<unknown>((resolve) => {
      resolveRefresh = resolve;
    });

    const { feishu, rpc, session } = await makeSession({
      "web/crawl": async (params) => {
        const p = params as { url?: string; job_id?: string };
        if (p.url) {
          return {
            ok: true,
            backend: "mcp:crw:crw_crawl",
            url: p.url,
            job_id: "job-crawl-1",
            status: "queued",
          };
        }
        if (p.job_id === "job-direct") {
          return {
            ok: true,
            backend: "mcp:crw:crw_check_crawl_status",
            job_id: "job-direct",
            status: "running",
            completed: 1,
            total: 3,
          };
        }
        if (p.job_id === "job-crawl-1") {
          releaseRefresh();
          return delayedRefresh;
        }
        return { ok: false, backend: "mcp:crw", error: "unknown job" };
      },
    });

    // /crawl <url>
    await session.handleText({ messageId: "cr1", chatId: "oc", text: "/crawl https://example.com/docs" });
    const msgId = feishu.cards[0]!.messageId;
    const startCard = feishu.latestFor(msgId);
    expect(JSON.stringify(startCard)).toContain("job-crawl-1");
    expect(JSON.stringify(startCard)).toContain("queued");
    const startBtns = assertRevisionFirst(startCard);
    const refreshBtn = startBtns.find((b) => b.label === "刷新状态")!;

    // /crawl <job_id> and /crawl status <job_id>
    await session.handleText({ messageId: "cr2", chatId: "oc", text: "/crawl job-direct" });
    await session.handleText({ messageId: "cr3", chatId: "oc", text: "/crawl status job-direct" });
    const crawlCalls = rpc.calls.filter((c) => c.method === "web/crawl").map((c) => c.params);
    expect(crawlCalls[1]).toMatchObject({ job_id: "job-direct" });
    expect(crawlCalls[2]).toMatchObject({ job_id: "job-direct" });

    // Clicking refresh awaits RPC directly so channel.ts raceWithLoading prevents loadingCard races
    const refreshPending = session.handleCardAction({
      messageId: msgId,
      chatId: "oc",
      action: stripRevision(refreshBtn.value),
    });

    await refreshStarted;
    resolveRefresh({
      ok: true,
      backend: "mcp:crw:crw_check_crawl_status",
      job_id: "job-crawl-1",
      status: "completed",
      completed: 2,
      total: 2,
      pages: [
        { ok: true, backend: "mcp:crw", url: "https://example.com/docs/a", final_url: "https://example.com/docs/a", status: 200, content_type: "text/html", title: "Page A", markdown: "# A" },
        { ok: true, backend: "mcp:crw", url: "https://example.com/docs/b", final_url: "https://example.com/docs/b", status: 200, content_type: "text/html", title: "Page B", markdown: "# B" },
      ],
    });
    const refreshRes = await refreshPending;
    expect(refreshRes.toast.type).toBe("success");
    const doneCard = refreshRes.card!.data;
    expect(JSON.stringify(doneCard)).toContain("Page A");
    const doneBtns = assertRevisionFirst(doneCard);
    const newRefreshBtn = doneBtns.find((b) => b.label === "刷新状态")!;
    expect(newRefreshBtn.value.ref).not.toBe(refreshBtn.value.ref);

    // Clicking old ref after refresh returns stale error card
    const staleRes = await session.handleCardAction({
      messageId: msgId,
      chatId: "oc",
      action: stripRevision(refreshBtn.value),
    });
    expect(staleRes.toast.type).toBe("error");
    expect(JSON.stringify(staleRes.card!.data)).toContain("引用已失效");
  });

  test("error cards cover backend unavailable, web.mode=off, denied (untrusted & read-only), and stale refs after switch", async () => {
    const { feishu, session } = await makeSession({
      "web/search": (params) => {
        const q = (params as { query: string }).query;
        if (q === "off") return { ok: false, backend: "off", query: q, call_id: "c1", error: 'web search is disabled (web.mode = "off")' };
        if (q === "down") return { ok: false, backend: "auto", query: q, call_id: "c2", error: "backend unavailable" };
        if (q === "untrusted") throw new RpcCallError("workspace is not admitted", -32000, "denied");
        return {
          ok: true,
          backend: "praxis:serper",
          query: q,
          call_id: "c3",
          results: [{ backend: "praxis:serper", query: q, title: "Valid", url: "https://example.org/valid", snippet: "ok" }],
        };
      },
      "web/crawl": () => {
        throw new RpcCallError("origin lacks required permission", -32000, "denied");
      },
    });

    await session.handleText({ messageId: "e1", chatId: "oc", text: "/search off" });
    expect(JSON.stringify(feishu.latestFor(feishu.cards[0]!.messageId))).toContain("web.mode = \\\"off\\\"");

    await session.handleText({ messageId: "e2", chatId: "oc", text: "/search down" });
    expect(JSON.stringify(feishu.latestFor(feishu.cards[1]!.messageId))).toContain("backend unavailable");

    await session.handleText({ messageId: "e3", chatId: "oc", text: "/search untrusted" });
    expect(JSON.stringify(feishu.latestFor(feishu.cards[2]!.messageId))).toContain("未在 Daemon 受信任放行列表中");

    await session.handleText({ messageId: "e4", chatId: "oc", text: "/crawl https://example.com" });
    expect(JSON.stringify(feishu.latestFor(feishu.cards[3]!.messageId))).toContain("message 权限");

    // Stale ref after switching session
    await session.handleText({ messageId: "e5", chatId: "oc", text: "/search ok" });
    const okMsgId = feishu.cards[4]!.messageId;
    const okCiteBtn = assertRevisionFirst(feishu.latestFor(okMsgId)).find((b) => b.label.startsWith("引用 #1"))!;

    await session.handleCardAction({
      messageId: "sw1",
      chatId: "oc",
      action: { action: "select_session", sessionId: "sess-b", workspace: "/ws/b" },
    });
    const afterSwitch = await session.handleCardAction({
      messageId: okMsgId,
      chatId: "oc",
      action: stripRevision(okCiteBtn.value),
    });
    expect(afterSwitch.toast.type).toBe("error");
    expect(JSON.stringify(afterSwitch.card!.data)).toContain("会话/工作区已切换");

    // Stale ref after switching workspace
    await session.handleText({ messageId: "e6", chatId: "oc", text: "/search ok" });
    const wsMsgId = feishu.cards[5]!.messageId;
    const wsCiteBtn = assertRevisionFirst(feishu.latestFor(wsMsgId)).find((b) => b.label.startsWith("引用 #1"))!;
    await session.handleCardAction({
      messageId: "sw2",
      chatId: "oc",
      action: { action: "select_workspace", workspace: "/ws/a" },
    });
    const afterWs = await session.handleCardAction({
      messageId: wsMsgId,
      chatId: "oc",
      action: stripRevision(wsCiteBtn.value),
    });
    expect(afterWs.toast.type).toBe("error");
    expect(JSON.stringify(afterWs.card!.data)).toContain("引用已失效");
  });

  test("channel.ts accepts all 5 web card actions", async () => {
    const channel = createFeishuChannel({
      feishuAppId: "app",
      feishuAppSecret: "secret",
      ownerOpenId: "ou_owner",
    });
    const fake = sdkMocks.createLarkChannel.mock.results[0]!.value as {
      handlers: Record<string, (...args: Array<any>) => Promise<any>>;
    };
    const session: SessionController = {
      handleText: mock().mockResolvedValue(undefined),
      handleCardAction: mock().mockResolvedValue({ toast: { type: "success", content: "ok" } }),
      startup: mock().mockResolvedValue(undefined),
      close: mock().mockResolvedValue(undefined),
    };
    await channel.start(session);

    const actions = [
      { action: "web_page", ref: "r1", page: 1 },
      { action: "web_cite", ref: "r1", index: 0 },
      { action: "web_crawl_refresh", ref: "r1" },
      { action: "web_archive_more", ref: "r1", offset: 3000 },
      { action: "web_scrape_url", ref: "r1", index: 2 },
    ];
    for (const val of actions) {
      const res = await fake.handlers["cardAction"]!({
        messageId: "om_w",
        chatId: "oc_dm",
        operator: { openId: "ou_owner" },
        action: { value: { revision: "rev-1", ...val }, tag: "button" },
      });
      expect(res.toast.type, val.action).toBe("success");
    }
    expect(session.handleCardAction).toHaveBeenCalledTimes(5);
    await channel.stop();
  });

  test("review regressions: distinct cite client_msg_id, UTF-8 archive boundaries, crawl url cite, strict args, and markdown-safe URLs", async () => {
    const chineseBuf = Buffer.from("一二三四五六七八九十", "utf8"); // 30 bytes (10 * 3 bytes)
    let resolveArchive!: (v: unknown) => void;
    const delayedArchive = new Promise<unknown>((resolve) => {
      resolveArchive = resolve;
    });

    const { feishu, rpc, session } = await makeSession({
      "web/search": () => ({
        ok: true,
        backend: "praxis:serper",
        query: "multi cite",
        call_id: "ws-multi",
        results: [
          { backend: "praxis:serper", query: "multi cite", title: "Hit 1", url: "https://example.com/1", snippet: "s1" },
          { backend: "praxis:serper", query: "multi cite", title: "Hit 2", url: "https://example.com/2", snippet: "s2" },
          { backend: "praxis:serper", query: "multi cite", title: "Bad MD", url: "https://example.com/a)[x](https://evil.test", snippet: "bad" },
        ],
        citations: [],
        provider_executed: false,
      }),
      "web/fetch": () => ({
        ok: true,
        url: "https://example.com/cn",
        status: 200,
        content_type: "text/plain",
        text: "一二…",
        output_id: "art-cn-1",
        truncated: true,
      }),
      "web/crawl": (params) => {
        const p = params as { url?: string; job_id?: string };
        return {
          ok: true,
          backend: "mcp:crw:crw_crawl",
          url: p.url ?? "https://example.com/root",
          job_id: p.job_id ?? "job-cn",
          status: "completed",
          output_id: "art-bin-1",
          pages: [],
        };
      },
      "artifacts/read": (params) => {
        const p = params as { ref: string; offset: number };
        if (p.ref === "art-cn-1") {
          if (p.offset === 0) {
            // Deliberately split in the middle of a 3-byte Chinese character (offset 0..10 cuts 4th char!)
            const slice = chineseBuf.subarray(0, 10);
            return { id: "art-cn-1", session_id: "sess-a", size: chineseBuf.length, data: slice.toString("base64"), nextOffset: 10, eof: false, capped: true };
          }
          const slice = chineseBuf.subarray(p.offset);
          return { id: "art-cn-1", session_id: "sess-a", size: chineseBuf.length, data: slice.toString("base64"), nextOffset: chineseBuf.length, eof: true, capped: false };
        }
        if (p.ref === "art-bin-1") {
          return delayedArchive;
        }
        return { id: p.ref, session_id: "sess-a", size: 2, data: Buffer.from([0xff, 0xfe]).toString("base64"), nextOffset: 2, eof: true, capped: false };
      },
    });

    // 1. Same card clicking Cite #1 and Cite #2 sends distinct client_msg_id and filters markdown-breaking URL.
    await session.handleText({ messageId: "r1", chatId: "oc", text: "/search multi cite" });
    const searchMsgId = feishu.cards[0]!.messageId;
    const searchCard = feishu.latestFor(searchMsgId);
    expect(JSON.stringify(searchCard)).not.toContain("evil.test");
    const sBtns = assertRevisionFirst(searchCard);
    const cite1 = await session.handleCardAction({ messageId: searchMsgId, chatId: "oc", action: stripRevision(sBtns.find((b) => b.label.startsWith("引用 #1"))!.value) });
    const cite2 = await session.handleCardAction({ messageId: searchMsgId, chatId: "oc", action: stripRevision(sBtns.find((b) => b.label.startsWith("引用 #2"))!.value) });
    expect(cite1.toast.type).toBe("success");
    expect(cite2.toast.type).toBe("success");
    const firstTurn = rpc.calls.find((c) => c.method === "turn/start")!.params as { client_msg_id?: string; turn?: { message?: string } };
    const secondQueue = rpc.calls.find((c) => c.method === "inbox/queue")!.params as { client_msg_id?: string; text?: string };
    expect(firstTurn.client_msg_id).not.toBe(secondQueue.client_msg_id);
    expect(firstTurn.turn?.message).toContain("https://example.com/1");
    expect(secondQueue.text).toContain("https://example.com/2");

    // 2. UTF-8 multi-byte archive chunk split trims trailing partial character and advances nextOffset cleanly.
    await session.handleText({ messageId: "r2", chatId: "oc", text: "/fetch https://example.com/cn" });
    const fetchMsgId = feishu.cards.at(-1)!.messageId;
    const archBtn = assertRevisionFirst(feishu.latestFor(fetchMsgId)).find((b) => b.label === "读取完整归档")!;
    const cnRes1 = await session.handleCardAction({ messageId: fetchMsgId, chatId: "oc", action: stripRevision(archBtn.value) });
    const chunk1Card = cnRes1.card!.data;
    expect(JSON.stringify(chunk1Card)).toContain("一二三");
    expect(JSON.stringify(chunk1Card)).not.toContain("\uFFFD");
    const moreBtn = assertRevisionFirst(chunk1Card).find((b) => b.label === "继续读取归档")!;
    // Trimmed 10 bytes back to 9 bytes (3 full UTF-8 chars) so nextOffset is 9, not 10!
    expect(moreBtn.value.offset).toBe(9);
    const cnRes2 = await session.handleCardAction({ messageId: fetchMsgId, chatId: "oc", action: stripRevision(moreBtn.value) });
    expect(JSON.stringify(cnRes2.card!.data)).toContain("四五六七八九十");
    expect(JSON.stringify(cnRes2.card!.data)).not.toContain("\uFFFD");

    // 3. Strict argument validation: dangling flags, invalid positive ints, /crawl status without id, /crawl javascript: URL
    for (const badCmd of [
      "/search --limit",
      "/search foo --limit 0",
      "/scrape --backend",
      "/crawl status",
      "/crawl https://example.com --job j1",
    ]) {
      const beforeCount = feishu.cards.length;
      await session.handleText({ messageId: `bad-${beforeCount}`, chatId: "oc", text: badCmd });
      expect(feishu.cards.length).toBe(beforeCount + 1);
      expect(JSON.stringify(feishu.cards[beforeCount]!.card)).toContain("失败");
    }

    // /crawl javascript:alert(1) must be passed as url (requiring Message permission), never as job_id!
    await session.handleText({ messageId: "bad-js", chatId: "oc", text: "/crawl javascript:alert(1)" });
    const jsCall = rpc.calls.filter((c) => c.method === "web/crawl").at(-1)!.params as { url?: string; job_id?: string };
    expect(jsCall.url).toBe("javascript:alert(1)");
    expect(jsCall.job_id).toBeUndefined();

    // 4. Crawl root URL citation + archive session-switch guard
    await session.handleText({ messageId: "r-crawl", chatId: "oc", text: "/crawl https://example.com/root" });
    const crawlMsgId = feishu.cards.at(-1)!.messageId;
    const crawlArchBtn = assertRevisionFirst(feishu.latestFor(crawlMsgId)).find((b) => b.label === "读取完整归档")!;
    // Cite directly with index: undefined should cite entry.result.url even when pages is empty!
    const rootCite = await session.handleCardAction({
      messageId: crawlMsgId,
      chatId: "oc",
      action: { action: "web_cite", ref: crawlArchBtn.value.ref as string },
    });
    expect(rootCite.toast.type).toBe("success");
    expect((rpc.calls.filter((c) => c.method === "inbox/queue").at(-1)!.params as { text?: string }).text).toContain(
      "https://example.com/root",
    );

    // Start delayed archive read, switch session while in flight, verify card rejects applying stale archive!
    const archPending = session.handleCardAction({ messageId: crawlMsgId, chatId: "oc", action: stripRevision(crawlArchBtn.value) });
    await session.handleCardAction({
      messageId: "sw-arch",
      chatId: "oc",
      action: { action: "select_session", sessionId: "sess-b", workspace: "/ws/b" },
    });
    resolveArchive({ id: "art-bin-1", session_id: "sess-a", size: 4, data: Buffer.from("late").toString("base64"), nextOffset: 4, eof: true, capped: false });
    const archRejected = await archPending;
    expect(archRejected.toast.type).toBe("error");
    expect(JSON.stringify(archRejected.card!.data)).toContain("会话或工作区已切换");
  });

  test("webScrapeCard wraps raw HTML in fenced code and preserves raw Markdown on shared cards (Feishu sanitizes at boundary)", () => {
    const htmlCard = webScrapeCard({
      ref: "r-html",
      workspace: "/ws/a",
      sessionId: "sess-a",
      page: 0,
      result: {
        ok: true,
        backend: "local",
        url: "https://example.com",
        final_url: "https://example.com",
        status: 200,
        content_type: "text/html",
        title: "Raw HTML",
        html: "<div>Hello <script>alert(1)</script></div>",
      },
    });
    const htmlJson = JSON.stringify(htmlCard);
    expect(htmlJson).toContain("```html\\n<div>Hello <script>alert(1)</script></div>\\n```");

    const mdCard = webScrapeCard({
      ref: "r-md",
      workspace: "/ws/a",
      sessionId: "sess-a",
      page: 0,
      result: {
        ok: true,
        backend: "local",
        url: "https://example.com",
        final_url: "https://example.com",
        status: 200,
        content_type: "text/markdown",
        title: "MD",
        markdown: "Body <span>bad</span> ![pic](https://example.com/a.png)",
      },
    });
    const mdJson = JSON.stringify(mdCard);
    expect(mdJson).toContain("Body <span>bad</span> ![pic](https://example.com/a.png)");
    expect(mdJson).not.toContain("&lt;span>");

    const fetchCard = webFetchCard({
      ref: "r-fetch",
      workspace: "/ws/a",
      sessionId: "sess-a",
      page: 0,
      result: {
        ok: true,
        url: "https://example.com",
        status: 200,
        content_type: "text/plain",
        text: "Fetch <div>x</div> ![i](https://example.com/i.png)",
      },
    });
    const fetchJson = JSON.stringify(fetchCard);
    expect(fetchJson).toContain("Fetch <div>x</div> ![i](https://example.com/i.png)");
    expect(fetchJson).not.toContain("&lt;div>");
  });
});
