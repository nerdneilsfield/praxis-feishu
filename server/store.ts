import { promises as fs } from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { emptyState, StoreCorruptError } from "./contracts.js";
import type { PersistedState, Store } from "./contracts.js";

const stateSchema = z.object({
  version: z.literal(4),
  cursor: z.number().int().nonnegative(),
  sessions: z.record(z.string(), z.string()),
  // 旧的状态文件没有这个字段：缺省是实时刷新。
  liveRefresh: z.boolean().default(true),
});

let tmpSeq = 0;

export function createFileStore(filePath: string): Store {
  return {
    async load(): Promise<PersistedState> {
      let raw: string;
      try {
        raw = await fs.readFile(filePath, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return emptyState();
        throw err;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new StoreCorruptError(filePath, err);
      }
      const checked = stateSchema.safeParse(parsed);
      if (checked.success) return checked.data;
      throw new StoreCorruptError(filePath, checked.error);
    },

    async save(state: PersistedState): Promise<void> {
      const data = JSON.stringify(state);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.${tmpSeq++}.tmp`;
      try {
        const fh = await fs.open(tmp, "w", 0o600);
        try {
          await fh.writeFile(data, "utf8");
          await fh.sync();
        } finally {
          await fh.close();
        }
        await fs.rename(tmp, filePath);
      } catch (err) {
        await fs.unlink(tmp).catch(() => undefined);
        throw err;
      }
    },
  };
}
