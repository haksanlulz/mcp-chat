/**
 * OpenAI-compatible provider: POST {baseUrl}/chat/completions with
 * `stream: true` and `tools`. The wire most servers speak — OpenRouter, LM
 * Studio, llama.cpp's server, vLLM, LiteLLM, Ollama's own /v1 — so this is
 * what lets "any model" mean any model, not two vendors.
 *
 * Streaming shape: SSE, each `data:` a chat.completion.chunk whose
 * choices[0].delta carries `content`, and/or `tool_calls` — an array of
 * partial calls keyed by `index`, whose `function.arguments` arrive as JSON
 * fragments over many chunks. A call is complete only at the end of the turn,
 * so tool_call events are emitted then, in index order. `reasoning_content`
 * (DeepSeek, vLLM) or `reasoning` (OpenRouter) deltas are thinking. Usage
 * arrives on a final chunk with empty choices when `stream_options.include_usage`
 * is set; not every server honours it, so its absence is not an error.
 * `data: [DONE]` ends the stream.
 *
 * No SDK, same as the other two providers.
 */
import type { Message, Model, ModelEvent, ToolSpec } from "../agent.js";
import { providerState } from "../agent.js";
import { readSse } from "./stream.js";
import { toolNameMap } from "./toolNames.js";

/** A tool turn's reasoning, kept for the follow-up requests of the same chat request under the field it came in. */
type ReasoningState = { provider: "openai-compatible"; field: "reasoning_content" | "reasoning"; text: string };

export type OpenAIOptions = {
  baseUrl: string;      // e.g. https://openrouter.ai/api/v1 or http://127.0.0.1:8080/v1
  model: string;
  apiKey?: string;      // omitted for local servers that take none
  system?: string;
  maxTokens?: number;
  timeoutMs?: number;
  /** Extra headers some gateways want (OpenRouter's HTTP-Referer / X-Title). */
  headers?: Record<string, string>;
};

type WireMsg =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: Array<{ id: string; type: "function"; function: { name: string; arguments: string } }>; reasoning_content?: string; reasoning?: string }
  | { role: "tool"; tool_call_id: string; content: string };

export class OpenAIModel implements Model {
  private readonly base: string;
  constructor(private readonly opts: OpenAIOptions) {
    this.base = opts.baseUrl.replace(/\/+$/, "");
  }

  async *turn(messages: Message[], tools: ToolSpec[], signal?: AbortSignal): AsyncIterable<ModelEvent> {
    signal?.throwIfAborted();
    const names = toolNameMap(tools.map((t) => t.name));
    const body = {
      model: this.opts.model,
      stream: true,
      stream_options: { include_usage: true },
      ...(this.opts.maxTokens ? { max_tokens: this.opts.maxTokens } : {}),
      messages: toWire(messages, this.opts.system, names.out),
      ...(tools.length ? { tools: tools.map((t) => ({ type: "function", function: { name: names.out(t.name), description: t.description, parameters: t.inputSchema } })) } : {}),
    };
    const headers: Record<string, string> = { "content-type": "application/json", ...(this.opts.headers ?? {}) };
    if (this.opts.apiKey) headers.authorization = `Bearer ${this.opts.apiKey}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs ?? 120_000);
    const requestSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
    const started = Date.now();
    let res: Response;
    try {
      // redirect: "error": the address was checked at startup (server/egress.ts); a redirect would carry the
      // conversation and the key to a host nobody checked.
      res = await fetch(`${this.base}/chat/completions`, { method: "POST", headers, body: JSON.stringify(body), signal: requestSignal, redirect: "error" });
    } catch (err) {
      clearTimeout(timer);
      throw new Error(`OpenAI-compatible endpoint unreachable at ${this.base}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!res.ok || !res.body) {
      let text: string;
      try { text = await res.text().catch(() => ""); }
      finally { clearTimeout(timer); }
      throw new Error(`${this.base}/chat/completions returned HTTP ${res.status}${text ? `: ${text.slice(0, 300)}` : ""}`);
    }

