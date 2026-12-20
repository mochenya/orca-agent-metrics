import { closeSync, openSync, readSync, readdirSync, statSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { query, root, type Focus, type RawToolCall } from "./focus.ts";
import {
  snapshot,
  summarizeTools,
  type ResponseRow,
  type ToolCallRecord,
  type ToolState,
  type ToolStats,
} from "./metrics.ts";
import type { PriceCatalog, PriceMeta } from "./pricing.ts";

export function normalizeToolState(raw?: string): ToolState {
  if (raw === "completed") return "completed";
  if (raw === "failed" || raw === "error") return "failed";
  if (raw === "running" || raw === "pending" || raw === "in_progress") return "running";
  return "unknown";
}

export function classifyToolCall(
  agent: string,
  raw: RawToolCall,
  inCurrentTurn: boolean,
): ToolCallRecord {
  const state = normalizeToolState(raw.state);
  if (raw.mcpIdentity?.server && raw.mcpIdentity.tool) {
    return {
      name: raw.name,
      state,
      inCurrentTurn,
      isMcp: true,
      server: raw.mcpIdentity.server,
      tool: raw.mcpIdentity.tool,
    };
  }
  if (agent === "antigravity") {
    const match = /^mcp_([^_]+)_(.+)$/.exec(raw.name);
    if (match) {
      return {
        name: raw.name,
        state,
        inCurrentTurn,
        isMcp: true,
        server: match[1],
        tool: match[2],
      };
    }
  }
  return { name: raw.name, state, inCurrentTurn, isMcp: false };
}

export type ExpandedSubCall = {
  name: string;
  state: ToolState;
  isMcp: boolean;
  server?: string;
  tool?: string;
};

export function expandOpenCodeExecute(toolCalls: unknown): ExpandedSubCall[] | null {
  if (!Array.isArray(toolCalls) || !toolCalls.length) return null;
  const out: ExpandedSubCall[] = [];
  for (const item of toolCalls) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawName = typeof obj.tool === "string" && obj.tool ? obj.tool : "unknown";
    const state = normalizeToolState(typeof obj.status === "string" ? obj.status : undefined);
    const dot = rawName.indexOf(".");
    if (dot > 0 && dot < rawName.length - 1) {
      const server = rawName.slice(0, dot);
      const tool = rawName.slice(dot + 1);
      // opencode.* is OpenCode's own built-in namespace, not an external MCP server.
      if (server !== "opencode") {
        out.push({ name: rawName, state, isMcp: true, server, tool });
        continue;
      }
    }
    out.push({ name: rawName, state, isMcp: false });
  }
  return out.length ? out : null;
}

export function buildToolStats(
  agent: string,
  rawTools: RawToolCall[],
  currentTurnItemId: string,
  executeCalls?: Map<string, ExpandedSubCall[]>,
): ToolStats {
  const allRecords: ToolCallRecord[] = [];
  const turnRecords: ToolCallRecord[] = [];
  let sessionWrapped = 0;
  let turnWrapped = 0;

  for (const raw of rawTools) {
    const inCurrentTurn = raw.turnItemId === currentTurnItemId;
    const expanded =
      agent === "opencode" && raw.name === "execute" ? executeCalls?.get(raw.id) : undefined;
    if (expanded?.length) {
      sessionWrapped++;
      if (inCurrentTurn) turnWrapped++;
      for (const sub of expanded) {
        const rec: ToolCallRecord = { ...sub, inCurrentTurn };
        allRecords.push(rec);
        if (inCurrentTurn) turnRecords.push(rec);
      }
      continue;
    }
    const rec = classifyToolCall(agent, raw, inCurrentTurn);
    allRecords.push(rec);
    if (inCurrentTurn) turnRecords.push(rec);
  }

  const mcpHeuristic = agent !== "codex";
  return {
    turn: summarizeTools(turnRecords, turnWrapped, mcpHeuristic),
    session: summarizeTools(allRecords, sessionWrapped, mcpHeuristic),
  };
}

