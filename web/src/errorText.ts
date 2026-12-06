// What a failed chat request tells the user (app standard ALL-4): what failed, in the runtime's own
// words when it sent any, and what to do next. Never a key, a local path or a stack frame: those can
// arrive inside an upstream error (a provider echoing part of a key, a spawn error naming a path).

// The field form also takes a JSON-quoted name and value ("api_key": "...") as upstream error bodies carry them.
const KEY = /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}|\bBearer\s+\S+|\b(?:api[_-]?key|token|secret|password)["']?\s*[=:]\s*(?:"[^"]*"|'[^']*'|\S+)/gi;
const WIN_PATH = /\b[A-Za-z]:[\\/][^\s"'`)]*/g;
const POSIX_PATH = /(?<![\w.:/])\/(?:home|Users|usr|etc|var|tmp|srv|opt|private|root|mnt|Volumes)\/[^\s"'`)]*/g;
const STACK_LINE = /^\s*at\s/;
const ERROR_PREFIX = /\b(?:[A-Z][A-Za-z]*)?Error:\s*/g;
const AGAIN = "then send your message again.";

/** One line of an error's own text, with keys, paths and stack frames taken out. */
export function safeDetail(raw: unknown): string {
  const lines = String(raw ?? "").split(/\r?\n/).filter((l) => !STACK_LINE.test(l));
  const s = lines.join(" ")
    .replace(KEY, "(key hidden)")
    .replace(WIN_PATH, "(path hidden)")
    .replace(POSIX_PATH, "(path hidden)")
    .replace(ERROR_PREFIX, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.\s]+$/, "");
  return s.length > 300 ? `${s.slice(0, 297)}...` : s;
}

/** A non-2xx answer to POST /api/chat. The runtime's JSON `error` names the problem; other bodies are not shown. */
export function httpFailure(status: number, body: string): string {
  let detail = "";
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object" && typeof (parsed as { error?: unknown }).error === "string") {
      detail = safeDetail((parsed as { error: string }).error);
    }
  } catch {
    // Not JSON (a proxy page, an HTML error): the status alone is shown.
  }
  if (status >= 400 && status < 500) {
    return detail
      ? `The runtime refused the request (HTTP ${status}): ${detail}. Change what it names, ${AGAIN}`
      : `The runtime refused the request (HTTP ${status}). Check the runtime configuration, ${AGAIN}`;
  }
  return `The chat runtime failed (HTTP ${status})${detail ? `: ${detail}` : ""}. Check that the runtime and model are running, ${AGAIN}`;
}

/** A loop-level `error` frame (no callId): the runtime's message, with the remedy that fits it. */
export function streamFailure(message: unknown): string {
  const detail = safeDetail(message);
  if (/^stopped after \d+ model turns/.test(detail)) {
    return `The reply ${detail}. Ask a narrower question, or raise maxIterations in the runtime config, ${AGAIN}`;
  }
  if (detail === "request cancelled") return "The request was cancelled. Send your message again when you are ready.";
  const model = /^model failed:\s*/;
  if (model.test(detail)) {
    return `The model call failed: ${detail.replace(model, "")}. Check the model connection and settings, ${AGAIN}`;
  }
  return `The reply stopped${detail ? `: ${detail}` : ""}. Check the model connection and settings, ${AGAIN}`;
}
