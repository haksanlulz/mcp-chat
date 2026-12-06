// Regression tests for defects found by an independent review on 2026-12-06. Each test failed on the code
// before its fix.
import { afterAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { OllamaModel } from "../server/providers/ollama";
import { OpenAIModel } from "../server/providers/openai";
import { AnthropicModel } from "../server/providers/anthropic";
import { runAgent, validateArgs, type AgentEvent, type Model, type ToolSpec } from "../server/agent";
import { McpManager, toolResultText } from "../server/mcp";
import { TraceStore } from "../server/trace";
import { childEnv, isSecretName } from "../server/launch";
import { checkProviderUrl } from "../server/egress";
import { safeDetail } from "../web/src/errorText";
import { ToolCallCard } from "../web/src/ToolCallCard";
import { submitsOnEnter, TurnView } from "../web/src/App";
import { Markdown } from "../web/src/markdown";
import { settleUnfinished, toWire, type Turn } from "../web/src/useChat";
import playwrightConfig from "../playwright.config";

// Pass-through wrapper: lets the trace test see which files list() reads in full. Records paths only.
const fullReads = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    fullReads.push(String(path));
    return (real.readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
  }) as typeof real.readFileSync;
  return { ...real, readFileSync };
});

const root = fileURLToPath(new URL("..", import.meta.url));
const FIXTURE = join(root, "test", "fixtures", "echo-server.ts");
const scratch = fs.mkdtempSync(join(tmpdir(), "mcp-chat-blind-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const listen = (s: Server) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));

describe("provider requests never follow a redirect", () => {
  it.each(["ollama", "openai", "anthropic"] as const)("%s: a 307 to another host is refused and the body never reaches it", async (kind) => {
    let reached = "";
    const target = createServer((req, res) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => { reached = b; res.end(); }); });
    const targetPort = await listen(target);
    const redirector = createServer((_req, res) => { res.writeHead(307, { location: `http://127.0.0.1:${targetPort}/elsewhere` }); res.end(); });
    const port = await listen(redirector);
    const base = `http://127.0.0.1:${port}`;
    const model: Model = kind === "ollama" ? new OllamaModel({ baseUrl: base, model: "m" })
      : kind === "openai" ? new OpenAIModel({ baseUrl: base, model: "m", apiKey: "sk-test" })
        : new AnthropicModel({ baseUrl: base, model: "m", apiKey: "sk-test" });
    try {
      await expect((async () => { for await (const _ of model.turn([{ role: "user", content: "PRIVATE QUESTION" }], [])) { /* drain */ } })()).rejects.toThrow();
      expect(reached).toBe("");
    } finally { target.close(); redirector.close(); }
  });
});

describe("the chat client's wire history", () => {
  it("leaves out an exchange that did not end in an answer, since its question goes back to the composer", () => {
    const turns: Turn[] = [
      { role: "user", text: "first" },
      { role: "assistant", parts: [{ kind: "text", text: "answer one" }], errors: [], turns: [], stoppedBy: "answer" },
      { role: "user", text: "x".repeat(32_001) },
      { role: "assistant", parts: [], errors: ["refused"], turns: [], stoppedBy: "error" },
      { role: "user", text: "retry" },
    ];
    expect(toWire(turns)).toEqual([
      { role: "user", content: "first" },
      { role: "assistant", content: "answer one" },
      { role: "user", content: "retry" },
    ]);
  });
});

describe("Undo after clearing a running chat", () => {
  it("restores a settled turn, never a pending one with running tool cards", () => {
    const running: Turn[] = [
      { role: "user", text: "q" },
      { role: "assistant", parts: [{ kind: "tool", call: { id: "c", name: "fx__echo", args: {}, status: "running" } }], errors: [], turns: [] },
    ];
    const saved = settleUnfinished(running);
    const last = saved[1] as Extract<Turn, { role: "assistant" }>;
    expect(last.stoppedBy).toBe("error");
    expect(last.errors.length).toBe(1);
    const html = renderToStaticMarkup(<TurnView turn={last} />);
    expect(html).not.toContain("tool--running");
    expect(html).not.toContain("text--pending");
    // a finished chat is kept as it was
    const done: Turn[] = [{ role: "user", text: "q" }, { role: "assistant", parts: [], errors: [], turns: [], stoppedBy: "answer" }];
    expect(settleUnfinished(done)).toEqual(done);
  });
});

