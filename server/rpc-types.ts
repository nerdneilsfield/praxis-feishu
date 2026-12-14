/* Generated from `praxis daemon schema` by scripts/generate-rpc-types.ts. Do not edit. */


/**
 * An operation that opens a turn. The writer gives it a turn id.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "TurnOp".
 */
export type TurnOp = ({
message: string
} | {
compact: {

}
} | {
refine: {
global: boolean
}
} | {
distill: {
goal: string
}
})
/**
 * An operation the session writer runs without opening a turn.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "ControlOp".
 */
export type ControlOp = ({
set_model: string
} | {
set_effort: string
} | {
fold: {
through?: (number | null)
}
} | {
unfold: {

}
} | {
pin: number
} | {
unpin: number
} | {
reload: {

}
})
/**
 * Execution state of a session.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "SessionRunState".
 */
export type SessionRunState = ("running" | "idle")
/**
 * Project trust state.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "TrustStatusKind".
 */
export type TrustStatusKind = ("trusted" | "untrusted" | "unset")
/**
 * Status of `workspace/diff`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "WorkspaceDiffStatus".
 */
export type WorkspaceDiffStatus = ("changes" | "clean" | "empty_repository")
/**
 * Notification payload sent under `session/notification`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "SessionNotification".
 */
export type SessionNotification = ({
type: "event"
seq: number
cursor: number
turn_id: string
kind: string
payload: unknown
} | {
type: "delta"
turn_id?: (string | null)
delta: string
} | {
type: "state"
caught_up: boolean
busy: boolean
turn_id?: (string | null)
model?: (string | null)
effort?: (string | null)
})
/**
 * Notification payload sent under `events/notification`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "WatchNotification".
 */
export type WatchNotification = ({
type: "event"
session_id: string
workspace: string
seq: number
cursor: number
turn_id: string
kind: string
payload: unknown
} | {
type: "state"
caught_up: boolean
})
/**
 * Application error codes carried in JSON-RPC `-32000` error `data.code`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "RpcErrorCode".
 */
export type RpcErrorCode = ("not_found" | "busy" | "already_resolved" | "denied" | "limit" | "invalid" | "failed")

export interface RpcDocument {

}
/**
 * Parameters for `initialize`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "InitializeParams".
 */
export interface InitializeParams {
client: ClientInfo
build?: (string | null)
}
/**
 * Identifying information sent by the client in `initialize`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "ClientInfo".
 */
export interface ClientInfo {
name: string
version: string
}
/**
 * Result for `initialize`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "InitializeResult".
 */
export interface InitializeResult {
protocol: number
version: string
build: string
build_match: boolean
pid: number
}
/**
 * Result for `daemon/status`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "DaemonStatusResult".
 */
export interface DaemonStatusResult {
pid: number
version: string
build: string
build_match: boolean
sessions: ActiveSessionInfo[]
}
/**
 * An active or subscribed session entry reported by `daemon/status`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "ActiveSessionInfo".
 */
export interface ActiveSessionInfo {
session_id: string
busy: boolean
turn_id?: (string | null)
subscribers: number
parent?: (string | null)
name?: (string | null)
}
/**
 * Empty result object for `daemon/stop`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "DaemonStopResult".
 */
export interface DaemonStopResult {

}
/**
 * Parameters for `turn/start`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "TurnStartParams".
 */
export interface TurnStartParams {
workspace: string
turn: TurnOp
session_id?: (string | null)
model?: (string | null)
effort?: (string | null)
base_url?: (string | null)
config?: (string | null)
origin?: (Origin | null)
client_msg_id?: (string | null)
}
/**
 * Origin of a request from an external bridge or timeout.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "Origin".
 */
export interface Origin {
channel: string
user: string
}
/**
 * Result for `turn/start`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "TurnStartResult".
 */
export interface TurnStartResult {
session_id: string
turn_id: string
created: boolean
model?: (string | null)
effort?: (string | null)
duplicate?: (boolean | null)
}
/**
 * Parameters for `turn/cancel`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "TurnCancelParams".
 */
export interface TurnCancelParams {
session_id: string
turn_id?: (string | null)
origin?: (Origin | null)
}
/**
 * Result for `turn/cancel`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "TurnCancelResult".
 */
