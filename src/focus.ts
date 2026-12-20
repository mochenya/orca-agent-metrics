import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Turn } from "./metrics.ts";

export const root = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "orca");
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
    const turns = db
      .prepare(
        "SELECT json_extract(payload_json,'$.body') AS body FROM journal_items WHERE session_id=? AND kind='turn' AND hidden=0 ORDER BY ordinal",
      )
      .all(row.session_id!)
      .map((r) => JSON.parse(String(r.body)) as Turn)
      .filter((t) => Number.isFinite(t.startedAt))
      .sort((a, b) => a.startedAt - b.startedAt);
    if (!turns.length) return;
    return {
      agent: String(record.provider),
      native,
      turns,
      suffix: String(link.codexRolloutSuffix ?? ""),
      home: record.accountHome?.path as string | undefined,
    };
  });
}
export type Focus = NonNullable<ReturnType<typeof focus>>;
