// 用真实的 praxis daemon 和假的飞书端口跑一轮消息和一次写入确认。
// 二进制默认是本机为联调检出的 6ce526e。没有这份二进制时跳过，发布工作流不依赖它。
import { renderCardForTelegram } from "../server/telegram-render.js";
import { parseFormReply } from "../server/telegram-channel.js";
import { execFile } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "bun:test";
import { daemonSocketPath, startBridge } from "../index.server.js";
import { startTelegramBridge } from "../telegram.server.js";
import type { BridgeConfig, CardAction, ChannelAdapter, FeishuChannel, FeishuPort, SessionController, TelegramBridgeConfig } from "../server/contracts.js";
import { createFileStore } from "../server/store.js";
import { openPraxisLink } from "../server/herdr.js";
import { createSession } from "../server/session.js";
import { createCardBuilders } from "../server/cards.js";
import type { SessionsListResult, UnreadStatus } from "../server/rpc-types.js";
import { attachRpc, initializeRpc } from "../server/rpc.js";

const exec = promisify(execFile);
const PRAXIS = process.env.PRAXIS_BIN ?? "/tmp/praxis-feishu-daemon/target/debug/praxis";

function event(data: unknown): string {
  const body = JSON.stringify(data);
  const kind = (data as { type: string }).type;
  return `event: ${kind}\r\ndata: ${body}\r\n\r\n`;
}

function sse(text: string): string {
  const output = [{
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text }],
  }];
  let body = "";
  if (text) {
    body += event({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text });
  }
  body += event({
    type: "response.completed",
    response: { id: "resp-test", model: "rpc-test", status: "completed", output },
  });
  return body;
}

function startStub(responses: string[], raw = false): Promise<{ url: string; bodies: string[]; close: () => Promise<void> }> {
  const queue = [...responses];
  const bodies: string[] = [];
  const server: Server = createServer((socket: Socket) => {
    let buf = Buffer.alloc(0);
    const consume = (): void => {
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = buf.subarray(0, headerEnd).toString("utf8");
      const match = /content-length:\s*(\d+)/i.exec(header);
      const length = match ? Number(match[1]) : 0;
      if (buf.length < headerEnd + 4 + length) return;
      bodies.push(buf.subarray(headerEnd + 4, headerEnd + 4 + length).toString("utf8"));
      buf = buf.subarray(headerEnd + 4 + length);
      const text = queue.shift() ?? "ok";
      const payload = raw ? text : sse(text);
      socket.write(
        `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`,
      );
      socket.end();
    };
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      consume();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("stub listen failed");
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        bodies,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function cleanEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PRAXIS_API_KEY: "rpc-test-key" };
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"]) {
    delete env[key];
  }
  return env;
}

