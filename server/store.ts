import { promises as fs } from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { emptyState, StoreCorruptError } from "./contracts.js";
import type { PersistedState, Store } from "./contracts.js";

const bindingSchema = z.object({
  is_bot: z.boolean().optional(),
  bot_scope: z.enum(["global", "workspace"]).optional(),
  workspace: z.string().min(1),
  session_id: z.string().min(1).nullable(),
});

const stateSchema = z.object({
  version: z.literal(5),
  botDrafts: z.record(z.string(),z.string()).optional(),
  cursor: z.number().int().nonnegative(),
  sessions: z.record(z.string(), bindingSchema),
  watched: z.record(z.string(), z.array(z.string())).default({}),
  // 状态文件缺省是实时刷新。
  liveRefresh: z.boolean().default(true),
  behavior: z.enum(["queue", "steer", "redirect"]).default("queue"),
});

let tmpSeq = 0;

export function createFileStore(filePath: string): Store {
  let saveChain: Promise<void> = Promise.resolve();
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

    save(state: PersistedState): Promise<void> {
      const data = JSON.stringify(state);
      const run = async (): Promise<void> => {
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
      };
      const next = saveChain.then(run, run);
      saveChain = next.then(() => undefined, () => undefined);
      return next;
    },
  };
}
