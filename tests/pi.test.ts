import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tabFocus, type Focus } from "../src/focus.ts";
import { Collector } from "../src/adapters.ts";
import { items } from "../src/metrics.ts";
import type { PriceCatalog } from "../src/pricing.ts";

const usage = { input: 10, output: 5, cacheRead: 80, cacheWrite: 10, reasoning: 3 };
const catalog: PriceCatalog = {
  schemaVersion: 1,
  fetchedAt: 1,
  providers: {
    openai: {
      "gpt-example": { input: 2, output: 10, cacheRead: 1, cacheWrite: 4, reasoning: 100 },
    },
  },
};
function reply(id: string, timestamp: number, extra = {}) {
  return (
    JSON.stringify({
      type: "message",
      id,
      timestamp: new Date(5000).toISOString(),
      message: {
        role: "assistant",
        timestamp,
        durationMs: 250,
        stopReason: "toolUse",
        usage,
        provider: "private-channel",
        model: "private-alias",
        responseModel: "gpt-example",
        content: [{ type: "text", text: "private-message" }],
        ...extra,
      },
    }) + "\n"
  );
}
function fixture(t: TestContext): Focus {
  const home = mkdtempSync(join(tmpdir(), "metrics-pi-"));
  t.after(() => rmSync(home, { recursive: true }));
  const dir = join(home, "sessions", "--含 空格--");
  mkdirSync(dir, { recursive: true });
  return {
    agent: "pi",
    native: join(dir, "2026-01-01T00-00-00-000Z_sample.jsonl"),
    home,
    turns: [
      { startedAt: 1000, completedAt: 1800, state: "completed" },
      { startedAt: 2000, state: "running" },
    ],
    currentTurnItemId: "t2",
    toolCalls: [],
    context: undefined,
    suffix: "",
  };
}

