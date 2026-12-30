<p align="center">
  <img src="docs/assets/praxis-feishu-banner.jpg" alt="praxis-feishu — Multi-channel Bridge for Praxis · Feishu & Telegram" width="100%" />
</p>

# praxis-feishu

A multi-channel bridge (`praxis-feishu` and `praxis-telegram`) driving a Praxis daemon from a private Feishu/Lark chat or Telegram chat (with optional supergroup Forum Topics mode). Each process speaks JSON-RPC 2.0 to the daemon and does not poll, queue messages locally, or decide when a turn ended.

Standalone Bun AOT binaries (zero Node.js runtime required; Bun for development). License: [MIT](LICENSE).

中文说明见 [docs/zh-CN/README.md](docs/zh-CN/README.md).

## Install

### Option A: Homebrew (macOS & Linux, zero Node.js required)

```bash
brew tap nerdneilsfield/apps
brew install --cask nerdneilsfield/apps/praxis-bridge
```

Installs `praxis-bridge`, `praxis-feishu`, and `praxis-telegram` together.

### Option B: Direct GitHub Release archive

Download `praxis-bridge-<version>-<target>.tar.gz` (`linux-x86_64`, `linux-aarch64`, `macos-aarch64`) and `SHA256SUMS` from [GitHub Releases](https://github.com/nerdneilsfield/praxis-feishu/releases), verify the checksum, and extract `praxis-bridge` plus the `praxis-feishu` and `praxis-telegram` wrapper scripts:

```bash
sha256sum -c SHA256SUMS --ignore-missing   # or: shasum -a 256 -c SHA256SUMS --ignore-missing
tar -xzf praxis-bridge-<version>-<target>.tar.gz --strip-components=1 -C "$HOME/.local/bin" \
  "praxis-bridge-<version>/praxis-bridge" \
  "praxis-bridge-<version>/praxis-feishu" \
  "praxis-bridge-<version>/praxis-telegram"
```

## Daemon protocol and upgrades

Both Feishu and Telegram require **Praxis RPC v2**. Run `praxis daemon schema` on the daemon host and check that the top-level `protocol` is `2`. Bridge 0.7.7 accepts only v1. Praxis package versions and RPC versions are independent.

For `/overnight` and `interval=`, upgrade the daemon to [Praxis 0.8.6](https://github.com/nerdneilsfield/praxis/releases/tag/v0.8.6) before the bridge. `/auto` and `/overnight` require the `control` permission. The time budget includes the wait between automatic turns.

Back up the bridge state file before upgrading. Version 5 keeps its chat bindings and event cursor. If you use a state file from 0.3.1 or earlier, move it to a backup location and start with a fresh path. Keep the daemon's session database intact.

Local and SSH connections check the protocol during initialization. If the versions differ, check the paths of the running daemon and bridge. The client closes the connection on mismatch. Both `events/watch` and `session/subscribe` use the configured channel and user identity.

## Daemon configuration

`[[bridge]]` and `[[remote]]` are read from the daemon's own configuration (`--config`, `PRAXIS_CONFIG`, or the default path). The daemon reads them once at start. Restart it after a change.

```toml
[[bridge]]
name = "feishu"
command = "praxis-feishu"
args = ["--env-file", "<path to the env file>"]

[[remote]]
channel = "feishu"
user = "<owner open_id>"
allow = ["read", "message", "control", "decide"]
```

For Telegram (`praxis-telegram`), configure `channel = "telegram"` and the numeric Telegram user ID:

```toml
[[bridge]]
name = "telegram"
command = "praxis-telegram"
args = ["--env-file", "<path to the telegram env file>"]

[[remote]]
channel = "telegram"
user = "<numeric telegram user id>"
allow = ["read", "message", "control", "decide"]
```

`command` must be on the daemon's `PATH`, or be an absolute path. Praxis 0.4.5+ starts this process with itself, restarts unexpected exits with 2s–60s exponential backoff, stops it with SIGTERM, and appends logs to `state/bridge-feishu.log`. You can also start `praxis-feishu` yourself; the chat behavior is the same.

`channel` is `feishu` because every request from this process uses that origin channel. `user` is the same open_id as `PRAXIS_FEISHU_OWNER_OPEN_ID`. The bot can use all trusted projects on this machine whose directory exists: from each project directory, run `praxis trust allow`. Switch projects in chat with `/workspace`. A request that carries `origin` cannot change trust.

`allow` is what that origin may call:

| Permission | What this bridge uses it for |
| --- | --- |
| `read` | `events/watch`, `session/subscribe`, `workspace/list`, `workspace/diff`, `sessions/list`, `agents/profiles`, `daemon/status`, `session/show`, `session/history`, `session/historyPage`, `session/context`, `session/usage`, `session/pending`, `session/handoffRead`, `models/list`, `web/search`, `web/fetch`, `web/scrape`, `web/map`, `web/crawl` (status by `job_id`) |
| `message` | a message turn, `session/create`, `session/fork`, `session/name`, `session/btw`, `session/handoff` (also requires `read`), `inbox/queue`, `inbox/steer`, `inbox/redirect`, `inbox/dismiss` (`/drop`, `/queue clear`), `turn/cancel`, `web/crawl` (start by `url`) |
| `control` | `/agent <profile>` (ACP `session/create`), `/advisor` (`control/apply`), `/refine [global]`, `/compact`, `/revert`, `/model`, `/mode`, `/effort`, `/permissions`, `/goal`, `/auto`, `/overnight`, `/fold`, `/unfold`, `/reload` |
| `decide` | `decision/answer` |

## Environment

Required:

| Variable | Meaning |
| --- | --- |
| `PRAXIS_FEISHU_APP_ID` | Feishu or Lark app id |
| `PRAXIS_FEISHU_APP_SECRET` | App secret |
| `PRAXIS_FEISHU_OWNER_OPEN_ID` | The one `ou_…` open_id this bot answers |

Connection variables are optional. If `PRAXIS_FEISHU_REMOTE` is set, it is used and the socket variables are ignored. With none set, the bridge uses Praxis's default socket `~/.local/state/praxis/daemon.sock`.

| Variable | Connection |
| --- | --- |
| `PRAXIS_FEISHU_STATE_DIR` | Unix socket `<dir>/daemon.sock`. NDJSON, one JSON-RPC message per line. The first call is `initialize`. |
| `PRAXIS_FEISHU_SOCKET` | Socket path. Overrides `PRAXIS_FEISHU_STATE_DIR`. Same NDJSON protocol. |
| `PRAXIS_FEISHU_REMOTE` | `ssh -T -- <host>` loading POSIX env files (`~/.local/bin/env`, `~/.cargo/env`) and running `praxis daemon proxy` via the remote login shell (with interactive fallback for bash/zsh). The same NDJSON protocol is the child's stdin and stdout. |

Optional: `PRAXIS_FEISHU_DOMAIN` (`lark`, or a full URL; omitted means Feishu) and `PRAXIS_FEISHU_STATE_FILE` (default `~/.praxis-feishu/state.json`). The daemon uses the model from its own config. This process does not send `base_url` or `config`.

`praxis-feishu --help` prints this list. `--env-file <path>` reads `KEY=value` lines before start.

Enable the bot and subscribe over the long connection to the message event `im.message.receive_v1` and the card callback `card.action.trigger`. Publish the app changes. Without the callback, messages work but clicks do not reach the bridge. This process opens that connection, so the machine does not need a public address. It accepts only a private chat from `PRAXIS_FEISHU_OWNER_OPEN_ID`.

### Telegram (`praxis-telegram`)

`praxis-telegram` runs via grammY long polling (with `@grammyjs/auto-retry`).

Required:

| Variable | Meaning |
| --- | --- |
| `PRAXIS_TELEGRAM_BOT_TOKEN` | Telegram Bot API token from `@BotFather` |
| `PRAXIS_TELEGRAM_OWNER_ID` | Numeric Telegram user ID (`123456789`) of the one owner the bot serves |

Optional:

| Variable | Meaning |
| --- | --- |
| `PRAXIS_TELEGRAM_TOPICS_CHAT_ID` | Numeric supergroup ID (`-100…`) enabling Forum Topics (`1 Topic = 1 Session`) mode for the owner |
| `PRAXIS_TELEGRAM_WEB_URL` | Optional phone-accessible workbench URL for Telegram menus. Use a public link without secrets or login credentials. |
| `PRAXIS_TELEGRAM_API_BASE` | Custom Telegram Bot API root URL (default `https://api.telegram.org`) |
| `PRAXIS_TELEGRAM_PROXY` | HTTP(S) or SOCKS proxy URL (falls back to `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`) |
| `PRAXIS_TELEGRAM_STATE_DIR` / `PRAXIS_TELEGRAM_SOCKET` / `PRAXIS_TELEGRAM_REMOTE` | Same daemon connection rules as `PRAXIS_FEISHU_*` |
| `PRAXIS_TELEGRAM_STATE_FILE` | State file path (default `~/.praxis-telegram/state.json`) |

Override either URL at launch. The API root can include a reverse proxy prefix. Leave off the token, query and fragment. Polling, messages and file downloads use this same root. If Telegram rejects the optional workbench button, the other menu buttons remain available.

```sh
praxis-bridge telegram --env-file ./telegram.env \
  --api-base https://proxy.example.org/tg \
  --web-url https://desk.example.org/
```

`praxis-telegram --help` prints the full option list.

Telegram-native UX features:
- **Readable Mobile HTML & Streaming**: converts Markdown, tables (monospace `<pre>`), and `reasoning` (`<blockquote expandable>`) to Telegram HTML with a streaming tail window (`~3300` chars) and tag-balanced 4096-character truncation; throttles live card edits to 1.5s.
- **Native Feedback**: sends `typing` chat actions while a turn runs, registers the `/` command menu (`setMyCommands`) and strips `@bot` suffixes, and applies best-effort message reactions (`👀` accepted, `⚡` reply-steer, `✅` done, `❌` failed).
- **Reply-to-Message Interactions**: Replying to a running card without a leading `/` steers that card’s original turn even after you switch chats. Replying to a decision/question/form card submits `decision/answer` directly (single-choice questions also render one-tap inline option buttons).
- **Long Reply Attachments**: automatically sends `reply-<turn>.md` as a document when a completed turn exceeds 3500 characters.
- **Topics Mode (`1 Topic = 1 Session`)**: when `PRAXIS_TELEGRAM_TOPICS_CHAT_ID` is set, each Forum Topic (`chatId#threadId`) binds independently to its own Praxis session.

## Shared tasks and knowledge

Open `/help` for the workspace home. The current binding and pending decisions appear first. Choose a section to see related controls and expand its command reference when needed.

These controls require a daemon with `tasks/list`, `tasks/change` and `bot/templates` in `praxis daemon schema`. RPC v2 alone does not imply those methods exist.

- Open `/tasks` to create tasks and subtasks, claim work as the owner, assign a Bot or Chat, set dates, and record completion. **派发执行** sends a separate queue message to the assignee. Use Web for the Kanban board and Gantt view.
- Under **任务与 Bot → 模板库**, preview one of 26 templates, choose a scope and select reference chats. Choose a draft, an immediate run, or a scheduled run. The weekday and weekly options use the daemon clock. **自定义规则** accepts advanced schedules.
- Open **Bot 工作台** to manage existing Bots and resume drafts. **工作动态** shows results, failures and upcoming runs. Handing off a result appends it to a per-chat Bot draft without changing the active chat.
- Open `/history` and choose **跨会话检索**. Try `kind:output contains:timeout since:7d`, then open a hit and follow its related events. `/search` still searches the web. The **记忆库** card under `/help` → **搜索与记忆** supports lookup, editing, deletion and source inspection. End-of-turn suggestions open a preview or forum draft.

In Telegram, reply to the form message with one field per line. Use `-` or `默认` to keep a default and `~` to clear an optional value. Reply `#2=new text` to change only field 2. Paths starting with `/` and multiline text in the last field are supported. After a restart, reopen cards from the menu. Drafts survive in the Bridge state file.

`read` includes shared tasks and global memory. Changes to tasks, Bots, memory and schedules require `control`. Sending work requires `message`. Project and Bot directories must be trusted on the host.

## Use Praxis Bots from Feishu or Telegram

A Praxis Bot keeps its instructions and conversation on the daemon. You choose its scope when you create it. The Feishu or Telegram bot delivers messages to the Praxis Bot you select for that chat.

On the daemon host, run `praxis bots`. Enter `w` for the current registered workspace or `n` for a global Bot. Enter a name and instructions, then type `.` on a line of its own. In Web or Desktop, open **Bots** and choose the scope when creating the Bot. Existing Bots remain global.

**Workspace Bots** run in the selected directory. They can edit files there and coordinate chats in that exact workspace. They use the project's existing trust settings. In Feishu or Telegram, send `/workspace`, select the directory, then send `/bots`. The picker shows Bots in that workspace and authorized global Bots. While a workspace Bot is selected, `/new` creates a regular chat in its directory. Revoking project trust affects the project's chats and Bots together.

### Shared workspace for global Bots

Global Bots on one daemon share files in `<state_dir>/bots/shared` and keep separate conversations. Run `praxis trust all on` on the host to trust existing and future projects by default, including this shared directory. Use `praxis trust all off` to turn it off. Explicit project decisions take precedence. To trust only the shared directory, follow these steps.

**Check who has access first.** Directory trust applies to all authorized remote channels. A global Bot can read session history and delegate work across projects on the same daemon. Grant access only if those users may manage the affected projects. Listing Bots requires `read`, sending tasks also requires `message`, and archiving or restoring requires `control`.

1. Run `praxis sessions --all --json` on that host. Find the Bot by name, verify that `bot_scope` is `global`, and copy its full `workspace` path. All new global Bots on this host share that path.
2. Replace the example path below. Use the same configuration and state directory as the daemon.

   ```bash
   BOT_DIR='/absolute/path/to/state/bots/shared'
   praxis --workspace "$BOT_DIR" trust allow
   praxis --workspace "$BOT_DIR" trust status
   ```

3. Once the status reads `trusted`, send `/bots` and select **切换到** next to the Bot. Your next message goes to that Bot. Use **关注** to keep receiving updates after switching sessions.
4. Use `/sessions` to return to a project chat. Before creating a new chat or launching an external agent, select a project with `/workspace`. The workspace picker excludes the shared global Bot directory.

If the list is empty, try `/bots archived` and check the host, directory trust and channel's `read` permission. To revoke access, run `praxis --workspace "$BOT_DIR" trust deny` on the host. Archiving a Bot leaves directory trust in place.

## Chat

In a Feishu owner DM, send a nonempty UTF-8 `.md` or `.markdown` file up to 256 KiB. The bridge passes its name and contents to the bound chat as reference material and skips command parsing. Busy chats follow the existing inbox policy.

For replies longer than six parts, Feishu delivers five cards and a full Markdown attachment. If the file fails, use `/outline`. Look for `feishu.file.failed` in the bridge log. Check `im:resource` and file size for `stage=upload`, or bot messaging permissions and chat access for `stage=send`. Share only the stage, `apiCode`, `httpStatus` and `requestId` when reporting a failure.

Send `/workspace` and pick a project to open its chats. After choosing a chat, tap **当前工作区会话** to return to that page, or **切换会话** on a reply to open a separate list. Browsing, refreshing and watching keep the current message target. Select another chat to change it.

Chats and Bots are sorted by the latest nonempty assistant reply. Until the first reply, the latest user message supplies the time. Empty chats appear last. This ordering requires a daemon that returns `last_activity_at` in `sessions/list`.

Plain text or images start a turn when the chat is idle, and call `inbox/queue` when a turn is open. An image message, or a post with images, downloads the image resources from Feishu and sends them as `images` with the message; an image with no other text is sent with `请看这张图片。` because Praxis rejects an empty message.

When an unbound chat sends plain text, a picker opens if any project chats exist; otherwise one trusted workspace is bound directly, multiple trusted workspaces return the picker card without sending the message to the daemon, and zero trusted workspaces reply that `praxis trust allow` is needed first.

Unrecognized slash commands (single `/`) are rejected with a hint rather than sent to the model; start a message with `//` to send literal text beginning with `/`.

| Command | What it does |
| --- | --- |
| `/overview` | Shows the daemon overview card (process health, active/waiting/idle sessions with quick switch buttons). |
| `/bots [archived]` | Switch to or watch an authorized global Bot or a Bot in the selected workspace. `archived` includes archived Bots. |
| `/archive` / `/unarchive [id]` | Archive the current session or Bot, or restore it by ID. Without an ID, restore the last one archived in this chat. |
| `/sessions [filter] [archived]` | Lists chats in the current workspace, or all trusted workspaces when no project is selected. Use a workspace name or path to filter, `--all` to see all projects, and `archived` to include archived chats. |
| `/new [--worktree\|-w]` | Creates and binds a new session in the current workspace (or asks to pick a workspace). Pass `--worktree` or `-w` to isolate it in a dedicated git worktree. |
| `/agent [profile]` | Lists configured external ACP agent profiles (OpenCode, Pi, Codex, Claude, Cursor, Kilo) via `agents/profiles` as one-click buttons, or launches and binds the specified profile directly (`control` required). |
| `/advisor [question]` | Generates a `prompt` handoff from the current session, creates a new watched session in read-only `plan` mode (`SetMode(plan)` + `SetPermissions(read-only)`), and starts an advisor turn with the handoff plus optional question. |
| `/fork [prompt]` | Forks the current session (optionally sending `prompt` as the first turn) and switches the chat to it. |
| `/watch [session_id]` / `/unwatch [session_id]` | Watches or unwatches a session so its live reply cards, tool/retry/quota activity, and pending approval cards still arrive after switching chats. |
| `/workspace` | Opens the trusted workspace list. Selecting the same workspace keeps the active chat. Choosing another workspace clears the previous chat selection. |
| `/model [text]` | Lists the models from `models/list` (10 per page, bound to the current session). Sets an exact key/id directly or filters case-insensitively. |
| `/mode [build\|plan]` | Shows buttons or sets the session mode. |
| `/effort [none\|minimal\|low\|medium\|high\|xhigh\|max]` | Shows buttons or sets the reasoning effort. |
| `/permissions [preset] [--network\|--no-network] [--gpu\|--no-gpu] [--writable <dir>]` | Opens the interactive permissions card (presets plus network/GPU toggles, bound to the current session) or applies options directly. Choose `auto` (the new default), `low`, `read-only` or `full-access`. In low permissions mode, allow an escalation once or remember the exact command in this session. |
| `/behavior [queue\|steer\|redirect]` | Chooses how plain messages are delivered while the bound session is busy. |
| `/outline` | Browse completed replies newest first. Select a reply to read it and return to the same page. |
| `/sources` | Pages persisted web search results and citations from `session/webSearches`. Filters to `http://`/`https://` URLs and attaches immutable random citation refs bound to the original session and workspace (stale or cross-session clicks are rejected). |
| `/handoff [--file path]... [--through-seq N] [--before N] [--after N] [--format prompt\|bundle] [note]` / `/handoff show <id>` | Creates (`read` + `message`) or reads (`read`) a distilled cross-agent handoff prompt + optional file snapshots via `session/handoff` / `session/handoffRead`. Paginates long prompts, offers one-click plain-text copy and `artifacts/read` attachment paging, binds refs strictly to the original chat/workspace/session, and never auto-sends to an unknown agent. |
| `/search <query> [--backend auto\|mcp\|crw\|firecrawl\|praxis] [--limit N]` | Searches the web via `web/search` with paginated results, safe `http://`/`https://` URL filtering, one-click scrape (`web_scrape_url`), and session-bound citations (`web_cite`). |
| `/fetch <url> [--raw]` | Fetches a page via `web/fetch` with paginated text, full archive reading via `artifacts/read` when truncated (`output_id`), and citations. |
| `/scrape <url> [--backend auto\|local\|mcp\|crw\|firecrawl] [--full] [--max-length N]` | Scrapes metadata, markdown, and safe links via `web/scrape` (no silent fallback on HTTP/MCP errors) with archive pagination and citations. |
| `/map <url> [--search text] [--limit N] [--include path] [--exclude path] [--backend ...]` | Discovers same-origin URLs via `web/map` with pagination, one-click scrape, and citations. |
| `/crawl <url\|job_id> [--limit N] [--max-depth N] [--include path] [--exclude path] [--backend crw\|firecrawl\|mcp]` | Starts a crawl job via `web/crawl` (requires `message` permission) or polls `job_id` status (allowed with `read`, also accepts `/crawl status <job_id>`). Refresh updates the card asynchronously and invalidates the old ref. |
| `/history [more]` | Pages recent conversation and execution excerpts from `session/historyPage`. |
| `/queue [clear]` / `/drop <#seq>` | List queued items, clear removable items or drop one by sequence number. Retained agent reports are listed separately from the pending count. Clearing skips scheduled and cross-session messages. |
| `/steer #12` / `/queue #12` / `/redirect #12` | Use the sequence number from `/queue` to add a message to the current turn, queue it, or interrupt the current turn and run it next. An idle, unpaused queue starts immediately. Eligible local agent messages keep their original sender and text. |
| `/goal [text\|clear]` | Inspects, sets, or clears the active session goal. |
| `/auto [off \| unlimited \| turns=N \| time=1h \| interval=10m \| cost=5] [goal]` | Starts, updates, or stops Auto mode (supports `unlimited`, `0`/`none` to clear a limit, and inline goal text). |
| `/overnight time=8h interval=10m [goal]` | Continues across Todo batches. Both commands accept `interval` as the minimum time between automatic turn starts. A busy turn finishes first. Missed intervals produce one continuation. Use `/auto interval=0` to clear the interval or `/overnight off` to stop. |
| `/compact` / `/fold` / `/unfold` / `/reload` / `/diff` / `/name <name>` | Runs context compaction, tool output folding, workspace reload, `workspace/diff`, or session naming. |
| `/logs [N]` | Shows how to run `praxis logs --lines N` on the host. The daemon denies remote log access. |
| `/revert` | Reverts the last file-changing turn via `session/revert` (with approval card when confirmation is required). |
| `/btw <question>` | Sends an ephemeral side question via `session/btw` on the bound session without queuing behind or interrupting an active turn. |
| `/verify [focus]` | Runs a read-only verification prompt via `session/btw` to check file paths, line numbers, symbols, and factual claims from the latest assistant reply. |
| `/attention` | Lists non-archived sessions needing owner attention (pending decisions, blocked goals, or failed state) with one-click switch and watch buttons. |
| `/trace` | Totals include the session and its children. Recent turns cover only the selected session. Missing usage is shown as `—`. |
| `/status` | Shows active session status, permissions, context budget, cumulative token/cost usage, goal/auto state, or daemon status when unbound. |
| `/steer <text>` | Calls `inbox/steer`; does not start a turn when the daemon retains the message. |
| `/redirect <text>` | Calls `inbox/redirect`; refused here when this chat has no open turn. |
| `/cancel` | Calls `turn/cancel`. |
| `/refine [global]` | Asks the daemon to tidy project (or global, with `global`/`--global`) memory and posts a confirm card before a write. |
| `/help` | Opens a two-column menu with grouped command help and shortcuts to sessions, workspaces, status, history, queue and settings. Use 返回帮助 to go back. |

`/model`, `/mode` and `/effort` need a bound session and the `control` permission; a daemon error such as `denied` is sent back as text.

`client_msg_id` is the Feishu `message_id`. `origin` is `{"channel":"feishu","user":"<owner open_id>"}`. The first decision answer wins. A later click updates the card.

Reply cards are keyed by `(sessionId, turnId)` and show session label plus live execution, retry, quota, and approval activity. Updates run at most once a second while deltas arrive, then once more when the turn ends, with text only if the final card write fails. Navigation returns the replacement card in the callback within 2.5 seconds. Slower actions first show a loading toast and then update the original message by ID.

Live cards show the current step, tool count, elapsed time since the turn started and latest output. A 15-second timer refreshes idle cards without polling the daemon. Long final answers have page buttons tied to the original session and turn.

A running reply card has 刷新 (Refresh), a toggle between live and manual refresh, and Cancel. In manual mode the card is written only when the turn starts, when you press Refresh or the toggle, and when the turn ends; text that arrives in between is kept and shown on the next refresh. The mode applies to every reply card and later turns, and is saved in the state file. Pressing Refresh on a card whose turn has ended answers that the card already shows the final content.

Use a daemon that supports `session/subscribe` with `snapshot_only: true` and `session/historyPage`. On startup or reconnect, the bridge checks `sessions/list` and restores active turns from progress snapshots without replaying history. A retry with `rollback: true` discards uncommitted text and reasoning. Reply pagination reads only the original turn. The bridge still uses `session/history` to recover unresolved approvals.

The state file stores version 5: the watch cursor, `chat_id` to `{ workspace, session_id }` bindings, `watched` session lists, `liveRefresh`, optional `botDrafts`, and busy delivery `behavior`. An older file is refused and is not migrated.

## Development

`server/rpc-types.ts` is generated from the daemon's JSON Schema. After upgrading Praxis, regenerate it with the new binary:

```bash
PRAXIS=/path/to/praxis bun run generate:types
```

The script runs `praxis daemon schema` (the `praxis` on `PATH` when `PRAXIS` is unset). Do not edit the generated file by hand.

### What the bridge tests cover

Run `PRAXIS_BIN=/absolute/path/to/praxis bun test` with a local daemon binary. Check that the six tests in `test/daemon-bridge.test.ts` ran. Bun skips that suite when the binary is missing.

| Area | Checks | Tests under `test/` |
| --- | --- | --- |
| Connection and recovery | RPC negotiation, reconnects, restored bindings and watch cursors | `rpc.test.ts`, `startup.test.ts`, `store.test.ts` |
| Sessions and decisions | Workspace selection, queued messages, permissions and approval targets | `session.test.ts`, `daemon-bridge.test.ts` |
| Feishu and Telegram | Owner checks, callback routing, message rendering and live updates | `channel.test.ts`, `telegram-channel.test.ts`, `telegram-render.test.ts`, `live-replies.test.ts` |
| Actions and attachments | Handoff targets, files, web results and forum actions | `handoff-card.test.ts`, `file-card.test.ts`, `web-card.test.ts`, `forum-card.test.ts` |

The integration suite starts a real local daemon with isolated state and simulated channels and model responses. It does not verify delivery through live Feishu or Telegram accounts, SSH between physical hosts or published release artifacts. `bun run build` compiles the shared local executable at `dist-aot/praxis-bridge`.
