import { test, expect } from "./fixtures";
import { createFixtures } from "../src/mocks/fixtures";

test("directory roles and saved registration decisions fit desktop and phone", async ({ page, baseURL, external }, info) => {
  const fixture = createFixtures("chair");
  const people = Array.from({ length: 5 }, (_, i) => ({ user_id: 10001 + i, display_name: `Синтетический Участник ${i + 1}`, avatar_url: null }));
  const contacts = people.map(person => ({ group_number: "301", user_id: person.user_id, surname: "Синтетический", name: "Участник", patronymic: String(person.user_id), photo_url: null, blocks: "", in_profcom: true }));
  const blocks = people.slice(0, 3).map((user, i) => ({ ...fixture.blocks[0], name: `Блок ${i + 1}`, block_id: `visual-${i}`, master: { role_assignment_id: `master-${i}`, user, deputy_user_ids: [], revision: 1, capabilities: [] } }));
  const registrations = ["approved", "rejected"].map((status, i) => ({ ...fixture.registration, user_id: people[i].user_id, status, fields: { ...fixture.registration.fields, surname: "Синтетическая", name: `Заявка ${i + 1}` }, rejection_reason: status === "rejected" ? "Уточните контактные данные" : null, decision: { outcome: status, actor: people[2], at: "2026-11-10T08:12:00+00:00" }, capabilities: [] }));
  await page.context().addCookies([{ name: "access_token", value: "synthetic-visual-only", url: baseURL! }]);
  const empty = { items: [], next_cursor: null };
  await page.route(/\/api\//, async route => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api/, "");
    const data: Record<string, unknown> = {
      "/session": fixture.session,
      "/profile/me": fixture.profile,
      "/contacts": contacts,
      "/blocks": blocks,
      "/leadership": { chair: people[0], deputies: [people[1]], revision: 1, capabilities: [] },
      "/participants/categories": { items: people.map((person, i) => ({ user_id: person.user_id, category: i === 3 ? "activist" : "junior", revision: 1, capabilities: [] })) },
      "/registrations": { items: registrations, next_cursor: null },
      "/notifications/unread-count": { count: 0 },
      "/notifications": empty,
      "/events": empty,
      "/block-requests": empty,
      "/seasons": empty,
    };
    await route.fulfill({ json: data[path] ?? empty });
  });
  await page.goto("/contacts");
  const badges = page.locator("[data-contact-role]");
  await expect(badges).toHaveCount(5);
  expect(await badges.allTextContents()).toEqual(["Председатель", "Зам председателя", "Мастер", "Активист", "Джун"]);
  const deputy = page.locator('[data-contact-role="deputy"]');
  const deputyBounds = await deputy.boundingBox();
  expect(deputyBounds!.width).toBeLessThanOrEqual(106);
  // The two-word label wraps instead of stealing the name column on a phone.
  expect(deputyBounds!.height).toBeGreaterThan(30);
  for (const badge of await badges.all()) {
    const bounds = await badge.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    expect(await badge.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: info.outputPath("directory-roles.png"), fullPage: true });
  await page.goto("/registrations");
  await page.getByRole("button", { name: "Все", exact: true }).click();
  const decisions = page.getByRole("region", { name: "Решение по заявке" });
  await expect(decisions).toHaveCount(2);
  await expect(decisions.first()).toContainText("Синтетический Участник 3");
  await expect(decisions.first()).toContainText("11:12 МСК");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await page.screenshot({ path: info.outputPath("registration-decisions.png"), fullPage: true });
  expect(external).toEqual([]);
});

