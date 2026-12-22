import { describe, expect, test } from "bun:test";
import {
  handoffArtifactCard,
  handoffCard,
  handoffErrorCard,
  handoffLoadingCard,
  splitPlainPromptChunks,
} from "../server/handoff-cards.js";
import { parseHandoffArgs } from "../server/session.js";
import { sanitizeFeishuCard } from "../server/markdown-split.js";
import type { HandoffResult } from "../server/rpc-types.js";

function allButtons(node: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(node)) return node.flatMap(allButtons);
  if (!node || typeof node !== "object") return [];
  const rec = node as Record<string, unknown>;
  const own = rec.tag === "button" ? [rec] : [];
  return own.concat(Object.values(rec).flatMap(allButtons));
}

function makeHandoff(overrides: Partial<HandoffResult> = {}): HandoffResult {
  return {
    handoff_id: "12345678-aaaa-bbbb-cccc-1234567890ab",
    session_id: "sess-12345678",
    workspace: "/Users/dev/demo",
    workspace_label: "demo",
    through_seq: 42,
    before: 20,
    after: 20,
    format: "bundle",
    history_command: "praxis history around sess-12345678 42 --before 20 --after 20 --json",
    prompt: "# Praxis Session Handoff (12345678)\n\n## Summary\n- Goal: ship handoff\n\n## Evidence & CLI Pointers\n- `praxis handoff show 12345678 --json`",
    artifacts: [
      { id: "art-1", session_id: "sess-12345678", name: "docs/plan.md", mime: "text/markdown", size: 512 },
      { id: "art-2", session_id: "sess-12345678", name: "diagram.png", mime: "image/png", size: 4096 },
    ],
    created_at: 1700000000000,
    ...overrides,
  };
}

