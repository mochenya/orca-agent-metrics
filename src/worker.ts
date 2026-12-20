import type { OrcaWorkerApi } from "orca/worker";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { Collector } from "./adapters.ts";
import { focus, root } from "./focus.ts";
import { items, type Language, type Snapshot } from "./metrics.ts";
import {
  PRICE_REFRESH_MS,
  PRICE_RETRY_MS,
  fetchCatalog,
  loadCache,
  saveCache,
  type PriceMeta,
} from "./pricing.ts";

const exec = promisify(execFile);
async function show() {
  // No panels.open on the worker bridge. Run the official CLI only on a user click.
  const cli =
    [
      process.env.ORCA_CLI_COMMAND,
      join(root, "linux-orca-cli-shim/orca"),
      "/opt/stably-orca/resources/bin/orca-ide",
    ].find((p) => p && existsSync(p)) || "orca-ide";
  const run = (...args: string[]) => exec(cli, [...args, "--json"], { timeout: 6000 });
  try {
    const { plugins } = JSON.parse((await run("plugin", "list")).stdout).result;
    const matches = plugins.filter((p: { pluginKey: string }) =>
      p.pluginKey.endsWith(".agent-metrics"),
    );
    if (matches.length !== 1) throw Error("ambiguous");
    await run("plugin", "open", matches[0].pluginKey, "--panel", "metrics");
  } catch {
    return "请在右侧栏打开 Agent Metrics / Open Agent Metrics in the right sidebar.";
  }
}
let timer: ReturnType<typeof setTimeout> | undefined;
let priceTimer: ReturnType<typeof setTimeout> | undefined;
let priceAbort: AbortController | undefined;
let stopped = false;
export function deactivate() {
  stopped = true;
  clearTimeout(timer);
  clearTimeout(priceTimer);
  priceAbort?.abort();
}
export default async function activate(orca: OrcaWorkerApi) {
  stopped = false;
  const collector = new Collector();
  const previous = new Map<string, string>();
  let catalog = loadCache();
  let priceMeta: PriceMeta = catalog
    ? { fetchedAt: catalog.fetchedAt, state: "ok" }
    : { state: "idle" };
  let inflightSync: Promise<void> | undefined;
  let data: Snapshot | null = null;
  let issue = "loading";
  const saved = await orca.storage.get("lang");
  let lang: Language = saved === "en" || saved === "zh" ? saved : "icon";
  const prefs = await orca.storage.get("hidden");
  let hidden: string[] = Array.isArray(prefs)
    ? prefs.filter((x): x is string => typeof x === "string")
    : [];
  // Orca caps statusBarItems at 8 slots, so tools is an opt-in suffix on the existing hit item.
  let toolsInHit = (await orca.storage.get("toolsInHit")) === true;
  const view = () => JSON.parse(JSON.stringify({ data, issue, lang, hidden, toolsInHit }));
  let last = "";
  function collectCurrent() {
    try {
      const f = focus();
      data =
        f && ["codex", "opencode", "antigravity"].includes(f.agent)
          ? collector.collect(f, Date.now(), catalog, priceMeta)
          : null;
      issue = data ? "" : "idle";
    } catch {
      data = null;
      issue = "source";
    }
  }
  function postIfChanged() {
    const payload = view();
    const signature = JSON.stringify({ ...payload, data: data ? { ...data, now: 0 } : null });
    if (last !== signature) {
      orca.panels.post("changed", payload);
      last = signature;
    }
  }
  function schedulePriceSync(delayMs: number) {
    clearTimeout(priceTimer);
    if (stopped) return;
    priceTimer = setTimeout(
      () => {
        void syncPrices();
      },
      Math.max(0, delayMs),
    );
  }
  function syncPrices() {
    if (inflightSync) return inflightSync;
    clearTimeout(priceTimer);
    priceMeta = { fetchedAt: catalog?.fetchedAt, state: "syncing" };
    collectCurrent();
    try {
      postIfChanged();
    } catch {
      orca.log("Metrics: host update failed");
    }
    const controller = new AbortController();
    priceAbort = controller;
    inflightSync = (async () => {
      try {
        const res = await fetchCatalog({ etag: catalog?.etag, signal: controller.signal });
        if (stopped) return;
        if (res.status === "updated") {
          catalog = res.catalog;
        } else if (catalog) {
          catalog = {
            ...catalog,
            fetchedAt: res.fetchedAt,
            ...(res.etag ? { etag: res.etag } : {}),
          };
        }
        if (catalog) {
          try {
            saveCache(catalog);
          } catch {
            orca.log("Metrics: price cache write failed");
          }
          priceMeta = { fetchedAt: catalog.fetchedAt, state: "ok" };
        }
        schedulePriceSync(PRICE_REFRESH_MS);
      } catch {
        if (stopped) return;
        priceMeta = { fetchedAt: catalog?.fetchedAt, state: "error" };
        orca.log("Metrics: price sync failed");
        schedulePriceSync(PRICE_RETRY_MS);
      } finally {
        inflightSync = undefined;
        if (!stopped) {
          collectCurrent();
          try {
            postIfChanged();
          } catch {
            orca.log("Metrics: host update failed");
          }
        }
      }
    })();
    return inflightSync;
  }
  orca.panels.handle("visibility", async (value) => {
    if (value === "toolsInHit") {
      toolsInHit = !toolsInHit;
      await orca.storage.set("toolsInHit", toolsInHit);
      await refresh();
      return view();
    }
    if (
      typeof value === "string" &&
      ["input", "output", "reason", "cache", "hit", "speed", "time"].includes(value)
    ) {
      hidden = hidden.includes(value) ? hidden.filter((id) => id !== value) : [...hidden, value];
      await orca.storage.set("hidden", hidden);
      await refresh();
    }
    return view();
  });
  orca.commands.register("show", show);
  orca.panels.handle("get", view);
  orca.panels.handle("refreshPrices", () => {
    void syncPrices();
    return view();
  });
  orca.panels.handle("language", async (value) => {
    if (value === "icon" || value === "zh" || value === "en") {
      await orca.storage.set("lang", value);
      lang = value;
    }
    return view();
  });
  async function refresh() {
    const bars = data ? items(data, lang, { toolsInHit }) : null;
    for (const id of [
      "agent",
      "input",
      "output",
      "reason",
      "cache",
      "hit",
      "speed",
      "time",
    ] as const) {
      const [text, tooltip] = bars?.[id] ?? [
        "Metrics —",
        lang === "en" ? "No readable chat data" : "暂无可读取的聊天数据",
      ];
      const patch = {
        id,
        text,
        tooltip,
        visible: id === "agent" || (!!bars && !hidden.includes(id)),
        tone:
          id === "speed" || (id === "time" && data?.state === "running")
            ? ("accent" as const)
            : ("neutral" as const),
      };
      const signature = JSON.stringify(patch);
      if (previous.get(id) === signature) continue;
      await orca.host.call("statusBar.update", patch);
      previous.set(id, signature);
    }
  }
  async function tick() {
    collectCurrent();
    try {
      postIfChanged();
      await refresh();
    } catch {
      orca.log("Metrics: host update failed");
    }
    // Schedule after completion so slow host calls never overlap the next read.
    if (!stopped) timer = setTimeout(tick, data?.state === "running" ? 500 : 1500);
  }
  await tick();
  // Keep polling immediate even when offline or when models.dev has not been synced yet.
  const age = catalog ? Date.now() - catalog.fetchedAt : Infinity;
  if (age >= PRICE_REFRESH_MS) void syncPrices();
  else schedulePriceSync(PRICE_REFRESH_MS - age);
}
