import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { cachePath } from "./pricing.ts";

export const GITHUB_REPO = "mochenya/orca-agent-metrics";
export const RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`;
export const RELEASES_WEB_PREFIX = `https://github.com/${GITHUB_REPO}/`;
export const DEFAULT_PLUGIN_KEY = "mochenya.agent-metrics";
export const UPDATE_REFRESH_MS = 24 * 60 * 60 * 1000;
export const UPDATE_RETRY_MS = 30 * 60 * 1000;

export type UpdateCache = {
  schemaVersion: 1;
  checkedAt: number;
  etag?: string;
  latestVersion?: string;
  releaseUrl?: string;
};

export type UpdateState =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "updating"
  | "updated"
  | "approval"
  | "error";

export type UpdateInfo = {
  currentVersion: string;
  latestVersion?: string;
  releaseUrl?: string;
  pluginKey?: string;
  isDev?: boolean;
  command?: string;
  errorCode?: string;
  checkedAt?: number;
  state: UpdateState;
};

export type InstalledPlugin = {
  pluginKey: string;
  isDev: boolean;
  sourceKind?: string;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

export function parseSemver(raw: unknown): [number, number, number] | undefined {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim().replace(/^[vV]/, "");
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(trimmed);
  if (!m) return;
  const nums: [number, number, number] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return nums.every((n) => Number.isSafeInteger(n)) ? nums : undefined;
}

export function normalizeVersion(raw: unknown): string | undefined {
  const parts = parseSemver(raw);
  return parts ? parts.join(".") : undefined;
}

export function isNewerVersion(latest: string, current: string): boolean {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

export function sanitizeReleaseUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.startsWith(RELEASES_WEB_PREFIX)) return;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.hostname !== "github.com" || u.username || u.password) return;
    if (!u.pathname.startsWith(`/${GITHUB_REPO}/`)) return;
    return u.toString();
  } catch {
    return;
  }
}

export function readCurrentVersion(
  manifestUrl: URL = new URL("../orca-plugin.json", import.meta.url),
): string {
  try {
    const raw = JSON.parse(readFileSync(manifestUrl, "utf8")) as Record<string, unknown>;
    return normalizeVersion(raw.version) ?? "";
  } catch {
    return "";
  }
}

export function updateCachePath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
) {
  return join(dirname(cachePath(platform, env, home)), "latest-release.json");
}

function validateUpdateCache(raw: unknown): UpdateCache | undefined {
  if (!isRecord(raw) || raw.schemaVersion !== 1) return;
  if (typeof raw.checkedAt !== "number" || !Number.isFinite(raw.checkedAt)) return;
  const latestVersion = normalizeVersion(raw.latestVersion);
  const releaseUrl = sanitizeReleaseUrl(raw.releaseUrl);
  return {
    schemaVersion: 1,
    checkedAt: raw.checkedAt,
    ...(typeof raw.etag === "string" && raw.etag ? { etag: raw.etag } : {}),
    ...(latestVersion ? { latestVersion } : {}),
    ...(releaseUrl ? { releaseUrl } : {}),
  };
}

export function loadUpdateCache(file = updateCachePath()): UpdateCache | undefined {
  try {
    return validateUpdateCache(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return;
  }
}

export function saveUpdateCache(cache: UpdateCache, file = updateCachePath()) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(cache), "utf8");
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

export type FetchReleaseResult =
  | { status: "updated"; cache: UpdateCache }
  | { status: "not-modified"; checkedAt: number; etag?: string };

export async function fetchLatestRelease(options?: {
  etag?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  now?: number;
  url?: string;
}): Promise<FetchReleaseResult> {
  const fetchFn = options?.fetchImpl ?? fetch;
  const now = options?.now ?? Date.now();
  const timeout = AbortSignal.timeout(10_000);
  const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "orca-agent-metrics",
  };
  if (options?.etag) headers["If-None-Match"] = options.etag;
  const res = await fetchFn(options?.url ?? RELEASES_API_URL, { headers, signal });
  if (res.status === 304) {
    return {
      status: "not-modified",
      checkedAt: now,
      etag: res.headers.get("etag") ?? options?.etag,
    };
  }
  if (!res.ok) throw Error(`GitHub HTTP ${res.status}`);
  const raw = (await res.json()) as unknown;
  if (!isRecord(raw) || raw.draft === true || raw.prerelease === true) {
    throw Error("GitHub invalid release");
  }
  const latestVersion = normalizeVersion(raw.tag_name);
  if (!latestVersion) throw Error("GitHub invalid tag");
  const releaseUrl = sanitizeReleaseUrl(raw.html_url);
  const etag = res.headers.get("etag") ?? undefined;
  return {
    status: "updated",
    cache: {
      schemaVersion: 1,
      checkedAt: now,
      ...(etag ? { etag } : {}),
      latestVersion,
      ...(releaseUrl ? { releaseUrl } : {}),
    },
  };
}

