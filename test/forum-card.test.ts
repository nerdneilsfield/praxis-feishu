import { describe, expect, test } from "bun:test";
import { createCardBuilders } from "../server/cards.js";
import type { CardAction, FeishuCard, FeishuPort, PersistedState, Store } from "../server/contracts.js";
import { emptyState } from "../server/contracts.js";
import {
  forumDetailCard,
  forumErrorCard,
  forumListCard,
  forumLoadingCard,
} from "../server/forum-cards.js";
import { RpcCallError, type RpcClient } from "../server/rpc.js";
import type { ForumGetResult, ForumListResult } from "../server/rpc-types.js";
import { createSession, parseForumArgs } from "../server/session.js";

function allButtons(node: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(node)) return node.flatMap(allButtons);
  if (!node || typeof node !== "object") return [];
  const rec = node as Record<string, unknown>;
  const own = rec.tag === "button" ? [rec] : [];
  return own.concat(Object.values(rec).flatMap(allButtons));
}

function callbackValues(node: unknown): Array<Record<string, unknown>> {
  return allButtons(node).map((btn) => (btn.behaviors as Array<{ value: Record<string, unknown> }>)[0]!.value);
}

async function waitFor(pred: () => boolean): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > 3000) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makeListResult(count = 2, total = count): ForumListResult {
  return {
    total,
    categories: ["general", "design"],
    posts: Array.from({ length: count }, (_, i) => ({
      id: `post-${i + 1}-1111-2222-3333-444444444444`,
      title: `帖子标题 ${i + 1}`,
      excerpt: `这是第 ${i + 1} 篇帖子的摘要内容`,
      author_kind: i === 0 ? "agent" : "user",
      author_session_id: i === 0 ? "sess-agent-1" : null,
      author_name: i === 0 ? "planner" : "feishu:ou_owner",
      workspace: "/tmp/ws",
      category: i === 0 ? "design" : "general",
      tags: ["rfc"],
      pinned: i === 0,
      status: i === 0 ? "open" : "resolved",
      created_at: 1_700_000_000_000 + i * 1000,
      updated_at: 1_700_000_001_000 + i * 1000,
      reply_count: i + 1,
    })),
  };
}

function makeGetResult(replyCount = 7): ForumGetResult {
  return {
    post: {
      id: "post-1-1111-2222-3333-444444444444",
      title: "长帖子测试",
      body: "A".repeat(2200),
      author_kind: "user",
      author_session_id: null,
      author_name: "feishu:ou_owner",
      workspace: "/tmp/ws",
      category: "design",
      tags: ["rfc"],
      pinned: true,
      status: "open",
      created_at: 1_700_000_000_000,
      updated_at: 1_700_000_002_000,
      reply_count: replyCount,
    },
    replies: Array.from({ length: replyCount }, (_, i) => ({
      id: `reply-${i + 1}-aaaa-bbbb-cccc`,
      post_id: "post-1-1111-2222-3333-444444444444",
      parent_reply_id: null,
      body: `第 ${i + 1} 楼回帖内容`,
      author_kind: i % 2 === 0 ? "agent" : "user",
      author_session_id: i % 2 === 0 ? "sess-agent-1" : null,
      author_name: i % 2 === 0 ? "coder" : "feishu:ou_owner",
      created_at: 1_700_000_010_000 + i * 1000,
    })),
  };
}

