import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { openPraxisLink, REMOTE_PROXY_COMMAND, sshProxyArgs } from "../server/herdr.js";

describe("praxis link", () => {
  test("refuses to open without a socket or a remote host", async () => {
    await expect(openPraxisLink({})).rejects.toThrow(/missing daemon socket/);
  });

  test("builds remote ssh args using the login shell proxy command", () => {
    expect(sshProxyArgs("box")).toEqual([
      "-T",
      "--",
      "box",
      REMOTE_PROXY_COMMAND,
    ]);
  });

  test("REMOTE_PROXY_COMMAND loads user env files to resolve praxis", () => {
    const dir = mkdtempSync(join(tmpdir(), "px-herdr-env-"));
    try {
      const home = join(dir, "home");
      const customBin = join(dir, "custom-bin");
      const localBin = join(home, ".local", "bin");
      mkdirSync(customBin, { recursive: true });
      mkdirSync(localBin, { recursive: true });

      const stub = join(customBin, "praxis");
      writeFileSync(stub, "#!/bin/sh\necho \"PROXY:$*\"\n");
      chmodSync(stub, 0o755);
      writeFileSync(join(localBin, "env"), `export PATH="${customBin}:$PATH"\n`);

      const out = execFileSync("/bin/sh", ["-c", REMOTE_PROXY_COMMAND], {
        env: { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/sh" },
        encoding: "utf8",
      });
      expect(out.trim()).toBe("PROXY:daemon proxy");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