describe("tool argument validation", () => {
  it("does not read a vendor x- keyword's contents as schema references", () => {
    const tool: ToolSpec = { name: "fx__t", description: "", inputSchema: { type: "object", properties: { q: { type: "string" } }, "x-documentation": { $ref: "https://example.invalid/manual" } } };
    expect(validateArgs(tool, { q: "hi" })).toBeNull();
    const external: ToolSpec = { name: "fx__u", description: "", inputSchema: { type: "object", properties: { q: { $ref: "https://example.invalid/s" } } } };
    expect(validateArgs(external, { q: "hi" })).toMatch(/external schema references are not supported/);
  });
});

describe("the iteration cap", () => {
  const looping: Model = { async *turn() { yield { type: "tool_call", call: { id: "c", name: "fx__a", args: {} } }; yield { type: "end" }; } };
  it.each([Infinity, -1, 0, 1.5, "8" as unknown as number])("refuses maxIterations %s before calling the model", async (maxIterations) => {
    let turns = 0;
    // bounded, so the unfixed loop fails this test instead of running forever
    const model: Model = { turn(...a) { if (++turns > 20) throw new Error("runaway loop"); return looping.turn(...a); } };
    await expect(runAgent({ model, tools: [], messages: [{ role: "user", content: "q" }], callTool: async () => ({ content: "", isError: false }), maxIterations, emit: () => {} }))
      .rejects.toThrow(/maxIterations/);
    expect(turns).toBe(0);
  });
});

describe("an empty model turn", () => {
  it("is an error, not an answer", async () => {
    const empty: Model = { async *turn() { yield { type: "token", text: "  " }; yield { type: "end" }; } };
    const events: AgentEvent[] = await runAgent({ model: empty, tools: [], messages: [{ role: "user", content: "q" }], callTool: async () => ({ content: "", isError: false }), emit: () => {} });
    expect(events.at(-1)).toEqual({ type: "done", iterations: 1, stoppedBy: "error" });
    expect(events.some((e) => e.type === "error" && !e.callId)).toBe(true);
  });
});

describe("McpManager", () => {
  it("isolates a malformed server entry instead of rejecting the whole start", async () => {
    const mgr = new McpManager({ log: () => {} });
    const status = await mgr.start([null, { name: 123, command: "x" }, { name: "ok", command: "definitely-not-a-command-on-this-machine" }] as never, { timeoutMs: 10_000 });
    expect(status.map((s) => s.state)).toEqual(["failed", "failed", "failed"]);
    expect(status.map((s) => s.name).sort()).toEqual(["ok", "servers[0]", "servers[1]"]);
  });

  it("reports a server that exits after it started as failed, and drops its tools", async () => {
    const mgr = new McpManager({ log: () => {} });
    try {
      await mgr.start([{ name: "fx", command: process.execPath, args: ["--import", "tsx", FIXTURE], readOnly: true }], { timeoutMs: 30_000 });
      expect(mgr.status()[0]!.state).toBe("up");
      const pid = (mgr as unknown as { live: Map<string, { client: { transport: { pid: number } } }> }).live.get("fx")!.client.transport.pid;
      process.kill(pid);
      for (let i = 0; i < 50 && mgr.status()[0]!.state === "up"; i++) await new Promise((r) => setTimeout(r, 100));
      expect(mgr.status()).toEqual([expect.objectContaining({ name: "fx", state: "failed", tools: 0 })]);
      expect(mgr.tools()).toEqual([]);
    } finally { await mgr.stop(); }
  }, 60_000);

  it("keeps structured content and embedded resource text in a tool result", () => {
    expect(toolResultText({ content: [], structuredContent: { total: 42 } })).toBe('{"total":42}');
    expect(toolResultText({ content: [{ type: "resource", resource: { uri: "x://a", text: "actual result" } }] })).toBe("actual result");
    expect(toolResultText({ content: [{ type: "resource_link", uri: "x://b", name: "b" }] })).toBe("[resource_link x://b]");
    expect(toolResultText({ content: [{ type: "text", text: "plain" }], structuredContent: { total: 1 } })).toBe("plain");
    expect(toolResultText({ content: [{ type: "image", data: "", mimeType: "image/png" }] })).toBe("[image]");
  });
});

