import * as path from "node:path";
import type {
  CardBuilders,
  DecisionQuestion,
  FeishuCard,
  ReplyStatus,
  SessionPermissions,
  SessionShow,
} from "./contracts.js";
import { excerpt } from "./history.js";
import type { DaemonStatusResult, SessionSummary } from "./rpc-types.js";

export function workspaceName(workspace: string): string {
  return path.basename(workspace) || workspace;
}

export function permissionsPreset(p: SessionPermissions): "read-only" | "default" | "auto" | "full-access" | null {
  if (p.mode === "off") return "full-access";
  if (p.mode === "read-only") return "read-only";
  if (p.mode === "workspace-write") {
    return p.approval === "never" ? "auto" : "default";
  }
  return null;
}

export function formatPermissionsLabel(p: SessionPermissions): string {
  const preset = permissionsPreset(p);
  const base = preset === "read-only" ? "只读 (read-only)"
    : preset === "default" ? "默认 (default)"
    : preset === "auto" ? "自动 (auto)"
    : preset === "full-access" ? "完全访问 (full-access)"
    : `${p.mode} · ${p.approval}`;
  if (p.mode === "off") return base;
  const extras: string[] = [];
  if (p.network === true) extras.push("网络");
  if (p.gpu === true) extras.push("GPU");
  if (p.writable_roots && p.writable_roots.length > 0) extras.push(`+${p.writable_roots.length}目录`);
  return extras.length > 0 ? `${base} · ${extras.join(" · ")}` : base;
}

function sessionLabel(session: Pick<SessionSummary, "session_id" | "name" | "title">): string {
  const short = session.session_id.slice(0, 8);
  const main = session.name?.trim() || session.title?.trim() || short;
  return `${main} (\`${short}\`)`;
}

function sessionBadge(session: SessionSummary): string {
  const parts: string[] = [];
  if (session.waiting) parts.push("⚠️ 等待决定");
  else if (session.state === "running") parts.push("🔵 运行中");
  else if (session.failed) parts.push("🔴 失败");
  else parts.push("空闲");
  if (session.pending > 0) parts.push(`${session.pending} 待交付`);
  if (session.children > 0) parts.push(`${session.children} 子会话`);
  return parts.join(" · ");
}

