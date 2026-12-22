import { describe, expect, test } from "bun:test";
import { createCardBuilders } from "../server/cards.js";
import type { CardAction } from "../server/contracts.js";
import {
  renderCardForTelegram,
  renderMarkdownToTelegramHtml,
  STREAMING_TAIL_PREFIX,
  TELEGRAM_HTML_LIMIT,
  truncateTelegramHtml,
} from "../server/telegram-render.js";

function assertBalancedHtmlTags(html: string): void {
  const stack: string[] = [];
  const tagRegex = /<(\/?)([a-zA-Z]+)(?:\s[^>]*)?>/g;
  for (const match of html.matchAll(tagRegex)) {
    const isClose = match[1] === "/";
    const tag = match[2]!.toLowerCase();
    if (!isClose) {
      stack.push(tag);
    } else {
      const top = stack.pop();
      expect(top, `unexpected closing tag </${tag}> in: ${html}`).toBe(tag);
    }
  }
  expect(stack, `unclosed tags remaining in: ${html}`).toEqual([]);
}

describe("renderMarkdownToTelegramHtml", () => {
  test("escapes HTML and renders code blocks, inline code, bold, and safe http/https links", () => {
    const input = [
      "Hello <world> & \"friends\" **bold_snake_case**",
      "Inline `a < b & **not bold**` and snake_case_ident",
      "Good: [docs](https://example.com/a?b=1&c=2) and [local](http://127.0.0.1:8080/x)",
      "Bad: [xss](javascript:alert(1)) and [data](data:text/html,hi) and [tg](tg://user?id=1)",
      "```ts",
      "const x = a < b && c > d;",
      "```",
    ].join("\n");

    const html = renderMarkdownToTelegramHtml(input);
    expect(html).toContain("Hello &lt;world&gt; &amp; \"friends\" <b>bold_snake_case</b>");
    expect(html).toContain("<code>a &lt; b &amp; **not bold**</code>");
    expect(html).toContain("snake_case_ident");
    expect(html).not.toContain("<i>");
    expect(html).toContain('<a href="https://example.com/a?b=1&amp;c=2">docs</a>');
    expect(html).toContain('<a href="http://127.0.0.1:8080/x">local</a>');
    expect(html).not.toContain('<a href="javascript:');
    expect(html).toContain("[xss](javascript:alert(1))");
    expect(html).not.toContain('<a href="data:');
    expect(html).not.toContain('<a href="tg:');
    expect(html).toContain("<pre><code>const x = a &lt; b &amp;&amp; c &gt; d;</code></pre>");
    assertBalancedHtmlTags(html);
  });

  test("renders GFM Markdown tables outside code blocks as CJK-aligned <pre> blocks", () => {
    const input = [
      "性能对比：",
      "",
      "| 模块 | 延迟 | 状态 |",
      "| --- | ---: | --- |",
      "| core | 12ms | <ok> |",
      "| 网关 | 105ms | good |",
      "",
      "```md",
      "| not | a_table |",
      "| --- | --- |",
      "```",
    ].join("\n");

    const html = renderMarkdownToTelegramHtml(input);
    expect(html).toContain("<pre>");
    expect(html).toContain("模块");
    expect(html).toContain("105ms");
    expect(html).toContain("&lt;ok&gt;");
    expect(html).toContain("<pre><code>| not | a_table |\n| --- | --- |</code></pre>");
    assertBalancedHtmlTags(html);
  });

  test("handles CommonMark fenced code blocks: empty, tilde, longer close, and inline triple backticks", () => {
    const input = [
      "Empty:",
      "```",
      "```",
      "",
      "  ~~~py",
      "x = 1",
      "  ~~~~  ",
      "",
      "Inline ```foo``` should not open a multiline fence",
      "Next **bold** line",
    ].join("\n");
    const html = renderMarkdownToTelegramHtml(input);
    expect(html).toContain("<pre><code></code></pre>");
    expect(html).toContain("<pre><code>x = 1</code></pre>");
    expect(html).toContain("Next <b>bold</b> line");
    assertBalancedHtmlTags(html);
  });

  test("does not split table cells on pipes inside inline code spans or escaped pipes", () => {
    const input = [
      "| Expr | Note |",
      "| --- | --- |",
      "| `a | b` | escaped \\| ok |",
      "| 👍🏽 | ok |",
    ].join("\n");
    const html = renderMarkdownToTelegramHtml(input);
    expect(html).toContain("`a | b`");
    expect(html).toContain("escaped | ok");
    assertBalancedHtmlTags(html);
  });

  test("renders headings with multiple bold spans without leaving middle text unbolded", () => {
    const single = renderMarkdownToTelegramHtml("# **OnlyBold**");
    expect(single).toBe("<b>OnlyBold</b>");
    const multi = renderMarkdownToTelegramHtml("# **A** and **B**");
    expect(multi).toBe("<b><b>A</b> and <b>B</b></b>");
    assertBalancedHtmlTags(multi);
  });

  test("renders nested inline code inside Markdown links without leaking placeholder NUL bytes", () => {
    const html = renderMarkdownToTelegramHtml("Call [`fetch`](https://example.com) and [`a < b`](https://example.com/q)");
    expect(html).toBe(
      'Call <a href="https://example.com"><code>fetch</code></a> and <a href="https://example.com/q"><code>a &lt; b</code></a>',
    );
    expect(html).not.toContain("\0");
    assertBalancedHtmlTags(html);
  });
});

