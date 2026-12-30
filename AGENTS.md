# AGENTS.md

Guidance for coding agents working in this repository. `CLAUDE.md` points here; keep project guidance in this file only.

## What this project is

praxis-feishu is a multi-channel bridge (`praxis-feishu` and `praxis-telegram`) for a [Praxis](https://github.com/nerdneilsfield/praxis) daemon. One owner talks to it in a private chat (or an owner-only supergroup with Forum Topics enabled on Telegram). Each process speaks JSON-RPC 2.0 to the daemon: NDJSON on `state/daemon.sock`, or the stdio of `ssh -T -- HOST` loading POSIX env files (`~/.local/bin/env`, `~/.cargo/env`) and running `praxis daemon proxy` via the remote login shell (with interactive fallback for bash/zsh).

It does not poll, diff snapshots, queue messages locally, or decide when a turn ended. The daemon's `events/watch` and `session/subscribe` do that. `client_msg_id` is the platform `message_id`. `origin` is `{channel:"feishu"|"telegram", user:<owner id>}`. What that origin may do is the daemon's `[[remote]]` table. Both channel adapters strictly reject anyone who is not the configured owner, and only serve the owner's private chat (or configured owner-only `topicsChatId` on Telegram).

User-facing setup is `README.md` and `docs/zh-CN/README.md`. The wire format is `docs/design/rpc.md` in the praxis repo. `docs/design/bridge.md` there is the product flow; where it names `watch` / `attach` / `decide`, the methods are `events/watch`, `session/subscribe`, and `decision/answer`.

## Commands

Reuse the current workspace, caches and existing outputs. Build only affected modules incrementally. During development, skip full builds, full test runs, separate build or test directories, trial packaging and repeated packaging. Run no tests by default. If necessary, select one directly relevant case per change. Only the final check before release may include a single optional full test run.

In trusted workspaces `.praxis/hooks/fast_dev.py` blocks broad builds, tests, packaging and `gh run watch` before execution. Use at most one case per change. The hook allows at most one test command per turn. Only for the optional final pre-release run, prefix that single test command with `PRAXIS_FINAL_CHECK=1`. Never export it or work around the hook. Avoid extra environments, approvals and repeat checks.

```bash
bun install
bun test path/to/file.test.ts -t '^exact case name$'  # only when needed
bun run dev
bun run dev:telegram
PRAXIS=/path/to/praxis bun run generate:types   # rewrite server/rpc-types.ts from `praxis daemon schema`
```

There is no linter. `bun test` skips `test/daemon-bridge.test.ts` when `PRAXIS_BIN` (default `/tmp/praxis-feishu-daemon/target/debug/praxis`) is missing. That test starts a real daemon.

## Releases

- Release only authorized versions and repositories. Set `package.json` to `X.Y.Z`. Push `main` and the annotated `vX.Y.Z` tag together at the start, alongside Praxis `master` and its authorized tags for paired releases. Never replace a tag or upgrade running instances without authorization.
- During development, generate changed RPC types with the same candidate binary as Praxis Web. Keep live Feishu and Telegram accounts out of tests. Skip release-time tests, extra checks, downloads and digest comparisons. Never wait for CI or prebuilds. Build Linux x64, Linux arm64 and Apple Silicon in parallel. Generate `SHA256SUMS` once for Homebrew.
- Prepare channel changes, upgrade and backup steps, compatibility notes, matching Praxis version and installation links while building. Publish them with `gh release edit vX.Y.Z --notes-file <file>` when the release exists. Report the URL, commit, elapsed time and failures. Keep the whole paired release within 20 minutes.

## Architecture

- `index.server.ts` / `cli.ts` reads `PRAXIS_FEISHU_*`, connects, and shuts down on SIGINT/SIGTERM (`praxis-feishu`).
- `telegram.server.ts` / `telegram-cli.ts` reads `PRAXIS_TELEGRAM_*`, sets log prefix `praxis-telegram`, connects with `channel: "telegram"` / `clientName: "praxis-telegram"`, and shuts down on SIGINT/SIGTERM (`praxis-telegram`).
- `server/channel.ts` is the Feishu long connection: owner allowlist, private chat, card value check, 3-second callback deadline, and image-resource downloads. It does not know about Praxis.
- `server/telegram-channel.ts` is the grammY Telegram adapter: strict numeric owner + private/topics chat middleware, proxy (`http`/`https`/`socks*`) & custom `apiBase`, bounded callback store, native reactions / `typing` / reply-to-steer / reply-to-form / `.md` attachment on long replies / `setMyCommands` / `@bot` stripping, and 10 MiB image downloads.
- `server/telegram-render.ts` renders Feishu Card JSON 2.0 into Telegram HTML (`<blockquote expandable>`, monospace `<pre>` tables, streaming tail window, tag-balanced 4096-char truncation, compact 2–3 col `InlineKeyboard`, and `TelegramFormSpec` extraction).
- `server/rpc.ts` is the NDJSON client. `server/herdr.ts` opens the socket or the ssh stdio.
- `server/session.ts` routes text, images and card actions. `/workspace` opens the selected workspace’s chats. Only changing workspaces clears the current session. `/sessions` defaults to the bound project and `--all` spans projects. Sort by `last_activity_at` before paging. `last_seq` is local to each session. Unbound text offers existing chats first and auto-binds only when there are none and one trusted workspace exists. Idle text calls `turn/start` for the bound workspace. Busy text calls `inbox/queue`. All message sends pass downloaded images as `images`. `/steer` calls `inbox/steer` and does not start a turn when the daemon says it was retained. `/redirect` is refused locally when this chat has no open turn. `/status` calls `daemon/status` with the bridge origin and sends a status card. `/refine` starts `turn: {refine:{global:false}}`. `/cancel` calls `turn/cancel`.
- `server/live-replies.ts` keeps one reply card per turn. Deltas update it at most once a second (live mode) or not at all (manual mode, set by the card's toggle and saved as `liveRefresh`); `reasoning_delta` accumulates into a collapsed `collapsible_panel` above the body. `turn_finished` / `turn_failed` / `turn_cancelled` rewrite the card immediately, with a text fallback from `server/notifications.ts` only if the final card write fails.
- `server/cards.ts` builds Card JSON 2.0. Button values live in `behaviors`. Keep a fresh `revision` first in every callback value, including form submissions. The SDK deduplicates on the first 128 serialized characters.
- `server/store.ts` persists version 5: the watch cursor, `chat_id → { workspace, session_id | null }` and `liveRefresh`. An older file is refused, not migrated.
- `server/rpc-types.ts` is generated. Do not edit it.

## Gotchas

- Feishu card callbacks must be answered within 3 seconds. Slow work updates the card afterwards.
- Do not loosen the owner and private-chat (or `topicsChatId` owner-only) checks in `channel.ts` or `telegram-channel.ts`.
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
