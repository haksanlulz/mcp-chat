import { test, expect } from "@playwright/test";
import { cannedChat } from "./canned";

const planted = "sk-PLANTED-0000-not-a-real-key";
// Synthetic paths only: no machine-specific details belong in this public repo.
const unsafe = `Error: provider rejected ${planted}\n    at send (/srv/private/chat.ts:12:3)\n    at run (C:\\private\\chat.ts:4:2)`;
const frame = (event: Record<string, unknown>) => `data: ${JSON.stringify(event)}\n\n`;

for (const failure of ["4xx JSON refusal", "5xx response", "network drop", "stream error without callId"] as const) {
  test(`ALL-4: ${failure} keeps the input and explains a safe next step`, async ({ page }) => {
    let requests = 0;
    const text = "Please check this building\nKeep my exact question, including punctuation!";
    await page.route("**/api/chat", async (route) => {
      requests++;
      expect(route.request().postDataJSON().messages.at(-1)).toEqual({ role: "user", content: text });
      if (requests > 1) return route.fulfill({ contentType: "text/event-stream", body: cannedChat() });
      if (failure === "network drop") return route.abort("connectionfailed");
      if (failure === "stream error without callId") {
        return route.fulfill({ contentType: "text/event-stream", body:
          frame({ type: "token", text: "Starting the check." }) +
          frame({ type: "error", message: unsafe }) +
          frame({ type: "done", stoppedBy: "error", iterations: 1 }) });
      }
      return route.fulfill({ status: failure === "4xx JSON refusal" ? 400 : 503,
        contentType: "application/json", body: JSON.stringify({ error: unsafe }) });
    });
    await page.goto("/");
    await expect(page.locator(".pill--up")).toHaveText(/fx/);
    const composer = page.locator(".composer textarea");
    await composer.fill(text);
    await page.getByRole("button", { name: "send", exact: true }).click();
    await expect(composer).toBeEnabled();
    await expect(composer).toHaveValue(text);
    const alert = page.getByRole("alert");
    await expect(alert).toHaveCount(1);
    // The runtime's own words reach the user (they name the fix); the planted key, the paths and
    // the stack frames in the same body do not.
    await expect(alert).toHaveText(failure === "4xx JSON refusal"
      ? "The runtime refused the request (HTTP 400): provider rejected (key hidden). Change what it names, then send your message again."
      : failure === "5xx response"
        ? "The chat runtime failed (HTTP 503): provider rejected (key hidden). Check that the runtime and model are running, then send your message again."
        : failure === "network drop"
          ? "The connection to the chat runtime was lost. Check that the runtime is running, then send your message again."
          : "The reply stopped: provider rejected (key hidden). Check the model connection and settings, then send your message again.");
    await expect(page.locator("body")).not.toContainText(planted);
    expect(await page.locator("body").innerText()).not.toMatch(/\bError:|(?:^|\n)\s*at\s+|[A-Z]:\\|\/(?:srv|home|Users|private)\//im);
    // One click actually resends the original text; no retyping or live model.
    await page.getByRole("button", { name: "send", exact: true }).click();
    await expect(composer).toHaveValue("");
    await expect(page.locator(".turn--assistant .text").last()).toContainText("Registration");
    expect(requests).toBe(2);
  });
}
