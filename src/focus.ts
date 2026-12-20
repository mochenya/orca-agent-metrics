import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ContextUsage, Turn } from "./metrics.ts";

export const root = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "orca");
const finiteNonNegative = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

export function parseContextUsage(raw: unknown): ContextUsage | undefined {
  if (!raw || typeof raw !== "object") return;
  const obj = raw as Record<string, unknown>;
  const usedObj =
    obj.used && typeof obj.used === "object" ? (obj.used as Record<string, unknown>) : undefined;
  const winObj =
    obj.window && typeof obj.window === "object"
      ? (obj.window as Record<string, unknown>)
      : undefined;
  if (!usedObj) return;
  const kind = usedObj.kind;
  let used: number | undefined;
  let window: number | undefined;
  let percentage: number | undefined;
  if (kind === "report") {
    used = finiteNonNegative(usedObj.usedTokens);
    window = finiteNonNegative(usedObj.windowTokens) ?? finiteNonNegative(winObj?.tokens);
    percentage = finiteNonNegative(usedObj.percentage);
  } else if (kind === "estimate") {
    const usage =
      usedObj.usage && typeof usedObj.usage === "object"
        ? (usedObj.usage as Record<string, unknown>)
        : undefined;
    const inputTokens = finiteNonNegative(usage?.inputTokens);
    if (inputTokens != null) {
      // Orca stores estimated prompt + prior output in inputTokens and leaves cache fields 0 or absent.
      used =
        inputTokens +
        (finiteNonNegative(usage?.cacheReadInputTokens) ?? 0) +
        (finiteNonNegative(usage?.cacheCreationInputTokens) ?? 0);
    }
    window = finiteNonNegative(winObj?.tokens);
  } else {
    return;
  }
  if (used == null && window == null) return;
  if (percentage == null && used != null && window != null && window > 0)
    percentage = (used / window) * 100;
  return { used, window, percentage, kind };
}
export function query<T>(file: string, fn: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
// Use the selected group, not the last writer: several agents may run concurrently.
export function activeTab(db: DatabaseSync) {
  const get = db.prepare(
    "SELECT payload FROM profile_state_document_parts WHERE domain='workspaceSession' AND part_key=?",
  );
  const part = (...keys: string[]) =>
    JSON.parse(String(get.get(JSON.stringify(keys))?.payload ?? "null"));
  const workspace = part("activeWorktreeId");
  if (!workspace) return;
  const id = part("activeGroupIdByWorktree", workspace);
  return part("tabGroups", workspace)?.find((g: { id: string }) => g.id === id)?.activeTabId as
    | string
    | undefined;
}
export function focus() {
  const id = JSON.parse(
    readFileSync(join(root, "orca-profile-index.json"), "utf8"),
  ).activeProfileId;
  if (!/^[\w-]+$/.test(id)) return;
  const tab = query(join(root, "profiles", id, "profile-state.db"), activeTab);
  if (!tab) return;
  return query(join(root, "agent-session-domain.db"), (db) => {
    const row = db
      .prepare(
        "SELECT r.session_id,record_json FROM agent_session_tabs t JOIN agent_session_records r USING(session_id) WHERE tab_id=?",
      )
      .get(tab);
    if (!row) return;
    const record = JSON.parse(String(row.record_json));
    const link = record.providerHandleChain.at(-1);
    const native: string = link?.handle.threadId ?? link?.handle.nativeId;
    if (!native || !/^[\w-]+$/.test(native)) return;
    const rawTurns = db
      .prepare(
        "SELECT json_extract(payload_json,'$.body') AS body FROM journal_items WHERE session_id=? AND kind='turn' AND hidden=0 ORDER BY ordinal",
      )
      .all(row.session_id!)
      .map((r) => JSON.parse(String(r.body)) as Turn & { contextUsage?: unknown })
      .filter((t) => Number.isFinite(t.startedAt))
      .sort((a, b) => a.startedAt - b.startedAt);
    if (!rawTurns.length) return;
    // Prefer the latest turn that actually reports contextUsage so a brand-new running turn does not flash empty.
    let context: ContextUsage | undefined;
    for (let i = rawTurns.length - 1; i >= 0; i--) {
      context = parseContextUsage(rawTurns[i].contextUsage);
      if (context) break;
    }
    const turns: Turn[] = rawTurns.map(({ startedAt, completedAt, state }) => ({
      startedAt,
      completedAt,
      state,
    }));
    return {
      agent: String(record.provider),
      native,
      turns,
      context,
      suffix: String(link.codexRolloutSuffix ?? ""),
      home: record.accountHome?.path as string | undefined,
    };
  });
}
export type Focus = NonNullable<ReturnType<typeof focus>>;