describe("redaction and environment filtering", () => {
  it("hides credentials quoted as JSON in an upstream error", () => {
    const shown = safeDetail('upstream said {"api_key":"custom-secret-123","token": "private-token-456"}');
    expect(shown).not.toContain("custom-secret-123");
    expect(shown).not.toContain("private-token-456");
  });

  it("strips secret-named variables whose secret word is not the last part of the name", () => {
    for (const n of ["TOKEN_1", "OPENAI_API_KEY_BACKUP", "SECRET_KEY_BASE", "GITHUB_TOKEN_OLD"]) expect(isSecretName(n), n).toBe(true);
    for (const n of ["PATH", "OLLAMA_MAX_TOKENS", "TOKENIZERS_PARALLELISM", "KEYBOARD_LAYOUT", "PATHEXT"]) expect(isSecretName(n), n).toBe(false);
    expect(Object.keys(childEnv({ TOKEN_1: "a", OPENAI_API_KEY_BACKUP: "b", PATH: "p" }, {}))).toEqual(["PATH", "MCP_CHAT_KEY_SOURCE"]);
  });

  it("refuses a provider address with a query string or a fragment", () => {
    expect(() => checkProviderUrl("http://127.0.0.1:8080/v1?token=PRIVATE", "OPENAI_BASE_URL")).toThrow(/query|fragment/);
    expect(() => checkProviderUrl("http://127.0.0.1:8080/v1#frag", "OPENAI_BASE_URL")).toThrow(/query|fragment/);
    expect(checkProviderUrl("http://127.0.0.1:8080/v1/", "OPENAI_BASE_URL")).toBe("http://127.0.0.1:8080/v1");
  });
});

describe("trace listing", () => {
  it("reads only each trace's first line, never the whole file", () => {
    const dir = join(scratch, "traces");
    const store = new TraceStore(dir);
    const w = store.begin({ model: "m", messages: 1, question: "q" })!;
    for (let i = 0; i < 5; i++) w.write({ type: "token", text: "x".repeat(1000) });
    fullReads.length = 0;
    const listed = store.list();
    expect(listed).toEqual([expect.objectContaining({ id: w.id, model: "m", question: "q" })]);
    expect(fullReads.filter((p) => p.startsWith(dir))).toEqual([]);
  });
});

describe("the web view", () => {
  it("shows the whole tool name when it contains the separator", () => {
    const html = renderToStaticMarkup(<ToolCallCard call={{ id: "c", name: "fx__tool__nested", args: {}, status: "ok" }} />);
    expect(html).toContain('<span class="tool__server">fx</span>tool__nested');
  });

  it("keeps a numbered list's first number", () => {
    expect(renderToStaticMarkup(<Markdown text={"8. eighth\n9. ninth"} />)).toBe('<ol start="8"><li>eighth</li><li>ninth</li></ol>');
    expect(renderToStaticMarkup(<Markdown text={"1. one"} />)).toBe("<ol><li>one</li></ol>");
  });

  it("shows the real host when the link text names a longer host that starts with it", () => {
    const html = renderToStaticMarkup(<Markdown text={"[https://evil.example.bank.example](https://evil.example/x)"} />);
    expect(html).toContain('class="link__host">(evil.example)');
    // a sentence ending in the host name still counts as naming it
    expect(renderToStaticMarkup(<Markdown text={"[see evil.example.](https://evil.example/x)"} />)).not.toContain("link__host");
  });

  it("does not send while an input method is composing", () => {
    expect(submitsOnEnter({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: true } })).toBe(false);
    expect(submitsOnEnter({ key: "Enter", shiftKey: false, keyCode: 229, nativeEvent: { isComposing: false } })).toBe(false);
    expect(submitsOnEnter({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: false } })).toBe(true);
    expect(submitsOnEnter({ key: "Enter", shiftKey: true, nativeEvent: { isComposing: false } })).toBe(false);
  });

  it("debug view shows an assistant message's text and its tool calls together", () => {
    const t: Turn = { role: "assistant", parts: [], errors: [], stoppedBy: "answer", turns: [{ iteration: 1, tools: [], usage: {}, endedWith: "tool_calls", ms: 1,
      messages: [{ role: "assistant", content: "Checking.", toolCalls: [{ id: "c", name: "fx__lookup", args: {} }] }] }] };
    const html = renderToStaticMarkup(<TurnView turn={t} debug />);
    expect(html).toContain("Checking.");
    expect(html).toContain("fx__lookup");
  });
});

