import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { openPraxisLink } from "../server/herdr.js";
import { initializeRpc, RpcCallError } from "../server/rpc.js";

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
          result: { protocol: 1, version: "t", build: "b", build_match: true, pid: 3 },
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
    expect(info.protocol).toBe(1);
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

  test("rejects a protocol other than 1", async () => {
    const socket = await serve((line) => {
      const msg = JSON.parse(line) as { id?: number };
      return JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { protocol: 2, version: "t", build: "b", build_match: false, pid: 1 },
      });
    });
    const rpc = await openPraxisLink({ socketPath: socket.path });
    await expect(initializeRpc(rpc, "0")).rejects.toThrow(/protocol 2/);
  });
});
