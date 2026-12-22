// Structure-aware greedy Markdown chunking and safe tail-slicing.
// Ensures every produced chunk is independently valid Markdown:
// - Intact tables and fenced code blocks are kept whole when they fit a chunk.
// - Oversized GFM tables split strictly on row boundaries and repeat header + separator on every continuation chunk.
// - Oversized fenced code blocks split strictly on line boundaries and close/reopen their fence cleanly across chunks.
// - Optional per-chunk table cap protects Feishu Card JSON 2.0's per-card table limit.

export interface MarkdownSplitOptions {
  maxChars?: number;
  /** Optional cap on GFM tables per chunk (Feishu Card 2.0 rejects/breaks >5 tables in one card). */
  maxTablesPerChunk?: number;
}

type MdBlock =
  | { kind: "code"; fenceChar: "`" | "~"; fenceLen: number; info: string; lines: string[]; closed: boolean }
  | { kind: "table"; header: string; separator: string; rows: string[] }
  | { kind: "text"; lines: string[]; isHeadingOnly: boolean };

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const SINGLE_COL_TABLE_SEP_RE = /^\s*\|\s*:?-{3,}:?\s*\|\s*$/;
const HEADING_RE = /^ {0,3}#{1,6}\s+\S/;

function isTableSeparator(line: string): boolean {
  return TABLE_SEP_RE.test(line) || SINGLE_COL_TABLE_SEP_RE.test(line);
}

function looksLikeTableRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.includes("|")) return false;
  // Exclude blockquotes and horizontal rules.
  if (trimmed.startsWith(">")) return false;
  return true;
}

function isFenceClose(line: string, fenceChar: "`" | "~", fenceLen: number): boolean {
  const trimmed = line.trimEnd();
  const match = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(trimmed);
  if (!match) return false;
  const run = match[1]!;
  return run[0] === fenceChar && run.length >= fenceLen;
}

function safeSlicePrefix(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  // Never split a UTF-16 surrogate pair.
  if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function splitLongLine(line: string, maxChars: number): string[] {
  if (line.length <= maxChars) return [line];
  const out: string[] = [];
  let rest = line;
  const limit = Math.max(16, maxChars);
  while (rest.length > limit) {
    let cut = limit;
    // Prefer a natural break point in the latter half of the slice.
    const minBreak = Math.floor(limit * 0.55);
    for (let i = limit; i >= minBreak; i--) {
      const ch = rest[i - 1];
      if (ch === " " || ch === "\t" || ch === "，" || ch === "。" || ch === "、" || ch === ";" || ch === ",") {
        cut = i;
        break;
      }
    }
    const piece = safeSlicePrefix(rest, cut);
    if (!piece) break;
    out.push(piece);
    rest = rest.slice(piece.length);
  }
  if (rest.length > 0) out.push(rest);
  return out;
}

/** Parse Markdown into structural blocks (fenced code blocks, GFM tables, and paragraph/text blocks). */
function parseMarkdownBlocks(raw: string): MdBlock[] {
  const normalized = raw.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Skip blank lines between blocks (normalized to "\n\n" when rejoining).
    if (line.trim() === "") {
      i += 1;
      continue;
    }

    // 1. Fenced code block.
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const run = fenceMatch[1]!;
      const fenceChar = run[0] as "`" | "~";
      const fenceLen = run.length;
      const info = (fenceMatch[2] ?? "").trimEnd();
      // CommonMark: backtick info strings cannot contain backticks.
      if (!(fenceChar === "`" && info.includes("`"))) {
        const body: string[] = [];
        let closed = false;
        i += 1;
        while (i < lines.length) {
          const cur = lines[i]!;
          if (isFenceClose(cur, fenceChar, fenceLen)) {
            closed = true;
            i += 1;
            break;
          }
          body.push(cur);
          i += 1;
        }
        blocks.push({ kind: "code", fenceChar, fenceLen, info, lines: body, closed });
        continue;
      }
    }

    // 2. GFM table: header row + separator row + 0..N body rows.
    if (i + 1 < lines.length && looksLikeTableRow(line) && isTableSeparator(lines[i + 1]!)) {
      const header = line;
      const separator = lines[i + 1]!;
      const rows: string[] = [];
      i += 2;
      while (i < lines.length) {
        const cur = lines[i]!;
        if (!looksLikeTableRow(cur)) break;
        if (FENCE_OPEN_RE.test(cur)) break;
        rows.push(cur);
        i += 1;
      }
      blocks.push({ kind: "table", header, separator, rows });
      continue;
    }

    // 3. Heading or regular paragraph/list/blockquote block.
    const textLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const cur = lines[i]!;
      if (cur.trim() === "") break;
      if (FENCE_OPEN_RE.test(cur)) break;
      if (i + 1 < lines.length && looksLikeTableRow(cur) && isTableSeparator(lines[i + 1]!)) break;
      // Start a new block at headings so headings can stay attached to what follows rather than trailing.
      if (HEADING_RE.test(cur) && textLines.length > 0) break;
      textLines.push(cur);
      i += 1;
    }
    const isHeadingOnly = textLines.length === 1 && HEADING_RE.test(textLines[0]!);
    blocks.push({ kind: "text", lines: textLines, isHeadingOnly });
  }

  return blocks;
}

