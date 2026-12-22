import { describe, expect, test } from "vitest";
import { replyPages } from "../server/cards.js";
import { splitMarkdownGreedy, tailMarkdownSafe } from "../server/markdown-split.js";

function makeTable(rows: number, pad = 20): string {
  const lines = [
    "| 编号 | 指标名称 | 详情说明 |",
    "| --- | --- | --- |",
  ];
  for (let i = 1; i <= rows; i++) {
    lines.push(`| ${i} | metric_${i} | ${"数据".repeat(pad)}_${i} |`);
  }
  return lines.join("\n");
}

describe("splitMarkdownGreedy", () => {
  test("keeps a medium table whole on the next page instead of cutting it in half", () => {
    const intro = "前文说明。\n\n" + "这是一段用于填充页面的文字。".repeat(145);
    const table = makeTable(6, 10);
    const full = `${intro}\n\n${table}`;
    const pages = splitMarkdownGreedy(full, { maxChars: 2000 });
    expect(pages.length).toBe(2);
    // Table stays intact on page 2.
    expect(pages[0]).not.toContain("| 编号 |");
    expect(pages[1]).toContain("| 编号 | 指标名称 | 详情说明 |");
    expect(pages[1]).toContain("| 1 |");
    expect(pages[1]).toContain("| 6 |");
  });

  test("splits an oversized GFM table on row boundaries and repeats header+separator on every chunk", () => {
    const table = makeTable(40, 18);
    const pages = splitMarkdownGreedy(table, { maxChars: 900 });
    expect(pages.length).toBeGreaterThan(2);
    for (const page of pages) {
      expect(page.length).toBeLessThanOrEqual(900);
      const lines = page.split("\n");
      expect(lines[0]).toBe("| 编号 | 指标名称 | 详情说明 |");
      expect(lines[1]).toBe("| --- | --- | --- |");
      expect(lines.length).toBeGreaterThanOrEqual(3); // never a header-only dangling table
    }
    // Every data row 1..40 appears once across pages.
    const joined = pages.join("\n");
    for (let i = 1; i <= 40; i++) {
      expect(joined).toContain(`| ${i} | metric_${i} |`);
    }
  });

  test("splits an oversized fenced code block and closes/reopens fence cleanly with language tag", () => {
    const codeLines = Array.from({ length: 80 }, (_, i) => `fn step_${i}() { println!("line ${i}"); }`);
    const md = ["## 代码", "```rust", ...codeLines, "```"].join("\n");
    const pages = splitMarkdownGreedy(md, { maxChars: 700 });
    expect(pages.length).toBeGreaterThan(2);
    for (const page of pages) {
      expect(page.length).toBeLessThanOrEqual(700);
      const opens = page.match(/^```rust$/gm) ?? [];
      const closes = page.match(/^```$/gm) ?? [];
      expect(opens.length).toBe(1);
      expect(closes.length).toBe(1);
    }
  });

  test("enforces maxTablesPerChunk for Feishu Card 2.0 table limits", () => {
    const tables = Array.from({ length: 7 }, (_, i) => `### 表 ${i + 1}\n\n${makeTable(2, 2)}`).join("\n\n");
    const pages = replyPages(tables);
    expect(pages.length).toBe(2);
    // Page 1 has at most 4 tables, page 2 has remaining 3.
    const sepCount = (s: string) => (s.match(/\| --- \| --- \| --- \|/g) ?? []).length;
    expect(sepCount(pages[0]!)).toBeLessThanOrEqual(4);
    expect(sepCount(pages[0]!) + sepCount(pages[1]!)).toBe(7);
  });

  test("avoids orphan heading at bottom of page when followed by a table", () => {
    const intro = "段落内容。".repeat(160); // ~800 chars
    const section = `## 性能对比\n\n${makeTable(4, 6)}`;
    const pages = splitMarkdownGreedy(`${intro}\n\n${section}`, { maxChars: 950 });
    expect(pages.length).toBe(2);
    expect(pages[0]).not.toContain("## 性能对比");
    expect(pages[1]).toContain("## 性能对比");
    expect(pages[1]).toContain("| 编号 |");
  });

  test("never splits UTF-16 surrogate pairs", () => {
    const emojiLine = "🚀".repeat(500);
    const pages = splitMarkdownGreedy(emojiLine, { maxChars: 201 });
    for (const page of pages) {
      // No lone high or low surrogates at boundaries.
      const first = page.charCodeAt(0);
      const last = page.charCodeAt(page.length - 1);
      expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }
  });

  test("tailMarkdownSafe keeps streaming table headers and closes unclosed streaming code fences", () => {
    const bigTable = makeTable(35, 18);
    const tailTable = tailMarkdownSafe(bigTable, 700);
    expect(tailTable.length).toBeLessThanOrEqual(700);
    expect(tailTable).toContain("| 编号 | 指标名称 | 详情说明 |");
    expect(tailTable).toContain("| --- | --- | --- |");
    expect(tailTable).toContain("| 35 |");

    const unclosedCode = "前文\n\n```ts\n" + Array.from({ length: 60 }, (_, i) => `const x${i} = ${i};`).join("\n");
    const tailCode = tailMarkdownSafe(unclosedCode, 500);
    expect(tailCode.length).toBeLessThanOrEqual(500);
    expect(tailCode).toContain("```ts\n");
    expect(tailCode.trimEnd().endsWith("```")).toBe(true);
  });
});
