import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cachePath,
  estimateCost,
  fetchCatalog,
  loadCache,
  matchModel,
  normalizeCatalog,
  saveCache,
} from "../src/pricing.ts";
import { snapshot, sumCost } from "../src/metrics.ts";

const sampleRaw = {
  openai: {
    name: "OpenAI",
    models: {
      "gpt-6.2-sol": {
        name: "GPT-6.2 Sol",
        cost: {
          input: 2,
          output: 10,
          cache_read: 0.1,
          cache_write: 2.5,
          tiers: [
            {
              input: 4,
              output: 15,
              cache_read: 0.2,
              cache_write: 5,
              tier: { type: "context", size: 272000 },
            },
          ],
          context_over_200k: {
            input: 99,
            output: 99,
          },
        },
      },
      "no-cost": { name: "No Cost" },
    },
  },
  google: {
    name: "Google",
    models: {
      "gemini-4-neon": {
        cost: {
          input: 3,
          output: 15,
          cache_read: 0.15,
        },
      },
      "gemini-legacy-200k": {
        cost: {
          input: 2,
          output: 10,
          cache_read: 0.2,
          context_over_200k: { input: 4, output: 15, cache_read: 0.4 },
        },
      },
    },
  },
  opencode: {
    name: "OpenCode",
    models: {
      "mimo-v2.6-flash-free": {
        cost: { input: 0, output: 0, cache_read: 0 },
      },
      "deepseek-v4.1-flash": {
        cost: { input: 0.12, output: 0.48, cache_read: 0.0024 },
      },
      "no-cache-rate": {
        cost: { input: 1, output: 2 },
      },
      "reason-split": {
        cost: { input: 1, output: 2, cache_read: 0.1, reasoning: 4 },
      },
    },
  },
  reseller: {
    name: "Discount Reseller",
    models: {
      "gpt-6.2-sol": {
        cost: { input: 0.5, output: 1, cache_read: 0.01 },
      },
      "alias-only": {
        cost: { input: 0.5, output: 1 },
      },
    },
  },
};

test("normalizeCatalog prefers tiers over context_over_200k and drops missing costs", () => {
  const catalog = normalizeCatalog(sampleRaw, 1000, '"v1"');
  assert.ok(catalog);
  assert.equal(catalog.etag, '"v1"');
  assert.equal(catalog.providers.openai["no-cost"], undefined);
  assert.deepEqual(catalog.providers.openai["gpt-6.2-sol"].tiers, [
    { minPromptExclusive: 272000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 },
  ]);
  assert.deepEqual(catalog.providers.google["gemini-legacy-200k"].tiers, [
    { minPromptExclusive: 200000, input: 4, output: 15, cacheRead: 0.4 },
  ]);
});

test("cachePath follows Linux, macOS and Windows conventions", () => {
  assert.equal(
    cachePath("linux", { XDG_CACHE_HOME: "/xdg" }, "/home/u"),
    "/xdg/orca-agent-metrics/models-dev-prices.json",
  );
  assert.equal(
    cachePath("linux", {}, "/home/u"),
    "/home/u/.cache/orca-agent-metrics/models-dev-prices.json",
  );
  assert.equal(
    cachePath("darwin", {}, "/Users/u"),
    "/Users/u/Library/Caches/orca-agent-metrics/models-dev-prices.json",
  );
  assert.equal(
    cachePath("win32", { LOCALAPPDATA: "C:/Local" }, "C:/Users/u"),
    join("C:/Local", "orca-agent-metrics", "models-dev-prices.json"),
  );
  assert.equal(
    cachePath("win32", {}, "C:/Users/u"),
    join("C:/Users/u", "AppData", "Local", "orca-agent-metrics", "models-dev-prices.json"),
  );
});

test("saveCache and loadCache round-trip normalized tiers and reject corrupt files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "metrics-price-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "cache.json");
  assert.equal(loadCache(file), undefined);
  const catalog = normalizeCatalog(sampleRaw, 42, '"e1"')!;
  saveCache(catalog, file);
  assert.deepEqual(loadCache(file), catalog);
  assert.ok(readFileSync(file, "utf8").includes('"minPromptExclusive":272000'));
  writeFileSync(file, '{"schemaVersion":99,"fetchedAt":1,"providers":{}}');
  assert.equal(loadCache(file), undefined);
  writeFileSync(file, "{bad json");
  assert.equal(loadCache(file), undefined);
});

test("fetchCatalog handles ETag 304, 200 updates and HTTP failures", async () => {
  let seenHeader = "";
  const notModified = await fetchCatalog({
    etag: '"abc"',
    now: 200,
    fetchImpl: async (_url, init) => {
      seenHeader = new Headers(init?.headers).get("If-None-Match") ?? "";
      return new Response(null, { status: 304, headers: { etag: '"abc"' } });
    },
  });
  assert.equal(seenHeader, '"abc"');
  assert.deepEqual(notModified, { status: "not-modified", fetchedAt: 200, etag: '"abc"' });

  const updated = await fetchCatalog({
    now: 300,
    fetchImpl: async () =>
      new Response(JSON.stringify(sampleRaw), {
        status: 200,
        headers: { etag: '"def"' },
      }),
  });
  assert.equal(updated.status, "updated");
  assert.equal(updated.catalog.etag, '"def"');
  assert.equal(updated.catalog.fetchedAt, 300);

  await assert.rejects(() =>
    fetchCatalog({ fetchImpl: async () => new Response("err", { status: 500 }) }),
  );
  await assert.rejects(() =>
    fetchCatalog({ fetchImpl: async () => new Response("{}", { status: 200 }) }),
  );
});

