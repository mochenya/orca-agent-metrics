import type { OrcaWorkerApi } from "orca/worker";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { Collector } from "./adapters.ts";
import { focus, root } from "./focus.ts";
import { items, type Language, type Snapshot } from "./metrics.ts";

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
let stopped = false;
export function deactivate() {
  stopped = true;
  clearTimeout(timer);
}
export default async function activate(orca: OrcaWorkerApi) {
  stopped = false;
  const collector = new Collector();
  const previous = new Map<string, string>();
  let data: Snapshot | null = null;
  let issue = "loading";
  const saved = await orca.storage.get("lang");
  let lang: Language = saved === "en" || saved === "zh" ? saved : "icon";
  const prefs = await orca.storage.get("hidden");
  let hidden: string[] = Array.isArray(prefs)
    ? prefs.filter((x): x is string => typeof x === "string")
    : [];
  const view = () => JSON.parse(JSON.stringify({ data, issue, lang, hidden }));
  orca.panels.handle("visibility", async (value) => {
    if (
      typeof value === "string" &&
      ["input", "output", "reason", "cache", "hit", "speed", "time"].includes(value)
    ) {
      hidden = hidden.includes(value) ? hidden.filter((id) => id !== value) : [...hidden, value];
      await orca.storage.set("hidden", hidden);
    }
    return view();
  });
  orca.commands.register("show", show);
  orca.panels.handle("get", view);
  orca.panels.handle("language", async (value) => {
    if (value === "icon" || value === "zh" || value === "en") {
      await orca.storage.set("lang", value);
      lang = value;
    }
    return view();
  });
  async function refresh() {
    const bars = data ? items(data, lang) : null;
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
  let last = "";
  async function tick() {
    try {
      const f = focus();
      data =
        f && ["codex", "opencode", "antigravity"].includes(f.agent) ? collector.collect(f) : null;
      issue = data ? "" : "idle";
    } catch {
      data = null;
      issue = "source";
    }
    try {
      const payload = view();
      const signature = JSON.stringify({ ...payload, data: data ? { ...data, now: 0 } : null });
      if (last !== signature) {
        orca.panels.post("changed", payload);
        last = signature;
      }
      await refresh();
    } catch {
      orca.log("Metrics: host update failed");
    }
    // Schedule after completion so slow host calls never overlap the next read.
    if (!stopped) timer = setTimeout(tick, data?.state === "running" ? 500 : 1500);
  }
  await tick();
}
