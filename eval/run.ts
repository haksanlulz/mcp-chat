/**
 * Runner for the evaluation task set: starts the real runtime (server/index.ts) with tracing on, sends each
 * task's question to POST /api/chat as a one-message conversation, and leaves one trace per task.
 *
 *   node --import tsx eval/run.ts --config <mcp-chat config> --out <run-dir> [--label <name>]
 *        [--tasks eval/tasks.json] [--only id,id] [--timeout-ms 600000] [--stored-keys]
 *
 * The model is chosen the way the runtime always chooses it, by environment (README, "Model selection").
 * `--stored-keys` starts the runtime through server/launch.ts, which reads a hosted provider's key from the
 * secret store named by MCP_CHAT_SECRET_GET; without it the runtime reads this shell's environment.
 *
 * Writes <run-dir>/<task-id>.jsonl (the runtime's own trace, renamed) and <run-dir>/run.json (label, model,
 * server status, which file belongs to which task). Tasks run one at a time, each in a fresh conversation.
 * Score the directory with eval/score.ts.
 *
 * run.json is rewritten after every task, so a run that stops partway can still be scored: the tasks it never
 * reached have no trace and score as incomplete.
 *
 * Exit code: 0 when every task left a finished trace; 1 when any did not; 2 when the run could not start
 * (bad arguments or task file, a non-empty run directory, the runtime did not come up, a server a task needs is down).
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readTrace, validateTasks, type Task } from "./score.js";

const here = fileURLToPath(new URL(".", import.meta.url));

type Options = { config: string; out: string; label?: string; tasks: string; only?: string[]; timeoutMs: number; storedKeys: boolean };

function parse(argv: string[]): Options | string {
  const o: Partial<Options> = { tasks: join(here, "tasks.json"), timeoutMs: 600_000, storedKeys: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--stored-keys") { o.storedKeys = true; continue; }
    const value = argv[++i];
    if (!value) return `${arg} needs a value`;
    if (arg === "--config") o.config = value;
    else if (arg === "--out") o.out = value;
    else if (arg === "--label") o.label = value;
    else if (arg === "--tasks") o.tasks = value;
    else if (arg === "--only") o.only = value.split(",").map((s) => s.trim()).filter(Boolean);
    else if (arg === "--timeout-ms") o.timeoutMs = Number(value);
    else return `unknown option ${arg}`;
  }
  if (!o.config || !o.out) return "--config and --out are required";
  // the range AbortSignal.timeout accepts
  if (!Number.isInteger(o.timeoutMs) || o.timeoutMs! < 1 || o.timeoutMs! > 4_294_967_295) return "--timeout-ms must be a whole number of milliseconds, 1 to 4294967295";
  if (o.only && !o.only.length) return "--only names no task";
  return o as Options;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Health = { model: string; traces: boolean; servers: Array<{ name: string; state: string; tools: number }> };

/** Wait until the deadline (a minute by default) for the runtime to print its address and answer /api/health. */
export async function comeUp(stderr: () => string, exited: () => boolean, deadlineMs = 60_000): Promise<{ base: string; health: Health } | null> {
  const end = Date.now() + deadlineMs;
  while (Date.now() < end && !exited()) {
    const base = stderr().match(/\[mcp-chat\] (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (base) {
      try {
        // the signal bounds the body read too, so a server that accepts and never answers cannot hold the loop
        const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(Math.max(1, end - Date.now())) });
        return { base, health: await res.json() as Health };
      } catch { /* not listening yet, or out of time */ }
    }
    await sleep(Math.max(0, Math.min(200, end - Date.now())));
  }
  return null;
}

