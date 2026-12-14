# praxis-feishu

A private Feishu/Lark chat in front of a Praxis daemon. One configured owner sends text; this process calls the daemon over JSON-RPC and posts the reply back as a card.

The chat stays on a Feishu long connection. The daemon connection is NDJSON on `state/daemon.sock`, or the stdio of `ssh -T HOST praxis daemon proxy`. The first call is `initialize`. Turns, inbox messages, and write confirmations are daemon methods. This process does not poll and does not keep its own message queue.

Permissions for `{channel:"feishu", user:<open_id>}` are the daemon's `[[remote]]` table. Messages from anyone else are dropped here as well.

## Requirements

- Node.js 22 or later.
- A running `praxis daemon`, and a Feishu or Lark app with the bot capability.

## Run

```bash
npm install
npm run build
```

Set `PRAXIS_FEISHU_APP_ID`, `PRAXIS_FEISHU_APP_SECRET`, `PRAXIS_FEISHU_OWNER_OPEN_ID`, and `PRAXIS_FEISHU_WORKSPACE`. Also set one of `PRAXIS_FEISHU_STATE_DIR`, `PRAXIS_FEISHU_SOCKET`, or `PRAXIS_FEISHU_REMOTE`. `praxis-feishu --help` lists the rest.

Text starts a turn when the session is idle and queues when it is busy. `/steer` inserts into the current turn, or stays in the inbox without starting one. `/redirect` only works while a turn is open. `/cancel` cancels. `/refine` asks the daemon to tidy project memory and posts a confirm card before anything is written. The first answer wins; a later click updates the card to say so.

Reply cards update at most once a second while text is streaming, then once more when the turn ends, plus a separate completion message.

`server/rpc-types.ts` is generated from `praxis daemon schema`:

```bash
PRAXIS=/path/to/praxis npm run generate:types
```

The pages under `docs/` describe an older herdr remote and are not the current behavior.
