import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ResponseRow } from "./metrics.ts";

export const MODELS_DEV_URL = "https://models.dev/api.json";
export const PRICE_REFRESH_MS = 24 * 60 * 60 * 1000;
export const PRICE_RETRY_MS = 30 * 60 * 1000;

export type RateNumbers = {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
};

export type RateTier = Partial<RateNumbers> & { minPromptExclusive: number };
export type ModelRate = RateNumbers & { tiers?: RateTier[] };

export type PriceCatalog = {
  schemaVersion: 1;
  fetchedAt: number;
  etag?: string;
  providers: Record<string, Record<string, ModelRate>>;
};

export type PriceSyncState = "idle" | "syncing" | "ok" | "error";
export type PriceMeta = {
  fetchedAt?: number;
  state: PriceSyncState;
};

export type MatchKind = "exact" | "stripped" | "official";
export type MatchedModel = {
  key: string;
  rate: ModelRate;
  match: MatchKind;
};

export type CostBreakdown = {
  input: number;
  output: number;
  read: number;
  write?: number;
  reason?: number;
};

export type CostEstimate = {
  usd: number;
  breakdown: CostBreakdown;
  modelKey: string;
  match: MatchKind;
  baseRate: RateNumbers;
  appliedRate: RateNumbers;
  tierThreshold?: number;
  excludesCacheWrite?: boolean;
  isFree?: boolean;
};

const EFFORT_SUFFIX = /-(?:low|medium|high|xhigh)$/i;
const OFFICIAL_PROVIDERS = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "zhipuai",
  "moonshotai",
  "xai",
  "minimax",
  "mistral",
  "meta",
] as const;

const VENDOR_PREFIXES: readonly (readonly [RegExp, readonly string[]])[] = [
  [/^(?:gpt-|o[134](?:-|$)|codex-)/i, ["openai"]],
  [/^claude-/i, ["anthropic"]],
  [/^gemini-/i, ["google"]],
  [/^deepseek-/i, ["deepseek"]],
  [/^glm-/i, ["zhipuai"]],
  [/^kimi-/i, ["moonshotai"]],
  [/^grok-/i, ["xai"]],
  [/^minimax-/i, ["minimax"]],
  [/^(?:mistral-|codestral-)/i, ["mistral"]],
];

const finiteNonNegative = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

function parsePartialRate(raw: Record<string, unknown>): Partial<RateNumbers> {
  const rate: Partial<RateNumbers> = {};
  const input = finiteNonNegative(raw.input);
  const output = finiteNonNegative(raw.output);
  const cacheRead = finiteNonNegative(raw.cache_read ?? raw.cacheRead);
  const cacheWrite = finiteNonNegative(raw.cache_write ?? raw.cacheWrite);
  const reasoning = finiteNonNegative(raw.reasoning);
  if (input != null) rate.input = input;
  if (output != null) rate.output = output;
  if (cacheRead != null) rate.cacheRead = cacheRead;
  if (cacheWrite != null) rate.cacheWrite = cacheWrite;
  if (reasoning != null) rate.reasoning = reasoning;
  return rate;
}

function parseModelRate(cost: unknown): ModelRate | undefined {
  if (!isRecord(cost)) return;
  const base = parsePartialRate(cost);
  if (base.input == null || base.output == null) return;
  const rate: ModelRate = {
    input: base.input,
    output: base.output,
    ...(base.cacheRead != null ? { cacheRead: base.cacheRead } : {}),
    ...(base.cacheWrite != null ? { cacheWrite: base.cacheWrite } : {}),
    ...(base.reasoning != null ? { reasoning: base.reasoning } : {}),
  };
  const tiers: RateTier[] = [];
  if (Array.isArray(cost.tiers)) {
    for (const item of cost.tiers) {
      if (!isRecord(item)) continue;
      // Normalized cache entries carry minPromptExclusive; raw models.dev entries carry tier.size.
      const size =
        finiteNonNegative(item.minPromptExclusive) ??
        (isRecord(item.tier) && item.tier.type === "context"
          ? finiteNonNegative(item.tier.size)
          : undefined);
      if (size == null || size <= 0) continue;
      const overrides = parsePartialRate(item);
      if (Object.keys(overrides).length === 0) continue;
      tiers.push({ minPromptExclusive: size, ...overrides });
    }
  } else if (isRecord(cost.context_over_200k)) {
    const overrides = parsePartialRate(cost.context_over_200k);
    if (Object.keys(overrides).length > 0) {
      tiers.push({ minPromptExclusive: 200_000, ...overrides });
    }
  }
  if (tiers.length) {
    tiers.sort((a, b) => a.minPromptExclusive - b.minPromptExclusive);
    rate.tiers = tiers;
  }
  return rate;
}