describe("forum cards & parser", () => {
  test("parseForumArgs handles list, show, post (newline & pipe), reply, and invalid args", () => {
    expect(parseForumArgs("")).toMatchObject({ kind: "forum", mode: "list" });
    expect(parseForumArgs("list design --status open")).toMatchObject({
      kind: "forum",
      mode: "list",
      category: "design",
      status: "open",
    });
    expect(parseForumArgs("show abcd1234")).toMatchObject({
      kind: "forum",
      mode: "show",
      postId: "abcd1234",
    });
    expect(parseForumArgs("post 架构评审\n第一行正文\n第二行正文")).toMatchObject({
      kind: "forum",
      mode: "post",
      title: "架构评审",
      body: "第一行正文\n第二行正文",
    });
    expect(parseForumArgs("post --category design 方案对比 | 正文内容")).toMatchObject({
      kind: "forum",
      mode: "post",
      category: "design",
      title: "方案对比",
      body: "正文内容",
    });
    expect(parseForumArgs("post design | 方案对比 | 正文 | 含竖线")).toMatchObject({
      kind: "forum",
      mode: "post",
      category: "design",
      title: "方案对比",
      body: "正文 | 含竖线",
    });
    expect(parseForumArgs("reply abcd1234 同意这个方案\n补充细节")).toMatchObject({
      kind: "forum",
      mode: "reply",
      postId: "abcd1234",
      body: "同意这个方案\n补充细节",
    });

    expect(parseForumArgs("show").parseError).toContain("用法");
    expect(parseForumArgs("post 只有标题没有正文").parseError).toContain("用法");
    expect(parseForumArgs("reply abcd1234").parseError).toContain("用法");
    expect(parseForumArgs("unknown").parseError).toContain("用法");
  });

  test("forumListCard and forumDetailCard render metadata, truncation, pagination, and revision-first callbacks", () => {
    const listCard = forumListCard({
      ref: "fref-1",
      workspace: "/tmp/ws",
      result: makeListResult(5, 12),
      page: 0,
    });
    const listJson = JSON.stringify(listCard);
    expect(listJson).toContain("📌 **[置顶]**");
    expect(listJson).toContain("design");
    expect(listJson).toContain("开放 (open)");
    expect(listJson).toContain("planner");
    expect(listJson).toContain("post-1-1");
    expect(listJson).toContain("1 回复");

    for (const btn of allButtons(listCard)) {
      const val = (btn.behaviors as Array<{ value: Record<string, unknown> }>)[0]!.value;
      expect(Object.keys(val)[0]).toBe("revision");
    }
    const listVals = callbackValues(listCard);
    expect(listVals.some((v) => v.action === "forum_show" && v.postId === "post-1-1111-2222-3333-444444444444")).toBe(true);
    expect(listVals.some((v) => v.action === "forum_list" && v.page === 1)).toBe(true);

    const detail = makeGetResult(7);
    const detailCard = forumDetailCard({
      ref: "fref-2",
      workspace: "/tmp/ws",
      post: detail.post,
      replies: detail.replies,
      replyPage: 0,
    });
    const detailJson = JSON.stringify(detailCard);
    expect(detailJson).toContain("已截断");
    expect(detailJson).toContain("第 1/2 页");
    expect(detailJson).toContain("#5");
    expect(detailJson).not.toContain("#6");
    const detailVals = callbackValues(detailCard);
    expect(detailVals.some((v) => v.action === "forum_detail_page" && v.page === 1)).toBe(true);
    expect(detailVals.some((v) => v.action === "forum_list" && v.page === 0)).toBe(true);

    expect(JSON.stringify(forumLoadingCard({ command: "/forum", workspace: null }))).toContain("处理中");
    expect(JSON.stringify(forumErrorCard({ command: "/forum", message: "missing", backRef: "fref-1" }))).toContain("forum_list");
  });

  test("session forum callbacks return loading immediately, enforce chatId/workspace binding, and never spoof author_kind", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const sent: Array<{ card?: FeishuCard }> = [];
    const updated: Array<{ messageId: string; card: FeishuCard }> = [];
    let cardN = 0;

    const state: PersistedState = {
      ...emptyState(),
      sessions: { oc: { workspace: "/tmp/ws-a", session_id: "sess-1" } },
    };
    const store: Store = {
      async load() { return structuredClone(state); },
      async save(next) { Object.assign(state, structuredClone(next)); },
    };
    const rpc: RpcClient = {
      async call<T>(method: string, params?: unknown) {
        calls.push({ method, params });
        if (method === "initialize") return { protocol: 1 } as T;
        if (method === "forum/list") return makeListResult(2, 8) as T;
        if (method === "forum/get") {
          const p = params as { post_id: string };
          if (p.post_id === "missing") throw new RpcCallError("unknown forum post missing", -32004, "not_found");
          return makeGetResult(2) as T;
        }
        if (method === "forum/post") {
          const p = params as Record<string, unknown>;
          if (p.title === "denied") throw new RpcCallError("denied", -32003, "denied");
          return { post: makeGetResult(0).post } as T;
        }
        if (method === "forum/reply") {
          return { reply: makeGetResult(1).replies[0]! } as T;
        }
        if (method === "sessions/list") return { sessions: [] } as T;
        return {} as T;
      },
      async subscribe() {
        return { id: "sub-1", async unsubscribe() {} };
      },
      close() {},
    };
    const feishu: FeishuPort = {
      async sendText() {},
      async sendCard(_chat, card) {
        cardN += 1;
        sent.push({ card });
        return `om_${cardN}`;
      },
      async updateCard(messageId, card) {
        updated.push({ messageId, card });
      },
    };
    const session = await createSession({
      ownerOpenId: "ou_owner",
      store,
      rpc,
      feishu,
      cards: createCardBuilders(),
      version: "0",
    });
    await session.startup();

    // 1. /forum post does not send author_kind / author_name / author_session_id
    await session.handleText({ messageId: "m1", chatId: "oc", text: "/forum post 新主题 | 正文内容" });
    const postCall = calls.find((c) => c.method === "forum/post")!;
    expect(postCall.params).toEqual({
      title: "新主题",
      body: "正文内容",
      workspace: "/tmp/ws-a",
      origin: { channel: "feishu", user: "ou_owner" },
    });
    expect(postCall.params).not.toHaveProperty("author_kind");

    // 2. /forum lists posts, clicking "查看详情" awaits RPC directly and returns detail card without loadingCard race
    await session.handleText({ messageId: "m2", chatId: "oc", text: "/forum" });
    const listCard = updated.at(-1)!.card;
    const showBtn = callbackValues(listCard).find((v) => v.action === "forum_show")! as unknown as CardAction;
    const showRes = await session.handleCardAction({ messageId: "om_2", chatId: "oc", action: showBtn });
    expect(showRes.toast.type).toBe("info");
    expect(JSON.stringify(showRes.card?.data)).toContain("长帖子测试");

    // 3. Different chatId rejects ref
    const wrongChat = await session.handleCardAction({ messageId: "om_2", chatId: "oc_other", action: showBtn });
    expect(wrongChat.toast.type).toBe("error");
    expect(JSON.stringify(wrongChat.card?.data)).toContain("失效");

    // 4. Switching workspace rejects stale ref
    await session.handleCardAction({
      messageId: "om_ws",
      chatId: "oc",
      action: { action: "select_workspace", workspace: "/tmp/ws-b" },
    });
    const staleWs = await session.handleCardAction({ messageId: "om_2", chatId: "oc", action: showBtn });
    expect(staleWs.toast.type).toBe("error");
    expect(JSON.stringify(staleWs.card?.data)).toContain("工作区已切换");

    // 5. not_found and denied render stable error cards
    await session.handleText({ messageId: "m3", chatId: "oc", text: "/forum show missing" });
    expect(JSON.stringify(updated.at(-1)!.card)).toContain("未找到对应帖子");
    await session.handleText({ messageId: "m4", chatId: "oc", text: "/forum post denied | body" });
    expect(JSON.stringify(updated.at(-1)!.card)).toContain("权限不足");

    await session.close();
  });

  test("forumDetailCard preserves raw Markdown on shared cards (sanitized at Feishu boundary)", () => {
    const detail = makeGetResult(1);
    detail.post.body = "Post <script>x</script> ![img](https://example.com/p.png)";
    detail.replies[0]!.body = "Reply <div>y</div> ![](https://example.com/r.png)";
    const card = forumDetailCard({
      ref: "fref-san",
      workspace: "/tmp/ws",
      post: detail.post,
      replies: detail.replies,
    });
    const cardJson = JSON.stringify(card);
    expect(cardJson).toContain("Post <script>x</script> ![img](https://example.com/p.png)");
    expect(cardJson).toContain("Reply <div>y</div> ![](https://example.com/r.png)");
    expect(cardJson).not.toContain("&lt;script>");
    expect(cardJson).not.toContain("&lt;div>");
  });
});
