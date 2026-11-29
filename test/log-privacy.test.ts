import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { McpManager } from "../server/mcp";
import { runAgent, validateArgs, type Model } from "../server/agent";
import { statusLine } from "../server/log";

// The planted phone is in the fictional 555-01xx range; it is built from parts so a phone-shape leak scanner does not flag this file itself.
const plants = ["Plantedname Zzyxq", ["+1", "555", "010", "4477"].join(" "), "planted.zzyxq@example.invalid", "4477 Plantedname Ave", "PLANTED-BODY-7c1e"];
const secret = "sk-PLANTED-0000-not-a-real-key";
const text = [...plants, secret].join(" | ");
// A write may be a string or bytes; String() on a Uint8Array gives "80,108,...", which hides the text.
const asText = (chunk: unknown) => (typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = { name: "fx", command: process.execPath, args: ["--import", "tsx", join(root, "test/fixtures/echo-server.ts")] };

function privateLogs(output: string) {
  for (const value of [...plants, secret]) expect(output.toLowerCase()).not.toContain(value.toLowerCase());
  expect(output.replace(/[^0-9]/g, "")).not.toContain("15550104477");
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("ALL-5 planted values in runtime logs", () => {
  it("keeps chat, arbitrary tool arguments, results and upstream failures out of both diagnostic streams", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", secret);
    const captured: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { captured.push(asText(chunk)); return true; });
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { captured.push(asText(chunk)); return true; });
    vi.spyOn(console, "error").mockImplementation((...args) => { captured.push(args.join(" ")); });
    vi.spyOn(console, "warn").mockImplementation((...args) => { captured.push(args.join(" ")); });
    const mgr = new McpManager();
    try {
      await mgr.start([fixture]);
      const tools = mgr.tools();
      expect((await mgr.call({ id: "unknown", name: "fx__" + text, args: { text } })).isError).toBe(true);
      // The runtime forwards arbitrary external schemas; echo's text represents each string argument.
      for (const value of [text, text.toUpperCase(), "15550104477", ["+1", "(555)", "010.4477"].join("-")]) {
        expect((await mgr.call({ id: "ok", name: "fx__echo", args: { text: value } })).content).toContain(value);
        expect((await mgr.call({ id: "refused", name: "fx__fail", args: { text: value } })).isError).toBe(true);
        let turn = 0;
        const model: Model = { async *turn() {
          if (turn++ === 0) yield { type: "tool_call", call: { id: "call", name: "fx__echo", args: { text: value } } };
          else yield { type: "token", text: value };
        } };
        for (const fail of [false, true]) {
          turn = 0;
          const frames = await runAgent({ model, tools, messages: [{ role: "assistant", content: value }, { role: "user", content: value }],
            callTool: fail ? async () => { throw new Error(value); } : (call) => mgr.call(call), emit: () => {} });
          expect(frames.some((f) => f.type === "tool_result" && f.isError === fail)).toBe(true);
        }
      }
      expect(captured.join("")).toContain('"event":"tool_refused"');
      privateLogs(captured.join(""));
    } finally { await mgr.stop(); }
  }, 30_000);

  it("keeps untrusted schema warnings and failed-server diagnostics private", () => {
    const captured: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { captured.push(asText(chunk)); return true; });
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { captured.push(asText(chunk)); return true; });
    vi.spyOn(console, "error").mockImplementation((...args) => { captured.push(args.join(" ")); });
    vi.spyOn(console, "warn").mockImplementation((...args) => { captured.push(args.join(" ")); });
    for (const additionalProperties of [true, false]) {
      expect(validateArgs({ name: "fx__query", description: "", inputSchema: { type: "object", properties: { text: { type: "string", format: text } }, additionalProperties } }, { text })).toBeNull();
    }
    captured.push(statusLine({ name: "fx", state: "failed", tools: 0, error: text }));
    privateLogs(captured.join(""));
  });

  it("captures startup, successful and rejected HTTP chat, request guards and environment keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-chat-privacy-"));
    let child: ChildProcess | undefined;
    let output = "";
    try {
      const config = join(dir, "config.json");
      writeFileSync(config, JSON.stringify({ servers: [] }));
      // Same fetch seam as provider tests, installed in the HTTP subprocess. No model service needed.
      const provider = join(dir, "provider.mjs");
      writeFileSync(provider, `globalThis.fetch = async (_url, options) => {
        const body = JSON.parse(options.body);
        if (body.messages.at(-1).content.startsWith("FAIL:")) return new Response(body.messages.at(-1).content, {status:503});
        return new Response(JSON.stringify({message:{content:body.messages.at(-1).content},done:true}) + "\\n");
      };`);
      const env: NodeJS.ProcessEnv = { ...process.env, MCP_CHAT_CONFIG: config, MCP_CHAT_PORT: "0", MCP_CHAT_TRACE: "0", OLLAMA_BASE_URL: "http://127.0.0.1:9", OPENAI_API_KEY: secret };
      delete env.ANTHROPIC_API_KEY; delete env.OPENAI_BASE_URL;
      child = spawn(process.execPath, ["--import", "tsx", "--import", pathToFileURL(provider).href, "server/index.ts"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout!.on("data", (d) => { output += d; });
      child.stderr!.on("data", (d) => { output += d; });
      let port = "";
      for (let i = 0; i < 150; i++) {
        port = output.match(/http:\/\/127\.0\.0\.1:(\d+)/)?.[1] ?? "";
        if (port || child.exitCode !== null) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(port, output).not.toBe("");
      const url = `http://127.0.0.1:${port}`;
      const post = (body: unknown) => fetch(url + "/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const success = await post({ messages: [{ role: "assistant", content: text }, { role: "user", content: text }] });
      expect(success.status).toBe(200);
      expect(await success.text()).toContain(text);
      const failed = await post({ messages: [{ role: "assistant", content: text }, { role: "user", content: "FAIL:" + text }] });
      expect(await failed.text()).toContain("model failed");
      for (const messages of [ [{ role: "user", content: text.repeat(400) }], [{ role: text, content: text }], [{ role: "assistant", content: text }] ]) {
        expect((await post({ messages })).status).toBe(400);
      }
      for (const headers of [{ origin: text }, { "sec-fetch-site": text, origin: "https://evil.example" }]) {
        expect((await fetch(url + "/api/tools?query=" + encodeURIComponent(text), { headers })).status).toBe(403);
      }
      expect((await fetch(url + "/" + encodeURIComponent(text), { headers: { origin: "https://evil.example" } })).status).toBe(403);
      await new Promise((r) => setTimeout(r, 100));
      expect(output).toContain('"event":"rejected"');
      expect(output).toContain('"event":"refused"');
      privateLogs(decodeURIComponent(output));
    } finally {
      if (child && child.exitCode === null) { child.kill(); await once(child, "exit"); }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("a fatal startup error still names the setting and the fix, and quotes no planted value (ALL-4 with ALL-5)", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-chat-fatal-"));
    try {
      const config = join(dir, "config.json");
      writeFileSync(config, JSON.stringify({ servers: [] }));
      const cases: [NodeJS.ProcessEnv, RegExp][] = [
        [{ MCP_CHAT_CONFIG: join(dir, "missing-" + encodeURIComponent(plants[0]!) + ".json") }, /copy mcp-chat\.config\.example\.json/],
        [{ MCP_CHAT_CONFIG: config, OPENAI_BASE_URL: "not a url " + text }, /OPENAI_BASE_URL is not an address/],
        [{ MCP_CHAT_CONFIG: config, OPENAI_BASE_URL: "https://unlisted.example/v1?q=" + encodeURIComponent(text) }, /MCP_CHAT_PROVIDER_HOSTS/],
      ];
      for (const [extra, fix] of cases) {
        const env: NodeJS.ProcessEnv = { ...process.env, MCP_CHAT_PORT: "0", MCP_CHAT_TRACE: "0", OPENAI_API_KEY: secret, ...extra };
        delete env.ANTHROPIC_API_KEY; delete env.MCP_CHAT_PROVIDER_HOSTS;
        if (!("OPENAI_BASE_URL" in extra)) delete env.OPENAI_BASE_URL;
        const r = spawnSync(process.execPath, ["--import", "tsx", "server/index.ts"], { cwd: root, env, encoding: "utf8", timeout: 15_000 });
        expect(r.status, r.stderr).toBe(1);
        expect(r.stderr).toMatch(fix);
        privateLogs(decodeURIComponent(r.stdout + r.stderr));
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 45_000);

  it("captures launcher diagnostics with successful and failed secret getters", () => {
    for (const getter of [undefined, [process.execPath, "-e", `process.stdout.write(${JSON.stringify(text)}); process.stderr.write(${JSON.stringify(text)})`], [process.execPath, "-e", `process.stderr.write(${JSON.stringify(text)}); process.exit(1)`]]) {
      const env = { ...process.env, ANTHROPIC_API_KEY: secret, MCP_CHAT_CONFIG: text, MCP_CHAT_SECRET_GET: getter ? JSON.stringify(getter) : "" };
      const r = spawnSync(process.execPath, ["--import", "tsx", "server/launch.ts"], { cwd: root, env, encoding: "utf8", timeout: 15_000 });
      expect(r.status).toBe(getter ? 1 : 2);
      expect(r.stderr).toContain("[mcp-chat]");
      privateLogs(r.stdout + r.stderr);
    }
  }, 30_000);
});