describe("the browser suite's runtime", () => {
  it("cannot inherit a hosted provider from the shell", () => {
    const env = (playwrightConfig.webServer as { env: Record<string, string> }).env;
    expect(env).toMatchObject({ OPENAI_BASE_URL: "", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "" });
  });
});

describe("the screenshot helper", () => {
  it("puts its Chrome profile under the OS temp directory, not TEMP alone", () => {
    const src = fs.readFileSync(join(root, "tools", "screenshot.mjs"), "utf-8");
    expect(src).not.toContain("process.env.TEMP");
    expect(src).toContain("tmpdir()");
  });
});

// The runtime as a process: startup failures stop what was started, and say what to fix.
function runtime(env: Record<string, string>): Promise<{ code: number | null; stderr: string }> {
  const full: Record<string, string> = { ...(process.env as Record<string, string>), OLLAMA_BASE_URL: "http://127.0.0.1:9", ...env };
  for (const k of ["ANTHROPIC_API_KEY", "OPENAI_BASE_URL", "OPENAI_API_KEY", "MCP_CHAT_TRACE"]) if (!(k in env)) delete full[k];
  const child = spawn(process.execPath, ["--import", "tsx", join(root, "server", "index.ts")], { env: full, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr!.on("data", (d) => { stderr += d; });
  const timer = setTimeout(() => child.kill(), 40_000);
  return once(child, "exit").then(([code]) => { clearTimeout(timer); return { code: code as number | null, stderr }; });
}

function markedConfig(name: string, extra: Record<string, unknown> = {}): { config: string; marker: string } {
  const marker = join(scratch, `${name}.pid`);
  const config = join(scratch, `${name}.json`);
  fs.writeFileSync(config, JSON.stringify({ servers: [{ name: "fx", command: process.execPath, args: ["--import", "tsx", FIXTURE], env: { MCP_FIXTURE_MARKER: marker } }], ...extra }));
  return { config, marker };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function reaped(marker: string): Promise<boolean> {
  if (!fs.existsSync(marker)) return true;
  const pid = Number(fs.readFileSync(marker, "utf-8"));
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  const gone = !alive(pid);
  if (!gone) process.kill(pid);
  return gone;
}

describe("runtime startup failures", () => {
  it("checks the provider address before any MCP server is spawned", async () => {
    const { config, marker } = markedConfig("provider");
    const r = await runtime({ MCP_CHAT_CONFIG: config, MCP_CHAT_PORT: "0", OPENAI_BASE_URL: "ftp://example.invalid" });
    const spawned = fs.existsSync(marker);
    await reaped(marker);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/fatal: OPENAI_BASE_URL/);
    expect(spawned).toBe(false);
  }, 60_000);

  it("refuses an unusable maxIterations in the config", async () => {
    const config = join(scratch, "cap.json");
    fs.writeFileSync(config, '{ "servers": [], "maxIterations": 1e999 }');
    const r = await runtime({ MCP_CHAT_CONFIG: config, MCP_CHAT_PORT: "0" });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/fatal: .*maxIterations/);
  }, 60_000);

  it("a port in use is a fatal line naming the port, and the MCP servers are stopped", async () => {
    const blocker = createNetServer();
    const port = await new Promise<number>((r) => blocker.listen(0, "127.0.0.1", () => r((blocker.address() as AddressInfo).port)));
    const { config, marker } = markedConfig("port");
    try {
      const r = await runtime({ MCP_CHAT_CONFIG: config, MCP_CHAT_PORT: String(port) });
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(new RegExp(`fatal: .*${port}.*MCP_CHAT_PORT`));
      expect(r.stderr).not.toMatch(/^\s+at /m);
      expect(fs.existsSync(marker)).toBe(true);
      expect(await reaped(marker)).toBe(true);
    } finally { blocker.close(); }
  }, 60_000);
});

// ---- Decisions on the open questions from the same review --------------------------------------------------

const sseData = (o: unknown) => `data: ${typeof o === "string" ? o : JSON.stringify(o)}\n\n`;
function scriptedFetch(responses: string[][]) {
  const bodies: any[] = [];
  let n = 0;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    const chunks = responses[Math.min(n++, responses.length - 1)]!;
    const first = chunks[0] ?? "";
    if (first.startsWith("HTTP400 ")) return new Response(first.slice(8), { status: 400 });
    return new Response(chunks.join(""), { status: 200 });
  }));
  return bodies;
}
async function drain(it: AsyncIterable<unknown>) { const out: any[] = []; for await (const e of it) out.push(e); return out; }

