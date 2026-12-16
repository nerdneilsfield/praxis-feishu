import * as path from "node:path";
import type { CardBuilders, DecisionQuestion, FeishuCard, ReplyStatus, SessionShow } from "./contracts.js";
import { excerpt } from "./history.js";
import type { DaemonStatusResult } from "./rpc-types.js";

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

function statusDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

function statusBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${value} B` : `${value.toFixed(1)} ${units[unit]}`;
}

function statusTokens(tokens: number): string {
  return tokens.toLocaleString("en-US");
}

function statusTime(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function statusCard(input: DaemonStatusResult, show?: SessionShow): FeishuCard {
  const { process: proc, counts } = input;
  const sessions = input.sessions.length === 0
    ? ["（无）"]
    : input.sessions.map((session) => {
      const title = session.name
        ? `${session.name}（${session.session_id}）`
        : session.session_id;
      const turn = session.turn_id ? ` · 回合 ${session.turn_id}` : "";
      return `- ${title} · ${session.busy ? "运行中" : "空闲"} · ${session.subscribers} 订阅${turn}`;
    });
  const lines = [
    ...(show ? [`当前会话：模型 ${show.model ?? "默认"} · 模式 ${show.mode} · effort ${show.effort ?? "默认"}`, ""] : []),
    `进程：运行 ${statusDuration(input.uptime_ms)} · 内存 ${statusBytes(proc.resident_bytes)} · CPU ${proc.cpu_percent.toFixed(1)}% · 子进程 ${proc.children.count} 个`,
    `启动 ${statusTime(input.started_at)} · 活跃 ${statusDuration(input.busy_ms)}`,
    "",
    `工作区 ${counts.workspaces} · 已信任项目 ${counts.trusted_projects}`,
    `会话：已加载 ${counts.sessions_loaded} · 运行 ${counts.sessions_running} · 自动 ${counts.sessions_auto} · 等待 ${counts.sessions_waiting}`,
    `计划任务 ${counts.schedules_pending} · 订阅 ${counts.subscribers}`,
    "",
    "**活跃会话**",
    ...sessions,
    "",
    "**用量**",
    "| 窗口 | 请求 | Token | 费用 |",
    "| --- | ---: | ---: | ---: |",
    ...input.usage.map((row) => {
      const tokens = row.input_tokens + row.output_tokens;
      const cost = row.cost_usd == null ? "—" : `$${row.cost_usd.toFixed(4)}`;
      return `| ${row.window} | ${row.requests} | ${statusTokens(tokens)} | ${cost} |`;
    }),
  ];
  return card("praxis · 状态", "blue", [md(lines.join("\n"))]);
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

    status(input, show) {
      return statusCard(input, show);
    },

    choice(input) {
      const { pager } = input;
      const elements: Array<Record<string, unknown>> = [md(`当前：**${input.current ?? "默认"}**${pager?.filter ? ` · 筛选：\`${pager.filter}\`` : ""}`)];
      for (const option of input.options) {
        elements.push(button(
          option.label,
          { action: "set_control", kind: input.kind, value: option.value },
          option.value === input.current ? "primary" : "default",
        ));
      }
      if (pager && pager.pages > 1) {
        elements.push(md(`第 ${pager.page + 1}/${pager.pages} 页`));
        if (pager.page > 0) elements.push(button("上一页", { action: "model_page", page: pager.page - 1, filter: pager.filter }));
        if (pager.page < pager.pages - 1) elements.push(button("下一页", { action: "model_page", page: pager.page + 1, filter: pager.filter }));
      }
      return card(input.title, "grey", elements);
    },

    help() {
      return card("praxis · 帮助", "grey", [
        md([
          "直接发文本或图片：空闲时开始回合，忙时进入 Daemon 收件箱。",
          "`/workspace`：选择或切换工作区。",
          "`/steer 内容`：插入当前回合；没有进行中的回合时只留下，不开始新回合。",
          "`/redirect 内容`：改道当前回合。空闲时无效。",
          "`/cancel`：取消当前回合。",
          "`/model [名称]`：不带名称时列出可用模型并点选；带名称直接切换。需要 `control` 权限。",
          "`/mode [build|plan]`：查看或切换模式。需要 `control` 权限。",
          "`/effort [级别]`：查看或切换推理 effort。需要 `control` 权限。",
          "`/status`：查看 Daemon 运行状态与用量。",
          "`/refine`：整理项目记忆。写入前会发确认卡片。",
          "`/help`：这条说明。",
        ].join("\n")),
      ]);
    },
  };
}
