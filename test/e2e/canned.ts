// One canned /api/chat stream for browser tests: what the runtime sends for a turn with a good and a failed
// tool call and a markdown answer, in the runtime's own frame shapes (server/agent.ts AgentEvent).
const frame = (e: Record<string, unknown>) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`;

export function cannedChat(): string {
  const messages = [{ role: "user", content: "who owns 1520 Sedgwick?" }];
  return [
    frame({ type: "turn", iteration: 1, messages, tools: ["fx__echo", "fx__fail"], usage: { promptTokens: 812, outputTokens: 40, ms: 310 }, endedWith: "tool_calls", ms: 310 }),
    frame({ type: "tool_call", call: { id: "c1", name: "fx__echo", args: { text: "1520 Sedgwick Avenue" } } }),
    frame({ type: "tool_result", callId: "c1", name: "fx__echo", content: JSON.stringify({ echoed: "1520 Sedgwick Avenue", record_scope: "Echo fixture: says nothing about ownership." }), isError: false }),
    frame({ type: "tool_call", call: { id: "c2", name: "fx__fail", args: {} } }),
    frame({ type: "tool_result", callId: "c2", name: "fx__fail", content: "fixture upstream 503", isError: true }),
    frame({ type: "error", callId: "c2", message: "fixture upstream 503" }),
    frame({ type: "turn", iteration: 2, messages, tools: ["fx__echo", "fx__fail"], usage: { promptTokens: 990, outputTokens: 60, ms: 420 }, endedWith: "text", ms: 420 }),
    frame({ type: "token", text: "## Registration\n\n- **Owner:** not in the fixture\n- See [HPD](https://hpdonline.nyc.gov/) for the record.\n" }),
    frame({ type: "done", iterations: 2, stoppedBy: "answer" }),
  ].join("");
}
