import { createLarkChannel } from "@larksuite/channel";
import type {
  CardActionEvent,
  NormalizedMessage,
} from "@larksuite/channel";
import { z } from "zod";
import { FileDeliveryError } from "./contracts.js";
import { idHint, logError, logInfo, withMessageLog } from "./log.js";
import { sanitizeFeishuCard } from "./markdown-split.js";
import type {
  BridgeConfig,
  CardResponse,
  FeishuChannel,
  FeishuPort,
  IncomingCardAction,
  IncomingText,
  SessionController,
} from "./contracts.js";
import type { ImageInput } from "./rpc-types.js";

// 飞书 3 秒卡片回调硬限制：2.5 秒内 session 未返回则先回 loading，后台继续。
const CARD_ACTION_TIMEOUT_MS = 2500;
const UPDATE_CARD_MIN_INTERVAL_MS = 220;
const RATE_LIMIT_BACKOFF_MS = [300, 800] as const;
const MARKDOWN_LIMIT = 256 * 1024;
const IMAGE_ONLY_TEXT = "请看这张图片。";

function isRateLimitError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    const obj = cur as {
      code?: unknown;
      message?: unknown;
      response?: { status?: unknown; data?: { code?: unknown; msg?: unknown } };
      cause?: unknown;
    };
    const status = obj.response?.status;
    const dataCode = obj.response?.data?.code;
    if (
      obj.code === "format_error" ||
      status === 400 ||
      dataCode === 230099 ||
      dataCode === 11310 ||
      dataCode === 230001 ||
      dataCode === 230002 ||
      dataCode === 230020 ||
      dataCode === "230099" ||
      dataCode === "11310"
    ) {
      return false;
    }
    if (obj.code === "rate_limited" || status === 429) return true;
    if (dataCode === 11232 || dataCode === 99991400 || dataCode === "11232" || dataCode === "99991400") return true;
    const msg = `${typeof obj.message === "string" ? obj.message : ""} ${typeof obj.response?.data?.msg === "string" ? obj.response.data.msg : ""}`;
    if (/\b429\b|rate[_ -]?limit|frequency limit|too many requests/i.test(msg)) return true;
    cur = obj.cause;
  }
  return false;
}

const LOADING_RESPONSE: CardResponse = { toast: { type: "loading", content: "正在处理…" } };
const INVALID_RESPONSE: CardResponse = {
  toast: { type: "error", content: "请求无效，请使用最新卡片重试" },
};
const FORBIDDEN_RESPONSE: CardResponse = { toast: { type: "error", content: "无操作权限" } };
const FAILED_RESPONSE: CardResponse = {
  toast: { type: "error", content: "处理失败，请稍后重试" },
};

