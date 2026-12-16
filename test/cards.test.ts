import { describe, expect, test } from "vitest";
import { createCardBuilders } from "../server/cards.js";

const cards = createCardBuilders();

function json(card: unknown): string {
  return JSON.stringify(card);
}

describe("cards", () => {
  test("reply card is schema 2.0 and puts cancel in behaviors", () => {
    const card = cards.reply("hello", "running", { sessionId: "s", turnId: "t", live: true, at: 1 });
    expect(card["schema"]).toBe("2.0");
    const text = json(card);
    expect(text).toContain("hello");
    expect(text).toContain('"type":"callback"');
    expect(text).toContain('"action":"cancel"');
  });

  test("decision card carries accept and reject callbacks", () => {
    const text = json(cards.decision({
      sessionId: "s",
      decisionId: "d",
      kind: "write",
      summary: "write MEMORY.md",
      paths: ["MEMORY.md"],
      diff: "+ decided",
    }));
    expect(text).toContain('"accepted":true');
    expect(text).toContain('"accepted":false');
    expect(text).toContain("MEMORY.md");
  });

  test("workspacePicker lists directory names, full paths, current marker, and callback values", () => {
    const picker = cards.workspacePicker({
      workspaces: ["/work/alpha", "/work/beta"],
      current: "/work/beta",
    });
    const text = json(picker);
    expect(picker["schema"]).toBe("2.0");
    expect(text).toContain("alpha");
    expect(text).toContain("/work/alpha");
    expect(text).toContain("beta");
    expect(text).toContain("/work/beta");
    expect(text).toContain("当前");
    expect(text).toContain('"action":"select_workspace"');
    expect(json(cards.workspaceSwitched("/work/alpha"))).toContain("已切换到 alpha");
    expect(json(cards.help())).toContain("/workspace");
  });
});
