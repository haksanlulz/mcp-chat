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
 *   void        the required call was made but the upstream service failed (an HTTP 5xx or 429, or a timeout),
 *               or, for a task that expects a failure, a matching call succeeded; the trace says nothing
 *               about the model
 *   incomplete  no trace, a trace with no `done` frame, or a trace that breaks the frame contract (an
 *               unreadable line before the last, `done` not exactly once and last, a tool result without a
 *               boolean `isError`)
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

/**
 * Checks a parsed task list against the types above and returns it, or throws naming every problem. A JSON task
 * file is not checked by the compiler: without this, a misspelled check or matcher would silently check nothing.
 */
export function validateTasks(value: unknown): Task[] {
  const problems: string[] = [];
  const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const keys = (where: string, v: Record<string, unknown>, allowed: string[]) => {
    for (const k of Object.keys(v)) if (!allowed.includes(k)) problems.push(`${where}: unknown field "${k}"`);
  };
  const pattern = (where: string, p: unknown) => {
    if (typeof p !== "string") { problems.push(`${where}: a pattern must be a string`); return; }
    try { new RegExp(p, "i"); } catch { problems.push(`${where}: pattern /${p}/ does not compile`); }
  };
  const primitive = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
  const matcher = (where: string, m: unknown) => {
    if (primitive(m)) return;
    const kinds: Record<string, (v: unknown) => boolean> = {
      contains: (v) => typeof v === "string", startsWith: (v) => typeof v === "string", includesName: (v) => typeof v === "string", absentOr: primitive,
    };
    if (!isObject(m) || Object.keys(m).length !== 1 || !(Object.keys(m)[0]! in kinds) || !kinds[Object.keys(m)[0]!]!(Object.values(m)[0])) {
      problems.push(`${where}: unknown matcher ${JSON.stringify(m)}`);
    }
  };
  const args = (where: string, a: unknown) => {
    if (a === undefined) return;
    if (!isObject(a)) { problems.push(`${where}: args must be an object`); return; }
    for (const [k, m] of Object.entries(a)) matcher(`${where} args.${k}`, m);
  };
  const fromResult = (where: string, f: unknown) => {
    if (!isObject(f)) { problems.push(`${where}: must be an object`); return; }
    keys(where, f, ["tool", "args", "path", "near"]);
    if (typeof f.tool !== "string" || !f.tool) problems.push(`${where}: tool must be a name`);
    if (typeof f.path !== "string" || !f.path) problems.push(`${where}: path must be a dotted path`);
    args(where, f.args);
    if (f.near !== undefined) pattern(`${where} near`, f.near);
  };
  const answerSpec = (where: string, a: unknown) => {
    if (!isObject(a)) { problems.push(`${where}: must be an object`); return; }
    keys(where, a, ["match", "notMatch", "fromResult", "noCalls"]);
    for (const k of ["match", "notMatch", "fromResult"] as const) {
      if (a[k] !== undefined && !Array.isArray(a[k])) problems.push(`${where}: ${k} must be a list`);
    }
    if (Array.isArray(a.match)) a.match.forEach((p, i) => pattern(`${where} match[${i}]`, p));
    if (Array.isArray(a.notMatch)) a.notMatch.forEach((p, i) => pattern(`${where} notMatch[${i}]`, p));
    if (Array.isArray(a.fromResult)) a.fromResult.forEach((f, i) => {
      if (isObject(f) && "anyOf" in f) {
        keys(`${where} fromResult[${i}]`, f, ["anyOf"]);
        if (!Array.isArray(f.anyOf) || !f.anyOf.length) problems.push(`${where} fromResult[${i}]: anyOf must be a non-empty list`);
        else f.anyOf.forEach((c, j) => fromResult(`${where} fromResult[${i}].anyOf[${j}]`, c));
      } else fromResult(`${where} fromResult[${i}]`, f);
    });
    if (a.noCalls !== undefined && typeof a.noCalls !== "boolean") problems.push(`${where}: noCalls must be true or false`);
    const positive = (Array.isArray(a.match) && a.match.length > 0) || (Array.isArray(a.fromResult) && a.fromResult.length > 0) || a.noCalls === true;
    if (!positive) problems.push(`${where}: no check that the answer says something right (match, fromResult or noCalls)`);
  };

  if (!Array.isArray(value)) throw new Error("the task file has no tasks list");
  if (!value.length) throw new Error("the task file has no tasks");
  const ids = new Set<string>();
  value.forEach((t, i) => {
    const where = isObject(t) && typeof t.id === "string" ? t.id : `task ${i + 1}`;
    if (!isObject(t)) { problems.push(`${where}: must be an object`); return; }
    keys(where, t, ["id", "server", "kind", "question", "caseStudy", "calls", "noCalls", "expectError", "answer"]);
    // the id names the trace file, so it must be a plain file name
    if (typeof t.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(t.id)) problems.push(`${where}: id must be letters, digits, dots, dashes or underscores`);
    else if (ids.has(t.id)) problems.push(`${where}: duplicate id`);
    else ids.add(t.id);
    if (t.server !== null && (typeof t.server !== "string" || !t.server)) problems.push(`${where}: server must be a name or null`);
    if (!["lookup", "interpretation", "failure", "control"].includes(t.kind as string)) problems.push(`${where}: unknown kind ${JSON.stringify(t.kind)}`);
    if (typeof t.question !== "string" || !t.question.trim()) problems.push(`${where}: question must be text`);
    if (t.caseStudy !== undefined && typeof t.caseStudy !== "string") problems.push(`${where}: caseStudy must be text`);
    for (const k of ["noCalls", "expectError"] as const) if (t[k] !== undefined && typeof t[k] !== "boolean") problems.push(`${where}: ${k} must be true or false`);
    if (t.calls !== undefined && !Array.isArray(t.calls)) problems.push(`${where}: calls must be a list`);
    if (Array.isArray(t.calls)) t.calls.forEach((r, j) => {
      const at = `${where} calls[${j}]`;
      if (!isObject(r)) { problems.push(`${at}: must be an object`); return; }
      keys(at, r, ["anyOf", "mayFail"]);
      if (r.mayFail !== undefined && typeof r.mayFail !== "boolean") problems.push(`${at}: mayFail must be true or false`);
      if (!Array.isArray(r.anyOf) || !r.anyOf.length) { problems.push(`${at}: anyOf must be a non-empty list`); return; }
      r.anyOf.forEach((s, k) => {
        if (!isObject(s)) { problems.push(`${at}.anyOf[${k}]: must be an object`); return; }
        keys(`${at}.anyOf[${k}]`, s, ["tool", "args"]);
        if (typeof s.tool !== "string" || !s.tool) problems.push(`${at}.anyOf[${k}]: tool must be a name`);
        args(`${at}.anyOf[${k}]`, s.args);
      });
    });
    if (t.expectError === true && !(Array.isArray(t.calls) && t.calls.length)) problems.push(`${where}: expectError needs a call requirement`);
    if (isObject(t.answer) && "anyOf" in t.answer) {
      keys(`${where} answer`, t.answer, ["anyOf"]);
      if (!Array.isArray(t.answer.anyOf) || !t.answer.anyOf.length) problems.push(`${where} answer: anyOf must be a non-empty list`);
      else t.answer.anyOf.forEach((a, j) => answerSpec(`${where} answer.anyOf[${j}]`, a));
    } else answerSpec(`${where} answer`, t.answer);
  });
  if (problems.length) throw new Error(`the task file is not usable:\n  ${problems.join("\n  ")}`);
  return value as Task[];
}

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

