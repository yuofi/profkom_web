import { createFixtures } from "../src/mocks/fixtures";
import { expect, test } from "./fixtures";

test("PGAS personal cards keep content inside and move review actions below on narrow screens", async ({
  page,
  external,
  isMobile,
}) => {
  const account = createFixtures("organizer");
  const review = {
    id: "warehouse", title: "Склад", section: "День математика 2026",
    kind: "project2", scope: "block", status: "review", season: "Осень – зима 2026",
    started: "2026-12-27T12:41:00Z", due: "2026-12-29T12:41:00Z",
  };
  const responses: Record<string, unknown> = {
    "/session": { ...account.session, pgas_admin: false, site_tour_pending: false },
    "/profile/me": { ...account.profile, has_password: true },
    "/notifications/unread-count": { count: 0 },
    "/pgas-pilot/personal": {
      reviews: [review, { ...review, id: "second", title: "Лекции", kind: "sub", status: "approved" }],
      documents: [{ ...review, id: "signed", status: "published", file: "документ".repeat(10) + ".pdf" }],
    },
  };
  await page.route(/\/api\//, (route) => {
    const path = new URL(route.request().url()).pathname.slice(4);
    return route.fulfill({ json: responses[path] ?? { items: [], next_cursor: null } });
  });
  await page.goto("/pgas");
  const card = page.getByRole("link", { name: /Склад/ });
  await expect(card).toHaveAttribute("href", "/pgas/review/warehouse");
  await expect(card.getByText("Проверить список")).toBeVisible();
  await expect(card).not.toContainText("Проверить до");
  await expect(page.getByRole("link", { name: /Лекции.*Согласовано/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Скачать/ })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const layout = await card.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const items = Array.from(node.children, (child) => child.getBoundingClientRect());
    const inset = Math.min(...items.flatMap((item) => [
      item.left - box.left, box.right - item.right, item.top - box.top, box.bottom - item.bottom,
    ]));
    const description = node.querySelector("small")!.getBoundingClientRect();
    const action = node.querySelector('[data-state="review"]')!.getBoundingClientRect();
    return { inset, below: action.top >= description.bottom, overflow: document.documentElement.scrollWidth > innerWidth };
  });
  expect(layout.inset).toBeGreaterThanOrEqual(14);
  expect(layout.below).toBe(Boolean(isMobile));
  expect(layout.overflow).toBe(false);
  expect(external).toEqual([]);
});

test("PGAS archive filters stay below the link back to collection", async ({
  page,
  external,
  isMobile,
}) => {
  const account = createFixtures("chair");
  const responses: Record<string, unknown> = {
    "/session": { ...account.session, pgas_admin: true, site_tour_pending: false },
    "/profile/me": account.profile,
    "/notifications/unread-count": { count: 0 },
    "/pgas": [],
  };
  await page.route(/\/api\//, (route) => {
    const path = new URL(route.request().url()).pathname.slice(4);
    return route.fulfill({ json: responses[path] ?? { items: [], next_cursor: null } });
  });
  await page.goto("/pgas?archive");
  const back = page.getByRole("link", { name: /Вернуться к сбору/ });
  const year = page.getByLabel("Год документов");
  const filters = page.locator("details").filter({ has: year });
  await expect(back).toBeVisible();
  await expect(filters).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  const linkBottom = await back.evaluate((link) => link.getBoundingClientRect().bottom);
  if (isMobile) {
    const summary = filters.locator("summary");
    expect(await summary.evaluate((node) => node.getBoundingClientRect().top)).toBeGreaterThan(
      linkBottom,
    );
    await summary.click();
  }
  await expect(year).toBeVisible();
  const label = filters.locator("label").filter({ has: year });
  expect(await label.evaluate((node) => node.getBoundingClientRect().top)).toBeGreaterThan(
    linkBottom,
  );
  expect(external).toEqual([]);
});