export interface TurnCancelResult {
turn_id: string
}
/**
 * Parameters for `inbox/queue`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "InboxQueueParams".
 */
export interface InboxQueueParams {
session_id: string
text: string
replaces?: (number | null)
workspace?: (string | null)
model?: (string | null)
base_url?: (string | null)
config?: (string | null)
origin?: (Origin | null)
client_msg_id?: (string | null)
}
/**
 * Result for `inbox/queue`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "InboxQueueResult".
 */
export interface InboxQueueResult {
seq: number
turn_id?: (string | null)
replaces?: (number | null)
duplicate?: (boolean | null)
}
/**
 * Parameters for `inbox/steer`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "InboxSteerParams".
 */
export interface InboxSteerParams {
session_id: string
text: string
turn_id?: (string | null)
replaces?: (number | null)
origin?: (Origin | null)
client_msg_id?: (string | null)
}
/**
 * Result for `inbox/steer`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "InboxSteerResult".
 */
export interface InboxSteerResult {
seq: number
turn_id: string
retained: boolean
replaces?: (number | null)
duplicate?: (boolean | null)
}
/**
 * Parameters for `inbox/redirect`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "InboxRedirectParams".
 */
export interface InboxRedirectParams {
session_id: string
text: string
turn_id?: (string | null)
origin?: (Origin | null)
client_msg_id?: (string | null)
}
/**
 * Result for `inbox/redirect`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "InboxRedirectResult".
 */
export interface InboxRedirectResult {
seq: number
turn_id: string
duplicate?: (boolean | null)
}
/**
 * Parameters for `inbox/dismiss`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "InboxDismissParams".
 */
export interface InboxDismissParams {
session_id: string
seq: number
workspace?: (string | null)
origin?: (Origin | null)
}
/**
 * Result for `inbox/dismiss`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "InboxDismissResult".
 */
export interface InboxDismissResult {
seq: number
}
/**
 * Parameters for `control/apply`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "ControlApplyParams".
 */
export interface ControlApplyParams {
session_id: string
control: ControlOp
workspace?: (string | null)
base_url?: (string | null)
config?: (string | null)
origin?: (Origin | null)
}
/**
 * Result for `control/apply`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "ControlApplyResult".
 */
export interface ControlApplyResult {
report: string
}
/**
 * Parameters for `decision/answer`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "DecisionAnswerParams".
 */
export interface DecisionAnswerParams {
session_id: string
decision_id: string
accepted: boolean
origin?: (Origin | null)
}
/**
 * Result for `decision/answer`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "DecisionAnswerResult".
 */
export interface DecisionAnswerResult {
resolved: boolean
}
/**
 * Parameters for `session/create`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "SessionCreateParams".
 */
export interface SessionCreateParams {
workspace: string
model?: (string | null)
effort?: (string | null)
base_url?: (string | null)
config?: (string | null)
origin?: (Origin | null)
}
/**
 * Result for `session/create`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "SessionCreateResult".
 */
export interface SessionCreateResult {
session_id: string
model?: (string | null)
effort?: (string | null)
}
/**
 * Parameters for session-scoped queries and actions.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "SessionIdParams".
 */
export interface SessionIdParams {
session_id: string
workspace?: (string | null)
config?: (string | null)
origin?: (Origin | null)
}
/**
 * Result for `session/revert`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "SessionRevertResult".
 */
export interface SessionRevertResult {
text: string
}
/**
 * Result for `session/fork`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "SessionForkResult".
 */
export interface SessionForkResult {
session_id: string
}
/**
 * Parameters for `sessions/list`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "SessionsListParams".
 */
export interface SessionsListParams {
workspace?: (string | null)
all?: (boolean | null)
origin?: (Origin | null)
}
/**
 * Result for `sessions/list`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "SessionsListResult".
 */
export interface SessionsListResult {
sessions: SessionSummary[]
}
/**
 * Summary row for a session in `sessions/list`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "SessionSummary".
 */
export interface SessionSummary {
session_id: string
workspace: string
last_seq: number
state: SessionRunState
turn_id?: (string | null)
pending: number
parent?: (string | null)
name?: (string | null)
group?: (string | null)
title: string
failed: boolean
children: number
waiting: boolean
}
/**
 * Result for `session/reply`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "SessionReplyResult".
 */