function renderBlock(block: MdBlock): string {
  if (block.kind === "code") {
    const fence = block.fenceChar.repeat(block.fenceLen);
    const open = `${fence}${block.info}`;
    if (block.lines.length === 0) return `${open}\n${fence}`;
    return `${open}\n${block.lines.join("\n")}\n${fence}`;
  }
  if (block.kind === "table") {
    if (block.rows.length === 0) return `${block.header}\n${block.separator}`;
    return `${block.header}\n${block.separator}\n${block.rows.join("\n")}`;
  }
  return block.lines.join("\n");
}

function blockTableCount(block: MdBlock): number {
  return block.kind === "table" ? 1 : 0;
}

/**
 * Greedily pack Markdown into chunks of at most `maxChars` characters,
 * preserving valid GFM tables (repeating header + separator when split)
 * and properly closed fenced code blocks on every chunk.
 */
export function splitMarkdownGreedy(text: string, options: MarkdownSplitOptions = {}): string[] {
  const maxChars = Math.max(64, options.maxChars ?? 3500);
  const maxTables = options.maxTablesPerChunk && options.maxTablesPerChunk > 0
    ? options.maxTablesPerChunk
    : Number.POSITIVE_INFINITY;

  if (!text) return [""];

  const blocks = parseMarkdownBlocks(text);
  if (blocks.length === 0) return [text.length <= maxChars ? text : safeSlicePrefix(text, maxChars)];

  // Fast path: whole text fits within limits AND has no unclosed code fence.
  const totalTables = blocks.reduce((acc, b) => acc + blockTableCount(b), 0);
  const hasUnclosedFence = blocks.some((b) => b.kind === "code" && !b.closed);
  if (text.length <= maxChars && totalTables <= maxTables && !hasUnclosedFence) {
    return [text];
  }

  const pages: string[] = [];
  let curParts: string[] = [];
  let curLen = 0;
  let curTables = 0;

  const flush = (): void => {
    if (curParts.length === 0) return;
    pages.push(curParts.join("\n\n"));
    curParts = [];
    curLen = 0;
    curTables = 0;
  };

  const canAppend = (pieceLen: number, tables: number): boolean => {
    if (curParts.length === 0) return pieceLen <= maxChars && tables <= maxTables;
    return curLen + 2 + pieceLen <= maxChars && curTables + tables <= maxTables;
  };

  const appendPart = (piece: string, tables: number): void => {
    if (curParts.length > 0) curLen += 2;
    curParts.push(piece);
    curLen += piece.length;
    curTables += tables;
  };

  const emitTable = (block: Extract<MdBlock, { kind: "table" }>): void => {
    const whole = renderBlock(block);
    if (canAppend(whole.length, 1)) {
      appendPart(whole, 1);
      return;
    }
    // If the entire table fits cleanly on a fresh page, move it intact rather than splitting.
    if (whole.length <= maxChars) {
      flush();
      appendPart(whole, 1);
      return;
    }

    // Oversized table: split strictly on row boundaries and repeat header + separator on every chunk.
    const prefix = `${block.header}\n${block.separator}`;
    if (block.rows.length === 0) {
      flush();
      appendPart(safeSlicePrefix(prefix, maxChars), 1);
      return;
    }

    let rowIndex = 0;
    while (rowIndex < block.rows.length) {
      const firstRow = block.rows[rowIndex]!;
      const minNeeded = prefix.length + 1 + firstRow.length;

      // Never leave a dangling table header with 0 rows on the current page.
      if (curParts.length > 0 && !canAppend(minNeeded, 1)) {
        flush();
      }
      const available = curParts.length === 0 ? maxChars : maxChars - curLen - 2;

      // Single giant row that exceeds maxChars even alone with header: slice safely.
      if (minNeeded > available) {
        if (curParts.length > 0) {
          flush();
          continue;
        }
        const rowBudget = Math.max(16, maxChars - prefix.length - 2);
        const sliced = safeSlicePrefix(firstRow, rowBudget);
        const closedRow = sliced.trimEnd().endsWith("|") ? sliced : `${sliced} |`;
        appendPart(`${prefix}\n${closedRow}`, 1);
        flush();
        rowIndex += 1;
        continue;
      }

      const chunkRows: string[] = [firstRow];
      let chunkLen = minNeeded;
      rowIndex += 1;

      while (rowIndex < block.rows.length) {
        const nextRow = block.rows[rowIndex]!;
        if (chunkLen + 1 + nextRow.length > available) break;
        chunkRows.push(nextRow);
        chunkLen += 1 + nextRow.length;
        rowIndex += 1;
      }

      appendPart(`${prefix}\n${chunkRows.join("\n")}`, 1);
      if (rowIndex < block.rows.length) {
        flush();
      }
    }
  };

  const emitCode = (block: Extract<MdBlock, { kind: "code" }>): void => {
    const whole = renderBlock(block);
    if (canAppend(whole.length, 0)) {
      appendPart(whole, 0);
      return;
    }
    if (whole.length <= maxChars) {
      flush();
      appendPart(whole, 0);
      return;
    }

    // Oversized fenced code block: close fence on upper chunk and reopen with same language on lower chunk.
    const fence = block.fenceChar.repeat(block.fenceLen);
    const open = `${fence}${block.info}`;
    const overhead = open.length + 1 + 1 + fence.length; // open + "\n" + ... + "\n" + fence
    const lineBudget = Math.max(16, maxChars - overhead);

    // Pre-split any single line that alone exceeds lineBudget.
    const safeLines: string[] = [];
    for (const line of block.lines) {
      if (line.length <= lineBudget) safeLines.push(line);
      else safeLines.push(...splitLongLine(line, lineBudget));
    }

    let lineIdx = 0;
    while (lineIdx < safeLines.length) {
      const firstLine = safeLines[lineIdx]!;
      const minNeeded = overhead + firstLine.length;
      if (curParts.length > 0 && !canAppend(minNeeded, 0)) {
        flush();
      }
      const available = curParts.length === 0 ? maxChars : maxChars - curLen - 2;
      const chunkLines: string[] = [firstLine];
      let chunkLen = minNeeded;
      lineIdx += 1;

      while (lineIdx < safeLines.length) {
        const nextLine = safeLines[lineIdx]!;
        if (chunkLen + 1 + nextLine.length > available) break;
        chunkLines.push(nextLine);
        chunkLen += 1 + nextLine.length;
        lineIdx += 1;
      }

      appendPart(`${open}\n${chunkLines.join("\n")}\n${fence}`, 0);
      if (lineIdx < safeLines.length) {
        flush();
      }
    }
  };

  const emitText = (block: Extract<MdBlock, { kind: "text" }>): void => {
    const whole = renderBlock(block);
    if (canAppend(whole.length, 0)) {
      appendPart(whole, 0);
      return;
    }
    if (whole.length <= maxChars) {
      flush();
      appendPart(whole, 0);
      return;
    }

    // Oversized paragraph/list block: split greedily on line boundaries, then safe character slices.
    const safeLines: string[] = [];
    for (const line of block.lines) {
      if (line.length <= maxChars) safeLines.push(line);
      else safeLines.push(...splitLongLine(line, maxChars));
    }

    let lineIdx = 0;
    while (lineIdx < safeLines.length) {
      const firstLine = safeLines[lineIdx]!;
      if (curParts.length > 0 && !canAppend(firstLine.length, 0)) {
        flush();
      }
      const available = curParts.length === 0 ? maxChars : maxChars - curLen - 2;
      const chunkLines: string[] = [firstLine];
      let chunkLen = firstLine.length;
      lineIdx += 1;

      while (lineIdx < safeLines.length) {
        const nextLine = safeLines[lineIdx]!;
        if (chunkLen + 1 + nextLine.length > available) break;
        chunkLines.push(nextLine);
        chunkLen += 1 + nextLine.length;
        lineIdx += 1;
      }

      appendPart(chunkLines.join("\n"), 0);
      if (lineIdx < safeLines.length) {
        flush();
      }
    }
  };

  for (let idx = 0; idx < blocks.length; idx++) {
    const block = blocks[idx]!;

    // Avoid orphan headings at the bottom of a page if the heading + following block (whole when it fits a page,
    // or its minimum atomic prefix when oversized) cannot fit in the remaining space of the current page.
    if (block.kind === "text" && block.isHeadingOnly && curParts.length > 0 && idx + 1 < blocks.length) {
      const headingText = renderBlock(block);
      const next = blocks[idx + 1]!;
      const nextWholeLen = renderBlock(next).length;
      const nextMinLen = next.kind === "table"
        ? next.header.length + 1 + next.separator.length + (next.rows[0] ? 1 + next.rows[0].length : 0)
        : next.kind === "code"
          ? next.fenceLen * 2 + next.info.length + 2 + (next.lines[0]?.length ?? 0)
          : (next.lines[0]?.length ?? 0);
      const nextNeeded = nextWholeLen <= maxChars ? nextWholeLen : nextMinLen;
      const nextTables = blockTableCount(next);
      if (!canAppend(headingText.length + 2 + nextNeeded, nextTables)) {
        flush();
      }
    }

    if (block.kind === "table") emitTable(block);
    else if (block.kind === "code") emitCode(block);
    else emitText(block);
  }

  flush();
  return pages.length > 0 ? pages : [""];
}

/**
 * Extract a Markdown-safe tail preview (for live streaming updates) that never leaves
 * broken tables without headers or unclosed code fences.
 */
export function tailMarkdownSafe(text: string, maxChars = 1200, options: { maxTables?: number } = {}): string {
  if (!text) return "";
  const budget = Math.max(80, maxChars);
  const chunks = splitMarkdownGreedy(text, {
    maxChars: budget,
    ...(options.maxTables ? { maxTablesPerChunk: options.maxTables } : {}),
  });
  if (chunks.length <= 1) return chunks[0] ?? "";
  const last = chunks[chunks.length - 1]!;
  // Prefix ellipsis only when it still fits safely.
  return last.length + 2 <= budget ? `…\n${last}` : last;
}
