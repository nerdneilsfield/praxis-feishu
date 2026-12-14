import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createCardBuilders } from "./server/cards";
import { createFeishuChannel } from "./server/channel";
import type { BridgeConfig, CardBuilders, FeishuChannel, Store } from "./server/contracts";
import { openPraxisLink } from "./server/herdr";
import { idHint, logError, logInfo } from "./server/log";
import type { RpcClient } from "./server/rpc";
import { createSession } from "./server/session";
import { createFileStore } from "./server/store";

// 独立进程：连飞书长连接，并把消息交给本机或 ssh 对面的 Praxis Daemon。

const LARK_DOMAIN = "https://open.larksuite.com";
const SHUTDOWN_GRACE_MS = 10_000;

declare const __CLI_VERSION__: string | undefined;
const CLI_VERSION: string = typeof __CLI_VERSION__ === "string" ? __CLI_VERSION__ : "0.0.0-dev";

export function defaultStateFile(): string {
  return join(homedir(), ".praxis-feishu", "state.json");
}

export function daemonSocketPath(stateDir: string): string {
  return join(stateDir, "daemon.sock");
}

function resolveDomain(value: string | undefined): string | undefined {
  const v = value?.trim();
  if (!v || v.toLowerCase() === "feishu") return undefined;
  return v.toLowerCase() === "lark" ? LARK_DOMAIN : v;
}

export function readConfig(env: NodeJS.ProcessEnv): BridgeConfig {
  const missing = ["PRAXIS_FEISHU_APP_ID", "PRAXIS_FEISHU_APP_SECRET", "PRAXIS_FEISHU_OWNER_OPEN_ID", "PRAXIS_FEISHU_WORKSPACE"].filter(
    (key) => !env[key],
  );
  if (missing.length > 0) {
    throw new Error(`praxis-feishu: missing required env: ${missing.join(", ")}`);
  }
  const remote = env.PRAXIS_FEISHU_REMOTE?.trim() || undefined;
  const socketPath = env.PRAXIS_FEISHU_SOCKET?.trim()
    || (env.PRAXIS_FEISHU_STATE_DIR?.trim() ? daemonSocketPath(env.PRAXIS_FEISHU_STATE_DIR.trim()) : undefined);
  if (!remote && !socketPath) {
    throw new Error("praxis-feishu: set PRAXIS_FEISHU_STATE_DIR, PRAXIS_FEISHU_SOCKET, or PRAXIS_FEISHU_REMOTE");
  }
  const feishuDomain = resolveDomain(env.PRAXIS_FEISHU_DOMAIN);
  const modelBaseUrl = env.PRAXIS_FEISHU_MODEL_BASE_URL?.trim() || undefined;
  const modelConfig = env.PRAXIS_FEISHU_MODEL_CONFIG?.trim() || undefined;
  return {
    feishuAppId: env.PRAXIS_FEISHU_APP_ID!,
    feishuAppSecret: env.PRAXIS_FEISHU_APP_SECRET!,
    ...(feishuDomain ? { feishuDomain } : {}),
    ownerOpenId: env.PRAXIS_FEISHU_OWNER_OPEN_ID!,
    workspace: env.PRAXIS_FEISHU_WORKSPACE!,
    ...(socketPath ? { socketPath } : {}),
    ...(remote ? { remote } : {}),
    stateFile: env.PRAXIS_FEISHU_STATE_FILE || defaultStateFile(),
    ...(modelBaseUrl ? { modelBaseUrl } : {}),
    ...(modelConfig ? { modelConfig } : {}),
  };
}

export interface BridgeParts {
  /** 测试注入已经连上的客户端。缺省时按 config 自己连接。 */
  rpc?: RpcClient;
  channel: FeishuChannel;
  store: Store;
  cards?: CardBuilders;
}

/**
 * 先连 Daemon 并 initialize，再挂上飞书。返回的函数可以重复调用。
 */
export async function startBridge(config: BridgeConfig, parts: BridgeParts): Promise<() => Promise<void>> {
  const rpc = parts.rpc ?? await openPraxisLink({ socketPath: config.socketPath, remote: config.remote });
  const cards = parts.cards ?? createCardBuilders();
  const session = await createSession({
    ownerOpenId: config.ownerOpenId,
    workspace: config.workspace,
    store: parts.store,
    rpc,
    feishu: parts.channel.port,
    cards,
    version: CLI_VERSION,
    ...(config.modelBaseUrl ? { modelBaseUrl: config.modelBaseUrl } : {}),
    ...(config.modelConfig ? { modelConfig: config.modelConfig } : {}),
  });
  await parts.channel.start(session);
  await session.startup();
  logInfo("startup.ready", { workspace: config.workspace, remote: config.remote });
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
  const config = readConfig(process.env);
  logInfo("startup.config.loaded", {
    appId: idHint(config.feishuAppId),
    ownerId: idHint(config.ownerOpenId),
    domain: config.feishuDomain ?? "https://open.feishu.cn",
    workspace: config.workspace,
    stateFile: config.stateFile,
    remote: config.remote,
  });
  const shutdown = await startBridge(config, {
    channel: createFeishuChannel(config),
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
      .catch((err: unknown) => logError("shutdown.failed", err))
      .finally(() => {
        clearTimeout(deadline);
        process.exit(0);
      });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

export function cliUsage(): string {
  return [
    "praxis-feishu — drive a Praxis daemon from a private Feishu/Lark chat.",
    "",
    "Usage: praxis-feishu [--env-file <path>] [--help] [--version]",
    "",
    "Options:",
    "  --env-file <path>  Read KEY=value lines from <path> into the environment before starting.",
    "  --help             Show this help and exit.",
    "  --version          Show the version and exit.",
    "",
    "Environment variables:",
    "  PRAXIS_FEISHU_APP_ID           required   Feishu/Lark app ID.",
    "  PRAXIS_FEISHU_APP_SECRET       required   Feishu/Lark app secret.",
    "  PRAXIS_FEISHU_OWNER_OPEN_ID    required   open_id of the one user the bot serves.",
    "  PRAXIS_FEISHU_WORKSPACE        required   Absolute path of the workspace this bridge serves.",
    "  PRAXIS_FEISHU_STATE_DIR        one of     Daemon state dir; the socket is <dir>/daemon.sock.",
    "  PRAXIS_FEISHU_SOCKET           one of     Daemon socket path. Overrides STATE_DIR.",
    "  PRAXIS_FEISHU_REMOTE           one of     ssh host. Uses `ssh -T HOST praxis daemon proxy`.",
    '  PRAXIS_FEISHU_DOMAIN           optional   Default: Feishu (China). "lark" for Lark; any other value is a URL.',
    `  PRAXIS_FEISHU_STATE_FILE       optional   Default: ${defaultStateFile()}`,
    "  PRAXIS_FEISHU_MODEL_BASE_URL   optional   Passed to turn/start only when set.",
    "  PRAXIS_FEISHU_MODEL_CONFIG     optional   Passed to turn/start only when set.",
    "",
    "Set one of STATE_DIR, SOCKET, or REMOTE. Permissions come from the daemon's [[remote]] table.",
    "",
  ].join("\n");
}

export interface CliArgs {
  envFile?: string;
  help?: boolean;
  version?: boolean;
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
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

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  let args: CliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`praxis-feishu: ${errorText(err)}\n\n${cliUsage()}`);
    return 1;
  }
  if (args.help) {
    process.stdout.write(cliUsage());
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
      process.stderr.write(`praxis-feishu: cannot read --env-file ${args.envFile}: ${errorText(err)}\n`);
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