export interface SessionReplyResult {
session_id: string
text: string
}
/**
 * Result for `session/pending`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "SessionPendingResult".
 */
export interface SessionPendingResult {
session_id: string
pending: InboxEntry[]
}
/**
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "InboxEntry".
 */
export interface InboxEntry {
seq: number
kind: string
text: string
target_turn?: (string | null)
}
/**
 * Parameters for `session/history`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "SessionHistoryParams".
 */
export interface SessionHistoryParams {
session_id: string
after: number
limit?: (number | null)
origin?: (Origin | null)
}
/**
 * Result for `session/history`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "SessionHistoryResult".
 */
export interface SessionHistoryResult {
events: SessionEvent[]
}
/**
 * One committed event returned by `session/history`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "SessionEvent".
 */
export interface SessionEvent {
seq: number
cursor: number
turn_id: string
kind: string
payload: unknown
}
/**
 * Parameters for `models/list`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "ModelsListParams".
 */
export interface ModelsListParams {
refresh?: (boolean | null)
workspace?: (string | null)
config?: (string | null)
origin?: (Origin | null)
}
/**
 * Parameters for `workspace/trust`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "WorkspaceTrustParams".
 */
export interface WorkspaceTrustParams {
workspace: string
set?: (boolean | null)
origin?: (Origin | null)
}
/**
 * Result for `workspace/trust`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "WorkspaceTrustResult".
 */
export interface WorkspaceTrustResult {
trust: TrustStatusKind
}
/**
 * Parameters for `workspace/diff`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "WorkspaceDiffParams".
 */
export interface WorkspaceDiffParams {
workspace: string
origin?: (Origin | null)
}
/**
 * Result for `workspace/diff`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "WorkspaceDiffResult".
 */
export interface WorkspaceDiffResult {
diff: string
status: WorkspaceDiffStatus
}
/**
 * Parameters for `workspace/complete`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "WorkspaceCompleteParams".
 */
export interface WorkspaceCompleteParams {
workspace: string
prefix: string
origin?: (Origin | null)
}
/**
 * Result for `workspace/complete`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "WorkspaceCompleteResult".
 */
export interface WorkspaceCompleteResult {
entries: string[]
}
/**
 * Parameters for `config/show`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "ConfigShowParams".
 */
export interface ConfigShowParams {
workspace?: (string | null)
config?: (string | null)
sources?: (boolean | null)
origin?: (Origin | null)
}
/**
 * Parameters for `skills/list` and `mcp/list`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "WorkspaceConfigParams".
 */
export interface WorkspaceConfigParams {
workspace?: (string | null)
config?: (string | null)
origin?: (Origin | null)
}
/**
 * Parameters for `doctor/run`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "DoctorRunParams".
 */
export interface DoctorRunParams {
workspace?: (string | null)
config?: (string | null)
session_id?: (string | null)
origin?: (Origin | null)
}
/**
 * Parameters for `auth/status`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "AuthStatusParams".
 */
export interface AuthStatusParams {
config?: (string | null)
origin?: (Origin | null)
}
/**
 * Result for `auth/status`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "AuthStatusResult".
 */
export interface AuthStatusResult {
providers: AuthProviderStatus[]
}
/**
 * One provider entry returned by `auth/status`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "AuthProviderStatus".
 */
export interface AuthProviderStatus {
id: string
label: string
logged_in: boolean
account_id?: (string | null)
}
/**
 * Parameters for `session/subscribe`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "SessionSubscribeParams".
 */
export interface SessionSubscribeParams {
session_id: string
after: number
origin?: (Origin | null)
}
/**
 * Parameters for `events/watch`.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "EventsWatchParams".
 */
export interface EventsWatchParams {
after?: (number | null)
workspace?: (string | null)
origin?: (Origin | null)
}
/**
 * Structured error `data` payload for `-32000` business errors.
 * 
 * This interface was referenced by `RpcDocument`'s JSON-Schema
 * via the `definition` "RpcErrorData".
 */
export interface RpcErrorData {
code: RpcErrorCode
}
