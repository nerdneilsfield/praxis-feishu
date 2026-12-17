// 飞书 bridge 和 Praxis Daemon 之间的边界。
// 回合是否在进行由 events/watch 决定，这里不保存本地消息队列。
import type { DaemonStatusResult, ImageInput, Mode } from "./rpc-types.js";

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

export interface ChatBinding {
  workspace: string;
  session_id: string | null;
}

export interface PersistedState {
  version: 5;
  /** 已处理的 events/watch cursor。重连时作为 after。 */
  cursor: number;
  /** 飞书 chat_id → 绑定的 workspace 与当前 praxis session_id。 */
  sessions: Record<string, ChatBinding>;
  /** 回复卡是否实时刷新。false 时只在建卡、点“刷新”、切换模式和回合结束时更新。全局。 */
  liveRefresh: boolean;
}

export function emptyState(): PersistedState {
  return { version: 5, cursor: 0, sessions: {}, liveRefresh: true };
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
    running?: { sessionId: string; turnId: string; live: boolean; at: number },
    reasoning?: string,
  ): FeishuCard;
  decision(input: {
    sessionId: string;
    decisionId: string;
    kind: string;
    summary: string;
    paths: string[];
    diff: string;
    questions?: DecisionQuestion[];
  }): FeishuCard;
  decisionDone(title: string, text: string): FeishuCard;
  workspacePicker(input: {
    workspaces: string[];
    current: string | null;
    prompt?: string;
  }): FeishuCard;
  workspaceSwitched(workspace: string): FeishuCard;
  help(): FeishuCard;
  status(input: DaemonStatusResult, show?: SessionShow): FeishuCard;
  /** 模型 / 模式 / effort 的选择卡：每个选项一个按钮，当前项为主按钮。 */
  choice(input: {
    kind: ControlKind;
    title: string;
    current: string | null;
    options: Array<{ label: string; value: string }>;
    pager?: { page: number; pages: number; filter: string };
  }): FeishuCard;
}

export type ControlKind = "model" | "mode" | "effort";

/** `session/show` 里本 bridge 用到的字段。 */
export interface SessionShow {
  model: string | null;
  effort: string | null;
  mode: Mode;
}

/** `models/list` 里本 bridge 用到的字段。 */
export interface ModelsListResult {
  current: string | null;
  models: Array<{ key: string; id: string }>;
}

/** 一道 `question` 决定里的题。没有 options 时是多行文本。 */
export interface DecisionQuestion {
  question: string;
  header?: string;
  options?: Array<{ label: string; description?: string }>;
  multi: boolean;
}

export type CardAction =
  | { action: "decide"; sessionId: string; decisionId: string; accepted: boolean }
  | { action: "cancel"; sessionId: string; turnId: string }
  | { action: "reply_refresh"; turnId: string }
  | { action: "reply_live"; live: boolean }
  | { action: "select_workspace"; workspace: string }
  | { action: "set_control"; kind: ControlKind; value: string }
  | { action: "model_page"; page: number; filter: string };

export interface IncomingText {
  messageId: string;
  chatId: string;
  text: string;
  images?: ImageInput[];
}

export interface IncomingCardAction {
  messageId: string;
  chatId: string;
  action: CardAction;
  /** 表单提交的 `form_value`。普通按钮没有这一项。 */
  formValue?: Record<string, unknown>;
}

export type ToastType = "success" | "info" | "error" | "warning" | "loading";

export type CardResponse = { toast: { type: ToastType; content: string } };

export interface BridgeConfig {
  feishuAppId: string;
  feishuAppSecret: string;
  feishuDomain?: string;
  ownerOpenId: string;
  socketPath?: string;
  /** 设置后用 `ssh -T -- HOST` 在远端默认登录 shell 里跑 `praxis daemon proxy`，不用本机 socket。 */
  remote?: string;
  stateFile: string;
}
