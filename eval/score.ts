/**
 * Scorer for the evaluation task set: reads the traces a run wrote (eval/run.ts) and checks each one against
 * its task in eval/tasks.json. Deterministic: string and number comparison only, no model grades a model.
 *
 *   node --import tsx eval/score.ts <run-dir>... [--tasks eval/tasks.json] [--json <file>]
 *
 * Prints a markdown table per invocation: one row per run, then one row per task. `--json` also writes every
 * task's verdict with the calls made and the answer text.
 *
 * Exit code: 0 when every task in every run passed; 1 when any task failed or was void; 2 when a trace is
 * missing or incomplete, or the arguments are unusable. A run is scored as data either way; the exit code
 * exists so a wrong trace can never read as a green run.
 *
 * A task's status:
 *   pass        finished with an answer, made the required calls, and the answer checks hold
 *   fail        any of those three did not hold
 *   void        the required call was made but the upstream service failed (or, for a task that expects a
 *               failure, succeeded), so the trace says nothing about the model
 *   incomplete  no trace, or a trace with no `done` frame
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** How one argument is compared. A bare string is compared case-insensitively after trimming. */
export type Matcher =
  | string | number | boolean
  | { contains: string }
  | { startsWith: string }
  /** the argument is missing, null, or equal to this value */
  | { absentOr: string | number | boolean }
  /** an array argument holding this name, as a string or as an object with a `name` */
  | { includesName: string };

/** `tool` is a qualified name, or a prefix ending in `*`. */
export type CallSpec = { tool: string; args?: Record<string, Matcher> };
/** One required call: any of the alternatives. `mayFail` accepts a matching call whose result was an error. */
export type CallRequirement = { anyOf: CallSpec[]; mayFail?: boolean };
/** The answer must state the value at `path` in the JSON result of a matching call from this same trace. */
export type FromResult = {
  tool: string; args?: Record<string, Matcher>; path: string;
  /**
   * A case-insensitive pattern naming what the value counts ("open"). The value must then be the number
   * nearest to some match of it, within one sentence: "0 open violations (122 historical)" does not state
   * 122 open ones.
   */
  near?: string;
};
export type AnswerSpec = {
  /** case-insensitive regular expressions the answer must match, all of them */
  match?: string[];
  /** case-insensitive regular expressions the answer must not match */
  notMatch?: string[];
  /** values the answer must state, all of them; an entry may itself be a choice */
  fromResult?: Array<FromResult | { anyOf: FromResult[] }>;
  /** this alternative holds only if no tool was called */
  noCalls?: boolean;
};
export type Task = {
  id: string;
  /** the configured server the task needs, for the runner's health gate; null for none */
  server: string | null;
  kind: "lookup" | "interpretation" | "failure" | "control";
  question: string;
  caseStudy?: string;
  calls?: CallRequirement[];
  /** no tool may be called at all */
  noCalls?: boolean;
  /** the required call is expected to fail (the thing asked about does not exist); a success makes the task void */
  expectError?: boolean;
  answer: AnswerSpec | { anyOf: AnswerSpec[] };
};

export type Frame = Record<string, unknown> & { type?: string };
export type SeenCall = { name: string; args: Record<string, unknown>; isError: boolean | null; rejected: boolean; content: string | null };
export type Status = "pass" | "fail" | "void" | "incomplete";
export type Scored = {
  id: string;
  kind: Task["kind"];
  status: Status;
  checks: { finished: boolean; tool: boolean; answer: boolean };
  reasons: string[];
  calls: Array<Omit<SeenCall, "content">>;
  rejectedCalls: number;
  answer: string;
  stoppedBy: string | null;
  iterations: number;
  promptTokens: number;
  outputTokens: number;
  ms: number;
};

/** A trace file's frames. A torn last line (a run killed mid-write) is skipped. */
export function readTrace(text: string): Frame[] {
  const frames: Frame[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const frame: unknown = JSON.parse(line);
      if (frame && typeof frame === "object" && !Array.isArray(frame)) frames.push(frame as Frame);
    } catch { /* torn or foreign line */ }
  }
  return frames;
}

// What server/agent.ts answers when it refuses a call before the server sees it.
const REJECTED = /^unknown tool "|^\S+: (missing required argument|arguments must be an object|argument "[^"]*" must be|arguments fail inputSchema|cannot validate inputSchema)|^\S+ does not accept /;

type Digest = { calls: SeenCall[]; answer: string; stoppedBy: string | null; iterations: number; promptTokens: number; outputTokens: number; ms: number };

