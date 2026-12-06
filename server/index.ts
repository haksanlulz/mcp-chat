/**
 * HTTP entry point. Three routes, no framework:
 *
 *   GET  /api/health   servers up/failed, provider, model
 *   GET  /api/tools    the qualified tool list the model sees
 *   POST /api/chat     { messages } -> text/event-stream of AgentEvent frames
 *
 * Config: mcp-chat.config.json (see mcp-chat.config.example.json). Provider is
 * chosen by env, first match wins:
 *   OPENAI_BASE_URL set    -> any OpenAI-compatible server (OPENAI_MODEL, OPENAI_API_KEY optional)
 *   ANTHROPIC_API_KEY set  -> Anthropic (ANTHROPIC_MODEL)
 *   otherwise              -> Ollama at OLLAMA_BASE_URL (default 127.0.0.1:11434) with OLLAMA_MODEL
 * MCP_CHAT_PORT overrides 8731. Binds 127.0.0.1 only; this is a local tool.
 *
 * GET / serves the built page (npm run build:web; MCP_CHAT_WEB_DIR overrides dist/web) with a nonce CSP
 * and Trusted Types (server/web.ts). npm run dev:web is the development page, through Vite.
 *
 * Debug surface (this is a testbed):
 *   MCP_CHAT_THINK=1              ask Ollama for the model's reasoning (probed; models without it fall back)
 *   ANTHROPIC_THINKING_BUDGET=N   enable extended thinking on the Anthropic provider with an N-token budget
 *   MCP_CHAT_TRACE=1|<dir>        enable writing request frames to traces/<id>.jsonl
 *   GET  /api/traces              list recent traces
 *   GET  /api/trace/:id           one trace's frames
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkMaxIterations, runAgent, type AgentEvent, type Model } from "./agent.js";
import { BadRequest, parseChatBody, shownError } from "./api.js";
import { McpManager, type ServerConfig } from "./mcp.js";
import { TraceStore } from "./trace.js";
import { logSecurity, oneLine, StartupError, statusLine, type SecurityEvent } from "./log.js";
import { serveWeb } from "./web.js";
import { OllamaModel } from "./providers/ollama.js";
import { AnthropicModel } from "./providers/anthropic.js";
import { OpenAIModel } from "./providers/openai.js";
import { checkProviderUrl } from "./egress.js";

type Config = { servers: ServerConfig[]; system?: string; maxIterations?: number };

function loadConfig(): Config {
  const path = resolve(process.env.MCP_CHAT_CONFIG ?? "mcp-chat.config.json");
  let raw: string;
  try { raw = readFileSync(path, "utf-8"); }
  catch { throw new StartupError("the config file could not be read (MCP_CHAT_CONFIG, default mcp-chat.config.json): copy mcp-chat.config.example.json to mcp-chat.config.json"); }
  let cfg: Config;
  try { cfg = JSON.parse(raw) as Config; }
  catch { throw new StartupError("the config file is not valid JSON (MCP_CHAT_CONFIG, default mcp-chat.config.json)"); }
  if (!Array.isArray(cfg.servers)) throw new StartupError('the config file\'s "servers" must be an array');
  if (cfg.maxIterations !== undefined) {
    try { checkMaxIterations(cfg.maxIterations); }
    catch { throw new StartupError('the config file\'s "maxIterations" must be a whole number from 1 up (default 8)'); }
  }
  return cfg;
}

function pickModel(cfg: Config): { model: Model; label: string } {
  const oai = process.env.OPENAI_BASE_URL && checkProviderUrl(process.env.OPENAI_BASE_URL, "OPENAI_BASE_URL");
  if (oai) {
    const model = process.env.OPENAI_MODEL ?? "gpt-4o-mini";
    const apiKey = process.env.OPENAI_API_KEY;
    return {
      model: new OpenAIModel({ baseUrl: oai, model, ...(apiKey ? { apiKey } : {}), ...(cfg.system ? { system: cfg.system } : {}) }),
      label: `openai-compatible:${model} @ ${oai.replace(/^https?:\/\//, "")}`,
    };
  }
  const key = process.env.ANTHROPIC_API_KEY;
  if (key) {
    const model = process.env.ANTHROPIC_MODEL ?? "claude-sonnet-5";
    const budget = Number(process.env.ANTHROPIC_THINKING_BUDGET ?? 0);
    return {
      model: new AnthropicModel({ apiKey: key, model, ...(cfg.system ? { system: cfg.system } : {}), ...(budget > 0 ? { thinkingBudget: budget } : {}) }),
      label: `anthropic:${model}${budget > 0 ? ` (thinking ${budget})` : ""}`,
    };
  }
  const model = process.env.OLLAMA_MODEL ?? "qwen3-coder:30b";
  const baseUrl = checkProviderUrl(process.env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434", "OLLAMA_BASE_URL");
  const think = process.env.MCP_CHAT_THINK === "1";
  return { model: new OllamaModel({ model, baseUrl, think, ...(cfg.system ? { system: cfg.system } : {}) }), label: `ollama:${model}${think ? " (think)" : ""}` };
}

const MAX_BODY_BYTES = 8 * 1024 * 1024;
async function readJson(req: IncomingMessage): Promise<unknown> {
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    throw new BadRequest(415, "Send the chat as application/json.");
  }
  if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) throw new BadRequest(413, "Chat body exceeds 8 MiB.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req.iterator({ destroyOnReturn: false })) {
    size += c.length;
    if (size > MAX_BODY_BYTES) {
      req.resume();
      throw new BadRequest(413, "Chat body exceeds 8 MiB.");
    }
    chunks.push(c);
  }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new BadRequest(400, "Send valid UTF-8 JSON."); }
}

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  vary: "Sec-Fetch-Site, Origin",
  // ASVS V14.3.2: nothing the API returns is cached (traces hold conversation text). The page sets no-store
  // too; built assets override this with no-cache.
  "cache-control": "no-store",
};

// ASVS V3.5.4: the runtime's own hostname. Browsers resolve every *.localhost name to loopback, and each name
// is a site of its own, unlike 127.0.0.1, which every local tool shares whatever its port. 127.0.0.1 and
// localhost keep working for clients and older bookmarks.
const OWN_HOST = "mcp-chat.localhost";
const LOCAL_HOST = /^(?:localhost|mcp-chat\.localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

/** Only known route templates reach logs; arbitrary path segments may contain personal data. */
function pathOf(req: IncomingMessage): string {
  try {
    const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (["/api/chat", "/api/health", "/api/tools", "/api/traces", "/", "/index.html"].includes(path)) return path;
    if (path.startsWith("/api/trace/")) return "/api/trace/:id";
    return "(other)";
  } catch { return "(unparsable)"; }
}

