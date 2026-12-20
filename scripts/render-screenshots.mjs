#!/usr/bin/env node
// Regenerates README preview screenshots using synthetic data and the live src/panel.html UI.
// Usage: node scripts/render-screenshots.mjs
// Optional: CHROME_BIN=/path/to/chrome node scripts/render-screenshots.mjs

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { snapshot } from "../src/metrics.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "docs", "assets");
const manifest = JSON.parse(readFileSync(join(root, "orca-plugin.json"), "utf8"));
const version = `v${manifest.version}`;

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    "google-chrome-stable",
    "google-chrome",
    "chromium",
    "chromium-browser",
  ].filter(Boolean);
  for (const bin of candidates) {
    try {
      execFileSync(bin, ["--version"], { stdio: "ignore" });
      return bin;
    } catch {
      // Try next candidate.
    }
  }
  throw new Error(
    "Chrome/Chromium executable not found. Set CHROME_BIN=/path/to/chrome and retry.",
  );
}

const escAttr = (s) => s.replaceAll("&", "&amp;").replaceAll('"', "&quot;");

// Render standalone panel.html inside an iframe without requiring Orca host globals.
const panelBase = readFileSync(join(root, "src", "panel.html"), "utf8").split(
  '    orca.on("theme"',
)[0];
const makePanelSrc = (payload, beforeJs, afterJs, colorScheme) =>
  panelBase +
  `${beforeJs}render(${JSON.stringify(payload)});${afterJs}</script>` +
  `<style>:root{color-scheme:${colorScheme}}body{overflow:hidden;padding:12px 15px 12px}</style>`;

const t0 = Date.UTC(2026, 11, 20, 14, 10);

const catalog = {
  schemaVersion: 1,
  fetchedAt: t0 - 120000,
  providers: {
    anthropic: {
      "claude-sonnet-4": {
        input: 3.0,
        output: 15.0,
        cacheRead: 0.3,
        cacheWrite: 3.75,
        tiers: [
          {
            minPromptExclusive: 200000,
            input: 6.0,
            output: 22.5,
            cacheRead: 0.6,
            cacheWrite: 7.5,
          },
        ],
      },
    },
  },
};

const ovHistory = [62, 74, 58, 69, 81, 72, 76].map((speed, i) => ({
  at: t0 + i * 60000,
  speed,
  ttft: [1310, 980, 1420, 1510, 1190, 920, 1080][i],
  duration: [4800, 5100, 4400, 5300, 4600, 5000, 5120][i],
  input: 390 + i * 35,
  read: 10100 + i * 80,
  output: speed * 3,
  reason: 75,
  write: i === 2 ? 200 : 0,
  modelProvider: "anthropic",
  modelId: "claude-sonnet-4",
}));

const ovTools = {
  turn: {
    total: 18,
    builtin: 14,
    mcp: 4,
    failed: 1,
    mcpFailed: 0,
    executeWrapped: 0,
    mcpHeuristic: false,
    servers: [
      {
        server: "context7",
        count: 4,
        failed: 0,
        tools: [
          { name: "query-docs", count: 3 },
          { name: "resolve-library-id", count: 1 },
        ],
      },
    ],
    builtins: [
      { name: "read_file", count: 7, failed: 1 },
      { name: "edit_file", count: 5, failed: 0 },
      { name: "bash", count: 2, failed: 0 },
    ],
  },
  session: {
    total: 146,
    builtin: 124,
    mcp: 22,
    failed: 4,
    mcpFailed: 1,
    executeWrapped: 0,
    mcpHeuristic: false,
    servers: [
      {
        server: "chrome-devtools",
        count: 13,
        failed: 1,
        tools: [
          { name: "take_screenshot", count: 6 },
          { name: "evaluate_script", count: 4 },
          { name: "click", count: 3 },
        ],
      },
      {
        server: "context7",
        count: 9,
        failed: 0,
        tools: [
          { name: "query-docs", count: 6 },
          { name: "resolve-library-id", count: 3 },
        ],
      },
    ],
    builtins: [
      { name: "execute", count: 48, failed: 0 },
      { name: "edit_file", count: 39, failed: 1 },
      { name: "read_file", count: 26, failed: 2 },
      { name: "search", count: 11, failed: 0 },
    ],
  },
};

