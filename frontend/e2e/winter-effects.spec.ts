import { test, expect } from "./fixtures";
import { createFixtures } from "../src/mocks/fixtures";

test("winter effects are opt-in, limited to a visible header and respect reduced motion", async ({ page, isMobile, external }) => {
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
  await page.goto("/blocks");
  const menu = page.locator("aside summary");
  const choice = page.getByRole("group", { name: "Зимнее оформление" });
  const mode = (name: string) => choice.getByRole("button", { name, exact: true });
  const snow = () => page.evaluate(() => document.getAnimations()
    .filter(a => a instanceof CSSAnimation && /snow/i.test(a.animationName))
    .map(a => (a.effect as KeyframeEffect).getKeyframes().some(k => k.transform)));
  if (isMobile) await menu.click();
  await expect(mode("Декор")).toHaveAttribute("aria-pressed", "true");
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
  expect(await snow()).toEqual([]);
  await mode("Снег").click();
  await expect(mode("Снег")).toHaveAttribute("aria-pressed", "true");
  if (isMobile) await menu.click();
  await expect.poll(snow).toEqual([true]);
  await page.reload();
  await expect.poll(snow).toEqual([true]);
  await page.locator("main").evaluate(el => { el.style.minHeight = "300vh"; });
  await page.evaluate(() => window.scrollTo(0, innerHeight));
  await expect.poll(snow).toEqual([]);
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect.poll(snow).toEqual([true]);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(snow).toEqual([]);
  if (isMobile) await menu.click();
  await mode("Выкл.").click();
  await expect(page.locator("[data-winter]")).toHaveCount(0);
  await mode("Декор").click();
  await expect(page.locator("[data-winter]")).toHaveCount(1);
  await expect(mode("Декор")).toHaveAttribute("aria-pressed", "true");
  expect(external).toEqual([]);
});