function navButtons(): Array<Record<string, unknown>> {
  return [
    button("全部会话", { action: "open_sessions" }),
    button("总览", { action: "open_overview" }),
    button("当前状态", { action: "open_status" }),
    button("历史记录", { action: "open_history" }),
    button("待交付队列", { action: "open_queue" }),
  ];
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

const STATUS_LABEL: Record<ReplyStatus, string> = {
  running: "进行中",
  done: "已完成",
  failed: "失败",
};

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
    reply(text, status, running, reasoning, meta) {
      const elements: Array<Record<string, unknown>> = [];
      if (status === "running" && meta?.activity) {
        elements.push(md(`> ${excerpt(meta.activity, 200)}`));
      }
      if (reasoning) elements.push(reasoningPanel(reasoning));
      elements.push(md(excerpt(text || "…", CARD_TEXT_LIMIT)));
      if (status === "running" && running) {
        // at 随每次写卡变化：SDK 按 value 去重，不变的话“刷新”在同一张卡上只能点一次。
        const { at } = running;
        if (!running.live) elements.push(md("手动刷新：点“刷新”更新内容，本轮结束时自动更新。"));
        elements.push(
          button("刷新", { action: "reply_refresh", sessionId: running.sessionId, turnId: running.turnId, at }, "primary"),
          button(running.live ? "改为手动刷新" : "改为实时刷新", { action: "reply_live", live: !running.live, at }),
          button("取消", { action: "cancel", sessionId: running.sessionId, turnId: running.turnId }, "danger"),
        );
      }
      const title = meta?.label ? `praxis · ${meta.label} · ${STATUS_LABEL[status]}` : STATUS_TITLE[status];
      return card(title, STATUS_TEMPLATE[status], elements);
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
        button("在此工作区新建会话", { action: "new_session", workspace }, "primary"),
        button("查看全部会话", { action: "open_sessions", workspace }),
      ]);
    },

    sessionPicker(input) {
      const elements: Array<Record<string, unknown>> = [];
      if (input.prompt) elements.push(md(input.prompt));
      const filterLabel = input.workspaceFilter ? workspaceName(input.workspaceFilter) : "全部工作区";
      elements.push(md(`筛选：**${filterLabel}** · 第 ${input.page + 1}/${input.pages} 页`));
      if (input.sessions.length === 0) {
        elements.push(md("（当前没有符合条件的会话，可直接新建一个会话）"));
      } else {
        for (const session of input.sessions) {
          const isCurrent = session.session_id === input.currentSessionId;
          const isWatched = input.watchedIds?.includes(session.session_id) ?? false;
          const ws = workspaceName(session.workspace);
          const title = sessionLabel(session);
          const badge = sessionBadge(session);
          const tags = [isCurrent ? "**[当前]**" : "", isWatched ? "**[关注]**" : ""].filter(Boolean).join(" ");
          elements.push(md(`${tags ? `${tags} ` : ""}**${title}**\n${ws} · ${badge}`));
          const shortLabel = session.name?.trim() || session.session_id.slice(0, 8);
          if (!isCurrent) {
            elements.push(button(
              `切换到 ${shortLabel}`,
              { action: "select_session", sessionId: session.session_id, workspace: session.workspace },
              session.waiting || session.state === "running" ? "primary" : "default",
            ));
          }
          elements.push(button(
            isWatched ? `取消关注 ${shortLabel}` : `关注 ${shortLabel}`,
            { action: "toggle_watch", sessionId: session.session_id, workspace: session.workspace },
          ));
        }
      }
      if (input.pages > 1) {
        if (input.page > 0) {
          elements.push(button("上一页", {
            action: "sessions_page",
            page: input.page - 1,
            ...(input.workspaceFilter ? { workspace: input.workspaceFilter } : {}),
          }));
        }
        if (input.page < input.pages - 1) {
          elements.push(button("下一页", {
            action: "sessions_page",
            page: input.page + 1,
            ...(input.workspaceFilter ? { workspace: input.workspaceFilter } : {}),
          }));
        }
      }
      const createWs = input.workspaceFilter ?? input.currentWorkspace ?? input.workspaces[0];
      if (createWs) {
        elements.push(button(`新建会话 (${workspaceName(createWs)})`, { action: "new_session", workspace: createWs }, "primary"));
      }
      if (input.workspaceFilter) {
        elements.push(button("查看全部工作区会话", { action: "open_sessions" }));
      }
      elements.push(button("刷新", {
        action: "sessions_page",
        page: input.page,
        ...(input.workspaceFilter ? { workspace: input.workspaceFilter } : {}),
      }));
      return card("praxis · 选择会话", "grey", elements);
    },

    sessionSwitched(input) {
      const label = input.name?.trim() || input.title?.trim() || input.sessionId.slice(0, 8);
      const actionText = input.created ? "已新建并切换到会话" : "已切换到会话";
      const statusText = input.busy ? " · **进行中（已接管实时进展）**" : "";
      const watchText = input.watched ? " · 已关注" : "";
      return card("praxis · 当前会话", "green", [
        md(`${actionText}：**${label}** (\`${input.sessionId.slice(0, 8)}\`)${statusText}${watchText}\n工作区：${workspaceName(input.workspace)} (\`${input.workspace}\`)`),
        button("查看历史", { action: "open_history" }, "primary"),
        button("当前状态", { action: "open_status" }),
        button(input.watched ? "取消关注" : "关注此会话", { action: "toggle_watch", sessionId: input.sessionId, workspace: input.workspace }),
        button("待交付队列", { action: "open_queue" }),
        button("切换会话", { action: "open_sessions" }),
      ]);
    },

    overview(input) {
      const { status, sessions, currentSessionId } = input;
      const { process: proc, counts } = status;
      const waiting = sessions.filter((s) => s.waiting);
      const running = sessions.filter((s) => !s.waiting && s.state === "running");
      const idle = sessions.filter((s) => !s.waiting && s.state !== "running");
      const template = waiting.length > 0 ? "orange" : running.length > 0 ? "blue" : "green";
      const headerLines = [
        `Daemon v${status.version} · 运行 ${statusDuration(status.uptime_ms)} · 活跃 ${statusDuration(status.busy_ms)}`,
        `内存 ${statusBytes(proc.resident_bytes)} · CPU ${proc.cpu_percent.toFixed(1)}% · 子进程 ${proc.children.count} 个`,
        `工作区 ${counts.workspaces} · 会话：已加载 ${counts.sessions_loaded} · 运行 ${counts.sessions_running} · 等待 ${counts.sessions_waiting} · 定时 ${counts.schedules_pending}`,
      ];
      const elements: Array<Record<string, unknown>> = [md(headerLines.join("\n"))];
      if (status.usage.length > 0) {
        const table = [
          "| 窗口 | 请求 | Token | 费用 |",
          "| --- | ---: | ---: | ---: |",
          ...status.usage.map((row) => {
            const tokens = row.input_tokens + row.output_tokens;
            const cost = row.cost_usd == null ? "—" : `$${row.cost_usd.toFixed(4)}`;
            return `| ${row.window} | ${row.requests} | ${statusTokens(tokens)} | ${cost} |`;
          }),
        ].join("\n");
        elements.push(md(table));
      }
      const switchable = [...waiting, ...running, ...idle.slice(0, 6)];
      if (switchable.length === 0) {
        elements.push(md("**会话**：暂无历史会话"));
      } else {
        elements.push(md(`**会话概览**（等待 ${waiting.length} · 运行 ${running.length} · 空闲 ${idle.length}）`));
        for (const s of switchable) {
          const isCurrent = s.session_id === currentSessionId;
          const isWatched = input.watchedIds?.includes(s.session_id) ?? false;
          const ws = workspaceName(s.workspace);
          const tags = [isCurrent ? "**[当前]**" : "", isWatched ? "**[关注]**" : ""].filter(Boolean).join(" ");
          elements.push(md(`${tags ? `${tags} ` : ""}${sessionLabel(s)} · ${ws} · ${sessionBadge(s)}`));
          if (!isCurrent) {
            elements.push(button(
              `切换 · ${s.name?.trim() || s.session_id.slice(0, 8)}`,
              { action: "select_session", sessionId: s.session_id, workspace: s.workspace },
              s.waiting ? "primary" : "default",
            ));
          }
        }
        if (idle.length > 6) {
          elements.push(md(`另有 ${idle.length - 6} 个空闲会话，点“全部会话”翻页查看。`));
        }
      }
      elements.push(button("刷新总览", { action: "open_overview" }, "primary"));
      elements.push(button("全部会话", { action: "open_sessions" }));
      return card("praxis · 总览", template, elements);
    },

    sessionStatus(input) {
      const { show, workspace, sessionId, busy, turnId, context, usage, pendingCount } = input;
      const title = show.name?.trim() || sessionId.slice(0, 8);
      const perm = show.permissions
        ? formatPermissionsLabel(show.permissions)
        : show.sandbox ?? "workspace-write";
      const lines = [
        `会话：**${title}** (\`${sessionId}\`)`,
        `工作区：${workspaceName(workspace)} (\`${workspace}\`)`,
        `状态：${busy ? `运行中${turnId ? ` · 回合 ${turnId}` : ""}` : "空闲"} · 待交付 ${pendingCount ?? show.pending ?? 0} · seq ${show.last_seq ?? 0}`,
        `模型 ${show.model ?? "默认"} · 模式 ${show.mode} · effort ${show.effort ?? "默认"}`,
        `权限：${perm}`,
      ];
      if (show.permissions?.writable_roots && show.permissions.writable_roots.length > 0) {
        lines.push(`额外可写目录：${show.permissions.writable_roots.map((p) => `\`${p}\``).join(", ")}`);
      }
      if (context && context.input_budget) {
        lines.push(`上下文：~${statusTokens(context.estimated_tokens ?? 0)} / ${statusTokens(context.input_budget)} (window ${statusTokens(context.context_window ?? 0)})`);
      }
      const reqCount = Array.isArray(usage?.requests) ? usage.requests.length : (usage?.requests ?? 0);
      if (usage && reqCount > 0) {
        const cost = usage.cost_usd == null ? "—" : `$${usage.cost_usd.toFixed(4)}`;
        lines.push(`累计用量：${reqCount} 次 · 输入 ${statusTokens(usage.input_tokens ?? 0)} · 输出 ${statusTokens(usage.output_tokens ?? 0)} · 费用 ${cost}`);
      }
      if (show.goal) {
        lines.push(`目标：${show.goal.text}${show.goal.done ? " (已完成)" : ""}`);
      }
      if (show.auto) {
        const used = show.auto.turns_used ?? 0;
        const max = show.auto.budget?.turns;
        lines.push(`自主模式：已运行 ${used}${max ? `/${max}` : ""} 回合`);
      }
      return card("praxis · 当前会话状态", busy ? "blue" : "grey", [
        md(lines.join("\n")),
        button("查看历史", { action: "open_history" }, "primary"),
        button("待交付队列", { action: "open_queue" }),
        button(input.watched ? "取消关注" : "关注此会话", { action: "toggle_watch", sessionId, workspace }),
        button("切换会话", { action: "open_sessions" }),
        button("刷新", { action: "open_status" }),
      ]);
    },

    history(input) {
      const elements: Array<Record<string, unknown>> = [];
      const header = input.title?.trim()
        ? `**${input.title}** (\`${input.sessionId.slice(0, 8)}\`)`
        : `会话 \`${input.sessionId.slice(0, 8)}\``;
      elements.push(md(header));
      if (input.items.length === 0) {
        elements.push(md("（暂无对话记录）"));
      } else {
        const blocks = input.items.map((item) => {
          const roleLabel = item.role === "user" ? "👤 你"
            : item.role === "assistant" ? "🤖 助手"
            : item.role === "tool" ? "🔧 工具"
            : "ℹ️ 系统";
          const ts = item.at ? ` · ${item.at.slice(0, 19).replace("T", " ")}` : "";
          return `**${roleLabel}** #${item.seq}${ts}\n${excerpt(item.text, 500)}`;
        });
        elements.push(md(excerpt(blocks.join("\n\n---\n\n"), CARD_TEXT_LIMIT)));
      }
      if (input.hasMore && input.nextBeforeSeq !== undefined) {
        elements.push(button("更早记录", { action: "open_history", beforeSeq: input.nextBeforeSeq }, "primary"));
      }
      elements.push(button("回到最新", { action: "open_history" }));
      elements.push(button("当前状态", { action: "open_status" }));
      return card("praxis · 会话历史", "grey", elements);
    },

    queue(input) {
      const elements: Array<Record<string, unknown>> = [
        md(`会话 \`${input.sessionId.slice(0, 8)}\` · 待交付消息 ${input.items.length} 条`),
      ];
      if (input.items.length === 0) {
        elements.push(md("（队列为空）"));
      } else {
        for (const item of input.items) {
          const kindLabel = item.kind === "steer" ? "补充" : item.kind === "redirect" ? "改向" : "排队";
          const paused = item.paused ? " · 已暂停" : "";
          elements.push(md(`**#${item.seq}** · ${kindLabel}${paused}\n${excerpt(item.text, 400)}`));
          elements.push(button(`删除 #${item.seq}`, { action: "dismiss_inbox", sessionId: input.sessionId, seq: item.seq }, "danger"));
        }
        elements.push(button("清空全部", { action: "clear_queue", sessionId: input.sessionId }, "danger"));
      }
      elements.push(button("刷新队列", { action: "open_queue" }));
      return card("praxis · 待交付队列", "grey", elements);
    },

    permissions(input) {
      const p = input.permissions;
      const preset = permissionsPreset(p);
      const netOn = p.network === true;
      const gpuOn = p.gpu === true;
      const elements: Array<Record<string, unknown>> = [
        md(`当前权限：**${formatPermissionsLabel(p)}**`),
      ];
      if (p.writable_roots && p.writable_roots.length > 0) {
        elements.push(md(`当前额外可写目录：${p.writable_roots.map((dir) => `\`${dir}\``).join(", ")}`));
      }
      const presets: Array<{ label: string; value: string }> = [
        { label: "只读 (read-only)", value: "read-only" },
        { label: "默认 (default)", value: "default" },
        { label: "自动 (auto)", value: "auto" },
        { label: "完全访问 (full-access)", value: "full-access" },
      ];
      const sid = input.sessionId ? { sessionId: input.sessionId } : {};
      for (const option of presets) {
        elements.push(button(
          option.label,
          { action: "set_control", ...sid, kind: "permissions", value: option.value },
          option.value === preset ? "primary" : "default",
        ));
      }
      elements.push(button(
        netOn ? "自动模式 + 关闭网络" : "自动模式 + 开启网络",
        { action: "toggle_auto_grant", ...sid, field: "network", value: !netOn },
        netOn ? "primary" : "default",
      ));
      elements.push(button(
        gpuOn ? "自动模式 + 关闭 GPU" : "自动模式 + 开启 GPU",
        { action: "toggle_auto_grant", ...sid, field: "gpu", value: !gpuOn },
        gpuOn ? "primary" : "default",
      ));
      elements.push(md("需指定额外可写目录请发送文本命令：\n`/permissions auto --network --gpu --writable /data/dir`"));
      return card("praxis · 权限设置", "grey", elements);
    },

    status(input, show) {
      return statusCard(input, show);
    },

    choice(input) {
      const { pager } = input;
      const sid = input.sessionId ? { sessionId: input.sessionId } : {};
      const elements: Array<Record<string, unknown>> = [md(`当前：**${input.current ?? "默认"}**${pager?.filter ? ` · 筛选：\`${pager.filter}\`` : ""}`)];
      for (const option of input.options) {
        elements.push(button(
          option.label,
          { action: "set_control", ...sid, kind: input.kind, value: option.value },
          option.value === input.current ? "primary" : "default",
        ));
      }
      if (pager && pager.pages > 1) {
        elements.push(md(`第 ${pager.page + 1}/${pager.pages} 页`));
        if (pager.page > 0) elements.push(button("上一页", { action: "model_page", ...sid, page: pager.page - 1, filter: pager.filter }));
        if (pager.page < pager.pages - 1) elements.push(button("下一页", { action: "model_page", ...sid, page: pager.page + 1, filter: pager.filter }));
      }
      return card(input.title, "grey", elements);
    },

    help() {
      return card("praxis · 帮助", "grey", [
        md([
          "直接发文本或图片：空闲时开始回合，忙时按 `/behavior`（默认排队 / 可选补充或改向）交付。",
          "`/sessions` · `/new` · `/fork [名]`：查看全部会话、切换、新建或派生分支。",
          "`/watch` · `/unwatch [id]`：关注或取消关注指定会话进度（即使切换到其他会话仍接收通知）。",
          "`/workspace`：选择或切换工作区。",
          "`/overview` · `/status` · `/logs [行数]`：全局总览、当前会话状态或 Daemon 最近日志。",
          "`/history [more]`：查看当前会话最近对话摘录并翻页。",
          "`/queue [clear]` · `/drop <seq>`：查看、删除或清空待交付队列。",
          "`/behavior [queue|steer|redirect]`：切换会话忙时收到消息的处理方式。",
          "`/steer 内容` · `/redirect 内容` · `/cancel`：插话、改道或取消当前回合。",
          "`/model [名]` · `/mode [build|plan]` · `/effort [级]`：切换模型、模式与推理强度。",
          "`/permissions [auto --network --gpu --writable /path]`：配置沙箱与开放权限。",
          "`/goal [clear|<文本>]` · `/auto [unlimited] [turns=N time=1h cost=5] [<任务>] | off`：目标与自主模式。",
          "`/compact` · `/fold` · `/unfold` · `/reload` · `/name <名字>` · `/diff` · `/revert` · `/refine`。",
          "以 `//` 开头可把斜杠文本原样发给模型；未识别的单斜杠命令会提示错误。",
        ].join("\n")),
        ...navButtons(),
      ]);
    },
  };
}