/** A security event with route, Origin presence and an enumerated Sec-Fetch-Site. */
function requestEvent(req: IncomingMessage, e: Pick<SecurityEvent, "event" | "status" | "reason">): SecurityEvent {
  const origin = req.headers.origin, site = req.headers["sec-fetch-site"];
  return { ...e, method: req.method ?? "", path: pathOf(req), ...(origin ? { origin: "(present)" } : {}),
    ...(typeof site === "string" ? { site: ["same-origin", "same-site", "cross-site", "none"].includes(site) ? site : "(other)" } : {}) };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  // Everything that can refuse the settings runs before any MCP server is spawned, so a bad setting never
  // leaves a server behind.
  const { model, label } = pickModel(cfg);
  const traces = new TraceStore(process.env.MCP_CHAT_TRACE);
  const mcp = new McpManager();
  try {
    await serve(cfg, mcp, model, label, traces);
  } catch (err) {
    await mcp.stop();
    throw err;
  }
}

async function serve(cfg: Config, mcp: McpManager, model: Model, label: string, traces: TraceStore): Promise<void> {
  const status = await mcp.start(cfg.servers);
  for (const s of status) console.error(statusLine(s));
  console.error(`[mcp-chat] model: ${label}`);
  if ((process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY) && process.env.MCP_CHAT_KEY_SOURCE !== "store") {
    console.error("[mcp-chat] the model key came from this shell's environment; npm start reads it from a secret store (README § Keys)");
  }
  console.error(`[mcp-chat] traces: ${traces.dir ?? "off (MCP_CHAT_TRACE=1 to enable)"}`);

  const port = Number(process.env.MCP_CHAT_PORT ?? 8731);
  const webDir = resolve(process.env.MCP_CHAT_WEB_DIR ?? join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "web"));
  const server = createServer(async (req, res) => {
    // App standard WEB-2/WEB-3 (test/http-guard.test.ts): every response, refusals and the event stream
    // included. Everything but the page gets a CSP that allows nothing to load; the page replaces it.
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    try {
      const host = req.headers.host ?? "";
      if (!LOCAL_HOST.test(host)) {
        logSecurity(requestEvent(req, { event: "refused", status: 403, reason: "Local host required." }));
        return json(res, 403, { error: "Local host required." });
      }
      const origin = req.headers.origin;
      // same-site is a page on another localhost port: refused like cross-site (the Vite dev page reaches
      // the API through its own proxy, so the browser sends same-origin)
      const site = req.headers["sec-fetch-site"];
      if ((origin !== undefined && origin !== `http://${host}`) || site === "cross-site" || site === "same-site") {
        logSecurity(requestEvent(req, { event: "refused", status: 403, reason: "Same-origin access required." }));
        return json(res, 403, { error: "Same-origin access required." });
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api/health") {
        return json(res, 200, { ok: true, model: label, servers: mcp.status(), traces: traces.enabled });
      }
      if (req.method === "GET" && url.pathname === "/api/traces") {
        return json(res, 200, { enabled: traces.enabled, traces: traces.list() });
      }
      if (req.method === "GET" && url.pathname.startsWith("/api/trace/")) {
        const frames = traces.read(url.pathname.slice("/api/trace/".length));
        return frames ? json(res, 200, { frames }) : json(res, 404, { error: "no such trace" });
      }
      if (req.method === "GET" && url.pathname === "/api/tools") {
        return json(res, 200, { tools: mcp.tools() });
      }
      if (req.method === "POST" && url.pathname === "/api/chat") {
        const parsed = parseChatBody(await readJson(req));
        if (!parsed.ok) {
          logSecurity(requestEvent(req, { event: "rejected", status: 400, reason: "Invalid chat body." }));
          return json(res, 400, { error: parsed.error });
        }
        const last = parsed.messages[parsed.messages.length - 1]!;
        const trace = traces.begin({ model: label, messages: parsed.messages.length, question: last.content.slice(0, 200) });
        const controller = new AbortController();
        res.once("close", () => { if (!res.writableEnded) controller.abort(); });
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
          ...(trace ? { "x-mcp-chat-trace": trace.id } : {}),
        });
        res.flushHeaders();
        const emit = (e: AgentEvent) => {
          trace?.write(e);
          if (!res.destroyed) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
        };
        await runAgent({
          model, tools: mcp.tools(), messages: parsed.messages, emit,
          signal: controller.signal,
          callTool: (c) => mcp.call(c, controller.signal),
          ...(cfg.maxIterations ? { maxIterations: cfg.maxIterations } : {}),
        });
        return res.end();
      }
      if (serveWeb(webDir, req.method, url.pathname, res)) return;
      json(res, 404, { error: `no route ${req.method} ${url.pathname}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : `non-Error value (${typeof err})`;
      // ASVS V16.3.3 / V16.3.4: a refused body is a rejection; anything else here was not expected.
      logSecurity(err instanceof BadRequest
        ? requestEvent(req, { event: "rejected", status: err.status, reason: message })
        : requestEvent(req, { event: "error", status: res.headersSent ? 200 : 500, reason: message }));
      if (res.destroyed) return;
      const shown = shownError(err);
      if (res.headersSent) {
        res.write(`event: error\ndata: ${JSON.stringify({ type: "error", message: shown })}\n\n`);
        res.write(`event: done\ndata: ${JSON.stringify({ type: "done", iterations: 0, stoppedBy: "error" })}\n\n`);
        res.end();
      } else {
        json(res, err instanceof BadRequest ? err.status : 500, { error: shown });
      }
    }
  });
  // A bind failure (a port in use) is a startup error with its fix, and main() stops the MCP servers.
  // (events.once rejects when the server emits its error event before listening)
  server.listen(port, "127.0.0.1");
  try { await once(server, "listening"); }
  catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EADDRINUSE" || code === "EACCES") {
      throw new StartupError(`port ${port} on 127.0.0.1 is not available: stop what holds it, or set MCP_CHAT_PORT to a free port`);
    }
    throw err;
  }
  const address = server.address();
  if (address && typeof address !== "string") {
    console.error(`[mcp-chat] http://127.0.0.1:${address.port}`);
    console.error(`[mcp-chat] open http://${OWN_HOST}:${address.port}/ in a browser: a site of its own, apart from other local tools`);
  }

  const stop = async () => { await mcp.stop(); server.close(); process.exit(0); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((err) => {
  console.error(err instanceof StartupError
    ? `[mcp-chat] fatal: ${oneLine(err.message)}`
    : "[mcp-chat] fatal: startup failed; check configuration and provider settings");
  process.exit(1);
});
