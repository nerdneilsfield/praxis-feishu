// 飞书 bridge 和 Praxis Daemon 之间的边界。
// 回合是否在进行由 events/watch 决定，这里不保存本地消息队列。
import type { Approval, BotScope, DaemonStatusResult, ImageInput, InboxEntry, Mode, SandboxMode, SessionSummary } from "./rpc-types.js";

export interface FeishuChannel {
  port: FeishuPort;
  start(session: SessionController): Promise<void>;
  stop(): Promise<void>;
}

export type ChannelAdapter = FeishuChannel;

export interface SessionController {
  handleText(text: IncomingText): Promise<void>;
  handleCardAction(action: IncomingCardAction): Promise<CardResponse>;
  startup(): Promise<void>;
  close(): Promise<void>;
}

export interface ChatBinding {
  is_bot?: boolean;
  bot_scope?: BotScope;
  workspace: string;
  session_id: string | null;
}

export type BusyBehavior = "queue" | "steer" | "redirect";

export interface PersistedState {
  botDrafts?: Record<string,string>;
  version: 5;
  /** 已处理的 events/watch cursor。重连时作为 after。 */
  cursor: number;
  /** 飞书 chat_id → 绑定的 workspace 与当前 praxis session_id。 */
  sessions: Record<string, ChatBinding>;
  /** 飞书 chat_id → 额外关注的 session_id 列表（与当前发送目标解耦）。 */
  watched: Record<string, string[]>;
  /** 回复卡是否实时刷新。false 时只在建卡、点“刷新”、切换模式和回合结束时更新。全局。 */
  liveRefresh: boolean;
  /** 会话运行中收到普通消息时的默认行为。 */
  behavior: BusyBehavior;
}

export function emptyState(): PersistedState {
  return { version: 5, cursor: 0, sessions: {}, watched: {}, liveRefresh: true, behavior: "queue" };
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
  writeIntervalMs?: number;
  sendFile?(chatId: string, fileName: string, source: Buffer): Promise<void>;
  sendText(chatId: string, text: string): Promise<void>;
  sendCard(chatId: string, card: FeishuCard): Promise<string>;
  updateCard(messageId: string, card: FeishuCard): Promise<void>;
  sendChatAction?(chatId: string, action: "typing" | "upload_document"): Promise<void>;
  onTurnLifecycle?(event: {
    phase: "started" | "done" | "failed";
    chatId: string;
    sessionId: string;
    turnId: string;
    messageId?: string | null;
    text?: string;
    attachmentSent?: boolean;
  }): Promise<void>;
}

export type ChannelPort = FeishuPort;

export type ReplyStatus = "running" | "done" | "failed";

export type { TurnProgress } from "./rpc-types.js";

export interface ReplyMeta {
  suggestions?: {memory:boolean;forum:boolean;seq:number};
  task?: string;
  sessionId?: string;
  turnId?: string;
  page?: number;
  outlineBefore?: number;
  elapsedMs?: number;
  calls?: number;
  label?: string;
  activity?: string;
  part?: { index: number; total: number };
  continuation?: boolean;
}

