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

import {
  DEFAULT_PLUGIN_KEY,
  UPDATE_REFRESH_MS,
  UPDATE_RETRY_MS,
  fetchLatestRelease,
  loadUpdateCache,
  normalizeVersion,
  parsePluginListMatch,
  parseUpdateCliResult,
  readCurrentVersion,
  resolveUpdateInfo,
  saveUpdateCache,
  type InstalledPlugin,
  type UpdateInfo,
} from "./updates.ts";

const exec = promisify(execFile);
function findCli() {
  return (
    [
      process.env.ORCA_CLI_COMMAND,
      join(root, "linux-orca-cli-shim/orca"),
      "/opt/stably-orca/resources/bin/orca-ide",
    ].find((p) => p && existsSync(p)) || "orca-ide"
  );
}
async function show() {
  // No panels.open on the worker bridge. Run the official CLI only on a user click.
  const cli = findCli();
  const run = (...args: string[]) => exec(cli, [...args, "--json"], { timeout: 6000 });
  try {
    const match = parsePluginListMatch((await run("plugin", "list")).stdout);
    if (!match) throw Error("ambiguous");
    await run("plugin", "open", match.pluginKey, "--panel", "metrics");
  } catch {
    return "请在右侧栏打开 Agent Metrics / Open Agent Metrics in the right sidebar.";
  }
}
let timer: ReturnType<typeof setTimeout> | undefined;
let priceTimer: ReturnType<typeof setTimeout> | undefined;
let priceAbort: AbortController | undefined;
let updateTimer: ReturnType<typeof setTimeout> | undefined;
let updateAbort: AbortController | undefined;
let stopped = false;
export function deactivate() {
  stopped = true;
  clearTimeout(timer);
  clearTimeout(priceTimer);
  clearTimeout(updateTimer);
  priceAbort?.abort();
  updateAbort?.abort();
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
  const savedDismissed = await orca.storage.get("dismissedUpdateVersion");
  let dismissedVersion = normalizeVersion(savedDismissed);
  const currentVersion = readCurrentVersion();
  let updateCache = loadUpdateCache();
  let installed: InstalledPlugin | undefined;
  let updateOverride: Partial<UpdateInfo> | undefined;
  let inflightUpdateCheck: Promise<void> | undefined;
  let inflightUpdateApply: Promise<void> | undefined;
  const getUpdateInfo = (): UpdateInfo => {
    const base = resolveUpdateInfo({
      currentVersion,
      cache: updateCache,
      installed,
      dismissedVersion,
    });
    return updateOverride ? { ...base, ...updateOverride } : base;
  };
  const view = () =>
    JSON.parse(JSON.stringify({ data, issue, lang, hidden, toolsInHit, update: getUpdateInfo() }));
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
  async function inspectInstalled() {
    try {
      const { stdout } = await exec(findCli(), ["plugin", "list", "--json"], { timeout: 6000 });
      return parsePluginListMatch(stdout);
    } catch {
      return;
    }
  }
  function scheduleUpdateCheck(delayMs: number) {
    clearTimeout(updateTimer);
    if (stopped) return;
    updateTimer = setTimeout(
      () => {
        void checkForUpdates();
      },
      Math.max(0, delayMs),
    );
  }
  function checkForUpdates() {
    if (inflightUpdateCheck) return inflightUpdateCheck;
    clearTimeout(updateTimer);
    const controller = new AbortController();
    updateAbort = controller;
    inflightUpdateCheck = (async () => {
      try {
        installed = (await inspectInstalled()) ?? installed;
        if (stopped || installed?.isDev) return;
        const res = await fetchLatestRelease({
          etag: updateCache?.etag,
          signal: controller.signal,
        });
        if (stopped) return;
        if (res.status === "updated") {
          updateCache = res.cache;
        } else if (updateCache) {
          updateCache = {
            ...updateCache,
            checkedAt: res.checkedAt,
            ...(res.etag ? { etag: res.etag } : {}),
          };
        }
        if (updateCache) {
          try {
            saveUpdateCache(updateCache);
          } catch {
            orca.log("Metrics: update cache write failed");
          }
        }
        scheduleUpdateCheck(UPDATE_REFRESH_MS);
      } catch {
        if (stopped) return;
        orca.log("Metrics: update check failed");
        scheduleUpdateCheck(UPDATE_RETRY_MS);
      } finally {
        inflightUpdateCheck = undefined;
        if (!stopped) {
          try {
            postIfChanged();
          } catch {
            orca.log("Metrics: host update failed");
          }
        }
      }
    })();
    return inflightUpdateCheck;
  }
  function applyUpdate() {
    if (inflightUpdateApply) return inflightUpdateApply;
    inflightUpdateApply = (async () => {
      installed = (await inspectInstalled()) ?? installed;
      if (stopped || installed?.isDev) return;
      const pluginKey = installed?.pluginKey ?? DEFAULT_PLUGIN_KEY;
      const fallbackCmd = `orca-ide plugin update ${pluginKey}`;
      updateOverride = { state: "updating", pluginKey, command: fallbackCmd };
      try {
        postIfChanged();
      } catch {
        orca.log("Metrics: host update failed");
      }
      try {
        // Never pass --approve: growing permissions must stay an explicit user action.
        const { stdout, stderr } = await exec(
          findCli(),
          ["plugin", "update", pluginKey, "--json"],
          {
            timeout: 120_000,
          },
        );
        if (stopped) return;
        const res = parseUpdateCliResult(0, stdout, stderr, pluginKey);
        updateOverride = { ...res, pluginKey };
      } catch (err) {
        if (stopped) return;
        const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown };
        if (e.code === "ENOENT") {
          updateOverride = {
            state: "error",
            errorCode: "cli_missing",
            command: fallbackCmd,
            pluginKey,
          };
        } else {
          const exitCode = typeof e.code === "number" ? e.code : 1;
          const res = parseUpdateCliResult(
            exitCode,
            typeof e.stdout === "string" ? e.stdout : "",
            typeof e.stderr === "string" ? e.stderr : "",
            pluginKey,
          );
          updateOverride = { ...res, pluginKey };
        }
      } finally {
        inflightUpdateApply = undefined;
        if (!stopped) {
          try {
            postIfChanged();
          } catch {
            orca.log("Metrics: host update failed");
          }
        }
      }
    })();
    return inflightUpdateApply;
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
  orca.panels.handle("checkUpdate", () => {
    void checkForUpdates();
    return view();
  });
  orca.panels.handle("applyUpdate", () => {
    if (!inflightUpdateApply && !installed?.isDev) {
      const pluginKey = installed?.pluginKey ?? DEFAULT_PLUGIN_KEY;
      updateOverride = {
        state: "updating",
        pluginKey,
        command: `orca-ide plugin update ${pluginKey}`,
      };
      void applyUpdate();
    }
    return view();
  });
  orca.panels.handle("dismissUpdate", async (value) => {
    if (
      updateOverride?.state === "approval" ||
      updateOverride?.state === "error" ||
      updateOverride?.state === "updated"
    ) {
      updateOverride = undefined;
    }
    const ver = normalizeVersion(value);
    if (ver) {
      dismissedVersion = ver;
      await orca.storage.set("dismissedUpdateVersion", ver);
    }
    try {
      postIfChanged();
    } catch {
      orca.log("Metrics: host update failed");
    }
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
  // Silently check GitHub Releases every 24h (skipped automatically when running as a dev plugin).
  const updateAge = updateCache ? Date.now() - updateCache.checkedAt : Infinity;
  if (updateAge >= UPDATE_REFRESH_MS) void checkForUpdates();
  else {
    void inspectInstalled().then((match) => {
      if (stopped || !match) return;
      installed = match;
      try {
        postIfChanged();
      } catch {
        orca.log("Metrics: host update failed");
      }
    });
    scheduleUpdateCheck(UPDATE_REFRESH_MS - updateAge);
  }
}
