import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { appendFileSync, mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeTab, parseContextUsage } from "../src/focus.ts";
import {
  Codex,
  Collector,
  Tail,
  openCodeRow,
  agyRow,
  buildToolStats,
  classifyToolCall,
  expandOpenCodeExecute,
} from "../src/adapters.ts";
import { hit, hitStats, compact, duration, elapsed, items, snapshot, sum } from "../src/metrics.ts";

test("active group wins over background tabs, including a switch to an editor", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE profile_state_document_parts(domain TEXT,part_key TEXT PRIMARY KEY,payload TEXT)",
    );
    const set = (key: string[], value: unknown) =>
      db
        .prepare("INSERT OR REPLACE INTO profile_state_document_parts VALUES(?,?,?)")
        .run("workspaceSession", JSON.stringify(key), JSON.stringify(value));
    set(["activeWorktreeId"], "a");
    set(
      ["tabGroups", "a"],
      [
        { id: "b", activeTabId: "editor" },
        { id: "c", activeTabId: "chat" },
      ],
    );
    set(["activeGroupIdByWorktree", "a"], "c");
    assert.equal(activeTab(db), "chat");
    set(["activeGroupIdByWorktree", "a"], "b");
    assert.equal(activeTab(db), "editor");
  } finally {
    db.close();
  }
});
test("byte cursor handles partial UTF-8 and truncation", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "metrics-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "rows"),
    tail = new Tail();
  let lines: string[] = [];
  const read = () =>
    tail.read(
      file,
      () => (lines = []),
      (v) => lines.push(v),
    );
  const bytes = Buffer.from("one\n二\n");
  writeFileSync(file, bytes.subarray(0, 5));
  read();
  assert.deepEqual(lines, ["one"]);
  appendFileSync(file, bytes.subarray(5));
  read();
  read();
  assert.deepEqual(lines, ["one", "二"]);
  writeFileSync(file, "3\n");
  read();
  assert.deepEqual(lines, ["3"]);
});
test("Codex replay, included cache, turn_context model and turn TTFT reset", () => {
  const c = new Codex();
  c.accept(
    JSON.stringify({
      timestamp: "2026-01-01T00:00:00Z",
      type: "turn_context",
      payload: { model: "gpt-6.2-sol" },
    }),
  );
  const event = (type: string, fields = {}) =>
    c.accept(
      JSON.stringify({
        timestamp: "2026-01-01T00:00:00Z",
        type: "event_msg",
        payload: { type, ...fields },
      }),
    );
  const info = {
    total_token_usage: { total_tokens: 120 },
    last_usage_includes_reasoning: true,
    last_token_usage: {
      input_tokens: 100,
      cached_input_tokens: 80,
      cache_write_input_tokens: 0,
      output_tokens: 20,
      reasoning_output_tokens: 7,
    },
  };
  event("token_count", { info });
  event("token_count", { info });
  assert.equal(c.rows.length, 1);
  assert.equal(c.rows[0].input, 20);
  assert.equal(c.rows[0].output, 20);
  assert.equal(c.rows[0].modelId, "gpt-6.2-sol");
  assert.equal(c.rows[0].outputIncludesReasoning, true);
  event("task_started", { turn_id: "turn-1" });
  event("task_complete", { time_to_first_token_ms: 33, turn_id: "turn-1" });
  assert.equal(c.first, 33);
  assert.equal(c.ttftTurnId, "turn-1");
  event("task_started", { turn_id: "turn-2" });
  assert.equal(c.first, undefined);
  assert.equal(c.ttftTurnId, undefined);
});
test("Codex TTFT matches turn_id first and tolerates independent turn timestamps", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "metrics-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const native = "session-1";
  const suffix = "rollout-2026-01-01T00-00-00-session-1.jsonl";
  const sessions = join(dir, "sessions");
  mkdirSync(sessions, { recursive: true });
  writeFileSync(
    join(sessions, suffix),
    [
      JSON.stringify({
        timestamp: "2026-01-01T00:00:00.000Z",
        type: "event_msg",
        payload: { type: "task_started", turn_id: "turn-1" },
      }),
      JSON.stringify({
        timestamp: "2026-01-01T00:00:01.000Z",
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "turn-1", time_to_first_token_ms: 120 },
      }),
    ].join("\n") + "\n",
  );
  const focus = (providerTurnId?: string, startedAt = Date.parse("2026-01-01T00:00:00.010Z")) => ({
    agent: "codex",
    native,
    suffix,
    home: dir,
    turns: [
      {
        startedAt,
        completedAt: startedAt + 1000,
        state: "completed",
        ...(providerTurnId ? { providerTurnId } : {}),
      },
    ],
    currentTurnItemId: "turn-item-1",
    toolCalls: [],
    context: undefined,
  });
  // Orca records the turn 10 ms after Codex's task_started timestamp.
  assert.equal(new Collector().collect(focus("turn-1")).ttft, 120);
  assert.equal(new Collector().collect(focus("turn-2")).ttft, undefined);
  // Older records without IDs fall back to a small timestamp tolerance.
  assert.equal(new Collector().collect(focus()).ttft, 120);
  assert.equal(
    new Collector().collect(focus(undefined, Date.parse("2026-01-01T00:00:02.000Z"))).ttft,
    undefined,
  );
});
test("OpenCode measures generation only after first token, ignores pending rows", () => {
  const row = (time: object) =>
    openCodeRow(
      JSON.stringify({
        tokens: { input: 2, output: 100, cache: { read: 8, write: 0 } },
        model: { providerID: "opencode", id: "deepseek-v4.1-flash" },
        time,
      }),
    );
  assert.equal(row({ created: 100 }), undefined);
  const r = row({ created: 100, firstToken: 1100, streamed: 3100, completed: 3300 })!;
  assert.equal(r.ttft, 1000);
  assert.equal(r.speed, 50);
  assert.equal(r.duration, 3200);
  assert.equal(r.modelProvider, "opencode");
  assert.equal(r.modelId, "deepseek-v4.1-flash");
  assert.equal(row({ created: 100, completed: 200 })?.speed, undefined);
});
test("Antigravity falls back to two-term hit rate while keeping writes unknown", () => {
  const r = agyRow(
    JSON.stringify({
      status: "DONE",
      created_at: "2026-01-01T00:00:00Z",
      model: "gemini-4-neon-xhigh",
      input_tokens: 4,
      output_tokens: 2,
      cache_read_tokens: 16,
    }),
  )!;
  assert.equal(r.modelId, "gemini-4-neon-xhigh");
  assert.deepEqual(hitStats(r), { value: 80, includesWrite: false });
  assert.equal(hit(r), 80);
  assert.equal(sum([r, { ...r, write: 0 }]).write, undefined);
  assert.equal(hitStats({ read: 0, input: 0 }), undefined);
  assert.equal(hitStats({ read: 8, input: undefined, write: 0 }), undefined);
  assert.deepEqual(hitStats({ read: 8, write: 1, input: 1 }), { value: 80, includesWrite: true });
  const s = snapshot(
    "antigravity",
    [{ state: "completed", startedAt: 1000, completedAt: 2000 }],
    [r],
    2000,
  );
  assert.equal(s.hitIncludesWrite, false);
  assert.match(items(s, "zh").hit[1], /不含写入项/);
  assert.match(items(s, "en").hit[1], /excludes writes/);
});
test("parseContextUsage supports report and estimate payloads without faking zeros", () => {
  assert.deepEqual(
    parseContextUsage({
      used: {
        kind: "report",
        usedTokens: 200,
        windowTokens: 1000,
        percentage: 20,
      },
    }),
    { used: 200, window: 1000, percentage: 20, kind: "report" },
  );
  assert.deepEqual(
    parseContextUsage({
      used: {
        kind: "estimate",
        usage: {
          inputTokens: 300,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      },
      window: { tokens: 1000 },
    }),
    { used: 300, window: 1000, percentage: 30, kind: "estimate" },
  );
  assert.deepEqual(
    parseContextUsage({
      used: { kind: "estimate", usage: {} },
      window: { tokens: 1000 },
    }),
    { used: undefined, window: 1000, percentage: undefined, kind: "estimate" },
  );
  assert.equal(parseContextUsage({ used: { kind: "unknown" } }), undefined);
  assert.equal(parseContextUsage(null), undefined);
});
test("turn resets only the increment and work excludes idle gaps or overlap", () => {
  const turns = [
    { state: "completed", startedAt: 10, completedAt: 20 },
    { state: "running", startedAt: 50 },
  ];
  assert.equal(elapsed([...turns, { state: "running", startedAt: 55 }], 60), 20);
  const s = snapshot(
    "codex",
    turns,
    [
      { at: 11, input: 1000 },
      { at: 51, input: 200, read: 800, write: 0 },
    ],
    60,
  );
  assert.equal(s.work, 20);
  assert.equal(s.time, 10);
  assert.equal(s.count, 1);
  assert.equal(items(s, "icon").input[0], "↓1.2k(+200)");
  assert.equal(items(s, "en").hit[0], "Hit 80.0% ×1");
  assert.match(items(s, "zh").hit[1], /缓存命中率/);
  assert.equal(compact(72704), "72.7k");
  assert.equal(duration(125000), "2m05s");
});
test("Codex mcpIdentity and Antigravity mcp_ prefix classify MCP calls accurately", () => {
  const codexMcp = classifyToolCall(
    "codex",
    {
      id: "c1",
      name: "context7/query-docs",
      state: "completed",
      turnItemId: "t2",
      mcpIdentity: { server: "context7", tool: "query-docs" },
    },
    true,
  );
  assert.deepEqual(codexMcp, {
    name: "context7/query-docs",
    state: "completed",
    inCurrentTurn: true,
    isMcp: true,
    server: "context7",
    tool: "query-docs",
  });
  const agyMcp = classifyToolCall(
    "antigravity",
    { id: "a1", name: "mcp_chrome-devtools_take_screenshot", state: "failed", turnItemId: "t1" },
    false,
  );
  assert.deepEqual(agyMcp, {
    name: "mcp_chrome-devtools_take_screenshot",
    state: "failed",
    inCurrentTurn: false,
    isMcp: true,
    server: "chrome-devtools",
    tool: "take_screenshot",
  });
  const stats = buildToolStats(
    "codex",
    [
      { id: "c1", name: "shell", state: "completed", turnItemId: "t1" },
      {
        id: "c2",
        name: "context7/query-docs",
        state: "completed",
        turnItemId: "t2",
        mcpIdentity: { server: "context7", tool: "query-docs" },
      },
      {
        id: "c3",
        name: "context7/resolve-library-id",
        state: "failed",
        turnItemId: "t2",
        mcpIdentity: { server: "context7", tool: "resolve-library-id" },
      },
    ],
    "t2",
  );
  assert.equal(stats.session.mcpHeuristic, undefined);
  assert.equal(stats.session.total, 3);
  assert.equal(stats.session.mcp, 2);
  assert.equal(stats.session.builtin, 1);
  assert.equal(stats.session.failed, 1);
  assert.equal(stats.session.mcpFailed, 1);
  assert.equal(stats.turn.total, 2);
  assert.equal(stats.turn.mcp, 2);
  assert.equal(stats.session.servers[0].server, "context7");
  assert.equal(stats.session.servers[0].count, 2);
  assert.equal(stats.session.servers[0].failed, 1);
});
test("OpenCode execute expansion replaces wrapper, excludes opencode.* and falls back when empty", () => {
  const expanded = expandOpenCodeExecute([
    { tool: "context7.query-docs", status: "completed" },
    { tool: "context7.resolve-library-id", status: "error" },
    { tool: "opencode.models", status: "completed" },
    { tool: "shell", status: "completed" },
  ]);
  assert.equal(expanded?.length, 4);
  assert.equal(expandOpenCodeExecute([]), null);
  assert.equal(expandOpenCodeExecute(null), null);

  const execMap = new Map([["e1", expanded!]]);
  const stats = buildToolStats(
    "opencode",
    [
      { id: "r1", name: "read", state: "completed", turnItemId: "t1" },
      { id: "e1", name: "execute", state: "completed", turnItemId: "t2" },
      { id: "e2", name: "execute", state: "failed", turnItemId: "t2" },
    ],
    "t2",
    execMap,
  );
  assert.equal(stats.session.mcpHeuristic, true);
  // r1 (1) + e1 expanded (4, wrapper excluded) + e2 fallback (1) = 6
  assert.equal(stats.session.total, 6);
  assert.equal(stats.session.executeWrapped, 1);
  assert.equal(stats.session.mcp, 2);
  assert.equal(stats.session.builtin, 4);
  assert.equal(stats.session.failed, 2);
  assert.equal(stats.session.mcpFailed, 1);
  assert.equal(stats.turn.total, 5);
  assert.equal(stats.turn.executeWrapped, 1);
  assert.equal(stats.turn.mcp, 2);

  const s = snapshot(
    "opencode",
    [{ state: "completed", startedAt: 1000, completedAt: 2000 }],
    [],
    2000,
    undefined,
    undefined,
    undefined,
    undefined,
    stats,
  );
  assert.equal(items(s, "icon").tools[0], "⚙6(+5)·M2");
  assert.equal(items(s, "zh").tools[0], "工具 6(+5) MCP 2");
  assert.equal(items(s, "en").tools[0], "Tools 6(+5) MCP 2");
  assert.match(items(s, "zh").tools[1], /1 次 execute 展开/);
  assert.equal(items(s, "icon").hit[0], "Hit — ×0");
  assert.equal(items(s, "icon", { toolsInHit: true }).hit[0], "Hit — ×0 · ⚙6(+5)·M2");
  assert.match(items(s, "zh", { toolsInHit: true }).hit[1], /工具调用/);

  const noTools = snapshot(
    "opencode",
    [{ state: "completed", startedAt: 1000, completedAt: 2000 }],
    [],
    2000,
  );
  assert.equal(items(noTools, "icon").tools[0], "⚙—");
});
