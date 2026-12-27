import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test } from "bun:test";
import { openPraxisLink } from "../server/herdr.js";
import { attachRpc, initializeRpc, RpcCallError } from "../server/rpc.js";

interface Running {
  path: string;
  close: () => Promise<void>;
}

const running: Running[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((item) => item.close()));
});

function serve(handle: (line: string) => string | string[]): Promise<Running> {
  const dir = mkdtempSync(join(tmpdir(), "px-rpc-"));
  const path = join(dir, "daemon.sock");
  const server = net.createServer((socket) => {
    let buf = "";
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const out = handle(line);
        for (const item of Array.isArray(out) ? out : [out]) socket.write(`${item}\n`);
        nl = buf.indexOf("\n");
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(path, () => {
      const item: Running = {
        path,
        close: () => new Promise((done) => {
          server.close(() => {
            rmSync(dir, { recursive: true, force: true });
            done();
          });
        }),
      };
      running.push(item);
      resolve(item);
    });
  });
}

describe("ndjson rpc", () => {
  test("initialize, a subscription notification in the same write, and already_resolved", async () => {
    const seen: unknown[] = [];
    const socket = await serve((line) => {
      const msg = JSON.parse(line) as { id?: number; method?: string };
      if (msg.method === "initialize") {
        return JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocol: 2, version: "t", build: "b", build_match: true, pid: 3 },
        });
      }
      if (msg.method === "events/watch") {
        return [
          JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: 7 }),
          JSON.stringify({
            jsonrpc: "2.0",
            method: "events/notification",
            params: { subscription: 7, result: { type: "state", caught_up: true } },
          }),
        ];
      }
      if (msg.method === "decision/answer") {
        return JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32000, message: "resolved", data: { code: "already_resolved" } },
        });
      }
      return JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: null });
    });
    const rpc = await openPraxisLink({ socketPath: socket.path });
    const info = await initializeRpc(rpc, "0.0.0");
    expect(info.protocol).toBe(2);
    await rpc.subscribe("events/watch", { after: 0 }, (note) => {
      seen.push(note);
    });
    expect(seen).toEqual([{ type: "state", caught_up: true }]);
    await expect(rpc.call("decision/answer", {})).rejects.toMatchObject({
      name: "RpcCallError",
      rpcCode: -32000,
      dataCode: "already_resolved",
    });
    await expect(rpc.call("decision/answer", {})).rejects.toBeInstanceOf(RpcCallError);
    rpc.close();
  });

  test("rejects the old daemon protocol", async () => {
    const socket = await serve((line) => {
      const msg = JSON.parse(line) as { id?: number };
      return JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocol: 1, version: "t", build: "b", build_match: false, pid: 1 },
      });
    });
    const rpc = await openPraxisLink({ socketPath: socket.path });
    await expect(initializeRpc(rpc, "0")).rejects.toThrow(/protocol 1.*requires protocol 2/);
  });

  test("skips non-JSON banner lines before the first frame and fails on malformed JSON after", async () => {
    let stage = 0;
    const stream = new PassThrough();
    stream.setEncoding("utf8");
    const rpc = attachRpc(stream);

    // Intercept writes from client and respond manually on the stream.
    let outgoing = "";
    const origWrite = stream.write.bind(stream);
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      outgoing += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
      while (outgoing.includes("\n")) {
        const nl = outgoing.indexOf("\n");
        const line = outgoing.slice(0, nl);
        outgoing = outgoing.slice(nl + 1);
        const msg = JSON.parse(line) as { id?: number };
        if (stage === 0) {
          stage = 1;
          stream.push("Welcome to Ubuntu!\n");
          stream.push(`motd prefix {"jsonrpc":"2.0","id":${msg.id},"result":{"protocol":2,"version":"t","build":"b","build_match":true,"pid":1}}\n`);
        } else {
          stream.push("not-json-after-start\n");
        }
      }
      return origWrite("", ...(rest as []));
    }) as typeof stream.write;

    const info = await initializeRpc(rpc, "0.0.0");
    expect(info.protocol).toBe(2);
    const drops: Error[] = [];
    rpc.onDisconnect?.((err) => drops.push(err));
    await expect(rpc.call("daemon/status")).rejects.toThrow();
    expect(drops).toHaveLength(1);
    rpc.close();
  });

  test("clears and drops notifications for unsubscribed keys without unbounded retention", async () => {
    const stream = new PassThrough();
    stream.setEncoding("utf8");
    const rpc = attachRpc(stream);
    let outgoing = "";
    const origWrite = stream.write.bind(stream);
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      outgoing += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
      while (outgoing.includes("\n")) {
        const nl = outgoing.indexOf("\n");
        const line = outgoing.slice(0, nl);
        outgoing = outgoing.slice(nl + 1);
        const msg = JSON.parse(line) as { id: number; method: string };
        if (msg.method === "initialize") {
          stream.push(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocol: 2, version: "t", build: "b", build_match: true, pid: 1 } }) + "\n");
        } else if (msg.method === "session/subscribe") {
          stream.push(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: "sub-99" }) + "\n");
        } else if (msg.method === "session/unsubscribe") {
          stream.push(JSON.stringify({ jsonrpc: "2.0", method: "session/notification", params: { subscription: "sub-99", result: { stale: true } } }) + "\n");
          stream.push(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: null }) + "\n");
        }
      }
      return origWrite("", ...(rest as []));
    }) as typeof stream.write;

    await initializeRpc(rpc, "0.0.0");
    const received: unknown[] = [];
    const sub = await rpc.subscribe("session/subscribe", { session_id: "s1" }, (p) => received.push(p));
    await sub.unsubscribe();
    // Re-subscribing to same id must not replay notifications delivered after unsubscribe.
    await rpc.subscribe("session/subscribe", { session_id: "s1" }, (p) => received.push(p));
    expect(received).toEqual([]);
    rpc.close();
  });

  test("delivers same-chunk notification on immediate re-subscribe reusing the same subscription id", async () => {
    const stream = new PassThrough();
    stream.setEncoding("utf8");
    const rpc = attachRpc(stream);
    let outgoing = "";
    let subscribeCount = 0;
    const origWrite = stream.write.bind(stream);
    stream.write = ((chunk: unknown, ...rest: unknown[]) => {
      outgoing += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
      while (outgoing.includes("\n")) {
        const nl = outgoing.indexOf("\n");
        const line = outgoing.slice(0, nl);
        outgoing = outgoing.slice(nl + 1);
        const msg = JSON.parse(line) as { id: number; method: string };
        if (msg.method === "initialize") {
          stream.push(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocol: 2, version: "t", build: "b", build_match: true, pid: 1 } }) + "\n");
        } else if (msg.method === "session/subscribe") {
          subscribeCount += 1;
          if (subscribeCount === 1) {
            stream.push(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: 7 }) + "\n");
          } else {
            // Reused subscription id + caught_up notification in the exact same socket chunk.
            stream.push(
              JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: 7 }) + "\n"
              + JSON.stringify({
                jsonrpc: "2.0",
                method: "session/notification",
                params: { subscription: 7, result: { type: "state", caught_up: true } },
              }) + "\n",
            );
          }
        } else if (msg.method === "session/unsubscribe") {
          stream.push(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: null }) + "\n");
        }
      }
      return origWrite("", ...(rest as []));
    }) as typeof stream.write;

    await initializeRpc(rpc, "0.0.0");
    const first = await rpc.subscribe("session/subscribe", { session_id: "s1" }, () => {});
    await first.unsubscribe();

    const seen: unknown[] = [];
    await rpc.subscribe("session/subscribe", { session_id: "s1" }, (note) => seen.push(note));
    expect(seen).toEqual([{ type: "state", caught_up: true }]);
    rpc.close();
  });

  test("notifies onDisconnect once on unexpected drop and ignores explicit close", async () => {
    const serverSockets: net.Socket[] = [];
    const dir = mkdtempSync(join(tmpdir(), "px-rpc-drop-"));
    const path = join(dir, "daemon.sock");
    const server = net.createServer((sock) => {
      serverSockets.push(sock);
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    running.push({
      path,
      close: () => new Promise((done) => {
        for (const s of serverSockets) s.destroy();
        server.close(() => {
          rmSync(dir, { recursive: true, force: true });
          done();
        });
      }),
    });

    const rpc = await openPraxisLink({ socketPath: path });
    const drops: Error[] = [];
    rpc.onDisconnect?.((err) => drops.push(err));
    const inflight = rpc.call("daemon/status");
    await new Promise((r) => setTimeout(r, 20));
    for (const s of serverSockets) s.destroy();

    await expect(inflight).rejects.toThrow(/closed/);
    await expect(rpc.call("daemon/status")).rejects.toThrow(/closed/);
    expect(drops).toHaveLength(1);

    const rpc2 = await openPraxisLink({ socketPath: path });
    const drops2: Error[] = [];
    rpc2.onDisconnect?.((err) => drops2.push(err));
    rpc2.close();
    expect(drops2).toHaveLength(0);
  });

  test("handles stream.destroy(err) via readline error listener without crashing", async () => {
    const stream = new PassThrough();
    const rpc = attachRpc(stream);
    const drops: Error[] = [];
    rpc.onDisconnect?.((err) => drops.push(err));
    const pending = rpc.call("daemon/status");
    stream.destroy(new Error("boom"));
    await expect(pending).rejects.toThrow("boom");
    expect(drops).toHaveLength(1);
    expect(drops[0]?.message).toBe("boom");
  });

  test("parses first frame regardless of jsonrpc key order or whitespace", async () => {
    for (const responseLine of [
      (id: number) => `{"id":${id},"jsonrpc":"2.0","result":{"protocol":2,"version":"t","build":"b","build_match":true,"pid":1}}`,
      (id: number) => `prefix banner { "jsonrpc": "2.0", "id": ${id}, "result": {"protocol":2,"version":"t","build":"b","build_match":true,"pid":2} }`,
    ]) {
      const stream = new PassThrough();
      stream.setEncoding("utf8");
      const rpc = attachRpc(stream);
      let outgoing = "";
      const origWrite = stream.write.bind(stream);
      stream.write = ((chunk: unknown, ...rest: unknown[]) => {
        outgoing += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
        while (outgoing.includes("\n")) {
          const nl = outgoing.indexOf("\n");
          const line = outgoing.slice(0, nl);
          outgoing = outgoing.slice(nl + 1);
          const msg = JSON.parse(line) as { id: number };
          stream.push("MOTD {not:json}\n");
          stream.push(`${responseLine(msg.id)}\n`);
        }
        return origWrite("", ...(rest as []));
      }) as typeof stream.write;

      const info = await initializeRpc(rpc, "0.0.0");
      expect(info.protocol).toBe(2);
      rpc.close();
    }
  });
});
