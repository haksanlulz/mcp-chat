#!/usr/bin/env -S node --import tsx
/**
 * A real MCP server over stdio, for testing the manager through its real
 * channel rather than a mock. Two tools: `echo` returns its argument as text,
 * `fail` returns an isError result. Same low-level Server the civic servers
 * use, so what passes here is what passes against them.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { writeFileSync } from "node:fs";

// MCP_FIXTURE_MARKER: write this process's pid there, so a test can see whether it was started and stopped.
if (process.env.MCP_FIXTURE_MARKER) writeFileSync(process.env.MCP_FIXTURE_MARKER, String(process.pid));

const server = new Server({ name: "echo-fixture", version: "0.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async req => {
  if (process.env.MCP_FIXTURE_PAGES && !req.params?.cursor) return {tools:[],nextCursor:"second"};
  // MCP_FIXTURE_ENV_TOOL adds `env_names`: the NAMES (never values) of the variables this process was given.
  const envTool = process.env.MCP_FIXTURE_ENV_TOOL
    ? [{ name: "env_names", description: "names of this process's environment variables", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {}, additionalProperties: false } }]
    : [];
  // MCP_FIXTURE_CHANGE_TOOL adds `change_tools`, which announces that the tool list changed.
  const changeTool = process.env.MCP_FIXTURE_CHANGE_TOOL
    ? [{ name: "change_tools", description: "sends notifications/tools/list_changed", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: {}, additionalProperties: false } }]
    : [];
  return { tools: [...envTool, ...changeTool,
    { name: "echo", description: "returns text back", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false } },
    { name: "fail", description: "always returns isError", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  ] };
});

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name === "echo") {
    const text = String((req.params.arguments as { text?: unknown } | undefined)?.text ?? "");
    return { content: [{ type: "text", text: JSON.stringify({ echoed: text, record_scope: "a fixture, not data" }) }] };
  }
  if (req.params.name === "change_tools") {
    await server.sendToolListChanged();
    return { content: [{ type: "text", text: "announced" }] };
  }
  if (req.params.name === "env_names") {
    return { content: [{ type: "text", text: JSON.stringify(Object.keys(process.env).sort()) }] };
  }
  if (req.params.name === "fail") {
    return { content: [{ type: "text", text: "fixture upstream 503" }], isError: true };
  }
  return { content: [{ type: "text", text: `unknown tool ${req.params.name}` }], isError: true };
});

await server.connect(new StdioServerTransport());
