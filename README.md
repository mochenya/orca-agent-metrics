<div align="center">

<h1>Orca Agent Metrics</h1>

<p>Live status bar metrics &amp; detail panel for Orca Native Chat:<br/>track per-turn tokens, cache hits, TTFT/TPS, context window, cost &amp; tool calls.</p>

<p>
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://github.com/mochenya/orca-agent-metrics/releases/latest"><img src="https://img.shields.io/badge/version-v0.5.0-0f8a78?style=flat-square" alt="Version v0.5.0" /></a>
  <img src="https://img.shields.io/badge/Orca-1.4.315%2B-5657A5?style=flat-square" alt="Orca 1.4.315+" />
  <img src="https://img.shields.io/badge/Linux-181F33?style=flat-square&amp;logo=linux&amp;logoColor=white" alt="Linux" />
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&amp;logo=typescript&amp;logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/pnpm-12-20283C?style=flat-square&amp;logo=pnpm" alt="pnpm 12" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-4256D0?style=flat-square" alt="MIT License" /></a>
</p>

<p>
  <a href="#quickstart">Quick start</a> ·
  <a href="#highlights">Highlights</a> ·
  <a href="#support">Client support</a> ·
  <a href="#development">Development</a> ·
  <a href="docs/metrics.md">Metrics reference</a>
</p>

</div>

![Orca Agent Metrics overview showing the live status bar summary and English detail panel rendered with synthetic data](docs/assets/overview.png)

<a id="highlights"></a>

## Highlights

| Feature                        | What you get                                                                                                                                                                                    |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Per-turn deltas**            | Status bar shows `↓128k(+3.22k)` — cumulative session uncached input plus the current turn increment. Updates follow the active chat tab.                                                       |
| **Context window**             | Dedicated single-request occupancy bar separated from cumulative tokens, clearly labeled **Report** vs. **Est.**, with amber (≥ 75%) and red (≥ 90%) thresholds.                                |
| **Estimated cost**             | Collapsible breakdown backed by an ETag-cached `models.dev` catalog. Supports long-context tiered pricing (`base → tier`), manual refresh, free `$0.00` tags, and strict `—` for unknown rates. |
| **Tool & MCP calls**           | Deduplicated built-in vs. MCP breakdown with a stacked bar, total-count legend, right-aligned call counts, and subtle danger badges with failure rates. Expands OpenCode `execute` sub-calls.   |
| **Cache hit & latency**        | 3-segment (read / input / write) or 2-segment (read / input when writes are absent) hit bar, TTFT & TPS sparklines, and the latest 24 responses with drill-down rows and cache-miss tags.       |
| **Customizable & theme-aware** | Switch between `↓ Icons`, `中文`, and `English`, toggle status bar groups, and optionally append tool/MCP counts to `Hit`. Adapts cleanly to light and dark themes.                             |

![Dark theme detail views showing tiered pricing with an amber context warning on the left, and tool failures with a price sync alert on the right](docs/assets/dark-details.png)

<a id="quickstart"></a>

## Quick start

Built for **Linux · Orca Native Chat** (verified on Orca 1.4.315). With plugins enabled in Orca, install directly from GitHub:

```sh
orca-ide plugin install mochenya/orca-agent-metrics
```

On first install, Orca returns `approval_required`. Verify the source (`mochenya/orca-agent-metrics`) and requested grants, then run the full command with the `--approve` fingerprint returned by Orca. Open any chat with activity and click a status bar item to open **Agent Metrics**.

> [!IMPORTANT]
> The plugin runs as a `trusted-worker` with your user account's file access. It only reads local session databases and logs — it never uploads transcripts or stores conversation copies. The only outbound requests are anonymous ETag-revalidated `GET https://models.dev/api.json` (for public token pricing) and, for release installs, a silent 24h `HEAD https://github.com/mochenya/orca-agent-metrics/releases/latest` redirect check (to surface an optional update banner only when a new version is available).

<details>
<summary>Pin a version, open the panel, update, or uninstall</summary>

Install commands use the GitHub repository slug; management commands use the plugin ID `mochenya.agent-metrics`.

```sh
# Install a specific release
orca-ide plugin install mochenya/orca-agent-metrics@v0.5.0

# Open the right-hand panel
orca-ide plugin open mochenya.agent-metrics --panel metrics

# Update
orca-ide plugin update mochenya.agent-metrics

# Uninstall
orca-ide plugin uninstall mochenya.agent-metrics
```

</details>

<a id="support"></a>

## Client support

| Client          | Input / Output |     Cache R / W     |   Reasoning   |     TTFT     | TPS |      Context      |     MCP detection      |
| --------------- | :------------: | :-----------------: | :-----------: | :----------: | :-: | :---------------: | :--------------------: |
| **Codex**       |       ✓        |        ✓ / ✓        |       ✓       | End of turn  |  —  |      Report       |       Structured       |
| **Pi**          |       ✓        |        ✓ / ✓        | When reported |      —       |  —  | Report / Estimate | `mcp__` + nested calls |
| **OpenCode**    |       ✓        |        ✓ / ✓        |       ✓       | Per response |  ✓  |     Estimate      |    `execute` expand    |
| **Antigravity** |       ✓        | ✓ / — (excl. write) |       —       |      —       |  —  |     Estimate      |     `mcp_` prefix      |

- While running, the worker polls roughly every **500 ms** (1.5 s when idle) using incremental byte/timestamp cursors.
- Pi uses the local Native Chat session file. Response duration is shown when available. Reasoning is already included in output. Session and turn totals include auxiliary usage such as cache warming. Only assistant responses appear in history.
- Missing counters always display `—` rather than `0`. When only cache writes are missing (Antigravity), Hit falls back to `read ÷ (input + read)` and is labeled **Excl. writes**.
- Cost estimates exclude time-of-day pricing (e.g., DeepSeek peak multipliers), batch discounts, and subscription plans.
- Metrics depend on Orca and provider storage formats; upgrades, truncated history, or remote sessions may affect coverage. See [docs/metrics.md](docs/metrics.md) for exact formulas and data sources.

<a id="development"></a>

## Development

Requires **Node.js 24** and **pnpm 12**. Generate SDK types for your local Orca build on first checkout:

```sh
git clone https://github.com/mochenya/orca-agent-metrics.git
cd orca-agent-metrics
pnpm install --frozen-lockfile
orca-ide plugin types . --json
pnpm check
orca-ide plugin check . --json
orca-ide plugin dev load . --json
```

Development loading uses `local.agent-metrics`. Avoid running the GitHub release and dev copy simultaneously. When finished, run `orca-ide plugin dev unload . --json`.

To regenerate the README preview images from synthetic data and the live `src/panel.html` UI (requires Chrome/Chromium, or set `CHROME_BIN`):

```sh
node scripts/render-screenshots.mjs
```

`pnpm check` runs Oxfmt, Oxlint, TypeScript, and unit tests. When reporting issues, include versions and repro steps — never share raw transcripts, local databases, or approval fingerprints.

---

<p align="center">
  <a href="docs/architecture.md">Architecture</a> ·
  <a href="docs/metrics.md">Metrics reference</a> ·
  <a href="docs/design.md">Design guidelines</a> ·
  <a href="https://github.com/mochenya/orca-agent-metrics/issues">Issues</a> ·
  <a href="LICENSE">MIT License</a>
</p>
