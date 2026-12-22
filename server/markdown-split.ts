// Structure-aware greedy Markdown chunking and safe tail-slicing.
// Ensures every produced chunk is independently valid Markdown:
// - Intact tables and fenced code blocks are kept whole when they fit a chunk.
// - Oversized GFM tables split strictly on row boundaries and repeat header + separator on every continuation chunk.
// - Oversized fenced code blocks split strictly on line boundaries and close/reopen their fence cleanly across chunks.
// - Optional per-chunk table cap protects Feishu Card JSON 2.0's per-card table limit.

export interface MarkdownSplitOptions {
  maxChars?: number;
  /** Optional UTF-8 byte budget per chunk (protects Feishu Card JSON 2.0 30 KB payload limit). */
  maxBytes?: number;
  /** Optional cap on GFM tables per chunk (Feishu Card 2.0 rejects/breaks >5 tables in one card). */
  maxTablesPerChunk?: number;
}

type MdBlock =
  | { kind: "code"; fenceChar: "`" | "~"; fenceLen: number; info: string; lines: string[]; closed: boolean }
  | { kind: "table"; header: string; separator: string; rows: string[]; needsBlankBefore?: boolean; needsBlankAfter?: boolean }
  | { kind: "text"; lines: string[]; isHeadingOnly: boolean };

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/;
const SINGLE_COL_TABLE_SEP_RE = /^\s*\|\s*:?-{2,}:?\s*\|\s*$/;
const HEADING_RE = /^ {0,3}#{1,6}\s+\S/;
const LIST_ITEM_RE = /^ {0,3}(?:[-*+]|\d+[.)])\s/;
const HR_RE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;

function isTableSeparator(line: string): boolean {
  return TABLE_SEP_RE.test(line) || SINGLE_COL_TABLE_SEP_RE.test(line);
}

function countUnescapedPipes(line: string): number {
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\" && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (line[i] === "|") count += 1;
  }
  return count;
}

function tableColumnCount(separator: string): number {
  let s = separator.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").length;
}

function looksLikeTableRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith(">")) return false;
  if (HEADING_RE.test(line) || LIST_ITEM_RE.test(line) || FENCE_OPEN_RE.test(line) || HR_RE.test(line)) {
    return false;
  }
  return countUnescapedPipes(trimmed) >= 1;
}

function isTableBodyRow(line: string, headerFramed: boolean, headerCols: number): boolean {
  if (!looksLikeTableRow(line)) return false;
  const trimmed = line.trim();
  const pipes = countUnescapedPipes(trimmed);
  if (headerCols <= 1) {
    return trimmed.startsWith("|") && trimmed.endsWith("|") && pipes >= 2;
  }
  if (headerFramed) {
    if (trimmed.startsWith("|")) return pipes >= Math.max(2, headerCols - 1);
    return pipes >= headerCols;
  }
  return pipes >= headerCols - 1;
}

function isFenceClose(line: string, fenceChar: "`" | "~", fenceLen: number): boolean {
  const trimmed = line.trimEnd();
  const match = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(trimmed);
  if (!match) return false;
  const run = match[1]!;
  return run[0] === fenceChar && run.length >= fenceLen;
}

export function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

function safeSlicePrefixBudget(
  text: string,
  maxChars: number,
  maxBytes = Number.POSITIVE_INFINITY,
): string {
  if (maxChars <= 0 || maxBytes <= 0 || !text) return "";
  let end = text.length <= maxChars ? text.length : maxChars;
  // Never split a UTF-16 surrogate pair.
  if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }
  if (maxBytes === Number.POSITIVE_INFINITY) return text.slice(0, end);
  const initial = text.slice(0, end);
  if (utf8Bytes(initial) <= maxBytes) return initial;

  let lo = 0;
  let hi = end;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (utf8Bytes(text.slice(0, mid)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo > 0 && text.charCodeAt(lo - 1) >= 0xd800 && text.charCodeAt(lo - 1) <= 0xdbff) {
    lo -= 1;
  }
  return text.slice(0, lo);
}

