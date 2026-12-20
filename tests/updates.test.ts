import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fetchLatestRelease,
  isNewerVersion,
  loadUpdateCache,
  normalizeVersion,
  parsePluginListMatch,
  parseReleaseTagFromLocation,
  parseUpdateCliResult,
  readCurrentVersion,
  resolveUpdateInfo,
  sanitizeReleaseUrl,
  saveUpdateCache,
  updateCachePath,
} from "../src/updates.ts";

test("parse and compare strict SemVer versions", () => {
  assert.equal(normalizeVersion("v0.3.1"), "0.3.1");
  assert.equal(normalizeVersion(" V1.2.10 "), "1.2.10");
  assert.equal(normalizeVersion("0.4.0-beta.1"), undefined);
  assert.equal(normalizeVersion("latest"), undefined);
  assert.equal(isNewerVersion("0.10.0", "0.9.9"), true);
  assert.equal(isNewerVersion("1.0.0", "0.99.99"), true);
  assert.equal(isNewerVersion("0.3.1", "0.3.1"), false);
  assert.equal(isNewerVersion("0.3.0", "0.3.1"), false);
  assert.equal(isNewerVersion("invalid", "0.3.1"), false);
});

test("sanitizeReleaseUrl only accepts HTTPS URLs under the plugin repository", () => {
  assert.equal(
    sanitizeReleaseUrl("https://github.com/mochenya/orca-agent-metrics/releases/tag/v0.4.0"),
    "https://github.com/mochenya/orca-agent-metrics/releases/tag/v0.4.0",
  );
  assert.equal(
    sanitizeReleaseUrl("https://evil.example/mochenya/orca-agent-metrics/releases/tag/v0.4.0"),
    undefined,
  );
  assert.equal(sanitizeReleaseUrl("https://github.com/other/repo/releases/tag/v0.4.0"), undefined);
  assert.equal(sanitizeReleaseUrl("javascript:alert(1)"), undefined);
});

test("updateCachePath shares the platform cache directory and persists atomically", (t) => {
  assert.equal(
    updateCachePath("linux", { XDG_CACHE_HOME: "/xdg" }, "/home/u"),
    "/xdg/orca-agent-metrics/latest-release.json",
  );
  assert.equal(
    updateCachePath("darwin", {}, "/Users/u"),
    "/Users/u/Library/Caches/orca-agent-metrics/latest-release.json",
  );
  assert.equal(
    updateCachePath("win32", { LOCALAPPDATA: "C:\\Local" }, "C:\\Users\\u"),
    join("C:\\Local", "orca-agent-metrics", "latest-release.json"),
  );
  const dir = mkdtempSync(join(tmpdir(), "updates-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "latest-release.json");
  const cache = {
    schemaVersion: 1 as const,
    checkedAt: 12345,
    latestVersion: "0.4.0",
    releaseUrl: "https://github.com/mochenya/orca-agent-metrics/releases/tag/v0.4.0",
  };
  saveUpdateCache(cache, file);
  assert.deepEqual(loadUpdateCache(file), cache);
  assert.equal(readCurrentVersion(), normalizeVersion(readCurrentVersion()));
});

test("parseReleaseTagFromLocation validates redirect targets", () => {
  assert.deepEqual(
    parseReleaseTagFromLocation(
      "https://github.com/mochenya/orca-agent-metrics/releases/tag/v0.4.1",
    ),
    {
      latestVersion: "0.4.1",
      releaseUrl: "https://github.com/mochenya/orca-agent-metrics/releases/tag/v0.4.1",
    },
  );
  assert.deepEqual(
    parseReleaseTagFromLocation("/mochenya/orca-agent-metrics/releases/tag/v0.5.0"),
    {
      latestVersion: "0.5.0",
      releaseUrl: "https://github.com/mochenya/orca-agent-metrics/releases/tag/v0.5.0",
    },
  );
  assert.equal(
    parseReleaseTagFromLocation("https://github.com/mochenya/orca-agent-metrics/releases"),
    undefined,
  );
  assert.equal(
    parseReleaseTagFromLocation("https://github.com/other/repo/releases/tag/v0.5.0"),
    undefined,
  );
  assert.equal(
    parseReleaseTagFromLocation(
      "https://github.com/mochenya/orca-agent-metrics/releases/tag/v0.5.0-rc.1",
    ),
    undefined,
  );
});

test("fetchLatestRelease reads HEAD redirect Location without api.github.com", async () => {
  let seenMethod: string | undefined;
  let seenRedirect: RequestRedirect | undefined;
  const okRes = await fetchLatestRelease({
    now: 2000,
    fetchImpl: async (_url, init) => {
      seenMethod = init?.method;
      seenRedirect = init?.redirect;
      return new Response(null, {
        status: 302,
        headers: {
          location: "https://github.com/mochenya/orca-agent-metrics/releases/tag/v0.4.1",
        },
      });
    },
  });
  assert.equal(seenMethod, "HEAD");
  assert.equal(seenRedirect, "manual");
  assert.deepEqual(okRes, {
    status: "updated",
    cache: {
      schemaVersion: 1,
      checkedAt: 2000,
      latestVersion: "0.4.1",
      releaseUrl: "https://github.com/mochenya/orca-agent-metrics/releases/tag/v0.4.1",
    },
  });

  await assert.rejects(() =>
    fetchLatestRelease({
      fetchImpl: async () => new Response(null, { status: 403 }),
    }),
  );
  await assert.rejects(() =>
    fetchLatestRelease({
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://github.com/mochenya/orca-agent-metrics/releases" },
        }),
    }),
  );
});