const ovData = snapshot(
  "opencode",
  [
    { startedAt: t0 - 1200000, completedAt: t0 - 100000, state: "completed" },
    { startedAt: t0, completedAt: t0 + 365100, state: "completed" },
  ],
  [
    {
      at: t0 - 500000,
      input: 124800,
      output: 10900,
      reason: 2200,
      read: 780000,
      write: 3200,
      modelProvider: "anthropic",
      modelId: "claude-sonnet-4",
    },
    ...ovHistory,
  ],
  t0 + 365100,
  undefined,
  { used: 81400, window: 200000, percentage: 40.7, kind: "estimate" },
  catalog,
  { state: "ok", fetchedAt: t0 - 120000 },
  ovTools,
);

const ovPanelSrc = makePanelSrc(
  { lang: "en", hidden: [], toolsInHit: true, data: ovData },
  "",
  'main.querySelector("details.tools-card").open=true;',
  "light",
);

const overviewHtml = `<!doctype html><meta charset="utf-8"><style>
  * { box-sizing: border-box; }
  body {
    width: 1040px; height: 944px; margin: 0; position: relative; overflow: hidden;
    background:
      radial-gradient(ellipse 720px 580px at 82% 88%, rgba(66, 86, 208, 0.36), transparent 68%),
      radial-gradient(ellipse 560px 440px at 14% 12%, rgba(79, 209, 184, 0.14), transparent 62%),
      linear-gradient(135deg, #0d1323 0%, #141c33 52%, #192442 100%);
    color: #eef2ff;
    font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
  }
  .grid {
    position: absolute; inset: 0;
    background-image:
      linear-gradient(rgba(255,255,255,0.025) 1px, transparent 1px),
      linear-gradient(90deg, rgba(255,255,255,0.025) 1px, transparent 1px);
    background-size: 36px 36px;
    mask-image: radial-gradient(ellipse 80% 80% at 50% 45%, #000 35%, transparent 100%);
  }
  aside {
    position: absolute; left: 56px; top: 206px; width: 492px; z-index: 2;
  }
  .eyebrow {
    display: flex; align-items: center; gap: 13px; margin-bottom: 24px;
  }
  .logo {
    width: 46px; height: 46px; border-radius: 13px;
    background: linear-gradient(145deg, #7be6d3, #4fd1b8);
    display: grid; place-items: center;
    box-shadow: 0 8px 24px rgba(79, 209, 184, 0.28);
  }
  .eyebrow b {
    font-size: 13px; letter-spacing: 2.2px; color: #7be6d3; font-weight: 700;
  }
  .eyebrow span {
    display: inline-block; padding: 2px 9px; border-radius: 99px;
    font-size: 11px; font-weight: 600; color: #c7d2fe;
    background: rgba(149, 167, 255, 0.14); border: 1px solid rgba(149, 167, 255, 0.25);
  }
  h1 {
    font-size: 56px; letter-spacing: -2.2px; line-height: 1.05; margin: 0 0 16px;
    background: linear-gradient(180deg, #ffffff 0%, #dbe4ff 100%);
    -webkit-background-clip: text; color: transparent;
  }
  .sub {
    font-size: 18px; color: #a7b4d4; margin: 0 0 40px; line-height: 1.5;
  }
  .sub em { color: #dce4fb; font-style: normal; font-weight: 500; }
  .bar-card {
    border: 1px solid rgba(255,255,255,0.12);
    background: rgba(13, 19, 35, 0.56);
    border-radius: 14px; padding: 18px 22px 16px;
    box-shadow: 0 16px 36px rgba(4, 8, 20, 0.35);
    font-variant-numeric: tabular-nums;
  }
  .bar-card small {
    display: flex; justify-content: space-between; align-items: center;
    font-size: 11.5px; color: #8fa0c7; margin-bottom: 12px; letter-spacing: 0.2px;
  }
  .bar-card small i {
    font-style: normal; color: #7be6d3; font-weight: 600;
  }
  .bar-line {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 13.5px; line-height: 1.95; color: #e2e8f7; white-space: nowrap;
  }
  .bar-line .teal { color: #4fd1b8; font-weight: 600; }
  .bar-line .accent { color: #95a7ff; font-weight: 600; }
  .bar-line .sep { color: rgba(255,255,255,0.22); margin: 0 6px; }
  .bar-card hr {
    border: 0; border-top: 1px solid rgba(255,255,255,0.09); margin: 11px 0;
  }
  .chips {
    display: grid; grid-template-columns: max-content max-content;
    gap: 9px 10px; margin-top: 28px;
  }
  .chip {
    justify-self: start;
    padding: 6px 13px; border-radius: 99px; font-size: 12.5px; color: #c7d2ea;
    border: 1px solid rgba(255,255,255,0.14); background: rgba(255,255,255,0.05);
  }
  .chip strong { color: #7be6d3; font-weight: 600; }
  .frame-wrap {
    position: absolute; right: 48px; top: 28px; width: 396px; height: 888px;
    border-radius: 18px; overflow: hidden; z-index: 2;
    background: #ffffff;
    box-shadow:
      0 28px 60px rgba(4, 8, 22, 0.58),
      0 0 0 1px rgba(255,255,255,0.18);
  }
  iframe { width: 100%; height: 100%; border: 0; display: block; }
  .note {
    position: absolute; left: 56px; bottom: 32px; font-size: 11.5px; color: #7181a8; z-index: 2;
  }
</style>
<div class="grid"></div>
<aside>
  <div class="eyebrow">
    <div class="logo">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#0f1b31" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
        <path d="M2 12h4l2.5-6.5L12 18.5l2.5-6.5 1.8 1.8H22"/>
      </svg>
    </div>
    <b>ORCA PLUGIN</b>
    <span>${version}</span>
  </div>
  <h1>Agent Metrics</h1>
  <p class="sub">Live tokens, cache hits, cost &amp; tool calls for<br><em>Codex · OpenCode · Antigravity</em></p>
  <div class="bar-card">
    <small><span>Status bar · session total (+turn delta)</span><i>● Live</i></small>
    <div class="bar-line">↓128k(+3.22k)  ↑12.4k(+1.44k)  ◇2.73k(+525)</div>
    <div class="bar-line">R853k(+72.8k)  W3.2k(+0) <span class="sep">·</span> <span class="teal">Hit 95.2% ×7</span></div>
    <hr>
    <div class="bar-line"><span class="teal">TTFT 1.31s  76.0 t/s</span> <span class="sep">·</span> <span class="accent">24m25s(+6m05s)</span></div>
  </div>
  <div class="chips">
    <span class="chip">Context window</span>
    <span class="chip">Est. cost · <strong>models.dev</strong></span>
    <span class="chip">Tool &amp; MCP calls</span>
    <span class="chip">Local read-only</span>
  </div>
</aside>
<div class="frame-wrap">
  <iframe srcdoc="${escAttr(ovPanelSrc)}"></iframe>
</div>
<div class="note">Rendered with synthetic sample data · Zero transcripts or private paths</div>
`;