async function main(): Promise<number> {
  const opts = parse(process.argv.slice(2));
  if (typeof opts === "string") {
    console.error(`${opts}\nusage: node --import tsx eval/run.ts --config <config> --out <run-dir> [--label <name>] [--tasks <file>] [--only id,id] [--timeout-ms N] [--stored-keys]`);
    return 2;
  }
  let tasks: Task[];
  try {
    tasks = validateTasks((JSON.parse(readFileSync(resolve(opts.tasks), "utf-8")) as { tasks?: unknown }).tasks);
  } catch (err) {
    console.error(`${opts.tasks}: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  if (opts.only) {
    const unknown = opts.only.filter((id) => !tasks.some((t) => t.id === id));
    if (unknown.length) { console.error(`no such task: ${unknown.join(", ")}`); return 2; }
    tasks = tasks.filter((t) => opts.only!.includes(t.id));
  }
  const out = resolve(opts.out);
  mkdirSync(out, { recursive: true });
  if (readdirSync(out).length) {
    console.error(`${out} is not empty; give an empty directory so two runs never mix`);
    return 2;
  }

  const env = { ...process.env, MCP_CHAT_CONFIG: resolve(opts.config), MCP_CHAT_PORT: "0", MCP_CHAT_TRACE: out };
  const entry = join(here, "..", "server", opts.storedKeys ? "launch.ts" : "index.ts");
  const runtime = spawn(process.execPath, ["--import", "tsx", entry], { env, cwd: join(here, ".."), stdio: ["ignore", "ignore", "pipe"] });
  const exited = once(runtime, "exit");
  let stderr = "";
  runtime.stderr.on("data", (d) => { stderr += d; });

  const startedAt = new Date().toISOString();
  const files: Record<string, string> = {};
  let unfinished = 0;
  try {
    const ready = await comeUp(() => stderr, () => runtime.exitCode !== null);
    const health = ready?.health, base = ready?.base ?? "";
    if (!health) {
      console.error(`the runtime did not come up:\n${stderr.split("\n").filter((l) => l.startsWith("[mcp-chat]")).join("\n")}`);
      return 2;
    }
    if (!health.traces) { console.error("the runtime reports tracing off; nothing would be recorded"); return 2; }
    const up = new Set(health.servers.filter((s) => s.state === "up").map((s) => s.name));
    const missing = [...new Set(tasks.map((t) => t.server).filter((s): s is string => s !== null && !up.has(s)))];
    if (missing.length) {
      console.error(`servers the task set needs are not up: ${missing.join(", ")}. The config must name them exactly so (eval/config.example.json).`);
      return 2;
    }
    const label = opts.label ?? health.model;
    console.log(`run "${label}": ${health.model}; ${tasks.length} tasks; servers ${health.servers.map((s) => `${s.name} ${s.state} (${s.tools})`).join(", ")}`);
    const manifest = (finished?: string) => {
      const body = JSON.stringify({ label, model: health.model, startedAt, ...(finished ? { finishedAt: finished } : {}), servers: health.servers, tasks: files }, null, 2) + "\n";
      writeFileSync(join(out, "run.json.tmp"), body);
      renameSync(join(out, "run.json.tmp"), join(out, "run.json"));
    };
    manifest();

    for (const [n, task] of tasks.entries()) {
      const began = Date.now();
      let traceId: string | null = null;
      let note = "";
      try {
        const res = await fetch(`${base}/api/chat`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ messages: [{ role: "user", content: task.question }] }),
          signal: AbortSignal.timeout(opts.timeoutMs),
        });
        traceId = res.headers.get("x-mcp-chat-trace");
        if (!res.ok) note = `HTTP ${res.status}`;
        await res.text(); // the stream ends when the loop does; the trace file holds the frames
      } catch (err) {
        note = err instanceof Error ? err.name : "request failed";
      }
      let stoppedBy = "no trace";
      try {
        if (traceId && existsSync(join(out, `${traceId}.jsonl`))) {
          renameSync(join(out, `${traceId}.jsonl`), join(out, `${task.id}.jsonl`));
          files[task.id] = `${task.id}.jsonl`;
          const done = readTrace(readFileSync(join(out, `${task.id}.jsonl`), "utf-8")).find((f) => f.type === "done");
          stoppedBy = typeof done?.stoppedBy === "string" ? done.stoppedBy : "unfinished";
        }
      } catch (err) {
        // the trace could not be kept; the run goes on and this task scores as incomplete
        stoppedBy = "failed";
        note = err instanceof Error ? err.message : String(err);
      }
      if (stoppedBy === "no trace" || stoppedBy === "unfinished" || stoppedBy === "failed") unfinished++;
      console.log(`${String(n + 1).padStart(2)}/${tasks.length} ${task.id}: ${stoppedBy}${note ? ` (${note})` : ""} in ${((Date.now() - began) / 1000).toFixed(1)} s`);
      manifest();
    }
    manifest(new Date().toISOString());
    return unfinished ? 1 : 0;
  } finally {
    runtime.kill();
    await exited;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main());