test("matchModel respects Codex -> openai, exact provider, suffix stripping and avoids resellers", () => {
  const catalog = normalizeCatalog(sampleRaw, 1)!;
  assert.equal(matchModel(catalog, "codex", "gpt-6.2-sol", "reseller")?.key, "openai/gpt-6.2-sol");
  assert.equal(matchModel(catalog, "codex", "gpt-6.2-sol", "reseller")?.match, "official");
  assert.equal(
    matchModel(catalog, "opencode", "mimo-v2.6-flash-free", "opencode")?.key,
    "opencode/mimo-v2.6-flash-free",
  );
  assert.equal(matchModel(catalog, "opencode", "mimo-v2.6-flash-free", "opencode")?.match, "exact");
  assert.equal(
    matchModel(catalog, "antigravity", "gemini-4-neon-xhigh")?.key,
    "google/gemini-4-neon",
  );
  assert.equal(
    matchModel(catalog, "opencode", "gpt-6.2-sol", "my-proxy")?.key,
    "openai/gpt-6.2-sol",
  );
  assert.equal(matchModel(catalog, "opencode", "alias-only", "my-proxy"), undefined);
  assert.equal(matchModel(catalog, "opencode", "toString", "openai"), undefined);
});

test("estimateCost enforces tier boundary, unknown vs zero, write omission and reasoning guard", () => {
  const catalog = normalizeCatalog(sampleRaw, 1)!;
  const sol = matchModel(catalog, "codex", "gpt-6.2-sol");

  // Exactly 272,000 prompt tokens stays on base rates.
  const atLimit = estimateCost(
    { input: 12_000, read: 260_000, write: 0, output: 1_000, reason: 400 },
    sol,
  )!;
  assert.equal(atLimit.tierThreshold, undefined);
  assert.equal(atLimit.usd, (12_000 * 2 + 260_000 * 0.1 + 1_000 * 10) / 1e6);

  // 272,001 switches the entire request to the long-context tier (2x input/cache, 1.5x output).
  const overLimit = estimateCost(
    { input: 12_001, read: 260_000, write: 0, output: 1_000, reason: 400 },
    sol,
  )!;
  assert.equal(overLimit.tierThreshold, 272000);
  assert.equal(overLimit.usd, (12_001 * 4 + 260_000 * 0.2 + 1_000 * 15) / 1e6);

  // Missing cache write stays undefined and flags excludesCacheWrite when the model bills cache writes.
  const noWrite = estimateCost({ input: 1000, read: 2000, output: 500 }, sol)!;
  assert.equal(noWrite.breakdown.write, undefined);
  assert.equal(noWrite.excludesCacheWrite, true);

  // Missing cache_read rate invalidates only when read > 0.
  const noCacheRate = matchModel(catalog, "opencode", "no-cache-rate", "opencode");
  assert.equal(estimateCost({ input: 1000, read: 10, output: 100 }, noCacheRate), undefined);
  assert.ok(
    Math.abs(
      estimateCost({ input: 1000, read: 0, output: 100 }, noCacheRate)!.usd -
        (1000 * 1 + 100 * 2) / 1e6,
    ) < 1e-12,
  );

  // Real free model stays $0.00 with isFree flag.
  const free = estimateCost(
    { input: 5000, read: 40000, write: 0, output: 600 },
    matchModel(catalog, "opencode", "mimo-v2.6-flash-free", "opencode"),
  )!;
  assert.equal(free.usd, 0);
  assert.equal(free.isFree, true);

  // Reasoning tokens are charged separately only when output explicitly excludes reasoning.
  const split = matchModel(catalog, "opencode", "reason-split", "opencode");
  assert.equal(
    estimateCost({ input: 1000, read: 0, write: 0, output: 1000, reason: 500 }, split)?.breakdown
      .reason,
    undefined,
  );
  assert.equal(
    estimateCost(
      { input: 1000, read: 0, write: 0, output: 1000, reason: 500, outputIncludesReasoning: true },
      split,
    )?.breakdown.reason,
    undefined,
  );
  const separate = estimateCost(
    { input: 1000, read: 0, write: 0, output: 1000, reason: 500, outputIncludesReasoning: false },
    split,
  )!;
  assert.equal(separate.breakdown.reason, (500 * 4) / 1e6);
});

test("sumCost and snapshot preserve partial-unknown semantics, mixed tiers and model privacy boundary", () => {
  const catalog = normalizeCatalog(sampleRaw, 10)!;
  const s = snapshot(
    "codex",
    [{ state: "completed", startedAt: 10, completedAt: 50 }],
    [
      { at: 15, input: 14_000, read: 280_000, write: 0, output: 2_000, modelId: "gpt-6.2-sol" },
      { at: 20, input: 10_000, read: 200_000, write: 0, output: 1_200, modelId: "gpt-6.2-sol" },
    ],
    60,
    undefined,
    undefined,
    catalog,
    { fetchedAt: 10, state: "ok" },
  );
  assert.equal(s.cost.tieredCount, 1);
  assert.equal(s.cost.tierThreshold, 272000);
  assert.equal(s.cost.modelKey, "openai/gpt-6.2-sol");
  assert.equal(s.cost.modelCount, 1);
  assert.ok(Math.abs(s.cost.usd! - 0.194) < 1e-12);
  // Raw local model metadata must not cross into panel history rows.
  assert.equal("modelId" in s.history[0], false);
  assert.equal("modelProvider" in s.history[0], false);

  const partial = sumCost([
    { at: 1, cost: s.history[0].cost },
    { at: 2, cost: undefined },
  ]);
  assert.equal(partial.usd, undefined);
  assert.equal(partial.pricedCount, 1);
  assert.equal(partial.count, 2);
});