async function waitFor(label: string, pred: () => boolean | Promise<boolean>): Promise<void> {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > 25_000) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe.if(existsSync(PRAXIS))("daemon bridge", () => {
  const stops: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.allSettled(stops.splice(0).map((stop) => stop()));
  });

  test("message finishes into a card, and a decision answer writes the file", async () => {
    const root = await mkdtemp(join(tmpdir(), "px-feishu-"));
    const home = join(root, "home");
    const workspace = await realpath(await mkdtemp(join(root, "ws-")));
    const state = join(root, "state");
    await mkdir(home, { recursive: true });
    await mkdir(state, { recursive: true });
    const bridgeState = join(root, "bridge.json");
    const stub = await startStub([
      "stub answer",
      JSON.stringify({ files: [{ path: "MEMORY.md", content: "rpc decided\n" }] }),
    ]);
    const configPath = join(root, "config.toml");
    await writeFile(configPath, [
      "[model]",
      'name = "rpc-test"',
      `base_url = "${stub.url}"`,
      "[execution]",
      "env_exclude = ['CARGO_PKG_*']",
      "result_bytes = 1024",
      "[[remote]]",
      'channel = "feishu"',
      'user = "ou_owner"',
      'allow = ["read", "message", "control", "decide"]',
      "",
    ].join("\n"));
    const env = cleanEnv(home);
    await exec(PRAXIS, ["--state-dir", state, "--config", configPath, "daemon", "start"], { env });
    stops.push(async () => {
      await exec(PRAXIS, ["--state-dir", state, "daemon", "stop"], { env }).catch(() => undefined);
      await stub.close();
      await rm(root, { recursive: true, force: true });
    });

    const trust = await openPraxisLink({ socketPath: daemonSocketPath(state) });
    try {
      await initializeRpc(trust, "0", "local-test-client");
      await trust.call("workspace/trust", { workspace, set: true });
    } finally {
      trust.close();
    }

    const sent: Array<{ text?: string; card?: unknown }> = [];
    const updated: Array<{ messageId: string; card: unknown }> = [];
    let session!: SessionController;
    let cardN = 0;
    const port: FeishuPort = {
      async sendText(_chat, text) {
        sent.push({ text });
      },
      async sendCard(_chat, card) {
        cardN += 1;
        sent.push({ card });
        return `om_card_${cardN}`;
      },
      async updateCard(messageId, card) {
        updated.push({ messageId, card });
      },
    };
    const channel: FeishuChannel = {
      port,
      async start(created) {
        session = created;
      },
      async stop() {},
    };
    const config: BridgeConfig = {
      feishuAppId: "app",
      feishuAppSecret: "secret",
      ownerOpenId: "ou_owner",
      socketPath: daemonSocketPath(state),
      stateFile: bridgeState,
    };
    const stopBridge = await startBridge(config, { channel, store: createFileStore(bridgeState) });
    stops.push(stopBridge);

    await session.handleText({ messageId: "om_1", chatId: "oc_dm", text: "hello" });
    await waitFor("finished card", () => [...sent, ...updated].some((item) => JSON.stringify(item).includes("stub answer")));

    const click = (action: CardAction) => session.handleCardAction({ messageId: "om_help", chatId: "oc_dm", action });
    const help = await click({ action: "open_help", page: "home" });
    for (const entry of callbackValues(help.card?.data)) {
      const result = await click(entry as CardAction);
      expect(result.card?.data, String(entry.action)).toBeDefined();
      expect(result.toast.type, String(entry.action)).not.toBe("error");
      if (entry.action === "open_help") {
        for (const child of callbackValues(result.card?.data).filter(a => a.action !== "open_help")) {
          const detail = await click(child as CardAction);
          expect(callbackValues(detail.card?.data), JSON.stringify(child)).toContainEqual(
            expect.objectContaining({ action: "open_help", page: entry.page }),
          );
        }
      }
    }

    const page = await session.handleCardAction({
      messageId: "om_history",
      chatId: "oc_dm",
      action: { action: "open_history" },
    });
    expect(JSON.stringify(page.card?.data)).toContain("stub answer");
    await session.handleText({ messageId: "om_outline", chatId: "oc_dm", text: "/outline" });
    const pick = callbackValues(sent.at(-1)?.card).find(item => item.action === "reply_page")!;
    const observer = await openPraxisLink({ socketPath: daemonSocketPath(state) });
    stops.push(async () => observer.close());
    await initializeRpc(observer, "0", "local-test-client");
    const origin = { channel: "feishu", user: "ou_owner" };
    const summary = async (remote = false) => {
      const result = await observer.call<SessionsListResult>("sessions/list", { all: true, ...(remote ? { origin } : {}) });
      return result.sessions.find(s => s.session_id === pick.sessionId)!;
    };
    const unread = await summary();
    expect(unread.last_activity_at).toBeGreaterThan(0);
    expect(unread.unread_count).toBe(1);
    expect(unread.first_unread_seq).toBeGreaterThan(0);
    expect(await summary(true)).toMatchObject({ last_activity_at: unread.last_activity_at, unread_count: 0, first_unread_seq: null });
    const selected = await session.handleCardAction({
      messageId: "om_outline", chatId: "oc_dm",
      action: { action: "reply_page", sessionId: String(pick.sessionId), turnId: String(pick.turnId),
        page: 0, outlineBefore: Number(pick.outlineBefore) },
    });
    expect(JSON.stringify(selected.card?.data)).toContain("stub answer");
    // 飞书账号与本地用户没有共享读点。预览、打开及被拒的远端标记都不能消费本地结果。
    const read = { session_id: pick.sessionId, through_seq: unread.first_unread_seq! };
    await expect(observer.call("session/markRead", { ...read, origin })).rejects.toMatchObject({ dataCode: "denied" });
    expect((await summary()).unread_count).toBe(1);
    expect((await observer.call<UnreadStatus>("session/markRead", read)).unread_count).toBe(0);
    expect((await observer.call<UnreadStatus>("session/markRead", { ...read, through_seq: read.through_seq - 1 })).unread_count).toBe(0);
    const back = callbackValues(selected.card?.data).find(item => item.action === "open_outline")!;
    const returned = await session.handleCardAction({
      messageId: "om_outline", chatId: "oc_dm",
      action: { action: "open_outline", sessionId: String(back.sessionId) },
    });
    expect(JSON.stringify(returned.card?.data)).toContain("回复目录");

    await session.handleText({ messageId: "om_2", chatId: "oc_dm", text: "/refine" });
    await waitFor("decision card", () => sent.some((item) => JSON.stringify(item.card ?? "").includes('"action":"decide"')));
    const decision = sent.map((item) => item.card).find((card) => card !== undefined && JSON.stringify(card).includes('"action":"decide"'));
    const value = callbackValues(decision).find((item) => item.accepted === true && item.decisionId)!;
    expect(value.decisionId).toBeTruthy();

    const first = await session.handleCardAction({
      messageId: "om_decide",
      chatId: "oc_dm",
      action: { action: "decide", sessionId: String(value.sessionId), decisionId: String(value.decisionId), accepted: true },
    });
    expect(first.toast.type).toBe("success");
    await waitFor("memory file", async () => {
      try {
        return (await readFile(join(workspace, ".praxis/memories/MEMORY.md"), "utf8")) === "rpc decided\n";
      } catch {
        return false;
      }
    });

    const second = await session.handleCardAction({
      messageId: "om_decide",
      chatId: "oc_dm",
      action: { action: "decide", sessionId: String(value.sessionId), decisionId: String(value.decisionId), accepted: false },
    });
    expect(second.toast.content).toBe("已经有人回答了");
    expect(JSON.stringify(updated.at(-1)?.card)).toContain("已经有人回答了");
    expect(JSON.stringify(updated.at(-1)?.card)).toContain("已允许写入");
    await waitFor("next unread result", async () => (await summary()).unread_count === 1);
    expect((await summary()).first_unread_seq).toBeGreaterThan(read.through_seq);
    const preview = await click(callbackValues(selected.card?.data).find(v => v.boundary === "before") as CardAction);
    expect(JSON.stringify(preview.card)).toContain("新会话，文件不回退");
    expect(JSON.stringify(preview.card)).toContain("hello");
    const branch = await click(callbackValues(preview.card?.data).find(v => v.action === "confirm_fork") as CardAction);
    expect(branch.toast.type, branch.toast.content).toBe("success");
    expect(JSON.stringify(branch.card)).toContain('"default_value":"hello"');

    // The bridge cannot grant trust. Only the explicitly admitted bot should appear.
    const bot = await observer.call<{ session_id: string; workspace: string }>("bot/create", { name: "dispatcher" });
    const send = (messageId: string, text: string) => session.handleText({ messageId, chatId: "oc_dm", text });
    await send("om_hidden", "/bots");
    expect(JSON.stringify(sent.at(-1)?.card)).not.toContain(bot.session_id);
    await observer.call("workspace/trust", { workspace: bot.workspace, set: true });
    await send("om_bots", "/bots");
    const targets = callbackValues(sent.at(-1)?.card).filter(v => v.action === "select_session");
    expect(targets.map(v => v.sessionId)).toEqual([bot.session_id]);
    expect((await click(targets[0] as CardAction)).toast.type).toBe("success");
    await send("om_bot_task", "check progress");
    await waitFor("bot turn", () => stub.bodies.some(body => body.includes("Praxis Bot dispatcher") && body.includes("check progress")));
    await send("om_new", "/new");
    expect(sent.at(-1)?.text).toContain("/workspace");
    await send("om_chats", "/sessions");
    expect(JSON.stringify(sent.at(-1)?.card)).not.toContain(bot.workspace);
    await send("om_workspace", "/workspace");
    expect(JSON.stringify(sent.at(-1)?.card)).not.toContain(bot.workspace);

    await send("om_archive_bot", "/archive");
    await send("om_archived_bots", "/bots archived");
    const archived = callbackValues(sent.at(-1)?.card).find(v => v.action === "select_session" && v.sessionId === bot.session_id);
    expect(archived).toBeDefined();
    expect((await click(archived as CardAction)).toast.type).toBe("success");
    await send("om_new_archived", "/new");
    expect(sent.at(-1)?.text).toContain("/workspace");

    const local = await observer.call<{ session_id: string }>("bot/create", { name: "local-helper", workspace });
    await send("om_global_only", "/bots");
    expect(JSON.stringify(sent.at(-1)?.card)).not.toContain(local.session_id);
    await click({ action: "select_workspace", workspace });
    await send("om_local_bots", "/bots");
    const localCard = sent.at(-1)?.card;
    expect(JSON.stringify(localCard)).toContain("当前工作区");
    const selectLocal = callbackValues(localCard).find(v => v.action === "select_session" && v.sessionId === local.session_id);
    expect((await click(selectLocal as CardAction)).toast.type).toBe("success");
    await send("om_local_archive", "/archive");
    await send("om_local_archived", "/bots archived");
    expect(JSON.stringify(sent.at(-1)?.card)).toContain(local.session_id);
    await send("om_local_restore", "/unarchive");
    await send("om_local_new", "/new");
    expect(JSON.stringify(sent.at(-1)?.card)).toContain(workspace);
  }, 60_000);

  test("reconnect preserves the original job, form, reply and artifact targets", async () => {
    const root = await mkdtemp(join(tmpdir(), "px-feishu-"));
    const home = join(root, "home");
    const workspace = await realpath(await mkdtemp(join(root, "ws-")));
    const state = join(root, "state");
    await mkdir(home, { recursive: true });
    await mkdir(state, { recursive: true });
    const bridgeState = join(root, "bridge.json");
    const code = [
      'await praxis.jobs.start("echo job-ready && sleep 60", name="bridge-job")',
      'from pathlib import Path',
      'Path("report.csv").write_bytes(b"old" * 100000)',
      'await praxis.artifacts.add("report.csv", name="结果.csv", mime="text/csv")',
      'Path("report.csv").write_bytes(b"new")',
      'await praxis.progress("处理中", current=1, total=2)',
      "import asyncio",
      "await asyncio.sleep(1.5)", // Keep progress visible past the one-second card update interval.
      'await praxis.notify("bridge-notice", level="warn")',
      'await praxis.ui.table(["metric","score"], [["B",60]], title="Metrics")',
      'panel = await praxis.ui.panel("Results", body="first", actions=[{"name":"retry","label":"Retry"}])',
      'async def refresh():',
      '    await asyncio.sleep(0.4)',
      '    await panel.update(body="second", actions=[{"name":"details","label":"查看","kind":"view"}])',
      'refreshing = asyncio.create_task(refresh())',
      "print(await praxis.ask_user([",
      '  {"question": "Pick one", "options": [{"label": "A", "description": "first"}, {"label": "B","value":"stable-b"}]},',
      '  {"question": "Say it"},',
      '  {"type":"form","question":"Edit","fields":[',
      '    {"name":"score","label":"Score","type":"number","default":50},',
      '    {"name":"region","label":"地区","type":"select","options":[{"label":"北","value":"north"}],"default":"north"},',
      '    {"name":"title","label":"标题","type":"text","required":True}]},',
      "]))",
      "await refreshing",
    ].join("\n");
    const call = event({
      type: "response.completed",
      response: {
        id: "resp-ask",
        model: "rpc-test",
        status: "completed",
        output: [{
          type: "function_call",
          name: "python",
          call_id: "c-ask",
          arguments: JSON.stringify({ code }),
        }],
      },
    });
    const stub = await startStub([call, sse("answered ok")], true);
    const configPath = join(root, "config.toml");
    await writeFile(configPath, [
      "[model]",
      'name = "rpc-test"',
      `base_url = "${stub.url}"`,
      "[execution]",
      "env_exclude = ['CARGO_PKG_*']",
      "result_bytes = 1024",
      "[[remote]]",
      'channel = "feishu"',
      'user = "ou_owner"',
      'allow = ["read", "message", "control", "decide"]',
      "",
    ].join("\n"));
    const env = cleanEnv(home);
    await exec(PRAXIS, ["--state-dir", state, "--config", configPath, "daemon", "start"], { env });
    stops.push(async () => {
      await exec(PRAXIS, ["--state-dir", state, "daemon", "stop"], { env }).catch(() => undefined);
      await stub.close();
      await rm(root, { recursive: true, force: true });
    });

    const trust = await openPraxisLink({ socketPath: daemonSocketPath(state) });
    try {
      await initializeRpc(trust, "0", "local-test-client");
      await trust.call("workspace/trust", { workspace, set: true });
    } finally {
      trust.close();
    }

    const sent: Array<{ text?: string; card?: unknown }> = [];
    const updated: Array<{ messageId: string; card: unknown }> = [];
    let cardN = 0;
    const files: [string, Buffer][] = [];
    const port: FeishuPort = {
      async sendFile(_chat, name, bytes) { files.push([name, bytes]); },
      async sendText(_chat, text) {
        sent.push({ text });
      },
      async sendCard(_chat, card) {
        cardN += 1;
        sent.push({ card });
        return `om_card_${cardN}`;
      },
      async updateCard(messageId, card) {
        updated.push({ messageId, card });
      },
    };
    const socketPath = daemonSocketPath(state);
    const socket = createConnection(socketPath);
    const session = await createSession({
      ownerOpenId: "ou_owner", version: "0", store: createFileStore(bridgeState),
      feishu: port, cards: createCardBuilders(), rpc: attachRpc(socket),
      reconnect: () => openPraxisLink({ socketPath }), reconnectDelayMs: 50,
    });
    stops.push(() => session.close());
    await session.startup();

    await session.handleText({ messageId: "om_ask", chatId: "oc_dm", text: "ask me" });
    await waitFor("question card", () => sent.some((item) => JSON.stringify(item.card ?? "").includes("Pick one")));
    const cards = sent.filter(item => item.card);
    const questionIndex = cards.findIndex(item => JSON.stringify(item.card).includes("Pick one"));
    const decision = cards[questionIndex]?.card;
    const questionMessageId = `om_card_${questionIndex + 1}`;
    const opened = JSON.stringify(decision);
    expect(opened).toContain("回答问题");
    expect(opened).toContain('"tag":"select_static"');
    expect(opened).toContain('"input_type":"multiline_text"');
    expect(opened).toContain("其他");
    expect(opened).toContain("拒绝回答");
    const value = callbackValues(decision).find((item) => item.accepted === true && item.decisionId);
    expect(value?.decisionId).toBeTruthy();

    expect(opened).toContain('"value":"stable-b"');
    expect(opened).toContain('"default_value":"50"');
    expect(opened).toContain('"initial_option":"north"');
    const table = sent.find(item => JSON.stringify(item).includes("Metrics"));
    expect(JSON.stringify(table)).toContain('"c1":"60"');
    const panelIndex = cards.findIndex(item => JSON.stringify(item).includes("Results"));
    const panel = cards[panelIndex]?.card;
    await waitFor("panel update during form entry", () => updated.some(item => JSON.stringify(item.card).includes("second")));
    const refreshed = updated.find(item => item.messageId === `om_card_${panelIndex + 1}` && JSON.stringify(item.card).includes("second"));
    expect(refreshed).toBeDefined();
    await session.handleText({ messageId: "om_jobs", chatId: "oc_dm", text: "/jobs" });
    const list = sent.at(-1)?.card;
    expect(JSON.stringify(list)).toContain("bridge-job");
    const click = (card: unknown, action: string) => session.handleCardAction({
      messageId: "om_jobs", chatId: "oc_dm",
      action: callbackValues(card).find(item => item.action === action) as CardAction,
    });
    await session.handleText({ messageId: "om_files", chatId: "oc_dm", text: "/artifacts" });
    const artifacts = sent.at(-1)?.card;
    expect(JSON.stringify(artifacts)).toContain("结果.csv");
    expect(files).toHaveLength(0);
    const cancel = sent.flatMap(item => callbackValues(item.card)).find(v => v.action === "cancel") as CardAction;
    socket.destroy();
    await new Promise(resolve => socket.once("close", resolve));
    expect((await click(list, "job_log")).toast.content).toContain("重连");
    await waitFor("original job after reconnect", async () =>
      JSON.stringify((await click(list, "job_log")).card ?? "").includes("job-ready"));
    expect(sent.filter(item => JSON.stringify(item).includes("Pick one"))).toHaveLength(1);
    const stale = await session.handleCardAction({
      messageId: refreshed!.messageId, chatId: "oc_dm", action: callbackValues(panel)[0] as CardAction,
    });
    expect(stale.toast.content).toContain("失效");
    const detail = await session.handleCardAction({
      messageId: refreshed!.messageId, chatId: "oc_dm", action: callbackValues(refreshed!.card)[0] as CardAction,
    });
    expect(detail.toast.content).toBe("已打开详情");
    expect(sent.at(-1)?.text).toBe("Results\nsecond");
    const answered = await session.handleCardAction({
      messageId: questionMessageId,
      chatId: "oc_dm",
      action: {
        action: "decide",
        sessionId: String(value?.sessionId),
        decisionId: String(value?.decisionId),
        accepted: true,
      },
      formValue: { q0: "stable-b", q0t: "note", q1t: "hello", q2f0: "60", q2f1: "north", q2f2: "记录" },
    });
    expect(answered.toast.content).toBe("已回答");
    await waitFor("model saw the answer", () => stub.bodies.some((body) => body.includes("hello") && body.includes("note")));
    await waitFor("finished card", () => [...sent, ...updated].some((item) => JSON.stringify(item).includes("answered ok")));
    expect(stub.bodies).toHaveLength(2);
    expect(stub.bodies.at(-1)).toContain("'choices': ['stable-b']");
    expect(stub.bodies.at(-1)).toContain("'values': {'score': 60, 'region': 'north', 'title': '记录'}");
    const repeated = await session.handleCardAction({
      messageId: questionMessageId, chatId: "oc_dm", action: value as CardAction,
    });
    expect(repeated.toast.content).toContain("已经有人回答");
    expect(updated.some((item) => JSON.stringify(item.card).includes("已回答"))).toBe(true);
    expect(updated.some(item => JSON.stringify(item.card).includes("处理中 1/2"))).toBe(true);
    expect(sent.filter(item => item.text?.includes("warn · bridge-notice"))).toHaveLength(1);

    expect([...sent, ...updated].filter(item => JSON.stringify(item.card ?? "").includes("answered ok"))).toHaveLength(1);
    await session.handleText({ messageId: "om_outline", chatId: "oc_dm", text: "/outline" });
    const reply = await click(sent.at(-1)?.card, "reply_page");
    const preview = await session.handleCardAction({
      messageId: "om_outline", chatId: "oc_dm",
      action: callbackValues(reply.card).find(v => v.boundary === "after") as CardAction,
    });
    expect(JSON.stringify(preview.card)).toContain("包含本轮答复");
    const fork = await click(preview.card, "confirm_fork");
    expect(fork.toast.type, fork.toast.content).toBe("success");
    expect(JSON.stringify(fork.card)).not.toContain("send_draft");
    await session.handleText({ messageId: "om_new", chatId: "oc_dm", text: "/new" });
    expect(JSON.stringify(sent.at(-1)?.card)).toContain("已新建并切换到会话");
    const oldCancel = await session.handleCardAction({ messageId: "om_old", chatId: "oc_dm", action: cancel });
    expect(oldCancel.toast.content).toContain("已结束");
    expect(files).toHaveLength(0);
    const download = await click(artifacts, "download_artifact");
    expect(download.toast.type, download.toast.content).toBe("success");
    expect(files[0]?.[0]).toBe("结果.csv");
    expect(files[0]?.[1].equals(Buffer.from("old".repeat(100000)))).toBe(true);
    const log = await click(list, "job_log");
    expect(JSON.stringify(log.card)).toContain("job-ready");
    const stopped = await click(log.card, "job_stop");
    expect(JSON.stringify(stopped.card)).toContain("stopped");
    expect(callbackValues(stopped.card).some(item => item.action === "job_stop")).toBe(false);
  }, 90_000);

  test("web commands respect read-only vs full origin, archive pagination, async crawl refresh, and cite", async () => {
    const root = await mkdtemp(join(tmpdir(), "px-feishu-web-"));
    const home = join(root, "home");
    const workspace = await realpath(await mkdtemp(join(root, "ws-")));
    const state = join(root, "state");
    await mkdir(home, { recursive: true });
    await mkdir(state, { recursive: true });

    const modelStub = await startStub(["cited answer"]);
    let webPort = 0;
    const webServer = createHttpServer((req, res) => {
      if (req.url === "/search" && req.method === "POST") {
        req.resume();
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            organic: [{
              title: "Stub Search Hit",
              link: `http://127.0.0.1:${webPort}/long`,
              snippet: "Hit from local serper stub",
            }],
          }));
        });
        return;
      }
      if (req.url === "/forbidden") {
        res.writeHead(403, { "content-type": "text/html; charset=utf-8" });
        res.end("<html><body>Access Denied</body></html>");
        return;
      }
      if (req.url === "/docs/sub") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<html><head><title>Sub Doc</title></head><body><h1>Sub Doc</h1></body></html>");
        return;
      }
      if (req.url === "/long") {
        const para = "<p>" + "long body segment ".repeat(12) + "</p>";
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<html><head><title>Long Page</title><meta name="description" content="Long test page"></head>` +
          `<body><main><h1>Long Heading</h1>${para.repeat(8)}` +
          `<p>LONG-ARCHIVE-TAIL-MARKER</p>` +
          `<a href="/docs/sub">Sub Doc Link</a></main></body></html>`,
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((resolve) => webServer.listen(0, "127.0.0.1", () => resolve()));
    const webAddr = webServer.address();
    if (!webAddr || typeof webAddr === "string") throw new Error("web stub listen failed");
    webPort = webAddr.port;
    const baseUrl = `http://127.0.0.1:${webPort}`;

    const mcpScript = join(root, "mock-crw-mcp.mjs");
    await writeFile(mcpScript, [
      'import { createInterface } from "node:readline";',
      `const targetUrl = ${JSON.stringify(`${baseUrl}/long`)};`,
      'const rl = createInterface({ input: process.stdin });',
      'const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
      'rl.on("line", (line) => {',
      '  if (!line.trim()) return;',
      '  const req = JSON.parse(line);',
      '  if (req.method === "initialize") {',
      '    send({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "crw", version: "1.0.0" } } });',
      '  } else if (req.method === "tools/list") {',
      '    send({ jsonrpc: "2.0", id: req.id, result: { tools: [',
      '      { name: "crw_crawl", description: "start crawl", inputSchema: { type: "object", properties: { url: { type: "string" } } } },',
      '      { name: "crw_check_crawl_status", description: "check status", inputSchema: { type: "object", properties: { job_id: { type: "string" } } } },',
      '    ] } });',
      '  } else if (req.method === "tools/call") {',
      '    const name = req.params?.name;',
      '    if (name === "crw_crawl") {',
      '      send({ jsonrpc: "2.0", id: req.id, result: { content: [{ type: "text", text: JSON.stringify({ id: "job-crw-42", status: "queued" }) }] } });',
      '    } else if (name === "crw_check_crawl_status") {',
      '      send({ jsonrpc: "2.0", id: req.id, result: { structuredContent: { job_id: "job-crw-42", status: "completed", total: 1, completed: 1, data: [{ url: targetUrl, markdown: "# Page One Body", metadata: { title: "Page One" } }] } } });',
      '    } else {',
      '      send({ jsonrpc: "2.0", id: req.id, result: { isError: true, content: [{ type: "text", text: "unknown tool" }] } });',
      '    }',
      '  }',
      '});',
      "",
    ].join("\n"));

    await writeFile(join(root, "mcp.json"), JSON.stringify({
      mcpServers: {
        crw: {
          type: "stdio",
          command: process.execPath,
          args: [mcpScript],
        },
      },
    }));

    const configPath = join(root, "config.toml");
    await writeFile(configPath, [
      "[model]",
      'name = "rpc-test"',
      `base_url = "${modelStub.url}"`,
      "[execution]",
      "env_exclude = ['CARGO_PKG_*']",
      "result_bytes = 1024",
      "[web]",
      'mode = "praxis"',
      'backend = "serper"',
      `endpoint = "${baseUrl}/search"`,
      "[[remote]]",
      'channel = "feishu"',
      'user = "ou_reader"',
      'allow = ["read"]',
      "[[remote]]",
      'channel = "feishu"',
      'user = "ou_owner"',
      'allow = ["read", "message", "control", "decide"]',
      "",
    ].join("\n"));

    const env = cleanEnv(home);
    await exec(PRAXIS, ["--state-dir", state, "--config", configPath, "daemon", "start"], { env });
    stops.push(async () => {
      await exec(PRAXIS, ["--state-dir", state, "daemon", "stop"], { env }).catch(() => undefined);
      await modelStub.close();
      await new Promise<void>((done) => webServer.close(() => done()));
      await rm(root, { recursive: true, force: true });
    });

    let seededSessionId = "";
    const local = await openPraxisLink({ socketPath: daemonSocketPath(state) });
    try {
      await initializeRpc(local, "0", "local-test-client");
      await local.call("workspace/trust", { workspace, set: true });
      const created = await local.call<{ session_id: string }>("session/create", { workspace });
      seededSessionId = created.session_id;
    } finally {
      local.close();
    }

    const makeHarness = async (ownerOpenId: string, chatId: string, stateName: string) => {
      const store = createFileStore(join(root, stateName));
      await store.save({
        version: 5,
        cursor: 0,
        sessions: { [chatId]: { workspace, session_id: seededSessionId } },
        watched: {},
        liveRefresh: true,
        behavior: "queue",
      });
      const sent: Array<{ messageId: string; card?: unknown; text?: string }> = [];
      const updated: Array<{ messageId: string; card: unknown }> = [];
      let n = 0;
      const feishu: FeishuPort = {
        async sendText(_chat, text) {
          n += 1;
          sent.push({ messageId: `om_${stateName}_${n}`, text });
        },
        async sendCard(_chat, card) {
          n += 1;
          const messageId = `om_${stateName}_${n}`;
          sent.push({ messageId, card });
          return messageId;
        },
        async updateCard(messageId, card) {
          updated.push({ messageId, card });
        },
      };
      const rpc = await openPraxisLink({ socketPath: daemonSocketPath(state) });
      const session = await createSession({
        ownerOpenId,
        store,
        rpc,
        feishu,
        cards: createCardBuilders(),
        version: "0",
      });
      stops.push(() => session.close());
      await session.startup();
      const latestCard = (messageId: string): unknown => {
        for (let i = updated.length - 1; i >= 0; i -= 1) {
          if (updated[i]!.messageId === messageId) return updated[i]!.card;
        }
        return sent.find((s) => s.messageId === messageId)?.card;
      };
      return { session, sent, updated, latestCard };
    };

    // 1. Read-only origin: allow = ["read"]
    const ro = await makeHarness("ou_reader", "oc_ro", "bridge-ro.json");

    await ro.session.handleText({ messageId: "ro_search", chatId: "oc_ro", text: "/search rust" });
    const roSearchId = ro.sent.at(-1)!.messageId;
    await waitFor("ro search result", () => JSON.stringify(ro.latestCard(roSearchId)).includes("Stub Search Hit"));

    await ro.session.handleText({ messageId: "ro_fetch", chatId: "oc_ro", text: `/fetch ${baseUrl}/long` });
    const roFetchId = ro.sent.at(-1)!.messageId;
    await waitFor("ro fetch truncated", () => JSON.stringify(ro.latestCard(roFetchId)).includes("已截断"));
    const archiveBtn = callbackValues(ro.latestCard(roFetchId)).find((v) => v.action === "web_archive_more")!;
    expect(archiveBtn).toBeDefined();
    const archRes = await ro.session.handleCardAction({ messageId: roFetchId, chatId: "oc_ro", action: archiveBtn as CardAction });
    expect(archRes.toast.type).toBe("info");
    expect(JSON.stringify(archRes.card?.data)).toContain("LONG-ARCHIVE-TAIL-MARKER");

    await ro.session.handleText({ messageId: "ro_403", chatId: "oc_ro", text: `/fetch ${baseUrl}/forbidden` });
    const ro403Id = ro.sent.at(-1)!.messageId;
    await waitFor("ro fetch 403", () => JSON.stringify(ro.latestCard(ro403Id)).includes("HTTP 403"));

    await ro.session.handleText({ messageId: "ro_scrape", chatId: "oc_ro", text: `/scrape ${baseUrl}/long` });
    const roScrapeId = ro.sent.at(-1)!.messageId;
    await waitFor("ro scrape ok", () => JSON.stringify(ro.latestCard(roScrapeId)).includes("Long Page"));

    await ro.session.handleText({ messageId: "ro_map", chatId: "oc_ro", text: `/map ${baseUrl}/long` });
    const roMapId = ro.sent.at(-1)!.messageId;
    await waitFor("ro map ok", () => JSON.stringify(ro.latestCard(roMapId)).includes("/docs/sub"));

    await ro.session.handleText({ messageId: "ro_crawl_status", chatId: "oc_ro", text: "/crawl job-crw-42" });
    const roStatusId = ro.sent.at(-1)!.messageId;
    await waitFor("ro crawl status ok", () => JSON.stringify(ro.latestCard(roStatusId)).includes("Page One"));

    await ro.session.handleText({ messageId: "ro_crawl_start", chatId: "oc_ro", text: `/crawl ${baseUrl}/long` });
    const roDeniedId = ro.sent.at(-1)!.messageId;
    await waitFor("ro crawl start denied", () => JSON.stringify(ro.latestCard(roDeniedId)).includes("message 权限"));

    // 2. Full origin: allow = ["read", "message", "control", "decide"]
    const full = await makeHarness("ou_owner", "oc_full", "bridge-full.json");
    await full.session.handleText({ messageId: "full_crawl", chatId: "oc_full", text: `/crawl ${baseUrl}/long` });
    const fullCrawlId = full.sent.at(-1)!.messageId;
    await waitFor("full crawl queued", () => JSON.stringify(full.latestCard(fullCrawlId)).includes("job-crw-42"));

    const refreshVal = callbackValues(full.latestCard(fullCrawlId)).find((v) => v.action === "web_crawl_refresh")!;
    const refreshRes = await full.session.handleCardAction({
      messageId: fullCrawlId,
      chatId: "oc_full",
      action: refreshVal as CardAction,
    });
    expect(refreshRes.toast.type).toBe("success");
    expect(JSON.stringify(refreshRes.card?.data)).toContain("Page One");

    const citeVal = callbackValues(refreshRes.card?.data).find((v) => v.action === "web_cite")!;
    const citeRes = await full.session.handleCardAction({
      messageId: "full_cite",
      chatId: "oc_full",
      action: citeVal as CardAction,
    });
    expect(citeRes.toast.type).toBe("success");
    await waitFor("cited turn finished", () =>
      [...full.sent, ...full.updated].some((item) => JSON.stringify(item).includes("cited answer")),
    );
  }, 60_000);

  test("handoff commands enforce permissions, paginate attachments, copy text without starting turns, and reject stale refs", async () => {
    const root = await mkdtemp(join(tmpdir(), "px-feishu-handoff-"));
    const home = join(root, "home");
    const workspace = await realpath(await mkdtemp(join(root, "ws-")));
    const state = join(root, "state");
    await mkdir(home, { recursive: true });
    await mkdir(state, { recursive: true });
    await writeFile(join(workspace, "notes.md"), "# Handoff Snapshot\n中文内容与关键步骤\n");
    // Multi-page binary PNG payload (> 100 KiB with non-UTF-8 bytes) to exercise full artifacts/read pagination + sendFile.
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80]);
    const binaryPayload = Buffer.concat([pngHeader, Buffer.alloc(140_000, 0xab), Buffer.from([0xde, 0xad, 0xbe, 0xef])]);
    await writeFile(join(workspace, "image.png"), binaryPayload);

    const stub = await startStub([sse("initial handoff summary reply")]);
    const configPath = join(root, "config.toml");
    await writeFile(configPath, [
      "[model]",
      'name = "rpc-test"',
      `base_url = "${stub.url}"`,
      "[[remote]]",
      'channel = "feishu"',
      'user = "ou_ro"',
      'allow = ["read"]',
      "[[remote]]",
      'channel = "feishu"',
      'user = "ou_owner"',
      'allow = ["read", "message", "control", "decide"]',
      "",
    ].join("\n"));

    const env = cleanEnv(home);
    await exec(PRAXIS, ["--state-dir", state, "--config", configPath, "daemon", "start"], { env });
    stops.push(async () => {
      await exec(PRAXIS, ["--state-dir", state, "daemon", "stop"], { env }).catch(() => undefined);
      await stub.close();
      await rm(root, { recursive: true, force: true });
    });

    const trust = await openPraxisLink({ socketPath: daemonSocketPath(state) });
    let sharedSessionId = "";
    try {
      await initializeRpc(trust, "0", "local-test-client");
      await trust.call("workspace/trust", { workspace, set: true });
      const created = await trust.call<{ session_id: string }>("session/create", { workspace });
      sharedSessionId = created.session_id;
    } finally {
      trust.close();
    }

    const socketPath = daemonSocketPath(state);
    const makeHarness = async (ownerOpenId: string, chatId: string, stateFile: string) => {
      const sent: Array<{ messageId: string; text?: string; card?: unknown }> = [];
      const sentFiles: Array<{ fileName: string; bytes: Buffer }> = [];
      const updated: Array<{ messageId: string; card: unknown }> = [];
      let cardN = 0;
      const port: FeishuPort = {
        async sendFile(_chat, fileName, source) { sentFiles.push({ fileName, bytes: Buffer.from(source) }); },
        async sendText(_chat, text) { sent.push({ messageId: `txt_${sent.length + 1}`, text }); },
        async sendCard(_chat, card) {
          cardN += 1;
          const id = `om_${ownerOpenId}_${cardN}`;
          sent.push({ messageId: id, card });
          return id;
        },
        async updateCard(messageId, card) { updated.push({ messageId, card }); },
      };
      const store = createFileStore(join(root, stateFile));
      await store.save({
        version: 5,
        cursor: 0,
        sessions: { [chatId]: { workspace, session_id: sharedSessionId } },
        watched: {},
        liveRefresh: true,
        behavior: "queue",
      });
      const session = await createSession({
        ownerOpenId,
        version: "0",
        store,
        feishu: port,
        cards: createCardBuilders(),
        rpc: attachRpc(createConnection(socketPath)),
        reconnect: () => openPraxisLink({ socketPath }),
        reconnectDelayMs: 50,
      });
      stops.push(() => session.close());
      await session.startup();
      const latestCard = (id: string) => {
        const up = [...updated].reverse().find((u) => u.messageId === id);
        return up?.card ?? sent.find((s) => s.messageId === id)?.card;
      };
      return { session, sent, sentFiles, updated, latestCard };
    };

    // 1. Full origin runs a turn, then creates a bundle handoff with notes.md.
    const full = await makeHarness("ou_owner", "oc_full", "bridge-full.json");
    await full.session.handleText({ messageId: "m1", chatId: "oc_full", text: "prepare release handoff" });
    await waitFor("initial reply", () =>
      [...full.sent, ...full.updated].some((item) => JSON.stringify(item).includes("initial handoff summary reply")),
    );

    const turnCountBeforeHandoff = full.sent.length;
    await full.session.handleText({
      messageId: "m_handoff",
      chatId: "oc_full",
      text: "/handoff --file notes.md --file image.png verify release checklist",
    });
    const handoffCardId = full.sent.at(-1)!.messageId;
    await waitFor("handoff card ready", () =>
      JSON.stringify(full.latestCard(handoffCardId)).includes("praxis handoff show"),
    );
    const renderedCard = full.latestCard(handoffCardId);
    const renderedJson = JSON.stringify(renderedCard);
    expect(renderedJson).toContain("initial handoff summary reply");
    expect(renderedJson).toContain("verify release checklist");
    expect(renderedJson).toContain("notes.md");
    expect(renderedJson).toContain("image.png");

    const idMatch = /praxis handoff show ([0-9a-f-]+) --json/.exec(renderedJson);
    expect(idMatch?.[1]).toBeTruthy();
    const handoffId = idMatch![1]!;

    // 2. Copy button sends plain-text prompt via sendText without starting a turn.
    const copyVal = callbackValues(renderedCard).find((v) => v.action === "handoff_copy_text")!;
    expect(copyVal).toBeDefined();
    const copyRes = await full.session.handleCardAction({
      messageId: handoffCardId,
      chatId: "oc_full",
      action: copyVal as CardAction,
    });
    expect(copyRes.toast.type).toBe("info");
    await waitFor("plain copy text sent", () =>
      full.sent.some((s) => typeof s.text === "string" && s.text.includes(`praxis handoff show ${handoffId} --json`)),
    );
    // Ensure no new turn card was opened by copy action.
    expect(full.sent.slice(turnCountBeforeHandoff).filter((s) => s.card && JSON.stringify(s.card).includes("思考中")).length).toBe(0);

    // 3. Text attachment still supports UTF-8 paginated preview; binary image.png supports multi-page download via sendFile.
    const cardCallbacks = callbackValues(renderedCard);
    const previewCallbacks = cardCallbacks.filter((v) => v.action === "handoff_artifact");
    const downloadCallbacks = cardCallbacks.filter((v) => v.action === "handoff_artifact_download");
    expect(previewCallbacks.length).toBe(1); // only notes.md, not image.png
    expect(downloadCallbacks.length).toBe(2); // both notes.md and image.png

    const artVal = previewCallbacks[0]!;
    const artRes = await full.session.handleCardAction({
      messageId: handoffCardId,
      chatId: "oc_full",
      action: artVal as CardAction,
    });
    expect(artRes.toast.type).toBe("info");
    expect(JSON.stringify(artRes.card?.data)).toContain("中文内容与关键步骤");

    const pngDownloadVal = downloadCallbacks.find((v) => v.artifactId !== artVal.artifactId)!;
    expect(pngDownloadVal).toBeDefined();
    expect(pngDownloadVal.handoffId).toBe(handoffId);
    const dlRes = await full.session.handleCardAction({
      messageId: handoffCardId,
      chatId: "oc_full",
      action: pngDownloadVal as CardAction,
    });
    expect(dlRes.toast.type).toBe("info");
    await waitFor("binary image.png delivered via sendFile", () =>
      full.sentFiles.some((f) => f.fileName === "image.png"),
    );
    const deliveredPng = full.sentFiles.find((f) => f.fileName === "image.png")!;
    expect(deliveredPng.bytes.equals(binaryPayload)).toBe(true);

    // 3b. Forged artifactId or mismatched handoffId must be rejected without calling sendFile.
    const forgedArt = await full.session.handleCardAction({
      messageId: handoffCardId,
      chatId: "oc_full",
      action: {
        action: "handoff_artifact_download",
        ref: String(pngDownloadVal.ref),
        handoffId,
        artifactId: "forged-artifact-id",
      },
    });
    expect(forgedArt.toast.type).toBe("error");
    const forgedHandoff = await full.session.handleCardAction({
      messageId: handoffCardId,
      chatId: "oc_full",
      action: {
        action: "handoff_artifact_download",
        ref: String(pngDownloadVal.ref),
        handoffId: "00000000-0000-0000-0000-000000000000",
        artifactId: String(pngDownloadVal.artifactId),
      },
    });
    expect(forgedHandoff.toast.type).toBe("error");
    expect(full.sentFiles.length).toBe(1);

    // 4. Read-only origin is denied on /handoff create, but allowed on /handoff show <id>.
    const ro = await makeHarness("ou_ro", "oc_ro", "bridge-ro.json");
    await ro.session.handleText({ messageId: "ro_create", chatId: "oc_ro", text: "/handoff" });
    const roCreateId = ro.sent.at(-1)!.messageId;
    await waitFor("ro handoff create denied", () =>
      JSON.stringify(ro.latestCard(roCreateId)).includes("被拒绝"),
    );

    await ro.session.handleText({ messageId: "ro_show", chatId: "oc_ro", text: `/handoff show ${handoffId}` });
    const roShowId = ro.sent.at(-1)!.messageId;
    await waitFor("ro handoff show ok", () =>
      JSON.stringify(ro.latestCard(roShowId)).includes("verify release checklist"),
    );

    // 4b. Creating a second handoff in the same session does NOT overwrite or break the first handoff.
    await full.session.handleText({
      messageId: "m_handoff_2",
      chatId: "oc_full",
      text: "/handoff second snapshot note",
    });
    const secondCardId = full.sent.at(-1)!.messageId;
    await waitFor("second handoff ready", () =>
      JSON.stringify(full.latestCard(secondCardId)).includes("second snapshot note"),
    );
    const secondIdMatch = /praxis handoff show ([0-9a-f-]+) --json/.exec(JSON.stringify(full.latestCard(secondCardId)));
    expect(secondIdMatch?.[1]).toBeTruthy();
    expect(secondIdMatch![1]).not.toBe(handoffId);
    // First handoff remains independently readable via /handoff show and its old card still responds while session matches.
    await full.session.handleText({ messageId: "m_show_1", chatId: "oc_full", text: `/handoff show ${handoffId}` });
    const show1Id = full.sent.at(-1)!.messageId;
    await waitFor("first handoff still readable", () =>
      JSON.stringify(full.latestCard(show1Id)).includes("verify release checklist"),
    );
    const firstPageBtn = callbackValues(renderedCard).find((v) => v.action === "handoff_copy_text")!;
    const stillValidRes = await full.session.handleCardAction({
      messageId: handoffCardId,
      chatId: "oc_full",
      action: firstPageBtn as CardAction,
    });
    expect(stillValidRes.toast.type).toBe("info");

    // 5. Switching to a new session invalidates the old handoff card ref (stale ref rejected).
    await full.session.handleText({ messageId: "m_new", chatId: "oc_full", text: "/new" });
    const staleRes = await full.session.handleCardAction({
      messageId: handoffCardId,
      chatId: "oc_full",
      action: copyVal as CardAction,
    });
    expect(staleRes.toast.type).toBe("error");
    expect(staleRes.toast.content).toContain("已过期");
    const staleDlRes = await full.session.handleCardAction({
      messageId: handoffCardId,
      chatId: "oc_full",
      action: pngDownloadVal as CardAction,
    });
    expect(staleDlRes.toast.type).toBe("error");
    expect(staleDlRes.toast.content).toContain("已过期");
  }, 60_000);

  test("session archive, /sessions archived, and global forum commands enforce permissions against real daemon", async () => {
    const root = await mkdtemp(join(tmpdir(), "px-feishu-v062-"));
    const home = join(root, "home");
    const workspace = await realpath(await mkdtemp(join(root, "ws-")));
    const state = join(root, "state");
    await mkdir(home, { recursive: true });
    await mkdir(state, { recursive: true });

    const stub = await startStub([sse("ok")]);
    const configPath = join(root, "config.toml");
    await writeFile(configPath, [
      "[model]",
      'name = "rpc-test"',
      `base_url = "${stub.url}"`,
      "[[remote]]",
      'channel = "feishu"',
      'user = "ou_ro"',
      'allow = ["read"]',
      "[[remote]]",
      'channel = "feishu"',
      'user = "ou_owner"',
      'allow = ["read", "message", "control", "decide"]',
      "",
    ].join("\n"));

    const env = cleanEnv(home);
    await exec(PRAXIS, ["--state-dir", state, "--config", configPath, "daemon", "start"], { env });
    stops.push(async () => {
      await exec(PRAXIS, ["--state-dir", state, "daemon", "stop"], { env }).catch(() => undefined);
      await stub.close();
      await rm(root, { recursive: true, force: true });
    });

    const trust = await openPraxisLink({ socketPath: daemonSocketPath(state) });
    let sharedSessionId = "";
    try {
      await initializeRpc(trust, "0", "local-test-client");
      await trust.call("workspace/trust", { workspace, set: true });
      const created = await trust.call<{ session_id: string }>("session/create", { workspace });
      const origin = {channel:"feishu",user:"ou_ro"};
      for(const [method,params] of Object.entries({
        "tasks/change": {action:"create",title:"denied"},
        "bot/create": {workspace,name:"denied"},
        "memory/create": {workspace,scope:"project",title:"denied",content:"x",kind:"fact"},
        "memory/delete": {workspace,id:"x"},
        "memory/digest": {session_id:created.session_id,save:true},
      })) await expect(trust.call(method,{...params,origin})).rejects.toThrow(/permission|denied/);
      await expect(trust.call("schedule/runs",{origin})).rejects.toThrow(/session/);
      await expect(trust.call("memory/list",{origin,workspace:home})).rejects.toThrow(/admitted/);
      sharedSessionId = created.session_id;
    } finally {
      trust.close();
    }

    const socketPath = daemonSocketPath(state);
    const makeHarness = async (ownerOpenId: string, chatId: string, stateFile: string) => {
      const sent: Array<{ messageId: string; text?: string; card?: unknown }> = [];
      const updated: Array<{ messageId: string; card: unknown }> = [];
      let cardN = 0;
      const port: FeishuPort = {
        async sendText(_chat, text) { sent.push({ messageId: `txt_${sent.length + 1}`, text }); },
        async sendCard(_chat, card) {
          cardN += 1;
          const id = `om_${ownerOpenId}_${cardN}`;
          sent.push({ messageId: id, card });
          return id;
        },
        async updateCard(messageId, card) { updated.push({ messageId, card }); },
      };
      const store = createFileStore(join(root, stateFile));
      await store.save({
        version: 5,
        cursor: 0,
        sessions: { [chatId]: { workspace, session_id: sharedSessionId } },
        watched: {},
        liveRefresh: true,
        behavior: "queue",
      });
      const session = await createSession({
        ownerOpenId,
        version: "0",
        store,
        feishu: port,
        cards: createCardBuilders(),
        rpc: attachRpc(createConnection(socketPath)),
        reconnect: () => openPraxisLink({ socketPath }),
        reconnectDelayMs: 50,
      });
      stops.push(() => session.close());
      await session.startup();
      const latestCard = (id: string) => {
        const up = [...updated].reverse().find((u) => u.messageId === id);
        return up?.card ?? sent.find((s) => s.messageId === id)?.card;
      };
      return { session, store, sent, updated, latestCard };
    };

    const full = await makeHarness("ou_owner", "oc_full", "bridge-full.json");
    const ro = await makeHarness("ou_ro", "oc_ro", "bridge-ro.json");

    // 1. Read-only origin is denied on /archive.
    await ro.session.handleText({ messageId: "ro_arch", chatId: "oc_ro", text: "/archive" });
    expect(JSON.stringify(ro.sent.at(-1)?.card)).toContain("权限不足");

    // 2. Owner archives session -> active session pointer cleared, /sessions hides it, /sessions archived shows [已归档], button unarchives it.
    await full.session.handleText({ messageId: "full_arch", chatId: "oc_full", text: "/archive" });
    const archCard = full.sent.at(-1)!.card;
    expect(JSON.stringify(archCard)).toContain("会话已归档");
    expect((await full.store.load()).sessions["oc_full"]).toEqual({ workspace, session_id: null });

    await full.session.handleText({ messageId: "full_s1", chatId: "oc_full", text: "/sessions" });
    expect(JSON.stringify(full.sent.at(-1)?.card)).not.toContain(sharedSessionId.slice(0, 8));

    await full.session.handleText({ messageId: "full_s2", chatId: "oc_full", text: "/sessions archived" });
    const archivedListJson = JSON.stringify(full.sent.at(-1)?.card);
    expect(archivedListJson).toContain(sharedSessionId.slice(0, 8));
    expect(archivedListJson).toContain("[已归档]");

    const unarchiveBtn = callbackValues(archCard).find((v) => v.action === "unarchive_session")!;
    const unarchRes = await full.session.handleCardAction({
      messageId: "om_unarch",
      chatId: "oc_full",
      action: unarchiveBtn as CardAction,
    });
    expect(unarchRes.toast.type).toBe("success");
    expect((await full.store.load()).sessions["oc_full"]).toEqual({ workspace, session_id: sharedSessionId });

    // 3. Forum post -> Rust attributes author as feishu:ou_owner, list + async detail click + reply + ro read/denied.
    await full.session.handleText({
      messageId: "f_post",
      chatId: "oc_full",
      text: "/forum post --category design 联调验证帖子 | 帖子正文内容",
    });
    const postCardId = full.sent.at(-1)!.messageId;
    await waitFor("forum post created", () =>
      JSON.stringify(full.latestCard(postCardId)).includes("联调验证帖子"),
    );
    const postJson = JSON.stringify(full.latestCard(postCardId));
    expect(postJson).toContain("feishu:ou_owner");
    expect(postJson).toContain("design");

    await full.session.handleText({ messageId: "f_list", chatId: "oc_full", text: "/forum list design" });
    const listCardId = full.sent.at(-1)!.messageId;
    await waitFor("forum list loaded", () =>
      JSON.stringify(full.latestCard(listCardId)).includes("联调验证帖子"),
    );
    const showBtn = callbackValues(full.latestCard(listCardId)).find((v) => v.action === "forum_show")!;
    const showRes = await full.session.handleCardAction({
      messageId: listCardId,
      chatId: "oc_full",
      action: showBtn as CardAction,
    });
    expect(showRes.toast.type).toBe("info");
    expect(JSON.stringify(showRes.card?.data)).toContain("帖子正文内容");

    const postId = String(showBtn.postId);
    await full.session.handleText({
      messageId: "f_reply",
      chatId: "oc_full",
      text: `/forum reply ${postId.slice(0, 8)} 收到并确认`,
    });
    const replyCardId = full.sent.at(-1)!.messageId;
    await waitFor("forum reply updated", () =>
      JSON.stringify(full.latestCard(replyCardId)).includes("收到并确认"),
    );

    await full.session.handleText({
      messageId: "f_missing",
      chatId: "oc_full",
      text: "/forum show nonexistent-post-id",
    });
    const missingCardId = full.sent.at(-1)!.messageId;
    await waitFor("forum not_found card", () =>
      JSON.stringify(full.latestCard(missingCardId)).includes("未找到对应帖子"),
    );

    await ro.session.handleText({ messageId: "ro_f_list", chatId: "oc_ro", text: "/forum" });
    const roListId = ro.sent.at(-1)!.messageId;
    await waitFor("ro forum list ok", () =>
      JSON.stringify(ro.latestCard(roListId)).includes("联调验证帖子"),
    );
    await ro.session.handleText({ messageId: "ro_f_post", chatId: "oc_ro", text: "/forum post 越权发帖 | 正文" });
    const roPostId = ro.sent.at(-1)!.messageId;
    await waitFor("ro forum post denied", () =>
      JSON.stringify(ro.latestCard(roPostId)).includes("权限不足"),
    );
  }, 60_000);

  test("startTelegramBridge completes a real round-trip with channel = \"telegram\"", async () => {
    const root = await mkdtemp(join(tmpdir(), "px-telegram-"));
    const home = join(root, "home");
    const workspace = await realpath(await mkdtemp(join(root, "ws-")));
    const state = join(root, "state");
    await mkdir(home, { recursive: true });
    await mkdir(state, { recursive: true });
    const bridgeState = join(root, "tg-bridge.json");
    const stub = await startStub(["telegram stub answer"]);
    const configPath = join(root, "config.toml");
    await writeFile(configPath, [
      "[model]",
      'name = "rpc-test"',
      `base_url = "${stub.url}"`,
      "[[remote]]",
      'channel = "telegram"',
      'user = "10001"',
      'allow = ["read", "message", "control", "decide"]',
      "",
    ].join("\n"));

    const env = cleanEnv(home);
    await exec(PRAXIS, ["--state-dir", state, "--config", configPath, "daemon", "start"], { env });
    stops.push(async () => {
      await exec(PRAXIS, ["--state-dir", state, "daemon", "stop"], { env }).catch(() => undefined);
      await stub.close();
      await rm(root, { recursive: true, force: true });
    });

    const trust = await openPraxisLink({ socketPath: daemonSocketPath(state) });
    try {
      await initializeRpc(trust, "0", "local-test-client");
      await trust.call("workspace/trust", { workspace, set: true });
    } finally {
      trust.close();
    }

    const sent: Array<{ text?: string; card?: unknown }> = [];
    const updated: Array<{ messageId: string; card: unknown }> = [];
    const lifecycle: string[] = [];
    const actions: string[] = [];
    let session!: SessionController;
    let cardN = 0;
    const port: FeishuPort = {
      writeIntervalMs: 1500,
      async sendText(_chat, text) { sent.push({ text }); },
      async sendCard(_chat, card) {
        cardN += 1;
        sent.push({ card });
        return `10001:${cardN}`;
      },
      async updateCard(messageId, card) { updated.push({ messageId, card }); },
      async sendChatAction(_chat, action) { actions.push(action); },
      async onTurnLifecycle(event) { lifecycle.push(event.phase); },
    };
    const channel: ChannelAdapter = {
      port,
      async start(created) { session = created; },
      async stop() {},
    };
    const config: TelegramBridgeConfig = {
      telegramBotToken: "123456:TEST",
      ownerUserId: "10001",
      socketPath: daemonSocketPath(state),
      stateFile: bridgeState,
    };
    const stopBridge = await startTelegramBridge(config, { channel, store: createFileStore(bridgeState) });
    stops.push(stopBridge);

    await session.handleText({ messageId: "10001:1", chatId: "10001", text: "hello telegram" });
    await waitFor("telegram finished card", () =>
      [...sent, ...updated].some((item) => JSON.stringify(item).includes("telegram stub answer")),
    );
    await waitFor("telegram lifecycle done", () => lifecycle.includes("done"));
    expect(lifecycle).toContain("started");
    const before = (await createFileStore(bridgeState).load()).sessions["10001"]!;
    async function action(a:CardAction,formValue?:Record<string,unknown>){
      const r=await session.handleCardAction({chatId:"10001",messageId:"10001:2",action:a,formValue});
      expect(r.toast.type,r.toast.content).not.toBe("error");
      return r.card!.data;
    }
    const open=(page:"tasks"|"bots"|"templates"|"search"|"memory")=>action({action:"open_work",page});
    const press=async(card:Record<string,unknown>,label:string,reply?:string)=>{
      const buttons:CardAction[]=[];
      const rendered=renderCardForTelegram(card,a=>String(buttons.push(a)-1));
      if(reply){
        const spec=rendered.formSpec!;
        expect(spec.action.action).toBe("work_action");
        return action(spec.action,parseFormReply(spec,reply));
      }
      const key=rendered.inlineKeyboard.flat().find(b=>b.text.includes(label));
      expect(key,`${label} in ${JSON.stringify(rendered.inlineKeyboard)}`).toBeDefined();
      return action(buttons[Number(key!.callback_data)]!);
    };
    const list=await open("tasks");
    const created=await press(await press(list,"新建任务"),"保存任务","校对文档\n-\n2030-01-02\n原文\n证据");
    expect(JSON.stringify(created)).toContain("2030-01-02");
    expect(JSON.stringify(await press(created,"我来认领"))).toContain("进行中");
    const back = await press(created,"任务列表");
    const mine = await press(await press(back,"筛选任务"),"我的");
    expect(JSON.stringify(mine)).toContain("校对文档");
    const library=await open("templates");
    expect(JSON.stringify(library)).toContain("26");
    const scope = await press(await press(library,"个人助理"),"使用此模板");
    const bot = await press(await press(scope,"当前工作区"),"创建","test-bot\n整理文档");
    const saved=await press(await press(bot,"存为草稿"),"保存草稿","结论\n检查变更");
    expect(JSON.stringify(saved)).toContain("已保存草稿");
    const edit=await press(saved,"继续编辑");
    const scheduled=await press(await press(edit,"固定间隔"),"保存间隔计划","2h\n-\n检查变更");
    const detail=await press(scheduled,"查看 Bot");
    const plan=await press(await press(detail,"定时计划"),"计划详情");
    expect(JSON.stringify(await press(plan,"运行记录"))).toContain("暂无记录");
    expect(JSON.stringify(await press(await press(await press(plan,"修改"),"保留原时间"),"更新计划","更新任务"))).toContain("计划已保存");
    const refreshed=await press(await press(detail,"定时计划"),"计划详情");
    expect(JSON.stringify(await press(refreshed,"删除计划"))).toContain("已删除计划");
    const memory=await press(await press(await open("memory"),"新建记忆"),"保存","测试记忆\nproject\n保留证据");
    expect(JSON.stringify(memory)).toContain("保留证据");
    const result=await press(await open("search"),"检索",`kind:answer contains:telegram\n${before.session_id}`);
    const event=await press(result,"查看原文");
    expect(JSON.stringify(event)).toContain("telegram stub answer");
    const hits = await press(event, "返回检索结果");
    expect(JSON.stringify(hits)).toContain("telegram stub answer");
    expect(JSON.stringify(await press(hits, "更改条件"))).toContain("kind:answer contains:telegram");
    expect(JSON.stringify(await press(await press(event,"追加到 Bot 草稿"),"test-bot"))).toContain("未发送");
    const after=await createFileStore(bridgeState).load();
    expect(after.sessions["10001"]).toEqual(before);
    expect(JSON.stringify(after.botDrafts)).toContain("telegram stub answer");
    expect(stub.bodies.length).toBe(1);
    expect(actions).toContain("typing");
  }, 60_000);
});

function callbackValues(node: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(node)) return node.flatMap(callbackValues);
  if (node === null || typeof node !== "object") return [];
  const record = node as Record<string, unknown>;
  const own = record.type === "callback" && record.value !== null && typeof record.value === "object"
    ? [record.value as Record<string, unknown>]
    : [];
  return own.concat(Object.values(record).flatMap(callbackValues));
}
