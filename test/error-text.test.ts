// App standard ALL-4: a failed request says what failed, in the runtime's own words, and what to do
// next, with no key, local path or stack frame.
import { describe, expect, it } from "vitest";
import { httpFailure, safeDetail, streamFailure } from "../web/src/errorText";
import { BadRequest, shownError, UNEXPECTED_ERROR } from "../server/api";

const planted = "sk-PLANTED-0000-not-a-real-key";

describe("safeDetail", () => {
  it("takes out keys, local paths, stack frames and Error: prefixes, and keeps the words", () => {
    const raw = `TypeError: provider rejected ${planted}\n    at send (/home/me/chat.ts:12:3)\n    at run (D:/work/chat.ts:4:2)`;
    expect(safeDetail(raw)).toBe("provider rejected (key hidden)");
    expect(safeDetail("spawn C:\\tools\\srv.exe ENOENT")).toBe("spawn (path hidden) ENOENT");
    expect(safeDetail("cannot open /Users/me/notes.txt")).toBe("cannot open (path hidden)");
    expect(safeDetail("401: Authorization Bearer abc.def rejected")).toBe("401: Authorization (key hidden) rejected");
    expect(safeDetail("api_key=abcdef1234 refused")).toBe("(key hidden) refused");
  });

  it("leaves a URL and a route alone", () => {
    expect(safeDetail("no route POST /api/chat")).toBe("no route POST /api/chat");
    expect(safeDetail("cannot reach http://127.0.0.1:11434/api/chat")).toBe("cannot reach http://127.0.0.1:11434/api/chat");
  });

  it("caps the length", () => {
    expect(safeDetail("x".repeat(1000)).length).toBe(300);
  });
});

describe("httpFailure", () => {
  it("a 4xx carries the runtime's own reason, which names the fix", () => {
    expect(httpFailure(400, JSON.stringify({ error: "the last message must be from the user" })))
      .toBe("The runtime refused the request (HTTP 400): the last message must be from the user. Change what it names, then send your message again.");
    expect(httpFailure(413, JSON.stringify({ error: "Chat body exceeds 8 MiB." })))
      .toBe("The runtime refused the request (HTTP 413): Chat body exceeds 8 MiB. Change what it names, then send your message again.");
  });

  it("a body that is not the runtime's JSON is not shown", () => {
    expect(httpFailure(502, "<html>Bad gateway at /srv/proxy</html>"))
      .toBe("The chat runtime failed (HTTP 502). Check that the runtime and model are running, then send your message again.");
    expect(httpFailure(400, "")).toBe("The runtime refused the request (HTTP 400). Check the runtime configuration, then send your message again.");
  });

  it("a key in the runtime's reason is hidden", () => {
    expect(httpFailure(500, JSON.stringify({ error: `upstream said ${planted}` }))).not.toContain(planted);
  });
});

describe("streamFailure", () => {
  it("the iteration cap gets its own remedy, not a connection one", () => {
    expect(streamFailure("stopped after 8 model turns without a final answer"))
      .toBe("The reply stopped after 8 model turns without a final answer. Ask a narrower question, or raise maxIterations in the runtime config, then send your message again.");
  });

  it("a model failure names the provider's reason and the model settings", () => {
    expect(streamFailure("model failed: 404 model 'qwen9' not found"))
      .toBe("The model call failed: 404 model 'qwen9' not found. Check the model connection and settings, then send your message again.");
  });

  it("a cancel says so", () => {
    expect(streamFailure("request cancelled")).toBe("The request was cancelled. Send your message again when you are ready.");
  });
});

describe("shownError (server reply text)", () => {
  it("a refused body's message reaches the reply; anything else is a fixed line", () => {
    expect(shownError(new BadRequest(415, "Send the chat as application/json."))).toBe("Send the chat as application/json.");
    expect(shownError(new Error(`ENOENT D:/work/secret ${planted}`))).toBe(UNEXPECTED_ERROR);
    expect(shownError("a thrown string")).toBe(UNEXPECTED_ERROR);
  });
});
