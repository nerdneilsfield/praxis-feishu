#!/usr/bin/env bun
// Unified Bun AOT entrypoint (`praxis-bridge`): dispatches `feishu` and `telegram`
// via subcommand (`praxis-bridge feishu|telegram ...`) or wrapper scripts (`praxis-feishu` / `praxis-telegram`).
import { basename } from "node:path";
import { runCli } from "./index.server";
import { runTelegramCli } from "./telegram.server";

declare const __CLI_VERSION__: string | undefined;
const CLI_VERSION: string = typeof __CLI_VERSION__ === "string" ? __CLI_VERSION__ : "0.0.0-dev";

export function bridgeCliUsage(): string {
  return [
    "praxis-bridge — multi-channel bridge for a Praxis daemon (Feishu/Lark + Telegram).",
    "",
    "Usage:",
    "  praxis-bridge feishu   [--env-file <path>] [--help] [--version]",
    "  praxis-bridge telegram [--env-file <path>] [--api-base <url>] [--web-url <url>] [--help] [--version]",
    "  praxis-feishu          [--env-file <path>] [--help] [--version]",
    "  praxis-telegram        [--env-file <path>] [--help] [--version]",
    "",
    "Subcommands:",
    "  feishu     Run the Feishu/Lark long-connection bridge.",
    "  telegram   Run the Telegram Bot API long-polling bridge.",
    "",
    "Options:",
    "  --help     Show this help and exit.",
    "  --version  Show the version and exit.",
    "",
  ].join("\n");
}

export type BridgeRoute =
  | { kind: "feishu"; args: readonly string[] }
  | { kind: "telegram"; args: readonly string[] }
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "unknown"; subcommand: string };

export function resolveBridgeRoute(
  argv: readonly string[],
  invokedName = "",
): BridgeRoute {
  const first = argv[0];
  if (first === "feishu" || first === "lark") {
    return { kind: "feishu", args: argv.slice(1) };
  }
  if (first === "telegram" || first === "tg") {
    return { kind: "telegram", args: argv.slice(1) };
  }

  const lower = invokedName.toLowerCase();
  if (lower.includes("telegram")) {
    return { kind: "telegram", args: argv };
  }
  if (lower.includes("feishu") || lower.includes("lark")) {
    return { kind: "feishu", args: argv };
  }

  if (argv.length === 0 || first === "--help" || first === "-h" || first === "help") {
    return { kind: "help" };
  }
  if (first === "--version" || first === "-v" || first === "version") {
    return { kind: "version" };
  }
  return { kind: "unknown", subcommand: first ?? "" };
}

export function resolveInvokedName(
  argv1: string | undefined = "",
  execPath: string | undefined = "",
): string {
  // Compiled Bun binaries pass a virtual `/$bunfs/...` path in `process.argv[1]`;
  // fall back to `process.execPath` so symlink/binary name routing works.
  const raw = argv1 && !/^\/?\$bunfs\//.test(argv1) && !argv1.includes("/$bunfs/")
    ? argv1
    : execPath || "";
  return basename(raw);
}

export async function runBridgeCli(
  argv: readonly string[] = process.argv.slice(2),
  invokedName = resolveInvokedName(process.argv[1], process.execPath),
): Promise<number> {
  const route = resolveBridgeRoute(argv, invokedName);
  if (route.kind === "feishu") return runCli(route.args);
  if (route.kind === "telegram") return runTelegramCli(route.args);
  if (route.kind === "help") {
    process.stdout.write(bridgeCliUsage());
    return 0;
  }
  if (route.kind === "version") {
    process.stdout.write(`${CLI_VERSION}\n`);
    return 0;
  }
  process.stderr.write(`praxis-bridge: unknown subcommand "${route.subcommand}"\n\n${bridgeCliUsage()}`);
  return 1;
}

// Ignore broken pipe when piping `--help` / `--version` into `head`, etc.
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") process.exit(0);
});

if (import.meta.main) {
  runBridgeCli().then((code) => {
    process.exitCode = code;
  });
}
