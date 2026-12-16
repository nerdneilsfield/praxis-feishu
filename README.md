# praxis-feishu

A private Feishu or Lark chat for one Praxis daemon. The process keeps the Feishu long connection and speaks JSON-RPC 2.0 to the daemon. It does not poll, queue messages, or decide when a turn ended.

Node.js 22 or later. License: [MIT](LICENSE).

中文说明见 [docs/zh-CN/README.md](docs/zh-CN/README.md).

## Install

The current release:

```bash
npm install -g https://github.com/nerdneilsfield/praxis-feishu/releases/latest/download/praxis-feishu.tgz
```

One version, with the same number in the tag and the file name:

```bash
npm install -g https://github.com/nerdneilsfield/praxis-feishu/releases/download/v<version>/praxis-feishu-<version>.tgz
```

0.3.2 needs Praxis 0.3.2 or later, which adds `workspace/list`. Receiving images and `/status` need a Praxis daemon that supports `images` and the detailed `daemon/status` result (Praxis 0.4.0). When upgrading from 0.3.1, delete the old state file (default `~/.praxis-feishu/state.json`); this version stores a different format and refuses the old one.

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

`command` must be on the daemon's `PATH`, or be an absolute path. The daemon starts this process with itself, stops it with SIGTERM, and writes `state/bridge-feishu.log`. It does not restart a bridge that exits. You can also start `praxis-feishu` yourself; the chat behavior is the same.

`channel` is `feishu` because every request from this process uses that origin channel. `user` is the same open_id as `PRAXIS_FEISHU_OWNER_OPEN_ID`. The bot can use all trusted projects on this machine whose directory exists: from each project directory, run `praxis trust allow`. Switch projects in chat with `/workspace`. A request that carries `origin` cannot change trust.

`allow` is what that origin may call:

| Permission | What this bridge uses it for |
| --- | --- |
| `read` | `events/watch`, `session/subscribe`, `workspace/list`, `daemon/status`, `session/show`, `models/list` |
| `message` | a message turn, `inbox/queue`, `inbox/steer`, `inbox/redirect`, `turn/cancel` |
| `control` | `/refine` (`turn/start` with a non-message turn), `/model`, `/mode`, `/effort` (`control/apply`) |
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
| `PRAXIS_FEISHU_REMOTE` | `ssh -T <host> praxis daemon proxy`. No remote shell. The same NDJSON protocol is the child's stdin and stdout. |

Optional: `PRAXIS_FEISHU_DOMAIN` (`lark`, or a full URL; omitted means Feishu) and `PRAXIS_FEISHU_STATE_FILE` (default `~/.praxis-feishu/state.json`). The daemon uses the model from its own config. This process does not send `base_url` or `config`.

`praxis-feishu --help` prints this list. `--env-file <path>` reads `KEY=value` lines before start.

The Feishu app needs the bot capability and a long connection. This process opens that connection, so the machine does not need a public address. It accepts only a private chat from `PRAXIS_FEISHU_OWNER_OPEN_ID`.

## Chat

Plain text or images start a turn when the chat is idle, and call `inbox/queue` when a turn is open. An image message, or a post with images, downloads the image resources from Feishu and sends them as `images` with the message; an image with no other text is sent with `请看这张图片。` because Praxis rejects an empty message. `/workspace` sends a card of trusted workspaces so you can choose or switch the workspace for this chat (resetting its active session). When an unbound chat sends plain text, one trusted workspace is bound directly; multiple trusted workspaces return the picker card without sending the message to the daemon; zero trusted workspaces reply that `praxis trust allow` is needed first. `/steer` calls `inbox/steer` and does not start a turn when the daemon keeps the message. `/redirect` is refused here when this chat has no open turn. `/cancel` calls `turn/cancel`. `/status` calls `daemon/status` with the bridge origin and replies with a card showing the process start time, active turn time, memory and CPU, counts, active sessions, and the usage table by window. `/refine` asks the daemon to tidy project memory and posts a confirm card before a write. `/model` lists the models from `models/list` as a card of 10 per page (previous/next buttons update the same card, and it opens on the page of the current model); tapping one calls `control/apply` with `set_model`. `/model <id>` sets that model when it is an exact key or id; any other text filters the list by case-insensitive substring of key or id. `/mode` and `/effort` without an argument show the current value (from `session/show`) and one button per value; `/mode build|plan` and `/effort none|minimal|low|medium|high|xhigh|max` set it directly. All three need a bound session and the `control` permission; a daemon error such as `denied` is sent back as text. `/status` also shows the session's model, mode and effort. `/help` shows these commands.

`client_msg_id` is the Feishu `message_id`. `origin` is `{"channel":"feishu","user":"<owner open_id>"}`. The first decision answer wins. A later click updates the card.

Reply cards update at most once a second while text arrives, then once more when the turn ends, plus a separate completion message. A card callback is answered within 3 seconds; slower work updates the card afterwards.

A running reply card has 刷新 (Refresh), a toggle between live and manual refresh, and Cancel. In manual mode the card is written only when the turn starts, when you press Refresh or the toggle, and when the turn ends; text that arrives in between is kept and shown on the next refresh. The mode applies to every reply card and later turns, and is saved in the state file. Pressing Refresh on a card whose turn has ended answers that the card already shows the final content.

The state file stores version 5: the watch cursor, `chat_id` to `{ workspace, session_id }`, and the reply-card refresh mode. An older file is refused and is not migrated.
