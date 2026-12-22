import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { daemonSocketPath, defaultDaemonSocket, type CliArgs } from "./index.server";
import { createCardBuilders } from "./server/cards";
import type { CardBuilders, ChannelAdapter, Store, TelegramBridgeConfig } from "./server/contracts";
import { openPraxisLink } from "./server/herdr";
import { idHint, logError, logInfo, setLogPrefix } from "./server/log";
import type { RpcClient } from "./server/rpc";
import { createSession } from "./server/session";
import { createFileStore } from "./server/store";
import { createTelegramChannel, resolveTelegramProxyUrl } from "./server/telegram-channel";

const SHUTDOWN_GRACE_MS = 10_000;

declare const __CLI_VERSION__: string | undefined;
const CLI_VERSION: string = typeof __CLI_VERSION__ === "string" ? __CLI_VERSION__ : "0.0.0-dev";

export function defaultTelegramStateFile(): string {
  return join(homedir(), ".praxis-telegram", "state.json");
}

export function readTelegramConfig(env: NodeJS.ProcessEnv): TelegramBridgeConfig {
  const missing = ["PRAXIS_TELEGRAM_BOT_TOKEN", "PRAXIS_TELEGRAM_OWNER_ID"].filter(
    (key) => !env[key]?.trim(),
  );
  if (missing.length > 0) {
    throw new Error(`praxis-telegram: missing required env: ${missing.join(", ")}`);
  }
  const telegramBotToken = env.PRAXIS_TELEGRAM_BOT_TOKEN!.trim();
  const ownerUserId = env.PRAXIS_TELEGRAM_OWNER_ID!.trim();
  if (!/^\d+$/.test(ownerUserId)) {
    throw new Error("praxis-telegram: PRAXIS_TELEGRAM_OWNER_ID must be a numeric Telegram user ID");
  }
  const topicsChatId = env.PRAXIS_TELEGRAM_TOPICS_CHAT_ID?.trim() || undefined;
  if (topicsChatId !== undefined && !/^-?\d+$/.test(topicsChatId)) {
    throw new Error("praxis-telegram: PRAXIS_TELEGRAM_TOPICS_CHAT_ID must be a numeric Telegram chat ID");
  }
  const apiBase = env.PRAXIS_TELEGRAM_API_BASE?.trim()?.replace(/\/+$/, "") || undefined;
  const proxyUrl = resolveTelegramProxyUrl(undefined, env);
  const remote = env.PRAXIS_TELEGRAM_REMOTE?.trim() || undefined;
  const socketPath = env.PRAXIS_TELEGRAM_SOCKET?.trim()
    || (env.PRAXIS_TELEGRAM_STATE_DIR?.trim()
      ? daemonSocketPath(env.PRAXIS_TELEGRAM_STATE_DIR.trim())
      : defaultDaemonSocket());
  return {
    telegramBotToken,
    ownerUserId,
    ...(topicsChatId ? { topicsChatId } : {}),
    ...(apiBase ? { apiBase } : {}),
    ...(proxyUrl ? { proxyUrl } : {}),
    ...(socketPath ? { socketPath } : {}),
    ...(remote ? { remote } : {}),
    stateFile: env.PRAXIS_TELEGRAM_STATE_FILE?.trim() || defaultTelegramStateFile(),
  };
}

export interface TelegramBridgeParts {
  rpc?: RpcClient;
  channel: ChannelAdapter;
  store: Store;
  cards?: CardBuilders;
}

export async function startTelegramBridge(
  config: TelegramBridgeConfig,
  parts: TelegramBridgeParts,
): Promise<() => Promise<void>> {
  const openRpc = parts.rpc
    ? undefined
    : () => openPraxisLink({ socketPath: config.socketPath, remote: config.remote });
  const rpc = parts.rpc ?? await openRpc!();
  const cards = parts.cards ?? createCardBuilders();
  const session = await createSession({
    ownerOpenId: config.ownerUserId,
    channel: "telegram",
    clientName: "praxis-telegram",
    store: parts.store,
    rpc,
    feishu: parts.channel.port,
    cards,
    version: CLI_VERSION,
    ...(openRpc ? { reconnect: openRpc } : {}),
  });
  await parts.channel.start(session);
  await session.startup();
  logInfo("startup.ready", { remote: config.remote });
  let stopped = false;
  return async () => {
    if (stopped) return;
    stopped = true;
    logInfo("shutdown.started");
    await Promise.allSettled([parts.channel.stop(), session.close()]);
    rpc.close();
  };
}