// ----- 2. Dark Details Showcase -----
const dt0 = Date.UTC(2026, 11, 20, 15, 2);
const darkHistory = [
  {
    at: dt0 + 60000,
    speed: 71.5,
    ttft: 1240,
    duration: 5180,
    input: 8200,
    read: 142000,
    write: 0,
    output: 860,
    reason: 190,
    modelProvider: "anthropic",
    modelId: "claude-sonnet-4",
  },
  {
    at: dt0 + 120000,
    speed: 69.8,
    ttft: 1380,
    duration: 5410,
    input: 16800,
    read: 0,
    write: 4800,
    output: 940,
    reason: 210,
    modelProvider: "anthropic",
    modelId: "claude-sonnet-4",
  },
  {
    at: dt0 + 180000,
    speed: 74.2,
    ttft: 1120,
    duration: 4920,
    input: 18420,
    read: 268400,
    write: 1200,
    output: 1180,
    reason: 340,
    modelProvider: "anthropic",
    modelId: "claude-sonnet-4",
  },
];

const darkData = snapshot(
  "opencode",
  [
    { startedAt: dt0 - 900000, completedAt: dt0 - 60000, state: "completed" },
    { startedAt: dt0, state: "running" },
  ],
  darkHistory,
  dt0 + 215000,
  undefined,
  { used: 164200, window: 200000, percentage: 82.1, kind: "report" },
  catalog,
  { state: "ok", fetchedAt: dt0 - 300000 },
  ovTools,
);

const darkCostSrc = makePanelSrc(
  { lang: "en", hidden: [], toolsInHit: false, data: darkData },
  "scope=1;",
  'main.querySelector("details.cost-card").open=true;',
  "dark",
);