export function resolveUpdateInfo(params: {
  currentVersion: string;
  cache?: UpdateCache;
  installed?: InstalledPlugin;
  dismissedVersion?: string;
}): UpdateInfo {
  const { currentVersion, cache, installed, dismissedVersion } = params;
  const base: UpdateInfo = {
    currentVersion,
    ...(cache?.latestVersion ? { latestVersion: cache.latestVersion } : {}),
    ...(cache?.releaseUrl ? { releaseUrl: cache.releaseUrl } : {}),
    ...(installed ? { pluginKey: installed.pluginKey, isDev: installed.isDev } : {}),
    ...(cache?.checkedAt != null ? { checkedAt: cache.checkedAt } : {}),
    state: "idle",
  };
  if (installed?.isDev) return base;
  if (!cache?.latestVersion || !parseSemver(currentVersion)) return base;
  if (isNewerVersion(cache.latestVersion, currentVersion)) {
    if (dismissedVersion && normalizeVersion(dismissedVersion) === cache.latestVersion) {
      return { ...base, state: "idle" };
    }
    return { ...base, state: "available" };
  }
  return { ...base, state: "up-to-date" };
}

export function parsePluginListMatch(stdout: string): InstalledPlugin | undefined {
  try {
    const parsed = JSON.parse(stdout) as unknown;
    const plugins =
      isRecord(parsed) && isRecord(parsed.result) && Array.isArray(parsed.result.plugins)
        ? parsed.result.plugins
        : undefined;
    if (!plugins) return;
    const matches = plugins.filter(
      (p): p is Record<string, unknown> =>
        isRecord(p) && typeof p.pluginKey === "string" && p.pluginKey.endsWith(".agent-metrics"),
    );
    if (matches.length !== 1) return;
    const item = matches[0];
    const sourceKind =
      isRecord(item.source) && typeof item.source.kind === "string" ? item.source.kind : undefined;
    return {
      pluginKey: String(item.pluginKey),
      isDev: item.isDev === true,
      ...(sourceKind ? { sourceKind } : {}),
    };
  } catch {
    return;
  }
}

function isSafeApproveCommand(cmd: string, pluginKey: string): boolean {
  const m = /^orca(?:-ide)?\s+plugin\s+update\s+([\w.-]+)\s+--approve\s+([\w-]+)$/.exec(cmd.trim());
  return Boolean(m && m[1] === pluginKey);
}

function findApproveCommand(raw: unknown, pluginKey: string): string | undefined {
  if (typeof raw === "string") return isSafeApproveCommand(raw, pluginKey) ? raw.trim() : undefined;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const hit = findApproveCommand(item, pluginKey);
      if (hit) return hit;
    }
    return;
  }
  if (isRecord(raw)) {
    for (const v of Object.values(raw)) {
      const hit = findApproveCommand(v, pluginKey);
      if (hit) return hit;
    }
  }
}

export function parseUpdateCliResult(
  exitCode: number,
  stdout: string,
  stderr: string,
  pluginKey = DEFAULT_PLUGIN_KEY,
): { state: "updated" | "approval" | "error"; errorCode?: string; command?: string } {
  if (exitCode === 0) return { state: "updated" };
  const safeKey = /^[\w.-]+$/.test(pluginKey) ? pluginKey : DEFAULT_PLUGIN_KEY;
  const fallbackCmd = `orca-ide plugin update ${safeKey}`;
  let parsed: Record<string, unknown> | undefined;
  for (const text of [stdout, stderr]) {
    if (!text) continue;
    try {
      const candidate = JSON.parse(text) as unknown;
      if (isRecord(candidate)) {
        parsed = candidate;
        break;
      }
    } catch {
      // Ignore non-JSON CLI text.
    }
  }
  const errObj = parsed && isRecord(parsed.error) ? parsed.error : undefined;
  const rawCode =
    (typeof errObj?.code === "string" && errObj.code) ||
    (typeof parsed?.code === "string" && parsed.code) ||
    "";
  const errorCode = /^[a-z0-9_-]{1,48}$/i.test(rawCode) ? rawCode : undefined;
  if (exitCode === 3 || errorCode === "approval_required" || errorCode === "approval_stale") {
    const command = findApproveCommand(parsed, safeKey) ?? fallbackCmd;
    return { state: "approval", errorCode: errorCode ?? "approval_required", command };
  }
  return { state: "error", errorCode: errorCode ?? "update_failed", command: fallbackCmd };
}