// Strip models.dev down to pricing fields only (~7.2 MB -> ~0.9 MB) before caching on disk.
export function normalizeCatalog(
  raw: unknown,
  fetchedAt: number,
  etag?: string,
): PriceCatalog | undefined {
  if (!isRecord(raw) || !Number.isFinite(fetchedAt)) return;
  const providers: Record<string, Record<string, ModelRate>> = {};
  let modelCount = 0;
  for (const [providerId, providerRaw] of Object.entries(raw)) {
    if (providerId === "__proto__" || !isRecord(providerRaw) || !isRecord(providerRaw.models))
      continue;
    const models: Record<string, ModelRate> = {};
    for (const [modelId, modelRaw] of Object.entries(providerRaw.models)) {
      if (modelId === "__proto__" || !isRecord(modelRaw)) continue;
      const rate = parseModelRate(modelRaw.cost);
      if (!rate) continue;
      models[modelId] = rate;
      modelCount++;
    }
    if (Object.keys(models).length) providers[providerId] = models;
  }
  if (modelCount === 0) return;
  return {
    schemaVersion: 1,
    fetchedAt,
    ...(etag ? { etag } : {}),
    providers,
  };
}

export function cachePath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
) {
  const base =
    platform === "win32"
      ? env.LOCALAPPDATA || join(home, "AppData", "Local")
      : platform === "darwin"
        ? join(home, "Library", "Caches")
        : env.XDG_CACHE_HOME || join(home, ".cache");
  return join(base, "orca-agent-metrics", "models-dev-prices.json");
}

function validateCachedCatalog(raw: unknown): PriceCatalog | undefined {
  if (!isRecord(raw) || raw.schemaVersion !== 1 || !isRecord(raw.providers)) return;
  if (typeof raw.fetchedAt !== "number" || !Number.isFinite(raw.fetchedAt)) return;
  const providers: Record<string, Record<string, ModelRate>> = {};
  let modelCount = 0;
  for (const [providerId, modelsRaw] of Object.entries(raw.providers)) {
    if (providerId === "__proto__" || !isRecord(modelsRaw)) continue;
    const models: Record<string, ModelRate> = {};
    for (const [modelId, rateRaw] of Object.entries(modelsRaw)) {
      if (modelId === "__proto__") continue;
      const rate = parseModelRate(rateRaw);
      if (!rate) continue;
      models[modelId] = rate;
      modelCount++;
    }
    if (Object.keys(models).length) providers[providerId] = models;
  }
  if (modelCount === 0) return;
  return {
    schemaVersion: 1,
    fetchedAt: raw.fetchedAt,
    ...(typeof raw.etag === "string" && raw.etag ? { etag: raw.etag } : {}),
    providers,
  };
}

export function loadCache(file = cachePath()): PriceCatalog | undefined {
  try {
    return validateCachedCatalog(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return;
  }
}

export function saveCache(catalog: PriceCatalog, file = cachePath()) {
  mkdirSync(dirname(file), { recursive: true });
  // Write a sibling temp file then rename so crashes never leave truncated JSON.
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(catalog), "utf8");
    renameSync(tmp, file);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors when temp creation itself failed.
    }
    throw err;
  }
}

export type FetchCatalogResult =
  | { status: "updated"; catalog: PriceCatalog }
  | { status: "not-modified"; fetchedAt: number; etag?: string };

export async function fetchCatalog(options?: {
  etag?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  now?: number;
  url?: string;
}): Promise<FetchCatalogResult> {
  const fetchFn = options?.fetchImpl ?? fetch;
  const now = options?.now ?? Date.now();
  const timeout = AbortSignal.timeout(10_000);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options?.etag) headers["If-None-Match"] = options.etag;
  const res = await fetchFn(options?.url ?? MODELS_DEV_URL, { headers, signal });
  if (res.status === 304) {
    return {
      status: "not-modified",
      fetchedAt: now,
      etag: res.headers.get("etag") ?? options?.etag,
    };
  }
  if (!res.ok) throw Error(`models.dev HTTP ${res.status}`);
  const catalog = normalizeCatalog(await res.json(), now, res.headers.get("etag") ?? undefined);
  if (!catalog) throw Error("models.dev empty catalog");
  return { status: "updated", catalog };
}

function lookupInProvider(
  providers: PriceCatalog["providers"],
  providerId: string,
  modelId: string,
  exactKind: MatchKind,
  strippedKind: MatchKind,
): MatchedModel | undefined {
  if (!Object.hasOwn(providers, providerId)) return;
  const models = providers[providerId];
  if (Object.hasOwn(models, modelId)) {
    return { key: `${providerId}/${modelId}`, rate: models[modelId], match: exactKind };
  }
  if (EFFORT_SUFFIX.test(modelId)) {
    const base = modelId.replace(EFFORT_SUFFIX, "");
    if (base && Object.hasOwn(models, base)) {
      return { key: `${providerId}/${base}`, rate: models[base], match: strippedKind };
    }
  }
}

function vendorCandidates(agent: string, modelId: string): string[] {
  if (agent === "codex") return ["openai"];
  const hinted: string[] = [];
  for (const [re, ids] of VENDOR_PREFIXES) {
    if (re.test(modelId)) hinted.push(...ids);
  }
  const base = agent === "antigravity" ? ["google", "anthropic", "openai"] : OFFICIAL_PROVIDERS;
  return [...new Set([...hinted, ...base])];
}

