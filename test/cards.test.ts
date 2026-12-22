import { describe, expect, test } from "bun:test";
import { createCardBuilders } from "../server/cards.js";
import type { DaemonStatusResult } from "../server/rpc-types.js";

const cards = createCardBuilders();

function json(card: unknown): string {
  return JSON.stringify(card);
}

const status: DaemonStatusResult = {
  pid: 42,
  version: "0.4.0",
  build: "b",
  build_match: true,
  started_at: 1,
  uptime_ms: 3_725_000,
  busy_ms: 125_000,
  last_activity_at: null,
  process: {
    resident_bytes: 134_217_728,
    virtual_bytes: 268_435_456,
    cpu_time_ms: 1000,
    cpu_percent: 12.5,
    children: { count: 2, resident_bytes: 1024, virtual_bytes: 2048, cpu_time_ms: 50 },
  },
  counts: {
    workspaces: 3,
    trusted_projects: 4,
    sessions_loaded: 5,
    sessions_running: 2,
    sessions_auto: 1,
    sessions_waiting: 1,
    schedules_pending: 2,
    subscribers: 3,
  },
  usage: [
    {
      window: "1h",
      requests: 2,
      input_tokens: 1000,
      cached_input_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 500,
      cost_usd: 0.1234,
    },
    {
      window: "all",
      requests: 3,
      input_tokens: 1500,
      cached_input_tokens: 0,
      cache_creation_tokens: 0,
      output_tokens: 500,
      cost_usd: null,
    },
  ],
  sessions: [
    {
      session_id: "11111111-1111-1111-1111-111111111111",
      busy: true,
      turn_id: "turn-1",
      subscribers: 2,
      parent: null,
      name: "worker",
    },
    {
      session_id: "22222222-2222-2222-2222-222222222222",
      busy: false,
      turn_id: null,
      subscribers: 0,
      parent: null,
      name: null,
    },
  ],
};

describe("cards", () => {
  test("redrawn navigation, refresh and form callbacks differ within the SDK's first 128 characters", () => {
    const render = () => [
      cards.help(), cards.help("settings"),
      cards.reply("hello", "running", { sessionId: "s".repeat(150), turnId: "t", live: false }),
      cards.decision({
        sessionId: "s", decisionId: "d", kind: "question", summary: "", paths: [], diff: "",
        questions: [{ question: "为什么？", header: "", multi: false }],
      }),
    ];
    const keys = () => {
      const values: string[] = [];
      JSON.stringify(render(), (_key, node) => {
        if (node?.type === "callback") {
          expect(Object.keys(node.value)[0]).toBe("revision");
          values.push(JSON.stringify(node.value).slice(0, 128));
        }
        return node;
      });
      return values;
    };
    const first = keys();
    expect(first.some((key) => key.includes('"accepted":true'))).toBe(true);
    expect(first.some((key) => key.includes("reply_refresh"))).toBe(true);
    expect(new Set([...first, ...keys()]).size).toBe(first.length * 2);
    expect(json(cards.help())).toContain('"tag":"column_set"');
    expect(json(cards.help())).not.toContain("/permissions");
  });

  test("reply card is schema 2.0 and puts cancel in behaviors", () => {
    const card = cards.reply("hello", "running", { sessionId: "s", turnId: "t", live: true });
    expect(card["schema"]).toBe("2.0");
    const text = json(card);
    expect(text).toContain("hello");
    expect(text).toContain('"type":"callback"');
    expect(text).toContain('"action":"cancel"');
  });

  test("decision card carries accept and reject callbacks", () => {
    const text = json(cards.decision({
      sessionId: "s",
      decisionId: "d",
      kind: "write",
      summary: "write MEMORY.md",
      paths: ["MEMORY.md"],
      diff: "+ decided",
    }));
    expect(text).toContain('"accepted":true');
    expect(text).toContain('"accepted":false');
    expect(text).toContain("MEMORY.md");

    const acpText = json(cards.decision({
      sessionId: "s",
      decisionId: "d-acp",
      kind: "acp_permission",
      summary: "Run cargo test",
      paths: [],
      diff: "",
    }));
    expect(acpText).toContain("praxis · ACP 权限确认");
    expect(acpText).not.toContain("确认写入");
    expect(acpText).toContain("Run cargo test");
  });

  test("workspacePicker lists directory names, full paths, current marker, and callback values", () => {
    const picker = cards.workspacePicker({
      workspaces: ["/work/alpha", "/work/beta"],
      current: "/work/beta",
    });
    const text = json(picker);
    expect(picker["schema"]).toBe("2.0");
    expect(text).toContain("alpha");
    expect(text).toContain("/work/alpha");
    expect(text).toContain("beta");
    expect(text).toContain("/work/beta");
    expect(text).toContain("当前");
    expect(text).toContain('"action":"select_workspace"');
    expect(json(cards.workspaceSwitched("/work/alpha"))).toContain("已切换到 alpha");
    expect(json(cards.help("sessions"))).toContain("/workspace");
    expect(json(cards.help("tools"))).toContain("/status");
  });

  test("status card shows process line, counts and usage table", () => {
    const result = cards.status(status);
    const text = json(result);
    expect(result["schema"]).toBe("2.0");
    expect(text).toContain("praxis · 状态");
    expect(text).toContain("运行 1h 2m");
    expect(text).toContain("内存 128.0 MB");
    expect(text).toContain("CPU 12.5%");
    expect(text).toContain("子进程 2 个");
    expect(text).toMatch(/启动 \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    expect(text).toContain("活跃 2m 5s");
    expect(text).toContain("**活跃会话**");
    expect(text).toContain("worker（11111111-1111-1111-1111-111111111111） · 运行中 · 2 订阅 · 回合 turn-1");
    expect(text).toContain("22222222-2222-2222-2222-222222222222 · 空闲 · 0 订阅");
    expect(text).toContain("工作区 3");
    expect(text).toContain("已信任项目 4");
    expect(text).toContain("已加载 5");
    expect(text).toContain("运行 2");
    expect(text).toContain("自动 1");
    expect(text).toContain("等待 1");
    expect(text).toContain("计划任务 2");
    expect(text).toContain("订阅 3");
    expect(text).toContain("| 窗口 | 请求 | Token | 费用 |");
    expect(text).toContain("| 1h | 2 | 1.5K | $0.1234 |");
    expect(text).toContain("| all | 3 | 2K | — |");
  });

  test("reply card adds a collapsed collapsible_panel before body only when reasoning is present", () => {
    const plain = cards.reply("hello", "done");
    expect(json(plain)).not.toContain("collapsible_panel");

    const withReasoning = cards.reply("hello", "done", undefined, "step 1") as {
      body: { elements: Array<Record<string, unknown>> };
    };
    expect(withReasoning.body.elements[0]).toMatchObject({
      tag: "collapsible_panel",
      expanded: false,
      header: { title: { tag: "plain_text", content: "思考 · 6 字" } },
      elements: [{ tag: "markdown", content: "step 1" }],
    });
    expect(withReasoning.body.elements[1]).toMatchObject({ tag: "markdown", content: "hello" });
  });
});