// value 里的 seq 等多余字段会被 zod 默认 strip，只留下契约字段。
// 卡片 value 只接受这几种动作。别的字段一律按无效动作拒绝。
const controlKind = z.enum(["model", "mode", "effort", "permissions", "behavior"]);
const jobsTarget = { sessionId: z.string().min(1), page: z.number().int().nonnegative() };
const cardActionSchema = z.discriminatedUnion("action", [
  z.object({action: z.literal("open_work"), page: z.enum(["tasks","bots","templates","search","memory","digest","forum"]), sessionId: jobsTarget.sessionId.optional(), seq: z.number().int().positive().optional()}),
  z.object({action: z.literal("work_action"), ref: z.string().min(1)}),
  z.object({ action: z.literal("panel_action"), sessionId: jobsTarget.sessionId, panelId: z.string().min(1),
    panelRevision: z.number().int().positive(), name: z.string().min(1) }),
  z.object({ action: z.literal("open_artifacts"), ...jobsTarget }),
  z.object({ action: z.literal("download_artifact"), sessionId: jobsTarget.sessionId, ref: z.string().min(1) }),
  z.object({ action: z.enum(["preview_fork", "confirm_fork"]), sessionId: jobsTarget.sessionId, turnId: z.string().min(1), boundary: z.enum(["before", "after"]) }),
  z.object({ action: z.literal("send_draft"), sessionId: jobsTarget.sessionId }),
  z.object({ action: z.literal("open_jobs"), ...jobsTarget }),
  z.object({ action: z.literal("open_sources"), sessionId: jobsTarget.sessionId, beforeSeq: z.number().int().positive().optional() }),
  z.object({ action: z.literal("cite_source"), sessionId: jobsTarget.sessionId, ref: z.string().min(1) }),
  z.object({ action: z.literal("web_page"), ref: z.string().min(1), page: z.number().int().nonnegative() }),
  z.object({ action: z.literal("web_cite"), ref: z.string().min(1), index: z.number().int().nonnegative().optional() }),
  z.object({ action: z.literal("web_crawl_refresh"), ref: z.string().min(1) }),
  z.object({ action: z.literal("web_archive_more"), ref: z.string().min(1), offset: z.number().int().nonnegative() }),
  z.object({ action: z.literal("web_scrape_url"), ref: z.string().min(1), index: z.number().int().nonnegative() }),
  z.object({ action: z.literal("handoff_page"), ref: z.string().min(1), page: z.number().int().nonnegative() }),
  z.object({ action: z.literal("handoff_copy_text"), ref: z.string().min(1) }),
  z.object({ action: z.literal("handoff_artifact"), ref: z.string().min(1), artifactId: z.string().min(1), offset: z.number().int().nonnegative() }),
  z.object({ action: z.literal("handoff_artifact_download"), ref: z.string().min(1), handoffId: z.string().min(1), artifactId: z.string().min(1) }),
  z.object({ action: z.literal("unarchive_session"), ref: z.string().min(1), sessionId: z.string().min(1) }),
  z.object({ action: z.literal("forum_list"), ref: z.string().min(1), page: z.number().int().nonnegative(), category: z.string().min(1).optional(), status: z.string().min(1).optional() }),
  z.object({ action: z.literal("forum_show"), ref: z.string().min(1), postId: z.string().min(1) }),
  z.object({ action: z.literal("forum_detail_page"), ref: z.string().min(1), page: z.number().int().nonnegative() }),
  z.object({ action: z.enum(["job_log", "job_stop"]), ...jobsTarget, jobId: z.string().min(1) }),
  z.object({ action: z.literal("file_page"), sessionId: jobsTarget.sessionId, ref: z.string().min(1), page: z.number().int().nonnegative() }),
  z.object({ action: z.literal("cite_file"), sessionId: jobsTarget.sessionId, ref: z.string().min(1), startLine: z.number().int().positive(), endLine: z.number().int().positive() }),
  z.object({
    action: z.literal("decide"),
    sessionId: z.string().min(1),
    decisionId: z.string().min(1),
    accepted: z.boolean(),
    remember: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("cancel"),
    sessionId: z.string().min(1),
    turnId: z.string().min(1),
  }),
  z.object({ action: z.literal("reply_page"), outlineBefore: z.number().int().nonnegative().optional(), sessionId: z.string().min(1), turnId: z.string().min(1), page: z.number().int().nonnegative() }),
  z.object({ action: z.literal("reply_refresh"), turnId: z.string().min(1), sessionId: z.string().min(1) }),
  z.object({ action: z.literal("reply_live"), sessionId: z.string().min(1), turnId: z.string().min(1), live: z.boolean() }),
  z.object({ action: z.literal("select_workspace"), workspace: z.string().min(1) }),
  z.object({ action: z.literal("select_agent_profile"), profile: z.string().min(1), workspace: z.string().min(1) }),
  z.object({ action: z.literal("select_session"), sessionId: z.string().min(1), workspace: z.string().min(1), page: jobsTarget.page.optional(), includeArchived: z.boolean().optional() }),
  z.object({ action: z.literal("toggle_watch"), attention: z.boolean().optional(), page: z.number().int().min(0).optional(), sessionId: z.string().min(1), workspace: z.string().min(1).optional(), includeArchived: z.boolean().optional(), bots: z.boolean().optional() }),
  z.object({ action: z.literal("new_session"), workspace: z.string().min(1) }),
  z.object({ action: z.literal("sessions_page"), page: z.number().int().min(0), workspace: z.string().min(1).optional(), includeArchived: z.boolean().optional(), bots: z.boolean().optional() }),
  z.object({ action: z.literal("open_sessions"), page: jobsTarget.page.optional(), current: z.boolean().optional(), fromReply: z.boolean().optional(), workspace: z.string().min(1).optional(), includeArchived: z.boolean().optional(), bots: z.boolean().optional() }),
  z.object({ action: z.literal("open_attention"), page: jobsTarget.page.optional() }),
  z.object({ action: z.literal("open_overview"), page: jobsTarget.page.optional() }),
  z.object({ action: z.literal("open_help"), page: z.enum(["home", "sessions", "turns", "settings", "tools", "automation", "knowledge"]) }),
  z.object({ action: z.literal("open_workspace"), page: jobsTarget.page.optional() }),
  z.object({ action: z.literal("open_control"), kind: controlKind, sessionId: z.string().min(1).optional() }),
  z.object({ action: z.literal("open_status"), sessionId: z.string().min(1).optional() }),
  z.object({ action: z.literal("open_outline"), sessionId: z.string().min(1).optional(), beforeSeq: z.number().int().nonnegative().optional() }),
  z.object({ action: z.literal("open_history"), sessionId: z.string().min(1).optional(), beforeSeq: z.number().int().nonnegative().optional() }),
  z.object({ action: z.literal("open_queue"), sessionId: z.string().min(1).optional() }),
  z.object({ action: z.literal("steer_inbox"), sessionId: z.string().min(1), seq: z.number().int().positive(), turnId: z.string().min(1) }),
  z.object({ action: z.literal("dismiss_inbox"), sessionId: z.string().min(1), seq: z.number().int().nonnegative() }),
  z.object({ action: z.literal("clear_queue"), sessionId: z.string().min(1) }),
  z.object({ action: z.literal("toggle_auto_grant"), sessionId: z.string().min(1), field: z.enum(["network", "gpu"]), value: z.boolean() }),
  z.object({ action: z.literal("model_page"), sessionId: z.string().min(1), page: z.number().int().min(0), filter: z.string() }),
  z.object({ action: z.literal("set_control"), sessionId: z.string().min(1).optional(), kind: controlKind, value: z.string().min(1) }),
]);