export function matchModel(
  catalog: PriceCatalog | undefined,
  agent: string,
  modelId?: string,
  modelProvider?: string,
): MatchedModel | undefined {
  if (!catalog || !modelId) return;
  // Prefer the exact configured provider when present (e.g. OpenCode free variants or channel pricing).
  if (agent !== "codex" && modelProvider) {
    const direct = lookupInProvider(catalog.providers, modelProvider, modelId, "exact", "stripped");
    if (direct) return direct;
  }
  // Never scan resellers/proxies: only fall back to the official vendor allowlist (Codex -> openai).
  for (const providerId of vendorCandidates(agent, modelId)) {
    const fallback = lookupInProvider(
      catalog.providers,
      providerId,
      modelId,
      "official",
      "official",
    );
    if (fallback) return fallback;
  }
}

function baseRateOf(rate: ModelRate): RateNumbers {
  return {
    input: rate.input,
    output: rate.output,
    ...(rate.cacheRead != null ? { cacheRead: rate.cacheRead } : {}),
    ...(rate.cacheWrite != null ? { cacheWrite: rate.cacheWrite } : {}),
    ...(rate.reasoning != null ? { reasoning: rate.reasoning } : {}),
  };
}

export function selectTier(rate: ModelRate, promptTokens: number) {
  let active: RateTier | undefined;
  if (rate.tiers) {
    for (const tier of rate.tiers) {
      if (promptTokens > tier.minPromptExclusive) active = tier;
    }
  }
  const baseRate = baseRateOf(rate);
  if (!active) return { baseRate, appliedRate: baseRate, tierThreshold: undefined };
  const appliedRate: RateNumbers = {
    input: active.input ?? baseRate.input,
    output: active.output ?? baseRate.output,
    ...(active.cacheRead != null || baseRate.cacheRead != null
      ? { cacheRead: active.cacheRead ?? baseRate.cacheRead }
      : {}),
    ...(active.cacheWrite != null || baseRate.cacheWrite != null
      ? { cacheWrite: active.cacheWrite ?? baseRate.cacheWrite }
      : {}),
    ...(active.reasoning != null || baseRate.reasoning != null
      ? { reasoning: active.reasoning ?? baseRate.reasoning }
      : {}),
  };
  return { baseRate, appliedRate, tierThreshold: active.minPromptExclusive };
}

export function estimateCost(
  row: Pick<
    ResponseRow,
    "input" | "output" | "read" | "write" | "reason" | "outputIncludesReasoning"
  >,
  matched: MatchedModel | undefined,
): CostEstimate | undefined {
  if (!matched) return;
  if (row.input == null || row.output == null || row.read == null) return;
  const promptTokens = row.input + row.read + (row.write ?? 0);
  const { baseRate, appliedRate, tierThreshold } = selectTier(matched.rate, promptTokens);
  // Missing cache_read rate matters only when cached reads actually occurred.
  if (row.read > 0 && appliedRate.cacheRead == null) return;
  if (row.write != null && row.write > 0 && appliedRate.cacheWrite == null) return;

  const inputCost = (row.input * appliedRate.input) / 1e6;
  const outputCost = (row.output * appliedRate.output) / 1e6;
  const readCost = row.read === 0 ? 0 : (row.read * appliedRate.cacheRead!) / 1e6;
  const writeCost =
    row.write == null
      ? undefined
      : row.write === 0
        ? 0
        : (row.write * appliedRate.cacheWrite!) / 1e6;
  // Guard against double-counting reasoning tokens when output may already include them.
  const reasonCost =
    row.outputIncludesReasoning === false && row.reason != null && row.reason > 0
      ? (row.reason * (appliedRate.reasoning ?? appliedRate.output)) / 1e6
      : undefined;
  const excludesCacheWrite = row.write == null && appliedRate.cacheWrite != null;
  const usd = inputCost + outputCost + readCost + (writeCost ?? 0) + (reasonCost ?? 0);
  const isFree =
    usd === 0 &&
    appliedRate.input === 0 &&
    appliedRate.output === 0 &&
    (appliedRate.cacheRead ?? 0) === 0 &&
    (appliedRate.cacheWrite ?? 0) === 0 &&
    (appliedRate.reasoning ?? 0) === 0;

  return {
    usd,
    breakdown: {
      input: inputCost,
      output: outputCost,
      read: readCost,
      ...(writeCost != null ? { write: writeCost } : {}),
      ...(reasonCost != null ? { reason: reasonCost } : {}),
    },
    modelKey: matched.key,
    match: matched.match,
    baseRate,
    appliedRate,
    ...(tierThreshold != null ? { tierThreshold } : {}),
    ...(excludesCacheWrite ? { excludesCacheWrite: true } : {}),
    ...(isFree ? { isFree: true } : {}),
  };
}