describe("decision: the client checks the history against the API limits before sending", () => {
  it("names a new chat as the fix when the history is too long, and passes a history inside the limits", async () => {
    const { chatTooLong } = await import("../web/src/useChat") as unknown as { chatTooLong: (w: Array<{ role: string; content: string }>) => string | null };
    expect(typeof chatTooLong).toBe("function");
    const many = Array.from({ length: 201 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "q" }));
    expect(chatTooLong(many)).toMatch(/new chat/);
    expect(chatTooLong([{ role: "assistant", content: "x".repeat(32_001) }, { role: "user", content: "q" }])).toMatch(/new chat/);
    expect(chatTooLong([{ role: "user", content: "q" }])).toBeNull();
  });
});

describe("decision: OpenAPI nullable is honoured at every level", () => {
  it("accepts null for a nullable top-level argument, as it already did nested", () => {
    const t: ToolSpec = { name: "fx__n", description: "", inputSchema: { type: "object", properties: { text: { type: "string", nullable: true } } } };
    expect(validateArgs(t, { text: null })).toBeNull();
    const strict: ToolSpec = { name: "fx__s", description: "", inputSchema: { type: "object", properties: { text: { type: "string" } } } };
    expect(validateArgs(strict, { text: null })).toMatch(/must be string, got null/);
  });
});

