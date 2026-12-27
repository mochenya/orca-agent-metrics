import type { CostBreakdown, CostEstimate, PriceCatalog, PriceMeta } from "./pricing.ts";
import { estimateCost, matchModel } from "./pricing.ts";

// No message bodies or raw proxy names cross the worker boundary. Missing counters must stay unknown.
export type Usage = {
  input?: number;
  output?: number;
  read?: number;
  write?: number;
  reason?: number;
};
export type ContextUsage = {
  used?: number;
  window?: number;
  percentage?: number;
  kind: "report" | "estimate";
};
export type ResponseRow = Usage & {
  at: number;
  auxiliary?: boolean;
  ttft?: number;
  duration?: number;
  speed?: number;
  modelProvider?: string;
  modelId?: string;
  outputIncludesReasoning?: boolean;
  cost?: CostEstimate;
};
export type HistoryRow = Omit<
  ResponseRow,
  "modelProvider" | "modelId" | "outputIncludesReasoning" | "auxiliary"
>;
export type CostSummary = {
  usd?: number;
  breakdown?: CostBreakdown;
  count: number;
  pricedCount: number;
  tieredCount: number;
  tierThreshold?: number;
  modelKey?: string;
  modelCount: number;
  latest?: CostEstimate;
  excludesCacheWrite?: boolean;
  isFree?: boolean;
};
export type ToolState = "completed" | "failed" | "running" | "unknown";
export type ToolCallRecord = {
  name: string;
  state: ToolState;
  inCurrentTurn: boolean;
  isMcp: boolean;
  server?: string;
  tool?: string;
};
export type ToolGroupCount = {
  name: string;
  count: number;
  failed: number;
};
export type McpServerSummary = {
  server: string;
  count: number;
  failed: number;
  tools: ToolGroupCount[];
};
export type ToolSummary = {
  total: number;
  builtin: number;
  mcp: number;
  failed: number;
  mcpFailed: number;
  running: number;
  executeWrapped: number;
  mcpHeuristic?: boolean;
  servers: McpServerSummary[];
  builtins: ToolGroupCount[];
};
export type ToolStats = {
  turn: ToolSummary;
  session: ToolSummary;
};
export type Turn = {
  startedAt: number;
  completedAt?: number;
  state: string;
  providerTurnId?: string;
};
export type Language = "icon" | "zh" | "en";
export const keys = ["input", "output", "read", "write", "reason"] as const;