describe("truncateTelegramHtml", () => {
  test("truncates to <= 4096 chars and closes all opened tags in LIFO order", () => {
    const longInner = "<b>bold <a href=\"https://example.com\">link &amp; text " + "x".repeat(4500) + "</a></b>";
    const full = `<blockquote expandable><b>Panel</b>\n${longInner}</blockquote>`;
    const truncated = truncateTelegramHtml(full, TELEGRAM_HTML_LIMIT);
    expect(truncated.length).toBeLessThanOrEqual(TELEGRAM_HTML_LIMIT);
    expect(truncated.endsWith("…</a></b></blockquote>")).toBe(true);
    assertBalancedHtmlTags(truncated);
  });
});

describe("renderCardForTelegram", () => {
  const cards = createCardBuilders();

  test("renders header, collapsible_panel as expandable blockquote, table as monospace pre, and hr", () => {
    const card = {
      schema: "2.0",
      header: {
        title: { tag: "plain_text", content: "测试标题 <1>" },
        subtitle: { tag: "plain_text", content: "副标题 & 说明" },
      },
      body: {
        elements: [
          {
            tag: "collapsible_panel",
            header: { title: { tag: "plain_text", content: "思考 · 12 字" } },
            elements: [{ tag: "markdown", content: "先分析 **问题** & <tag>" }],
          },
          { tag: "hr" },
          {
            tag: "table",
            columns: [
              { name: "c0", display_name: "指标" },
              { name: "c1", display_name: "数值" },
            ],
            rows: [{ c0: "latency", c1: "42ms" }],
          },
        ],
      },
    };
    const rendered = renderCardForTelegram(card, () => "c:1");
    expect(rendered.html).toContain("<b>测试标题 &lt;1&gt;</b>");
    expect(rendered.html).toContain("<i>副标题 &amp; 说明</i>");
    expect(rendered.html).toContain("<blockquote expandable><b>思考 · 12 字</b>\n先分析 <b>问题</b> &amp; &lt;tag&gt;</blockquote>");
    expect(rendered.html).toContain("──────────");
    expect(rendered.html).toContain("<pre>");
    expect(rendered.html).toContain("latency");
    expect(rendered.html).toContain("42ms");
    assertBalancedHtmlTags(rendered.html);
  });

  test("renders quotes inside collapsible_panel without nested <blockquote>", () => {
    const card = {
      schema: "2.0",
      body: {
        elements: [
          {
            tag: "collapsible_panel",
            header: { title: { tag: "plain_text", content: "思考" } },
            elements: [{ tag: "markdown", content: "> first **quote**\n> second\n\nnormal" }],
          },
        ],
      },
    };
    const rendered = renderCardForTelegram(card, () => "c:1");
    expect(rendered.html).toStartWith("<blockquote expandable>");
    expect(rendered.html.slice("<blockquote expandable>".length)).not.toContain("<blockquote>");
    expect(rendered.html).toContain("┃ first <b>quote</b>\n┃ second");
    assertBalancedHtmlTags(rendered.html);
  });

  test("applies streaming tail window when isRunning is true and body exceeds 3300 chars", () => {
    const bodyText = "HEAD_MARKER " + "A".repeat(3600) + " TAIL_MARKER";
    const card = {
      schema: "2.0",
      header: { title: { tag: "plain_text", content: "praxis · 进行中" } },
      body: {
        elements: [
          { tag: "markdown", content: "> 正在回复 · 1 次工具调用 · 5s" },
          { tag: "markdown", content: bodyText },
        ],
      },
    };
    const rendered = renderCardForTelegram(card, () => "c:1", { isRunning: true });
    expect(rendered.html).toContain(STREAMING_TAIL_PREFIX.trim());
    expect(rendered.html).toContain("TAIL_MARKER");
    expect(rendered.html).not.toContain("HEAD_MARKER");
    expect(rendered.html).toContain("<blockquote>正在回复 · 1 次工具调用 · 5s</blockquote>");
    expect(rendered.html.length).toBeLessThanOrEqual(TELEGRAM_HTML_LIMIT);
    assertBalancedHtmlTags(rendered.html);
  });

  test("generates <= 64-byte callback_data and packs buttons cleanly at 2-3 per row", () => {
    let seq = 0;
    const seenActions: CardAction[] = [];
    const card = cards.help("home", { pending: 0 });
    const rendered = renderCardForTelegram(card, (action) => {
      seq += 1;
      seenActions.push(action);
      return `c:${seq}`;
    });
    expect(seenActions.length).toBeGreaterThan(4);
    expect(rendered.inlineKeyboard.length).toBeGreaterThan(1);
    for (const row of rendered.inlineKeyboard) {
      expect(row.length).toBeGreaterThanOrEqual(1);
      expect(row.length).toBeLessThanOrEqual(3);
      for (const btn of row) {
        expect(Buffer.byteLength(btn.callback_data, "utf8")).toBeLessThanOrEqual(64);
      }
    }
    expect(rendered.replyMarkup).toBeDefined();
  });

  test("extracts single-choice question form with inline option buttons and reply instructions", () => {
    let seq = 0;
    const card = cards.decision({
      sessionId: "sess-12345678",
      decisionId: "dec-1",
      kind: "question",
      summary: "",
      paths: [],
      diff: "",
      questions: [
        {
          question: "Pick a target",
          header: "部署目标",
          options: [
            { label: "Staging", value: "stg", description: "测试环境" },
            { label: "Prod", value: "prod", description: "生产环境" },
          ],
          multi: false,
        },
      ],
    });
    const picks: Array<{ fieldName: string; value: string }> = [];
    const rendered = renderCardForTelegram(
      card,
      () => `c:${++seq}`,
      {
        registerFormPick: (pick) => {
          picks.push({ fieldName: pick.fieldName, value: pick.value });
          return `p:${picks.length}`;
        },
      },
    );
    expect(rendered.formSpec).toBeDefined();
    expect(rendered.formSpec?.sessionId).toBe("sess-12345678");
    expect(rendered.formSpec?.decisionId).toBe("dec-1");
    expect(rendered.formSpec?.fields).toHaveLength(1);
    expect(rendered.formSpec?.fields[0]).toMatchObject({
      name: "q0",
      kind: "select",
      altTextName: "q0t",
    });
    expect(picks).toEqual([
      { fieldName: "q0", value: "stg" },
      { fieldName: "q0", value: "prod" },
    ]);
    const allButtons = rendered.inlineKeyboard.flat();
    expect(allButtons.map((b) => b.text)).toEqual(["Staging", "Prod", "拒绝回答"]);
    expect(rendered.html).toContain("回复本条消息");
  });

  test("extracts multi-question and structured form fields without inline option shortcuts", () => {
    const card = cards.decision({
      sessionId: "sess-multi",
      decisionId: "dec-2",
      kind: "question",
      summary: "",
      paths: [],
      diff: "",
      questions: [
        {
          question: "Pick options",
          options: [{ label: "A" }, { label: "B" }],
          multi: true,
        },
        {
          question: "Explain why",
          multi: false,
        },
        {
          question: "Edit config",
          multi: false,
          fields: [
            { name: "port", label: "Port", type: "number", default: 8080, required: true },
            { name: "env", label: "Env", type: "select", default: "dev", options: [{ label: "Dev", value: "dev" }] },
          ],
        },
      ],
    });
    const rendered = renderCardForTelegram(card, () => "c:1");
    expect(rendered.formSpec?.fields.map((f) => f.name)).toEqual(["q0", "q1t", "q2f0", "q2f1"]);
    // Only the reject button should be emitted (not single-choice option buttons).
    expect(rendered.inlineKeyboard.flat().map((b) => b.text)).toEqual(["拒绝回答"]);
  });
});
