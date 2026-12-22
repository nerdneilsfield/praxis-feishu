import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "bun:test";
import { emptyState, StoreCorruptError } from "../server/contracts.js";
import type { PersistedState } from "../server/contracts.js";
import { createFileStore } from "../server/store.js";

async function tmpFile(name: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "praxis-feishu-store-"));
  return path.join(dir, name);
}

describe("createFileStore", () => {
  it("missing file loads as emptyState", async () => {
    const file = await tmpFile("missing.json");
    expect(await createFileStore(file).load()).toEqual(emptyState());
  });

  it("round-trips cursor and chat bindings", async () => {
    const file = await tmpFile("state.json");
    const store = createFileStore(file);
    const state: PersistedState = {
      version: 5,
      cursor: 12,
      sessions: {
        oc_dm: { workspace: "/tmp/ws", session_id: "sess-1" },
        oc_new: { workspace: "/tmp/other", session_id: null },
      },
      watched: {
        oc_dm: ["sess-2"],
      },
      liveRefresh: false,
      behavior: "steer",
    };
    await store.save(state);
    expect(await store.load()).toEqual(state);
  });

  it("a state file without liveRefresh loads as live", async () => {
    const file = await tmpFile("old.json");
    await fs.writeFile(file, JSON.stringify({ version: 5, cursor: 3, sessions: {} }), "utf8");
    expect((await createFileStore(file).load()).liveRefresh).toBe(true);
  });

  it("throws StoreCorruptError on invalid JSON and on an older state file", async () => {
    const bad = await tmpFile("bad.json");
    await fs.writeFile(bad, "{not json", "utf8");
    await expect(createFileStore(bad).load()).rejects.toBeInstanceOf(StoreCorruptError);

    const old = await tmpFile("v4.json");
    await fs.writeFile(old, JSON.stringify({ version: 4, cursor: 1, sessions: { oc_dm: "sess-1" } }), "utf8");
    await expect(createFileStore(old).load()).rejects.toBeInstanceOf(StoreCorruptError);
  });

  it("serializes concurrent save() calls in order without temp-file races", async () => {
    const file = await tmpFile("concurrent.json");
    const store = createFileStore(file);
    const writes = Array.from({ length: 12 }, (_, idx) =>
      store.save({
        ...emptyState(),
        cursor: idx + 1,
      }),
    );
    await Promise.all(writes);
    expect((await store.load()).cursor).toBe(12);
  });
});