export interface CardBuilders {
  reply(
    text: string,
    status: ReplyStatus,
    running?: { sessionId: string; turnId: string; live: boolean },
    reasoning?: string,
    meta?: ReplyMeta,
  ): FeishuCard;
  panel(panel: import("./rpc-types.js").UiPanelInfo): FeishuCard;
  table(title: string, columns: string[], rows: unknown[][]): FeishuCard;
  decision(input: {
    sessionId: string;
    decisionId: string;
    kind: string;
    summary: string;
    paths: string[];
    diff: string;
    questions?: DecisionQuestion[];
  }): FeishuCard;
  settingsDone(text: string, sessionId?: string): FeishuCard;
  decisionDone(title: string, text: string): FeishuCard;
  workspacePicker(input: {
    workspaces: string[];
    current: string | null;
    page?: number;
    prompt?: string;
  }): FeishuCard;
  sessionPicker(input: {
    sessions: SessionSummary[];
    currentSessionId: string | null;
    currentWorkspace: string | null;
    watchedIds?: string[];
    workspaceFilter?: string | null;
    includeArchived?: boolean;
    bots?: boolean;
    page: number;
    pages: number;
    prompt?: string;
  }): FeishuCard;
  sessionSwitched(input: {
    bot?: boolean;
    page?: number;
    includeArchived?: boolean;
    sessionId: string;
    workspace: string;
    name?: string | null;
    title?: string;
    created?: boolean;
    busy?: boolean;
    watched?: boolean;
    worktree?: boolean;
    branch?: string | null;
    backend?: string | null;
    backendProfile?: string | null;
  }): FeishuCard;
  overview(input: {
    page?: number;
    status: DaemonStatusResult;
    sessions: SessionSummary[];
    currentSessionId: string | null;
    watchedIds?: string[];
  }): FeishuCard;
  sessionStatus(input: {
    show: SessionShow;
    workspace: string;
    sessionId: string;
    busy: boolean;
    turnId: string | null;
    watched?: boolean;
    context?: SessionContextInfo;
    usage?: SessionUsageInfo;
    pendingCount?: number;
  }): FeishuCard;
  artifacts(sessionId: string, files: import("./rpc-types.js").ArtifactInfo[], page: number): FeishuCard;
  forkPreview(sessionId: string, turnId: string, boundary: "before" | "after", question: string): FeishuCard;
  forkResult(sessionId: string, seq: number, draft?: import("./rpc-types.js").ForkDraft | null): FeishuCard;
  outline(sessionId: string, rows: { seq: number; turnId: string; text: string }[], before?: number, older?: number): FeishuCard;
  history(input: {
    sessionId: string;
    title?: string | null;
    items: HistoryItem[];
    hasMore: boolean;
    nextBeforeSeq?: number;
  }): FeishuCard;
  queue(input: {
    sessionId: string;
    items: InboxEntry[];
    turnId?: string;
    paused: boolean;
  }): FeishuCard;
  permissions(input: {
    sessionId: string;
    permissions: SessionPermissions;
  }): FeishuCard;
  help(page?: HelpPage, context?: { binding?: ChatBinding; pending: number; connected?: boolean; drafts?: number; watched?: number }): FeishuCard;
  navigationError(message: string): FeishuCard;
  status(input: DaemonStatusResult, show?: SessionShow): FeishuCard;
  /** 模型 / 模式 / effort / 权限 / 排队行为 的选择卡：每个选项一个按钮，当前项为主按钮。 */
  choice(input: {
    sessionId?: string;
    kind: ControlKind;
    title: string;
    current: string | null;
    options: Array<{ label: string; value: string }>;
    pager?: { page: number; pages: number; filter: string };
  }): FeishuCard;
}

export type ControlKind = "model" | "mode" | "effort" | "permissions" | "behavior";

export interface SessionPermissions {
  mode: SandboxMode;
  approval: Approval;
  network?: boolean | null;
  gpu?: boolean | null;
  writable_roots?: string[] | null;
}

export interface HistoryItem {
  seq: number;
  at?: string;
  role: "user" | "assistant" | "tool" | "system";
  sender?: string;
  text: string;
}

export interface SessionContextInfo {
  estimated_tokens?: number | null;
  measured_input_tokens?: number | null;
  auto_compact_at?: number;
  input_budget?: number;
  context_window?: number;
  compacted_through_seq?: number | null;
  folded_through_seq?: number | null;
}

export interface SessionUsageRequest {
  session_id: string;
  turn?: string;
  turn_id?: string;
  seq?: number;
  purpose?: string;
  model?: string;
  input_tokens?: number | null;
  output_tokens?: number | null;
  cached_input_tokens?: number | null;
  cache_creation_tokens?: number | null;
  cost_usd?: number | null;
}

export interface SessionUsageInfo {
  requests?: number | SessionUsageRequest[];
  unpriced_requests?: number;
  input_tokens?: number | null;
  output_tokens?: number | null;
  cached_input_tokens?: number | null;
  cache_creation_tokens?: number | null;
  cost_usd?: number | null;
}

/** `session/show` 里本 bridge 用到的字段。 */
export interface SessionShow {
  backend?: string | null;
  acp_steer?: boolean;
  session_id?: string;
  name?: string | null;
  workspace?: string;
  model: string | null;
  effort: string | null;
  mode: Mode;
  context_window?: number;
  sandbox?: string;
  permissions?: SessionPermissions;
  pending?: number;
  last_seq?: number;
  last_turn?: { turn_id: string; state: string } | null;
  goal?: { text: string; done?: boolean; check?: string | null } | null;
  auto?: { turns_used?: number; budget?: { turns?: number } } | null;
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
  options?: Array<{ label: string; value?: string; description?: string }>;
  fields?: Array<{
    name: string;
    label: string;
    type: "text" | "number" | "select";
    default?: string | number;
    required?: boolean;
    options?: DecisionQuestion["options"];
  }>;
  multi: boolean;
}

export type HelpPage = "home" | "sessions" | "turns" | "settings" | "tools" | "automation" | "knowledge";

