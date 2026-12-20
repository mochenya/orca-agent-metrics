# Orca Agent Metrics

## Project conventions

- Read [architecture](docs/architecture.md), [metric definitions](docs/metrics.md) and [UI guidelines](docs/design.md) before changing their respective behavior. Keep the docs in sync.
- Use Node.js 24 and pnpm 12. Run `pnpm install --frozen-lockfile` and `orca-ide plugin types . --json` to prepare a new checkout.
- Keep provider parsing in `src/adapters.ts`, tab resolution in `src/focus.ts`, pricing/cache in `src/pricing.ts`, and aggregation in `src/metrics.ts`. The worker handles polling, background price sync and host calls. The HTML panel receives numeric summaries, matched public `models.dev` catalog keys (`provider/modelId`), pricing status, and tool/MCP call counts grouped by local server and tool name only (never tool inputs, outputs, or transcripts).
- Treat provider logs and databases as private, read-only inputs. Use synthetic fixtures and screenshots. Never commit approval fingerprints, raw transcripts, personal paths or generated SDK files.
- Preserve the distinction between unknown and zero. Test deduplication, turn boundaries and missing counters when changing providers. Explain non-obvious protocol or timing decisions in comments.
- Run `pnpm fmt`, `pnpm check` and `orca-ide plugin check . --json` before submitting changes. Report any checks that could not run.

## Releases

- Use English Conventional Commits. Preview the commit message before committing. Obtain explicit approval for pushes, tags and releases.
- Keep the manifest ID `agent-metrics` distinct from the repository name `orca-agent-metrics`. Test development loading with `local.agent-metrics` and GitHub installation with `mochenya.agent-metrics`.
- Match the package and manifest versions to the release tag without its leading `v`. Verify the tag points to the reviewed commit.
