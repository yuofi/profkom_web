import { test, expect } from "./fixtures";
import { createFixtures } from "../src/mocks/fixtures";

test("snow stays visible past the header and respects reduced motion", async ({ page, isMobile, external }) => {
  test.skip(process.env.VITE_WINTER_THEME !== "true", "Use a winter build");
  const fixture = createFixtures("it");
  const responses: Record<string, unknown> = {
    "/session": fixture.session, "/profile/me": fixture.profile, "/blocks": fixture.blocks,
    "/contacts": [], "/leadership": { chair: null, deputies: [], capabilities: [], revision: 1 },
    "/notifications/unread-count": { count: 0 },
  };
  await page.route(/\/api\//, route => route.fulfill({
    json: responses[new URL(route.request().url()).pathname.slice(4)] ?? { items: [], next_cursor: null },
    headers: { "X-Session-Context": "synthetic" },
  }));
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.clock.install({ time: new Date("2026-12-01T10:00:00Z") });
  await page.goto("/blocks");
  const menu = page.locator("aside summary");
  const choice = page.getByRole("group", { name: "Зимнее оформление" });
  const mode = (name: string) => choice.getByRole("button", { name, exact: true });
  const snow = () => page.evaluate(() => document.getAnimations()
    .filter(a => a instanceof CSSAnimation && /snow/i.test(a.animationName))
    .map(a => (a.effect as KeyframeEffect).getKeyframes().some(k => k.transform)));
  await expect.poll(snow).toEqual([true, true]);
  if (isMobile) await menu.click();
  await expect(mode("Снег")).toHaveAttribute("aria-pressed", "true");
  await expect(choice.getByRole("button")).toHaveCount(3);
  await choice.scrollIntoViewIfNeeded();
  await expect(choice).toBeInViewport({ ratio: 0.99 });
  expect(await choice.evaluate(el => {
    const buttons = Array.from(el.querySelectorAll("button"));
    return buttons.every(button => {
      const r = button.getBoundingClientRect();
      return r.top === buttons[0].getBoundingClientRect().top &&
        button.contains(document.elementFromPoint(r.right - 12, r.bottom - 8));
    });
  })).toBe(true);
  await mode("Декор").click();
  await page.reload();
  if (isMobile) await menu.click();
  await expect(mode("Декор")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(snow).toEqual([]);
  const layer = page.locator("[data-page-snow]");
  await expect(layer).toHaveCount(0);
  await mode("Снег").click();
  await expect(mode("Снег")).toHaveAttribute("aria-pressed", "true");
  if (isMobile) await menu.click();
  await expect.poll(snow).toEqual([true, true]);
  await page.reload();
  await expect.poll(snow).toEqual([true, true]);
  await expect(layer).toHaveCSS("pointer-events", "none");
  await expect(layer).toHaveCSS("position", "fixed");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator("main").evaluate(el => { el.style.minHeight = "300vh"; });
  await page.evaluate(() => window.scrollTo(0, 1.6 * innerHeight));
  await expect.poll(snow).toEqual([true]);
  await page.clock.pauseAt(new Date("2026-12-01T10:01:00Z"));
  // Compare a blank patch of the actual page. A running but obscured layer
  // or a missing texture must fail this check, even if the CSS animates.
  const viewport = page.viewportSize()!;
  const clip = { x: Math.floor((viewport.width - 216) / 2), y: 180, width: 216, height: 240 };
  const frame = async (ms: number) => {
    await layer.evaluate((element, time) => {
      const animation = element.getAnimations({ subtree: true })[0];
      animation.pause();
      animation.currentTime = time;
    }, ms);
    return page.screenshot({ clip });
  };
  const first = await frame(0);
  expect((await frame(2000)).equals(first)).toBe(false);
  expect((await frame(0)).equals(first)).toBe(true);
  await page.evaluate(() => document.dispatchEvent(new Event("pointermove")));
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect.poll(snow).toEqual([true, true]);
  // The shared clock advances the paused CSS timelines together, including after scrolling.
  const times = () => page.evaluate(() => document.getAnimations()
    .filter(a => a instanceof CSSAnimation && /snow/i.test(a.animationName))
    .map(a => Number(a.currentTime)));
  await expect.poll(() => page.evaluate(() => {
    const layers = document.getAnimations().filter(a => a instanceof CSSAnimation && /snow/i.test(a.animationName));
    return layers.length === 2 && layers[0].currentTime === layers[1].currentTime &&
      layers.every(a => a.playState === "paused" && a.effect?.getTiming().duration === 12_000);
  })).toBe(true);
  const [start] = await times();
  await page.clock.runFor(1000);
  expect(await times()).toEqual([start + 1000, start + 1000]);
  await page.clock.runFor(3000);
  const [reading] = await times();
  await page.clock.runFor(1000);
  expect(await times()).toEqual([reading + 500, reading + 500]);
  await page.clock.fastForward(20_000);
  const stopped = await times();
  await page.clock.runFor(500);
  expect(await times()).toEqual(stopped);
  await page.evaluate(() => document.dispatchEvent(new Event("keydown")));
  await page.clock.runFor(250);
  expect(await times()).toEqual(stopped.map(t => t + 250));
  await page.clock.resume();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(snow).toEqual([]);
  await expect(layer).toBeVisible();
  if (isMobile) await menu.click();
  await expect(page.locator("[data-winter-preference]:visible [role=status]")).toContainText("уменьшение движения");
  await mode("Выкл.").click();
  await expect(layer).toHaveCount(0);
  await expect(page.locator("[data-winter]")).toHaveCount(0);
  await mode("Декор").click();
  await expect(page.locator("[data-winter]")).toHaveCount(1);
  await expect(mode("Декор")).toHaveAttribute("aria-pressed", "true");
  expect(external).toEqual([]);
});