// Keep a byte cursor: character offsets break when a UTF-8 line spans writes.
export class Tail {
  offset = 0;
  inode = -1;
  read(path: string, reset: () => void, accept: (line: string) => void) {
    const { size, ino } = statSync(path);
    if (this.inode !== ino || size < this.offset) {
      reset();
      this.offset = 0;
      this.inode = ino;
    }
    if (size === this.offset) return;
    const fd = openSync(path, "r");
    try {
      let partial = Buffer.alloc(0);
      let cursor = this.offset;
      const chunk = Buffer.alloc(256 * 1024);
      while (cursor < size) {
        const n = readSync(fd, chunk, 0, Math.min(chunk.length, size - cursor), cursor);
        if (!n) break;
        cursor += n;
        const data = Buffer.concat([partial, chunk.subarray(0, n)]);
        let start = 0;
        for (let i = data.indexOf(10); i >= 0; i = data.indexOf(10, start)) {
          const line = data.toString("utf8", start, i);
          start = i + 1;
          if (line) accept(line);
          this.offset = cursor - data.length + start;
        }
        partial = data.subarray(start);
      }
    } finally {
      closeSync(fd);
    }
  }
}

export class Codex {
  rows: ResponseRow[] = [];
  first?: number;
  started = 0;
  previous = 0;
  model?: string;
  accept(line: string) {
    if (!line.includes('"event_msg"') && !line.includes('"turn_context"')) return;
    const { payload: p, timestamp, type } = JSON.parse(line);
    if (type === "turn_context") {
      if (typeof p?.model === "string" && p.model) this.model = p.model;
      return;
    }
    if (type !== "event_msg") return;
    const at = Date.parse(timestamp);
    if (p.type === "task_started") {
      this.started = at;
      this.first = undefined;
    }
    if (p.type === "task_complete") this.first = p.time_to_first_token_ms ?? undefined;
    if (p.type !== "token_count") return;
    const count = p.info?.total_token_usage?.total_tokens;
    const u = p.info?.last_token_usage;
    // Rate-limit notifications can replay the last counters.
    if (!u || !(count > this.previous)) return;
    this.previous = count;
    const read = u.cached_input_tokens,
      write = u.cache_write_input_tokens;
    this.rows.push({
      at,
      input: read == null ? undefined : Math.max(0, u.input_tokens - read - (write ?? 0)),
      read,
      write,
      output: u.output_tokens,
      reason: u.reasoning_output_tokens,
      ...(this.model ? { modelId: this.model } : {}),
      ...(typeof p.info?.last_usage_includes_reasoning === "boolean"
        ? { outputIncludesReasoning: p.info.last_usage_includes_reasoning }
        : {}),
    });
  }
}
export function openCodeRow(data: string): ResponseRow | undefined {
  const { tokens: u, time: t, model: m } = JSON.parse(data);
  if (!u || !t?.completed || !t.created) return;
  const ms = t.streamed - t.firstToken;
  return {
    at: t.created,
    input: u.input,
    output: u.output,
    reason: u.reasoning,
    read: u.cache?.read,
    write: u.cache?.write,
    duration: t.completed - t.created,
    ttft: t.firstToken >= t.created ? t.firstToken - t.created : undefined,
    speed: ms > 0 && u.output != null ? (u.output * 1000) / ms : undefined,
    ...(typeof m?.providerID === "string" && m.providerID ? { modelProvider: m.providerID } : {}),
    ...(typeof m?.id === "string" && m.id ? { modelId: m.id } : {}),
  };
}
export function agyRow(line: string): ResponseRow | undefined {
  const p = JSON.parse(line);
  if (p.status !== "DONE" || p.output_tokens == null) return;
  const at = Date.parse(p.created_at);
  if (!Number.isFinite(at)) return;
  return {
    at,
    input: p.input_tokens,
    output: p.output_tokens,
    read: p.cache_read_tokens,
    write: p.cache_write_tokens,
    ...(typeof p.model === "string" && p.model ? { modelId: p.model } : {}),
  };
}
function transcript(f: Focus) {
  if (f.agent === "codex") {
    const base = resolve(f.home ?? join(homedir(), ".codex"), "sessions");
    const path = resolve(base, f.suffix);
    if (!path.startsWith(base + "/") || !path.endsWith("-" + f.native + ".jsonl"))
      throw Error("rollout");
    return path;
  }
  const dir = join(root, "agy-sessions");
  const file = readdirSync(dir)
    .map((id) => join(dir, id, "brain", f.native, ".system_generated/logs/transcript_full.jsonl"))
    .find(existsSync);
  if (!file) throw Error("transcript");
  return file;
}
export class Collector {
  key = "";
  tail = new Tail();
  codex = new Codex();
  rows = new Map<string, ResponseRow>();
  executeCalls = new Map<string, ExpandedSubCall[]>();
  executeUpdated = 0;
  updated = 0;
  path = "";
  collect(f: Focus, now = Date.now(), catalog?: PriceCatalog, priceMeta?: PriceMeta) {
    const key = f.agent + "/" + f.native;
    if (this.key !== key) {
      // Drop the old session on focus change. Never show another chat's metrics on I/O failure.
      Object.assign(this, new Collector());
      this.key = key;
    }
    const start = f.turns.at(-1)!.startedAt;
    if (f.agent === "opencode") {
      const db = join(
        process.env.XDG_DATA_HOME || join(homedir(), ".local/share"),
        "opencode/opencode.db",
      );
      // Include timestamp ties: an in-flight row may finish in the same millisecond.
      const records = query(db, (c) =>
        c
          .prepare(
            "SELECT id,time_updated,json_object('tokens',json(data)->'$.tokens','time',json(data)->'$.time','model',json(data)->'$.model') AS stats FROM session_message WHERE session_id=? AND type='assistant' AND time_updated>=? ORDER BY time_updated",
          )
          .all(f.native, this.updated),
      );
      for (const r of records) {
        const row = openCodeRow(String(r.stats));
        if (row) this.rows.set(String(r.id), row);
        this.updated = Number(r.time_updated);
      }
      if (f.toolCalls.some((t) => t.name === "execute")) {
        try {
          const execRows = query(db, (c) =>
            c
              .prepare(
                "SELECT call_id, time_updated, json_extract(data,'$.state.metadata.toolCalls') AS tool_calls FROM session_part WHERE session_id=? AND type='tool' AND json_extract(data,'$.name')='execute' AND time_updated>=? ORDER BY time_updated",
              )
              .all(f.native, this.executeUpdated),
          );
          for (const er of execRows) {
            const callId = typeof er.call_id === "string" ? er.call_id : "";
            if (callId && typeof er.tool_calls === "string") {
              const expanded = expandOpenCodeExecute(JSON.parse(er.tool_calls));
              if (expanded) this.executeCalls.set(callId, expanded);
            }
            this.executeUpdated = Number(er.time_updated);
          }
        } catch {
          // Older OpenCode schemas without session_part fall back to counting execute as 1 tool call.
        }
      }
    } else {
      this.path ||= transcript(f);
      this.tail.read(
        this.path,
        () => {
          this.codex = new Codex();
          this.rows.clear();
        },
        (line) => {
          if (f.agent === "codex") this.codex.accept(line);
          else {
            const r = agyRow(line);
            if (r) {
              // Antigravity timestamps have only second precision.
              this.rows.set(String(JSON.parse(line).step_index), r);
            }
          }
        },
      );
    }
    const rows =
      f.agent === "codex"
        ? this.codex.rows
        : Array.from(this.rows.values()).sort((a, b) => a.at - b.at);
    const first = this.codex.started >= start ? this.codex.first : undefined;
    const tools = buildToolStats(f.agent, f.toolCalls, f.currentTurnItemId, this.executeCalls);
    return snapshot(f.agent, f.turns, rows, now, first, f.context, catalog, priceMeta, tools);
  }
}