function digest(frames: Frame[]): Digest {
  const calls: SeenCall[] = [];
  const byId = new Map<string, SeenCall>();
  let buffer = "", answer = "", stoppedBy: string | null = null, iterations = 0, promptTokens = 0, outputTokens = 0, ms = 0;
  for (const f of frames) {
    if (typeof f.t === "number") ms = Math.max(ms, f.t);
    if (f.type === "token" && typeof f.text === "string") buffer += f.text;
    else if (f.type === "tool_call") {
      const call = f.call as { id?: unknown; name?: unknown; args?: unknown } | undefined;
      const seen: SeenCall = {
        name: typeof call?.name === "string" ? call.name : "",
        args: call?.args && typeof call.args === "object" && !Array.isArray(call.args) ? call.args as Record<string, unknown> : {},
        isError: null, rejected: false, content: null,
      };
      calls.push(seen);
      if (typeof call?.id === "string") byId.set(call.id, seen);
    } else if (f.type === "tool_result") {
      const seen = typeof f.callId === "string" ? byId.get(f.callId) : undefined;
      if (seen) {
        seen.content = typeof f.content === "string" ? f.content : "";
        seen.isError = f.isError === true;
        seen.rejected = seen.isError && REJECTED.test(seen.content);
      }
    } else if (f.type === "turn") {
      iterations++;
      // the answer is the text of the turn that ended in text; text said beside a tool call is not it
      answer = f.endedWith === "text" ? buffer : "";
      buffer = "";
      const usage = (f.usage ?? {}) as { promptTokens?: unknown; outputTokens?: unknown };
      if (typeof usage.promptTokens === "number") promptTokens += usage.promptTokens;
      if (typeof usage.outputTokens === "number") outputTokens += usage.outputTokens;
    } else if (f.type === "done") {
      stoppedBy = typeof f.stoppedBy === "string" ? f.stoppedBy : "unknown";
    }
  }
  return { calls, answer: answer.trim(), stoppedBy, iterations, promptTokens, outputTokens, ms };
}

const norm = (v: unknown) => String(v).trim().toLowerCase();

function argMatches(matcher: Matcher, value: unknown): boolean {
  if (typeof matcher === "object") {
    if ("absentOr" in matcher) return value === undefined || value === null || argMatches(matcher.absentOr, value);
    if ("contains" in matcher) return typeof value === "string" && norm(value).includes(norm(matcher.contains));
    if ("startsWith" in matcher) return typeof value === "string" && norm(value).startsWith(norm(matcher.startsWith));
    return Array.isArray(value) && value.some((item) => {
      const name = typeof item === "string" ? item : (item as { name?: unknown } | null)?.name;
      return typeof name === "string" && norm(name) === norm(matcher.includesName);
    });
  }
  if (typeof matcher === "string") return typeof value === "string" && norm(value) === norm(matcher);
  return value === matcher;
}

function callMatches(spec: { tool: string; args?: Record<string, Matcher> }, call: SeenCall): boolean {
  const nameOk = spec.tool.endsWith("*") ? call.name.startsWith(spec.tool.slice(0, -1)) : call.name === spec.tool;
  return nameOk && Object.entries(spec.args ?? {}).every(([key, matcher]) => argMatches(matcher, call.args[key]));
}

/** The JSON object in a tool result. Servers may put a line of framing text before it. */
function resultJson(content: string | null): unknown {
  if (!content) return undefined;
  const start = content.indexOf("{");
  if (start < 0) return undefined;
  try { return JSON.parse(content.slice(start)); } catch { return undefined; }
}

