import { randomUUID } from "node:crypto";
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
    const card = await entry.run(input, `work:${ref}`);
    if (entry.write) refs.delete(ref);
    return card;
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
      if (refs.size > 512) refs.delete(refs.keys().next().value!);
      return { action: "work_action", ref };
    }
    const nav = (text: string, page: Page) => button(text, link(page));
    const commit = (text: string, run: Submit, type = "primary") => button(text, link(run, true), type);
    const menu = (title: string, elements: FeishuCard[]) =>
      menuCard("Praxis · " + title, "blue", elements, "tools");
    function form(title: string, fields: Field[], submit: string, run: Submit, extra: FeishuCard[] = []) {
      const heading = title;
      const extended = fields.filter(([, , value]) => (value?.length ?? 0) > 1000);
      const elements: FeishuCard[] = fields.flatMap(([key, title, value]) => {
        const long = (value?.length ?? 0) > 1000;
        if (long)
          extra.push(
            nav("查看原文 · " + title, async () =>
              read(title, value!, [nav("返回编辑", async () => form(heading, fields, submit, run))]),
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
      const submitFields: Submit = (input, key) => {
        const values = { ...input };
        for (const [name, , value] of extended) if (!field(input, name)) values[name] = value;
        return run(values, key);
      };
      elements.push({ ...commit(submit, submitFields), name: "submit", form_action_type: "submit" });
      return menu(title, [{ tag: "form", name: "work", elements }, ...extra]);
    }
    function page<T>(
      title: string,
      items: T[],
      show: (item: T) => FeishuCard[],
      extra: FeishuCard[] = [],
      index = 0,
    ): FeishuCard {
      const buttons = items.slice(index, index + 5).flatMap(show);
      const move = (i: number) => async () => page(title, items, show, extra, i);
      if (!items.length) buttons.push(md("暂无记录"));
      if (index > 0) buttons.push(nav("上一页", move(index - 5)));
      if (index + 5 < items.length) buttons.push(nav("下一页", move(index + 5)));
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
    async function taskList(): Promise<FeishuCard> {
      const { tasks } = await call<TaskListResult>("tasks/list");
      return page(
        "共享任务",
        tasks,
        (t) => [nav(`#${t.id} ${label[t.status]} · ${t.title.slice(0, 32)}`, () => task(t.id))],
        [nav("新建任务", () => taskForm()), nav("刷新", taskList)],
      );
    }
    async function taskForm(t?: SharedTask, parent_id?: number): Promise<FeishuCard> {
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
          return task(row.id);
        },
        [nav("任务列表", taskList)],
      );
    }
    async function task(id: number): Promise<FeishuCard> {
      const { tasks } = await call<TaskListResult>("tasks/list");
      const t = tasks.find((x) => x.id === id);
      if (!t) throw Error("任务不存在");
      const sessions = await deps.sessions();
      const who = sessions.find((s) => s.session_id === t.assignee);
      const change = (patch: TaskChange) => async (_: Input, key: string) => {
        await call("tasks/change", { ...patch, id, version: t.version, client_msg_id: key });
        return task(id);
      };
      const controls = [
        nav("编辑", () => taskForm(t)),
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
        nav("新建子任务", () => taskForm(undefined, id)),
        nav("更新状态", async () =>
          menu(
            "更新状态",
            (Object.keys(label) as SharedTask["status"][]).map((status) =>
              commit(label[status], change({ action: "update", status })),
            ),
          ),
        ),
      );
      if (t.parent_id) controls.push(nav("父任务", () => task(t.parent_id!)));
      const children = tasks.filter((x) => x.parent_id === id);
      if (children.length)
        controls.push(
          nav(`子任务 · ${children.length}`, async () =>
            page("子任务", children, (c) => [nav(`#${c.id} ${c.title.slice(0, 30)}`, () => task(c.id))]),
          ),
        );
      controls.push(nav("任务列表", taskList));
      return read(
        `#${id} ${t.title.slice(0, 40)}`,
        `${label[t.status]} · ${who ? name(who) : t.assignee === "owner" ? "我" : t.assignee || "未分配"}\n${t.start_date || "未排期"} — ${t.due_date || "无截止日期"}\n\n${t.notes}`,
        controls,
      );
    }
    async function history(query: SessionSearchParams): Promise<FeishuCard> {
      const result = await call<SessionSearchResult>("session/search", { ...query, limit: 5 });
      const controls = result.items.flatMap((h) => [
        md(`${h.name || h.session_id.slice(0, 8)} · ${h.at}\n${h.snippet.slice(0, 220)}`),
        nav(`${h.kind} #${h.seq} · 查看原文`, () => event(h.session_id, h.seq)),
      ]);
      if (result.next_before != null)
        controls.push(nav("更早记录", () => history({ ...query, before: result.next_before })));
      if (!result.items.length) controls.push(md("没有匹配的记录"));
      return menu("历史检索", [...controls, nav("更改条件", () => searchForm(query))]);
    }
    async function searchForm(p: SessionSearchParams = {}): Promise<FeishuCard> {
      return form(
        "跨会话检索",
        [
          ["query", "关键词或 kind:tool contains:路径 since:7d until:日期 group:分组", p.query],
          ["sessions", "会话 ID，逗号分隔", p.scope?.session_ids?.join(",")],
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
    async function event(session_id: string, seq: number): Promise<FeishuCard> {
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
      if (win.links.length)
        controls.push(
          nav(`关联记录 · ${win.links.length}`, async () =>
            page("事件关联", win.links, (l) => [
              nav(`${l.relation} · ${l.kind} #${l.seq}`, () => event(session_id, l.seq)),
            ]),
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
    async function memories(query = "", offset = 0): Promise<FeishuCard> {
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
      if (!query && rows.length === 25) extra.push(nav("继续加载", () => memories("", offset + 25)));
      return page(
        "记忆",
        rows,
        (m) => [nav(`${m.scope} · ${m.title.slice(0, 30)}`, () => memory(m.id))],
        extra,
      );
    }
    async function memory(id: string): Promise<FeishuCard> {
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
        nav("记忆列表", () => memories()),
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
      return (await deps.sessions()).filter((s) => s.bot_scope);
    }
    async function library(filter = ""): Promise<FeishuCard> {
      const { templates } = await call<BotTemplates>("bot/templates");
      const matches = templates.filter((t) =>
        Object.values(t).join(" ").toLowerCase().includes(filter.toLowerCase()),
      );
      return page(
        `模板 · ${matches.length}`,
        matches,
        (t) => [md(`${t.category} · ${t.summary}`), nav(t.name, () => botForm(t))],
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
    async function botList(): Promise<FeishuCard> {
      const rows = await bots();
      return page(
        "Bot 工作台",
        rows,
        (s) => [nav(`${name(s)} · ${s.bot_scope === "global" ? "全局" : "工作区"}`, () => bot(s.session_id))],
        [
          nav("模板库", () => library()),
          nav("最近交付", () => results(rows, false)),
          nav("异常", () => results(rows, true)),
          nav("即将运行", () => schedules(rows)),
        ],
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
    async function botForm(template?: BotTemplateInfo, existing?: SessionSummary): Promise<FeishuCard> {
      const fields: Field[] = [["name", "名称", existing?.name || template?.name]];
      if (!existing) fields.push(["scope", "范围 global / workspace", workspace ? "workspace" : "global"]);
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
          const scope = required(v, "scope");
          if (!["global", "workspace"].includes(scope) || (scope === "workspace" && !workspace))
            throw Error("请先选择已信任工作区，或使用 global");
          const created = await call<SessionCreateResult>("bot/create", {
            ...info,
            workspace: scope === "workspace" ? workspace : undefined,
            client_msg_id: key,
          });
          return compose(created.session_id, template);
        },
        [md("全局 Bot 使用主机已授权的 bots/shared 目录。工作区 Bot 使用当前工作区。")],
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
    async function bot(id: string): Promise<FeishuCard> {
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
        nav("Bot 工作台", () => botList()),
      ]);
    }
    async function compose(id: string, template?: BotTemplateInfo, plan?: ScheduleInfo): Promise<FeishuCard> {
      const base = draft(id);
      const fields: Field[] = [
        [
          "when",
          "执行方式 · draft / now / every 2h / cron 0 9 * * 1-5 / at ISO时间",
          plan ? `${plan.kind} ${plan.spec}` : "draft",
        ],
      ];
      if (!plan)
        fields.push(["sources", "参考 Chat ID，多个用逗号隔开"], ["output", "交付要求", template?.output]);
      fields.push(["body", "任务指令", plan?.prompt ?? template?.firstTask ?? base]);
      return form(
        plan ? "修改计划" : "配置任务",
        fields,
        "提交任务",
        async (v, key) => {
          const when = required(v, "when"),
            body = required(v, "body"),
            output = field(v, "output");
          const sources = split(field(v, "sources"));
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
          return menu("计划已保存", [md(`下次运行 ${stamp(saved.next_at)}`), nav("查看 Bot", () => bot(id))]);
        },
        [
          nav("查找参考 Chat", async () =>
            page(
              "复制参考 ID，返回后填写",
              (await deps.sessions()).filter((s) => !s.bot_scope),
              (s) => [md(`${name(s)} · \`${s.session_id}\``)],
              [nav("返回配置", () => compose(id, template, plan))],
            ),
          ),
          nav("返回 Bot", () => bot(id)),
        ],
      );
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
        session_id ? [nav("添加计划", () => compose(session_id))] : [],
      );
    }
    async function runs(session_id: string, schedule_id?: string, before?: number): Promise<FeishuCard> {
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
              ...(r.result ? [nav("追加到 Bot 草稿", () => handoff(session_id, r.seq, r.result!))] : []),
            ]),
          ),
        ],
        result.next_before != null
          ? [nav("更早运行", () => runs(session_id, schedule_id, result.next_before!))]
          : [],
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
