/**
 * The evaluation pipeline through its real channels: eval/run.ts as a process, the real runtime, a real MCP
 * server over stdio (the echo fixture), a loopback stand-in for the model, then eval/score.ts as a process
 * reading the traces the run left. The stand-in can be told to answer wrongly, which is how the scorer's
 * exit code is shown able to go red.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "mcp-chat-eval-"));
const config = join(dir, "config.json");
const tasks = join(dir, "tasks.json");
let provider: Server;
let providerUrl = "";
/** What the stand-in model says after it has the tool result. */
let finalAnswer = "";
/** A path the stand-in model makes a directory at when it is asked anything. */
let blockOnRequest = "";

function run(script: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env: Record<string, string | undefined> = { ...process.env, OLLAMA_BASE_URL: providerUrl };
  delete env.OPENAI_BASE_URL; delete env.ANTHROPIC_API_KEY; delete env.MCP_CHAT_TRACE; delete env.MCP_CHAT_CONFIG;
  const child = spawn(process.execPath, ["--import", "tsx", join(here, "eval", script), ...args], { cwd: here, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });
  return new Promise((done) => child.on("exit", (code) => done({ code, stdout, stderr })));
}

beforeAll(async () => {
  writeFileSync(config, JSON.stringify({ servers: [{ name: "fx", command: process.execPath, args: ["--import", "tsx", join(here, "test", "fixtures", "echo-server.ts")] }] }));
  writeFileSync(tasks, JSON.stringify({ tasks: [{
    id: "echo-ping", server: "fx", kind: "lookup", question: "Echo ping",
    calls: [{ anyOf: [{ tool: "fx__echo", args: { text: "ping" } }] }],
    answer: { fromResult: [{ tool: "fx__echo", path: "echoed" }] },
  }] }));
  provider = createServer(async (req, res) => {
    if (blockOnRequest && !existsSync(blockOnRequest)) mkdirSync(blockOnRequest, { recursive: true });
    let text = "";
    for await (const chunk of req) text += chunk;
    const { messages } = JSON.parse(text) as { messages: Array<{ role: string }> };
    const message = messages.at(-1)?.role === "tool"
      ? { content: finalAnswer }
      : { tool_calls: [{ function: { name: "fx__echo", arguments: { text: "ping" } } }] };
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.end(JSON.stringify({ message, done: true }) + "\n");
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const address = provider.address();
  if (!address || typeof address === "string") throw new Error("no provider port");
  providerUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  provider.closeAllConnections();
  await new Promise<void>((done) => provider.close(() => done()));
  rmSync(dir, { recursive: true, force: true });
});

describe("eval/run.ts and eval/score.ts as processes", () => {
  it("a run leaves one finished trace per task and a manifest, and a right answer scores 0", async () => {
    finalAnswer = "The fixture returned ping.";
    const out = join(dir, "good");
    const ran = await run("run.ts", ["--config", config, "--tasks", tasks, "--out", out, "--label", "good"]);
    expect(ran.code, ran.stderr).toBe(0);
    expect(existsSync(join(out, "echo-ping.jsonl"))).toBe(true);
    const manifest = JSON.parse(readFileSync(join(out, "run.json"), "utf-8")) as { label: string; model: string; tasks: Record<string, string> };
    expect(manifest).toMatchObject({ label: "good", tasks: { "echo-ping": "echo-ping.jsonl" } });
    expect(manifest.model).toMatch(/^ollama:/);

    const report = join(dir, "good.json");
    const scored = await run("score.ts", [out, "--tasks", tasks, "--json", report]);
    expect(scored.code, scored.stderr).toBe(0);
    expect(scored.stdout).toContain("| good |");
    expect(scored.stdout).toContain("| `echo-ping` | lookup | pass |");
    const json = JSON.parse(readFileSync(report, "utf-8")) as { summary: { pass: number }; tasks: Array<{ calls: unknown[]; answer: string }> };
    expect(json.summary.pass).toBe(1);
    expect(json.tasks[0]).toMatchObject({ calls: [{ name: "fx__echo", args: { text: "ping" }, isError: false, rejected: false }], answer: "The fixture returned ping." });
  }, 60_000);

  it("RED LEG: the same run with a wrong answer scores 1, so does a void one; a missing trace scores 2; a used directory is refused", async () => {
    finalAnswer = "The fixture returned pong.";
    const out = join(dir, "wrong");
    expect((await run("run.ts", ["--config", config, "--tasks", tasks, "--out", out, "--label", "wrong"])).code).toBe(0);
    const scored = await run("score.ts", [out, "--tasks", tasks]);
    expect(scored.code).toBe(1);
    expect(scored.stdout).toContain("**FAIL** (answer)");
    expect(scored.stderr).toContain("echo-ping: fail: answer does not state fx__echo echoed");

    expect((await run("run.ts", ["--config", config, "--tasks", tasks, "--out", out])).code).toBe(2);

    const expectsError = join(dir, "expects-error.json");
    const task = (JSON.parse(readFileSync(tasks, "utf-8")) as { tasks: Array<Record<string, unknown>> }).tasks[0]!;
    writeFileSync(expectsError, JSON.stringify({ tasks: [{ ...task, kind: "failure", expectError: true, answer: { match: ["."] } }] }));
    const voided = await run("score.ts", [out, "--tasks", expectsError]);
    expect(voided.code, "a void task is not a green run").toBe(1);
    expect(voided.stdout).toContain("| `echo-ping` | failure | void |");

    unlinkSync(join(out, "echo-ping.jsonl"));
    expect((await run("score.ts", [out, "--tasks", tasks])).code).toBe(2);
    expect((await run("score.ts", [join(dir, "no-such-run"), "--tasks", tasks])).code).toBe(2);
  }, 60_000);

  it("RED LEG: unusable arguments exit 2 before anything runs: a missing or empty task file, a fractional timeout, a used directory", async () => {
    const missing = await run("run.ts", ["--config", config, "--tasks", join(dir, "no-such-tasks.json"), "--out", join(dir, "a1")]);
    expect(missing.code, missing.stderr).toBe(2);
    const empty = join(dir, "empty-tasks.json");
    writeFileSync(empty, JSON.stringify({ tasks: [] }));
    expect((await run("run.ts", ["--config", config, "--tasks", empty, "--out", join(dir, "a2")])).code).toBe(2);
    expect(existsSync(join(dir, "a2", "run.json"))).toBe(false);
    expect((await run("run.ts", ["--config", config, "--tasks", tasks, "--only", ",", "--out", join(dir, "a3")])).code).toBe(2);
    expect((await run("run.ts", ["--config", config, "--tasks", tasks, "--timeout-ms", "0.5", "--out", join(dir, "a4")])).code).toBe(2);
    const used = join(dir, "a5");
    mkdirSync(used);
    writeFileSync(join(used, "notes.txt"), "x");
    const refused = await run("run.ts", ["--config", config, "--tasks", tasks, "--out", used]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("not empty");

    const scoreDir = join(dir, "a6");
    mkdirSync(scoreDir);
    writeFileSync(join(scoreDir, "run.json"), JSON.stringify({ label: "x", model: "m", startedAt: "", tasks: {} }));
    expect((await run("score.ts", [scoreDir, "--tasks", empty])).code, "an empty task set is not a green run").toBe(2);
  }, 60_000);

  it("RED LEG: a task that breaks partway keeps the manifest of the tasks before it", async () => {
    finalAnswer = "The fixture returned ping.";
    const out = join(dir, "partial");
    const two = join(dir, "two-tasks.json");
    const task = (JSON.parse(readFileSync(tasks, "utf-8")) as { tasks: Array<Record<string, unknown>> }).tasks[0]!;
    writeFileSync(two, JSON.stringify({ tasks: [task, { ...task, id: "second" }] }));
    // a directory where the second trace must go makes its rename fail
    blockOnRequest = join(out, "second.jsonl");
    const ran = await run("run.ts", ["--config", config, "--tasks", two, "--out", out]);
    blockOnRequest = "";
    expect(ran.code, ran.stderr).toBe(1);
    const manifest = JSON.parse(readFileSync(join(out, "run.json"), "utf-8")) as { tasks: Record<string, string> };
    expect(manifest.tasks).toEqual({ "echo-ping": "echo-ping.jsonl" });
    expect(ran.stdout).toMatch(/second: .*failed/);
  }, 60_000);

  it("RED LEG: a health check that never answers gives up at the deadline", async () => {
    const { comeUp } = await import("../eval/run.js");
    const silent = createServer(() => { /* never answers */ });
    silent.listen(0, "127.0.0.1");
    await once(silent, "listening");
    const port = (silent.address() as { port: number }).port;
    const began = Date.now();
    const result = await Promise.race([
      comeUp(() => `[mcp-chat] http://127.0.0.1:${port}\n`, () => false, 1_000),
      new Promise((done) => setTimeout(() => done("still waiting"), 8_000)),
    ]);
    silent.closeAllConnections();
    silent.close();
    expect(result).toBeNull();
    expect(Date.now() - began).toBeLessThan(5_000);
  }, 20_000);

  it("RED LEG: a run stops before any question when a server the tasks need is not up", async () => {
    const other = join(dir, "other-tasks.json");
    writeFileSync(other, JSON.stringify({ tasks: [{ id: "x", server: "housing", kind: "lookup", question: "q", answer: { match: ["x"] } }] }));
    const ran = await run("run.ts", ["--config", config, "--tasks", other, "--out", join(dir, "gated")]);
    expect(ran.code).toBe(2);
    expect(ran.stderr).toContain("not up: housing");
  }, 60_000);
});
