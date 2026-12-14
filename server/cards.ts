import type { CardBuilders, FeishuCard, ReplyStatus } from "./contracts.js";
import { excerpt } from "./history.js";

// 飞书 Card JSON 2.0。按钮值放在 behaviors，不放顶层 value。

const SCHEMA = "2.0";
const CARD_TEXT_LIMIT = 3500;

function md(content: string): Record<string, unknown> {
  return { tag: "markdown", content };
}

function button(content: string, value: Record<string, unknown>, type = "default"): Record<string, unknown> {
  return {
    tag: "button",
    text: { tag: "plain_text", content },
    type,
    width: "fill",
    behaviors: [{ type: "callback", value }],
  };
}

function card(title: string, template: string, elements: Array<Record<string, unknown>>): FeishuCard {
  return {
    schema: SCHEMA,
    header: { title: { tag: "plain_text", content: title }, template },
    body: { elements },
  };
}

const STATUS_TITLE: Record<ReplyStatus, string> = {
  running: "praxis · 进行中",
  done: "praxis · 已完成",
  failed: "praxis · 失败",
};

const STATUS_TEMPLATE: Record<ReplyStatus, string> = {
  running: "blue",
  done: "green",
  failed: "red",
};

export function createCardBuilders(): CardBuilders {
  return {
    reply(text, status, cancel) {
      const elements: Array<Record<string, unknown>> = [
        md(excerpt(text || "…", CARD_TEXT_LIMIT)),
      ];
      if (status === "running" && cancel) {
        elements.push(button("取消", { action: "cancel", sessionId: cancel.sessionId, turnId: cancel.turnId }, "danger"));
      }
      return card(STATUS_TITLE[status], STATUS_TEMPLATE[status], elements);
    },

    decision(input) {
      const paths = input.paths.length > 0 ? input.paths.join("\n") : "（无路径）";
      const diff = input.diff ? `\n\`\`\`\n${excerpt(input.diff, 1200)}\n\`\`\`` : "";
      return card("praxis · 确认写入", "orange", [
        md(excerpt(input.summary || "需要确认一次写入", 500)),
        md(paths + diff),
        button("允许", {
          action: "decide",
          sessionId: input.sessionId,
          decisionId: input.decisionId,
          accepted: true,
        }, "primary"),
        button("拒绝", {
          action: "decide",
          sessionId: input.sessionId,
          decisionId: input.decisionId,
          accepted: false,
        }, "danger"),
      ]);
    },

    decisionDone(text) {
      return card("praxis · 确认写入", "grey", [md(text)]);
    },

    help() {
      return card("praxis · 帮助", "grey", [
        md([
          "直接发文本：空闲时开始回合，忙时进入 Daemon 收件箱。",
          "`/steer 内容`：插入当前回合；没有进行中的回合时只留下，不开始新回合。",
          "`/redirect 内容`：改道当前回合。空闲时无效。",
          "`/cancel`：取消当前回合。",
          "`/refine`：整理项目记忆。写入前会发确认卡片。",
          "`/help`：这条说明。",
        ].join("\n")),
      ]);
    },
  };
}
