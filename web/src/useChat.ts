/**
 * The client half of the SSE contract. POST /api/chat, read the event stream,
 * fold frames into a transcript the UI can render while it grows.
 *
 * Shape of a turn in the transcript, in arrival order:
 *   assistant text (streamed) · tool-call cards (each with its result and
 *   isError) · more text · done | error
 * A tool error is a card state, never text — the UI cannot mistake it for an
 * answer because it never arrives as one.
 */
import { useCallback, useRef, useState } from "react";
import { readSse } from "../../server/providers/stream.js";
import { httpFailure, streamFailure } from "./errorText";
import { MAX_CONTENT, MAX_MESSAGES } from "../../server/api.js";

export type ToolCallView = {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: "running" | "ok" | "error";
  result?: string;
};

/** One model iteration, as the runtime reported it: the debug record. */
export type TurnInfo = {
  iteration: number;
  messages: Array<{ role: string; content: string; toolCalls?: unknown; name?: string; isError?: boolean }>;
  tools: string[];
  usage: { promptTokens?: number; outputTokens?: number; ms?: number };
  endedWith: "text" | "tool_calls" | "empty";
  ms: number;
};

export type Part =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool"; call: ToolCallView };

export type Turn =
  | { role: "user"; text: string }
  | { role: "assistant"; parts: Part[]; errors: string[]; turns: TurnInfo[]; traceId?: string; stoppedBy?: "answer" | "cap" | "error" };

type WireMessage = { role: "user" | "assistant"; content: string };

export function toWire(turns: Turn[]): WireMessage[] {
  // The runtime keeps tool messages inside a single request; across requests
  // we send the human-readable transcript only. Good enough for a chat; a
  // later version can round-trip tool history.
  // An exchange that did not end in an answer is left out: its question went back to the composer to be sent
  // again, and a refused one (too long, say) would otherwise be refused again on every later request.
  const out: WireMessage[] = [];
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    const next = turns[i + 1];
    if (t.role === "user") {
      if (next?.role === "assistant" && next.stoppedBy !== "answer") { i++; continue; }
      out.push({ role: "user", content: t.text });
    } else if (t.stoppedBy === "answer") {
      out.push({ role: "assistant", content: t.parts.filter((p) => p.kind === "text").map((p) => (p as { text: string }).text).join("") });
    }
  }
  return out;
}

/** Why the runtime would refuse this history (POST /api/chat limits), with the fix; null when it fits. */
export function chatTooLong(wire: Array<{ role: string; content: string }>): string | null {
  if (wire.length > MAX_MESSAGES || wire.some((m) => m.content.length > MAX_CONTENT)) {
    return `This chat is longer than the runtime accepts (${MAX_MESSAGES} messages, ${MAX_CONTENT.toLocaleString("en-US")} characters each). ` +
      "Start a new chat, then send your message again.";
  }
  return null;
}

/**
 * The transcript with an unfinished last turn marked as stopped, for keeping after its request is abandoned
 * ("new chat" Undo): an abandoned request never sends its terminal frames, so its turn would stay pending.
 */
export function settleUnfinished(turns: Turn[]): Turn[] {
  const last = turns[turns.length - 1];
  if (!last || last.role !== "assistant" || last.stoppedBy) return turns;
  const settled: Turn = {
    ...last,
    stoppedBy: "error",
    errors: [...last.errors, "The chat request was stopped. Send your message again when you are ready."],
    parts: last.parts.map((p) => p.kind === "tool" && p.call.status === "running"
      ? { kind: "tool", call: { ...p.call, status: "error", result: "request ended before the tool returned" } } : p),
  };
  return [...turns.slice(0, -1), settled];
}

