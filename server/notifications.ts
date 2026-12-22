import type { FeishuPort } from "./contracts.js";
import { splitMarkdownGreedy, utf8Bytes } from "./markdown-split.js";

const NOTIFY_MAX_CHARS = 2600;
const NOTIFY_MAX_BYTES = 10_000;

/** 仅在最终卡片写入失败时用文字交付结果，完整分块发送不截断。 */
export async function notifyFinished(
  feishu: FeishuPort,
  chatId: string,
  ok: boolean,
  text: string,
): Promise<void> {
  const head = ok ? "回合结束" : "回合失败";
  const trimmed = text.trim();
  if (!trimmed) {
    await feishu.sendText(chatId, head);
    return;
  }
  const chunks = splitMarkdownGreedy(trimmed, {
    maxChars: NOTIFY_MAX_CHARS,
    maxBytes: NOTIFY_MAX_BYTES,
  });
  const firstWithHead = `${head}\n${chunks[0]!}`;
  if (firstWithHead.length <= NOTIFY_MAX_CHARS && utf8Bytes(firstWithHead) <= NOTIFY_MAX_BYTES) {
    await feishu.sendText(chatId, firstWithHead);
    for (let i = 1; i < chunks.length; i++) {
      await feishu.sendText(chatId, chunks[i]!);
    }
    return;
  }
  await feishu.sendText(chatId, head);
  for (const chunk of chunks) {
    await feishu.sendText(chatId, chunk);
  }
}