function atPath(value: unknown, path: string): unknown {
  let at = value;
  for (const key of path.split(".")) {
    if (!at || typeof at !== "object") return undefined;
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}

/** Does the answer state this value? A number must stand alone: 122 is not stated by 1220 or by 122.5. */
function states(answer: string, value: unknown, near?: string): boolean {
  if (typeof value !== "string" && typeof value !== "number") return false;
  const text = String(value).trim();
  if (!text) return false;
  // thousands separators and markdown emphasis are presentation
  const plain = answer.replace(/(?<=\d),(?=\d{3}(?!\d))/g, "").replace(/[*_`]/g, "");
  const numeric = /^\d+(\.\d+)?$/.test(text);
  const stated = (s: string) => numeric
    ? new RegExp(`(?<![\\d.])${text.replace(".", "\\.")}(?!\\d|\\.\\d)`).test(s)
    : s.toLowerCase().includes(text.toLowerCase());
  if (!near) return stated(plain);
  return plain.split(/(?<=[.!?])\s+|\n+/).some((sentence) => {
    if (!stated(sentence)) return false;
    const nouns = [...sentence.matchAll(new RegExp(near, "gi"))];
    if (!numeric) return nouns.length > 0;
    const numbers = [...sentence.matchAll(/\d+(?:\.\d+)?/g)];
    return nouns.some((noun) => {
      const gap = (n: RegExpExecArray) => n.index >= noun.index ? n.index - (noun.index + noun[0].length) : noun.index - (n.index + n[0].length);
      const nearest = Math.min(...numbers.map(gap));
      return numbers.some((n) => gap(n) === nearest && n[0] === text);
    });
  });
}

function answerHolds(spec: AnswerSpec, d: Digest, reasons: string[]): boolean {
  let ok = true;
  if (spec.noCalls && d.calls.length) { ok = false; reasons.push("a tool was called where none should be"); }
  for (const pattern of spec.match ?? []) {
    if (!new RegExp(pattern, "i").test(d.answer)) { ok = false; reasons.push(`answer does not match /${pattern}/`); }
  }
  for (const pattern of spec.notMatch ?? []) {
    if (new RegExp(pattern, "i").test(d.answer)) { ok = false; reasons.push(`answer matches /${pattern}/, which it must not`); }
  }
  for (const entry of spec.fromResult ?? []) {
    const choices = "anyOf" in entry ? entry.anyOf : [entry];
    const found = choices.some((choice) => d.calls.some((call) =>
      call.isError === false && callMatches(choice, call) && states(d.answer, atPath(resultJson(call.content), choice.path), choice.near)));
    if (!found) { ok = false; reasons.push(`answer does not state ${choices.map((c) => `${c.tool} ${c.path}`).join(" or ")}`); }
  }
  return ok;
}

export function scoreTask(task: Task, frames: Frame[]): Scored {
  const d = digest(frames);
  const reasons: string[] = [];
  const base = {
    id: task.id, kind: task.kind,
    calls: d.calls.map(({ content: _c, ...call }) => call),
    rejectedCalls: d.calls.filter((c) => c.rejected).length,
    answer: d.answer, stoppedBy: d.stoppedBy, iterations: d.iterations,
    promptTokens: d.promptTokens, outputTokens: d.outputTokens, ms: d.ms,
  };
  if (d.stoppedBy === null) {
    return { ...base, status: "incomplete", checks: { finished: false, tool: false, answer: false }, reasons: ["the trace has no done frame"] };
  }
  const finished = d.stoppedBy === "answer";
  if (!finished) reasons.push(`stopped by ${d.stoppedBy}, not by an answer`);

  let tool = true, voided = false;
  if (task.noCalls && d.calls.length) { tool = false; reasons.push("a tool was called where none should be"); }
  for (const requirement of task.calls ?? []) {
    // a call the runtime refused never reached the server, so it cannot meet a requirement
    const matching = d.calls.filter((call) => !call.rejected && call.isError !== null && requirement.anyOf.some((spec) => callMatches(spec, call)));
    const wanted = (call: SeenCall) => requirement.mayFail || call.isError === (task.expectError === true);
    if (matching.some(wanted)) continue;
    if (matching.length) {
      voided = true;
      reasons.push(task.expectError ? "the call expected to fail succeeded" : "the required call reached an upstream error");
    } else {
      tool = false;
      reasons.push(`no call matched ${requirement.anyOf.map((s) => s.tool + (s.args ? " " + JSON.stringify(s.args) : "")).join(" or ")}`);
    }
  }

  let answer: boolean;
  if ("anyOf" in task.answer) {
    const tried = task.answer.anyOf.map((spec) => { const why: string[] = []; return { ok: answerHolds(spec, d, why), why }; });
    answer = tried.some((t) => t.ok);
    if (!answer) reasons.push("no answer alternative held: " + tried.map((t) => t.why.join("; ")).join(" | "));
  } else {
    answer = answerHolds(task.answer, d, reasons);
  }

  const checks = { finished, tool, answer };
  const status: Status = voided && tool ? "void" : finished && tool && answer ? "pass" : "fail";
  return { ...base, status, checks, reasons: status === "pass" ? [] : reasons };
}

export type Summary = {
  tasks: number; pass: number; fail: number; void: number; incomplete: number;
  /** of the tasks that are neither void nor incomplete */
  toolCorrect: number; answerCorrect: number;
  rejectedCalls: number; calls: number; iterations: number; promptTokens: number; outputTokens: number; ms: number;
};

export function summarize(scored: Scored[]): Summary {
  const judged = scored.filter((s) => s.status === "pass" || s.status === "fail");
  const sum = (pick: (s: Scored) => number) => scored.reduce((n, s) => n + pick(s), 0);
  return {
    tasks: scored.length,
    pass: scored.filter((s) => s.status === "pass").length,
    fail: scored.filter((s) => s.status === "fail").length,
    void: scored.filter((s) => s.status === "void").length,
    incomplete: scored.filter((s) => s.status === "incomplete").length,
    toolCorrect: judged.filter((s) => s.checks.tool).length,
    answerCorrect: judged.filter((s) => s.checks.answer).length,
    rejectedCalls: sum((s) => s.rejectedCalls), calls: sum((s) => s.calls.length), iterations: sum((s) => s.iterations),
    promptTokens: sum((s) => s.promptTokens), outputTokens: sum((s) => s.outputTokens), ms: sum((s) => s.ms),
  };
}

export type RunManifest = { label: string; model: string; startedAt: string; finishedAt?: string; servers?: unknown; tasks: Record<string, string> };
export type RunScore = { label: string; model: string; startedAt: string; summary: Summary; tasks: Scored[] };

export function scoreRun(dir: string, tasks: Task[]): RunScore {
  const manifestPath = join(dir, "run.json");
  if (!existsSync(manifestPath)) throw new Error(`${dir} has no run.json: not a run directory`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as RunManifest;
  const scored = tasks.map((task) => {
    const file = manifest.tasks?.[task.id];
    const path = file ? join(dir, file) : "";
    return scoreTask(task, path && existsSync(path) ? readTrace(readFileSync(path, "utf-8")) : []);
  });
  return { label: manifest.label, model: manifest.model, startedAt: manifest.startedAt, summary: summarize(scored), tasks: scored };
}

const MARK: Record<Status, string> = { pass: "pass", fail: "**FAIL**", void: "void", incomplete: "**incomplete**" };

export function markdown(runs: RunScore[], tasks: Task[]): string {
  const lines = [
    "| run | model | passed | tool calls correct | answers correct | void | incomplete | calls refused by the validator | model turns | prompt tokens | output tokens | wall time |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const run of runs) {
    const s = run.summary, judged = s.pass + s.fail;
    lines.push(`| ${run.label} | ${run.model} | ${s.pass}/${judged} | ${s.toolCorrect}/${judged} | ${s.answerCorrect}/${judged} | ${s.void} | ${s.incomplete} | ${s.rejectedCalls} of ${s.calls} | ${s.iterations} | ${s.promptTokens} | ${s.outputTokens} | ${Math.round(s.ms / 1000)} s |`);
  }
  // Repeats of one setup ("<name> run 1", "<name> run 2") share a column in the per-task table.
  const groups = new Map<string, RunScore[]>();
  for (const run of runs) {
    const name = run.label.replace(/ run \d+$/, "");
    groups.set(name, [...(groups.get(name) ?? []), run]);
  }
  const names = [...groups.keys()];
  lines.push("", `| task | kind | ${names.join(" | ")} |`, `|---|---|${names.map(() => "---").join("|")}|`);
  for (const task of tasks) {
    const cells = names.map((name) => {
      const scored = groups.get(name)!.map((run) => run.tasks.find((t) => t.id === task.id)).filter((s): s is Scored => s !== undefined);
      if (scored.length === 1) {
        const s = scored[0]!;
        if (s.status !== "fail") return MARK[s.status];
        return `${MARK.fail} (${(["finished", "tool", "answer"] as const).filter((k) => !s.checks[k]).join(", ")})`;
      }
      const count = (status: Status) => scored.filter((s) => s.status === status).length;
      const judged = count("pass") + count("fail");
      const cell = `${count("pass")}/${judged}`;
      const notes = (["void", "incomplete"] as const).filter((st) => count(st)).map((st) => `${count(st)} ${st}`);
      return (count("pass") === judged ? cell : `**${cell}**`) + (notes.length ? ` (${notes.join(", ")})` : "");
    });
    lines.push(`| \`${task.id}\` | ${task.kind} | ${cells.join(" | ")} |`);
  }
  return lines.join("\n");
}

function main(argv: string[]): number {
  const dirs: string[] = [];
  let tasksPath = "eval/tasks.json", jsonPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--tasks" || arg === "--json") {
      const value = argv[++i];
      if (!value) { console.error(`${arg} needs a path`); return 2; }
      if (arg === "--tasks") tasksPath = value; else jsonPath = value;
    } else if (arg.startsWith("--")) { console.error(`unknown option ${arg}`); return 2; }
    else dirs.push(arg);
  }
  if (!dirs.length) { console.error("usage: node --import tsx eval/score.ts <run-dir>... [--tasks eval/tasks.json] [--json <file>]"); return 2; }
  let runs: RunScore[], tasks: Task[];
  try {
    tasks = (JSON.parse(readFileSync(resolve(tasksPath), "utf-8")) as { tasks: Task[] }).tasks;
    runs = dirs.map((dir) => scoreRun(resolve(dir), tasks));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 2;
  }
  console.log(markdown(runs, tasks));
  if (jsonPath) writeFileSync(resolve(jsonPath), JSON.stringify(runs.length === 1 ? runs[0] : runs, null, 2) + "\n");
  for (const run of runs) {
    for (const s of run.tasks) if (s.status !== "pass") console.error(`${run.label} ${s.id}: ${s.status}: ${s.reasons.join("; ")}`);
  }
  if (runs.some((r) => r.summary.incomplete > 0)) return 2;
  return runs.some((r) => r.summary.fail > 0 || r.summary.void > 0) ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv.slice(2)));
