import { describe, expect, test } from "vitest";
import { createCardBuilders } from "../server/cards.js";
import type { FeishuPort, Store } from "../server/contracts.js";
import { emptyState } from "../server/contracts.js";
import type { RpcClient } from "../server/rpc.js";
import { RpcCallError } from "../server/rpc.js";
import { createSession, filterModels, pageOf } from "../server/session.js";
import type { DaemonStatusResult, WatchNotification } from "../server/rpc-types.js";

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
    },
  };
}

function recordingFeishu() {
  const texts: string[] = [];
  const cards: unknown[] = [];
  const updates: Array<{ messageId: string; card: unknown }> = [];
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
    async updateCard(messageId, card) {
      updates.push({ messageId, card });
    },
  };
  return { port, texts, cards, updates };
}

function fakeRpc(handlers: Record<string, (params: unknown) => unknown> = {}) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const watches: Array<(payload: unknown) => void> = [];
  const disconnectListeners: Array<(error: Error) => void> = [];
  let closed = false;
  const client: RpcClient = {
    async call<T>(method: string, params?: unknown): Promise<T> {
      calls.push({ method, params });
      if (handlers[method]) return handlers[method](params) as T;
      if (method === "initialize") {
        return { protocol: 1, version: "t", build: "b", build_match: true, pid: 1 } as T;
      }
      if (method === "workspace/list") {
        return { workspaces: ["/tmp/ws"] } as T;
      }
      if (method === "turn/start") {
        const body = params as { session_id?: string | null };
        return { session_id: body.session_id ?? "sess-1", turn_id: "turn-1", created: !body.session_id } as T;
      }
      if (method === "inbox/queue") return { seq: 1, turn_id: null } as T;
      if (method === "inbox/steer") return { seq: 1, turn_id: "turn-1", retained: true } as T;
      if (method === "turn/cancel") return { turn_id: "turn-1" } as T;
      return {} as T;
    },
    async subscribe(method, params, onNotification) {
      calls.push({ method, params });
      if (method === "events/watch") watches.push(onNotification);
      return { id: "1", async unsubscribe() {} };
    },
    onDisconnect(listener) {
      disconnectListeners.push(listener);
    },
    close() {
      closed = true;
    },
  };
  return {
    client,
    calls,
    get closed() {
      return closed;
    },
    emit(note: WatchNotification) {
      for (const watch of watches) watch(note);
    },
    disconnect(err = new Error("rpc connection closed")) {
      for (const listener of disconnectListeners) listener(err);
    },
  };
}

async function setup(handlers?: Record<string, (params: unknown) => unknown>) {
  const rpc = fakeRpc(handlers);
  const feishu = recordingFeishu();
  const store = memoryStore();
  const session = await createSession({
    ownerOpenId: "ou_owner",
    store,
    rpc: rpc.client,
    feishu: feishu.port,
    cards: createCardBuilders(),
    version: "0",
  });
  await session.startup();
  return { rpc, feishu, store, session };
}

const origin = { channel: "feishu", user: "ou_owner" };

