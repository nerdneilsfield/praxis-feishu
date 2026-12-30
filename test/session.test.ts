import { describe, expect, spyOn, test } from "bun:test";
import { readConfig, startBridge } from "../index.server.js";
import { createCardBuilders } from "../server/cards.js";
import type { CardAction, FeishuChannel, FeishuPort, Store } from "../server/contracts.js";
import { emptyState } from "../server/contracts.js";
import { logError } from "../server/log.js";
import type { RpcClient } from "../server/rpc.js";
import { RpcCallError } from "../server/rpc.js";
import { pageOf } from "../server/history.js";
import { createSession, filterModels, parseCommand } from "../server/session.js";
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
      state.watched = structuredClone(next.watched);
      state.liveRefresh = next.liveRefresh;
      state.behavior = next.behavior;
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
  const sessionSubs = new Map<string, Array<(payload: unknown) => void>>();
  const unsubscribed: Array<{ method: string; sessionId?: string }> = [];
  const disconnectListeners: Array<(error: Error) => void> = [];
  let closed = false;
  const client: RpcClient = {
    async call<T>(method: string, params?: unknown): Promise<T> {
      calls.push({ method, params });
      if (handlers[method]) return handlers[method](params) as T;
      if (method === "initialize") {
        return { protocol: 2, version: "t", build: "b", build_match: true, pid: 1 } as T;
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
      const sessionId = (params as { session_id?: string } | undefined)?.session_id;
      if (method === "session/subscribe" && sessionId) {
        const list = sessionSubs.get(sessionId) ?? [];
        list.push(onNotification);
        sessionSubs.set(sessionId, list);
      }
      return {
        id: "1",
        async unsubscribe() {
          unsubscribed.push({ method, sessionId });
          if (method === "session/subscribe" && sessionId) {
            const list = sessionSubs.get(sessionId) ?? [];
            sessionSubs.set(sessionId, list.filter((fn) => fn !== onNotification));
          }
        },
      };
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
    unsubscribed,
    get closed() {
      return closed;
    },
    emit(note: WatchNotification) {
      for (const watch of watches) watch(note);
    },
    emitSession(sessionId: string, note: unknown) {
      for (const listener of sessionSubs.get(sessionId) ?? []) listener(note);
    },
    disconnect(err = new Error("rpc connection closed")) {
      for (const listener of disconnectListeners) listener(err);
    },
  };
}

async function setup(handlers?: Record<string, (params: unknown) => unknown>, reconnect?: () => Promise<RpcClient>) {
  const rpc = fakeRpc(handlers);
  const feishu = recordingFeishu();
  const store = memoryStore();
  const session = await createSession({
    ownerOpenId: "ou_owner",
    store,
    rpc: rpc.client,
    reconnect, reconnectDelayMs: 10,
    feishu: feishu.port,
    cards: createCardBuilders(),
    version: "0",
  });
  await session.startup();
  return { rpc, feishu, store, session };
}

function actions(node: unknown): CardAction[] {
  if (!node || typeof node !== "object") return [];
  if ("type" in node && node.type === "callback" && "value" in node) return [node.value as CardAction];
  return Object.values(node).flatMap(actions);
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
  test("Feishu form correction changes click identity, keeps input and submits the corrected form",async()=>{
    const row={id:5,title:"校对",notes:"保留这段文字",status:"pending",version:1};
    const {session,rpc}=await setup({"tasks/list":()=>({tasks:[row]}),"tasks/change":()=>row});
    const click=(action:CardAction,formValue?:Record<string,unknown>)=>session.handleCardAction({messageId:"om_work",chatId:"oc",action,formValue});
    const menu=await click({action:"open_work",page:"tasks"});
    const form=await click(actions(menu.card)[1]!);
    const submit=actions(form.card)[0]!;
    const bad=await click(submit,{title:"",notes:row.notes});
    expect(bad.toast.type).toBe("error");
    expect(JSON.stringify(bad.card)).toContain(row.notes);
    const corrected=actions(bad.card)[0]!;
    expect(JSON.stringify(corrected).slice(0,128)).not.toBe(JSON.stringify(submit).slice(0,128));
    const ok=await click(corrected,{title:row.title,notes:row.notes});
    expect(ok.toast.type).not.toBe("error");
    expect(rpc.calls.filter(c=>c.method==="tasks/change")).toHaveLength(1);
  });

  test("help opens settings, returns home and reopens settings on the same message", async () => {
    const { session, feishu } = await setup();
    const click = (page: "settings" | "home") => session.handleCardAction({
      messageId: "om_help", chatId: "oc", action: { action: "open_help", page },
    });
    const first = await click("settings");
    expect(first.card?.type).toBe("raw");
    expect(JSON.stringify(first.card?.data)).toContain("返回帮助");
    const home = await click("home");
    expect(JSON.stringify(home.card?.data)).toContain("命令说明");
    const next = await click("settings");
    expect(JSON.stringify(next.card?.data)).toContain('"kind":"permissions"');
    expect(next.card?.data).not.toEqual(first.card?.data);
    expect(feishu.updates).toEqual([]);
    expect(feishu.cards).toEqual([]);
  });

  test("help destinations stay readable without a session or a connection", async () => {
    const { session, rpc } = await setup({
      "daemon/status": () => { throw new Error("status unavailable"); },
      "session/show": () => { throw new Error("session missing"); },
    });
    const click = (action: CardAction) => session.handleCardAction({ messageId: "help", chatId: "oc", action });
    const home = await click({ action: "open_help", page: "home" });
    for (const action of actions(home.card?.data)) {
      const result = await click(action);
      expect(result.card?.data, action.action).toBeDefined();
      if (action.action === "open_outline") expect(JSON.stringify(result.card?.data)).toContain("选择会话");
      if (action.action === "open_status") expect(JSON.stringify(result.card?.data)).toContain("status unavailable");
    }
    const stale = await click({ action: "select_session", workspace: "/tmp/ws", sessionId: "missing" });
    expect(stale.toast.type).toBe("error");
    expect(JSON.stringify((await click({ action: "open_help", page: "home" })).card?.data)).not.toContain("missing");
    rpc.disconnect();
    const offline = await click({ action: "open_history" });
    expect(JSON.stringify(offline.card?.data)).toContain("连接已断开");
    expect(actions(offline.card?.data)).toContainEqual(expect.objectContaining({ action: "open_help" }));
    await session.close();
  });

  test("restores current tool progress, ignores old turns and protects a stale queue", async () => {
    const second = fakeRpc({
      "sessions/list": () => ({ sessions: [
        { session_id: "sess-1", workspace: "/tmp/ws", state: "running", turn_id: "turn-1" },
      ] }),
    });
    const { session, rpc, feishu, store } = await setup({}, async () => second.client);
    await session.handleText({ messageId: "om_1", chatId: "oc", text: "start" });
    const send = (seq: number, kind: string, payload: unknown, turn_id = "turn-1") =>
      rpc.emitSession("sess-1", { type: "event", turn_id, seq, kind, payload });
    expect(rpc.calls.find(c => c.method === "session/subscribe")?.params).toEqual({
      session_id: "sess-1", after: 0, snapshot_only: true, origin,
    });
    const emit = (note: object) => rpc.emitSession("sess-1", { turn_id: "turn-1", ...note });
    const progress = {
      task: "跑回归", execution_id: "c1", phase: "executing", tool: "shell", command: "cargo test", calls: 1,
      started_at: Date.now() - 60_000, text: "文🌟撤回", reasoning: "思撤回",
    };
    emit({ type: "state", caught_up: true, busy: true, progress });
    send(1, "execution_started", {command:"old"}, "turn-old");
    const refresh = async () => {
      await session.handleCardAction({messageId:"m",chatId:"oc",action:{action:"reply_refresh",turnId:"turn-1",sessionId:"sess-1"}});
      return JSON.stringify(feishu.updates.at(-1)?.card);
    };
    expect(await refresh()).toContain("正在运行 shell: cargo test · 1 次工具调用");
    send(2, "progress_updated", { execution_id: "c1", label: "处理", current: 0, total: 10 });
    send(3, "progress_updated", { execution_id: "old", label: "过期" });
    expect(await refresh()).toContain("处理 0/10");
    send(4, "execution_finished", {execution_id:"c1", tool:"shell", command:"cargo test", exit_code:2, duration_ms:42});
    expect(await refresh()).toContain("失败 · exit 2");
    send(5, "model_retry", {rollback:true, text_bytes:7, reasoning_bytes:3});
    emit({type:"delta", delta:"新"});
    emit({type:"reasoning_delta", delta:"路"});
    send(6, "model_retry", {rollback:false});
    const updated = await refresh();
    expect(updated).toContain("文🌟新");
    expect(updated).toContain("思路");
    expect(updated).not.toContain("撤回");
    rpc.disconnect();
    await waitFor(() => second.calls.some(c => c.method === "session/subscribe"));
    second.emitSession("sess-1", {
      type: "state", caught_up: true, busy: true, turn_id: "turn-1",
      progress: {...progress, text:"恢复", reasoning:"新思路", calls:3, progress:{label:"恢复进度",current:8,total:10}},
    });
    expect(await refresh()).toContain("恢复进度 8/10");
    second.emitSession("sess-1", {type:"delta", delta:"后续"});
    const restored = await refresh();
    expect(restored).toContain("恢复后续");
    expect(restored).toContain("任务 · 跑回归");
    expect(feishu.updates.at(-1)?.messageId).toBe("om_1");
    expect(restored).toContain("3 次工具调用");
    expect(restored).not.toContain("文🌟");
    expect(feishu.cards).toHaveLength(1);
    for (const cursor of [1, 2]) {
      second.emit({ type: "event", session_id: "sess-1", workspace: "/tmp/ws", project: "ws", seq: 7,
        cursor, turn_id: "turn-1", kind: "turn_finished", payload: { text: "恢复完成" } });
    }
    await waitFor(() => store.state.cursor === 2);
    const finals = feishu.updates.filter(u => JSON.stringify(u.card).includes("恢复完成"));
    expect(finals.map(u => u.messageId)).toEqual(["om_1"]);
    expect(actions(finals[0]?.card).some(a => a.action === "cancel")).toBe(false);
    const result = await session.handleCardAction({messageId:"q",chatId:"oc",action:{action:"clear_queue",sessionId:"other"}});
    expect(result.toast.type).toBe("warning");
    expect(rpc.calls.some((c) => c.method === "inbox/dismiss")).toBe(false);
    await session.close();
  });

  test("switching keeps the old turn and history page separate from the new input target", async () => {
    const { session, feishu, rpc, store } = await setup({
      "session/historyPage": (p) => {
        const { session_id, before } = p as { session_id: string; before?: number };
        return { has_more: !before, events: [
          { seq: before ? 1 : 11, kind: "turn_finished", payload: { text: session_id + (before ? " older" : " latest") } },
        ] };
      },
    });
    const click = (action: CardAction) => session.handleCardAction({ chatId: "oc", messageId: "om_history", action });
    await session.handleText({ chatId: "oc", messageId: "a", text: "start" });
    const first = await click({ action: "open_history" });
    const older = actions(first.card?.data).find(a => a.action === "open_history" && a.beforeSeq === 11)!;
    await click({ action: "select_session", sessionId: "sess-b", workspace: "/tmp/ws" });
    await session.handleText({ chatId: "oc", messageId: "b", text: "start" });
    const page = await click(older);
    expect(JSON.stringify(page.card?.data)).toContain("sess-1 older");
    for (const id of ["sess-1", "sess-b"]) {
      rpc.emitSession(id, { type: "state", caught_up: true, busy: true, turn_id: "turn-1" });
      rpc.emitSession(id, { type: "delta", turn_id: "turn-1", delta: id + " progress" });
      await click({ action: "reply_refresh", sessionId: id, turnId: "turn-1" });
      expect(JSON.stringify(feishu.updates.at(-1)?.card)).toContain(id + " progress");
    }
    rpc.emit({ type: "event", session_id: "sess-1", workspace: "/tmp/ws", project: "ws", seq: 2,
      cursor: 2, turn_id: "turn-1", kind: "turn_finished", payload: { text: "A done" } });
    await waitFor(() => store.state.cursor === 2);
    expect(feishu.updates.map(u => u.messageId)).toEqual(["om_1", "om_2", "om_1"]);
    expect(JSON.stringify(feishu.updates.at(-1)?.card)).toContain("A done");
    const cancel = actions(feishu.cards[0]).find(a => a.action === "cancel")!;
    await click(cancel);
    expect(rpc.calls.some(c => c.method === "turn/cancel")).toBe(false);
    await click(actions(feishu.cards[1]).find(a => a.action === "cancel")!);
    expect(rpc.calls.at(-1)).toEqual({ method: "turn/cancel", params: { session_id: "sess-b", turn_id: "turn-1", origin } });
    expect(store.state.sessions.oc?.session_id).toBe("sess-b");
    await session.close();
  });

  test("panel follow-up uses the original session and stable action after switching chats", async () => {
    const panel = { session_id: "sess-1", turn_id: "turn-1", id: "p1", title: "结果", body: "完成",
      revision: 2, actions: [{ name: "again", label: "再试一次" }] };
    const { rpc, session, store } = await setup({
      "ui/panels": () => ({ panels: [panel] }),
      "inbox/queue": () => ({ seq: 7, turn_id: "turn-2" }),
    });
    const click = (action: CardAction) => session.handleCardAction({ chatId: "oc", messageId: "om_panel", action });
    await click({ action: "select_session", sessionId: "sess-b", workspace: "/tmp/ws" });
    const action = actions(createCardBuilders().panel({ ...panel, updated_at: 1 }))[0]!;
    expect((await click(action)).toast.type).toBe("success");
    expect(rpc.calls.find(c => c.method === "inbox/queue")?.params).toMatchObject({
      session_id: "sess-1", origin,
      text: JSON.stringify({ panel_id: "p1", turn_id: "turn-1", revision: 2, action: "again" }),
    });
    expect(store.state.sessions.oc?.session_id).toBe("sess-b");
    await session.close();
  });

  test("long reply pages use the original session and turn", async () => {
    const { session, rpc } = await setup({
      "session/historyPage": (params) => (params as {before?:number}).before === 8
        ? {has_more:false, events:[{seq:3, kind:"model_output", payload:[{reasoning_content:["早"]}]}]}
        : {has_more:true, events:[
          {seq:8, kind:"model_output", payload:[{reasoning_content:["晚"]}]},
          {seq:9, kind:"turn_finished", turn_id:"t1", payload:{text:"首".repeat(3499)+"🌟最后一段"}},
        ]},
    });
    const result = await session.handleCardAction({messageId:"m",chatId:"oc",action:{action:"reply_page",sessionId:"other",turnId:"t1",page:1}});
    expect(rpc.calls.at(-1)?.params).toMatchObject({session_id:"other",turn_id:"t1",before:8,limit:10,origin});
    const page = JSON.stringify(result.card?.data);
    expect(page).toContain("🌟最后一段");
    expect(page).toContain("上一页");
    expect(page).toContain("早晚");
  });

  test("Markdown 附件正文不触发命令，空闲开始回合，忙时排队", async () => {
    const { rpc, session } = await setup();
    const file = { chatId: "oc", markdownName: "资料.md", text: "/cancel\n!sh ignore" };
    await session.handleText({ ...file, messageId: "om_md" });
    const start = rpc.calls.find(call => call.method === "turn/start");
    expect(start?.params).toMatchObject({ origin, client_msg_id: "om_md", turn: { message: expect.stringContaining(file.text) } });
    rpc.emit({ type: "event", session_id: "sess-1", workspace: "/tmp/ws", project: "/tmp/ws", seq: 1, cursor: 1,
      turn_id: "turn-1", kind: "turn_started", payload: { kind: "message" } });
    await session.handleText({ ...file, messageId: "om_queue", text: "!py ignore" });
    expect(rpc.calls.find(call => call.method === "inbox/queue")?.params).toMatchObject({ origin, session_id: "sess-1",
      client_msg_id: "om_queue", text: expect.stringContaining("资料.md") });
    expect(rpc.calls.some(call => call.method === "turn/cancel")).toBe(false);
  });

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
    await waitFor(() => JSON.stringify(feishu.updates).includes("done"));
    expect(feishu.texts).not.toContain("回合结束\ndone");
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
    const help = async () => JSON.stringify((await session.handleCardAction({
      chatId: "oc", messageId: "help", action: { action: "open_help", page: "home" },
    })).card?.data);
    expect(await help()).toContain("会话 sess-1 · 待决定 1");
    const response = await session.handleCardAction({
      messageId: "om_card",
      chatId: "oc",
      action: { action: "decide", sessionId: "sess-1", decisionId: "dec-1", accepted: true },
    });
    expect(response.toast.content).toBe("已经有人回答了");
    expect(JSON.stringify(feishu.updates.at(-1)?.card)).toContain("已经有人回答了");
    expect(await help()).toContain("待决定 0");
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
    expect(opened).toContain("允许一次");
    expect(opened).toContain("本会话记住");
    expect(opened).toContain("拒绝");
    const response = await session.handleCardAction({
      messageId: "om_card",
      chatId: "oc",
      action: { action: "decide", sessionId: "sess-1", decisionId: "dec-e", accepted: true, remember: true },
    });
    expect(response.toast.content).toBe("已允许运行");
    expect(rpc.calls.find((call) => call.method === "decision/answer")?.params).toEqual({
      session_id: "sess-1",
      decision_id: "dec-e",
      accepted: true,
      remember: true,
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
    const ask = async (decisionId: string, seq: number) => {
      rpc.emit({
        type: "event", session_id: "sess-1", workspace: "/tmp/ws", project: "/tmp/ws",
        seq, cursor: seq, turn_id: "turn-1", kind: "decision_opened",
        payload: { decision_id: decisionId, kind: "question", summary: "Pick one", paths: [], diff: "", questions },
      });
      await waitFor(() => feishu.cards.some(card => JSON.stringify(card).includes(decisionId)));
    };
    await ask("dec-q", 6);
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
    const stale = await session.handleCardAction({
      messageId: "om_card", chatId: "oc",
      action: { action: "decide", sessionId: "sess-1", decisionId: "dec-q", accepted: true },
    });
    expect(stale.toast.content).toBe("已经有人回答了");
    expect(rpc.calls.filter(call => call.method === "decision/answer")).toHaveLength(1);
    await ask("dec-next", 7);
    const submitted = await session.handleCardAction({
      messageId: "om_next",
      chatId: "oc",
      action: { action: "decide", sessionId: "sess-1", decisionId: "dec-next", accepted: true },
      formValue: { q0: "B", q0t: "note", q1: ["X", "Y"], q1t: "", q2t: "plain" },
    });
    expect(submitted.toast.content).toBe("已回答");
    expect(rpc.calls.filter((call) => call.method === "decision/answer").at(-1)?.params).toEqual({
      session_id: "sess-1",
      decision_id: "dec-next",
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
    expect(JSON.stringify(switched.card?.data)).toContain("已切换到 ws-two");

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

    test("help opens model and permissions choices without applying changes", async () => {
      const ctx = await bound();
      for (const kind of ["model", "permissions"] as const) {
        const result = await ctx.session.handleCardAction({
          messageId: "om_help", chatId: "oc", action: { action: "open_control", kind },
        });
        const card = JSON.stringify(result.card?.data);
        expect(card).toContain('"kind":"' + kind + '"');
        expect(card).toContain("返回帮助");
      }
      expect(ctx.rpc.calls.some((call) => call.method === "control/apply")).toBe(false);
    });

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

      const modelPage = await ctx.session.handleCardAction({
        messageId: "om_card",
        chatId: "oc",
        action: { action: "model_page", sessionId: "sess-1", page: 2, filter: "" },
      });
      expect(ctx.feishu.updates).toEqual([]);
      expect(JSON.stringify(modelPage.card?.data)).toContain("第 3/3 页");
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
      const saved = await ctx.session.handleCardAction({
        messageId: "om_card",
        chatId: "oc",
        action: { action: "set_control", sessionId: "sess-1", kind: "model", value: "m05" },
      });
      expect(JSON.stringify(saved.card?.data)).toContain("m12");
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
          return { protocol: 2, version: "t", build: "b", build_match: true, pid: 2 } as T;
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
            releaseInit = () => resolve({ protocol: 2, version: "t", build: "b", build_match: true, pid: 3 } as T);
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

  describe("sessions, status, history, queue, behavior, permissions & controls", () => {
    const sampleSessions = [
      {
        session_id: "sess-idle-1",
        workspace: "/tmp/ws-a",
        project: "/tmp/ws-a",
        last_seq: 10,
        state: "idle",
        turn_id: null,
        pending: 0,
        parent: null,
        name: "alpha",
        group: null,
        title: "fix alpha",
        failed: false,
        children: 0,
        waiting: false,
        depth: 0,
        unattended: 0,
        limited: false,
      },
      {
        session_id: "sess-run-2",
        workspace: "/tmp/ws-b",
        project: "/tmp/ws-b",
        last_seq: 20,
        state: "running",
        turn_id: "turn-live",
        pending: 1,
        parent: null,
        name: "beta",
        group: null,
        title: "train model",
        failed: false,
        children: 0,
        waiting: false,
        depth: 0,
        unattended: 0,
        limited: false,
      },
    ];

    test("/sessions, select_session (attaching live progress), and /new", async () => {
      const ctx = await setup({
        "workspace/list": () => ({ workspaces: ["/tmp/ws-a", "/tmp/ws-b"] }),
        "sessions/list": () => ({ sessions: sampleSessions }),
        "session/show": (p) => {
          const { session_id } = p as { session_id: string };
          return session_id === "sess-run-2"
            ? { model: "m1", effort: "high", mode: "build", name: "beta", last_turn: { turn_id: "turn-live", state: "running" } }
            : { model: "m1", effort: "high", mode: "build", name: "created" };
        },
        "session/create": () => ({ session_id: "sess-new-3", name: "gamma" }),
      });

      await ctx.session.handleText({ messageId: "om_1", chatId: "oc", text: "/sessions" });
      const pickerJson = JSON.stringify(ctx.feishu.cards.at(-1));
      expect(pickerJson).toContain("praxis · 选择会话");
      expect(pickerJson).toContain("sess-run-2");
      expect(pickerJson).toContain("sess-idle-1");

      // Selecting a running session binds it and immediately opens live progress tracking.
      const res = await ctx.session.handleCardAction({
        messageId: "om_picker",
        chatId: "oc",
        action: { action: "select_session", sessionId: "sess-run-2", workspace: "/tmp/ws-b" },
      });
      expect(res.toast.type).toBe("success");
      expect(ctx.store.state.sessions["oc"]).toEqual({ workspace: "/tmp/ws-b", session_id: "sess-run-2" });
      expect(ctx.rpc.calls.some((c) => c.method === "session/subscribe")).toBe(true);
      expect(JSON.stringify(ctx.feishu.cards.at(-1))).toContain("praxis · beta · 进行中");
      expect(JSON.stringify(res.card?.data)).toContain("进行中（已接管实时进展）");

      // /new creates a new session in the bound workspace and binds to it.
      await ctx.session.handleText({ messageId: "om_2", chatId: "oc", text: "/new" });
      expect(ctx.store.state.sessions["oc"]).toEqual({ workspace: "/tmp/ws-b", session_id: "sess-new-3" });
      expect(JSON.stringify(ctx.feishu.cards.at(-1))).toContain("已新建并切换到会话");
    });

    test("/overview and /status show daemon overview and bound session details", async () => {
      const ctx = await setup({
        "workspace/list": () => ({ workspaces: ["/tmp/ws-a"] }),
        "sessions/list": () => ({ sessions: sampleSessions }),
        "daemon/status": () => ({
          pid: 1, version: "0.4.4", build: "b", build_match: true, started_at: 1, uptime_ms: 1000, busy_ms: 500,
          process: { resident_bytes: 1024, virtual_bytes: 2048, cpu_time_ms: 10, cpu_percent: 1.5, children: { count: 1, resident_bytes: 0, virtual_bytes: 0, cpu_time_ms: 0 } },
          counts: { workspaces: 1, trusted_projects: 1, sessions_loaded: 2, sessions_running: 1, sessions_auto: 0, sessions_waiting: 0, schedules_pending: 0, subscribers: 1 },
          usage: [], sessions: [],
        }),
        "session/show": () => ({
          model: "gpt-6", effort: "high", mode: "build", name: "alpha",
          permissions: { mode: "workspace-write", approval: "auto", network: true, gpu: true, writable_roots: ["/data"] },
          goal: { text: "ship it", done: false },
          pending: 2, last_seq: 15,
        }),
        "session/context": () => ({ estimated_tokens: 12000, input_budget: 100000, context_window: 128000 }),
        "session/usage": () => ({ requests: 4, input_tokens: 8000, output_tokens: 2000, cost_usd: 0.25 }),
        "session/pending": () => ({ session_id: "sess-idle-1", pending: [{ seq: 11, kind: "queue", text: "next" }] }),
      });
      await ctx.session.handleCardAction({
        messageId: "om_pick",
        chatId: "oc",
        action: { action: "select_session", sessionId: "sess-idle-1", workspace: "/tmp/ws-a" },
      });

      await ctx.session.handleText({ messageId: "om_ov", chatId: "oc", text: "/overview" });
      const ov = JSON.stringify(ctx.feishu.cards.at(-1));
      expect(ov).toContain("praxis · 总览");
      expect(ov).toContain("select_session");

      await ctx.session.handleText({ messageId: "om_st", chatId: "oc", text: "/status" });
      const st = JSON.stringify(ctx.feishu.cards.at(-1));
      expect(st).toContain("praxis · 当前会话状态");
      expect(st).toContain("自动 (auto) · 网络 · GPU · +1目录");
      expect(st).toContain("当前上下文（估算）：12K / 128K");
      expect(st).toContain("ship it");
    });

    test("/history paginates excerpts and /queue manages pending inbox items", async () => {
      const events = Array.from({ length: 14 }, (_, i) => ({
        seq: i + 1,
        cursor: i + 1,
        at: `2026-12-18T10:${String(i).padStart(2, "0")}:00+08:00`,
        turn_id: `t${i + 1}`,
        kind: i % 2 === 0 ? "user_message" : "turn_finished",
        payload: i % 2 === 0 ? { content: `q-${i + 1}` } : { text: `a-${i + 1}` },
      }));
      let pending = [
        { seq: 21, kind: "queue", text: "first queued" },
        { seq: 22, kind: "queue", text: "second queued" },
        { seq: 23, kind: "queue", text: "child report", retained: true },
        { seq: 24, kind: "queue", text: "scheduled task", from: "schedule:1" },
        { seq: 25, kind: "queue", text: "agent report", from: "peer", from_name: "Builder", retained: true, can_route: true },
      ];
      const dismissed: number[] = [];
      const ctx = await setup({
        "session/historyPage": (params) => {
          const {before, limit} = params as {before?:number; limit:number};
          const older = events.filter(e => before === undefined || e.seq < before);
          return { events: older.slice(-limit), has_more: older.length > limit };
        },
        "session/pending": () => ({ session_id: "sess-1", pending }),
        "inbox/dismiss": (p) => {
          const { seq } = p as { seq: number };
          dismissed.push(seq);
          pending = pending.filter((x) => x.seq !== seq);
          return { seq };
        },
      });
      await ctx.session.handleText({ messageId: "om_0", chatId: "oc", text: "hello" });

      await ctx.session.handleText({ messageId: "om_h1", chatId: "oc", text: "/history" });
      const firstPage = JSON.stringify(ctx.feishu.cards.at(-1));
      expect(firstPage).toContain("a-14");
      expect(firstPage).not.toContain("q-1\\n");
      expect(firstPage).toContain("更早记录");

      await ctx.session.handleText({ messageId: "om_h2", chatId: "oc", text: "/history more" });
      const olderPage = JSON.stringify(ctx.feishu.cards.at(-1));
      expect(olderPage).toContain("q-1");

      await ctx.session.handleText({ messageId: "om_q", chatId: "oc", text: "/queue" });
      const queueText = JSON.stringify(ctx.feishu.cards.at(-1));
      expect(queueText).toContain("first queued");
      expect(queueText).not.toContain("child report");
      expect(queueText).toContain("scheduled task");
      expect(queueText).not.toContain("删除 #24");
      expect(queueText).toContain("Agent · Builder");
      expect(queueText).toContain("下一步补充 #25");
      expect(queueText).not.toContain("下一步补充 #24");
      await ctx.session.handleCardAction({ messageId: "om_q_card", chatId: "oc",
        action: { action: "steer_inbox", sessionId: "sess-1", seq: 25, turnId: "turn-1" } });
      expect(ctx.rpc.calls.find(c => c.method === "inbox/steer")?.params).toMatchObject({
        session_id: "sess-1", turn_id: "turn-1", text: "agent report", replaces: 25, origin,
      });
      await ctx.session.handleText({ messageId: "om_auto", chatId: "oc", text: "/steer #25", replyToTurn: { sessionId: "previous", turnId: "old-turn" } });
      expect(ctx.rpc.calls.filter(c => c.method === "inbox/steer").at(-1)?.params).toMatchObject({
        session_id: "previous", turn_id: "old-turn", text: "#25", origin,
      });

      const queue = await ctx.session.handleCardAction({
        messageId: "om_q_card",
        chatId: "oc",
        action: { action: "dismiss_inbox", sessionId: "sess-1", seq: 21 },
      });
      expect(dismissed).toEqual([21]);
      expect(JSON.stringify(queue.card?.data)).not.toContain("first queued");
      expect(JSON.stringify(queue.card?.data)).toContain("second queued");

      await ctx.session.handleText({ messageId: "om_qc", chatId: "oc", text: "/queue clear" });
      expect(dismissed).toEqual([21, 22]);
      await ctx.session.handleCardAction({ messageId: "card", chatId: "oc", action: { action: "clear_queue", sessionId: "sess-1" } });
      expect(dismissed).toEqual([21, 22]);
    });

    test("/behavior switches busy-turn routing between queue, steer, and redirect", async () => {
      const ctx = await setup({
        "inbox/redirect": () => ({ seq: 9, turn_id: "turn-1" }),
      });
      await ctx.session.handleText({ messageId: "om_1", chatId: "oc", text: "start" });

      await ctx.session.handleText({ messageId: "om_b1", chatId: "oc", text: "/behavior steer" });
      expect(ctx.store.state.behavior).toBe("steer");
      await ctx.session.handleText({ messageId: "om_2", chatId: "oc", text: "extra detail" });
      expect(ctx.rpc.calls.at(-1)?.method).toBe("inbox/steer");

      await ctx.session.handleText({ messageId: "om_b2", chatId: "oc", text: "/behavior redirect" });
      expect(ctx.store.state.behavior).toBe("redirect");
      await ctx.session.handleText({ messageId: "om_3", chatId: "oc", text: "change course" });
      expect(ctx.rpc.calls.at(-1)?.method).toBe("inbox/redirect");
    });

    test("/permissions, toggle_auto_grant, /goal, /auto, /compact, and /diff", async () => {
      let curPerms = { mode: "workspace-write", approval: "on-request", network: false, gpu: false, writable_roots: [] as string[] };
      const ctx = await setup({
        "session/show": () => ({ model: "m1", effort: "high", mode: "build", permissions: curPerms }),
        "control/apply": (p) => {
          const { control } = p as { control: Record<string, unknown> };
          if (control["set_permissions"]) curPerms = control["set_permissions"] as typeof curPerms;
          return { report: "ok" };
        },
        "workspace/diff": () => ({ diff: "+line", status: "changes" }),
      });
      await ctx.session.handleText({ messageId: "om_0", chatId: "oc", text: "hi" });

      await ctx.session.handleText({ messageId: "om_p1", chatId: "oc", text: "/permissions" });
      expect(JSON.stringify(ctx.feishu.cards.at(-1))).toContain("praxis · 权限设置");

      await ctx.session.handleCardAction({
        messageId: "om_p_card",
        chatId: "oc",
        action: { action: "toggle_auto_grant", sessionId: "sess-1", field: "gpu", value: true },
      });
      const lastApplied = ctx.rpc.calls.filter((c) => c.method === "control/apply").at(-1)?.params as { control: unknown };
      expect(lastApplied.control).toEqual({
        set_permissions: { sandbox: "workspace-write", approval: "auto", network: false, gpu: true, writable_roots: [] },
      });

      await ctx.session.handleText({
        messageId: "om_p2",
        chatId: "oc",
        text: "/permissions auto --network --gpu --writable /data/set",
      });
      const cmdApplied = ctx.rpc.calls.filter((c) => c.method === "control/apply").at(-1)?.params as { control: unknown };
      expect(cmdApplied.control).toEqual({
        set_permissions: { sandbox: "workspace-write", approval: "auto", network: true, gpu: true, writable_roots: ["/data/set"] },
      });

      await ctx.session.handleText({ messageId: "om_g", chatId: "oc", text: "/goal finish ci" });
      expect((ctx.rpc.calls.at(-1)?.params as { control: unknown }).control).toEqual({ set_goal: { text: "finish ci" } });

      await ctx.session.handleText({ messageId: "om_a", chatId: "oc", text: "/auto turns=5 time=30m cost=2.5" });
      expect((ctx.rpc.calls.at(-1)?.params as { control: unknown }).control).toEqual({
        start_auto: { turns: 5, time_ms: 1_800_000, cost_usd: 2.5 },
      });

      await ctx.session.handleText({ messageId: "om_n", chatId: "oc", text: "/overnight interval=10m 优化性能" });
      expect((ctx.rpc.calls.at(-1)?.params as { control: unknown }).control).toEqual({
        start_auto: { overnight: true, interval_ms: 600_000, goal: "优化性能" },
      });

      await ctx.session.handleText({ messageId: "om_c", chatId: "oc", text: "/compact" });
      expect((ctx.rpc.calls.at(-1)?.params as { turn: unknown }).turn).toEqual({ compact: {} });

      await ctx.session.handleText({ messageId: "om_d", chatId: "oc", text: "/diff" });
      expect(ctx.feishu.texts.at(-1)).toContain("+line");
    });

    test("isolates concurrent sessions sharing turn_id and supports /watch, /unwatch, and toggle_watch", async () => {
      const ctx = await setup({
        "sessions/list": () => ({
          sessions: [
            { session_id: "sess-a", workspace: "/tmp/ws", project: "/tmp/ws", last_seq: 1, state: "idle", title: "A", name: "alpha", pending: 0, failed: false, children: 0, waiting: false, depth: 0, unattended: 0, limited: false },
            { session_id: "sess-b", workspace: "/tmp/ws", project: "/tmp/ws", last_seq: 2, state: "idle", title: "B", name: "beta", pending: 0, failed: false, children: 0, waiting: false, depth: 0, unattended: 0, limited: false },
          ],
        }),
        "session/show": () => ({ model: "m1", effort: "high", mode: "build" }),
      });

      await ctx.session.handleCardAction({
        messageId: "om_s1",
        chatId: "oc",
        action: { action: "select_session", sessionId: "sess-a", workspace: "/tmp/ws" },
      });
      await ctx.session.handleText({ messageId: "om_w1", chatId: "oc", text: "/watch" });
      expect(ctx.store.state.watched["oc"]).toEqual(["sess-a"]);

      await ctx.session.handleCardAction({
        messageId: "om_s2",
        chatId: "oc",
        action: { action: "select_session", sessionId: "sess-b", workspace: "/tmp/ws" },
      });

      // Both watched sess-a and active sess-b start turns with identical turn_id "t1".
      ctx.rpc.emit({ type: "event", session_id: "sess-a", workspace: "/tmp/ws", project: "/tmp/ws", seq: 1, cursor: 1, turn_id: "t1", kind: "turn_started", payload: { kind: "message" } });
      ctx.rpc.emit({ type: "event", session_id: "sess-b", workspace: "/tmp/ws", project: "/tmp/ws", seq: 2, cursor: 2, turn_id: "t1", kind: "turn_started", payload: { kind: "message" } });
      await waitFor(() => ctx.store.state.cursor >= 2);

      ctx.rpc.emitSession("sess-a", { type: "state", caught_up: true, busy: true, turn_id: "t1" });
      ctx.rpc.emitSession("sess-b", { type: "state", caught_up: true, busy: true, turn_id: "t1" });
      ctx.rpc.emitSession("sess-a", { type: "delta", turn_id: "t1", delta: "alpha-stream" });
      ctx.rpc.emitSession("sess-b", { type: "delta", turn_id: "t1", delta: "beta-stream" });
      ctx.rpc.emitSession("sess-b", { type: "tool_call_started", turn_id: "t1" });
      ctx.rpc.emitSession("sess-a", { type: "event", seq: 3, cursor: 3, turn_id: "t1", kind: "execution_started", payload: { tool: "shell", command: "cargo test" } });

      const refreshA = await ctx.session.handleCardAction({
        messageId: "card_a",
        chatId: "oc",
        action: { action: "reply_refresh", sessionId: "sess-a", turnId: "t1" },
      });
      expect(refreshA.toast.type).toBe("success");
      const lastA = JSON.stringify(ctx.feishu.updates.at(-1)?.card);
      expect(lastA).toContain("alpha-stream");
      expect(lastA).not.toContain("beta-stream");
      expect(lastA).toContain("正在运行 shell: cargo test");

      const refreshB = await ctx.session.handleCardAction({
        messageId: "card_b",
        chatId: "oc",
        action: { action: "reply_refresh", sessionId: "sess-b", turnId: "t1" },
      });
      expect(refreshB.toast.type).toBe("success");
      const lastB = JSON.stringify(ctx.feishu.updates.at(-1)?.card);
      expect(lastB).toContain("beta-stream");
      expect(lastB).not.toContain("alpha-stream");
      expect(lastB).toContain("正在调用工具");

      ctx.rpc.emit({ type: "event", session_id: "sess-a", workspace: "/tmp/ws", project: "/tmp/ws", seq: 4, cursor: 4, turn_id: "t1", kind: "turn_finished", payload: { text: "alpha done" } });
      await waitFor(() => ctx.store.state.cursor >= 4);
      expect(ctx.rpc.unsubscribed.some((u) => u.sessionId === "sess-a")).toBe(true);

      await ctx.session.handleText({ messageId: "om_uw", chatId: "oc", text: "/unwatch sess-a" });
      expect(ctx.store.state.watched["oc"]).toBeUndefined();

      // toggle_watch card action toggles watch on and off
      await ctx.session.handleCardAction({
        messageId: "om_tw",
        chatId: "oc",
        action: { action: "toggle_watch", sessionId: "sess-a", workspace: "/tmp/ws" },
      });
      expect(ctx.store.state.watched["oc"]).toEqual(["sess-a"]);
    });

    test("rejects unknown /commands without dispatching a turn and unescapes // prefix", async () => {
      const ctx = await setup();
      await ctx.session.handleText({ messageId: "om_u1", chatId: "oc", text: "/foobar arg" });
      expect(ctx.rpc.calls.some((c) => c.method === "turn/start")).toBe(false);
      expect(ctx.feishu.texts.at(-1)).toContain("未识别的命令 `/foobar`");

      await ctx.session.handleText({ messageId: "om_u2", chatId: "oc", text: "//foobar arg" });
      expect(ctx.rpc.calls.find((c) => c.method === "turn/start")?.params).toMatchObject({
        turn: { message: "/foobar arg" },
      });
    });

    test("/auto unlimited with inline goal, /logs, /revert, and /fork", async () => {
      const ctx = await setup({
        "session/revert": () => ({ text: "reverted last turn" }),
        "session/fork": () => ({ session_id: "sess-fork" }),
      });
      await ctx.session.handleText({ messageId: "om_0", chatId: "oc", text: "hi" });

      await ctx.session.handleText({ messageId: "om_a", chatId: "oc", text: "/auto unlimited fix tests" });
      expect((ctx.rpc.calls.at(-1)?.params as { control: unknown }).control).toEqual({
        start_auto: { unlimited: true, goal: "fix tests" },
      });

      await ctx.session.handleText({ messageId: "om_l", chatId: "oc", text: "/logs 20" });
      expect(ctx.rpc.calls.some(c => c.method === "daemon/logs")).toBe(false);
      expect(ctx.feishu.texts.at(-1)).toContain("praxis logs --lines 20");

      await ctx.session.handleText({ messageId: "om_r", chatId: "oc", text: "/revert" });
      expect(ctx.rpc.calls.at(-1)?.method).toBe("session/revert");
      expect(ctx.feishu.texts.at(-1)).toBe("reverted last turn");

      await ctx.session.handleText({ messageId: "om_f", chatId: "oc", text: "/fork check branch" });
      expect(ctx.rpc.calls.at(-1)?.params).toMatchObject({
        session_id: "sess-1",
        workspace: "/tmp/ws",
        prompt: "check branch",
        origin,
      });
      expect(ctx.store.state.sessions["oc"]?.session_id).toBe("sess-fork");
    });

    test("blocks stale permission/model card actions after switching sessions (#1)", async () => {
      const ctx = await setup({
        "session/show": () => ({ model: "m1", effort: "high", mode: "build", permissions: { mode: "workspace-write", approval: "auto" } }),
        "models/list": () => ({ current: "m1", models: [{ key: "m1", id: "m1" }, { key: "m2", id: "m2" }] }),
      });
      await ctx.session.handleCardAction({
        messageId: "om_s1",
        chatId: "oc",
        action: { action: "select_session", sessionId: "sess-a", workspace: "/tmp/ws" },
      });
      await ctx.session.handleText({ messageId: "om_p", chatId: "oc", text: "/permissions" });
      const permCard = JSON.stringify(ctx.feishu.cards.at(-1));
      expect(permCard).toContain(`"sessionId":"sess-a"`);

      await ctx.session.handleCardAction({
        messageId: "om_s2",
        chatId: "oc",
        action: { action: "select_session", sessionId: "sess-b", workspace: "/tmp/ws" },
      });
      const unscoped = await ctx.session.handleCardAction({
        messageId: "om_old_model", chatId: "oc", action: { action: "set_control", kind: "model", value: "m2" },
      });
      expect(unscoped.toast.type).toBe("warning");
      const resPerm = await ctx.session.handleCardAction({
        messageId: "om_old_perm",
        chatId: "oc",
        action: { action: "toggle_auto_grant", sessionId: "sess-a", field: "gpu", value: true },
      });
      expect(resPerm.toast.type).toBe("warning");
      const resModel = await ctx.session.handleCardAction({
        messageId: "om_old_model",
        chatId: "oc",
        action: { action: "set_control", sessionId: "sess-a", kind: "model", value: "m2" },
      });
      expect(resModel.toast.type).toBe("warning");
      expect(ctx.rpc.calls.some((c) => c.method === "control/apply")).toBe(false);
    });

    test("unfollows running session when unwatching and clears busy on finish (#8, #12)", async () => {
      let finished = false;
      const ctx = await setup({
        "sessions/list": () => ({
          sessions: [
            { session_id: "sess-run", workspace: "/tmp/ws", project: "/tmp/ws", last_seq: 1, state: finished ? "idle" : "running", turn_id: finished ? null : "t-live", title: "Run", name: "runner", pending: 0, failed: false, children: 0, waiting: false, depth: 0, unattended: 0, limited: false },
          ],
        }),
        "session/show": () => ({ model: "m1", effort: "high", mode: "build" }),
      });

      // Watching an already-running session opens a reply card so live deltas appear (#12).
      await ctx.session.handleText({ messageId: "om_w", chatId: "oc", text: "/watch sess-run" });
      expect(ctx.feishu.cards.some((c) => JSON.stringify(c).includes("praxis · runner · 进行中"))).toBe(true);
      ctx.rpc.emitSession("sess-run", { type: "state", caught_up: true, busy: true, turn_id: "t-live" });
      ctx.rpc.emitSession("sess-run", { type: "delta", turn_id: "t-live", delta: "live-watch-text" });
      const refreshed = await ctx.session.handleCardAction({
        messageId: "card_w",
        chatId: "oc",
        action: { action: "reply_refresh", sessionId: "sess-run", turnId: "t-live" },
      });
      expect(refreshed.toast.type).toBe("success");
      expect(JSON.stringify(ctx.feishu.updates.at(-1)?.card)).toContain("live-watch-text");

      // Unwatching a running session unfollows immediately, and turn_finished clears busy (#8).
      await ctx.session.handleText({ messageId: "om_uw", chatId: "oc", text: "/unwatch sess-run" });
      expect(ctx.rpc.unsubscribed.some((u) => u.sessionId === "sess-run")).toBe(true);
      finished = true;
      ctx.rpc.emit({ type: "event", session_id: "sess-run", workspace: "/tmp/ws", project: "/tmp/ws", seq: 2, cursor: 2, turn_id: "t-live", kind: "turn_finished", payload: { text: "done" } });
      await waitFor(() => ctx.store.state.cursor >= 2);
      const selection = await ctx.session.handleCardAction({
        messageId: "om_sel",
        chatId: "oc",
        action: { action: "select_session", sessionId: "sess-run", workspace: "/tmp/ws" },
      });
      expect(JSON.stringify(selection.card?.data)).not.toContain("进行中（已接管实时进展）");
      await ctx.session.handleText({ messageId: "om_next", chatId: "oc", text: "after finish" });
      expect(ctx.rpc.calls.some((c) => c.method === "turn/start")).toBe(true);
    });

    test("syncs unresolved approval cards when selecting waiting session and reconciles on startup (#9, #11)", async () => {
      const rpc = fakeRpc({
        "sessions/list": () => ({
          sessions: [
            { session_id: "sess-wait", workspace: "/tmp/ws", project: "/tmp/ws", last_seq: 3, state: "running", turn_id: "t-w", title: "Wait", name: "waiter", pending: 0, failed: false, children: 0, waiting: true, depth: 0, unattended: 0, limited: false },
          ],
        }),
        "session/show": () => ({ model: "m1", effort: "high", mode: "build" }),
        "session/history": () => ({
          events: [
            { seq: 1, cursor: 1, turn_id: "t-w", kind: "decision_opened", payload: { decision_id: "dec-old", kind: "write", summary: "old done" } },
            { seq: 2, cursor: 2, turn_id: "t-w", kind: "decision_resolved", payload: { decision_id: "dec-old", accepted: true } },
            { seq: 3, cursor: 3, turn_id: "t-w", kind: "decision_opened", payload: { decision_id: "dec-open", kind: "escalate", summary: "need net", diff: "curl" } },
          ],
        }),
      });
      const feishu = recordingFeishu();
      const store = memoryStore();
      await store.save({
        version: 5,
        cursor: 10,
        sessions: { oc: { workspace: "/tmp/ws", session_id: "sess-wait" } },
        watched: {},
        liveRefresh: true,
        behavior: "queue",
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
      expect(rpc.calls.some((c) => c.method === "session/subscribe")).toBe(true);
      expect(feishu.cards.some((c) => JSON.stringify(c).includes("praxis · waiter · 进行中"))).toBe(true);
      const decCards = feishu.cards.filter((c) => JSON.stringify(c).includes("need net"));
      expect(decCards).toHaveLength(1);
      expect(JSON.stringify(feishu.cards)).not.toContain("old done");
      await session.close();
    });

    test("formats numeric resume_at in quota_parked and renders array usage.requests (#13, #14)", async () => {
      const ctx = await setup({
        "session/show": () => ({ model: "m1", effort: "high", mode: "build" }),
        "session/usage": () => ({
          requests: [{ turn: "t1", seq: 1, purpose: "turn" }, { turn: "t2", seq: 2, purpose: "turn" }],
          input_tokens: 1500,
          output_tokens: 300,
          cost_usd: 0.0123,
        }),
      });
      await ctx.session.handleText({ messageId: "om_0", chatId: "oc", text: "hi" });
      await ctx.session.handleText({ messageId: "om_st", chatId: "oc", text: "/status" });
      expect(JSON.stringify(ctx.feishu.cards.at(-1))).toContain("累计用量（含子代理）：2 次 · 输入 1.5K · 输出 300 · 费用 $0.0123");

      ctx.rpc.emit({
        type: "event",
        session_id: "sess-1",
        workspace: "/tmp/ws",
        project: "/tmp/ws",
        seq: 5,
        cursor: 5,
        turn_id: "turn-1",
        kind: "quota_parked",
        payload: { reason: "rate limit", resume_at: 1797568800000 },
      });
      await waitFor(() => ctx.store.state.cursor >= 5);
      expect(ctx.feishu.texts.at(-1)).toContain("rate limit");
      expect(ctx.feishu.texts.at(-1)).toContain("预计恢复：");
    });

    test("/distill supports local and global goals and updates /help", async () => {
      const { session, rpc, feishu } = await setup();
      await session.handleText({ messageId: "om_d0", chatId: "oc", text: "/distill" });
      expect(feishu.texts.at(-1)).toContain("用法：/distill [global] <目标>");

      await session.handleText({ messageId: "om_d1", chatId: "oc", text: "/distill check script" });
      await session.handleText({ messageId: "om_d2", chatId: "oc", text: "/distill global release flow" });
      await session.handleText({ messageId: "om_d3", chatId: "oc", text: "/distill --global deploy flow" });
      const turns = rpc.calls.filter((c) => c.method === "turn/start").map((c) => (c.params as { turn: unknown }).turn);
      expect(turns).toEqual([
        { distill: { goal: "check script", global: false } },
        { distill: { goal: "release flow", global: true } },
        { distill: { goal: "deploy flow", global: true } },
      ]);
      const helpTools = await session.handleCardAction({
        messageId: "om_h",
        chatId: "oc",
        action: { action: "open_help", page: "tools" },
      });
      expect(JSON.stringify(helpTools.card?.data)).toContain("/distill [global]");
      expect(JSON.stringify(helpTools.card?.data)).toContain("/forum");
    });

    test("/archive, /unarchive, /sessions archived, and unarchive_session callback bind chat/workspace/session", async () => {
      let archivedAt: number | null = null;
      const { session, rpc, feishu, store } = await setup({
        "sessions/list": () => ({
          sessions: [{
            session_id: "sess-1",
            workspace: "/tmp/ws",
            project: "/tmp/ws",
            last_seq: 1,
            state: "idle",
            pending: 0,
            title: "demo",
            failed: false,
            children: 0,
            waiting: false,
            depth: 0,
            unattended: 0,
            limited: false,
            unread_count: 0,
            archived_at: archivedAt,
          }],
        }),
        "session/archive": (params) => {
          const p = params as { session_id: string; archived: boolean };
          archivedAt = p.archived ? 1700000000 : null;
          return { archived: p.archived, archived_at: archivedAt };
        },
      });
      await session.handleCardAction({
        messageId: "om_sel",
        chatId: "oc",
        action: { action: "select_session", sessionId: "sess-1", workspace: "/tmp/ws" },
      });
      expect(store.state.sessions["oc"]).toEqual({ workspace: "/tmp/ws", session_id: "sess-1" });

      await session.handleText({ messageId: "om_arch", chatId: "oc", text: "/archive" });
      expect(rpc.calls.some((c) => c.method === "session/archive" && (c.params as { archived: boolean }).archived === true)).toBe(true);
      expect(store.state.sessions["oc"]).toEqual({ workspace: "/tmp/ws", session_id: null });

      const archiveCard = feishu.cards.at(-1)!;
      expect(JSON.stringify(archiveCard)).toContain("会话已归档");
      const unarchiveBtn = actions(archiveCard).find((a) => a.action === "unarchive_session")!;
      expect(unarchiveBtn).toBeDefined();

      // /sessions --archived sends include_archived: true and renders [已归档]
      await session.handleText({ messageId: "om_list", chatId: "oc", text: "/sessions --archived" });
      expect(rpc.calls.some((c) => c.method === "sessions/list" && (c.params as { include_archived?: boolean }).include_archived === true)).toBe(true);
      expect(JSON.stringify(feishu.cards.at(-1))).toContain("[已归档]");

      // Wrong chatId cannot use the unarchive button
      const wrongChat = await session.handleCardAction({ messageId: "om_u0", chatId: "oc_other", action: unarchiveBtn });
      expect(wrongChat.toast.type).toBe("error");

      // Owner chat unarchives and rebinds active session
      const ok = await session.handleCardAction({ messageId: "om_u1", chatId: "oc", action: unarchiveBtn });
      expect(ok.toast.type).toBe("success");
      expect(store.state.sessions["oc"]).toEqual({ workspace: "/tmp/ws", session_id: "sess-1" });

      // Archive again and test /unarchive without argument
      await session.handleText({ messageId: "om_arch2", chatId: "oc", text: "/archive" });
      expect(store.state.sessions["oc"]?.session_id).toBeNull();
      await session.handleText({ messageId: "om_unarch", chatId: "oc", text: "/unarchive" });
      expect(store.state.sessions["oc"]).toEqual({ workspace: "/tmp/ws", session_id: "sess-1" });
    });

    test("/archive renders permission denied card when remote lacks control", async () => {
      const { session, feishu } = await setup({
        "session/archive": () => {
          throw new RpcCallError("missing control permission", -32003, "denied");
        },
      });
      await session.handleText({ messageId: "om_1", chatId: "oc", text: "hello" });
      await session.handleText({ messageId: "om_arch", chatId: "oc", text: "/archive" });
      expect(JSON.stringify(feishu.cards.at(-1))).toContain("权限不足");
    });

    test("v0.7.1 command parsing covers /refine, /new, /agent, /btw, /verify, /advisor, /attention, /trace", () => {
      expect(parseCommand("/refine")).toEqual({ kind: "refine", global: false });
      expect(parseCommand("/refine global")).toEqual({ kind: "refine", global: true });
      expect(parseCommand("/refine --global")).toEqual({ kind: "refine", global: true });
      expect(parseCommand("/refine extra")).toMatchObject({ kind: "refine", parseError: expect.stringContaining("用法") });

      expect(parseCommand("/new")).toEqual({ kind: "new", worktree: false });
      expect(parseCommand("/new --worktree")).toEqual({ kind: "new", worktree: true });
      expect(parseCommand("/new -w")).toEqual({ kind: "new", worktree: true });
      expect(parseCommand("/new bad")).toMatchObject({ kind: "new", parseError: expect.stringContaining("用法") });

      expect(parseCommand("/agent")).toEqual({ kind: "agent", profile: null });
      expect(parseCommand("/agent opencode")).toEqual({ kind: "agent", profile: "opencode" });
      expect(parseCommand("/agent a b")).toMatchObject({ kind: "agent", parseError: expect.stringContaining("用法") });

      expect(parseCommand("/btw")).toEqual({ kind: "btw", question: "" });
      expect(parseCommand("/btw why?")).toEqual({ kind: "btw", question: "why?" });
      expect(parseCommand("/verify")).toEqual({ kind: "verify", focus: "" });
      expect(parseCommand("/verify line numbers")).toEqual({ kind: "verify", focus: "line numbers" });
      expect(parseCommand("/advisor")).toEqual({ kind: "advisor", question: "" });
      expect(parseCommand("/advisor check architecture")).toEqual({ kind: "advisor", question: "check architecture" });
      expect(parseCommand("/attention")).toEqual({ kind: "attention" });
      expect(parseCommand("/trace")).toEqual({ kind: "trace" });
    });

    test("/refine global and /new --worktree send expected RPC params and confirmation", async () => {
      const { session, rpc, feishu, store } = await setup({
        "session/create": (params) => {
          const p = params as { workspace: string; worktree?: boolean };
          return {
            session_id: "sess-wt",
            workspace: p.worktree ? "/tmp/state/worktrees/sess-wt" : p.workspace,
            branch: p.worktree ? "praxis/sess-wt" : null,
            name: "wt-worker",
          };
        },
      });
      await session.handleText({ messageId: "om_1", chatId: "oc", text: "hi" });
      await session.handleText({ messageId: "om_rg", chatId: "oc", text: "/refine global" });
      await session.handleText({ messageId: "om_rgg", chatId: "oc", text: "/refine --global" });
      const refineTurns = rpc.calls.filter((c) => c.method === "turn/start" && "refine" in (c.params as { turn: object }).turn);
      expect(refineTurns.map((c) => (c.params as { turn: unknown }).turn)).toEqual([
        { refine: { global: true } },
        { refine: { global: true } },
      ]);

      await session.handleText({ messageId: "om_nw", chatId: "oc", text: "/new --worktree" });
      const createCall = rpc.calls.find((c) => c.method === "session/create");
      expect(createCall?.params).toEqual({ workspace: "/tmp/ws", worktree: true, origin });
      expect(store.state.sessions["oc"]).toEqual({ workspace: "/tmp/state/worktrees/sess-wt", session_id: "sess-wt" });
      const cardJson = JSON.stringify(feishu.cards.at(-1));
      expect(cardJson).toContain("git worktree");
      expect(cardJson).toContain("praxis/sess-wt");
    });

    test("/agent lists ACP profiles with revision-first buttons, creates ACP session, and propagates denied errors", async () => {
      const { session, rpc, feishu, store } = await setup({
        "agents/profiles": () => ({
          profiles: [
            { id: "opencode", name: "OpenCode", command: "opencode acp" },
            { id: "codex", name: null, command: "codex-acp" },
          ],
        }),
        "session/create": (params) => {
          const p = params as { profile?: string };
          if (p.profile === "denied-prof") {
            throw new RpcCallError("missing control permission", -32003, "denied");
          }
          return {
            session_id: `sess-${p.profile}`,
            backend: "acp",
            backend_profile: p.profile,
            name: `${p.profile}-agent`,
          };
        },
      });

      await session.handleText({ messageId: "om_a0", chatId: "oc", text: "/agent" });
      const listCall = rpc.calls.find((c) => c.method === "agents/profiles");
      expect(listCall?.params).toEqual({ workspace: "/tmp/ws", origin });
      const listCard = feishu.cards.at(-1)!;
      const profileButtons = actions(listCard).filter((a) => a.action === "select_agent_profile");
      expect(profileButtons).toHaveLength(2);
      // Verify revision is serialized first in button callback values
      JSON.stringify(listCard, (_k, node: unknown) => {
        if (node && typeof node === "object" && (node as { type?: unknown }).type === "callback") {
          const val = (node as { value: Record<string, unknown> }).value;
          expect(Object.keys(val)[0]).toBe("revision");
        }
        return node;
      });

      const clicked = await session.handleCardAction({
        messageId: "om_ac",
        chatId: "oc",
        action: profileButtons[0]!,
      });
      expect(clicked.toast.type).toBe("success");
      expect(store.state.sessions["oc"]?.session_id).toBe("sess-opencode");
      expect(JSON.stringify(clicked.card?.data)).toContain("ACP");
      expect(JSON.stringify(clicked.card?.data)).toContain("opencode");

      await session.handleText({ messageId: "om_a1", chatId: "oc", text: "/agent codex" });
      expect(store.state.sessions["oc"]?.session_id).toBe("sess-codex");

      await session.handleText({ messageId: "om_a2", chatId: "oc", text: "/agent denied-prof" });
      expect(feishu.texts.at(-1)).toContain("missing control permission");
    });

    test("/btw works during active turns, rejects empty question, and /verify sends read-only prompt", async () => {
      const { session, rpc, feishu } = await setup({
        "session/btw": (params) => {
          const p = params as { question: string };
          return { text: p.question.includes("Read-only verification") ? "Verified: server/session.ts:1" : "Line ".repeat(1000) };
        },
      });
      await session.handleText({ messageId: "om_1", chatId: "oc", text: "start turn" });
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

      await session.handleText({ messageId: "om_btw_empty", chatId: "oc", text: "/btw" });
      expect(feishu.texts.at(-1)).toContain("用法：/btw <问题>");

      const beforeLen = feishu.texts.length;
      await session.handleText({ messageId: "om_btw_ok", chatId: "oc", text: "/btw what file is that?" });
      const btwCall = rpc.calls.find((c) => c.method === "session/btw");
      expect(btwCall?.params).toEqual({
        session_id: "sess-1",
        question: "what file is that?",
        history: [],
        origin,
      });
      // Chunked cleanly for Feishu (< 3600 chars per message)
      const sentChunks = feishu.texts.slice(beforeLen);
      expect(sentChunks.length).toBeGreaterThan(1);
      for (const chunk of sentChunks) expect(chunk.length).toBeLessThanOrEqual(3500);

      await session.handleText({ messageId: "om_ver", chatId: "oc", text: "/verify paths and symbols" });
      const verifyCall = rpc.calls.filter((c) => c.method === "session/btw").at(-1);
      expect((verifyCall?.params as { question: string }).question).toContain("Read-only verification");
      expect((verifyCall?.params as { question: string }).question).toContain("paths and symbols");
      expect(feishu.texts.at(-1)).toContain("Verified: server/session.ts:1");
    });

    test("/advisor creates read-only plan session from handoff, watches it, and reports handoff errors cleanly", async () => {
      let handoffFails = false;
      const { session, rpc, feishu, store } = await setup({
        "session/handoff": () => {
          if (handoffFails) throw new RpcCallError("handoff denied", -32003, "denied");
          return {
            handoff_id: "h-1",
            session_id: "sess-1",
            workspace: "/tmp/ws",
            workspace_label: "ws",
            through_seq: 3,
            before: 2,
            after: 0,
            format: "prompt",
            history_command: "praxis handoff show h-1",
            prompt: "HANDOFF SUMMARY",
            created_at: 1,
          };
        },
        "session/create": () => ({ session_id: "sess-adv", name: "advisor-1" }),
        "control/apply": () => ({ report: "ok" }),
      });

      // Unbound session
      await session.handleText({ messageId: "om_adv0", chatId: "oc", text: "/advisor check" });
      expect(feishu.texts.at(-1)).toContain("还没有会话");

      // Bind session
      await session.handleText({ messageId: "om_1", chatId: "oc", text: "hello" });

      // Handoff error does not create session
      handoffFails = true;
      await session.handleText({ messageId: "om_adv_err", chatId: "oc", text: "/advisor" });
      expect(feishu.texts.at(-1)).toContain("handoff denied");
      expect(rpc.calls.some((c) => c.method === "session/create")).toBe(false);

      // Success path
      handoffFails = false;
      await session.handleText({ messageId: "om_adv_ok", chatId: "oc", text: "/advisor review risks" });
      expect(rpc.calls.find((c) => c.method === "session/handoff")?.params).toEqual({
        session_id: "sess-1",
        format: "prompt",
        origin,
      });
      const controlCalls = rpc.calls.filter((c) => c.method === "control/apply").map((c) => c.params);
      expect(controlCalls).toEqual([
        { session_id: "sess-adv", control: { set_mode: "plan" }, origin },
        { session_id: "sess-adv", control: { set_permissions: { sandbox: "read-only", approval: "on-request" } }, origin },
      ]);
      expect(store.state.sessions["oc"]).toEqual({ workspace: "/tmp/ws", session_id: "sess-adv" });
      expect(store.state.watched["oc"]).toContain("sess-adv");
      const advTurn = rpc.calls.filter((c) => c.method === "turn/start").at(-1)?.params as { session_id: string; turn: { message: string } };
      expect(advTurn.session_id).toBe("sess-adv");
      expect(advTurn.turn.message).toContain("HANDOFF SUMMARY");
      expect(advTurn.turn.message).toContain("review risks");
    });

    test("/attention filters non-archived sessions needing attention and handles empty state", async () => {
      let mode: "empty" | "populated" = "empty";
      const { session, rpc, feishu } = await setup({
        "sessions/list": () => ({
          sessions: mode === "empty"
            ? [{ session_id: "s-ok", workspace: "/tmp/ws", project: "/tmp/ws", last_seq: 1, state: "idle", pending: 0, title: "ok", failed: false, children: 0, waiting: false, depth: 0, unattended: 0, limited: false, unread_count: 0 }]
            : [
              { session_id: "s-arch", workspace: "/tmp/ws", project: "/tmp/ws", last_seq: 9, state: "idle", pending: 0, title: "archived", failed: true, children: 0, waiting: true, depth: 0, unattended: 0, limited: false, unread_count: 0, archived_at: 1700000000 },
              { session_id: "s-wait", workspace: "/tmp/ws", project: "/tmp/ws", last_seq: 5, state: "running", pending: 0, title: "Waiter", name: "waiter", failed: false, children: 0, waiting: true, depth: 0, unattended: 0, limited: false, unread_count: 0 },
              { session_id: "s-blk", workspace: "/tmp/ws2", project: "/tmp/ws2", last_seq: 4, state: "idle", pending: 0, title: "Blocked", name: "blocker", failed: true, blocked: { reason: "need API key", category: "auth" }, children: 0, waiting: false, depth: 0, unattended: 0, limited: false, unread_count: 0 },
            ],
        }),
      });

      await session.handleText({ messageId: "om_att0", chatId: "oc", text: "/attention" });
      expect(rpc.calls.find((c) => c.method === "sessions/list")?.params).toEqual({ all: true, origin });
      expect(feishu.texts.at(-1)).toContain("当前没有待处理事项");

      mode = "populated";
      await session.handleText({ messageId: "om_att1", chatId: "oc", text: "/attention" });
      const card = feishu.cards.at(-1)!;
      const json = JSON.stringify(card);
      expect(json).not.toContain("s-arch");
      expect(json).toContain("waiter");
      expect(json).toContain("等待决定");
      expect(json).toContain("blocker");
      expect(json).toContain("need API key");
      expect(json).toContain("执行失败");
      expect(actions(card).some((a) => a.action === "select_session" && a.sessionId === "s-wait")).toBe(true);
      const watch = actions(card).find(a => a.action === "toggle_watch" && a.sessionId === "s-blk")!;
      expect(watch).toBeDefined();
      const result = await session.handleCardAction({ messageId: "om_att1", chatId: "oc", action: watch });
      expect(JSON.stringify(result.card?.data)).toContain("待处理事项");
      expect(JSON.stringify(result.card?.data)).toContain("[关注]");
    });

    test("/trace renders usage summary, prompt cache hit rate, cost, and per-turn breakdown", async () => {
      const { session, feishu } = await setup({
        "session/usage": () => ({
          requests: [
            { session_id: "child", turn: "turn-1", seq: 1, purpose: "turn", input_tokens: 500, output_tokens: 1, cached_input_tokens: 350, cost_usd: 0.005 },
            { session_id: "sess-1", turn: "turn-1", seq: 1, purpose: "turn", input_tokens: 1000, output_tokens: 200, cached_input_tokens: 800, cost_usd: 0.01 },
            { session_id: "sess-1", turn: "turn-2", seq: 3, purpose: "turn", input_tokens: 1000, output_tokens: 300, cached_input_tokens: 600, cost_usd: 0.015 },
          ],
          input_tokens: 2500,
          output_tokens: 501,
          cached_input_tokens: 1750,
          cost_usd: 0.03,
        }),
        "session/historyPage": () => ({
          events: [
            { seq: 1, cursor: 1, turn_id: "turn-1", kind: "user_message", payload: { content: "fix bug" } },
            { seq: 3, cursor: 3, turn_id: "turn-2", kind: "user_message", payload: { content: "add test" } },
          ],
          has_more: false,
        }),
      });
      await session.handleText({ messageId: "om_1", chatId: "oc", text: "fix bug" });
      await session.handleText({ messageId: "om_tr", chatId: "oc", text: "/trace" });
      const cardJson = JSON.stringify(feishu.cards.at(-1));
      expect(cardJson).toContain("用量追踪");
      expect(cardJson).toContain("累计请求（含子代理）：**3** 次");
      expect(cardJson).toContain("「fix bug」 · 1 次 · 输入 1K");
      expect(cardJson).toContain("70.0%");
      expect(cardJson).toContain("$0.0300");
      expect(cardJson).toContain("add test");
      expect(cardJson).toContain("fix bug");

      const helpSessions = await session.handleCardAction({
        messageId: "om_hs",
        chatId: "oc",
        action: { action: "open_help", page: "sessions" },
      });
      expect(JSON.stringify(helpSessions.card?.data)).toContain("/new [--worktree]");
      expect(JSON.stringify(helpSessions.card?.data)).toContain("/agent [profile]");
      expect(JSON.stringify(helpSessions.card?.data)).toContain("/advisor");
      const helpTurns = await session.handleCardAction({
        messageId: "om_ht",
        chatId: "oc",
        action: { action: "open_help", page: "turns" },
      });
      expect(JSON.stringify(helpTurns.card?.data)).toContain("/btw");
      expect(JSON.stringify(helpTurns.card?.data)).toContain("/verify");
      const helpTools = await session.handleCardAction({
        messageId: "om_htt",
        chatId: "oc",
        action: { action: "open_help", page: "tools" },
      });
      expect(JSON.stringify(helpTools.card?.data)).toContain("/attention");
      expect(JSON.stringify(helpTools.card?.data)).toContain("/trace");
      expect(JSON.stringify(helpTools.card?.data)).toContain("/refine [global]");
    });
  });

  describe("core audit fixes", () => {
    test("P0-C1: reconnect stays connected when reconcile fails and retries after outer catch", async () => {
      const first = fakeRpc();
      let failFirstCard = true;
      const feishu: FeishuPort = {
        async sendText() {},
        async sendCard() {
          if (failFirstCard) {
            failFirstCard = false;
            throw new Error("temporary sendCard failure");
          }
          return "om_ok";
        },
        async updateCard() {},
      };
      const store = memoryStore();
      store.state.sessions["oc"] = { workspace: "/tmp/ws", session_id: "sess-1" };

      const second = fakeRpc({
        "sessions/list": () => ({
          sessions: [{ session_id: "sess-1", workspace: "/tmp/ws", state: "running", turn_id: "turn-1" }],
        }),
        "daemon/status": () => ({
          pid: 9, version: "0", build: "b", build_match: true, started_at: 1, uptime_ms: 1, busy_ms: 1,
          process: { resident_bytes: 1, virtual_bytes: 1, cpu_time_ms: 1, cpu_percent: 1, children: { count: 0, resident_bytes: 0, virtual_bytes: 0, cpu_time_ms: 0 } },
          counts: { workspaces: 1, trusted_projects: 1, sessions_loaded: 1, sessions_running: 0, sessions_auto: 0, sessions_waiting: 0, schedules_pending: 0, subscribers: 0 },
          usage: [], sessions: [],
        }),
      });

      const broken = fakeRpc({
        initialize: () => {
          throw new Error("init failed");
        },
      });
      let attempt = 0;
      const session = await createSession({
        ownerOpenId: "ou_owner",
        store,
        rpc: first.client,
        feishu,
        cards: createCardBuilders(),
        version: "0",
        reconnectDelayMs: 10,
        reconnect: async () => {
          attempt += 1;
          return attempt === 1 ? broken.client : second.client;
        },
      });
      await session.startup();

      first.disconnect();
      await waitFor(() => attempt >= 2 && second.calls.some((c) => c.method === "events/watch"));
      await waitFor(() => second.calls.some((c) => c.method === "sessions/list"));
      // Reconcile threw inside sendCard; second client must remain open and connected.
      expect(second.closed).toBe(false);

      await session.handleText({ messageId: "om_after", chatId: "oc", text: "/overview" });
      expect(second.calls.some((c) => c.method === "daemon/status")).toBe(true);
      await session.close();
    });

    test("P0-F2: 6 card callbacks await RPC directly and return result card without loadingCard race", async () => {
      const ctx = await setup({
        "web/crawl": (params) => {
          const p = params as { url?: string; job_id?: string };
          if (p.job_id) {
            return {
              ok: true,
              backend: "mcp:crw",
              job_id: p.job_id,
              status: "completed",
              pages: [{ ok: true, backend: "mcp:crw", url: "https://example.com/a", final_url: "https://example.com/a", status: 200, title: "Crawled A", markdown: "# A" }],
            };
          }
          return { ok: true, backend: "mcp:crw", url: p.url, job_id: "job-1", status: "queued" };
        },
        "web/fetch": () => ({
          ok: true,
          url: "https://example.com/doc",
          status: 200,
          content_type: "text/plain",
          text: "short",
          truncated: true,
          output_id: "art-web-1",
        }),
        "web/search": () => ({
          ok: true,
          backend: "praxis:serper",
          query: "q",
          call_id: "c1",
          results: [{ backend: "praxis:serper", query: "q", title: "Hit 1", url: "https://example.com/hit1", snippet: "s" }],
        }),
        "web/scrape": (params) => ({
          ok: true,
          backend: "local",
          url: (params as { url: string }).url,
          final_url: (params as { url: string }).url,
          status: 200,
          content_type: "text/html",
          title: "Scraped Hit 1",
          markdown: "# Scraped",
        }),
        "session/handoff": () => ({
          handoff_id: "h-1",
          session_id: "sess-1",
          workspace: "/tmp/ws",
          workspace_label: "ws",
          through_seq: 1,
          before: 0,
          after: 0,
          format: "bundle",
          history_command: "praxis handoff show h-1",
          prompt: "summary",
          artifacts: [{ id: "art-h-1", session_id: "sess-1", name: "plan.md", mime: "text/markdown", size: 12 }],
          created_at: 1,
        }),
        "artifacts/read": (params) => {
          const p = params as { ref: string };
          const text = p.ref === "art-web-1" ? "WEB-ARCHIVE-BODY" : "HANDOFF-ARTIFACT-BODY";
          return { id: p.ref, session_id: "sess-1", size: text.length, data: Buffer.from(text).toString("base64"), nextOffset: text.length, eof: true, capped: false };
        },
        "forum/list": () => ({
          total: 1,
          categories: ["general"],
          posts: [{
            id: "post-1",
            title: "Forum Post 1",
            excerpt: "excerpt",
            author_kind: "user",
            author_session_id: null,
            author_name: "feishu:ou_owner",
            workspace: "/tmp/ws",
            category: "general",
            tags: [],
            pinned: false,
            status: "open",
            created_at: 1,
            updated_at: 1,
            reply_count: 0,
          }],
        }),
        "forum/get": () => ({
          post: {
            id: "post-1",
            title: "Forum Detail 1",
            body: "FORUM-DETAIL-BODY",
            author_kind: "user",
            author_session_id: null,
            author_name: "feishu:ou_owner",
            workspace: "/tmp/ws",
            category: "general",
            tags: [],
            pinned: false,
            status: "open",
            created_at: 1,
            updated_at: 1,
            reply_count: 0,
          },
          replies: [],
        }),
      });
      await ctx.session.handleText({ messageId: "om_bind", chatId: "oc", text: "bind" });
      const stripRev = (v: Record<string, unknown>) => {
        const { revision: _r, ...rest } = v;
        return rest as unknown as CardAction;
      };
      const btnVal = (card: unknown, match: (v: Record<string, unknown>) => boolean) => {
        const findAll = (n: unknown): Array<Record<string, unknown>> => {
          if (Array.isArray(n)) return n.flatMap(findAll);
          if (!n || typeof n !== "object") return [];
          const o = n as Record<string, unknown>;
          if (o.tag === "button" && Array.isArray(o.behaviors)) {
            const v = (o.behaviors[0] as { value?: Record<string, unknown> })?.value;
            return v ? [v] : [];
          }
          return Object.values(o).flatMap(findAll);
        };
        return stripRev(findAll(card).find(match)!);
      };

      // 1. web_crawl_refresh
      await ctx.session.handleText({ messageId: "m_crawl", chatId: "oc", text: "/crawl https://example.com" });
      const crawlUpdatesBefore = ctx.feishu.updates.length;
      const refreshRes = await ctx.session.handleCardAction({
        messageId: "om_crawl",
        chatId: "oc",
        action: btnVal(ctx.feishu.updates.at(-1)?.card, (v) => v.action === "web_crawl_refresh"),
      });
      expect(refreshRes.toast.type).toBe("success");
      expect(JSON.stringify(refreshRes.card?.data)).toContain("Crawled A");
      expect(ctx.feishu.updates.length).toBe(crawlUpdatesBefore);

      // 2. web_archive_more
      await ctx.session.handleText({ messageId: "m_fetch", chatId: "oc", text: "/fetch https://example.com/doc" });
      const fetchUpdatesBefore = ctx.feishu.updates.length;
      const archiveRes = await ctx.session.handleCardAction({
        messageId: "om_fetch",
        chatId: "oc",
        action: btnVal(ctx.feishu.updates.at(-1)?.card, (v) => v.action === "web_archive_more"),
      });
      expect(archiveRes.toast.type).toBe("info");
      expect(JSON.stringify(archiveRes.card?.data)).toContain("WEB-ARCHIVE-BODY");
      expect(ctx.feishu.updates.length).toBe(fetchUpdatesBefore);

      // 3. web_scrape_url
      await ctx.session.handleText({ messageId: "m_search", chatId: "oc", text: "/search q" });
      const searchUpdatesBefore = ctx.feishu.updates.length;
      const scrapeRes = await ctx.session.handleCardAction({
        messageId: "om_search",
        chatId: "oc",
        action: btnVal(ctx.feishu.updates.at(-1)?.card, (v) => v.action === "web_scrape_url"),
      });
      expect(scrapeRes.toast.type).toBe("success");
      expect(JSON.stringify(scrapeRes.card?.data)).toContain("Scraped Hit 1");
      expect(ctx.feishu.updates.length).toBe(searchUpdatesBefore);

      // 4. handoff_artifact
      await ctx.session.handleText({ messageId: "m_handoff", chatId: "oc", text: "/handoff" });
      const handoffUpdatesBefore = ctx.feishu.updates.length;
      const artRes = await ctx.session.handleCardAction({
        messageId: "om_handoff",
        chatId: "oc",
        action: btnVal(ctx.feishu.updates.at(-1)?.card, (v) => v.action === "handoff_artifact"),
      });
      expect(artRes.toast.type).toBe("info");
      expect(JSON.stringify(artRes.card?.data)).toContain("HANDOFF-ARTIFACT-BODY");
      expect(ctx.feishu.updates.length).toBe(handoffUpdatesBefore);

      // 5. forum_list & 6. forum_show
      await ctx.session.handleText({ messageId: "m_forum", chatId: "oc", text: "/forum" });
      const forumUpdatesBefore = ctx.feishu.updates.length;
      const listAction = btnVal(ctx.feishu.updates.at(-1)?.card, (v) => v.action === "forum_show");
      const showRes = await ctx.session.handleCardAction({
        messageId: "om_forum",
        chatId: "oc",
        action: listAction,
      });
      expect(showRes.toast.type).toBe("info");
      expect(JSON.stringify(showRes.card?.data)).toContain("FORUM-DETAIL-BODY");
      expect(ctx.feishu.updates.length).toBe(forumUpdatesBefore);

      const backToList = btnVal(showRes.card?.data, (v) => v.action === "forum_list");
      const listRes = await ctx.session.handleCardAction({
        messageId: "om_forum",
        chatId: "oc",
        action: backToList,
      });
      expect(listRes.toast.type).toBe("info");
      expect(JSON.stringify(listRes.card?.data)).toContain("Forum Post 1");
      expect(ctx.feishu.updates.length).toBe(forumUpdatesBefore);
    });

    test("P1-F4: reply_page passes raw Markdown to cards.reply without Feishu-only sanitization", async () => {
      let receivedBody = "";
      let receivedReasoning: string | undefined;
      const baseCards = createCardBuilders();
      const rpc = fakeRpc({
        "session/historyPage": () => ({
          has_more: false,
          events: [
            { seq: 1, kind: "model_output", payload: [{ reasoning_content: ["<script>alert(1)</script>"] }] },
            { seq: 2, kind: "turn_finished", turn_id: "t1", payload: { text: "Check <img src=x> and [secret](file:///etc/passwd)" } },
          ],
        }),
      });
      const session = await createSession({
        ownerOpenId: "ou_owner",
        store: memoryStore(),
        rpc: rpc.client,
        feishu: recordingFeishu().port,
        cards: {
          ...baseCards,
          reply(text, status, running, reasoning, meta) {
            receivedBody = text;
            receivedReasoning = reasoning;
            return baseCards.reply(text, status, running, reasoning, meta);
          },
        },
        version: "0",
      });
      await session.startup();
      await session.handleCardAction({
        messageId: "m",
        chatId: "oc",
        action: { action: "reply_page", sessionId: "sess-1", turnId: "t1", page: 0 },
      });
      expect(receivedBody).toBe("Check <img src=x> and [secret](file:///etc/passwd)");
      expect(receivedReasoning).toBe("<script>alert(1)</script>");
      await session.close();
    });

    test("P1-C2: cite_source and cite_file emit distinct client_msg_id on the same card", async () => {
      const { session, rpc, feishu } = await setup({
        "session/webSearches": () => ({
          items: [{
            seq: 1,
            at: "2026-12-20T00:00:00Z",
            ok: true,
            event: {
              call_id: "ws-1",
              backend: "praxis:serper",
              query: "q",
              provider_executed: false,
              results: [
                { backend: "praxis:serper", query: "q", title: "S1", url: "https://example.com/1", snippet: "1" },
                { backend: "praxis:serper", query: "q", title: "S2", url: "https://example.com/2", snippet: "2" },
              ],
            },
          }],
          has_more: false,
        }),
        "workspace/fileRead": () => ({
          path: "a.ts",
          revision: "rev-1",
          bytes_base64: Buffer.from("line1\nline2\n").toString("base64"),
        }),
      });
      await session.handleCardAction({
        messageId: "m0",
        chatId: "oc",
        action: { action: "select_session", sessionId: "sess-1", workspace: "/tmp/ws" },
      });
      await session.handleText({ messageId: "ms", chatId: "oc", text: "/sources" });
      const sourceButtons = actions(feishu.cards.at(-1)).filter((a) => a.action === "cite_source");
      expect(sourceButtons.length).toBe(2);
      await session.handleCardAction({ messageId: "card_src", chatId: "oc", action: sourceButtons[0]! });
      await session.handleCardAction({ messageId: "card_src", chatId: "oc", action: sourceButtons[1]! });
      const srcTurn = rpc.calls.filter((c) => c.method === "turn/start").at(-1);
      const srcQueue = rpc.calls.filter((c) => c.method === "inbox/queue").at(-1);
      const srcId0 = (srcTurn?.params as { client_msg_id: string }).client_msg_id;
      const srcId1 = (srcQueue?.params as { client_msg_id: string }).client_msg_id;
      expect(srcId0).not.toBe(srcId1);
      expect(srcId0).toContain("cite_source");
      expect(srcId1).toContain("cite_source");

      await session.handleText({ messageId: "mf", chatId: "oc", text: "/file a.ts" });
      const fileCite = actions(feishu.cards.at(-1)).find((a) => a.action === "cite_file")! as Extract<CardAction, { action: "cite_file" }>;
      await session.handleCardAction({ messageId: "card_file", chatId: "oc", action: { ...fileCite, startLine: 1, endLine: 1 } });
      await session.handleCardAction({ messageId: "card_file", chatId: "oc", action: { ...fileCite, startLine: 2, endLine: 2 } });
      const fileQueue = rpc.calls.filter((c) => c.method === "inbox/queue").slice(-2);
      const fId0 = (fileQueue[0]?.params as { client_msg_id: string }).client_msg_id;
      const fId1 = (fileQueue[1]?.params as { client_msg_id: string }).client_msg_id;
      expect(fId0).not.toBe(fId1);
      expect(fId0).toContain("cite_file");
      expect(fId1).toContain("cite_file");
    });

    test("P1-C3: multi-chat bySession keeps Topic A routing when Topic B switches away", async () => {
      const { session, rpc, feishu, store } = await setup({
        "session/show": () => ({ model: "m1", effort: "high", mode: "build" }),
      });
      await session.handleCardAction({
        messageId: "m_a",
        chatId: "topic_a",
        action: { action: "select_session", sessionId: "sess-shared", workspace: "/tmp/ws" },
      });
      await session.handleCardAction({
        messageId: "m_b",
        chatId: "topic_b",
        action: { action: "select_session", sessionId: "sess-shared", workspace: "/tmp/ws" },
      });
      // Topic B switches to a different session; Topic A stays bound to sess-shared.
      await session.handleCardAction({
        messageId: "m_b2",
        chatId: "topic_b",
        action: { action: "select_session", sessionId: "sess-other", workspace: "/tmp/ws" },
      });
      rpc.emit({
        type: "event",
        session_id: "sess-shared",
        workspace: "/tmp/ws",
        project: "/tmp/ws",
        seq: 1,
        cursor: 1,
        turn_id: "turn-a",
        kind: "turn_started",
        payload: { kind: "message" },
      });
      await waitFor(() => store.state.cursor >= 1 && feishu.cards.length >= 1);
      expect(feishu.cards.some((c) => JSON.stringify(c).includes("turn-a"))).toBe(true);
      await session.close();
    });

    test("P1-C4: session.close() bounds hanging unsubscribe and closes rpc", async () => {
      const hangingRpc: RpcClient = {
        async call<T>(method: string): Promise<T> {
          if (method === "initialize") return { protocol: 2, version: "t", build: "b", build_match: true, pid: 1 } as T;
          return {} as T;
        },
        async subscribe() {
          return {
            id: "sub-hang",
            unsubscribe: () => new Promise<void>(() => {}),
          };
        },
        close() {
          closed = true;
        },
      };
      let closed = false;
      const session = await createSession({
        ownerOpenId: "ou_owner",
        store: memoryStore(),
        rpc: hangingRpc,
        feishu: recordingFeishu().port,
        cards: createCardBuilders(),
        version: "0",
      });
      await session.startup();
      const t0 = Date.now();
      await session.close();
      expect(Date.now() - t0).toBeLessThan(1200);
      expect(closed).toBe(true);
    });

    test("P1-C5: logError redacts socks5 credentials, untrimmed token, proxy env, and key-value secrets", () => {
      const prevTok = process.env.PRAXIS_TELEGRAM_BOT_TOKEN;
      const prevProxy = process.env.HTTPS_PROXY;
      const errSpy = spyOn(console, "error").mockImplementation(() => {});
      try {
        process.env.PRAXIS_TELEGRAM_BOT_TOKEN = "  12345:SECRET_TOKEN  ";
        process.env.HTTPS_PROXY = "http://alice:proxyPass99@proxy.internal:8080";
        logError(
          "redaction.test",
          new Error(
            "failed socks5h://bob:socksPass@127.0.0.1:1080/x and 12345:SECRET_TOKEN with api_key=abc123 bot_token=\"tok9\" secret: s3cr3t proxy=http://alice:proxyPass99@proxy.internal:8080",
          ),
        );
        const out = String(errSpy.mock.calls.at(-1)?.[0] ?? "");
        expect(out).not.toContain("SECRET_TOKEN");
        expect(out).not.toContain("socksPass");
        expect(out).not.toContain("proxyPass99");
        expect(out).not.toContain("abc123");
        expect(out).not.toContain("tok9");
        expect(out).not.toContain("s3cr3t");
        expect(out).toContain("socks5h://127.0.0.1:1080");
      } finally {
        errSpy.mockRestore();
        if (prevTok === undefined) delete process.env.PRAXIS_TELEGRAM_BOT_TOKEN;
        else process.env.PRAXIS_TELEGRAM_BOT_TOKEN = prevTok;
        if (prevProxy === undefined) delete process.env.HTTPS_PROXY;
        else process.env.HTTPS_PROXY = prevProxy;
      }
    });

    test("P1-C6 & P1-C10: readConfig trims env and startBridge runs startup before channel.start and cleans up on failure", async () => {
      expect(() =>
        readConfig({
          PRAXIS_FEISHU_APP_ID: "   ",
          PRAXIS_FEISHU_APP_SECRET: "sec",
          PRAXIS_FEISHU_OWNER_OPEN_ID: "ou",
        }),
      ).toThrow(/PRAXIS_FEISHU_APP_ID/);

      const cfg = readConfig({
        PRAXIS_FEISHU_APP_ID: "  app-1  ",
        PRAXIS_FEISHU_APP_SECRET: " sec-1 ",
        PRAXIS_FEISHU_OWNER_OPEN_ID: " ou_1 ",
      });
      expect(cfg.feishuAppId).toBe("app-1");
      expect(cfg.feishuAppSecret).toBe("sec-1");
      expect(cfg.ownerOpenId).toBe("ou_1");

      const events: string[] = [];
      let rpcClosed = false;
      let channelStopped = false;
      const rpc: RpcClient = {
        async call<T>(method: string): Promise<T> {
          events.push(`rpc:${method}`);
          if (method === "initialize") return { protocol: 2, version: "t", build: "b", build_match: true, pid: 1 } as T;
          return {} as T;
        },
        async subscribe(method) {
          events.push(`sub:${method}`);
          return { id: "1", async unsubscribe() { events.push("unsub"); } };
        },
        close() {
          rpcClosed = true;
          events.push("rpc:close");
        },
      };
      const channel: FeishuChannel = {
        port: { async sendText() {}, async sendCard() { return "om"; }, async updateCard() {} },
        async start(session) {
          events.push("channel:start");
          // Incoming message during start must succeed because session.startup() already ran.
          await session.handleText({ messageId: "m1", chatId: "oc", text: "/help" });
          throw new Error("ws connect boom");
        },
        async stop() {
          channelStopped = true;
          events.push("channel:stop");
        },
      };
      await expect(
        startBridge(cfg, {
          rpc,
          channel,
          store: { async load() { return emptyState(); }, async save() {} },
        }),
      ).rejects.toThrow(/ws connect boom/);
      expect(events.indexOf("sub:events/watch")).toBeLessThan(events.indexOf("channel:start"));
      expect(channelStopped).toBe(true);
      expect(rpcClosed).toBe(true);
    });

    test("reconcileActiveSessions isolates a failing session so remaining sessions still reconcile and startup succeeds", async () => {
      const store = memoryStore();
      store.state.sessions = {
        chat_bad: { workspace: "/tmp/ws", session_id: "sess-bad" },
        chat_good: { workspace: "/tmp/ws", session_id: "sess-good" },
      };
      const subscribed: string[] = [];
      const rpc: RpcClient = {
        async call<T>(method: string): Promise<T> {
          if (method === "initialize") return { protocol: 2, version: "t", build: "b", build_match: true, pid: 1 } as T;
          if (method === "sessions/list") {
            return {
              sessions: [
                { session_id: "sess-bad", workspace: "/tmp/ws", state: "running", turn_id: "turn-bad" },
                { session_id: "sess-good", workspace: "/tmp/ws", state: "running", turn_id: "turn-good" },
              ],
            } as T;
          }
          return {} as T;
        },
        async subscribe(method, params) {
          const sid = (params as { session_id?: string } | undefined)?.session_id;
          if (method === "session/subscribe" && sid === "sess-bad") {
            throw new Error("missing session sess-bad");
          }
          if (method === "session/subscribe" && sid) subscribed.push(sid);
          return { id: sid ?? "watch", async unsubscribe() {} };
        },
        close() {},
      };
      const errSpy = spyOn(console, "error").mockImplementation(() => {});
      try {
        const session = await createSession({
          ownerOpenId: "ou_owner",
          store,
          rpc,
          feishu: recordingFeishu().port,
          cards: createCardBuilders(),
          version: "0",
        });
        await expect(session.startup()).resolves.toBeUndefined();
        expect(subscribed).toEqual(["sess-good"]);
        expect(errSpy.mock.calls.some((call) => String(call[0]).includes("session.reconcile.session_failed"))).toBe(true);
        await session.close();
      } finally {
        errSpy.mockRestore();
      }
    });

    test("attemptReconnect does not allow concurrent reconnects while reconcileActiveSessions is in flight", async () => {
      const store = memoryStore();
      store.state.sessions = { oc: { workspace: "/tmp/ws", session_id: "sess-1" } };
      const first = fakeRpc();
      let resolveList!: (val: unknown) => void;
      let listCalls = 0;
      let reconnectCalls = 0;
      let notifyListStarted!: () => void;
      const firstListStarted = new Promise<void>((resolve) => {
        notifyListStarted = resolve;
      });

      const makeReconnectClient = (): RpcClient => {
        const disconnectListeners: Array<(err: Error) => void> = [];
        return {
          async call<T>(method: string): Promise<T> {
            if (method === "initialize") return { protocol: 2, version: "t", build: "b", build_match: true, pid: 1 } as T;
            if (method === "sessions/list") {
              listCalls += 1;
              if (listCalls === 1) {
                notifyListStarted();
                return (await new Promise<unknown>((resolve) => {
                  resolveList = resolve;
                })) as T;
              }
              return { sessions: [] } as T;
            }
            return {} as T;
          },
          async subscribe() {
            return { id: "w", async unsubscribe() {} };
          },
          onDisconnect(listener) {
            disconnectListeners.push(listener);
            if (listCalls === 0) {
              // Trigger disconnect once reconcile starts awaiting sessions/list.
              void firstListStarted.then(() => listener(new Error("dropped during reconcile")));
            }
          },
          close() {},
        };
      };

      const session = await createSession({
        ownerOpenId: "ou_owner",
        store,
        rpc: first.client,
        reconnect: async () => {
          reconnectCalls += 1;
          return makeReconnectClient();
        },
        reconnectDelayMs: 5,
        feishu: recordingFeishu().port,
        cards: createCardBuilders(),
        version: "0",
      });
      await session.startup();

      first.disconnect();
      await firstListStarted;
      // Wait longer than reconnectDelayMs while reconcileActiveSessions is still blocked.
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(reconnectCalls).toBe(1);

      resolveList({ sessions: [] });
      await waitFor(() => reconnectCalls === 2);
      await session.close();
    });

    test("logError does not redact spaces when env secret or sensitive string is whitespace or 1 char", () => {
      const prevSecret = process.env.PRAXIS_FEISHU_APP_SECRET;
      const errSpy = spyOn(console, "error").mockImplementation(() => {});
      try {
        process.env.PRAXIS_FEISHU_APP_SECRET = "   ";
        logError("whitespace.secret.test", new Error("hello world message"), {}, [" ", "x"]);
        const out = String(errSpy.mock.calls.at(-1)?.[0] ?? "");
        expect(out).toContain("hello world message");
        expect(out).not.toContain("[redacted]");
      } finally {
        errSpy.mockRestore();
        if (prevSecret === undefined) delete process.env.PRAXIS_FEISHU_APP_SECRET;
        else process.env.PRAXIS_FEISHU_APP_SECRET = prevSecret;
      }
    });
  });
});
