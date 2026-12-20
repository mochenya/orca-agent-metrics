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
  ttft?: number;
  duration?: number;
  speed?: number;
  modelProvider?: string;
  modelId?: string;
  outputIncludesReasoning?: boolean;
  cost?: CostEstimate;
};
export type HistoryRow = Omit<ResponseRow, "modelProvider" | "modelId" | "outputIncludesReasoning">;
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
export type Turn = { startedAt: number; completedAt?: number; state: string };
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
export function snapshot(
  agent: string,
  turns: Turn[],
  rows: ResponseRow[],
  now: number,
  first?: number,
  context?: ContextUsage,
  catalog?: PriceCatalog,
  priceMeta?: PriceMeta,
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
  const history: HistoryRow[] = pricedRows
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
    count: recent.length,
    totalCount: pricedRows.length,
    time: elapsed([turn], now),
    work: elapsed(turns, now),
    ttft: first ?? recent[0]?.ttft,
    speed: recent.at(-1)?.speed,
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
export function items(s: Snapshot, lang: Language) {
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
  return {
    agent: [
      ({ codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode" }[s.agent] ?? s.agent) +
        (s.state === "running" ? " •" : ""),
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
      label("Hit ", "命中 ", "Hit ") + rate + " ×" + s.count,
      s.hitIncludesWrite === false
        ? zh
          ? "本轮缓存命中率 = 读取 ÷ (未缓存输入 + 读取)（不含写入项） · × 已记录响应数"
          : "Turn cache hit = read / (uncached + read) (excludes writes) · × observed responses"
        : zh
          ? "本轮缓存命中率 = 读取 ÷ (未缓存输入 + 读取 + 写入) · × 已记录响应数"
          : "Turn cache hit = read / (uncached + read + write) · × observed responses",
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
  };
}