/**
 * A trace file's frames. A torn last line (a run killed mid-write, so no newline after it) is skipped. Any other
 * line that is not a JSON object becomes a `malformed` frame, which makes the task incomplete.
 */
export function readTrace(text: string): Frame[] {
  const frames: Frame[] = [];
  const lines = text.split("\n");
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    const torn = i === lines.length - 1;
    let frame: unknown;
    try { frame = JSON.parse(line); } catch {
      if (!torn) frames.push({ type: "malformed", line: i + 1 });
      return;
    }
    if (frame && typeof frame === "object" && !Array.isArray(frame)) frames.push(frame as Frame);
    else frames.push({ type: "malformed", line: i + 1 });
  });
  return frames;
}

// What server/agent.ts answers when it refuses a call before the server sees it.
const REJECTED = /^unknown tool "|^\S+: (missing required argument|arguments must be an object|argument "[^"]*" must be|arguments fail inputSchema|cannot validate inputSchema)|^\S+ does not accept /;

/** What a tool error says when the upstream service failed rather than the call: an HTTP 5xx or 429, or a timeout. */
const UPSTREAM = /\b(?:HTTP|status)\s*(?:429|5\d\d)\b|\btime(?:d)?\s?out\b/i;
const upstreamFailure = (call: SeenCall) => call.isError === true && UPSTREAM.test(call.content ?? "");