export function useChat() {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [busy, setBusy] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const patchLast = useCallback((fn: (a: Extract<Turn, { role: "assistant" }>) => void) => {
    setTurns((prev) => {
      const next = prev.slice();
      const last = next[next.length - 1];
      if (!last || last.role !== "assistant") return prev;
      const copy = { ...last, parts: last.parts.slice(), errors: last.errors.slice(), turns: last.turns.slice() };
      fn(copy);
      next[next.length - 1] = copy;
      return next;
    });
  }, []);

  /** Resolves true when the turn ended in an answer, false otherwise (WEB-8: the caller gives the text back). */
  const send = useCallback(async (text: string): Promise<boolean> => {
    if (abortRef.current || busy || !text.trim()) return false;
    let answered = false;
    const userTurn: Turn = { role: "user", text };
    const history = [...turns, userTurn];
    const wire = toWire(history);
    const tooLong = chatTooLong(wire);
    if (tooLong) {
      // the runtime would refuse it; say so here, and the question goes back to the composer
      setTurns([...history, { role: "assistant", parts: [], errors: [tooLong], turns: [], stoppedBy: "error" }]);
      return false;
    }
    setTurns([...history, { role: "assistant", parts: [], errors: [], turns: [] }]);
    setBusy(true);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    const patch = (fn: Parameters<typeof patchLast>[0]) => {
      if (abortRef.current === ctrl) patchLast(fn);
    };
    const fail = (message: string) => patch((a) => {
      a.errors.push(message);
      a.stoppedBy = "error";
      a.parts = a.parts.map((p) => p.kind === "tool" && p.call.status === "running"
        ? { kind: "tool", call: { ...p.call, status: "error", result: message } } : p);
    });
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: wire }),
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) {
        // The runtime's JSON error names what to change; httpFailure strips keys, paths and stack frames.
        fail(httpFailure(res.status, await res.text().catch(() => "")));
        return false;
      }
      const traceId = res.headers.get("x-mcp-chat-trace");
      if (traceId) patch((a) => { a.traceId = traceId; });
      let complete = false;
      for await (const frame of sse(res.body, ctrl.signal)) {
        if (complete) throw new Error("event received after done");
        const e = frame as { type: string; [k: string]: unknown };
        if (e.type === "token") {
          patch((a) => {
            const last = a.parts[a.parts.length - 1];
            if (last && last.kind === "text") a.parts[a.parts.length - 1] = { kind: "text", text: last.text + String(e.text) };
            else a.parts.push({ kind: "text", text: String(e.text) });
          });
        } else if (e.type === "thinking") {
          // its own part kind: never merged into text, so it can never read as the answer
          patch((a) => {
            const last = a.parts[a.parts.length - 1];
            if (last && last.kind === "thinking") a.parts[a.parts.length - 1] = { kind: "thinking", text: last.text + String(e.text) };
            else a.parts.push({ kind: "thinking", text: String(e.text) });
          });
        } else if (e.type === "turn") {
          const { type: _t, ...info } = e as unknown as { type: string } & TurnInfo;
          patch((a) => a.turns.push(info));
        } else if (e.type === "tool_call") {
          const call = e.call as { id: string; name: string; args: Record<string, unknown> };
          patch((a) => a.parts.push({ kind: "tool", call: { id: call.id, name: call.name, args: call.args, status: "running" } }));
        } else if (e.type === "tool_result") {
          patch((a) => {
            const i = a.parts.findIndex((p) => p.kind === "tool" && p.call.id === e.callId);
            if (i >= 0) {
              const p = a.parts[i] as { kind: "tool"; call: ToolCallView };
              a.parts[i] = { kind: "tool", call: { ...p.call, status: e.isError ? "error" : "ok", result: String(e.content) } };
            }
          });
        } else if (e.type === "error") {
          // Tool errors already show on their card; loop-level errors get a line.
          if (!e.callId) fail(streamFailure(e.message));
        } else if (e.type === "done") {
          complete = true;
          answered = e.stoppedBy === "answer";
          patch((a) => {
            a.stoppedBy = e.stoppedBy as "answer" | "cap" | "error";
            if (a.stoppedBy !== "answer") a.parts = a.parts.map((p) => p.kind === "tool" && p.call.status === "running"
              ? { kind: "tool", call: { ...p.call, status: "error", result: "request ended before the tool returned" } } : p);
          });
        }
      }
      if (!complete) throw new Error("response stream ended before done");
    } catch {
      answered = false;
      fail(ctrl.signal.aborted
        ? "The chat request was stopped. Send your message again when you are ready."
        : "The connection to the chat runtime was lost. Check that the runtime is running, then send your message again.");
    } finally {
      if (abortRef.current === ctrl) {
        setBusy(false);
        abortRef.current = null;
      }
    }
    return answered;
  }, [busy, turns, patchLast]);

  const stop = useCallback(() => abortRef.current?.abort(), []);
  const reset = useCallback(() => { abortRef.current?.abort(); abortRef.current = null; setBusy(false); setTurns([]); }, []);
  /** WEB-8: put back a conversation that "new chat" cleared (Undo). Ignored while a request runs. */
  const restore = useCallback((saved: Turn[]) => { if (!abortRef.current) setTurns(saved); }, []);

  return { turns, busy, send, stop, reset, restore };
}

export async function* sse(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncIterable<unknown> {
  for await (const frame of readSse(body, signal)) yield JSON.parse(frame.data);
}