function splitLongLine(
  line: string,
  maxChars: number,
  maxBytes = Number.POSITIVE_INFINITY,
): string[] {
  const charLimit = Math.max(16, maxChars);
  const byteLimit = maxBytes === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : Math.max(16, maxBytes);
  if (line.length <= charLimit && utf8Bytes(line) <= byteLimit) return [line];
  const out: string[] = [];
  let rest = line;
  while (rest.length > charLimit || utf8Bytes(rest) > byteLimit) {
    const maxFit = safeSlicePrefixBudget(rest, charLimit, byteLimit);
    if (!maxFit) break;
    if (maxFit.length === rest.length) break;
    const limit = maxFit.length;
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
    const piece = safeSlicePrefixBudget(rest, cut, byteLimit);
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
      const needsBlankBefore = i > 0 && lines[i - 1]!.trim() !== "";
      const header = line;
      const separator = lines[i + 1]!;
      const headerFramed = header.trim().startsWith("|");
      const headerCols = tableColumnCount(separator);
      const rows: string[] = [];
      i += 2;
      while (i < lines.length) {
        const cur = lines[i]!;
        if (!isTableBodyRow(cur, headerFramed, headerCols)) break;
        rows.push(cur);
        i += 1;
      }
      const needsBlankAfter = i < lines.length && lines[i]!.trim() !== "";
      blocks.push({ kind: "table", header, separator, rows, needsBlankBefore, needsBlankAfter });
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
 * Greedily pack Markdown into chunks of at most `maxChars` characters and `maxBytes` UTF-8 bytes,
 * preserving valid GFM tables (repeating header + separator when split)
 * and properly closed fenced code blocks on every chunk.
 */
export function splitMarkdownGreedy(text: string, options: MarkdownSplitOptions = {}): string[] {
  const maxChars = Math.max(64, options.maxChars ?? 3500);
  const maxBytes = options.maxBytes && options.maxBytes > 0
    ? Math.max(16, options.maxBytes)
    : Number.POSITIVE_INFINITY;
  const maxTables = options.maxTablesPerChunk && options.maxTablesPerChunk > 0
    ? options.maxTablesPerChunk
    : Number.POSITIVE_INFINITY;

  if (!text) return [""];

  const blocks = parseMarkdownBlocks(text);
  if (blocks.length === 0) {
    return [text.length <= maxChars && utf8Bytes(text) <= maxBytes
      ? text
      : safeSlicePrefixBudget(text, maxChars, maxBytes)];
  }

  // Fast path: whole text fits within char & byte limits, has no unclosed code fence,
  // and every table already has surrounding blank lines.
  const totalTables = blocks.reduce((acc, b) => acc + blockTableCount(b), 0);
  const hasUnclosedFence = blocks.some((b) => b.kind === "code" && !b.closed);
  const hasTightTable = blocks.some((b) => b.kind === "table" && (b.needsBlankBefore || b.needsBlankAfter));
  if (text.length <= maxChars && utf8Bytes(text) <= maxBytes && totalTables <= maxTables && !hasUnclosedFence && !hasTightTable) {
    return [text];
  }

  const pages: string[] = [];
  let curParts: string[] = [];
  let curLen = 0;
  let curBytes = 0;
  let curTables = 0;

  const flush = (): void => {
    if (curParts.length === 0) return;
    pages.push(curParts.join("\n\n"));
    curParts = [];
    curLen = 0;
    curBytes = 0;
    curTables = 0;
  };

  const canAppend = (pieceLen: number, pieceBytes: number, tables: number): boolean => {
    if (curParts.length === 0) {
      return pieceLen <= maxChars && pieceBytes <= maxBytes && tables <= maxTables;
    }
    return curLen + 2 + pieceLen <= maxChars && curBytes + 2 + pieceBytes <= maxBytes && curTables + tables <= maxTables;
  };

  const appendPart = (piece: string, tables: number): void => {
    if (curParts.length > 0) {
      curLen += 2;
      curBytes += 2;
    }
    curParts.push(piece);
    curLen += piece.length;
    curBytes += utf8Bytes(piece);
    curTables += tables;
  };

  const availChars = (): number => (curParts.length === 0 ? maxChars : maxChars - curLen - 2);
  const availBytes = (): number => (curParts.length === 0 ? maxBytes : maxBytes - curBytes - 2);

  const emitTable = (block: Extract<MdBlock, { kind: "table" }>): void => {
    const whole = renderBlock(block);
    const wholeBytes = utf8Bytes(whole);
    if (canAppend(whole.length, wholeBytes, 1)) {
      appendPart(whole, 1);
      return;
    }
    // If the entire table fits cleanly on a fresh page, move it intact rather than splitting.
    if (whole.length <= maxChars && wholeBytes <= maxBytes) {
      flush();
      appendPart(whole, 1);
      return;
    }

    // Oversized table: split strictly on row boundaries and repeat header + separator on every chunk.
    const prefix = `${block.header}\n${block.separator}`;
    const prefixBytes = utf8Bytes(prefix);
    if (block.rows.length === 0) {
      flush();
      appendPart(safeSlicePrefixBudget(prefix, maxChars, maxBytes), 1);
      return;
    }

    let rowIndex = 0;
    while (rowIndex < block.rows.length) {
      const firstRow = block.rows[rowIndex]!;
      const firstRowBytes = utf8Bytes(firstRow);
      const minNeededChars = prefix.length + 1 + firstRow.length;
      const minNeededBytes = prefixBytes + 1 + firstRowBytes;

      // Never leave a dangling table header with 0 rows on the current page.
      if (curParts.length > 0 && !canAppend(minNeededChars, minNeededBytes, 1)) {
        flush();
      }
      const availableChars = availChars();
      const availableBytes = availBytes();

      // Single giant row that exceeds budget even alone with header: slice safely.
      if (minNeededChars > availableChars || minNeededBytes > availableBytes) {
        if (curParts.length > 0) {
          flush();
          continue;
        }
        const rowCharBudget = Math.max(16, maxChars - prefix.length - 3);
        const rowByteBudget = maxBytes === Number.POSITIVE_INFINITY
          ? Number.POSITIVE_INFINITY
          : Math.max(16, maxBytes - prefixBytes - 3);
        const sliced = safeSlicePrefixBudget(firstRow, rowCharBudget, rowByteBudget);
        const closedRow = sliced.trimEnd().endsWith("|") ? sliced : `${sliced} |`;
        appendPart(`${prefix}\n${closedRow}`, 1);
        flush();
        rowIndex += 1;
        continue;
      }

      const chunkRows: string[] = [firstRow];
      let chunkChars = minNeededChars;
      let chunkBytes = minNeededBytes;
      rowIndex += 1;

      while (rowIndex < block.rows.length) {
        const nextRow = block.rows[rowIndex]!;
        const nextRowBytes = utf8Bytes(nextRow);
        if (chunkChars + 1 + nextRow.length > availableChars || chunkBytes + 1 + nextRowBytes > availableBytes) break;
        chunkRows.push(nextRow);
        chunkChars += 1 + nextRow.length;
        chunkBytes += 1 + nextRowBytes;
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
    const wholeBytes = utf8Bytes(whole);
    if (canAppend(whole.length, wholeBytes, 0)) {
      appendPart(whole, 0);
      return;
    }
    if (whole.length <= maxChars && wholeBytes <= maxBytes) {
      flush();
      appendPart(whole, 0);
      return;
    }

    // Oversized fenced code block: close fence on upper chunk and reopen with same language on lower chunk.
    const fence = block.fenceChar.repeat(block.fenceLen);
    const open = `${fence}${block.info}`;
    const overheadChars = open.length + 1 + 1 + fence.length; // open + "\n" + ... + "\n" + fence
    const overheadBytes = utf8Bytes(open) + 2 + utf8Bytes(fence);
    const lineCharBudget = Math.max(16, maxChars - overheadChars);
    const lineByteBudget = maxBytes === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : Math.max(16, maxBytes - overheadBytes);

    // Pre-split any single line that alone exceeds line budget.
    const safeLines: string[] = [];
    for (const line of block.lines) {
      if (line.length <= lineCharBudget && utf8Bytes(line) <= lineByteBudget) safeLines.push(line);
      else safeLines.push(...splitLongLine(line, lineCharBudget, lineByteBudget));
    }

    let lineIdx = 0;
    while (lineIdx < safeLines.length) {
      const firstLine = safeLines[lineIdx]!;
      const firstLineBytes = utf8Bytes(firstLine);
      const minNeededChars = overheadChars + firstLine.length;
      const minNeededBytes = overheadBytes + firstLineBytes;
      if (curParts.length > 0 && !canAppend(minNeededChars, minNeededBytes, 0)) {
        flush();
      }
      const availableChars = availChars();
      const availableBytes = availBytes();
      const chunkLines: string[] = [firstLine];
      let chunkChars = minNeededChars;
      let chunkBytes = minNeededBytes;
      lineIdx += 1;

      while (lineIdx < safeLines.length) {
        const nextLine = safeLines[lineIdx]!;
        const nextLineBytes = utf8Bytes(nextLine);
        if (chunkChars + 1 + nextLine.length > availableChars || chunkBytes + 1 + nextLineBytes > availableBytes) break;
        chunkLines.push(nextLine);
        chunkChars += 1 + nextLine.length;
        chunkBytes += 1 + nextLineBytes;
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
    const wholeBytes = utf8Bytes(whole);
    if (canAppend(whole.length, wholeBytes, 0)) {
      appendPart(whole, 0);
      return;
    }
    if (whole.length <= maxChars && wholeBytes <= maxBytes) {
      flush();
      appendPart(whole, 0);
      return;
    }

    // Oversized paragraph/list block: split greedily on line boundaries, then safe character/byte slices.
    const safeLines: string[] = [];
    for (const line of block.lines) {
      if (line.length <= maxChars && utf8Bytes(line) <= maxBytes) safeLines.push(line);
      else safeLines.push(...splitLongLine(line, maxChars, maxBytes));
    }

    let lineIdx = 0;
    while (lineIdx < safeLines.length) {
      const firstLine = safeLines[lineIdx]!;
      const firstLineBytes = utf8Bytes(firstLine);
      if (curParts.length > 0 && !canAppend(firstLine.length, firstLineBytes, 0)) {
        flush();
      }
      const availableChars = availChars();
      const availableBytes = availBytes();
      const chunkLines: string[] = [firstLine];
      let chunkChars = firstLine.length;
      let chunkBytes = firstLineBytes;
      lineIdx += 1;

      while (lineIdx < safeLines.length) {
        const nextLine = safeLines[lineIdx]!;
        const nextLineBytes = utf8Bytes(nextLine);
        if (chunkChars + 1 + nextLine.length > availableChars || chunkBytes + 1 + nextLineBytes > availableBytes) break;
        chunkLines.push(nextLine);
        chunkChars += 1 + nextLine.length;
        chunkBytes += 1 + nextLineBytes;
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
      const headingBytes = utf8Bytes(headingText);
      const next = blocks[idx + 1]!;
      const nextWhole = renderBlock(next);
      const nextWholeBytes = utf8Bytes(nextWhole);
      const nextMinText = next.kind === "table"
        ? `${next.header}\n${next.separator}${next.rows[0] ? `\n${next.rows[0]}` : ""}`
        : next.kind === "code"
          ? `${next.fenceChar.repeat(next.fenceLen)}${next.info}\n${next.lines[0] ?? ""}\n${next.fenceChar.repeat(next.fenceLen)}`
          : (next.lines[0] ?? "");
      const fitsWhole = nextWhole.length <= maxChars && nextWholeBytes <= maxBytes;
      const nextNeededChars = fitsWhole ? nextWhole.length : nextMinText.length;
      const nextNeededBytes = fitsWhole ? nextWholeBytes : utf8Bytes(nextMinText);
      const nextTables = blockTableCount(next);
      if (!canAppend(headingText.length + 2 + nextNeededChars, headingBytes + 2 + nextNeededBytes, nextTables)) {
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

const FEISHU_FONT_COLORS = new Set([
  "red", "orange", "yellow", "green", "blue", "indigo", "purple",
  "grey", "gray", "wathet", "turquoise", "carmine", "violet", "lime",
  "black", "white",
]);
const FONT_OPEN_RE = /^<font\s+color\s*=\s*(?:'([a-zA-Z]+)'|"([a-zA-Z]+)")\s*>$/i;
const FONT_CLOSE_RE = /^<\/font\s*>$/i;
const AT_OPEN_RE = /^<at\s+id\s*=\s*(?:"([A-Za-z0-9_.-]+)"|'([A-Za-z0-9_.-]+)'|([A-Za-z0-9_.-]+))\s*>$/i;
const AT_CLOSE_RE = /^<\/at\s*>$/i;

function escapeInvalidTagsAndAngles(input: string): string {
  const escapePositions = new Set<number>();
  const stack: Array<{ kind: "font" | "at"; openPos: number }> = [];

  let i = 0;
  while (i < input.length) {
    if (input[i] !== "<") {
      i += 1;
      continue;
    }
    let closePos = -1;
    for (let j = i + 1; j < input.length; j++) {
      const ch = input[j]!;
      if (ch === "\n" || ch === "<") break;
      if (ch === ">") {
        closePos = j;
        break;
      }
    }
    if (closePos === -1) {
      escapePositions.add(i);
      i += 1;
      continue;
    }
    const token = input.slice(i, closePos + 1);
    const fontMatch = FONT_OPEN_RE.exec(token);
    if (fontMatch) {
      const color = (fontMatch[1] ?? fontMatch[2] ?? "").toLowerCase();
      if (FEISHU_FONT_COLORS.has(color)) {
        stack.push({ kind: "font", openPos: i });
        i = closePos + 1;
        continue;
      }
    }
    if (FONT_CLOSE_RE.test(token)) {
      if (stack.length > 0 && stack[stack.length - 1]!.kind === "font") {
        stack.pop();
      } else {
        escapePositions.add(i);
      }
      i = closePos + 1;
      continue;
    }
    if (AT_OPEN_RE.test(token)) {
      stack.push({ kind: "at", openPos: i });
      i = closePos + 1;
      continue;
    }
    if (AT_CLOSE_RE.test(token)) {
      if (stack.length > 0 && stack[stack.length - 1]!.kind === "at") {
        stack.pop();
      } else {
        escapePositions.add(i);
      }
      i = closePos + 1;
      continue;
    }
    escapePositions.add(i);
    i += 1;
  }

  for (const unclosed of stack) {
    escapePositions.add(unclosed.openPos);
  }
  if (escapePositions.size === 0) return input;

  let out = "";
  let last = 0;
  const sorted = [...escapePositions].sort((a, b) => a - b);
  for (const pos of sorted) {
    if (pos > last) out += input.slice(last, pos);
    out += "&lt;";
    last = pos + 1;
  }
  if (last < input.length) out += input.slice(last);
  return out;
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) backslashes += 1;
  return (backslashes & 1) === 1;
}

function rewriteMarkdownLinksAndImages(
  input: string,
  holdCode: (raw: string) => string,
): string {
  let out = "";
  let p = 0;
  let plainStart = 0;

  while (p < input.length) {
    const ch = input[p]!;
    let bang = "";
    let labelStart = -1;
    if (ch === "!" && input[p + 1] === "[" && !isEscapedAt(input, p)) {
      bang = "!";
      labelStart = p + 2;
    } else if (ch === "[" && !isEscapedAt(input, p)) {
      labelStart = p + 1;
    } else {
      p += 1;
      continue;
    }

    let labelEnd = -1;
    let bracketDepth = 1;
    for (let j = labelStart; j < input.length; j++) {
      const c = input[j]!;
      if (c === "\n" || c === "\r") break;
      if (c === "\\" && j + 1 < input.length) {
        j += 1;
        continue;
      }
      if (c === "[") bracketDepth += 1;
      else if (c === "]") {
        bracketDepth -= 1;
        if (bracketDepth === 0) {
          labelEnd = j;
          break;
        }
      }
    }

    if (labelEnd === -1 || input[labelEnd + 1] !== "(") {
      p += 1;
      continue;
    }

    // Scan URL destination with balanced parentheses so URLs like Function_(mathematics) stay intact.
    const urlStart = labelEnd + 2;
    let urlEnd = -1;
    let parenDepth = 1;
    for (let k = urlStart; k < input.length; k++) {
      const c = input[k]!;
      if (c === "\n" || c === "\r") break;
      if (c === "\\" && k + 1 < input.length) {
        k += 1;
        continue;
      }
      if (c === "(") parenDepth += 1;
      else if (c === ")") {
        parenDepth -= 1;
        if (parenDepth === 0) {
          urlEnd = k;
          break;
        }
      }
    }

    if (urlEnd === -1 || urlEnd === urlStart) {
      p += 1;
      continue;
    }

    const full = input.slice(p, urlEnd + 1);
    const label = input.slice(labelStart, labelEnd);
    const url = input.slice(urlStart, urlEnd);
    const trimmed = url.trim();

    let replacement: string;
    if (bang === "!") {
      if (/^https?:\/\//i.test(trimmed)) {
        const alt = label.trim();
        replacement = alt ? `[图片: ${alt}](${trimmed})` : `[图片](${trimmed})`;
      } else if (/^img_v\d+_[A-Za-z0-9_-]+$/i.test(trimmed)) {
        replacement = full;
      } else {
        const alt = label.trim();
        replacement = alt ? `${alt} (${holdCode(`\`${trimmed}\``)})` : holdCode(`\`${trimmed}\``);
      }
    } else if (/^https?:\/\//i.test(trimmed)) {
      replacement = full;
    } else {
      const textLabel = label.trim();
      replacement = textLabel ? `${textLabel} (${holdCode(`\`${trimmed}\``)})` : holdCode(`\`${trimmed}\``);
    }

    if (p > plainStart) out += input.slice(plainStart, p);
    out += replacement;
    p = urlEnd + 1;
    plainStart = p;
  }

  if (plainStart < input.length) out += input.slice(plainStart);
  return out;
}

function sanitizeNonCodeMarkdown(text: string): string {
  if (!text) return "";
  // Choose a marker guaranteed not to collide with user text.
  let marker = "\uE000IC";
  while (text.includes(marker)) marker += "_";

  const codeSpans: string[] = [];
  const holdCode = (raw: string): string => {
    const idx = codeSpans.length;
    codeSpans.push(raw);
    return `${marker}${idx}${marker}`;
  };

  // Mask inline code spans (`...`, ``...``, etc.) so code literals stay untouched.
  let masked = "";
  let i = 0;
  let plainStart = 0;
  while (i < text.length) {
    if (text[i] === "`") {
      let ticks = 1;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks += 1;
      let j = i + ticks;
      let found = -1;
      while (j < text.length) {
        if (text[j] === "`") {
          let closeTicks = 1;
          while (j + closeTicks < text.length && text[j + closeTicks] === "`") closeTicks += 1;
          if (closeTicks === ticks) {
            found = j + closeTicks;
            break;
          }
          j += closeTicks;
        } else {
          j += 1;
        }
      }
      if (found !== -1) {
        if (i > plainStart) masked += text.slice(plainStart, i);
        masked += holdCode(text.slice(i, found));
        i = found;
        plainStart = i;
        continue;
      }
      i += ticks;
    } else {
      i += 1;
    }
  }
  if (plainStart < text.length) masked += text.slice(plainStart);

  // Rewrite external http(s) image syntax to links (Feishu Card 2.0 only accepts uploaded img_keys),
  // keep valid Feishu img_v2_/img_v3_ keys intact, and convert non-http(s) links/images to plain text.
  masked = rewriteMarkdownLinksAndImages(masked, holdCode);

  // Neutralize raw HTML-like angle brackets and malformed/unclosed/stray <font> or <at> tags.
  masked = escapeInvalidTagsAndAngles(masked);

  // Restore inline code spans.
  const restoreRe = new RegExp(`${marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\d+)${marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "g");
  return masked.replace(restoreRe, (_m, idx: string) => codeSpans[Number(idx)] ?? "");
}

/**
 * Sanitize Markdown for Feishu Card JSON 2.0 so strict card validators do not reject with 230099:
 * - Optionally converts every GFM table into a fenced ```text block (`tablesAsCode: true`).
 * - Neutralizes raw HTML-like angle brackets outside inline code and Feishu's <font>/<at> tags.
 * - Converts non-http(s):// Markdown links into `label (`url`)`.
 */
export function sanitizeMarkdownForFeishuCard(
  md: string,
  options?: { tablesAsCode?: boolean },
): string {
  if (!md) return "";
  const blocks = parseMarkdownBlocks(md);
  if (blocks.length === 0) return md;
  const out: string[] = [];
  for (const block of blocks) {
    if (block.kind === "code") {
      out.push(renderBlock(block));
      continue;
    }
    if (block.kind === "table") {
      if (options?.tablesAsCode) {
        const rawTable = renderBlock(block);
        const fence = rawTable.includes("```") ? "````" : "```";
        out.push(`${fence}text\n${rawTable}\n${fence}`);
      } else {
        const header = sanitizeNonCodeMarkdown(block.header);
        const rows = block.rows.map((r) => sanitizeNonCodeMarkdown(r));
        out.push(rows.length === 0 ? `${header}\n${block.separator}` : `${header}\n${block.separator}\n${rows.join("\n")}`);
      }
      continue;
    }
    out.push(sanitizeNonCodeMarkdown(renderBlock(block)));
  }
  return out.join("\n\n");
}

function cloneAndSanitizeCardNode(node: unknown, opts?: { tablesAsCode?: boolean }): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => cloneAndSanitizeCardNode(item, opts));
  }
  if (!node || typeof node !== "object") {
    return node;
  }
  const proto = Object.getPrototypeOf(node);
  if (proto !== Object.prototype && proto !== null) {
    return node;
  }
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const isMarkdownEl = src.tag === "markdown" && typeof src.content === "string";
  for (const [key, value] of Object.entries(src)) {
    if (isMarkdownEl && key === "content") {
      out[key] = sanitizeMarkdownForFeishuCard(value as string, opts);
    } else {
      out[key] = cloneAndSanitizeCardNode(value, opts);
    }
  }
  return out;
}

/**
 * Non-mutatingly clone a Feishu Card JSON 2.0 payload and sanitize every `{ tag: "markdown", content }`
 * element across `body.elements`, `collapsible_panel.elements`, `column_set.columns[*].elements`,
 * `form.elements`, etc., leaving all non-markdown fields untouched.
 */
export function sanitizeFeishuCard<T extends Record<string, unknown>>(
  card: T,
  opts?: { tablesAsCode?: boolean },
): T {
  return cloneAndSanitizeCardNode(card, opts) as T;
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
  // Prefix ellipsis with a blank line so a leading GFM table parses cleanly, when it still fits safely.
  return last.length + 3 <= budget ? `…\n\n${last}` : last;
}