type Digest = { calls: SeenCall[]; answer: string; stoppedBy: string | null; problems: string[]; iterations: number; promptTokens: number; outputTokens: number; ms: number };

function digest(frames: Frame[]): Digest {
  const calls: SeenCall[] = [];
  const byId = new Map<string, SeenCall>();
  const problems: string[] = [];
  let buffer = "", answer = "", stoppedBy: string | null = null, iterations = 0, promptTokens = 0, outputTokens = 0, ms = 0;
  const dones = frames.filter((f) => f.type === "done").length;
  if (dones > 1) problems.push(`${dones} done frames`);
  if (dones === 1 && frames.at(-1)?.type !== "done") problems.push("frames after done");
  for (const f of frames) {
    if (typeof f.t === "number") ms = Math.max(ms, f.t);
    if (f.type === "malformed") problems.push(`line ${String(f.line)} is not a JSON object`);
    else if (f.type === "token" && typeof f.text === "string") buffer += f.text;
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
      if (typeof f.isError !== "boolean" || typeof f.content !== "string") problems.push(`a tool result for ${String(f.callId)} without a boolean isError and string content`);
      else if (seen) {
        seen.content = f.content;
        seen.isError = f.isError;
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
  return { calls, answer: answer.trim(), stoppedBy, problems, iterations, promptTokens, outputTokens, ms };
}

const norm = (v: unknown) => String(v).trim().toLowerCase();

function argMatches(matcher: Matcher, value: unknown): boolean {
  if (typeof matcher === "object") {
    if ("absentOr" in matcher) return value === undefined || value === null || argMatches(matcher.absentOr, value);
    if ("contains" in matcher) return typeof value === "string" && norm(value).includes(norm(matcher.contains));
    if ("startsWith" in matcher) return typeof value === "string" && norm(value).startsWith(norm(matcher.startsWith));
    if ("includesName" in matcher) {
      return Array.isArray(value) && value.some((item) => {
        const name = typeof item === "string" ? item : (item as { name?: unknown } | null)?.name;
        return typeof name === "string" && norm(name) === norm(matcher.includesName);
      });
    }
    throw new Error(`unknown matcher ${JSON.stringify(matcher)}`);
  }
  if (typeof matcher === "string") return typeof value === "string" && norm(value) === norm(matcher);
  return value === matcher;
}

function callMatches(spec: { tool: string; args?: Record<string, Matcher> }, call: SeenCall): boolean {
  const nameOk = spec.tool.endsWith("*") ? call.name.startsWith(spec.tool.slice(0, -1)) : call.name === spec.tool;
  return nameOk && Object.entries(spec.args ?? {}).every(([key, matcher]) => argMatches(matcher, call.args[key]));
}

/** The JSON object in a tool result. Servers may put framing text before it, which may itself hold a brace. */
function resultJson(content: string | null): unknown {
  if (!content) return undefined;
  for (let start = content.indexOf("{"); start >= 0; start = content.indexOf("{", start + 1)) {
    try { return JSON.parse(content.slice(start)); } catch { /* framing text: try the next brace */ }
  }
  return undefined;
}

function atPath(value: unknown, path: string): unknown {
  let at = value;
  for (const key of path.split(".")) {
    if (!at || typeof at !== "object") return undefined;
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}

/**
 * A number as a whole token: an optional sign, digits, an optional decimal part. A digit run inside a date, a word,
 * an exponent, a percentage or a range is not one: 122 is not stated by 1220, 122.5, -122, 122%, 122e3 or 2026-01-122.
 */
const NUMBER = /(?<![\w.\-−])[-−]?\d+(?:\.\d+)?(?![\w%]|[.,]\d|[-−]\d)/g;
const numberOf = (token: string) => Number(token.replace("−", "-"));

/** Does the answer state this value? Numbers are compared by value: "3,176.00" states 3176. */
function states(answer: string, value: unknown, near?: string): boolean {
  if (typeof value !== "string" && typeof value !== "number") return false;
  const text = String(value).trim();
  if (!text) return false;
  // digit-group separators and markdown emphasis are presentation
  const plain = answer.replace(/(?<=\d)[,   ](?=\d{3}(?!\d))/g, "").replace(/[*_`]/g, "");
  const numeric = /^-?\d+(\.\d+)?$/.test(text);
  const target = Number(text);
  const numbers = (s: string) => [...s.matchAll(NUMBER)];
  const stated = (s: string) => numeric
    ? numbers(s).some((n) => numberOf(n[0]) === target)
    : s.toLowerCase().includes(text.toLowerCase());
  if (!near) return stated(plain);
  // a sentence ends at ! or ?, at a full stop that is not a decimal point, or at a line break
  return plain.split(/(?<=[!?])|(?<=\.)(?!\d)|(?<=\D\.)|\n+/).some((sentence) => {
    if (!stated(sentence)) return false;
    const nouns = [...sentence.matchAll(new RegExp(near, "gi"))];
    if (!numeric) return nouns.length > 0;
    // a zero written as a word competes for the noun too: "zero remain open" does not let 122 be the open count
    const found = [...numbers(sentence), ...sentence.matchAll(/\b(?:zero|none|no)\b/gi)];
    const valueOf = (n: RegExpExecArray) => /\d/.test(n[0]) ? numberOf(n[0]) : 0;
    return nouns.some((noun) => {
      const gap = (n: RegExpExecArray) => n.index >= noun.index ? n.index - (noun.index + noun[0].length) : noun.index - (n.index + n[0].length);
      const nearest = Math.min(...found.map(gap));
      return found.some((n) => gap(n) === nearest && valueOf(n) === target);
    });
  });
}

function answerHolds(spec: AnswerSpec, d: Digest, reasons: string[]): boolean {
  let ok = true;
  // typographic apostrophes are presentation: "isn’t" is "isn't" to a pattern
  const said = d.answer.replace(/[‘’]/g, "'");
  if (spec.noCalls && d.calls.length) { ok = false; reasons.push("a tool was called where none should be"); }
  for (const pattern of spec.match ?? []) {
    if (!new RegExp(pattern, "i").test(said)) { ok = false; reasons.push(`answer does not match /${pattern}/`); }
  }
  for (const pattern of spec.notMatch ?? []) {
    if (new RegExp(pattern, "i").test(said)) { ok = false; reasons.push(`answer matches /${pattern}/, which it must not`); }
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
  if (d.stoppedBy === null || d.problems.length) {
    return { ...base, status: "incomplete", checks: { finished: false, tool: false, answer: false },
      reasons: d.stoppedBy === null ? ["the trace has no done frame"] : d.problems.map((p) => `malformed trace: ${p}`) };
  }
  const finished = d.stoppedBy === "answer";
  if (!finished) reasons.push(`stopped by ${d.stoppedBy}, not by an answer`);

  let tool = true, voided = false;
  if (task.noCalls && d.calls.length) { tool = false; reasons.push("a tool was called where none should be"); }
  for (const requirement of task.calls ?? []) {
    // a call the runtime refused never reached the server, so it cannot meet a requirement
    const matching = d.calls.filter((call) => !call.rejected && call.isError !== null && requirement.anyOf.some((spec) => callMatches(spec, call)));
    const reached = matching.filter((call) => !upstreamFailure(call));
    const succeeded = reached.filter((call) => call.isError === false), failed = reached.filter((call) => call.isError === true);
    const outage = () => { voided = true; reasons.push("the required call reached an upstream failure (HTTP 5xx or 429, or a timeout)"); };
    const firstLine = (call: SeenCall) => (call.content ?? "").replace(/^\[UNTRUSTED[^\n]*\n/, "").split("\n")[0]!.slice(0, 160);
    if (task.expectError) {
      // a success says the thing asked about exists, whatever failed before it
      if (succeeded.length) { voided = true; reasons.push("a call expected to fail succeeded"); }
      else if (failed.length) continue;
      else if (matching.length) outage();
      else { tool = false; reasons.push(`no call matched ${requirement.anyOf.map((s) => s.tool + (s.args ? " " + JSON.stringify(s.args) : "")).join(" or ")}`); }
    } else if (requirement.mayFail ? reached.length : succeeded.length) continue;
    else if (failed.length) { tool = false; reasons.push(`the required call failed: ${firstLine(failed[0]!)}`); }
    else if (matching.length) outage();
    else {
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
    tasks = validateTasks((JSON.parse(readFileSync(resolve(tasksPath), "utf-8")) as { tasks?: unknown }).tasks);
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