test("resolveUpdateInfo hides dev builds and dismissed versions", () => {
  const cache = {
    schemaVersion: 1 as const,
    checkedAt: 1000,
    latestVersion: "0.4.0",
    releaseUrl: "https://github.com/mochenya/orca-agent-metrics/releases/tag/v0.4.0",
  };
  assert.equal(
    resolveUpdateInfo({
      currentVersion: "0.3.1",
      cache,
      installed: { pluginKey: "mochenya.agent-metrics", isDev: false },
    }).state,
    "available",
  );
  assert.equal(
    resolveUpdateInfo({
      currentVersion: "0.3.1",
      cache,
      installed: { pluginKey: "local.agent-metrics", isDev: true },
    }).state,
    "idle",
  );
  assert.equal(
    resolveUpdateInfo({
      currentVersion: "0.3.1",
      cache,
      dismissedVersion: "v0.4.0",
    }).state,
    "idle",
  );
  assert.equal(
    resolveUpdateInfo({
      currentVersion: "0.3.1",
      cache: { ...cache, latestVersion: "0.5.0" },
      dismissedVersion: "0.4.0",
    }).state,
    "available",
  );
  assert.equal(
    resolveUpdateInfo({
      currentVersion: "0.4.0",
      cache,
    }).state,
    "up-to-date",
  );
});

test("parsePluginListMatch and parseUpdateCliResult handle unique matches and exit codes", () => {
  const match = parsePluginListMatch(
    JSON.stringify({
      ok: true,
      result: {
        plugins: [
          { pluginKey: "other.plugin", isDev: false },
          { pluginKey: "mochenya.agent-metrics", isDev: false, source: { kind: "git" } },
        ],
      },
    }),
  );
  assert.deepEqual(match, {
    pluginKey: "mochenya.agent-metrics",
    isDev: false,
    sourceKind: "git",
  });
  assert.equal(
    parsePluginListMatch(
      JSON.stringify({
        ok: true,
        result: {
          plugins: [
            { pluginKey: "local.agent-metrics", isDev: true },
            { pluginKey: "mochenya.agent-metrics", isDev: false },
          ],
        },
      }),
    ),
    undefined,
  );

  assert.deepEqual(parseUpdateCliResult(0, "{}", "", "mochenya.agent-metrics"), {
    state: "updated",
  });
  assert.deepEqual(
    parseUpdateCliResult(
      3,
      JSON.stringify({
        error: {
          code: "approval_required",
          command: "orca-ide plugin update mochenya.agent-metrics --approve ap1-synthetic123",
        },
      }),
      "",
      "mochenya.agent-metrics",
    ),
    {
      state: "approval",
      errorCode: "approval_required",
      command: "orca-ide plugin update mochenya.agent-metrics --approve ap1-synthetic123",
    },
  );
  // Reject injected or mismatched commands and fall back to the safe base command.
  assert.deepEqual(
    parseUpdateCliResult(
      3,
      JSON.stringify({
        error: {
          code: "approval_stale",
          command: "orca-ide plugin update other.plugin --approve ap1-bad && rm -rf /",
        },
      }),
      "",
      "mochenya.agent-metrics",
    ),
    {
      state: "approval",
      errorCode: "approval_stale",
      command: "orca-ide plugin update mochenya.agent-metrics",
    },
  );
  assert.deepEqual(
    parseUpdateCliResult(
      1,
      JSON.stringify({ error: { code: "git_auth_failed" } }),
      "",
      "mochenya.agent-metrics",
    ),
    {
      state: "error",
      errorCode: "git_auth_failed",
      command: "orca-ide plugin update mochenya.agent-metrics",
    },
  );
});
