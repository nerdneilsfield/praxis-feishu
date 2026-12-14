// 飞书 bridge 和 Praxis Daemon 之间的边界。
// 回合是否在进行由 events/watch 决定，这里不保存本地消息队列。

export interface FeishuChannel {
  port: FeishuPort;
  start(session: SessionController): Promise<void>;
  stop(): Promise<void>;
}

export interface SessionController {
  handleText(text: IncomingText): Promise<void>;
  handleCardAction(action: IncomingCardAction): Promise<CardResponse>;
  startup(): Promise<void>;
  close(): Promise<void>;
}

export interface PersistedState {
  version: 4;
  /** 已处理的 events/watch cursor。重连时作为 after。 */
  cursor: number;
  /** 飞书 chat_id → praxis session_id。 */
  sessions: Record<string, string>;
}

export function emptyState(): PersistedState {
  return { version: 4, cursor: 0, sessions: {} };
}

export interface Store {
  /** 文件不存在时返回 emptyState()。损坏时抛 StoreCorruptError，不覆盖。 */
  load(): Promise<PersistedState>;
  save(state: PersistedState): Promise<void>;
}

export class StoreCorruptError extends Error {
  constructor(
    readonly path: string,
    cause?: unknown,
  ) {
    super(`state file is corrupt: ${path}`, { cause });
    this.name = "StoreCorruptError";
  }
}

export type FeishuCard = Record<string, unknown>;

export interface FeishuPort {
  sendText(chatId: string, text: string): Promise<void>;
  sendCard(chatId: string, card: FeishuCard): Promise<string>;
  updateCard(messageId: string, card: FeishuCard): Promise<void>;
}

export type ReplyStatus = "running" | "done" | "failed";

export interface CardBuilders {
  reply(
    text: string,
    status: ReplyStatus,
    cancel?: { sessionId: string; turnId: string },
  ): FeishuCard;
  decision(input: {
    sessionId: string;
    decisionId: string;
    summary: string;
    paths: string[];
    diff: string;
  }): FeishuCard;
  decisionDone(text: string): FeishuCard;
  help(): FeishuCard;
}

export type CardAction =
  | { action: "decide"; sessionId: string; decisionId: string; accepted: boolean }
  | { action: "cancel"; sessionId: string; turnId: string };

export interface IncomingText {
  messageId: string;
  chatId: string;
  text: string;
}

export interface IncomingCardAction {
  messageId: string;
  chatId: string;
  action: CardAction;
}

export type ToastType = "success" | "info" | "error" | "warning" | "loading";

export type CardResponse = { toast: { type: ToastType; content: string } };

export interface BridgeConfig {
  feishuAppId: string;
  feishuAppSecret: string;
  feishuDomain?: string;
  ownerOpenId: string;
  /** 这个 bridge 固定服务的工作区，绝对路径。 */
  workspace: string;
  socketPath?: string;
  /** 设置后用 `ssh -T HOST praxis daemon proxy`，不用本机 socket。 */
  remote?: string;
  stateFile: string;
  /** 只有测试或显式配置时才传给 turn/start。平时省略，用 Daemon 自己的模型。 */
  modelBaseUrl?: string;
  modelConfig?: string;
}

export interface ShellJob {
  id: string;
  command: string;
  cwd: string;
  chatId: string;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  pid: number | null;
  logPath: string;
  notified: boolean;
}

export interface PendingShellCommand {
  id: string;
  command: string;
  cwd: string;
  chatId: string;
  risk: string;
  at: number;
}

export const SHELL_JOB_LIMIT = 20;

export interface ShellPort {
  start(input: { id: string; command: string; cwd: string; chatId: string }): Promise<ShellJob>;
  poll(job: ShellJob): Promise<ShellJob>;
  readTail(job: ShellJob, maxChars: number): Promise<string>;
  kill(job: ShellJob): Promise<void>;
}

export interface ShellConfig {
  shell: string;
  jobsDir: string;
}