export type CardAction =
  | { action: "open_work"; page: "tasks" | "bots" | "templates" | "search" | "memory" | "digest" | "forum"; sessionId?: string; seq?: number }
  | { action: "work_action"; ref: string }
  | { action: "panel_action"; sessionId: string; panelId: string; panelRevision: number; name: string }
  | { action: "open_artifacts"; sessionId: string; page: number }
  | { action: "download_artifact"; sessionId: string; ref: string }
  | { action: "preview_fork"; sessionId: string; turnId: string; boundary: "before" | "after" }
  | { action: "confirm_fork"; sessionId: string; turnId: string; boundary: "before" | "after" }
  | { action: "send_draft"; sessionId: string }
  | { action: "open_jobs"; sessionId: string; page: number }
  | { action: "open_sources"; sessionId: string; beforeSeq?: number }
  | { action: "cite_source"; sessionId: string; ref: string }
  | { action: "web_page"; ref: string; page: number }
  | { action: "web_cite"; ref: string; index?: number }
  | { action: "web_crawl_refresh"; ref: string }
  | { action: "web_archive_more"; ref: string; offset: number }
  | { action: "web_scrape_url"; ref: string; index: number }
  | { action: "handoff_page"; ref: string; page: number }
  | { action: "handoff_copy_text"; ref: string }
  | { action: "handoff_artifact"; ref: string; artifactId: string; offset: number }
  | { action: "handoff_artifact_download"; ref: string; handoffId: string; artifactId: string }
  | { action: "unarchive_session"; ref: string; sessionId: string }
  | { action: "forum_list"; ref: string; page: number; category?: string; status?: string }
  | { action: "forum_show"; ref: string; postId: string }
  | { action: "forum_detail_page"; ref: string; page: number }
  | { action: "job_log"; sessionId: string; jobId: string; page: number }
  | { action: "job_stop"; sessionId: string; jobId: string; page: number }
  | { action: "file_page"; sessionId: string; ref: string; page: number }
  | { action: "cite_file"; sessionId: string; ref: string; startLine: number; endLine: number }
  | { action: "open_help"; page: HelpPage }
  | { action: "open_workspace"; page?: number }
  | { action: "open_control"; kind: ControlKind; sessionId?: string }
  | { action: "decide"; sessionId: string; decisionId: string; accepted: boolean; remember?: boolean }
  | { action: "cancel"; sessionId: string; turnId: string }
  | { action: "reply_page"; sessionId: string; turnId: string; page: number; outlineBefore?: number }
  | { action: "open_outline"; sessionId?: string; beforeSeq?: number }
  | { action: "reply_refresh"; turnId: string; sessionId: string }
  | { action: "reply_live"; sessionId: string; turnId: string; live: boolean }
  | { action: "select_workspace"; workspace: string }
  | { action: "select_agent_profile"; profile: string; workspace: string }
  | { action: "select_session"; sessionId: string; workspace: string; page?: number; includeArchived?: boolean }
  | { action: "toggle_watch"; attention?: boolean; sessionId: string; page?: number; workspace?: string; includeArchived?: boolean; bots?: boolean }
  | { action: "new_session"; workspace: string }
  | { action: "sessions_page"; page: number; workspace?: string; includeArchived?: boolean; bots?: boolean }
  | { action: "open_sessions"; page?: number; current?: boolean; fromReply?: boolean; workspace?: string; includeArchived?: boolean; bots?: boolean }
  | { action: "open_attention"; page?: number }
  | { action: "open_overview"; page?: number }
  | { action: "open_status"; sessionId?: string }
  | { action: "open_history"; sessionId?: string; beforeSeq?: number }
  | { action: "open_queue"; sessionId?: string }
  | { action: "steer_inbox"; sessionId: string; seq: number; turnId: string }
  | { action: "dismiss_inbox"; sessionId: string; seq: number }
  | { action: "clear_queue"; sessionId: string }
  | { action: "toggle_auto_grant"; sessionId: string; field: "network" | "gpu"; value: boolean }
  | { action: "set_control"; sessionId?: string; kind: ControlKind; value: string }
  | { action: "model_page"; sessionId: string; page: number; filter: string };

export class FileDeliveryError extends Error {
  constructor(readonly stage: "upload" | "send", detail: string) {
    super(`附件${stage === "upload" ? "上传" : "发送"}失败${detail}`);
  }
}

export interface IncomingText {
  markdownName?: string;
  replyToTurn?: { sessionId: string; turnId: string };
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

export type CardResponse = { card?: { type: "raw"; data: FeishuCard }; toast: { type: ToastType; content: string } };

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

export interface TelegramBridgeConfig {
  telegramBotToken: string;
  ownerUserId: string;
  topicsChatId?: string;
  apiBase?: string;
  webUrl?: string;
  proxyUrl?: string;
  socketPath?: string;
  remote?: string;
  stateFile: string;
}