async function main(): Promise<void> {
  const config = readTelegramConfig(process.env);
  logInfo("startup.config.loaded", {
    ownerId: idHint(config.ownerUserId),
    topicsChatId: config.topicsChatId ? idHint(config.topicsChatId) : undefined,
    apiBase: config.apiBase ?? "https://api.telegram.org",
    proxied: Boolean(config.proxyUrl),
    stateFile: config.stateFile,
    remote: config.remote,
  });
  const shutdown = await startTelegramBridge(config, {
    channel: createTelegramChannel(config),
    store: createFileStore(config.stateFile),
  });
  let stopping = false;
  const stop = (signal: NodeJS.Signals): void => {
    if (stopping) {
      logInfo("shutdown.forced", { signal });
      process.exit(1);
    }
    stopping = true;
    logInfo("shutdown.signal", { signal });
    const deadline = setTimeout(() => {
      logInfo("shutdown.timed_out");
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    shutdown()
      .catch((err: unknown) => logError("shutdown.failed", err, {}, [config.telegramBotToken]))
      .finally(() => {
        clearTimeout(deadline);
        process.exit(0);
      });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

export function telegramCliUsage(): string {
  return [
    "praxis-telegram — drive a Praxis daemon from a private Telegram chat (or Topics supergroup).",
    "",
    "Usage: praxis-telegram [--env-file <path>] [--help] [--version]",
    "",
    "Options:",
    "  --env-file <path>  Read KEY=value lines from <path> into the environment before starting.",
    "  --help             Show this help and exit.",
    "  --version          Show the version and exit.",
    "",
    "Environment variables:",
    "  PRAXIS_TELEGRAM_BOT_TOKEN       required   Telegram Bot API token from @BotFather.",
    "  PRAXIS_TELEGRAM_OWNER_ID        required   Numeric Telegram user ID of the one owner the bot serves.",
    "  PRAXIS_TELEGRAM_TOPICS_CHAT_ID  optional   Numeric supergroup ID for 1-Topic-1-Session Forum Topics mode.",
    "  PRAXIS_TELEGRAM_API_BASE        optional   Telegram Bot API root URL (default https://api.telegram.org).",
    "  PRAXIS_TELEGRAM_PROXY           optional   HTTP(S) or SOCKS proxy URL (falls back to HTTPS_PROXY/HTTP_PROXY/ALL_PROXY).",
    "  PRAXIS_TELEGRAM_STATE_DIR       optional   Daemon state dir; the socket is <dir>/daemon.sock.",
    "  PRAXIS_TELEGRAM_SOCKET          optional   Daemon socket path. Overrides STATE_DIR.",
    "  PRAXIS_TELEGRAM_REMOTE          optional   ssh host. Runs `praxis daemon proxy` via the remote login shell.",
    `  PRAXIS_TELEGRAM_STATE_FILE      optional   Default: ${defaultTelegramStateFile()}`,
    "",
    `REMOTE wins over the socket. With no socket variable, the socket is ${defaultDaemonSocket()}.`,
    "Permissions come from the daemon's [[remote]] table.",
    "",
  ].join("\n");
}

export function parseTelegramCliArgs(argv: readonly string[]): CliArgs {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      "env-file": { type: "string" },
      help: { type: "boolean" },
      version: { type: "boolean" },
    },
    allowPositionals: false,
  });
  return { envFile: values["env-file"], help: values.help, version: values.version };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runTelegramCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  setLogPrefix("praxis-telegram");
  let args: CliArgs;
  try {
    args = parseTelegramCliArgs(argv);
  } catch (err) {
    process.stderr.write(`praxis-telegram: ${errorText(err)}\n\n${telegramCliUsage()}`);
    return 1;
  }
  if (args.help) {
    process.stdout.write(telegramCliUsage());
    return 0;
  }
  if (args.version) {
    process.stdout.write(`${CLI_VERSION}\n`);
    return 0;
  }
  if (args.envFile !== undefined) {
    try {
      process.loadEnvFile(args.envFile);
    } catch (err) {
      process.stderr.write(`praxis-telegram: cannot read --env-file ${args.envFile}: ${errorText(err)}\n`);
      return 1;
    }
  }
  try {
    await main();
  } catch (err) {
    logError("startup.failed", err);
    return 1;
  }
  return 0;
}
