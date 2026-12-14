import type { FeishuPort } from "./contracts.js";
import { excerpt } from "./history.js";

/** 回合结束后另发一条文字，不靠轮询判断结束。 */
export async function notifyFinished(
  feishu: FeishuPort,
  chatId: string,
  ok: boolean,
  text: string,
): Promise<void> {
  const head = ok ? "回合结束" : "回合失败";
  const body = excerpt(text, 500);
  await feishu.sendText(chatId, body ? `${head}\n${body}` : head);
}