test("Pi focus follows only the final local session handle, retaining Orca turn and tool metadata", (t) => {
  const f = fixture(t);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE agent_session_tabs(tab_id,session_id);
    CREATE TABLE agent_session_records(session_id,record_json);
    CREATE TABLE journal_items(session_id,kind,hidden,ordinal,item_id,turn_item_id,payload_json);
    INSERT INTO agent_session_tabs VALUES ('active','s');
    INSERT INTO agent_session_records VALUES ('s','{}');
  `);
  const resolveTab = (nativeId: string, provider = "pi", executionHostId = "local") => {
    db.prepare("UPDATE agent_session_records SET record_json=?").run(
      JSON.stringify({
        provider,
        location: { executionHostId },
        accountHome: { path: f.home },
        providerHandleChain: [
          { handle: { threadId: "old" } },
          { handle: { agent: provider, nativeId } },
        ],
      }),
    );
    return tabFocus(db, "active");
  };
  const insert = db.prepare("INSERT INTO journal_items VALUES ('s',?,0,?,?,?,?)");
  insert.run(
    "turn",
    1,
    "t2",
    null,
    JSON.stringify({
      body: {
        ...f.turns[1],
        contextUsage: {
          used: {
            kind: "estimate",
            usage: { inputTokens: 10, cacheReadInputTokens: 80, cacheCreationInputTokens: 10 },
          },
          window: { tokens: 1000 },
        },
      },
    }),
  );
  for (const [i, state] of ["running", "failed"].entries()) {
    insert.run(
      "tool-call",
      2 + i,
      "c" + i,
      "t2",
      JSON.stringify({ body: { name: "mcp__local_docs__get_page", callId: "id", state } }),
    );
  }
  assert.equal(resolveTab(f.native, "codex"), undefined);
  assert.equal(resolveTab(f.native, "pi", "remote"), undefined);
  assert.equal(resolveTab("relative.jsonl"), undefined);
  assert.equal(resolveTab(f.native + ".txt"), undefined);
  const active = resolveTab(f.native)!;
  assert.equal(active.native, f.native);
  assert.equal(active.home, f.home);
  const c = new Collector();
  const waiting = c.collect(active, 3000);
  assert.equal(waiting.time, 1000);
  assert.equal(waiting.count, 0);
  assert.equal(waiting.total.input, undefined);
  assert.equal(waiting.context?.percentage, 10);
  assert.equal(waiting.tools?.turn.total, 1);
  assert.equal(waiting.tools?.turn.mcpFailed, 1);
  assert.equal(waiting.tools?.turn.servers[0].server, "local_docs");
  writeFileSync(f.native, reply("a", 2100));
  assert.equal(c.collect(active).count, 1);
});

test("Pi session paths cannot escape the account via sibling directories, traversal or symlinks", (t) => {
  const f = fixture(t);
  const c = new Collector();
  const outside = join(f.home!, "sessions-other", "bad.jsonl");
  mkdirSync(join(f.home!, "sessions-other"));
  writeFileSync(outside, reply("a", 2000));
  symlinkSync(outside, f.native);
  for (const native of [outside, f.home + "/sessions/../sessions-other/bad.jsonl", f.native]) {
    assert.throws(() => c.collect({ ...f, native }), /pi session/);
  }
});

test("Pi tracks completed responses at request start, replay, partial lines, costs and focus changes", (t) => {
  const f = fixture(t);
  const c = new Collector();
  const second = reply("b", 2000);
  writeFileSync(f.native, reply("a", 1900) + second + second + reply("c", 2300).trimEnd());
  const s = c.collect(f, 3000, catalog);
  assert.equal(s.totalCount, 2);
  assert.equal(s.count, 1);
  assert.equal(s.total.output, 10);
  assert.deepEqual(s.current, { input: 10, output: 5, read: 80, write: 10, reason: 3 });
  assert.equal(s.hit, 80);
  assert.equal(s.history[0].duration, 250);
  assert.equal(s.history[0].at, 2000);
  assert.equal(s.ttft, undefined);
  assert.equal(s.speed, undefined);
  assert.equal(s.cost.modelKey, "openai/gpt-example");
  assert.ok(Math.abs(s.cost.usd! - 190 / 1e6) < 1e-12);
  assert.equal(items(s, "zh").agent[0], "Pi •");
  assert.doesNotMatch(JSON.stringify(s), /private-|jsonl|含 空格/);
  appendFileSync(f.native, "\n");
  assert.equal(c.collect(f).count, 2);
  f.turns.push({ startedAt: 3000, state: "running" });
  assert.equal(c.collect(f).count, 0);
  writeFileSync(f.native, reply("b", 3100));
  assert.equal(c.collect(f).totalCount, 1);
  const other = { ...f, native: join(f.home!, "sessions", "other.jsonl") };
  assert.equal(c.collect(other).totalCount, 0);
});

test("Pi skips unfinished and empty failed attempts, preserves measured zeros and missing counters", (t) => {
  const f = fixture(t);
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  writeFileSync(
    f.native,
    [
      '{"usage":broken}\n',
      reply("a", 2000, { role: "user" }),
      reply("b", 2001, { usage: null }),
      reply("c", 2002, { stopReason: "pending" }),
      reply("d", 2003, { stopReason: "deferred" }),
      reply("e", 2004, { stopReason: "error", usage: zero }),
      reply("f", 2005, { stopReason: "aborted", usage: zero }),
      reply("g", 2006, { stopReason: "stop", usage: zero }),
      reply("h", 2007, {
        stopReason: "aborted",
        durationMs: undefined,
        usage: { input: 2, output: 1, cacheRead: 8, cacheWrite: -1, reasoning: "0" },
      }),
    ].join(""),
  );
  const s = new Collector().collect(f);
  assert.equal(s.count, 2);
  assert.equal(s.history[1].write, 0);
  assert.equal(s.history[0].duration, undefined);
  assert.equal(s.current.write, undefined);
  assert.equal(s.current.reason, undefined);
  assert.equal(s.hit, 80);
  assert.equal(s.hitIncludesWrite, false);
});

test("Pi adds auxiliary usage to totals only and expands complete nested calls once", (t) => {
  const f = fixture(t);
  f.toolCalls = [
    { id: "parent", name: "codemode", turnItemId: "t2" },
    { id: "truncated", name: "codemode", turnItemId: "t1" },
  ];
  const calls = [
    { id: "a", name: "read", status: "ok", arguments: { text: "private-input" } },
    { id: "b", name: "mcp__docs__query_docs", status: "error", error: "private-error" },
  ];
  const tool = (id: string, complete: boolean) => ({
    type: "message",
    id,
    message: {
      role: "toolResult",
      timestamp: 2200,
      toolCallId: id,
      nestedCalls: { complete, calls: [...calls, calls[0]] },
    },
  });
  const extra = ["usage", "compaction", "branch_summary"].map((type) => ({
    type,
    id: type,
    usage,
    timestamp: new Date(2300).toISOString(),
  }));
  writeFileSync(
    f.native,
    reply("r", 2000) +
      [...extra, tool("parent", true), tool("truncated", false)]
        .map((x) => JSON.stringify(x) + "\n")
        .join(""),
  );
  const s = new Collector().collect(f, 3000, catalog);
  assert.equal(s.totalCount, 1);
  assert.equal(s.history.length, 1);
  assert.equal(s.current.input, 40);
  assert.equal(s.totalCost.usd, undefined);
  assert.equal(s.tools?.session.total, 3);
  assert.equal(s.tools?.turn.total, 2);
  assert.equal(s.tools?.turn.mcpFailed, 1);
  assert.equal(s.tools?.turn.servers[0].tools[0].name, "query_docs");
  assert.doesNotMatch(JSON.stringify(s), /private-/);
});
