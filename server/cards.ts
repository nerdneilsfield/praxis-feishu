import * as path from "node:path";
import type { CardBuilders, DecisionQuestion, FeishuCard, ReplyStatus } from "./contracts.js";
import { excerpt } from "./history.js";

export function workspaceName(workspace: string): string {
  return path.basename(workspace) || workspace;
}

// 飞书 Card JSON 2.0。按钮值放在 behaviors，不放顶层 value。

const SCHEMA = "2.0";
const CARD_TEXT_LIMIT = 3500;

function md(content: string): Record<string, unknown> {
  return { tag: "markdown", content };
}

function plain(content: string): Record<string, unknown> {
  return { tag: "plain_text", content };
}

function button(content: string, value: Record<string, unknown>, type = "default"): Record<string, unknown> {
  return {
    tag: "button",
    text: plain(content),
    type,
    width: "fill",
    behaviors: [{ type: "callback", value }],
  };
}

function decideValue(input: { sessionId: string; decisionId: string }, accepted: boolean): Record<string, unknown> {
  return {
    action: "decide",
    sessionId: input.sessionId,
    decisionId: input.decisionId,
    accepted,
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

function escalateCard(input: {
  sessionId: string;
  decisionId: string;
  summary: string;
  diff: string;
}): FeishuCard {
  const elements: Array<Record<string, unknown>> = [
    md(excerpt(input.summary || "模型请求在 sandbox 外运行一段程序", 500)),
  ];
  if (input.diff) elements.push(md(`\`\`\`\n${excerpt(input.diff, 1200)}\n\`\`\``));
  elements.push(button("允许运行", decideValue(input, true), "primary"));
  elements.push(button("拒绝", decideValue(input, false), "danger"));
  return card("praxis · 在 sandbox 外运行", "orange", elements);
}

function questionCard(input: {
  sessionId: string;
  decisionId: string;
  summary: string;
  questions?: DecisionQuestion[];
}): FeishuCard {
  const questions = input.questions ?? [];
  const fields: Array<Record<string, unknown>> = [];
  if (questions.length === 0 && input.summary) fields.push(md(excerpt(input.summary, 500)));
  questions.forEach((item, index) => {
    const heading = item.header ? `**${item.header}**\n${item.question}` : item.question;
    const lines = [excerpt(heading, 500)];
    const options = item.options ?? [];
    for (const option of options) {
      lines.push(option.description ? `- ${option.label} — ${option.description}` : `- ${option.label}`);
    }
    fields.push(md(lines.join("\n")));
    if (options.length > 0) {
      fields.push({
        tag: item.multi ? "multi_select_static" : "select_static",
        name: `q${index}`,
        placeholder: plain("请选择"),
        width: "fill",
        options: options.map((option) => ({
          text: plain(option.label),
          value: option.label,
        })),
      });
      fields.push({
        tag: "input",
        name: `q${index}t`,
        label: plain("其他"),
        placeholder: plain("其他"),
        width: "fill",
      });
    } else {
      fields.push({
        tag: "input",
        name: `q${index}t`,
        input_type: "multiline_text",
        rows: 4,
        placeholder: plain("请输入"),
        width: "fill",
      });
    }
  });
  fields.push({
    tag: "button",
    name: "submit",
    text: plain("提交"),
    type: "primary",
    width: "fill",
    form_action_type: "submit",
    behaviors: [{ type: "callback", value: decideValue(input, true) }],
  });
  return card("praxis · 回答问题", "orange", [
    { tag: "form", name: "ask", elements: fields },
    button("拒绝回答", decideValue(input, false), "danger"),
  ]);
}

function reasoningPanel(reasoning: string): Record<string, unknown> {
  return {
    tag: "collapsible_panel",
    expanded: false,
    background_color: "grey",
    border: { color: "grey", corner_radius: "6px" },
    header: {
      title: plain(`思考 · ${reasoning.length} 字`),
      icon: { tag: "standard_icon", token: "down-small-ccm_outlined", color: "grey", size: "14px 14px" },
      icon_position: "right",
      icon_expanded_angle: -180,
    },
    elements: [md(excerpt(reasoning, CARD_TEXT_LIMIT))],
  };
}

export function createCardBuilders(): CardBuilders {
  return {
    reply(text, status, running, reasoning) {
      const elements: Array<Record<string, unknown>> = [];
      if (reasoning) elements.push(reasoningPanel(reasoning));
      elements.push(md(excerpt(text || "…", CARD_TEXT_LIMIT)));
      if (status === "running" && running) {
        // at 随每次写卡变化：SDK 按 value 去重，不变的话“刷新”在同一张卡上只能点一次。
        const { at } = running;
        if (!running.live) elements.push(md("手动刷新：点“刷新”更新内容，本轮结束时自动更新。"));
        elements.push(
          button("刷新", { action: "reply_refresh", turnId: running.turnId, at }, "primary"),
          button(running.live ? "改为手动刷新" : "改为实时刷新", { action: "reply_live", live: !running.live, at }),
          button("取消", { action: "cancel", sessionId: running.sessionId, turnId: running.turnId }, "danger"),
        );
      }
      return card(STATUS_TITLE[status], STATUS_TEMPLATE[status], elements);
    },

    decision(input) {
      if (input.kind === "question") return questionCard(input);
      if (input.kind === "escalate") return escalateCard(input);
      const paths = input.paths.length > 0 ? input.paths.join("\n") : "（无路径）";
      const diff = input.diff ? `\n\`\`\`\n${excerpt(input.diff, 1200)}\n\`\`\`` : "";
      return card("praxis · 确认写入", "orange", [
        md(excerpt(input.summary || "需要确认一次写入", 500)),
        md(paths + diff),
        button("允许", decideValue(input, true), "primary"),
        button("拒绝", decideValue(input, false), "danger"),
      ]);
    },

    decisionDone(title, text) {
      return card(title, "grey", [md(text)]);
    },

    workspacePicker(input) {
      const elements: Array<Record<string, unknown>> = [];
      if (input.prompt) elements.push(md(input.prompt));
      if (input.workspaces.length === 0) {
        elements.push(md("没有可用的已信任工作区。请先在电脑上进入项目目录运行 `praxis trust allow`。"));
      } else {
        for (const workspace of input.workspaces) {
          const name = workspaceName(workspace);
          const isCurrent = workspace === input.current;
          elements.push(md(isCurrent ? `\`${workspace}\` · **当前**` : `\`${workspace}\``));
          elements.push(button(
            name,
            { action: "select_workspace", workspace },
            isCurrent ? "primary" : "default",
          ));
        }
      }
      return card("praxis · 选择工作区", "grey", elements);
    },

    workspaceSwitched(workspace) {
      return card("praxis · 已切换工作区", "green", [
        md(`已切换到 ${workspaceName(workspace)}\n\`${workspace}\``),
      ]);
    },

    help() {
      return card("praxis · 帮助", "grey", [
        md([
          "直接发文本：空闲时开始回合，忙时进入 Daemon 收件箱。",
          "`/workspace`：选择或切换工作区。",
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