    // partial tool calls by index; complete only when the stream ends
    const pending = new Map<number, { id: string; name: string; args: string }>();
    let promptTokens: number | undefined;
    let outputTokens: number | undefined;
    let complete = false;
    let finish: string | undefined;
    let reasoningText = "";
    let reasoningField: ReasoningState["field"] = "reasoning_content";
    try {
      for await (const { data } of readSse(res.body, requestSignal)) {
        if (data === "[DONE]") { complete = true; break; }
        let chunk: any;
        try { chunk = JSON.parse(data); }
        catch { throw new Error(`OpenAI-compatible stream sent a non-JSON frame: ${data.slice(0, 120)}`); }
        if (chunk.error) throw new Error(`OpenAI-compatible stream error: ${JSON.stringify(chunk.error).slice(0, 300)}`);
        const u = chunk.usage;
        if (u) {
          if (typeof u.prompt_tokens === "number") promptTokens = u.prompt_tokens;
          if (typeof u.completion_tokens === "number") outputTokens = u.completion_tokens;
        }
        const choice = chunk.choices?.[0];
        if (choice?.finish_reason != null) {
          finish = choice.finish_reason;
          if (finish !== "stop" && finish !== "tool_calls") throw new Error(`OpenAI-compatible turn stopped with ${finish}`);
        }
        const d = choice?.delta;
        if (!d) continue;
        const reasoning = d.reasoning_content ?? d.reasoning;
        if (typeof reasoning === "string" && reasoning) {
          reasoningText += reasoning;
          reasoningField = typeof d.reasoning_content === "string" ? "reasoning_content" : "reasoning";
          yield { type: "thinking", text: reasoning };
        }
        if (typeof d.content === "string" && d.content) yield { type: "token", text: d.content };
        for (const tc of d.tool_calls ?? []) {
          const i = typeof tc.index === "number" ? tc.index : 0;
          const cur = pending.get(i) ?? { id: "", name: "", args: "" };
          // id and name may arrive in pieces, as arguments do; a server that repeats the whole value in
          // every chunk sends what is already there, which is not appended twice
          if (typeof tc.id === "string" && tc.id && tc.id !== cur.id) cur.id += tc.id;
          if (typeof tc.function?.name === "string" && tc.function.name && tc.function.name !== cur.name) cur.name += tc.function.name;
          if (typeof tc.function?.arguments === "string") cur.args += tc.function.arguments;
          pending.set(i, cur);
        }
      }
      if (!complete || !finish) throw new Error("OpenAI-compatible stream ended before its terminal finish and [DONE]");
      if ((finish === "tool_calls") !== (pending.size > 0)) throw new Error("OpenAI-compatible finish reason disagrees with tool calls");
    } finally {
      clearTimeout(timer);
    }
    for (const [i, c] of [...pending.entries()].sort((a, b) => a[0] - b[0])) {
      // Malformed JSON is handed to the loop as {_raw}, so its validator
      // rejects the call with a message the model can read; never a crash.
      let args: Record<string, unknown>;
      let argumentError: string | undefined;
      try { args = JSON.parse(c.args) as Record<string, unknown>; }
      catch { args = { _raw: c.args }; argumentError = `${c.name}: tool arguments are not valid JSON`; }
      yield { type: "tool_call", call: { id: c.id || `oai-${started}-${i}`, name: names.back(c.name), args, ...(argumentError ? { argumentError } : {}) } };
    }
    // Reasoning providers (DeepSeek among them) refuse a tool follow-up whose assistant turn lacks the
    // reasoning it was sent with; it goes back on that turn, under its own field, within this request only.
    if (pending.size && reasoningText) {
      const state: ReasoningState = { provider: "openai-compatible", field: reasoningField, text: reasoningText };
      yield { type: "provider_state", state };
    }
    yield { type: "usage", ...(promptTokens !== undefined ? { promptTokens } : {}), ...(outputTokens !== undefined ? { outputTokens } : {}), ms: Date.now() - started };
    yield { type: "end" };
  }
}

function toWire(messages: Message[], system: string | undefined, name: (qualified: string) => string): WireMsg[] {
  const out: WireMsg[] = [];
  if (system) out.push({ role: "system", content: system });
  for (const m of messages) {
    if (m.role === "user") out.push({ role: "user", content: m.content });
    else if (m.role === "assistant") {
      const calls = m.toolCalls?.map((c) => ({ id: c.id, type: "function" as const, function: { name: name(c.name), arguments: JSON.stringify(c.args) } }));
      const state = providerState(m) as Partial<ReasoningState> | undefined;
      const reasoning = state?.provider === "openai-compatible" && state.field && typeof state.text === "string" ? { [state.field]: state.text } : {};
      out.push({ role: "assistant", content: m.content || null, ...reasoning, ...(calls?.length ? { tool_calls: calls } : {}) });
    } else out.push({ role: "tool", tool_call_id: m.toolCallId, content: m.content });
  }
  return out;
}