// Reject partial sums: a missing provider field does not mean zero consumption.
export function sum(rows: ResponseRow[]): Usage {
  const total: Usage = {};
  for (const key of keys)
    if (rows.length && rows.every((row) => row[key] != null))
      total[key] = rows.reduce((s, row) => s + row[key]!, 0);
  return total;
}
// When a provider omits cache_write_tokens (e.g. Antigravity), fall back to read / (input + read)
// while keeping write itself undefined and flagging the reduced formula for callers.
export function hitStats(u: Usage): { value: number; includesWrite: boolean } | undefined {
  if (u.input == null || u.read == null) return;
  const includesWrite = u.write != null;
  const all = u.input + u.read + (includesWrite ? u.write! : 0);
  if (all > 0) return { value: (u.read / all) * 100, includesWrite };
}
export function hit(u: Usage) {
  return hitStats(u)?.value;
}
export function elapsed(turns: Turn[], now: number) {
  let end = 0,
    total = 0;
  for (const t of turns) {
    const stop = t.completedAt ?? (t.state === "running" ? now : t.startedAt);
    total += Math.max(0, stop - Math.max(end, t.startedAt));
    end = Math.max(end, stop);
  }
  return total;
}
export function sumCost(rows: ResponseRow[]): CostSummary {
  const modelKeys = new Set<string>();
  let pricedCount = 0;
  let tieredCount = 0;
  let tierThreshold: number | undefined;
  let excludesCacheWrite = false;
  let allFree = rows.length > 0;
  let input = 0;
  let output = 0;
  let read = 0;
  let write = 0;
  let hasWrite = rows.length > 0;
  let reason = 0;
  let hasReason = false;
  let usd = 0;
  let latest: CostEstimate | undefined;

  for (const row of rows) {
    const c = row.cost;
    if (!c) {
      allFree = false;
      continue;
    }
    pricedCount++;
    modelKeys.add(c.modelKey);
    latest = c;
    usd += c.usd;
    input += c.breakdown.input;
    output += c.breakdown.output;
    read += c.breakdown.read;
    if (c.breakdown.write == null) hasWrite = false;
    else write += c.breakdown.write;
    if (c.breakdown.reason != null) {
      hasReason = true;
      reason += c.breakdown.reason;
    }
    if (c.tierThreshold != null) {
      tieredCount++;
      tierThreshold =
        tierThreshold == null ? c.tierThreshold : Math.min(tierThreshold, c.tierThreshold);
    }
    if (c.excludesCacheWrite) excludesCacheWrite = true;
    if (!c.isFree) allFree = false;
  }

  const complete = rows.length > 0 && pricedCount === rows.length;
  return {
    ...(complete
      ? {
          usd,
          breakdown: {
            input,
            output,
            read,
            ...(hasWrite ? { write } : {}),
            ...(hasReason ? { reason } : {}),
          },
        }
      : {}),
    count: rows.length,
    pricedCount,
    tieredCount,
    ...(tierThreshold != null ? { tierThreshold } : {}),
    ...(latest ? { modelKey: latest.modelKey, latest } : {}),
    modelCount: modelKeys.size,
    ...(excludesCacheWrite ? { excludesCacheWrite: true } : {}),
    ...(complete && allFree ? { isFree: true } : {}),
  };
}
export function summarizeTools(
  records: ToolCallRecord[],
  executeWrapped = 0,
  mcpHeuristic = false,
): ToolSummary {
  let builtin = 0;
  let mcp = 0;
  let failed = 0;
  let mcpFailed = 0;
  let running = 0;
  const serverMap = new Map<
    string,
    { count: number; failed: number; tools: Map<string, ToolGroupCount> }
  >();
  const builtinMap = new Map<string, ToolGroupCount>();

  for (const r of records) {
    const isFail = r.state === "failed";
    if (isFail) failed++;
    if (r.state === "running") running++;
    if (r.isMcp && r.server) {
      mcp++;
      if (isFail) mcpFailed++;
      let entry = serverMap.get(r.server);
      if (!entry) {
        entry = { count: 0, failed: 0, tools: new Map() };
        serverMap.set(r.server, entry);
      }
      entry.count++;
      if (isFail) entry.failed++;
      const tName = r.tool || r.name;
      let tEntry = entry.tools.get(tName);
      if (!tEntry) {
        tEntry = { name: tName, count: 0, failed: 0 };
        entry.tools.set(tName, tEntry);
      }
      tEntry.count++;
      if (isFail) tEntry.failed++;
    } else {
      builtin++;
      let bEntry = builtinMap.get(r.name);
      if (!bEntry) {
        bEntry = { name: r.name, count: 0, failed: 0 };
        builtinMap.set(r.name, bEntry);
      }
      bEntry.count++;
      if (isFail) bEntry.failed++;
    }
  }

  const byCountDesc = <T extends { count: number }>(a: T, b: T, nameA: string, nameB: string) =>
    b.count - a.count || nameA.localeCompare(nameB);

  const servers: McpServerSummary[] = Array.from(serverMap.entries())
    .map(([server, info]) => ({
      server,
      count: info.count,
      failed: info.failed,
      tools: Array.from(info.tools.values())
        .sort((a, b) => byCountDesc(a, b, a.name, b.name))
        .slice(0, 4),
    }))
    .sort((a, b) => byCountDesc(a, b, a.server, b.server))
    .slice(0, 10);

  const builtins = Array.from(builtinMap.values())
    .sort((a, b) => byCountDesc(a, b, a.name, b.name))
    .slice(0, 8);

  return {
    total: records.length,
    builtin,
    mcp,
    failed,
    mcpFailed,
    running,
    executeWrapped,
    ...(mcpHeuristic ? { mcpHeuristic: true } : {}),
    servers,
    builtins,
  };
}
export function snapshot(
  agent: string,
  turns: Turn[],
  rows: ResponseRow[],
  now: number,
  first?: number,
  context?: ContextUsage,
  catalog?: PriceCatalog,
  priceMeta?: PriceMeta,
  tools?: ToolStats,
) {
  const pricedRows = catalog
    ? rows.map((r) => ({
        ...r,
        cost: estimateCost(r, matchModel(catalog, agent, r.modelId, r.modelProvider)),
      }))
    : rows;
  const turn = turns.at(-1)!;
  // Preserve a stopped turn's delta until the next prompt, including after a reload.
  const recent = pricedRows.filter((r) => r.at >= turn.startedAt);
  const current = sum(recent);
  const total = sum(pricedRows);
  const turnHit = hitStats(current);
  const sessionHit = hitStats(total);
  // Pi also bills operations such as cache warming. They affect totals, never response history.
  const responses = pricedRows.filter((r) => !r.auxiliary);
  const turnResponses = recent.filter((r) => !r.auxiliary);
  const history: HistoryRow[] = responses
    .slice(-24)
    .reverse()
    .map(({ at, input, output, read, write, reason, ttft, duration, speed, cost }) => ({
      at,
      input,
      output,
      read,
      write,
      reason,
      ttft,
      duration,
      speed,
      cost,
    }));
  return {
    agent,
    state: turn.state,
    start: turn.startedAt,
    now,
    total,
    current,
    hit: turnHit?.value,
    hitIncludesWrite: turnHit?.includesWrite,
    totalHit: sessionHit?.value,
    totalHitIncludesWrite: sessionHit?.includesWrite,
    context,
    cost: sumCost(recent),
    totalCost: sumCost(pricedRows),
    priceMeta: priceMeta ?? { state: "idle" as const },
    tools,
    count: turnResponses.length,
    totalCount: responses.length,
    time: elapsed([turn], now),
    work: elapsed(turns, now),
    ttft: first ?? turnResponses[0]?.ttft,
    speed: turnResponses.at(-1)?.speed,
    history,
  };
}
export type Snapshot = ReturnType<typeof snapshot>;
export function compact(v?: number) {
  if (v == null) return "—";
  for (const [unit, n] of [
    ["G", 1e9],
    ["M", 1e6],
    ["k", 1e3],
  ] as const)
    if (v >= n * 0.9995) return Number((v / n).toPrecision(3)) + unit;
  return String(v);
}
export function duration(ms?: number) {
  if (ms == null) return "—";
  if (ms < 60000) return Number((ms / 1000).toFixed(ms < 10000 ? 2 : 1)) + "s";
  return Math.floor(ms / 60000) + "m" + String(Math.floor(ms / 1000) % 60).padStart(2, "0") + "s";
}
export function items(s: Snapshot, lang: Language, opts?: { toolsInHit?: boolean }) {
  const zh = lang !== "en";
  const label = (icon: string, cn: string, en: string) => (lang === "icon" ? icon : zh ? cn : en);
  const delta = (k: keyof Usage) =>
    compact(s.total[k]) + "(" + (s.current[k] == null ? "—" : "+" + compact(s.current[k])) + ")";
  const metric = (k: keyof Usage, name: string, title: string) => [
    name + delta(k),
    title +
      " · " +
      (zh ? "会话 / 本轮" : "Session / Turn") +
      "  " +
      (s.total[k] ?? "—") +
      " / " +
      (s.current[k] ?? "—"),
  ];
  const rate = s.hit == null ? "—" : s.hit.toFixed(1) + "%";
  const toolItem: [string, string] = s.tools
    ? [
        label("⚙", "工具 ", "Tools ") +
          compact(s.tools.session.total) +
          "(+" +
          compact(s.tools.turn.total) +
          ")" +
          (s.tools.session.mcp > 0
            ? (lang === "icon" ? "·M" : " MCP ") + compact(s.tools.session.mcp)
            : ""),
        (zh ? "工具调用（会话 / 本轮）：" : "Tool calls (Session / Turn): ") +
          `${s.tools.session.total} / ${s.tools.turn.total}` +
          ` · MCP ${s.tools.session.mcp}` +
          (s.tools.session.failed > 0
            ? (zh ? " · 失败 " : " · Failed ") + s.tools.session.failed
            : "") +
          (s.tools.session.executeWrapped > 0
            ? zh
              ? ` · 含 ${s.tools.session.executeWrapped} 次 execute 展开`
              : ` · incl. ${s.tools.session.executeWrapped} expanded execute`
            : ""),
      ]
    : [label("⚙", "工具 ", "Tools ") + "—", zh ? "暂无工具调用数据" : "No tool call data"];
  const hitTooltip =
    s.hitIncludesWrite === false
      ? zh
        ? "本轮缓存命中率 = 读取 ÷ (未缓存输入 + 读取)（不含写入项） · × 已记录响应数"
        : "Turn cache hit = read / (uncached + read) (excludes writes) · × observed responses"
      : zh
        ? "本轮缓存命中率 = 读取 ÷ (未缓存输入 + 读取 + 写入) · × 已记录响应数"
        : "Turn cache hit = read / (uncached + read + write) · × observed responses";
  const appendTools = Boolean(opts?.toolsInHit && s.tools);
  return {
    agent: [
      ({ codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode", pi: "Pi" }[s.agent] ??
        s.agent) + (s.state === "running" ? " •" : ""),
      zh ? "打开用量面板" : "Open metrics",
    ],
    input: metric("input", label("↓", "入", "In "), zh ? "未缓存输入" : "Uncached input"),
    output: metric("output", label("↑", "出", "Out "), zh ? "输出" : "Output"),
    reason: metric(
      "reason",
      label("◇", "推理", "Reason "),
      zh ? "推理（可能包含于输出）" : "Reasoning (may overlap output)",
    ),
    cache: [
      label("R", "读", "CR ") + delta("read") + " " + label("W", "写", "CW ") + delta("write"),
      (zh ? "缓存读取 / 写入 · 本轮 " : "Cache read / write · Turn ") +
        (s.current.read ?? "—") +
        " / " +
        (s.current.write ?? "—"),
    ],
    hit: [
      label("Hit ", "命中 ", "Hit ") +
        rate +
        " ×" +
        s.count +
        (appendTools ? " · " + toolItem[0] : ""),
      appendTools ? hitTooltip + " · " + toolItem[1] : hitTooltip,
    ],
    speed: [
      label("TTFT ", "首字 ", "TTFT ") +
        duration(s.ttft) +
        "  " +
        (s.speed?.toFixed(1) ?? "—") +
        " t/s",
      zh
        ? "本轮首次响应的首 Token 延迟 · 最近响应输出速度"
        : "First response TTFT · Last response output speed",
    ],
    time: [
      label("◷", "耗时", "Time ") + duration(s.work) + "(+" + duration(s.time) + ")",
      zh ? "会话工作时长 (+本轮)" : "Active session time (+turn)",
    ],
    tools: toolItem,
  };
}
