import { randomUUID } from "node:crypto";
import { pageOf } from "./history.js";
import { button, md, menuCard } from "./cards.js";
import type { CardAction, FeishuCard, PersistedState } from "./contracts.js";
import type { RpcClient } from "./rpc.js";
import type {
  Origin,
  SessionSummary,
  TaskListResult,
  SharedTask,
  TaskChange,
  BotTemplates,
  BotTemplateInfo,
  SessionCreateResult,
  ScheduleInfo,
  ScheduleListResult,
  ScheduleRunsResult,
  InboxQueueResult,
  SessionSearchParams,
  SessionSearchResult,
  SessionHistoryAroundResult,
  MemoryListResult,
  MemorySearchResult,
  MemoryInfo,
  MemoryDigestResult,
  ForumCreatePostResult,
} from "./rpc-types.js";

type Input = Record<string, unknown>;
type Field = [string, string, string?];
type Open = Extract<CardAction, { action: "open_work" }>;
const field = (input: Input, key: string) => String(input[key] ?? "").trim();
const required = (input: Input, key: string) => {
  const value = field(input, key);
  if (!value) throw Error("请填写 " + key);
  return value;
};
const chunks = (text: string) => text.match(/[\s\S]{1,1650}/gu) ?? [""];
const name = (s: SessionSummary) => s.name || s.title || s.session_id.slice(0, 8);
const stamp = (ms: number) => new Date(ms).toLocaleString("zh-CN", { hour12: false });
const split = (text: string) => text.split(/[\s,，]+/).filter(Boolean);
const label = { pending: "待办", in_progress: "进行中", done: "完成", blocked: "阻塞", cancelled: "已取消" };

export class WorkFormError extends Error {
  constructor(
    message: string,
    readonly card: FeishuCard,
  ) {
    super(message);
  }
}