export function createFeishuChannel(
  config: Pick<BridgeConfig, "feishuAppId" | "feishuAppSecret" | "feishuDomain" | "ownerOpenId">,
): FeishuChannel {
  const ownerOpenId = config.ownerOpenId.trim();
  if (!ownerOpenId) {
    throw new Error("ownerOpenId must be a non-empty Feishu open_id");
  }
  const hasProxyEnv = Boolean(
    process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy,
  );
  const channel = createLarkChannel({
    appId: config.feishuAppId,
    appSecret: config.feishuAppSecret,
    ...(config.feishuDomain ? { domain: config.feishuDomain } : {}),
    ...(hasProxyEnv ? { respectProxyEnv: true } : {}),
    transport: "websocket",
    policy: { dmMode: "allowlist", dmAllowlist: [ownerOpenId] },
    // 显式声明队列行为：不依赖 SDK 默认值。
    // 关闭 600ms 消息合并：合并保留最后一条 messageId，却带上前面消息的图片，
    // 让下载请求指向错误的消息。delayMs: 0 让每条消息单独入队。
    // cardActions: "separate"：卡片点击不占消息队列。否则一个未返回的 message
    // handler（例如等待观测就绪）会把后续点击一起堵死。
    safety: { chatQueue: { enabled: true, cardActions: "separate" }, batch: { text: { delayMs: 0 } } },
    // 不设上限时，一个卡住的飞书 API 会永久挂住私聊：SDK 文档明写 Unset = no timeout。
    httpTimeoutMs: 20_000,
  });

  const updateState = new Map<string, { chain: Promise<void>; lastAt: number; inFlight: number }>();

  const port: FeishuPort = {
    async sendFile(chatId, fileName, source) {
      // channel.send drops HTTP-200 business codes and retries missing message IDs.
      // Keep its authenticated transport, but check both IM responses ourselves.
      const client = channel.rawClient;
      let stage: "upload" | "send" = "upload";
      try {
        if (!source.length || source.length > 30 * 1024 * 1024) {
          throw new FileDeliveryError(stage, "（文件为空或超过 30 MB）");
        }
        const { headers } = await client.formatPayload();
        const form = new FormData();
        form.append("file_type", "stream");
        form.append("file_name", fileName);
        form.append("file", new Blob([new Uint8Array(source)]), fileName);
        type Reply = { code: number; data?: { file_key?: string; message_id?: string }; error?: { log_id?: string } };
        const post = async (endpoint: string, data: unknown) => {
          const result = await client.httpInstance.request<Reply>({
            method: "POST", url: `${client.domain}/open-apis/im/v1/${endpoint}`, headers, data,
          });
          if (result.code !== 0) throw { response: { status: 200, data: result } };
          return result.data;
        };
        const upload = await post("files", form);
        if (!upload?.file_key) throw new FileDeliveryError(stage, "（未返回 file_key）");
        stage = "send";
        const sent = await post("messages?receive_id_type=chat_id", {
          receive_id: chatId, msg_type: "file", content: JSON.stringify({ file_key: upload.file_key }),
        });
        if (!sent?.message_id) throw new FileDeliveryError(stage, "（未返回 message_id）");
      } catch (err) {
        const cause = err as { code?: string; response?: { status?: number; headers?: Record<string, string>; data?: { code?: number; error?: { log_id?: string } } } };
        const code = cause.response?.data?.code;
        const status = cause.response?.status;
        const reason = ["ECONNABORTED", "ETIMEDOUT"].includes(cause.code ?? "") ? "请求超时"
          : code === 99991672 || status === 403 ? (stage === "upload" ? "请检查 im:resource 权限" : "请检查机器人发消息权限")
          : status === 413 ? "文件过大" : "";
        const detail = [reason, typeof code === "number" ? `飞书错误码 ${code}` : ""].filter(Boolean).join("，");
        const failure = err instanceof FileDeliveryError ? err : new FileDeliveryError(stage, detail ? `（${detail}）` : "");
        logError("feishu.file.failed", failure, { stage, bytes: source.length, httpStatus: status, apiCode: code,
          requestId: cause.response?.headers?.["x-tt-logid"] ?? cause.response?.data?.error?.log_id, transportCode: cause.code });
        throw failure;
      }
    },
    async sendText(chatId, text) {
      const started = Date.now();
      logInfo("feishu.send.started", { kind: "text", chatId: idHint(chatId) });
      try {
        const result = await channel.send(chatId, { text });
        logInfo("feishu.send.succeeded", { kind: "text", chatId: idHint(chatId), messageId: result.messageId, elapsedMs: Date.now() - started });
      } catch (err) {
        logError("feishu.send.failed", err, { kind: "text", chatId: idHint(chatId), elapsedMs: Date.now() - started }, [text, config.feishuAppSecret]);
        throw err;
      }
    },
    async sendCard(chatId, card) {
      const started = Date.now();
      logInfo("feishu.send.started", { kind: "card", chatId: idHint(chatId) });
      const safeCard = sanitizeFeishuCard(card);
      try {
        const result = await channel.send(chatId, { card: safeCard });
        logInfo("feishu.send.succeeded", { kind: "card", chatId: idHint(chatId), messageId: result.messageId, elapsedMs: Date.now() - started });
        return result.messageId;
      } catch (err) {
        logError("feishu.send.failed", err, { kind: "card", chatId: idHint(chatId), elapsedMs: Date.now() - started }, [config.feishuAppSecret]);
        throw err;
      }
    },
    updateCard(messageId, card) {
      const safeCard = sanitizeFeishuCard(card);
      let entry = updateState.get(messageId);
      if (entry) {
        updateState.delete(messageId);
        updateState.set(messageId, entry);
        entry.inFlight += 1;
      } else {
        entry = { chain: Promise.resolve(), lastAt: 0, inFlight: 1 };
        updateState.set(messageId, entry);
        if (updateState.size > 500) {
          for (const [k, v] of updateState) {
            if (updateState.size <= 500) break;
            if (v.inFlight === 0) updateState.delete(k);
          }
        }
      }
      const current = entry;
      const run = current.chain.then(async () => {
        const started = Date.now();
        logInfo("feishu.card.update.started", { messageId });
        try {
          const elapsed = Date.now() - current.lastAt;
          if (current.lastAt > 0 && elapsed < UPDATE_CARD_MIN_INTERVAL_MS) {
            await new Promise<void>((r) => setTimeout(r, UPDATE_CARD_MIN_INTERVAL_MS - elapsed));
          }
          for (let attempt = 0; ; attempt += 1) {
            try {
              await channel.updateCard(messageId, safeCard);
              current.lastAt = Date.now();
              break;
            } catch (err) {
              current.lastAt = Date.now();
              const backoff = RATE_LIMIT_BACKOFF_MS[attempt];
              if (backoff !== undefined && isRateLimitError(err)) {
                await new Promise<void>((r) => setTimeout(r, backoff));
                continue;
              }
              throw err;
            }
          }
          logInfo("feishu.card.update.succeeded", { messageId, elapsedMs: Date.now() - started });
        } catch (err) {
          logError("feishu.card.update.failed", err, { messageId, elapsedMs: Date.now() - started }, [config.feishuAppSecret]);
          throw err;
        } finally {
          current.inFlight -= 1;
        }
      });
      current.chain = run.then(() => undefined, () => undefined);
      return run;
    },
  };

  let unsubs: Array<() => void> = [];

  async function toIncomingText(msg: NormalizedMessage): Promise<IncomingText | null> {
    // 应用层二次校验：SDK 的 dmAllowlist 只是第一层。
    const reason = msg.chatType !== "p2p" ? "not_p2p"
      : msg.senderId !== ownerOpenId ? "sender_not_allowed"
      : !["text", "post", "image", "file"].includes(msg.rawContentType) ? "unsupported_content_type"
      : msg.senderIsBot === true ? "bot_sender"
      : null;
    if (reason !== null) {
      logInfo("feishu.message.rejected", { messageId: msg.messageId, reason, senderId: idHint(msg.senderId), ownerId: idHint(ownerOpenId) });
      return null;
    }
    if (msg.rawContentType === "file") {
      const file = msg.resources.find((r) => r.type === "file");
      const reject = async (text: string) => {
        await port.sendText(msg.chatId, text);
        return null;
      };
      if (!file?.fileName || !/\.(md|markdown)$/i.test(file.fileName)) {
        return reject("文件仅支持 UTF-8 编码的 .md 或 .markdown 附件。");
      }
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        const resource = await channel.rawClient.im.v1.messageResource.get({
          path: { message_id: msg.messageId, file_key: file.fileKey }, params: { type: "file" },
        });
        for await (const chunk of resource.getReadableStream()) {
          size += chunk.length;
          if (size > MARKDOWN_LIMIT) return reject("Markdown 文件超过 256 KiB，请分段发送。");
          chunks.push(chunk);
        }
      } catch (err) {
        logError("feishu.file.download.failed", err, { messageId: msg.messageId }, [config.feishuAppSecret, file.fileKey]);
        return reject("下载 Markdown 附件失败，请检查机器人获取消息资源的权限。");
      }
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
      } catch {
        return reject("无法读取 Markdown，请使用 UTF-8 编码。");
      }
      if (!text.trim() || text.includes("\0")) return reject("请发送非空的 Markdown 文本文件。");
      return { messageId: msg.messageId, chatId: msg.chatId, markdownName: file.fileName, text };
    }
    const images: ImageInput[] = [];
    for (const resource of msg.resources) {
      if (resource.type !== "image") continue;
      const downloaded = await channel.downloadResourceWithMeta(msg.messageId, resource.fileKey, "image");
      images.push({
        mime: downloaded.contentType ?? "image/png",
        data: downloaded.buffer.toString("base64"),
        ...(resource.fileName ? { name: resource.fileName } : {}),
      });
    }
    const text = images.length > 0 && msg.content.replace(/!\[[^\]]*\]\([^)]+\)/g, "").trim() === ""
      ? IMAGE_ONLY_TEXT
      : msg.content;
    return {
      messageId: msg.messageId,
      chatId: msg.chatId,
      text,
      ...(images.length > 0 ? { images } : {}),
    };
  }

  async function onCardAction(evt: CardActionEvent): Promise<CardResponse> {
    logInfo("feishu.card.action.received", { messageId: evt.messageId, operatorId: idHint(evt.operator.openId) });
    const parsed = cardActionSchema.safeParse(evt.action.value);
    if (!parsed.success) {
      logInfo("feishu.card.action.rejected", { messageId: evt.messageId, reason: "invalid_action" });
      return INVALID_RESPONSE;
    }
    if (evt.operator.openId !== ownerOpenId) {
      logInfo("feishu.card.action.rejected", { messageId: evt.messageId, reason: "sender_not_allowed" });
      return FORBIDDEN_RESPONSE;
    }
    const incoming: IncomingCardAction = {
      messageId: evt.messageId,
      chatId: evt.chatId,
      action: parsed.data,
      ...(evt.action.formValue ? { formValue: evt.action.formValue } : {}),
    };
    return withMessageLog(evt.messageId, () => raceWithLoading(session.handleCardAction(incoming), evt.messageId, evt.chatId));
  }

  // start() 先赋值再注册回调。
  let session: SessionController;

  // 同一消息只让最后一次点击返回页面，包含超时前后的回调。
  const latest = new Map<string, Promise<CardResponse>>();

  function raceWithLoading(pending: Promise<CardResponse>, messageId: string, chatId: string): Promise<CardResponse> {
    // safe 永不 reject：session 抛错记为失败 toast；超时后后台继续，不取消。
    const safe = pending.then(
      (res) => (res.card ? { ...res, card: { ...res.card, data: sanitizeFeishuCard(res.card.data) } } : res),
      (err: unknown) => {
        logError("feishu.card.action.failed", err, { messageId });
        return FAILED_RESPONSE;
      },
    );
    latest.set(messageId, safe);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<CardResponse>((resolve) => {
      timer = setTimeout(() => {
        logInfo("feishu.card.action.timeout", { messageId, timeoutMs: CARD_ACTION_TIMEOUT_MS });
        resolve(LOADING_RESPONSE);
        // 只有超时分支负责 PATCH。正常回调直接携带 raw 卡片。
        void safe.then(async ({ card, toast }) => {
          if (latest.get(messageId) !== safe) return;
          latest.delete(messageId);
          if (card) {
            try {
              await port.updateCard(messageId, card.data);
            } catch (err) {
              logError("feishu.card.deferred.failed", err, { messageId });
              await port.sendText(chatId, "操作已完成，但更新卡片失败，请发送 /status 或刷新重试。").catch(() => undefined);
            }
            return;
          }
          if (toast?.content && toast.type !== "loading") {
            await port.sendText(chatId, toast.content);
          }
        }).catch((err: unknown) => logError("feishu.card.deferred.failed", err, { messageId }));
      }, CARD_ACTION_TIMEOUT_MS);
    });
    return Promise.race([safe, timeout]).then((res) => {
      if (timer !== undefined) clearTimeout(timer);
      if (res === LOADING_RESPONSE) return res;
      if (latest.get(messageId) !== safe) return { toast: { type: "info" as const, content: "已切换页面" } };
      latest.delete(messageId);
      return res;
    });
  }

  return {
    port,

    async start(created: SessionController): Promise<void> {
      session = created;
      unsubs.push(
        // SDK 的内建处理在 raw observer 之前运行；这里仍能看到被策略/去重丢弃的事件。
        channel.onRawEvent("im.message.receive_v1", (raw) => {
          const event = raw as { message?: { message_id?: string; chat_type?: string; message_type?: string } } | null | undefined;
          logInfo("feishu.event.observed", { eventType: "im.message.receive_v1", messageId: event?.message?.message_id, chatType: event?.message?.chat_type, contentType: event?.message?.message_type });
        }),
        channel.on("reject", (evt) => {
          logInfo("feishu.policy.rejected", { messageId: evt.messageId, reason: evt.reason, senderId: idHint(evt.senderId), ownerId: idHint(ownerOpenId), chatId: idHint(evt.chatId) });
        }),
        channel.on("error", (err) => logError("feishu.channel.error", err, {}, [config.feishuAppSecret])),
        channel.on("reconnecting", () => logInfo("feishu.reconnecting")),
        channel.on("reconnected", () => logInfo("feishu.reconnected")),
      );
      unsubs.push(
        channel.on("message", (msg) => {
          logInfo("feishu.message.received", { messageId: msg.messageId, chatId: idHint(msg.chatId), senderId: idHint(msg.senderId), chatType: msg.chatType, contentType: msg.rawContentType });
          // 返回这个 Promise：SDK 的 chatQueue 要等图片下载和 session 受理结束，
          // 后发的文字才不会抢先开始回合。
          return withMessageLog(msg.messageId, async () => {
            const incoming = await toIncomingText(msg);
            if (incoming === null) return;
            logInfo("feishu.message.accepted", { messageId: msg.messageId });
            await session.handleText(incoming);
            logInfo("feishu.message.handled", { messageId: msg.messageId });
          }).catch((err: unknown) => logError("feishu.message.failed", err, { messageId: msg.messageId }, [msg.content, config.feishuAppSecret]));
        }),
      );
      unsubs.push(
        channel.on("cardAction", (evt) => {
          return onCardAction(evt);
        }),
      );
      logInfo("feishu.connect.started", { domain: config.feishuDomain ?? "https://open.feishu.cn", ownerId: idHint(ownerOpenId) });
      await channel.connect();
      logInfo("feishu.connected", { botId: idHint(channel.botIdentity?.openId) });
    },

    async stop(): Promise<void> {
      for (const unsub of unsubs) unsub();
      unsubs = [];
      logInfo("feishu.disconnect.started");
      await channel.disconnect();
      logInfo("feishu.disconnected");
    },
  };
}

export { CARD_ACTION_TIMEOUT_MS };