describe("handoff cards", () => {
  test("renders summary, copy button, attachment buttons, and revision-first callbacks", () => {
    const card = handoffCard({
      ref: "ref-abc",
      workspace: "/Users/dev/demo",
      sessionId: "sess-12345678",
      handoff: makeHandoff(),
      page: 0,
    });
    const text = JSON.stringify(card);
    expect(text).toContain("12345678-aaaa-bbbb-cccc-1234567890ab");
    expect(text).toContain("praxis handoff show 12345678-aaaa-bbbb-cccc-1234567890ab --json");
    expect(text).toContain("不会自动发给未知 Agent");
    expect(text).not.toContain("python");

    const buttons = allButtons(card);
    for (const btn of buttons) {
      const behaviors = btn.behaviors as Array<{ value?: Record<string, unknown> }> | undefined;
      const val = behaviors?.[0]?.value;
      expect(val).toBeDefined();
      expect(Object.keys(val!)[0]).toBe("revision");
      const label = ((btn.text as { content?: string })?.content ?? "");
      expect(label).not.toContain("\n");
    }
    const vals = buttons.map((b) => (b.behaviors as Array<{ value: Record<string, unknown> }>)[0]!.value);
    const actions = vals.map((v) => v.action);
    expect(actions).toContain("handoff_copy_text");
    expect(actions).toContain("handoff_artifact");
    expect(actions).toContain("handoff_artifact_download");
    // Text attachment has both preview and download; binary image.png has download only (no UTF-8 preview).
    expect(vals.some((v) => v.action === "handoff_artifact" && v.artifactId === "art-1")).toBe(true);
    expect(vals.some((v) => v.action === "handoff_artifact" && v.artifactId === "art-2")).toBe(false);
    expect(vals.some((v) => v.action === "handoff_artifact_download" && v.artifactId === "art-1" && v.handoffId === "12345678-aaaa-bbbb-cccc-1234567890ab")).toBe(true);
    expect(vals.some((v) => v.action === "handoff_artifact_download" && v.artifactId === "art-2" && v.handoffId === "12345678-aaaa-bbbb-cccc-1234567890ab")).toBe(true);
  });

  test("paginates long prompts and renders next/prev buttons", () => {
    const longPrompt = Array.from({ length: 120 }, (_, i) => `- Item ${i}: ${"x".repeat(40)}`).join("\n");
    const page0 = handoffCard({
      ref: "ref-long",
      workspace: "/Users/dev/demo",
      sessionId: "sess-12345678",
      handoff: makeHandoff({ prompt: longPrompt, artifacts: [] }),
      page: 0,
    });
    const page0Vals = allButtons(page0).map((b) => (b.behaviors as Array<{ value: Record<string, unknown> }>)[0]!.value);
    expect(page0Vals.some((v) => v.action === "handoff_page" && v.page === 1)).toBe(true);
    expect(page0Vals.some((v) => v.action === "handoff_page" && v.page === -1)).toBe(false);

    const page1 = handoffCard({
      ref: "ref-long",
      workspace: "/Users/dev/demo",
      sessionId: "sess-12345678",
      handoff: makeHandoff({ prompt: longPrompt, artifacts: [] }),
      page: 1,
    });
    const page1Vals = allButtons(page1).map((b) => (b.behaviors as Array<{ value: Record<string, unknown> }>)[0]!.value);
    expect(page1Vals.some((v) => v.action === "handoff_page" && v.page === 0)).toBe(true);
  });

  test("renders artifact reader card with continuation button and safe fence escaping", () => {
    const card = handoffArtifactCard({
      ref: "ref-art",
      workspace: "/Users/dev/demo",
      sessionId: "sess-12345678",
      handoffId: "12345678-aaaa-bbbb-cccc-1234567890ab",
      artifactId: "art-1",
      name: "docs/plan.md",
      mime: "text/markdown",
      text: "hello\n```ts\nconst x = 1;\n```",
      offset: 0,
      nextOffset: 24,
      eof: false,
      totalSize: 100,
    });
    const json = JSON.stringify(card);
    expect(json).toContain("praxis artifacts read art-1");
    expect(json).toContain("````");
    const vals = allButtons(card).map((b) => (b.behaviors as Array<{ value: Record<string, unknown> }>)[0]!.value);
    expect(vals.some((v) => v.action === "handoff_artifact" && v.offset === 24)).toBe(true);
    expect(vals.some((v) => v.action === "handoff_artifact_download" && v.artifactId === "art-1")).toBe(true);
    expect(vals.some((v) => v.action === "handoff_page" && v.page === 0)).toBe(true);
  });

  test("loading, error cards, and plain-text chunk splitting behave cleanly", () => {
    const load = handoffLoadingCard({
      command: "/handoff",
      target: "bundle",
      workspace: "/Users/dev/demo",
      sessionId: "sess-1",
    });
    expect(JSON.stringify(load)).toContain("处理中");

    const err = handoffErrorCard({
      command: "/handoff",
      target: "image.png",
      workspace: "/Users/dev/demo",
      sessionId: "sess-1",
      message: "binary content",
      download: { ref: "ref-1", handoffId: "h-1", artifactId: "art-2", label: "image.png" },
      backRef: "ref-1",
    });
    expect(JSON.stringify(err)).toContain("失败");
    expect(JSON.stringify(err)).toContain("binary content");
    const errVals = allButtons(err).map((b) => (b.behaviors as Array<{ value: Record<string, unknown> }>)[0]!.value);
    expect(errVals.some((v) => v.action === "handoff_artifact_download" && v.artifactId === "art-2" && v.handoffId === "h-1")).toBe(true);
    expect(errVals.some((v) => v.action === "handoff_page" && v.ref === "ref-1")).toBe(true);

    const chunks = splitPlainPromptChunks("line\n".repeat(1200), 1000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(1000);
  });

  test("parseHandoffArgs handles create, show, flags, and validation errors", () => {
    const create = parseHandoffArgs('--file src/a.rs -f "dir/b 2.md" --through-seq #15 --before 10 --after 5 --format bundle ship it');
    expect(create.mode).toBe("create");
    expect(create.parseError).toBeUndefined();
    if (create.mode === "create") {
      expect(create.files).toEqual(["src/a.rs", "dir/b 2.md"]);
      expect(create.throughSeq).toBe(15);
      expect(create.before).toBe(10);
      expect(create.after).toBe(5);
      expect(create.format).toBe("bundle");
      expect(create.note).toBe("ship it");
    }

    const show = parseHandoffArgs("show handoff-uuid-1");
    expect(show).toMatchObject({ mode: "show", handoffId: "handoff-uuid-1" });
    expect(show.parseError).toBeUndefined();

    expect(parseHandoffArgs("--format prompt --file a.rs").parseError).toContain("bundle");
    expect(parseHandoffArgs("--before 101").parseError).toContain("0..=100");
    expect(parseHandoffArgs("--unknown foo").parseError).toContain("未知选项");
    expect(parseHandoffArgs("show").parseError).toContain("用法");
  });

  test("handoffCard preserves raw Markdown on shared card and sanitizes cleanly at Feishu boundary", () => {
    const card = handoffCard({
      ref: "ref-san",
      workspace: "/Users/dev/demo",
      sessionId: "sess-12345678",
      handoff: makeHandoff({
        prompt: "Summary <T> and ![img](https://example.com/h.png)",
        artifacts: [],
      }),
      page: 0,
    });
    expect(JSON.stringify(card)).toContain("Summary <T>");
    const feishuJson = JSON.stringify(sanitizeFeishuCard(card));
    expect(feishuJson).toContain("&lt;T>");
    expect(feishuJson).toContain("[图片: img](https://example.com/h.png)");
    expect(feishuJson).not.toContain("![img]");
  });
});
