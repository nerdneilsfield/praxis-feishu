# AGENTS.md

Guidance for coding agents working in this repository. `CLAUDE.md` points here; keep project guidance in this file only.

## What this project is

praxis-feishu is a Feishu/Lark client for a [Praxis](https://github.com/nerdneilsfield/praxis) daemon. One owner talks to it in a private chat. The process keeps the Feishu long connection and speaks JSON-RPC 2.0 to the daemon: NDJSON on `state/daemon.sock`, or the stdio of `ssh -T -- HOST` loading POSIX env files (`~/.local/bin/env`, `~/.cargo/env`) and running `praxis daemon proxy` via the remote login shell (with interactive fallback for bash/zsh).

It does not poll, diff snapshots, queue messages locally, or decide when a turn ended. The daemon's `events/watch` and `session/subscribe` do that. `client_msg_id` is the Feishu `message_id`. `origin` is `{channel:"feishu", user:<owner open_id>}`. What that origin may do is the daemon's `[[remote]]` table. This process still rejects anyone who is not the configured owner, and it still only serves that owner's private chat.

User-facing setup is `README.md` and `docs/zh-CN/README.md`. The wire format is `docs/design/rpc.md` in the praxis repo. `docs/design/bridge.md` there is the product flow; where it names `watch` / `attach` / `decide`, the methods are `events/watch`, `session/subscribe`, and `decision/answer`.

## Commands

```bash
npm install
npm run typecheck
npm test
npm run build
npm run dev
PRAXIS=/path/to/praxis npm run generate:types   # rewrite server/rpc-types.ts from `praxis daemon schema`
```

There is no linter. `npm test` skips `test/daemon-bridge.test.ts` when `PRAXIS_BIN` (default `/tmp/praxis-feishu-daemon/target/debug/praxis`) is missing. That test starts a real daemon.

## Architecture

- `index.server.ts` reads `PRAXIS_FEISHU_*`, connects, and shuts down on SIGINT/SIGTERM.
- `server/channel.ts` is the Feishu long connection: owner allowlist, private chat, card value check, 3-second callback deadline, and image-resource downloads. It does not know about Praxis.
- `server/rpc.ts` is the NDJSON client. `server/herdr.ts` opens the socket or the ssh stdio.
- `server/session.ts` routes text, images and card actions. `/workspace` lists trusted workspaces via `workspace/list` and clicking a workspace button binds the chat to `{ workspace, session_id: null }`. Unbound plain text auto-binds when 1 workspace exists or sends the picker card when multiple exist. Idle text calls `turn/start` for the bound workspace. Busy text calls `inbox/queue`. All message sends pass downloaded images as `images`. `/steer` calls `inbox/steer` and does not start a turn when the daemon says it was retained. `/redirect` is refused locally when this chat has no open turn. `/status` calls `daemon/status` with the bridge origin and sends a status card. `/refine` starts `turn: {refine:{global:false}}`. `/cancel` calls `turn/cancel`.
- `server/live-replies.ts` keeps one reply card per turn. Deltas update it at most once a second (live mode) or not at all (manual mode, set by the card's toggle and saved as `liveRefresh`); `reasoning_delta` accumulates into a collapsed `collapsible_panel` above the body. `turn_finished` / `turn_failed` / `turn_cancelled` rewrite the card immediately, with a text fallback from `server/notifications.ts` only if the final card write fails.
- `server/cards.ts` builds Card JSON 2.0. Button values live in `behaviors`. Keep a fresh `revision` first in every callback value, including form submissions. The SDK deduplicates on the first 128 serialized characters.
- `server/store.ts` persists version 5: the watch cursor, `chat_id → { workspace, session_id | null }` and `liveRefresh`. An older file is refused, not migrated.
- `server/rpc-types.ts` is generated. Do not edit it.

## Gotchas

- Feishu card callbacks must be answered within 3 seconds. Slow work updates the card afterwards.
- Do not loosen the owner and private-chat checks in `channel.ts`.
- A second answer to the same decision gets `already_resolved`. Update the card anyway. The first answer wins.
- `workspace/trust` rejects a remote origin. Trust the workspace from a local connection that does not send `origin`, before the first turn.
- Do not send `base_url` or `config` on a request that includes `origin`. Praxis 0.3.0 returns `denied`. The daemon uses the model from its own config.
- `.cw/` and `package-lock.json` are git-ignored on purpose.

## Counterweight

Coding implementation and modification tasks follow these rules:

1. Do not add an abstraction, dependency, config knob, fallback, retry, cache,
   or compatibility layer without a current requirement, a reachable caller, or
   an observed failure.
2. Do not write a plan, design document, or task list for work whose correct
   diff is already apparent.
3. Do not add a permanent test unless the behavior deserves future protection
   and its expected result comes from outside the implementation.
4. Do not put throwaway scripts, reproducers, or fixtures in the project's test
   tree. Use /tmp or an uncommitted scratch path.
5. Do not drop a security, accessibility, data-loss, or trust-boundary guard in
   pursuit of a smaller diff.

These rules yield to an explicit user request for more process. Language and
framework skills may be combined with them freely. Do not enable a general
planning or orchestration workflow by default.
