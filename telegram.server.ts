import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { daemonSocketPath, defaultDaemonSocket, type CliArgs } from "./index.server";
import { createCardBuilders } from "./server/cards";
import type { CardBuilders, ChannelAdapter, SessionController, Store, TelegramBridgeConfig } from "./server/contracts";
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
    webUrl: env.PRAXIS_TELEGRAM_WEB_URL?.trim() || undefined,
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
  let session: SessionController | undefined;
  let channelStarted = false;
  let stopped = false;
  const stopAll = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    logInfo("shutdown.started");
    await Promise.allSettled([
      ...(channelStarted ? [parts.channel.stop()] : []),
      ...(session ? [session.close()] : []),
    ]);
    rpc.close();
  };
  try {
    const cards = parts.cards ?? createCardBuilders();
    session = await createSession({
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
    await session.startup();
    channelStarted = true;
    await parts.channel.start(session);
    logInfo("startup.ready", { remote: config.remote });
    return stopAll;
  } catch (err) {
    await stopAll().catch(() => undefined);
    throw err;
  }
}

async function main({apiBase,webUrl}:TelegramArgs): Promise<void> {
  const config = readTelegramConfig({...process.env,
    PRAXIS_TELEGRAM_API_BASE:apiBase??process.env.PRAXIS_TELEGRAM_API_BASE,
    PRAXIS_TELEGRAM_WEB_URL:webUrl??process.env.PRAXIS_TELEGRAM_WEB_URL,
  });
  logInfo("startup.config.loaded", {
    ownerId: idHint(config.ownerUserId),
    topicsChatId: config.topicsChatId ? idHint(config.topicsChatId) : undefined,
    customApi: Boolean(config.apiBase),
    proxied: Boolean(config.proxyUrl),
    stateFile: config.stateFile,
    remote: config.remote,
  });
  let shutdownFn: (() => Promise<void>) | null = null;
  let startPromise: Promise<() => Promise<void>> | null = null;
  let stopPromise: Promise<void> | null = null;
  let signalStopSeen = false;
  let channel!: ChannelAdapter;

  const beginShutdown = (reason: string, exitCode: number): void => {
    if (stopPromise) {
      if (reason.startsWith("signal:")) {
        if (signalStopSeen) {
          logInfo("shutdown.forced", { reason });
          process.exit(1);
        }
        signalStopSeen = true;
      }
      return;
    }
    if (reason.startsWith("signal:")) signalStopSeen = true;
    process.exitCode = exitCode;
    logInfo("shutdown.signal", { reason });
    const deadline = setTimeout(() => {
      logInfo("shutdown.timed_out");
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    const run = async (): Promise<void> => {
      if (shutdownFn) {
        await shutdownFn();
      } else if (startPromise) {
        const resolved = await startPromise.catch(() => null);
        if (resolved) await resolved();
      } else {
        await channel.stop();
      }
    };
    stopPromise = run()
      .catch((err: unknown) => logError("shutdown.failed", err, {}, [config.telegramBotToken]))
      .finally(() => {
        clearTimeout(deadline);
        process.exit(exitCode);
      });
  };

  const onSigInt = (): void => beginShutdown("signal:SIGINT", 0);
  const onSigTerm = (): void => beginShutdown("signal:SIGTERM", 0);
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  channel = createTelegramChannel(config, {
    onFatalError: () => beginShutdown("fatal_polling_error", 1),
  });
  startPromise = startTelegramBridge(config, {
    channel,
    store: createFileStore(config.stateFile),
  });
  try {
    shutdownFn = await startPromise;
  } catch (err) {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    if (stopPromise) {
      await stopPromise;
      return;
    }
    throw err;
  }
  if (stopPromise) {
    await stopPromise;
  }
}

export function telegramCliUsage(): string {
  return [
    "praxis-telegram — drive a Praxis daemon from a private Telegram chat (or Topics supergroup).",
    "",
    "Usage: praxis-telegram [--env-file <path>] [--api-base <url>] [--web-url <url>] [--help] [--version]",
    "",
    "Options:",
    "  --web-url <url>    Show a link to the Praxis workbench in Telegram cards.",
    "  --api-base <url>   Bot API root (including optional path prefix), overrides PRAXIS_TELEGRAM_API_BASE.",
    "  --env-file <path>  Read KEY=value lines from <path> into the environment before starting.",
    "  --help             Show this help and exit.",
    "  --version          Show the version and exit.",
    "",
    "Environment variables:",
    "  PRAXIS_TELEGRAM_BOT_TOKEN       required   Telegram Bot API token from @BotFather.",
    "  PRAXIS_TELEGRAM_OWNER_ID        required   Numeric Telegram user ID of the one owner the bot serves.",
    "  PRAXIS_TELEGRAM_TOPICS_CHAT_ID  optional   Numeric supergroup ID for 1-Topic-1-Session Forum Topics mode.",
    "  PRAXIS_TELEGRAM_WEB_URL       Praxis workbench URL reachable by your phone.",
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

type TelegramArgs = CliArgs & { apiBase?: string;webUrl?: string };
export function parseTelegramCliArgs(argv: readonly string[]): TelegramArgs {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      "web-url": { type: "string" },
      "api-base": { type: "string" },
      "env-file": { type: "string" },
      help: { type: "boolean" },
      version: { type: "boolean" },
    },
    allowPositionals: false,
  });
  for(const key of ["api-base","web-url"] as const) if(values[key]?.trim()==="")throw Error(`--${key} requires a URL`);
  return { webUrl: values["web-url"],apiBase: values["api-base"], envFile: values["env-file"], help: values.help, version: values.version };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runTelegramCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  setLogPrefix("praxis-telegram");
  let args: TelegramArgs;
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
    await main(args);
  } catch (err) {
    logError("startup.failed", err);
    return 1;
  }
  return 0;
}
