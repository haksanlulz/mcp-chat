// App standard WEB-6 (user preferences) and WEB-8 (forgiving), as a gate.
//   WEB-6: prefers-color-scheme, prefers-reduced-motion, prefers-contrast and forced-colors, through emulateMedia.
//   WEB-8: the composer's text survives a failed turn and a reload; "new chat" offers Undo, never a confirmation.
import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { cannedChat } from "./canned";

const luminance = (rgb: string) => {
  const [r, g, b] = (rgb.match(/\d+(\.\d+)?/g) ?? []).slice(0, 3).map(Number).map((c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
async function ready(page: Page) { await page.goto("/"); await expect(page.locator(".pill--up")).toHaveText(/fx/); }
const composer = (page: Page) => page.locator(".composer textarea");

test("WEB-6: the light and dark schemes are honoured", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" }); await ready(page);
  const light = luminance(await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
  await page.emulateMedia({ colorScheme: "dark" });
  const dark = luminance(await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
  expect(light).toBeGreaterThan(0.8);
  expect(dark).toBeLessThan(0.05);
});

test("WEB-6: reduced motion: no transition, animation or smooth scrolling anywhere", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/api/chat", (route) => route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: cannedChat() }));
  await ready(page);
  await composer(page).fill("q"); await page.locator(".composer button[type=submit]").click();
  await expect(page.locator(".tool--error")).toBeVisible();
  const moving = await page.evaluate(() => [...document.querySelectorAll("*")].filter((e) => {
    const s = getComputedStyle(e);
    return s.transitionDuration.split(",").some((d) => parseFloat(d) > 0) || s.animationDuration.split(",").some((d) => parseFloat(d) > 0) || s.scrollBehavior === "smooth";
  }).map((e) => e.tagName));
  expect(moving).toEqual([]);
});

for (const scheme of ["light", "dark"] as const) {
  test(`WEB-6: more contrast (${scheme}): secondary text is drawn at full strength`, async ({ page, browserName }) => {
    test.skip(browserName === "firefox", "Playwright cannot emulate prefers-contrast in Firefox");
    await page.emulateMedia({ colorScheme: scheme, contrast: "more" }); await ready(page);
    const [muted, fg] = await page.evaluate(() => { const s = getComputedStyle(document.documentElement); return [s.getPropertyValue("--muted").trim(), s.getPropertyValue("--fg").trim()]; });
    expect(muted).toBe(fg);
  });
}

test("WEB-6: forced colours: the debug toggle's on state is marked by more than colour, and axe finds nothing", async ({ page, browserName }) => {
  await page.emulateMedia({ forcedColors: "active" }); await ready(page);
  await page.locator(".bar__debug").click();
  expect(await page.locator(".bar__debug").evaluate((e) => getComputedStyle(e).textDecorationLine)).toContain("underline");
  test.skip(browserName !== "chromium", "only Chromium applies the forced palette under emulation");
  const r = await new AxeBuilder({ page: page as unknown as ConstructorParameters<typeof AxeBuilder>[0]["page"] })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(r.violations.map((v) => v.id)).toEqual([]);
});

test("WEB-8: the composer's text survives a reload", async ({ page }) => {
  await ready(page);
  await composer(page).fill("half-written question about 1520 Sedgwick");
  await page.reload();
  await expect(page.locator(".pill--up")).toBeVisible();
  await expect(composer(page)).toHaveValue("half-written question about 1520 Sedgwick");
});

test("WEB-8: a failed turn gives the question back to the composer; an answered one clears the draft", async ({ page }) => {
  await ready(page);
  await composer(page).fill("hello");
  await page.locator(".composer button[type=submit]").click();
  await expect(page.locator(".turn__error").first()).toBeVisible();
  await expect(composer(page)).toHaveValue("hello");
  await page.route("**/api/chat", (route) => route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: cannedChat() }));
  await page.locator(".composer button[type=submit]").click();
  await expect(page.locator(".tool--error")).toBeVisible();
  await expect(composer(page)).toHaveValue("");
  await page.reload();
  await expect(page.locator(".pill--up")).toBeVisible();
  await expect(composer(page)).toHaveValue("");
});

test('WEB-8: "new chat" offers Undo, and Undo brings the conversation back', async ({ page }) => {
  page.on("dialog", (d) => { throw new Error(`unexpected dialog: ${d.message()}`); });
  await page.route("**/api/chat", (route) => route.fulfill({ status: 200, headers: { "content-type": "text/event-stream" }, body: cannedChat() }));
  await ready(page);
  await composer(page).fill("who owns 1520 Sedgwick?");
  await page.locator(".composer button[type=submit]").click();
  await expect(page.locator(".tool--error")).toBeVisible();
  await page.locator(".bar__reset").click();
  await expect(page.locator(".turn")).toHaveCount(0);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(page.locator(".turn--user")).toHaveText("who owns 1520 Sedgwick?");
  await expect(page.locator(".tool")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);
});