const darkToolData = snapshot(
  "antigravity",
  [
    { startedAt: dt0 - 1500000, completedAt: dt0 - 90000, state: "completed" },
    { startedAt: dt0, state: "running" },
  ],
  [
    { at: dt0 - 300000, input: 16679, output: 404, read: 0, modelId: "gemini-3-pro" },
    { at: dt0 + 1000, input: 33384, output: 5506, read: 147856, modelId: "gemini-3-pro" },
  ],
  dt0 + 46700,
  undefined,
  { used: 970200, window: 1050000, percentage: 92.4, kind: "estimate" },
  undefined,
  { state: "error", fetchedAt: dt0 - 1800000 },
  {
    turn: ovTools.turn,
    session: {
      total: 302,
      builtin: 280,
      mcp: 22,
      failed: 5,
      mcpFailed: 1,
      executeWrapped: 0,
      mcpHeuristic: true,
      servers: [
        {
          server: "chrome-devtools",
          count: 14,
          failed: 1,
          tools: [
            { name: "take_screenshot", count: 6 },
            { name: "evaluate_script", count: 5 },
            { name: "click", count: 3 },
          ],
        },
        {
          server: "context7",
          count: 8,
          failed: 0,
          tools: [
            { name: "query-docs", count: 5 },
            { name: "resolve-library-id", count: 3 },
          ],
        },
      ],
      builtins: [
        { name: "execute", count: 101, failed: 0 },
        { name: "edit_file", count: 92, failed: 1 },
        { name: "read_file", count: 73, failed: 3 },
        { name: "update_steps", count: 19, failed: 0 },
      ],
    },
  },
);

const darkToolsSrc = makePanelSrc(
  { lang: "en", hidden: [], toolsInHit: false, data: darkToolData },
  "scope=2;",
  'main.querySelector("details.cost-card").open=true;main.querySelector("details.tools-card").open=true;',
  "dark",
);

const darkDetailsHtml = `<!doctype html><meta charset="utf-8"><style>
  * { box-sizing: border-box; }
  body {
    width: 960px; height: 814px; margin: 0; padding: 28px 56px 32px;
    background:
      radial-gradient(ellipse 640px 440px at 22% 10%, rgba(181, 117, 32, 0.14), transparent 65%),
      radial-gradient(ellipse 640px 440px at 82% 88%, rgba(197, 57, 57, 0.14), transparent 65%),
      linear-gradient(145deg, #0d111a 0%, #141926 100%);
    font-family: system-ui, -apple-system, sans-serif; color: #dbe2f4;
    display: flex; flex-direction: column; overflow: hidden;
  }
  .cols { display: flex; gap: 36px; justify-content: center; flex: 1; min-height: 0; }
  .col { display: flex; flex-direction: column; gap: 10px; width: 396px; min-height: 0; }
  .cap {
    display: flex; align-items: center; justify-content: space-between;
    font-size: 12px; color: #9aa7c5; padding: 0 2px;
  }
  .cap strong { color: #eef2ff; font-weight: 600; }
  .cap span.pill {
    padding: 2px 8px; border-radius: 99px; font-size: 10.5px; font-weight: 600;
  }
  .pill-gold { background: rgba(240, 181, 94, 0.16); color: #f0b55e; }
  .pill-red { background: rgba(242, 116, 116, 0.16); color: #f27474; }
  .frame {
    flex: 1; min-height: 0; border-radius: 16px; overflow: hidden;
    background: #222530;
    box-shadow: 0 22px 48px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(255,255,255,0.1);
  }
  iframe { width: 100%; height: 100%; border: 0; display: block; }
</style>
<div class="cols">
  <div class="col">
    <div class="cap"><strong>Tiered pricing &amp; context warning</strong><span class="pill pill-gold">Dark · &gt;200k</span></div>
    <div class="frame"><iframe srcdoc="${escAttr(darkCostSrc)}"></iframe></div>
  </div>
  <div class="col">
    <div class="cap"><strong>Tool failures &amp; sync alert</strong><span class="pill pill-red">Dark · 92.4%</span></div>
    <div class="frame"><iframe srcdoc="${escAttr(darkToolsSrc)}"></iframe></div>
  </div>
</div>
`;

const chrome = findChrome();
const workDir = mkdtempSync(join(tmpdir(), "orca-agent-metrics-shots-"));
const profileDir = join(workDir, "chrome-profile");

try {
  mkdirSync(outDir, { recursive: true });
  const ovHtmlPath = join(workDir, "overview.html");
  const ddHtmlPath = join(workDir, "dark-details.html");
  writeFileSync(ovHtmlPath, overviewHtml);
  writeFileSync(ddHtmlPath, darkDetailsHtml);

  const shot = (htmlPath, pngPath, size) => {
    execFileSync(
      chrome,
      [
        "--headless",
        "--disable-gpu",
        "--no-first-run",
        "--disable-background-networking",
        `--user-data-dir=${profileDir}`,
        `--window-size=${size}`,
        "--force-device-scale-factor=2",
        `--screenshot=${pngPath}`,
        `file://${htmlPath}`,
      ],
      { stdio: "inherit" },
    );
  };

  shot(ovHtmlPath, join(outDir, "overview.png"), "1040,944");
  shot(ddHtmlPath, join(outDir, "dark-details.png"), "960,814");
  console.log("Generated docs/assets/overview.png and docs/assets/dark-details.png");
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
