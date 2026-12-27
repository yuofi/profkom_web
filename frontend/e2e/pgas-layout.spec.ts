import { createFixtures } from "../src/mocks/fixtures";
import { expect, test } from "./fixtures";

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