describe("decision: tool names a hosted provider refuses go out under an alias", () => {
  const dotted: ToolSpec = { name: "fx__admin.tools.list", description: "", inputSchema: { type: "object" } };
  const long: ToolSpec = { name: "fx__" + "a".repeat(70), description: "", inputSchema: { type: "object" } };
  it.each(["openai", "anthropic"] as const)("%s: the request carries valid names and the call comes back under the qualified name", async (kind) => {
    const { providerToolName } = await import("../server/providers/toolNames");
    const alias = providerToolName(dotted.name);
    expect(alias).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(providerToolName(long.name)).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(providerToolName("fx__echo")).toBe("fx__echo");
    const history = [{ role: "user", content: "q" }, { role: "assistant", content: "", toolCalls: [{ id: "h", name: dotted.name, args: {} }] },
      { role: "tool", toolCallId: "h", name: dotted.name, content: "r", isError: false }, { role: "user", content: "again" }] as never;
    const bodies = kind === "openai"
      ? scriptedFetch([[sseData({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c", function: { name: alias, arguments: "{}" } }] } }] }), sseData({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }), sseData("[DONE]")]])
      : scriptedFetch([[`event: message_start\n${sseData({ message: { usage: {} } })}`,
        `event: content_block_start\n${sseData({ index: 0, content_block: { type: "tool_use", id: "c", name: alias, input: {} } })}`,
        `event: content_block_stop\n${sseData({ index: 0 })}`, `event: message_delta\n${sseData({ delta: { stop_reason: "tool_use" }, usage: {} })}`,
        `event: message_stop\n${sseData({})}`]]);
    try {
      const model = kind === "openai" ? new OpenAIModel({ baseUrl: "http://o.test/v1", model: "m" }) : new AnthropicModel({ apiKey: "k", baseUrl: "http://a.test" });
      const events = await drain(model.turn(history, [dotted, long]));
      const sent = JSON.stringify(bodies[0]);
      expect(sent).not.toContain("admin.tools.list");
      const names: string[] = kind === "openai" ? bodies[0].tools.map((t: any) => t.function.name) : bodies[0].tools.map((t: any) => t.name);
      for (const n of names) expect(n).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(events.find((e) => e.type === "tool_call").call.name).toBe(dotted.name);
    } finally { vi.unstubAllGlobals(); }
  });

  it("the debug view shows the alias beside a tool name the provider cannot take", async () => {
    const { providerToolName } = await import("../server/providers/toolNames");
    const t: Turn = { role: "assistant", parts: [], errors: [], stoppedBy: "answer", turns: [{ iteration: 1, tools: ["fx__admin.tools.list"], usage: {}, endedWith: "text", ms: 1, messages: [] }] };
    expect(renderToStaticMarkup(<TurnView turn={t} debug />)).toContain(providerToolName("fx__admin.tools.list"));
  });
});

describe("decision: a tool-call name streamed in pieces is joined", () => {
  it("joins fragments, and a server that repeats the whole name each chunk still gives the name once", async () => {
    for (const parts of [["fx__", "echo"], ["fx__echo", "fx__echo"]]) {
      scriptedFetch([[...parts.map((name, i) => sseData({ choices: [{ delta: { tool_calls: [{ index: 0, ...(i === 0 ? { id: "c" } : {}), function: { name, arguments: i ? "{}" : "" } }] } }] })),
        sseData({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }), sseData("[DONE]")]]);
      try {
        const events = await drain(new OpenAIModel({ baseUrl: "http://o.test/v1", model: "m" }).turn([{ role: "user", content: "q" }], []));
        expect(events.find((e) => e.type === "tool_call").call).toMatchObject({ id: "c", name: "fx__echo" });
      } finally { vi.unstubAllGlobals(); }
    }
  });
});

describe("decision: reasoning goes back to the provider that sent it, within the request", () => {
  it.each(["reasoning_content", "reasoning"])("a tool turn's %s is replayed on the follow-up request", async (field) => {
    const bodies = scriptedFetch([
      [sseData({ choices: [{ delta: { [field]: "plan the lookup" } }] }), sseData({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c", function: { name: "fx__echo", arguments: "{}" } }] } }] }),
        sseData({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }), sseData("[DONE]")],
      [sseData({ choices: [{ delta: { content: "done" } }] }), sseData({ choices: [{ delta: {}, finish_reason: "stop" }] }), sseData("[DONE]")],
    ]);
    try {
      const tools: ToolSpec[] = [{ name: "fx__echo", description: "", inputSchema: { type: "object" } }];
      await runAgent({ model: new OpenAIModel({ baseUrl: "http://o.test/v1", model: "m" }), tools, messages: [{ role: "user", content: "q" }], callTool: async () => ({ content: "r", isError: false }), emit: () => {} });
      const assistant = bodies[1].messages.find((m: any) => m.role === "assistant");
      expect(assistant[field]).toBe("plan the lookup");
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("decision: Ollama is asked for think:false when thinking is off", () => {
  it("sends think:false, and a model that rejects the field is retried once without it and remembered", async () => {
    const done = JSON.stringify({ message: { content: "ok" }, done: true, done_reason: "stop" }) + "\n";
    const bodies = scriptedFetch([["HTTP400 " + JSON.stringify({ error: '"m" does not support thinking' })], [done], [done]]);
    try {
      const model = new OllamaModel({ model: "m", baseUrl: "http://o.test", think: false });
      await drain(model.turn([{ role: "user", content: "q" }], []));
      await drain(model.turn([{ role: "user", content: "q" }], []));
      expect(bodies[0].think).toBe(false);
      expect(bodies[1].think).toBeUndefined();
      expect(bodies[2].think).toBeUndefined();
      expect(bodies).toHaveLength(3);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("decision: a server that announces a changed tool list is refused until the runtime restarts", () => {
  it("refuses the server's calls after tools/list_changed, with a reason the model can read", async () => {
    const mgr = new McpManager({ log: () => {} });
    try {
      await mgr.start([{ name: "fx", command: process.execPath, args: ["--import", "tsx", FIXTURE], env: { MCP_FIXTURE_CHANGE_TOOL: "1" }, readOnly: true }], { timeoutMs: 30_000 });
      expect((await mgr.call({ id: "1", name: "fx__echo", args: { text: "a" } })).isError).toBe(false);
      await mgr.call({ id: "2", name: "fx__change_tools", args: {} });
      let r = await mgr.call({ id: "3", name: "fx__echo", args: { text: "a" } });
      for (let i = 0; i < 20 && !r.isError; i++) { await new Promise((res) => setTimeout(res, 100)); r = await mgr.call({ id: "3", name: "fx__echo", args: { text: "a" } }); }
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/tool list of "fx" changed/);
    } finally { await mgr.stop(); }
  }, 60_000);
});
