// App standard WEB-5 (WCAG 2.2 AAA, automatable part) and WEB-7 (speed), as a gate. Until 2026-11-28 these ran
// ad hoc; every state checked then is checked here on every run.
//   WEB-5: axe with the AAA tags, best practice and target-size, zero violations, light and dark; a keyboard
//          walk where every focused element is on screen and not under anything else.
//   WEB-7: LCP <= 2.5 s, CLS <= 0.1, Total Blocking Time <= 200 ms from the page's own observers (Chromium only).
import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { cannedChat } from "./canned";

const TAGS = ["wcag2a", "wcag2aa", "wcag2aaa", "wcag21a", "wcag21aa", "wcag21aaa", "wcag22aa", "best-practice"];
async function axe(page: Page): Promise<string[]> {
  // @axe-core/playwright types `page` against its own playwright-core copy; the runtime object is the same.
  const r = await new AxeBuilder({ page: page as unknown as ConstructorParameters<typeof AxeBuilder>[0]["page"] }).withTags(TAGS).options({ rules: { "target-size": { enabled: true } } }).analyze();
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).slice(0, 3).join(" | ")}`);
}

async function ready(page: Page) {
  await page.goto("/");
  await expect(page.locator(".pill--up")).toHaveText(/fx/);
}

/** A good and a failed tool call, a markdown answer, and the debug view open on a turn strip. */
async function populated(page: Page) {
  await page.route("**/api/chat", (route) => route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: cannedChat() }));
  await ready(page);
  await page.locator(".composer textarea").fill("who owns 1520 Sedgwick?");
  await page.locator(".composer button[type=submit]").click();
  await expect(page.locator(".tool--error")).toBeVisible();
  await page.locator(".bar__debug").click();
  await page.locator(".turnstrip summary").first().click();
}

/** The real runtime with no model behind it: the turn ends in a provider error. */
async function failedTurn(page: Page) {
  await ready(page);
  await page.locator(".composer textarea").fill("hello");
  await page.locator(".composer button[type=submit]").click();
  await expect(page.locator(".turn__error").first()).toBeVisible();
}

/** WEB-8's Undo bar, after "new chat" cleared a populated conversation. */
async function cleared(page: Page) {
  await populated(page);
  await page.locator(".bar__reset").click();
  await expect(page.getByRole("button", { name: "Undo" })).toBeVisible();
}

const STATES: Record<string, (page: Page) => Promise<void>> = { "the empty page": ready, "a populated chat": populated, "a failed turn": failedTurn, "a cleared chat with Undo": cleared };

for (const scheme of ["light", "dark"] as const) {
  for (const [name, open] of Object.entries(STATES)) {
    test(`WEB-5: ${name}, ${scheme} scheme, has no axe AAA violations`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await open(page);
      expect(await axe(page)).toEqual([]);
    });
  }
}

for (const [name, open] of Object.entries(STATES)) {
  test(`WEB-5: ${name}, every focused element is on screen and not under anything (2.4.11, 2.4.12)`, async ({ page, browserName }) => {
    // Safari's Tab reaches form fields only (buttons and links need a system setting), so WebKit walks nothing.
    test.skip(browserName === "webkit", "WebKit's Tab skips buttons and links by default");
    await open(page);
    await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); });
    const seen = new Set<string>(), problems: unknown[] = [];
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press("Tab");
      const r = await page.evaluate(() => {
        const el = document.activeElement as HTMLElement | null;
        if (!el || el === document.body) return null;
        const b = el.getBoundingClientRect(), x = b.left + Math.min(b.width / 2, 8), y = b.top + Math.min(b.height / 2, 8);
        const hit = document.elementFromPoint(x, y);
        const id = `${el.tagName}:${el.className}:${(el.textContent || el.getAttribute("aria-label") || "").trim().slice(0, 30)}`;
        return { id, onScreen: b.bottom > 0 && b.top < innerHeight && b.right > 0 && b.left < innerWidth, covered: hit !== el && !(hit && el.contains(hit)) };
        // An ancestor at the element's own point also counts: an overlay drawn by body::after hit-tests as body.
      });
      if (!r || seen.has(r.id)) break;
      seen.add(r.id);
      if (!r.onScreen || r.covered) problems.push(r);
    }
    // The page has few controls (debug, new chat, the composer, send), and disabled ones are skipped.
    expect(seen.size, "the walk reached nothing").toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });
}

test.describe("WEB-7: speed budgets", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "LCP and long-task entries are Chromium-only");
  test("/: LCP <= 2500 ms, CLS <= 0.1, TBT <= 200 ms", async ({ page }) => {
    await page.addInitScript(() => {
      const m = ((window as unknown as { __web7: { lcp: number; cls: number; tbt: number } }).__web7 = { lcp: 0, cls: 0, tbt: 0 });
      new PerformanceObserver((l) => { for (const e of l.getEntries()) m.lcp = e.startTime; }).observe({ type: "largest-contentful-paint", buffered: true });
      new PerformanceObserver((l) => { for (const e of l.getEntries() as Array<PerformanceEntry & { hadRecentInput?: boolean; value?: number }>) if (!e.hadRecentInput) m.cls += e.value ?? 0; }).observe({ type: "layout-shift", buffered: true });
      new PerformanceObserver((l) => { for (const e of l.getEntries()) m.tbt += Math.max(0, e.duration - 50); }).observe({ type: "longtask", buffered: true });
    });
    await page.goto("/", { waitUntil: "load" });
    await expect(page.locator(".pill--up")).toBeVisible();
    await page.waitForTimeout(1000);
    const m = await page.evaluate(() => (window as unknown as { __web7: { lcp: number; cls: number; tbt: number } }).__web7);
    expect(m.lcp, "no LCP entry").toBeGreaterThan(0);
    expect(m.lcp).toBeLessThanOrEqual(2500);
    expect(m.cls).toBeLessThanOrEqual(0.1);
    expect(m.tbt).toBeLessThanOrEqual(200);
  });
});
