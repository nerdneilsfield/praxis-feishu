import { describe, expect, test } from "bun:test";
import { FEISHU_MAX_TABLES_PER_CARD, replyPages } from "../server/cards.js";
import { sanitizeFeishuCard, sanitizeMarkdownForFeishuCard, splitMarkdownGreedy, tailMarkdownSafe, utf8Bytes } from "../server/markdown-split.js";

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
    expect(FEISHU_MAX_TABLES_PER_CARD).toBe(2);
    expect(pages.length).toBe(4);
    const sepCount = (s: string) => (s.match(/\| --- \| --- \| --- \|/g) ?? []).length;
    let total = 0;
    for (const page of pages) {
      const count = sepCount(page);
      expect(count).toBeLessThanOrEqual(2);
      total += count;
    }
    expect(total).toBe(7);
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

  test("tailMarkdownSafe separates ellipsis from a leading GFM table with a blank line within budget", () => {
    const intro = "前文说明。".repeat(20); // 100 chars: fits on page 1, leaving table alone on page 2
    const table = [
      "| 列1 | 列2 |",
      "| --- | --- |",
      "| v1 | v2 |",
    ].join("\n");
    const full = `${intro}\n\n${table}`;
    const tail = tailMarkdownSafe(full, 100);
    expect(tail).toBe(`…\n\n${table}`);
    expect(tail.length).toBeLessThanOrEqual(100);

    // When adding "…\n\n" (3 chars) would exceed budget (>= 80), omit ellipsis instead of overflowing.
    const wideTable = [
      "| column_alpha | column_beta | column_gamma |",
      "| --- | --- | --- |",
      "| value_1 | value_2 | value_3 |",
    ].join("\n");
    const tightBudget = wideTable.length + 2; // > 80, fits wideTable alone but not "…\n\n" + wideTable
    const tightTail = tailMarkdownSafe(`${intro}\n\n${wideTable}`, tightBudget);
    expect(tightTail).toBe(wideTable);
    expect(tightTail.length).toBeLessThanOrEqual(tightBudget);
  });

  test("enforces UTF-8 maxBytes budget on CJK text, tables, and code blocks without splitting surrogates", () => {
    // 100 CJK chars = 100 chars (< 2600), 300 UTF-8 bytes
    const cjkPara = "中文测试段落。".repeat(20); // 140 chars, 420 bytes
    const full = `${cjkPara}\n\n${cjkPara}\n\n${"🚀".repeat(40)}`;
    const pages = splitMarkdownGreedy(full, { maxChars: 2000, maxBytes: 450 });
    expect(pages.length).toBeGreaterThanOrEqual(3);
    for (const page of pages) {
      expect(utf8Bytes(page)).toBeLessThanOrEqual(450);
      const first = page.charCodeAt(0);
      const last = page.charCodeAt(page.length - 1);
      expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }

    // Fast path must NOT bypass maxBytes when char length is small.
    const shortCharsHighBytes = "中".repeat(100); // 100 chars, 300 bytes
    const fastCheck = splitMarkdownGreedy(shortCharsHighBytes, { maxChars: 1000, maxBytes: 120 });
    expect(fastCheck.length).toBe(3);
    for (const p of fastCheck) expect(utf8Bytes(p)).toBeLessThanOrEqual(120);
  });
});