test("reviewers see gender and why approval is unavailable on an incomplete application", async ({
  page, external,
}) => {
  const fixture = createFixtures("chair");
  const draft = {
    ...fixture.registration,
    status: "pending",
    fields: {
      ...fixture.registration.fields,
      gender: "female",
      no_patronymic: true,
      patronymic: null,
      funding: null,
    },
    capabilities: ["reject_registration"],
  };
  await page.route(/\/api\//, async (route) => {
    const path = new URL(route.request().url()).pathname.slice(4);
    const empty = { items: [], next_cursor: null };
    const data: Record<string, unknown> = {
      "/session": fixture.session,
      "/profile/me": fixture.profile,
      "/registrations": { items: [draft], next_cursor: null },
      "/notifications/unread-count": { count: 0 },
      "/blocks": [],
      "/contacts": [],
    };
    await route.fulfill({ json: data[path] ?? empty });
  });
  await page.goto("/registrations");
  const approve = page.getByRole("button", { name: "Одобрить", exact: true });
  await expect(approve).toBeDisabled();
  await expect(approve).toHaveAccessibleDescription(/Основа обучения/);
  await expect(page.getByRole("button", { name: "Отклонить", exact: true })).toBeEnabled();
  await expect(page.getByText("Женский", { exact: true })).toHaveCount(0);
  await page.locator("details > summary").filter({ hasText: "Ожидает решения" }).click();
  await expect(page.locator('dt:text-is("Пол") + dd')).toHaveText("Женский");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(external).toEqual([]);
});

test("contact searches stay in POST bodies and only opening a profile reads contact details", async ({ page, external }) => {
  const fixture = createFixtures("organizer");
  const marker = "member-test@example.com";
  const phone = "+79990001234";
  const cards = ["Проверочный", "Другой"].map((surname, i) => ({
    user_id: 8101 + i, surname, name: "Участник", patronymic: "", group_number: "301",
    blocks: "", in_profcom: true, photo_url: null,
  }));
  const detail = { ...fixture.profile, ...cards[0], email: marker, phone };
  const searches: string[] = [];
  const details: string[] = [];
  const urls: string[] = [];
  const empty = { items: [], next_cursor: null };
  page.on("request", r => urls.push(decodeURIComponent(r.url()), r.headers().referer ?? ""));
  await page.route(/\/api\//, async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.slice("/api".length);
    if (path === "/contacts/filter") {
      expect(request.method()).toBe("POST");
      expect(url.search).toBe("");
      searches.push(request.postDataJSON().q);
      return route.fulfill({ json: [cards[0]] });
    }
    if (path === "/contacts" && url.searchParams.has("user_id")) {
      details.push(url.searchParams.get("user_id")!);
      return route.fulfill({ json: [detail] });
    }
    const data: Record<string, unknown> = {
      "/session": fixture.session, "/profile/me": fixture.profile,
      "/blocks": [], "/contacts": cards,
      "/participants/categories": { items: cards.map(c => ({ user_id: c.user_id, category: "activist", revision: 1, capabilities: [] })) },
      "/profiles/8101/collection": { earned: {}, visible: [] },
      "/profile/me/collection": { earned: {}, visible: [], found: [], read: [], goals: {}, scores: {} },
      "/participants/8101/participation": { blocks: [], events: [] },
      "/leadership": { chair: null, deputies: [], revision: 1, capabilities: [] },
      "/notifications/unread-count": { count: 0 },
    };
    return route.fulfill({ json: data[path] ?? empty });
  });
  await page.goto("/contacts");
  const input = page.locator('main input[type="search"]').first();
  const links = page.locator('main h2 a[href^="/contacts/"]');
  await expect(links).toHaveCount(2);
  for (const q of [marker, phone]) {
    await input.fill(q);
    await expect.poll(() => searches.at(-1)).toBe(q);
    await expect(links).toHaveCount(1);
    await expect(page.locator('a[href^="mailto:"], a[href^="tel:"]')).toHaveCount(0);
    expect(new URL(page.url()).search).toBe("");
    expect(details).toEqual([]);
  }
  await links.first().click();
  await expect(page.locator('a[href="mailto:member-test@example.com"]')).toBeVisible();
  expect(details).toEqual(["8101"]);
  await page.goBack();
  await expect(input).toHaveValue("");
  await expect(links).toHaveCount(2);
  await expect(page.locator('a[href^="mailto:"], a[href^="tel:"]')).toHaveCount(0);
  expect(searches).toEqual([marker, phone]);
  expect(details).toEqual(["8101"]);
  expect(urls.some(url => url.includes("/contacts/emails"))).toBe(false);
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, history.state]));
  for (const q of [marker, phone]) {
    expect(stored).not.toContain(q);
    expect(urls.join(" ")).not.toContain(q);
  }
  expect(external).toEqual([]);
});
