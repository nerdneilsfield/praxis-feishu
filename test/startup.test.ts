import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { cliUsage, parseCliArgs, readConfig, runCli, startBridge } from "../index.server.js";
import type { FeishuChannel, Store } from "../server/contracts.js";
import { emptyState } from "../server/contracts.js";
import type { RpcClient } from "../server/rpc.js";

const baseEnv = {
  PRAXIS_FEISHU_APP_ID: "app",
  PRAXIS_FEISHU_APP_SECRET: "secret",
  PRAXIS_FEISHU_OWNER_OPEN_ID: "ou_owner",
  PRAXIS_FEISHU_STATE_DIR: "/tmp/praxis-state",
};

const savedEnv = new Map<string, string | undefined>();

function setEnv(key: string, value: string): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  process.env[key] = value;
}

function restoreEnv(): void {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
}

afterEach(() => {
  restoreEnv();
});

function stubEnv(extra: Record<string, string> = {}): void {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PRAXIS_FEISHU_")) setEnv(key, "");
  }
  for (const [key, value] of Object.entries({ ...baseEnv, ...extra })) setEnv(key, value);
}

describe("readConfig", () => {
  test("requires app credentials and owner", () => {
    stubEnv({ PRAXIS_FEISHU_OWNER_OPEN_ID: "" });
    expect(() => readConfig(process.env)).toThrow(/PRAXIS_FEISHU_OWNER_OPEN_ID/);
  });

  test("falls back to the default Praxis socket", () => {
    stubEnv({ PRAXIS_FEISHU_STATE_DIR: "", PRAXIS_FEISHU_SOCKET: "", PRAXIS_FEISHU_REMOTE: "" });
    expect(readConfig(process.env).socketPath).toBe(join(homedir(), ".local/state/praxis/daemon.sock"));
  });

  test("uses the state dir socket unless a remote host is set", () => {
    stubEnv();
    expect(readConfig(process.env).socketPath).toBe("/tmp/praxis-state/daemon.sock");
    stubEnv({ PRAXIS_FEISHU_REMOTE: "box" });
    expect(readConfig(process.env).remote).toBe("box");
    stubEnv({ PRAXIS_FEISHU_DOMAIN: "lark" });
    expect(readConfig(process.env).feishuDomain).toBe("https://open.larksuite.com");
  });
});

describe("cli", () => {
  test("help names the praxis env vars", () => {
    expect(cliUsage()).not.toContain("PRAXIS_FEISHU_WORKSPACE");
    expect(cliUsage()).toContain("PRAXIS_FEISHU_STATE_DIR");
    expect(cliUsage()).toContain("daemon proxy");
    expect(parseCliArgs(["--help"])).toEqual({ help: true, version: undefined, envFile: undefined });
  });

  test("runCli --help exits 0", async () => {
    const write = spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await runCli(["--help"])).toBe(0);
    } finally {
      write.mockRestore();
    }
  });

  test("--env-file is loaded before the process starts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "px-env-"));
    const file = join(dir, "env");
    writeFileSync(file, "PRAXIS_FEISHU_APP_ID=\n");
    try {
      const code = await runCli(["--env-file", file]);
      expect(code).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("startBridge", () => {
  test("initializes and watches before serving chat", async () => {
    const calls: string[] = [];
    const rpc: RpcClient = {
      async call<T>(method: string): Promise<T> {
        calls.push(method);
        if (method === "initialize") {
          return { protocol: 1, version: "t", build: "b", build_match: true, pid: 1 } as T;
        }
        return {} as T;
      },
      async subscribe(method) {
        calls.push(method);
        return { id: "1", async unsubscribe() { calls.push("unsub"); } };
      },
      close() {
        calls.push("close");
      },
    };
    let started = false;
    const channel: FeishuChannel = {
      port: { async sendText() {}, async sendCard() { return "om"; }, async updateCard() {} },
      async start() {
        started = true;
      },
      async stop() {},
    };
    const store: Store = { async load() { return emptyState(); }, async save() {} };
    stubEnv();
    const stop = await startBridge(readConfig(process.env), { rpc, channel, store });
    expect(started).toBe(true);
    expect(calls).toEqual(["initialize", "events/watch"]);
    await stop();
    expect(calls).toContain("close");
  });

  test("SIGINT during pending startup waits for startBridge and calls shutdown before exiting", async () => {
    stubEnv();
    let resolveInit!: (value: unknown) => void;
    let initStarted!: () => void;
    const initReady = new Promise<void>((resolve) => {
      initStarted = resolve;
    });
    let channelStopped = false;
    let rpcClosed = false;
    const rpc: RpcClient = {
      async call<T>(method: string): Promise<T> {
        if (method === "initialize") {
          initStarted();
          return (await new Promise<unknown>((resolve) => {
            resolveInit = resolve;
          })) as T;
        }
        return {} as T;
      },
      async subscribe() {
        return { id: "1", async unsubscribe() {} };
      },
      close() {
        rpcClosed = true;
      },
    };
    const channel: FeishuChannel = {
      port: { async sendText() {}, async sendCard() { return "om"; }, async updateCard() {} },
      async start() {},
      async stop() {
        channelStopped = true;
      },
    };
    const store: Store = { async load() { return emptyState(); }, async save() {} };

    const exitCodes: Array<number | undefined> = [];
    const exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCodes.push(code);
      return undefined as never;
    }) as never);

    try {
      const cliPromise = runCli([], { rpc, channel, store });
      await initReady;
      process.emit("SIGINT");
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(exitCodes).toEqual([]);
      expect(rpcClosed).toBe(false);

      resolveInit({ protocol: 1, version: "t", build: "b", build_match: true, pid: 1 });
      const code = await cliPromise;
      expect(code).toBe(0);
      expect(channelStopped).toBe(true);
      expect(rpcClosed).toBe(true);
      expect(exitCodes).toEqual([0]);
    } finally {
      exitSpy.mockRestore();
    }
  });
});