describe("sanitizeMarkdownForFeishuCard", () => {
  test("converts tables to ```text code blocks when tablesAsCode is true, neutralizes HTML tags and invalid links", () => {
    const md = [
      "Types <int> and <T> and `<keep>` with <font color='red'>ok</font> and <at id=all></at>.",
      "",
      "Links: [ok](https://example.com) and [bad](file:///tmp/a.ts) and [rel](server/cards.ts).",
      "",
      "| col1 | col2 |",
      "| --- | --- |",
      "| <val> | 123 |",
      "",
      "```ts",
      "const x: Array<string> = [];",
      "```",
    ].join("\n");

    const sanitized = sanitizeMarkdownForFeishuCard(md, { tablesAsCode: true });
    expect(sanitized).toContain("&lt;int>");
    expect(sanitized).toContain("&lt;T>");
    expect(sanitized).toContain("`<keep>`");
    expect(sanitized).toContain("<font color='red'>ok</font>");
    expect(sanitized).toContain("<at id=all></at>");
    expect(sanitized).toContain("[ok](https://example.com)");
    expect(sanitized).toContain("bad (`file:///tmp/a.ts`)");
    expect(sanitized).toContain("rel (`server/cards.ts`)");
    expect(sanitized).toContain("```text\n| col1 | col2 |\n| --- | --- |\n| <val> | 123 |\n```");
    expect(sanitized).toContain("```ts\nconst x: Array<string> = [];\n```");
  });

  test("rewrites external http(s) image syntax to links while preserving Feishu img_keys and code spans", () => {
    const md = [
      "Look: ![diagram](https://example.com/a.png) and ![](http://example.com/b.jpg).",
      "Feishu key: ![ok](img_v2_abc123) and ![ok3](img_v3_xyz-9).",
      "Local: ![local](./local.png).",
      "Code: `![keep](https://example.com/in-code.png)`.",
      "```md\n![keep](https://example.com/in-fence.png)\n```",
    ].join("\n\n");

    const sanitized = sanitizeMarkdownForFeishuCard(md);
    expect(sanitized).toContain("[图片: diagram](https://example.com/a.png)");
    expect(sanitized).toContain("[图片](http://example.com/b.jpg)");
    expect(sanitized).not.toContain("![diagram]");
    expect(sanitized).not.toContain("![](");
    expect(sanitized).toContain("![ok](img_v2_abc123)");
    expect(sanitized).toContain("![ok3](img_v3_xyz-9)");
    expect(sanitized).toContain("local (`./local.png`)");
    expect(sanitized).toContain("`![keep](https://example.com/in-code.png)`");
    expect(sanitized).toContain("```md\n![keep](https://example.com/in-fence.png)\n```");
  });

  test("strictly validates <font> and <at> tags and escapes malformed, unclosed, or stray ones", () => {
    const md = [
      "Good: <font color='red'>err</font> <font color=\"blue\">info</font> <at id=all></at> <at id=\"ou_1\">Bob</at>.",
      "Bad color: <font color='neonpink'>x</font>.",
      "Bad attr: <font color='red' size='12'>x</font> <font>x</font> <font color=red>x</font>.",
      "Unclosed: <font color='red'>oops",
      "Stray close: bye</font> and </at>.",
      "Bad at: <at>no-id</at> <at user_id=\"ou_1\">Bob</at> <at id=all>unclosed.",
      "Misnested: <font color='red'><at id=all></font></at>.",
    ].join("\n\n");

    const sanitized = sanitizeMarkdownForFeishuCard(md);
    expect(sanitized).toContain("<font color='red'>err</font>");
    expect(sanitized).toContain('<font color="blue">info</font>');
    expect(sanitized).toContain("<at id=all></at>");
    expect(sanitized).toContain('<at id="ou_1">Bob</at>');

    expect(sanitized).toContain("&lt;font color='neonpink'>x&lt;/font>");
    expect(sanitized).toContain("&lt;font color='red' size='12'>x&lt;/font>");
    expect(sanitized).toContain("&lt;font>x&lt;/font>");
    expect(sanitized).toContain("&lt;font color=red>x&lt;/font>");
    expect(sanitized).toContain("&lt;font color='red'>oops");
    expect(sanitized).toContain("bye&lt;/font> and &lt;/at>");
    expect(sanitized).toContain("&lt;at>no-id&lt;/at>");
    expect(sanitized).toContain('&lt;at user_id="ou_1">Bob&lt;/at>');
    expect(sanitized).toContain("&lt;at id=all>unclosed");
    expect(sanitized).toContain("&lt;font color='red'><at id=all>&lt;/font></at>");
  });

  test("parses 2-dash table separators, stops before prose/headings/lists with stray pipes, and surrounds tables with blank lines", () => {
    const md = [
      "前文说明：",
      "| 列1 | 列2 |",
      "|:--|--:|",
      "| a | b |",
      "这是紧跟在表格后的正文，里面有一个 | 符号。",
      "## 带 | 的标题",
      "- 带 | 的列表项",
    ].join("\n");

    const sanitized = sanitizeMarkdownForFeishuCard(md, { tablesAsCode: true });
    expect(sanitized).toContain("```text\n| 列1 | 列2 |\n|:--|--:|\n| a | b |\n```");
    expect(sanitized).toContain("这是紧跟在表格后的正文，里面有一个 | 符号。");
    expect(sanitized).not.toContain("这是紧跟在表格后的正文，里面有一个 | 符号。\n```");

    const chunks = splitMarkdownGreedy(md, { maxChars: 2000 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toContain("前文说明：\n\n| 列1 | 列2 |\n|:--|--:|\n| a | b |\n\n这是紧跟在表格后的正文");
  });

  test("preserves balanced parentheses in URLs for both http(s) links/images and non-http links", () => {
    const md = [
      "Wiki: ![Diagram](https://en.wikipedia.org/wiki/Function_(mathematics)) and [nested](https://example.com/a(b(c))_(d)).",
      "Local: [fn](file:///tmp/foo_(1).ts) and ![pic](assets/fig_(2).png).",
    ].join("\n\n");

    const sanitized = sanitizeMarkdownForFeishuCard(md);
    expect(sanitized).toBe([
      "Wiki: [图片: Diagram](https://en.wikipedia.org/wiki/Function_(mathematics)) and [nested](https://example.com/a(b(c))_(d)).",
      "Local: fn (`file:///tmp/foo_(1).ts`) and pic (`assets/fig_(2).png`).",
    ].join("\n\n"));
  });
});

describe("sanitizeFeishuCard", () => {
  test("non-mutatingly clones and sanitizes nested markdown elements while leaving non-markdown fields untouched", () => {
    const original = {
      schema: "2.0",
      header: { title: { tag: "plain_text", content: "Title <raw> ![img](https://example.com/h.png)" }, template: "blue" },
      body: {
        elements: [
          { tag: "markdown", content: "Top <script> ![top](https://example.com/t.png)" },
          {
            tag: "collapsible_panel",
            header: { title: { tag: "plain_text", content: "思考 · <raw>" } },
            elements: [{ tag: "markdown", content: "Think <int> ![p](https://example.com/p.png)" }],
          },
          {
            tag: "column_set",
            columns: [
              { tag: "column", elements: [{ tag: "markdown", content: "Col <tag>" }] },
              { tag: "column", elements: [{ tag: "button", text: { tag: "plain_text", content: "<btn>" } }] },
            ],
          },
          {
            tag: "form",
            name: "f",
            elements: [
              { tag: "markdown", content: "Form <field>" },
              { tag: "input", name: "q", default_value: "<keep_input>" },
            ],
          },
          { tag: "div", text: { tag: "plain_text", content: "Div <raw>" } },
        ],
      },
    };
    const snapshot = structuredClone(original);
    const sanitized = sanitizeFeishuCard(original);

    // Non-mutating: caller's shared card stays raw (for Telegram).
    expect(original).toEqual(snapshot);

    // Non-markdown elements stay untouched.
    expect(sanitized.header.title.content).toBe("Title <raw> ![img](https://example.com/h.png)");
    const els = sanitized.body.elements;
    expect((els[1] as { header: { title: { content: string } } }).header.title.content).toBe("思考 · <raw>");
    expect((els[2] as { columns: Array<{ elements: Array<{ text: { content: string } }> }> }).columns[1]!.elements[0]!.text.content).toBe("<btn>");
    expect((els[3] as { elements: Array<{ default_value?: string }> }).elements[1]!.default_value).toBe("<keep_input>");
    expect((els[4] as { text: { content: string } }).text.content).toBe("Div <raw>");

    // Nested markdown elements are sanitized.
    expect((els[0] as { content: string }).content).toBe("Top &lt;script> [图片: top](https://example.com/t.png)");
    expect((els[1] as { elements: Array<{ content: string }> }).elements[0]!.content).toBe("Think &lt;int> [图片: p](https://example.com/p.png)");
    expect((els[2] as { columns: Array<{ elements: Array<{ content: string }> }> }).columns[0]!.elements[0]!.content).toBe("Col &lt;tag>");
    expect((els[3] as { elements: Array<{ content: string }> }).elements[0]!.content).toBe("Form &lt;field>");
  });
});
