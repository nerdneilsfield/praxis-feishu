// 用真实的 praxis daemon 和假的飞书端口跑一轮消息和一次写入确认。
// 二进制默认是本机为联调检出的 6ce526e。没有这份二进制时跳过，发布工作流不依赖它。
import { execFile } from "node:child_process";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";
import { daemonSocketPath, startBridge } from "../index.server.js";
import type { BridgeConfig, CardAction, FeishuChannel, FeishuPort, SessionController } from "../server/contracts.js";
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

describe.skipIf(!existsSync(PRAXIS))("daemon bridge", () => {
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
      await initializeRpc(trust, "0");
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
    await initializeRpc(observer, "0");
    const origin = { channel: "feishu", user: "ou_owner" };
    const summary = async (remote = false) => {
      const result = await observer.call<SessionsListResult>("sessions/list", { all: true, ...(remote ? { origin } : {}) });
      return result.sessions.find(s => s.session_id === pick.sessionId)!;
    };
    const unread = await summary();
    expect(unread.unread_count).toBe(1);
    expect(unread.first_unread_seq).toBeGreaterThan(0);
    expect(await summary(true)).toMatchObject({ unread_count: 0, first_unread_seq: null });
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
      await initializeRpc(trust, "0");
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