async function waitFor(pred: () => boolean): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > 1000) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("session", () => {
  test("starts a turn with the feishu message id and origin", async () => {
    const { rpc, session } = await setup();
    await session.handleText({ messageId: "om_1", chatId: "oc", text: "hello" });
    const start = rpc.calls.find((call) => call.method === "turn/start");
    expect(start?.params).toMatchObject({
      workspace: "/tmp/ws",
      turn: { message: "hello" },
      origin,
      client_msg_id: "om_1",
    });
    expect(start?.params).not.toHaveProperty("base_url");
    expect(start?.params).not.toHaveProperty("config");
    const watch = rpc.calls.find((call) => call.method === "events/watch");
    expect(watch?.params).toEqual({ after: 0, origin });
  });

  test("queues while a turn is open, steers when idle, and refuses redirect", async () => {
    const { rpc, feishu, session } = await setup();
    await session.handleText({ messageId: "om_1", chatId: "oc", text: "hello" });
    rpc.emit({
      type: "event",
      session_id: "sess-1",
      workspace: "/tmp/ws",
      project: "/tmp/ws",
      seq: 1,
      cursor: 1,
      turn_id: "turn-1",
      kind: "turn_started",
      payload: { kind: "message" },
    });
    await session.handleText({ messageId: "om_2", chatId: "oc", text: "next" });
    expect(rpc.calls.some((call) => call.method === "inbox/queue" && (call.params as { client_msg_id: string }).client_msg_id === "om_2")).toBe(true);
    rpc.emit({
      type: "event",
      session_id: "sess-1",
      workspace: "/tmp/ws",
      project: "/tmp/ws",
      seq: 2,
      cursor: 2,
      turn_id: "turn-1",
      kind: "turn_finished",
      payload: { text: "done" },
    });
    await waitFor(() => feishu.texts.some((text) => text.includes("回合结束")));
    await session.handleText({ messageId: "om_3", chatId: "oc", text: "/steer later" });
    const steer = rpc.calls.find((call) => call.method === "inbox/steer");
    expect(steer?.params).toMatchObject({ text: "later", client_msg_id: "om_3", origin });
    await session.handleText({ messageId: "om_4", chatId: "oc", text: "/redirect now" });
    expect(rpc.calls.some((call) => call.method === "inbox/redirect")).toBe(false);
    expect(feishu.texts.some((text) => text.includes("不能改道"))).toBe(true);
  });

  test("opens a decision card and updates it when the answer lost the race", async () => {
    const { rpc, feishu, session } = await setup({
      "decision/answer": () => {
        throw new RpcCallError("resolved", -32000, "already_resolved");
      },
    });
    await session.handleText({ messageId: "om_1", chatId: "oc", text: "hello" });
    rpc.emit({
      type: "event",
      session_id: "sess-1",
      workspace: "/tmp/ws",
      project: "/tmp/ws",
      seq: 3,
      cursor: 3,
      turn_id: "turn-1",
      kind: "decision_opened",
      payload: { decision_id: "dec-1", summary: "write MEMORY.md", paths: ["MEMORY.md"], diff: "" },
    });
    await waitFor(() => feishu.cards.some((card) => JSON.stringify(card).includes("dec-1")));
    expect(JSON.stringify(feishu.cards.at(-1))).toContain("dec-1");
    const response = await session.handleCardAction({
      messageId: "om_card",
      chatId: "oc",
      action: { action: "decide", sessionId: "sess-1", decisionId: "dec-1", accepted: true },
    });
    expect(response.toast.content).toBe("已经有人回答了");
    expect(JSON.stringify(feishu.updates.at(-1)?.card)).toContain("已经有人回答了");
  });

  test("an escalate decision shows the program and allows it", async () => {
    const { rpc, feishu, session } = await setup();
    await session.handleText({ messageId: "om_1", chatId: "oc", text: "hello" });
    rpc.emit({
      type: "event",
      session_id: "sess-1",
      workspace: "/tmp/ws",
      project: "/tmp/ws",
      seq: 4,
      cursor: 4,
      turn_id: "turn-1",
      kind: "decision_opened",
      payload: {
        decision_id: "dec-e",
        kind: "escalate",
        summary: "need the network",
        paths: [],
        diff: "print('outside')",
      },
    });
    await waitFor(() => feishu.cards.some((card) => JSON.stringify(card).includes("dec-e")));
    const opened = JSON.stringify(feishu.cards.at(-1));
    expect(opened).toContain("在 sandbox 外运行");
    expect(opened).toContain("need the network");
    expect(opened).toContain("print('outside')");
    expect(opened).toContain("允许运行");
    expect(opened).toContain("拒绝");
    const response = await session.handleCardAction({
      messageId: "om_card",
      chatId: "oc",
      action: { action: "decide", sessionId: "sess-1", decisionId: "dec-e", accepted: true },
    });
    expect(response.toast.content).toBe("已允许运行");
    expect(rpc.calls.find((call) => call.method === "decision/answer")?.params).toEqual({
      session_id: "sess-1",
      decision_id: "dec-e",
      accepted: true,
      origin,
    });
    expect(JSON.stringify(feishu.updates.at(-1)?.card)).toContain("已允许运行");
    rpc.emit({
      type: "event",
      session_id: "sess-1",
      workspace: "/tmp/ws",
      project: "/tmp/ws",
      seq: 5,
      cursor: 5,
      turn_id: "turn-1",
      kind: "decision_opened",
      payload: {
        decision_id: "dec-e2",
        kind: "escalate",
        summary: "again",
        paths: [],
        diff: "print(2)",
      },
    });
    await waitFor(() => feishu.cards.some((card) => JSON.stringify(card).includes("dec-e2")));
    rpc.emit({
      type: "event",
      session_id: "sess-1",
      workspace: "/tmp/ws",
      project: "/tmp/ws",
      seq: 6,
      cursor: 6,
      turn_id: "turn-1",
      kind: "decision_resolved",
      payload: { decision_id: "dec-e2", accepted: false },
    });
    await waitFor(() => JSON.stringify(feishu.updates.at(-1)?.card).includes("已拒绝"));
    expect(JSON.stringify(feishu.updates.at(-1)?.card)).toContain("在 sandbox 外运行");
  });

  test("a question form submits one answer per question", async () => {
    const { rpc, feishu, session } = await setup();
    await session.handleText({ messageId: "om_1", chatId: "oc", text: "hello" });
    const questions = [
      { question: "Pick one", header: "One", options: [{ label: "A", description: "first" }, { label: "B" }], multi: false },
      { question: "Pick some", options: [{ label: "X" }, { label: "Y" }], multi: true },
      { question: "Say it", multi: false },
    ];
    rpc.emit({
      type: "event",
      session_id: "sess-1",
      workspace: "/tmp/ws",
      project: "/tmp/ws",
      seq: 6,
      cursor: 6,
      turn_id: "turn-1",
      kind: "decision_opened",
      payload: { decision_id: "dec-q", kind: "question", summary: "Pick one", paths: [], diff: "", questions },
    });
    await waitFor(() => feishu.cards.some((card) => JSON.stringify(card).includes("dec-q")));
    const opened = JSON.stringify(feishu.cards.at(-1));
    expect(opened).toContain("回答问题");
    expect(opened).toContain("Pick one");
    expect(opened).toContain("first");
    expect(opened).toContain('"tag":"select_static"');
    expect(opened).toContain('"tag":"multi_select_static"');
    expect(opened).toContain('"input_type":"multiline_text"');
    expect(opened).toContain("其他");
    expect(opened).toContain("拒绝回答");
    expect(opened).toContain('"form_action_type":"submit"');
    const declined = await session.handleCardAction({
      messageId: "om_card",
      chatId: "oc",
      action: { action: "decide", sessionId: "sess-1", decisionId: "dec-q", accepted: false },
    });
    expect(declined.toast.content).toBe("已拒绝");
    expect(rpc.calls.filter((call) => call.method === "decision/answer").at(-1)?.params).toEqual({
      session_id: "sess-1",
      decision_id: "dec-q",
      accepted: false,
      origin,
    });
    const submitted = await session.handleCardAction({
      messageId: "om_card",
      chatId: "oc",
      action: { action: "decide", sessionId: "sess-1", decisionId: "dec-q", accepted: true },
      formValue: { q0: "B", q0t: "note", q1: ["X", "Y"], q1t: "", q2t: "plain" },
    });
    expect(submitted.toast.content).toBe("已回答");
    expect(rpc.calls.filter((call) => call.method === "decision/answer").at(-1)?.params).toEqual({
      session_id: "sess-1",
      decision_id: "dec-q",
      accepted: true,
      origin,
      answers: [
        { choices: ["B"], text: "note" },
        { choices: ["X", "Y"], text: null },
        { choices: [], text: "plain" },
      ],
    });
    expect(JSON.stringify(feishu.updates.at(-1)?.card)).toContain("已回答");
  });

  test("/refine asks for a refine turn", async () => {
    const { rpc, session } = await setup();
    await session.handleText({ messageId: "om_9", chatId: "oc", text: "/refine" });
    expect(rpc.calls.find((call) => call.method === "turn/start")?.params).toMatchObject({
      turn: { refine: { global: false } },
      client_msg_id: "om_9",
      origin,
    });
  });

  test("image inputs ride along with idle, queued, steered and redirected messages", async () => {
    const { rpc, session } = await setup();
    const image = { mime: "image/png", data: "aGVsbG8=", name: "shot.png" };
    const second = { mime: "image/jpeg", data: "d29ybGQ=" };
    await session.handleText({ messageId: "om_1", chatId: "oc", text: "look", images: [image] });
    expect(rpc.calls.find((call) => call.method === "turn/start")?.params).toMatchObject({
      turn: { message: "look" },
      images: [image],
    });
    rpc.emit({
      type: "event",
      session_id: "sess-1",
      workspace: "/tmp/ws",
      project: "/tmp/ws",
      seq: 1,
      cursor: 1,
      turn_id: "turn-1",
      kind: "turn_started",
      payload: { kind: "message" },
    });
    await session.handleText({ messageId: "om_2", chatId: "oc", text: "queued", images: [second] });
    const queued = rpc.calls.find(
      (call) => call.method === "inbox/queue" && (call.params as { client_msg_id?: string }).client_msg_id === "om_2",
    );
    expect(queued?.params).toMatchObject({ text: "queued", images: [second] });
    await session.handleText({ messageId: "om_3", chatId: "oc", text: "/steer more", images: [image] });
    const steered = rpc.calls.find(
      (call) => call.method === "inbox/steer" && (call.params as { client_msg_id?: string }).client_msg_id === "om_3",
    );
    expect(steered?.params).toMatchObject({ text: "more", images: [image] });
    await session.handleText({ messageId: "om_4", chatId: "oc", text: "/redirect now", images: [second] });
    const redirected = rpc.calls.find(
      (call) => call.method === "inbox/redirect" && (call.params as { client_msg_id?: string }).client_msg_id === "om_4",
    );
    expect(redirected?.params).toMatchObject({ text: "now", images: [second] });
  });

  test("slash command with a newline before an image line is still a command", async () => {
    const { rpc, session } = await setup();
    const image = { mime: "image/png", data: "aGVsbG8=", name: "shot.png" };
    await session.handleText({ messageId: "om_1", chatId: "oc", text: "hello" });
    rpc.emit({
      type: "event",
      session_id: "sess-1",
      workspace: "/tmp/ws",
      project: "/tmp/ws",
      seq: 1,
      cursor: 1,
      turn_id: "turn-1",
      kind: "turn_started",
      payload: { kind: "message" },
    });
    await session.handleText({
      messageId: "om_2",
      chatId: "oc",
      text: "/steer\n![image](img_key_2)",
      images: [image],
    });
    expect(rpc.calls.find((call) => call.method === "inbox/steer")?.params).toMatchObject({
      text: "![image](img_key_2)",
      images: [image],
    });
    await session.handleText({
      messageId: "om_3",
      chatId: "oc",
      text: "/redirect\n![image](img_key_3)",
      images: [image],
    });
    expect(rpc.calls.find((call) => call.method === "inbox/redirect")?.params).toMatchObject({
      text: "![image](img_key_3)",
      images: [image],
    });
    await session.handleText({ messageId: "om_4", chatId: "oc", text: "/steerfoo" });
    expect(rpc.calls.some((call) => call.method === "inbox/steer" && (call.params as { client_msg_id?: string }).client_msg_id === "om_4")).toBe(false);
  });

  test("/status calls daemon/status with the bridge origin and sends a card", async () => {
    const status: DaemonStatusResult = {
      pid: 42,
      version: "0.4.0",
      build: "b",
      build_match: true,
      started_at: 1,
      uptime_ms: 3_725_000,
      busy_ms: 1000,
      last_activity_at: null,
      process: {
        resident_bytes: 134_217_728,
        virtual_bytes: 268_435_456,
        cpu_time_ms: 1000,
        cpu_percent: 12.5,
        children: { count: 2, resident_bytes: 1024, virtual_bytes: 2048, cpu_time_ms: 50 },
      },
      counts: {
        workspaces: 3,
        trusted_projects: 4,
        sessions_loaded: 5,
        sessions_running: 2,
        sessions_auto: 1,
        sessions_waiting: 1,
        schedules_pending: 2,
        subscribers: 3,
      },
      usage: [
        {
          window: "1h",
          requests: 2,
          input_tokens: 1000,
          cached_input_tokens: 0,
          cache_creation_tokens: 0,
          output_tokens: 500,
          cost_usd: 0.1234,
        },
      ],
      sessions: [],
    };
    const { rpc, feishu, session } = await setup({ "daemon/status": () => status });
    await session.handleText({ messageId: "om_s", chatId: "oc", text: "/status" });
    expect(rpc.calls.find((call) => call.method === "daemon/status")?.params).toEqual({ origin });
    expect(feishu.cards).toHaveLength(1);
    expect(JSON.stringify(feishu.cards[0])).toContain("praxis · 状态");
  });

  test("/workspace picks and switches workspace, resetting session_id for the next turn", async () => {
    const { rpc, feishu, store, session } = await setup({
      "workspace/list": () => ({ workspaces: ["/tmp/ws", "/tmp/ws-two"] }),
    });
    await session.handleCardAction({
      messageId: "om_init",
      chatId: "oc",
      action: { action: "select_workspace", workspace: "/tmp/ws" },
    });
    await session.handleText({ messageId: "om_1", chatId: "oc", text: "first" });
    expect(store.state.sessions["oc"]).toEqual({ workspace: "/tmp/ws", session_id: "sess-1" });

    await session.handleText({ messageId: "om_2", chatId: "oc", text: "/workspace" });
    const picker = JSON.stringify(feishu.cards.at(-1));
    expect(picker).toContain("/tmp/ws");
    expect(picker).toContain("/tmp/ws-two");
    expect(picker).toContain("当前");

    const switched = await session.handleCardAction({
      messageId: "om_picker",
      chatId: "oc",
      action: { action: "select_workspace", workspace: "/tmp/ws-two" },
    });
    expect(switched.toast.content).toBe("已切换到 ws-two");
    expect(store.state.sessions["oc"]).toEqual({ workspace: "/tmp/ws-two", session_id: null });
    expect(JSON.stringify(feishu.updates.at(-1)?.card)).toContain("已切换到 ws-two");

    await session.handleText({ messageId: "om_3", chatId: "oc", text: "second" });
    const nextTurn = rpc.calls.filter((call) => call.method === "turn/start").at(-1)?.params;
    expect(nextTurn).toMatchObject({
      workspace: "/tmp/ws-two",
      session_id: null,
      turn: { message: "second" },
      client_msg_id: "om_3",
      origin,
    });
  });

  test("unbound plain text handles 0, 1, and multiple workspaces", async () => {
    const none = await setup({ "workspace/list": () => ({ workspaces: [] }) });
    await none.session.handleText({ messageId: "om_0", chatId: "oc", text: "hi" });
    expect(none.rpc.calls.some((call) => call.method === "turn/start")).toBe(false);
    expect(none.feishu.texts.at(-1)).toContain("praxis trust allow");

    const single = await setup({ "workspace/list": () => ({ workspaces: ["/tmp/only"] }) });
    await single.session.handleText({ messageId: "om_1", chatId: "oc", text: "hi" });
    expect(single.rpc.calls.find((call) => call.method === "turn/start")?.params).toMatchObject({
      workspace: "/tmp/only",
      session_id: null,
      turn: { message: "hi" },
    });
    expect(single.store.state.sessions["oc"]).toEqual({ workspace: "/tmp/only", session_id: "sess-1" });

    const multi = await setup({ "workspace/list": () => ({ workspaces: ["/tmp/a", "/tmp/b"] }) });
    await multi.session.handleText({ messageId: "om_2", chatId: "oc", text: "hi" });
    expect(multi.rpc.calls.some((call) => call.method === "turn/start")).toBe(false);
    const card = JSON.stringify(multi.feishu.cards.at(-1));
    expect(card).toContain("选好后再发一次");
    expect(card).toContain("/tmp/a");
    expect(card).toContain("/tmp/b");
  });

  describe("model / mode / effort", () => {
    const models = Array.from({ length: 25 }, (_, i) => ({ key: `m${String(i).padStart(2, "0")}`, id: `Vendor/Model-${i}` }));
    const handlers = {
      "models/list": () => ({ current: "m00", models }),
      "session/show": () => ({ model: "m12", effort: "high", mode: "build" }),
      "control/apply": () => ({ report: "ok" }),
    };
    const bound = async () => {
      const ctx = await setup(handlers);
      await ctx.session.handleText({ messageId: "om_1", chatId: "oc", text: "hi" });
      return ctx;
    };
    const text = (ctx: Awaited<ReturnType<typeof bound>>) => JSON.stringify(ctx.feishu.cards.at(-1));

    test("slicing and filter helpers", () => {
      expect(pageOf([1, 2, 3, 4, 5], 2, 2)).toEqual({ items: [5], page: 2, pages: 3 });
      expect(pageOf([1, 2, 3], 2, 9).page).toBe(1);
      expect(pageOf([], 2, 0)).toEqual({ items: [], page: 0, pages: 1 });
      expect(filterModels(models, "VENDOR/model-2").map((m) => m.key)).toEqual(
        ["m02", ...Array.from({ length: 5 }, (_, i) => `m${20 + i}`)],
      );
    });

    test("/model opens on the page of the current model and pages update the same card", async () => {
      const ctx = await bound();
      await ctx.session.handleText({ messageId: "om_2", chatId: "oc", text: "/model" });
      const first = text(ctx);
      expect(first).toContain("第 2/3 页");
      expect(first).toContain('"value":"m10"');
      expect(first).toContain('"value":"m19"');
      expect(first).not.toContain('"value":"m09"');
      expect(ctx.rpc.calls.find((c) => c.method === "models/list")?.params).toEqual({ workspace: "/tmp/ws", origin });

      await ctx.session.handleCardAction({
        messageId: "om_card",
        chatId: "oc",
        action: { action: "model_page", page: 2, filter: "" },
      });
      expect(ctx.feishu.updates.at(-1)?.messageId).toBe("om_card");
      expect(JSON.stringify(ctx.feishu.updates.at(-1)?.card)).toContain("第 3/3 页");
    });

    test("/model <text> filters, an exact id sets directly", async () => {
      const ctx = await bound();
      await ctx.session.handleText({ messageId: "om_2", chatId: "oc", text: "/model model-2" });
      expect(text(ctx)).not.toContain("下一页");
      expect(text(ctx)).toContain('"value":"m02"');
      expect(text(ctx)).not.toContain('"value":"m03"');
      await ctx.session.handleText({ messageId: "om_3", chatId: "oc", text: "/model nothing" });
      expect(ctx.feishu.texts.at(-1)).toContain("没有匹配");

      await ctx.session.handleText({ messageId: "om_4", chatId: "oc", text: "/model m03" });
      expect(ctx.rpc.calls.find((c) => c.method === "control/apply")?.params).toEqual({
        session_id: "sess-1",
        control: { set_model: "m03" },
        origin,
      });
    });

    test("/mode, /effort send control/apply; buttons set the value", async () => {
      const ctx = await bound();
      await ctx.session.handleText({ messageId: "om_2", chatId: "oc", text: "/mode plan" });
      await ctx.session.handleText({ messageId: "om_3", chatId: "oc", text: "/effort low" });
      await ctx.session.handleCardAction({
        messageId: "om_card",
        chatId: "oc",
        action: { action: "set_control", kind: "model", value: "m05" },
      });
      const applied = ctx.rpc.calls.filter((c) => c.method === "control/apply").map((c) => (c.params as { control: unknown }).control);
      expect(applied).toEqual([{ set_mode: "plan" }, { set_effort: "low" }, { set_model: "m05" }]);

      await ctx.session.handleText({ messageId: "om_4", chatId: "oc", text: "/mode" });
      expect(text(ctx)).toContain("build");
      await ctx.session.handleText({ messageId: "om_5", chatId: "oc", text: "/effort" });
      expect(text(ctx)).toContain("xhigh");
    });

    test("/status shows the session's model, mode and effort", async () => {
      const ctx = await setup({ ...handlers, "daemon/status": () => (({
        pid: 1, version: "0", build: "b", build_match: true, started_at: 1, uptime_ms: 1, busy_ms: 1,
        process: { resident_bytes: 1, virtual_bytes: 1, cpu_time_ms: 1, cpu_percent: 1, children: { count: 0, resident_bytes: 0, virtual_bytes: 0, cpu_time_ms: 0 } },
        counts: { workspaces: 1, trusted_projects: 1, sessions_loaded: 1, sessions_running: 0, sessions_auto: 0, sessions_waiting: 0, schedules_pending: 0, subscribers: 0 },
        usage: [], sessions: [],
      })) });
      await ctx.session.handleText({ messageId: "om_1", chatId: "oc", text: "hi" });
      await ctx.session.handleText({ messageId: "om_2", chatId: "oc", text: "/status" });
      expect(JSON.stringify(ctx.feishu.cards.at(-1))).toContain("模型 m12 · 模式 build · effort high");
    });
  });

  test("warns during disconnect, reconnects with cursor, and closes the new client", async () => {
    const statusPayload: DaemonStatusResult = {
      pid: 2, version: "0", build: "b", build_match: true, started_at: 1, uptime_ms: 1, busy_ms: 1,
      process: { resident_bytes: 1, virtual_bytes: 1, cpu_time_ms: 1, cpu_percent: 1, children: { count: 0, resident_bytes: 0, virtual_bytes: 0, cpu_time_ms: 0 } },
      counts: { workspaces: 1, trusted_projects: 1, sessions_loaded: 0, sessions_running: 0, sessions_auto: 0, sessions_waiting: 0, schedules_pending: 0, subscribers: 0 },
      usage: [], sessions: [],
    };
    const first = fakeRpc();
    const second = fakeRpc({ "daemon/status": () => statusPayload });
    const feishu = recordingFeishu();
    const store = memoryStore();
    store.state.cursor = 7;

    let attempts = 0;
    const session = await createSession({
      ownerOpenId: "ou_owner",
      store,
      rpc: first.client,
      feishu: feishu.port,
      cards: createCardBuilders(),
      version: "0",
      reconnectDelayMs: 15,
      reconnect: async () => {
        attempts += 1;
        return second.client;
      },
    });
    await session.startup();

    first.disconnect();
    await session.handleText({ messageId: "om_1", chatId: "oc", text: "/status" });
    expect(feishu.texts.at(-1)).toContain("正在重连");
    expect(feishu.cards).toHaveLength(0);

    await waitFor(() => attempts === 1 && second.calls.some((c) => c.method === "events/watch"));
    expect(second.calls.slice(0, 2).map((c) => c.method)).toEqual(["initialize", "events/watch"]);
    expect(second.calls[1]?.params).toEqual({ after: 7, origin });

    await session.handleText({ messageId: "om_2", chatId: "oc", text: "/status" });
    expect(feishu.cards).toHaveLength(1);

    await session.close();
    expect(second.closed).toBe(true);
  });

  test("reconnect uses new rpc for buffered watch turn_started and closes in-flight pendingRpc", async () => {
    const first = fakeRpc();
    const feishu = recordingFeishu();
    const store = memoryStore();
    store.state.sessions["oc"] = { workspace: "/tmp/ws", session_id: "sess-1" };

    const secondCalls: Array<{ method: string; params: unknown }> = [];
    const second: RpcClient = {
      async call<T>(method: string, params?: unknown): Promise<T> {
        secondCalls.push({ method, params });
        if (method === "initialize") {
          return { protocol: 1, version: "t", build: "b", build_match: true, pid: 2 } as T;
        }
        return {} as T;
      },
      async subscribe(method, params, onNotification) {
        secondCalls.push({ method, params });
        if (method === "events/watch") {
          // Simulate synchronous delivery of buffered turn_started before subscribe() resolves.
          onNotification({
            type: "event",
            cursor: 10,
            session_id: "sess-1",
            workspace: "/tmp/ws",
            project: "ws",
            seq: 1,
            turn_id: "turn-reconnected",
            kind: "turn_started",
            payload: {},
          } satisfies WatchNotification);
        }
        return { id: "1", async unsubscribe() {} };
      },
      close() {},
    };

    const session = await createSession({
      ownerOpenId: "ou_owner",
      store,
      rpc: first.client,
      feishu: feishu.port,
      cards: createCardBuilders(),
      version: "0",
      reconnectDelayMs: 10,
      reconnect: async () => second,
    });
    await session.startup();

    first.disconnect();
    await waitFor(() =>
      secondCalls.some((c) => c.method === "session/subscribe")
      && feishu.cards.length === 1,
    );
    expect(first.calls.some((c) => c.method === "session/subscribe")).toBe(false);
    await session.close();

    // Closing while reconnect is stuck in initialize closes the pending client.
    let pendingClosed = false;
    const first2 = fakeRpc();
    let releaseInit!: () => void;
    const stuckInit: RpcClient = {
      call<T>(method: string): Promise<T> {
        if (method === "initialize") {
          return new Promise<T>((resolve) => {
            releaseInit = () => resolve({ protocol: 1, version: "t", build: "b", build_match: true, pid: 3 } as T);
          });
        }
        return Promise.resolve({} as T);
      },
      async subscribe() {
        return { id: "1", async unsubscribe() {} };
      },
      close() {
        pendingClosed = true;
      },
    };
    let startedReconnect = false;
    const session2 = await createSession({
      ownerOpenId: "ou_owner",
      store: memoryStore(),
      rpc: first2.client,
      feishu: recordingFeishu().port,
      cards: createCardBuilders(),
      version: "0",
      reconnectDelayMs: 10,
      reconnect: async () => {
        startedReconnect = true;
        return stuckInit;
      },
    });
    await session2.startup();
    first2.disconnect();
    await waitFor(() => startedReconnect);
    await session2.close();
    expect(pendingClosed).toBe(true);
    releaseInit();
  });

  test("does not advance cursor past a failed watch event", async () => {
    const rpc = fakeRpc();
    let failFirst = true;
    const port: FeishuPort = {
      async sendText() {},
      async sendCard() {
        if (failFirst) {
          failFirst = false;
          throw new Error("sendCard failed");
        }
        return "om_2";
      },
      async updateCard() {},
    };
    const store = memoryStore();
    store.state.sessions["oc"] = { workspace: "/tmp/ws", session_id: "sess-1" };
    const session = await createSession({
      ownerOpenId: "ou_owner",
      store,
      rpc: rpc.client,
      feishu: port,
      cards: createCardBuilders(),
      version: "0",
    });
    await session.startup();

    rpc.emit({
      type: "event",
      cursor: 41,
      session_id: "sess-1",
      workspace: "/tmp/ws",
      project: "ws",
      seq: 1,
      turn_id: "t1",
      kind: "decision_opened",
      payload: { decision_id: "d1", kind: "write", summary: "write", paths: ["a"], diff: "" },
    });
    rpc.emit({
      type: "event",
      cursor: 42,
      session_id: "sess-other",
      workspace: "/tmp/ws",
      project: "ws",
      seq: 1,
      turn_id: "t2",
      kind: "turn_finished",
      payload: { text: "ok" },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(store.state.cursor).toBe(0);
    await session.close();
  });

  test("keeps watchChain alive after unbound persist failure and honors cursorBlocked in early paths", async () => {
    // 1. Unbound persist() failure rolls back cursor and does not wedge watchChain.
    let failNextSave = true;
    const store1 = memoryStore();
    const origSave = store1.save;
    store1.save = async (next) => {
      if (failNextSave) {
        failNextSave = false;
        throw new Error("disk full");
      }
      return origSave(next);
    };
    store1.state.sessions["oc"] = { workspace: "/tmp/ws", session_id: "sess-bound" };
    const feishu1 = recordingFeishu();
    const rpc1 = fakeRpc();
    const session1 = await createSession({
      ownerOpenId: "ou_owner",
      store: store1,
      rpc: rpc1.client,
      feishu: feishu1.port,
      cards: createCardBuilders(),
      version: "0",
    });
    await session1.startup();

    rpc1.emit({
      type: "event",
      cursor: 10,
      session_id: "sess-unbound",
      workspace: "/tmp/ws",
      project: "ws",
      seq: 1,
      turn_id: "t0",
      kind: "turn_finished",
      payload: { text: "ignored" },
    });
    rpc1.emit({
      type: "event",
      cursor: 11,
      session_id: "sess-bound",
      workspace: "/tmp/ws",
      project: "ws",
      seq: 1,
      turn_id: "t1",
      kind: "decision_opened",
      payload: { decision_id: "d1", kind: "write", summary: "write", paths: ["a"], diff: "" },
    });
    await waitFor(() => feishu1.cards.length === 1);
    expect(store1.state.cursor).toBe(0);
    await session1.close();

    // 2. When cursorBlocked is set by cursor 100, neither takeEarly nor pendingStarts drain advances cursor.
    let failCard = true;
    let releaseTurnStart!: () => void;
    const rpc2 = fakeRpc({
      "turn/start": () =>
        new Promise((resolve) => {
          releaseTurnStart = () =>
            resolve({ session_id: "sess-new", turn_id: "turn-new", duplicate: false });
        }),
    });
    const feishu2: FeishuPort = {
      async sendText() {},
      async sendCard() {
        if (failCard) {
          failCard = false;
          throw new Error("sendCard failed");
        }
        return "om_ok";
      },
      async updateCard() {},
    };
    const store2 = memoryStore();
    store2.state.sessions["oc_old"] = { workspace: "/tmp/ws", session_id: "sess-old" };
    store2.state.sessions["oc_new"] = { workspace: "/tmp/ws", session_id: null };
    const session2 = await createSession({
      ownerOpenId: "ou_owner",
      store: store2,
      rpc: rpc2.client,
      feishu: feishu2,
      cards: createCardBuilders(),
      version: "0",
    });
    await session2.startup();

    const turnPromise = session2.handleText({ messageId: "om_1", chatId: "oc_new", text: "go" });
    await waitFor(() => typeof releaseTurnStart === "function");

    rpc2.emit({
      type: "event",
      cursor: 100,
      session_id: "sess-old",
      workspace: "/tmp/ws",
      project: "ws",
      seq: 1,
      turn_id: "t100",
      kind: "decision_opened",
      payload: { decision_id: "d100", kind: "write", summary: "write", paths: ["a"], diff: "" },
    });
    rpc2.emit({
      type: "event",
      cursor: 101,
      session_id: "sess-new",
      workspace: "/tmp/ws",
      project: "ws",
      seq: 1,
      turn_id: "turn-new",
      kind: "turn_started",
      payload: {},
    });
    rpc2.emit({
      type: "event",
      cursor: 102,
      session_id: "sess-orphan",
      workspace: "/tmp/ws",
      project: "ws",
      seq: 1,
      turn_id: "t102",
      kind: "turn_finished",
      payload: { text: "orphan" },
    });

    releaseTurnStart();
    await turnPromise;
    expect(store2.state.cursor).toBe(0);
    await session2.close();
  });

  test("delivers buffered early events even if another bound session advances state.cursor", async () => {
    let releaseTurnStart!: () => void;
    const rpc = fakeRpc({
      "turn/start": () =>
        new Promise((resolve) => {
          releaseTurnStart = () =>
            resolve({ session_id: "sess-a", turn_id: "turn-a", duplicate: false });
        }),
    });
    const feishu = recordingFeishu();
    const store = memoryStore();
    store.state.sessions["oc_a"] = { workspace: "/tmp/ws", session_id: null };
    store.state.sessions["oc_b"] = { workspace: "/tmp/ws", session_id: "sess-b" };
    const session = await createSession({
      ownerOpenId: "ou_owner",
      store,
      rpc: rpc.client,
      feishu: feishu.port,
      cards: createCardBuilders(),
      version: "0",
    });
    await session.startup();

    const turnPromise = session.handleText({ messageId: "om_1", chatId: "oc_a", text: "go" });
    await waitFor(() => typeof releaseTurnStart === "function");

    // Event for unbound session A (cursor 100) enters early; bound session B (cursor 101) delivers its UI,
    // while state.cursor stays held behind 100 until A's takeEarly finishes.
    rpc.emit({
      type: "event",
      cursor: 100,
      session_id: "sess-a",
      workspace: "/tmp/ws",
      project: "ws",
      seq: 1,
      turn_id: "turn-a",
      kind: "decision_opened",
      payload: { decision_id: "d100", kind: "write", summary: "write", paths: ["a"], diff: "" },
    });
    rpc.emit({
      type: "event",
      cursor: 101,
      session_id: "sess-b",
      workspace: "/tmp/ws",
      project: "ws",
      seq: 1,
      turn_id: "turn-b",
      kind: "turn_finished",
      payload: { text: "b done" },
    });
    await waitFor(() => feishu.cards.length === 1);
    expect(store.state.cursor).toBe(0);

    releaseTurnStart();
    await turnPromise;
    expect(feishu.cards.some((card) => JSON.stringify(card).includes("d100"))).toBe(true);
    expect(store.state.cursor).toBe(101);
    await session.close();
  });

  test("keeps state.cursor before failed early event even if a later bound session succeeded first", async () => {
    let releaseTurnStart!: () => void;
    const rpc = fakeRpc({
      "turn/start": () =>
        new Promise((resolve) => {
          releaseTurnStart = () =>
            resolve({ session_id: "sess-a", turn_id: "turn-a", duplicate: false });
        }),
    });
    const cards: unknown[] = [];
    const feishu: FeishuPort = {
      async sendText() {},
      async sendCard(_chatId, card) {
        if (JSON.stringify(card).includes("d100")) {
          throw new Error("sendCard failed for d100");
        }
        cards.push(card);
        return `om_${cards.length}`;
      },
      async updateCard() {},
    };
    const store = memoryStore();
    store.state.sessions["oc_a"] = { workspace: "/tmp/ws", session_id: null };
    store.state.sessions["oc_b"] = { workspace: "/tmp/ws", session_id: "sess-b" };
    const session = await createSession({
      ownerOpenId: "ou_owner",
      store,
      rpc: rpc.client,
      feishu,
      cards: createCardBuilders(),
      version: "0",
    });
    await session.startup();

    const turnPromise = session.handleText({ messageId: "om_1", chatId: "oc_a", text: "go" });
    await waitFor(() => typeof releaseTurnStart === "function");

    rpc.emit({
      type: "event",
      cursor: 100,
      session_id: "sess-a",
      workspace: "/tmp/ws",
      project: "ws",
      seq: 1,
      turn_id: "turn-a",
      kind: "decision_opened",
      payload: { decision_id: "d100", kind: "write", summary: "write", paths: ["a"], diff: "" },
    });
    rpc.emit({
      type: "event",
      cursor: 101,
      session_id: "sess-b",
      workspace: "/tmp/ws",
      project: "ws",
      seq: 1,
      turn_id: "turn-b",
      kind: "turn_finished",
      payload: { text: "b done" },
    });
    await waitFor(() => cards.length === 1);
    expect(store.state.cursor).toBe(0);

    releaseTurnStart();
    await turnPromise;
    expect(store.state.cursor).toBe(0);
    await session.close();
  });
});
