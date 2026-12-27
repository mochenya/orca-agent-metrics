import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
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
      // Pi can supply separate cache counts while other clients fold them into the prompt.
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
export type RawToolCall = {
  id: string;
  name: string;
  state?: string;
  turnItemId?: string;
  mcpIdentity?: { server?: string; tool?: string };
};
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
  return query(join(root, "agent-session-domain.db"), (db) => tabFocus(db, tab));
}
export function tabFocus(db: DatabaseSync, tab: string) {
  const row = db
    .prepare(
      "SELECT r.session_id,record_json FROM agent_session_tabs t JOIN agent_session_records r USING(session_id) WHERE tab_id=?",
    )
    .get(tab);
  if (!row) return;
  const record = JSON.parse(String(row.record_json));
  const link = record.providerHandleChain?.at(-1);
  const handle = link?.handle;
  const pi = record.provider === "pi";
  const native: unknown = pi ? handle?.nativeId : (handle?.threadId ?? handle?.nativeId);
  if (typeof native !== "string" || !native) return;
  if (pi) {
    // Pi's RPC handle is a local session filename. The adapter confines it to the session root.
    if (record.location?.executionHostId && record.location.executionHostId !== "local") return;
    if (handle.agent && handle.agent !== "pi") return;
    if (!isAbsolute(native) || !native.endsWith(".jsonl")) return;
  } else if (!/^[\w-]+$/.test(native)) return;
  const rawTurns = db
    .prepare(
      "SELECT item_id, json_extract(payload_json,'$.body.turnId') AS provider_turn_id, json_extract(payload_json,'$.body') AS body FROM journal_items WHERE session_id=? AND kind='turn' AND hidden=0 ORDER BY ordinal",
    )
    .all(row.session_id!)
    .map((r) => ({
      itemId: String(r.item_id),
      ...(typeof r.provider_turn_id === "string" && r.provider_turn_id
        ? { providerTurnId: r.provider_turn_id }
        : {}),
      ...(JSON.parse(String(r.body)) as Turn & { contextUsage?: unknown }),
    }))
    .filter((t) => Number.isFinite(t.startedAt))
    .sort((a, b) => a.startedAt - b.startedAt);
  if (!rawTurns.length) return;
  // Prefer the latest turn that actually reports contextUsage so a brand-new running turn does not flash empty.
  let context: ContextUsage | undefined;
  for (let i = rawTurns.length - 1; i >= 0; i--) {
    context = parseContextUsage(rawTurns[i].contextUsage);
    if (context) break;
  }
  const visibleTurnIds = new Set(rawTurns.map((t) => t.itemId));
  const currentTurnItemId = rawTurns.at(-1)!.itemId;
  // Read only lightweight metadata; never load tool inputs or outputs into memory.
  const rawToolRows = db
    .prepare(
      "SELECT item_id, turn_item_id, json_extract(payload_json,'$.body.callId') AS call_id, json_extract(payload_json,'$.body.name') AS name, json_extract(payload_json,'$.body.state') AS state, json_extract(payload_json,'$.body.mcpIdentity') AS mcp_identity FROM journal_items WHERE session_id=? AND kind='tool-call' AND hidden=0 ORDER BY ordinal",
    )
    .all(row.session_id!);
  const toolById = new Map<string, RawToolCall>();
  for (const r of rawToolRows) {
    const turnItemId = r.turn_item_id == null ? undefined : String(r.turn_item_id);
    if (turnItemId && !visibleTurnIds.has(turnItemId)) continue;
    const id = typeof r.call_id === "string" && r.call_id ? r.call_id : String(r.item_id);
    let mcpIdentity: { server?: string; tool?: string } | undefined;
    if (typeof r.mcp_identity === "string" && r.mcp_identity) {
      try {
        const parsed = JSON.parse(r.mcp_identity) as Record<string, unknown>;
        const server = typeof parsed?.server === "string" ? parsed.server : undefined;
        const tool = typeof parsed?.tool === "string" ? parsed.tool : undefined;
        if (server || tool) mcpIdentity = { server, tool };
      } catch {
        // Ignore malformed optional metadata.
      }
    }
    toolById.set(id, {
      id,
      name: typeof r.name === "string" && r.name ? r.name : "unknown",
      state: typeof r.state === "string" ? r.state : undefined,
      turnItemId,
      ...(mcpIdentity ? { mcpIdentity } : {}),
    });
  }
  const turns: Turn[] = rawTurns.map(({ startedAt, completedAt, state, providerTurnId }) => ({
    startedAt,
    completedAt,
    state,
    ...(providerTurnId ? { providerTurnId } : {}),
  }));
  return {
    agent: String(record.provider),
    native,
    turns,
    currentTurnItemId,
    toolCalls: Array.from(toolById.values()),
    context,
    suffix: String(link.codexRolloutSuffix ?? ""),
    home: record.accountHome?.path as string | undefined,
  };
}
export type Focus = NonNullable<ReturnType<typeof focus>>;