export function workbench(deps: {
  rpc: () => RpcClient;
  origin: Origin;
  state: PersistedState;
  persist: () => Promise<void>;
  sessions: () => Promise<SessionSummary[]>;
  start: (chat: string, id: string, turn: string) => Promise<void>;
}) {
  type Page = () => Promise<FeishuCard>;
  type Submit = (input: Input, key: string) => Promise<FeishuCard>;
  const refs = new Map<string, { chat: string; run: Submit; write: boolean }>();
  async function invoke(chat: string, ref: string, input: Input = {}) {
    const entry = refs.get(ref);
    if (!entry || entry.chat !== chat) throw Error("此操作已结束或卡片已过期，请从 /help 重新打开");
    try {
      const card = await entry.run(input, `work:${ref}`);
      if (entry.write) refs.delete(ref);
      return card;
    } catch (error) {
      if (error instanceof WorkFormError) refs.delete(ref);
      throw error;
    }
  }
  async function open(chat: string, action: Open) {
    const binding = deps.state.sessions[chat];
    let workspace = binding?.bot_scope === "global" ? undefined : binding?.workspace;
    const sid = action.sessionId ?? binding?.session_id;
    const call = <T>(method: string, params: object = {}) =>
      deps.rpc().call<T>(method, { ...params, origin: deps.origin });
    function link(run: Submit, write = false) {
      const ref = randomUUID();
      refs.set(ref, { chat, run, write });
      if (refs.size > 2000) refs.delete(refs.keys().next().value!);
      return { action: "work_action", ref };
    }
    const nav = (text: string, page: Page) =>
      button(
        text,
        link(() => page()),
      );
    const commit = (text: string, run: Submit, type = "primary") => button(text, link(run, true), type);
    const menu = (title: string, elements: FeishuCard[]) =>
      menuCard(
        "Praxis · " + title,
        "blue",
        elements,
        ["search", "memory", "forum", "digest"].includes(action.page) ? "knowledge" : "automation",
      );
    function form(title: string, fields: Field[], submit: string, run: Submit, extra: FeishuCard[] = []) {
      const navigation = [...extra];
      const heading = title;
      const extended = fields.filter(([, , value]) => (value?.length ?? 0) > 1000);
      const elements: FeishuCard[] = fields.flatMap(([key, title, value]) => {
        const long = (value?.length ?? 0) > 1000;
        if (long)
          navigation.push(
            nav("查看原文 · " + title, async () =>
              read(title, value!, [nav("返回编辑", async () => form(heading, fields, submit, run, extra))]),
            ),
          );
        return [
          md(long ? `${title} · 留空保留全部 ${value!.length} 字，填写则替换全文` : title),
          {
            tag: "input",
            name: key,
            width: "fill",
            input_type: "multiline_text",
            rows: 2,
            max_length: 1000,
            default_value: long ? undefined : value,
            placeholder: { tag: "plain_text", content: title },
          },
        ];
      });
      const submitFields: Submit = async (input, key) => {
        const values = { ...input };
        for (const [name, , value] of extended)
          if (input[name] === undefined || (deps.origin.channel !== "telegram" && !field(input, name)))
            values[name] = value;
        try {
          return await run(values, key);
        } catch (error) {
          if (deps.origin.channel === "telegram") throw error;
          const retryFields: Field[] = fields.map(([name, label, value]) => [
            name,
            label,
            typeof values[name] === "string" ? String(values[name]) : value,
          ]);
          // Refresh the SDK click revision while retaining the operation receipt on retries.
          const retry = form(heading, retryFields, submit, (next) => run(next, key), extra);
          throw new WorkFormError(error instanceof Error ? error.message : "处理失败", retry);
        }
      };
      elements.push({ ...commit(submit, submitFields), name: "submit", form_action_type: "submit" });
      return menu(title, [{ tag: "form", name: "work", elements }, ...navigation]);
    }
    function page<T>(
      title: string,
      items: T[],
      show: (item: T, pageIndex: number) => FeishuCard[],
      extra: FeishuCard[] = [],
      index = 0,
    ): FeishuCard {
      const view = pageOf(items, 5, index);
      const buttons = view.items.flatMap(item => show(item, view.page));
      const move = (i: number) => async () => page(title, items, show, extra, i);
      if (!items.length) buttons.push(md("暂无记录"));
      if (view.page > 0) buttons.push(nav("上一页", move(view.page - 1)));
      if (view.page + 1 < view.pages) buttons.push(nav("下一页", move(view.page + 1)));
      return menu(title, [...buttons, ...extra]);
    }
    function read(title: string, text: string, extra: FeishuCard[], index = 0): FeishuCard {
      const pages = chunks(text);
      const controls = [md(pages[index] || "（空）")];
      if (index) controls.push(nav("上一段", async () => read(title, text, extra, index - 1)));
      if (index + 1 < pages.length)
        controls.push(nav("下一段", async () => read(title, text, extra, index + 1)));
      return menu(title, controls.concat(extra));
    }
    async function queue(session_id: string, text: string, client_msg_id: string): Promise<FeishuCard> {
      const r = await call<InboxQueueResult>("inbox/queue", { session_id, text, client_msg_id });
      if (r.turn_id) await deps.start(chat, session_id, r.turn_id);
      return menu("派发回执", [
        md(`${r.duplicate ? "已受理 · " : ""}${r.turn_id ? "已启动 " + r.turn_id : "已排队"} · #${r.seq}`),
      ]);
    }
    async function taskList(
      filter: "active" | "all" | "mine" | "free" | "blocked" = "active",
      index = 0,
    ): Promise<FeishuCard> {
      const { tasks } = await call<TaskListResult>("tasks/list");
      const open = tasks.filter((t) => !["done", "cancelled"].includes(t.status));
      const groups = {
        active: open,
        all: tasks,
        mine: open.filter((t) => t.assignee === "owner"),
        free: open.filter((t) => !t.assignee),
        blocked: open.filter((t) => t.status === "blocked"),
      };
      const names = { active: "未完成", all: "全部", mine: "我的", free: "待认领", blocked: "阻塞" };
      return page(
        `共享任务 · ${names[filter]} ${groups[filter].length}`,
        groups[filter],
        (t, pageIndex) => [
          nav(
            `#${t.id} ${label[t.status]} · ${t.title.slice(0, 24)}${t.due_date ? ` · ${t.due_date.slice(5)}` : ""}`,
            () => task(t.id, () => taskList(filter, pageIndex)),
          ),
        ],
        [
          nav("新建任务", () => taskForm(undefined, undefined, () => taskList(filter, index))),
          nav("筛选任务", async () =>
            menu(
              "筛选任务",
              (Object.keys(names) as (keyof typeof names)[]).map((key) =>
                nav(`${names[key]} · ${groups[key].length}`, () => taskList(key)),
              ),
            ),
          ),
        ],
        index,
      );
    }
    async function taskForm(t?: SharedTask, parent_id?: number, back: Page = taskList): Promise<FeishuCard> {
      return form(
        t ? `编辑 #${t.id}` : parent_id ? `新建子任务 · #${parent_id}` : "新建任务",
        [
          ["title", "标题", t?.title],
          ["start", "开始 YYYY-MM-DD", t?.start_date ?? ""],
          ["due", "截止 YYYY-MM-DD", t?.due_date ?? ""],
          ["notes", "说明与交付记录", t?.notes],
        ],
        "保存任务",
        async (v, key) => {
          const row = await call<SharedTask>("tasks/change", {
            action: t ? "update" : "create",
            id: t?.id,
            version: t?.version,
            parent_id,
            title: required(v, "title"),
            start_date: field(v, "start"),
            due_date: field(v, "due"),
            notes: field(v, "notes"),
            client_msg_id: key,
          });
          return task(row.id, back);
        },
        [nav("任务列表", back)],
      );
    }
    async function task(id: number, back: Page = taskList): Promise<FeishuCard> {
      const { tasks } = await call<TaskListResult>("tasks/list");
      const t = tasks.find((x) => x.id === id);
      if (!t) throw Error("任务不存在");
      const sessions = await deps.sessions();
      const who = sessions.find((s) => s.session_id === t.assignee);
      const change = (patch: TaskChange) => async (_: Input, key: string) => {
        await call("tasks/change", { ...patch, id, version: t.version, client_msg_id: key });
        return task(id, back);
      };
      const controls = [
        nav("编辑", () => taskForm(t, undefined, back)),
        nav("分配", async () =>
          page(
            "选择负责人",
            sessions,
            (s) => [
              commit(
                `${s.bot_scope ? "Bot" : "Chat"} · ${name(s).slice(0, 22)} · ${s.session_id.slice(0, 6)}`,
                change({ action: "assign", assignee: s.session_id }),
              ),
            ],
            [
              commit("我", change({ action: "assign", assignee: "owner" })),
              commit("取消分配", change({ action: "assign", assignee: "" })),
            ],
          ),
        ),
      ];
      if (!t.assignee) controls.push(commit("我来认领", change({ action: "claim" })));
      if (who && !["done", "cancelled"].includes(t.status))
        controls.push(
          commit("派发执行", async (_, key) => {
            const latest = (await call<TaskListResult>("tasks/list", { id })).tasks[0];
            if (latest?.version !== t.version) throw Error("任务已更新，请刷新");
            return queue(
              who.session_id,
              `请用 praxis.tasks.claim(${id}) 认领并完成共享任务 #${id}「${t.title}」，完成后用 praxis.tasks.update 记录结果。\n${t.notes}`,
              key,
            );
          }),
        );
      controls.push(
        nav("新建子任务", () => taskForm(undefined, id, back)),
        nav("更新状态", async () =>
          menu(
            "更新状态",
            (Object.keys(label) as SharedTask["status"][]).map((status) =>
              commit(label[status], change({ action: "update", status })),
            ),
          ),
        ),
      );
      if (t.parent_id) controls.push(nav("父任务", () => task(t.parent_id!, back)));
      const children = tasks.filter((x) => x.parent_id === id);
      if (children.length)
        controls.push(
          nav(`子任务 · ${children.length}`, async () =>
            page("子任务", children, (c) => [nav(`#${c.id} ${c.title.slice(0, 30)}`, () => task(c.id, back))]),
          ),
        );
      controls.push(nav("任务列表", back));
      return read(
        `#${id} ${t.title.slice(0, 40)}`,
        `${label[t.status]} · ${who ? name(who) : t.assignee === "owner" ? "我" : t.assignee || "未分配"}\n${t.start_date || "未排期"} — ${t.due_date || "无截止日期"}\n\n${t.notes}`,
        controls,
      );
    }
    async function history(query: SessionSearchParams, previous?: Page): Promise<FeishuCard> {
      const back = () => history(query, previous);
      const result = await call<SessionSearchResult>("session/search", { ...query, limit: 5 });
      const controls = result.items.flatMap((h) => [
        md(`${h.name || h.session_id.slice(0, 8)} · ${h.at}\n${h.snippet.slice(0, 220)}`),
        nav(`${h.kind} #${h.seq} · 查看原文`, () => event(h.session_id, h.seq, back)),
      ]);
      if (previous) controls.push(nav("上一页", previous));
      if (result.next_before != null)
        controls.push(nav("更早记录", () => history({ ...query, before: result.next_before }, back)));
      if (!result.items.length) controls.push(md("没有匹配的记录"));
      return menu("历史检索", [...controls, nav("更改条件", () => searchForm(query))]);
    }
    async function searchForm(p: SessionSearchParams = {}): Promise<FeishuCard> {
      return form(
        "跨会话检索",
        [
          ["query", "关键词或 kind:tool contains:路径 since:7d until:日期 group:分组", p.query],
          ["sessions", "会话 ID，逗号分隔", p.scope?.session_ids?.join(",") ?? p.scope?.session_id ?? undefined],
          ["project", "项目根目录", p.scope?.project ?? ""],
          ["workspace", "精确工作区", p.scope?.workspace ?? ""],
          ["bots", "排除 Bot 填 0", p.scope?.include_bots === false ? "0" : "1"],
        ],
        "检索",
        async (v) => {
          const ids = split(field(v, "sessions"));
          return history({
            query: field(v, "query"),
            scope: {
              session_ids: ids.length ? ids : undefined,
              project: field(v, "project") || undefined,
              workspace: field(v, "workspace") || undefined,
              include_bots: field(v, "bots") !== "0",
            },
          });
        },
        [
          md("类型可选 title、question、answer、report、error、tool、output。标题包含首问。"),
          ...(sid ? [nav("本会话", () => history({ scope: { session_id: sid } }))] : []),
          ...(workspace ? [nav("当前工作区", () => history({ scope: { workspace } }))] : []),
        ],
      );
    }
    async function event(session_id: string, seq: number, results?: Page): Promise<FeishuCard> {
      const win = await call<SessionHistoryAroundResult>("session/historyAround", {
        session_id,
        seq,
        before: 0,
        after: 0,
      });
      const ev = win.events.find((e) => e.seq === seq);
      if (!ev) throw Error("原始事件已不可用");
      const text = JSON.stringify(ev.payload, null, 2);
      const controls = [nav("搜索此会话", () => history({ scope: { session_id } }))];
      if (results) controls.push(nav("返回检索结果", results));
      if (win.links.length)
        controls.push(
          nav(`关联记录 · ${win.links.length}`, async () =>
            page("事件关联", win.links, (l) => [
              nav(`${l.relation} · ${l.kind} #${l.seq}`, () => event(session_id, l.seq, results)),
            ], [nav("返回原文", () => event(session_id, seq, results))]),
          ),
        );
      if (ev.kind === "turn_finished" || ev.kind === "agent_report") {
        const payload = ev.payload as { text?: string; message?: string };
        controls.push(
          nav("追加到 Bot 草稿", () => handoff(session_id, seq, payload.text || payload.message || text)),
        );
      }
      return read(`${session_id.slice(0, 8)} · ${ev.kind} #${seq}`, text, controls);
    }
    async function memories(query = "", offset = 0, index = 0): Promise<FeishuCard> {
      const rows = query
        ? (await call<MemorySearchResult>("memory/search", { query, workspace, limit: 50 })).hits.map(
            (x) => x.memory,
          )
        : (await call<MemoryListResult>("memory/list", { workspace, limit: 25, offset })).memories;
      const extra = [
        nav("新建记忆", () => memoryForm()),
        nav("检索或按 ID 读取", async () =>
          form("检索记忆", [["q", "关键词或 #ID"]], "读取", async (v) => {
            const q = required(v, "q");
            return q.startsWith("#") ? memory(q.slice(1)) : memories(q);
          }),
        ),
      ];
      if (sid) extra.push(nav("预览会话记忆", () => digest(sid)));
      if (offset > 0) extra.push(nav("上一批", () => memories("", offset - 25)));
      if (!query && rows.length === 25) extra.push(nav("继续加载", () => memories("", offset + 25)));
      return page(
        "记忆",
        rows,
        (m, index) => [nav(`${m.scope} · ${m.title.slice(0, 30)}`, () => memory(m.id, () => memories(query, offset, index)))],
        extra,
        index,
      );
    }
    async function memory(id: string, back: Page = () => memories()): Promise<FeishuCard> {
      const m = await call<MemoryInfo>("memory/get", { id, workspace });
      return read(m.title, `${m.id}\n${m.scope} · ${m.workspace || "全局"} · ${m.kind}\n\n${m.content}`, [
        nav("编辑", () => memoryForm(m)),
        nav("删除", async () =>
          menu("删除记忆", [
            md(m.title),
            commit(
              "确认删除",
              async () => {
                await call("memory/delete", { id: m.id, workspace });
                return menu("已删除", [nav("返回记忆", () => memories())]);
              },
              "danger",
            ),
          ]),
        ),
        ...(m.source_session_id
          ? [
              nav(`来源 ${m.source_session_id.slice(0, 8)}`, () =>
                history({ scope: { session_id: m.source_session_id } }),
              ),
            ]
          : []),
        nav("记忆列表", back),
      ]);
    }
    async function memoryForm(m?: MemoryInfo, preview = false, source = sid): Promise<FeishuCard> {
      return form(
        preview ? "编辑提取结果" : m ? "编辑记忆" : "新建记忆",
        [
          ["title", "标题", m?.title],
          ["scope", "范围 project / global", m?.scope ?? (workspace ? "project" : "global")],
          ["body", "内容", m?.content],
        ],
        "保存记忆",
        async (v) => {
          const fields = {
            workspace,
            title: required(v, "title"),
            scope: required(v, "scope"),
            content: required(v, "body"),
          };
          const result =
            m && !preview
              ? await call<MemoryInfo>("memory/update", { ...fields, id: m.id })
              : await call<MemoryInfo>("memory/create", {
                  ...fields,
                  kind: m?.kind || "fact",
                  source_session_id: source,
                });
          return menu("记忆已保存", [
            md(`${result.title} · ${result.scope} · ${result.id}\n${result.content.slice(0, 300)}`),
            nav("查看详情", () => memory(result.id)),
          ]);
        },
      );
    }
    async function digest(session_id: string): Promise<FeishuCard> {
      const preview = await call<MemoryDigestResult>("memory/digest", {
        session_id,
        save: false,
        scope: workspace ? "project" : "global",
      });
      return page("提取预览 · 尚未写入", preview.memories, (m) => [
        md(m.content.slice(0, 260)),
        nav("编辑 · " + m.title.slice(0, 25), () => memoryForm(m, true, session_id)),
      ]);
    }
    async function forum(session_id: string, seq: number): Promise<FeishuCard> {
      const w = await call<SessionHistoryAroundResult>("session/historyAround", {
        session_id,
        seq,
        before: 0,
        after: 0,
      });
      const e = w.events.find((e) => e.seq === seq && e.kind === "turn_finished");
      if (!e) throw Error("未找到原始回复");
      const body = (e.payload as { text: string }).text;
      return form(
        "论坛草稿",
        [
          ["title", "标题", body.split("\n")[0]?.slice(0, 70)],
          ["body", "正文", body],
        ],
        "发布到 Praxis 论坛",
        async (v) => {
          const result = await call<ForumCreatePostResult>("forum/post", {
            title: required(v, "title"),
            body: required(v, "body"),
            workspace,
          });
          return menu("已发布", [md(result.post.id)]);
        },
      );
    }
    async function bots() {
      return (await deps.sessions()).filter(s => s.bot_scope === "global" || (s.bot_scope === "workspace" && s.workspace === workspace));
    }
    async function library(filter = ""): Promise<FeishuCard> {
      const { templates } = await call<BotTemplates>("bot/templates");
      const matches = templates.filter((t) =>
        Object.values(t).join(" ").toLowerCase().includes(filter.toLowerCase()),
      );
      return page(
        `模板 · ${filter || "全部"} · ${matches.length}`,
        matches,
        (t) => [
          nav(`${t.name} · ${t.category}`, async () =>
            read(t.name, `${t.summary}\n\n**首项任务**\n${t.firstTask}\n\n**交付格式**\n${t.output}`, [
              nav("使用此模板", () => botForm(t)),
              nav("返回模板库", () => library(filter)),
            ]),
          ),
        ],
        [
          nav("分类与检索", async () =>
            form(
              "模板检索",
              [["q", "关键词", filter]],
              "查找",
              async (v) => library(field(v, "q")),
              [...new Set(templates.map((t) => t.category))].map((c) => nav(c, () => library(c))),
            ),
          ),
          nav("空白创建", () => botForm()),
          nav("管理已有 Bot", () => botList()),
        ],
      );
    }
    async function botList(index = 0): Promise<FeishuCard> {
      const rows = await bots();
      return page(
        `Bot 工作台 · ${rows.length} 个`,
        rows,
        (s, pageIndex) => [
          nav(
            `${draft(s.session_id) ? "草稿 · " : ""}${name(s)} · ${s.bot_scope === "global" ? "全局" : "工作区"}`,
            () => bot(s.session_id, pageIndex),
          ),
        ],
        [
          nav("模板库", () => library()),
          nav("工作动态", async () =>
            menu("工作动态", [
              nav("最近交付", () => results(rows, false)),
              nav("异常", () => results(rows, true)),
              nav("即将运行", () => schedules(rows)),
              nav("返回 Bot 工作台", botList),
            ]),
          ),
        ],
        index,
      );
    }
    async function results(rows: SessionSummary[], errors: boolean): Promise<FeishuCard> {
      if (!rows.length) return menu("没有可用 Bot", [nav("模板库", () => library())]);
      return history({
        scope: { session_ids: rows.map((b) => b.session_id) },
        kinds: errors ? ["error"] : ["answer", "report"],
        sort: "recent",
      });
    }
    async function botForm(
      template?: BotTemplateInfo,
      existing?: SessionSummary,
      scope?: "global" | "workspace",
    ): Promise<FeishuCard> {
      if (!existing && !scope)
        return menu("新建 Bot · 选择范围", [
          md("**全局** · 与其他全局 Bot 共用文件目录，保留独立会话。"),
          nav("全局 Bot", () => botForm(template, undefined, "global")),
          ...(workspace
            ? [
                md(`**工作区** · ${workspace}`),
                nav("当前工作区", () => botForm(template, undefined, "workspace")),
              ]
            : [md("如需绑定项目，先从工作台切换工作区。")]),
          nav("返回模板库", () => library()),
        ]);
      const fields: Field[] = [["name", "名称", existing?.name || template?.name]];
      fields.push(["role", "长期职责", existing?.bot_instructions ?? template?.instructions]);
      return form(
        existing ? "编辑 Bot" : "新建 Bot",
        fields,
        existing ? "保存职责" : "创建并配置首项任务",
        async (v, key) => {
          const info = { name: required(v, "name"), instructions: field(v, "role") };
          if (existing) {
            await call("bot/update", { ...info, session_id: existing.session_id });
            return bot(existing.session_id);
          }
          const created = await call<SessionCreateResult>("bot/create", {
            ...info,
            workspace: scope === "workspace" ? workspace : undefined,
            client_msg_id: key,
          });
          return compose(created.session_id, template);
        },
        existing
          ? [nav("返回 Bot", () => bot(existing.session_id))]
          : [
              md(`范围 · ${scope === "global" ? "全局" : workspace}`),
              nav("更改范围", () => botForm(template)),
            ],
      );
    }
    const draftKey = (id: string) => JSON.stringify([chat, id]);
    const draft = (id: string) => deps.state.botDrafts?.[draftKey(id)] ?? "";
    async function saveDraft(id: string, text: string) {
      const drafts = (deps.state.botDrafts ??= {});
      if (text) drafts[draftKey(id)] = text;
      else delete drafts[draftKey(id)];
      await deps.persist();
    }
    async function handoff(source: string, seq: number, text: string): Promise<FeishuCard> {
      return page(
        "选择接收草稿的 Bot",
        (await bots()).filter((s) => s.session_id !== source),
        (s) => [
          commit(name(s), async () => {
            await saveDraft(
              s.session_id,
              [draft(s.session_id), `来源 ${source} #${seq}\n${text}`].filter(Boolean).join("\n\n"),
            );
            return menu("已追加草稿 · 未发送", [nav("查看草稿", () => compose(s.session_id))]);
          }),
        ],
      );
    }
    async function bot(id: string, index = 0): Promise<FeishuCard> {
      const s = (await bots()).find((s) => s.session_id === id);
      if (!s) throw Error("Bot 已归档或不可用");
      return read(name(s), `${s.bot_scope} · ${id}\n${s.bot_instructions || "暂无职责"}`, [
        nav(draft(id) ? "继续草稿" : "新建任务", () => compose(id)),
        nav("编辑职责", () => botForm(undefined, s)),
        nav("定时计划", () => schedules([s], id)),
        nav("运行记录", () => runs(id)),
        nav("最近交付", () => results([s], false)),
        nav("异常", () => results([s], true)),
        button("进入会话", { action: "select_session", sessionId: id, workspace: s.workspace }),
        nav("Bot 工作台", () => botList(index)),
      ]);
    }
    async function compose(id: string, template?: BotTemplateInfo, plan?: ScheduleInfo): Promise<FeishuCard> {
      const base = draft(id);
      const sources: string[] = [];
      const sourceNames = new Map<string, string>();
      const choose = async (): Promise<FeishuCard> => {
        const chats = (await deps.sessions()).filter((s) => !s.bot_scope);
        const redraw = async (index: number): Promise<FeishuCard> =>
          page(
            `参考对话 · 已选 ${sources.length}`,
            chats,
            (s, pageIndex) => [
              nav(
                `${sources.includes(s.session_id) ? "✓ " : ""}${name(s).slice(0, 22)} · ${s.session_id.slice(0, 6)}`,
                async () => {
                  const i = sources.indexOf(s.session_id);
                  if (i < 0) {
                    sources.push(s.session_id);
                    sourceNames.set(s.session_id, name(s));
                  } else sources.splice(i, 1);
                  return redraw(pageIndex);
                },
              ),
            ],
            [nav("完成选择", options)],
            index,
          );
        return redraw(0);
      };
      const options = async (): Promise<FeishuCard> =>
        menu(plan ? "修改计划 · 选择执行方式" : "任务 · 选择执行方式", [
          ...(plan
            ? [nav("保留原时间", () => configure(`${plan.kind} ${plan.spec}`, "更新计划"))]
            : [
                md(
                  sources.length
                    ? `参考对话 · ${sources.map((s) => sourceNames.get(s)).join("、")}`
                    : "可先选择参考对话。留空时由任务说明决定资料范围。",
                ),
                nav("选择参考对话", choose),
                nav("存为草稿", () => configure("draft", "保存草稿")),
                nav("立即执行", () => configure("now", "派发执行")),
              ]),
          md("**定时运行** · 使用主机当地时间，下一步可以调整时刻。"),
          nav("每天", () => configure("daily", "保存每日计划")),
          nav("工作日", () => configure("weekdays", "保存工作日计划")),
          nav("每周", () => configure("weekly", "保存每周计划")),
          nav("固定间隔", () => configure("interval", "保存间隔计划")),
          nav("指定时间", () => configure("once", "保存一次性计划")),
          nav("自定义规则", () => configure("custom", "保存计划")),
          nav("返回 Bot", () => bot(id)),
        ]);
      const configure = async (mode: string, label: string): Promise<FeishuCard> => {
        const fields: Field[] = [];
        if (mode === "weekly") fields.push(["day", "星期几 · 1 至 7", "5"]);
        if (["daily", "weekdays", "weekly"].includes(mode))
          fields.push(["time", "主机当地时间 HH:mm", "18:00"]);
        if (mode === "interval") fields.push(["interval", "运行间隔，例如 2h 或 30m", "2h"]);
        if (mode === "once") fields.push(["at", "执行时间，含时区，例如 2030-01-01T09:00:00+08:00"]);
        if (mode === "custom")
          fields.push(["when", "规则 · every / cron / at", plan ? `${plan.kind} ${plan.spec}` : "every 2h"]);
        if (!plan) fields.push(["output", "交付要求（可选）", template?.output]);
        fields.push(["body", "任务指令", plan?.prompt ?? template?.firstTask ?? base]);
        return form(
          label,
          fields,
          label,
          async (v, key) => {
            let when = mode;
            if (mode === "custom") when = required(v, "when");
            if (mode === "once") when = "at " + required(v, "at");
            if (mode === "interval") when = "every " + required(v, "interval");
            if (["daily", "weekdays", "weekly"].includes(mode)) {
              const clock = required(v, "time");
              if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(clock)) throw Error("请输入 24 小时时间，例如 18:30");
              const [hour, minute] = clock.split(":").map(Number);
              const day = mode === "weekly" ? required(v, "day") : "";
              if (mode === "weekly" && !/^[1-7]$/.test(day)) throw Error("星期几请输入 1 至 7");
              when = `cron ${minute} ${hour} * * ${day ? Number(day) % 7 : mode === "daily" ? "*" : "1-5"}`;
            }
            const body = required(v, "body"),
              output = field(v, "output");
            if (sources.length) {
              const chats = await deps.sessions();
              for (const source of sources)
                if (!chats.some((s) => s.session_id === source && !s.bot_scope))
                  throw Error(`不可用的 Chat ID ${source}`);
            }
            const prompt = [
              body,
              output && `交付要求\n${output}`,
              sources.length
                ? `查阅对话时只使用这些会话 ID，引用对应的事件序号。\n${JSON.stringify(sources)}`
                : "",
            ]
              .filter(Boolean)
              .join("\n\n");
            if (!plan && draft(id) !== base) throw Error("草稿已更新，请重新打开");
            if (!plan && when === "draft") {
              await saveDraft(id, prompt);
              return menu("已保存草稿", [nav("继续编辑", () => compose(id)), nav("返回 Bot", () => bot(id))]);
            }
            if (!plan && when === "now") {
              const receipt = await queue(id, prompt, key);
              if (base) await saveDraft(id, "");
              return receipt;
            }
            const parts = /^(at|cron|every)\s+(.+)$/.exec(when);
            if (!parts) throw Error("请输入 every 2h、cron 0 9 * * 1-5 或 at 时间");
            const [, kind, spec] = parts;
            const cadence = plan?.kind === kind && plan?.spec === spec ? {} : { kind, spec };
            const saved = await call<ScheduleInfo>(plan ? "schedule/update" : "schedule/add", {
              ...(plan ? { id: plan.id, version: plan.version } : { session_id: id }),
              ...cadence,
              prompt,
              client_msg_id: key,
            });
            if (!plan && base) await saveDraft(id, "");
            return menu("计划已保存", [
              md(`下次运行 ${stamp(saved.next_at)}`),
              nav("查看 Bot", () => bot(id)),
            ]);
          },
          [nav("更改执行方式", options), nav("返回 Bot", () => bot(id))],
        );
      };
      return options();
    }
    async function schedules(rows: SessionSummary[], session_id?: string): Promise<FeishuCard> {
      const ids = new Map(rows.map((s) => [s.session_id, name(s)]));
      const plans = (await call<ScheduleListResult>("schedule/list", { session_id })).schedules
        .filter((s) => ids.has(s.session_id) && s.purpose !== "quota_park")
        .sort((a, b) => a.next_at - b.next_at);
      return page(
        "即将运行",
        plans,
        (p) => [
          md(`${ids.get(p.session_id)} · ${stamp(p.next_at)}\n${p.prompt.slice(0, 140)}`),
          nav("计划详情", async () =>
            read(`${p.kind} ${p.spec}`, p.prompt, [
              nav("修改", () => compose(p.session_id, undefined, p)),
              nav("运行记录", () => runs(p.session_id, p.id)),
              commit(
                "删除计划",
                async () => {
                  await call("schedule/remove", { id: p.id, version: p.version });
                  return menu("已删除计划", [nav("返回 Bot", () => bot(p.session_id))]);
                },
                "danger",
              ),
            ]),
          ),
        ],
        session_id
          ? [nav("添加计划", () => compose(session_id)), nav("返回 Bot", () => bot(session_id))]
          : [nav("Bot 工作台", botList)],
      );
    }
    async function runs(session_id: string, schedule_id?: string, before?: number, previous?: Page): Promise<FeishuCard> {
      const back = () => runs(session_id, schedule_id, before, previous);
      const result = await call<ScheduleRunsResult>("schedule/runs", {
        session_id,
        schedule_id,
        before,
        limit: 5,
      });
      return page(
        "运行记录",
        result.items,
        (r) => [
          nav(`${stamp(r.scheduled_at)} · ${r.status}`, async () =>
            read(`运行 #${r.id}`, r.result || r.prompt, [
              nav("查看投递原文", () => event(session_id, r.seq)),
              nav("返回运行记录", back),
              ...(r.result ? [nav("追加到 Bot 草稿", () => handoff(session_id, r.seq, r.result!))] : []),
            ]),
          ),
        ],
        [
          ...(previous ? [nav("上一页", previous)] : []),
          ...(result.next_before != null ? [nav("更早运行", () => runs(session_id, schedule_id, result.next_before!, back))] : []),
          nav("返回 Bot", () => bot(session_id)),
        ],
      );
    }
    switch (action.page) {
      case "tasks":
        return taskList();
      case "bots":
        return botList();
      case "templates":
        return library();
      case "search":
        return searchForm();
      case "memory":
        return memories();
      case "digest":
      case "forum": {
        if (!sid || !action.seq) throw Error("缺少来源回合");
        const source = (await deps.sessions()).find((s) => s.session_id === sid);
        if (!source) throw Error("来源会话不可用");
        workspace = source.bot_scope === "global" ? undefined : source.workspace;
        return action.page === "digest" ? digest(sid) : forum(sid, action.seq);
      }
    }
  }
  return { open, invoke };
}
