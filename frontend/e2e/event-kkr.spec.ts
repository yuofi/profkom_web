import { test, expect } from "./fixtures";
import { createFixtures } from "../src/mocks/fixtures";

test("ККР по людям — кнопки в шапках мероприятия и подмероприятия", async ({ page, external }, info) => {
  const fixtures = createFixtures("leader");
  const caps = ["view_tasks", "view_event_kkr", "edit_event", "edit_subevent",
    "manage_chat", "close_event", "create_volunteer_merit", "view_meeting", "create_report"];
  const event = { ...fixtures.events[0], title: "День Математика 2026", capabilities: caps };
  const sub = { ...fixtures.subevents[0], title: "Лекции", event_title: event.title,
    event_id: event.event_id, working_access: true, capabilities: caps };
  const parent = `/events/${event.event_id}`, child = `/subevents/${sub.subevent_id}`;
  const empty = { items: [], next_cursor: null };
  const rows = fixtures.people.slice(0, 4).map((user, i) => ({
    user, roles: [["subevent_leader", "organizer"], ["subevent_deputy"], ["organizer"], ["event_leader"]][i],
    task_count: [3, 1, 0, 0][i], hours: [8, 2, 0, 0][i], task_score: [10.5, 1.65, 0, 0][i],
    volunteer_score: 0, head_merit_score: i === 0 ? 1 : 0, total_score: [11.5, 1.65, 0, 0][i],
  }));
  const responses: Record<string, unknown> = {
    "/session": { ...fixtures.session, site_tour_pending: false }, "/profile/me": fixtures.profile,
    // The fixtures have deputy and organizer IDs only. Their lookup returns an array, not a paginated list.
    "/accounts/candidates": [], "/contacts": [], "/blocks": [],
    "/notifications/unread-count": { count: 0 }, "/seasons": { ...empty, items: fixtures.seasons },
    [parent]: event, [child]: sub, [parent + "/subevents"]: { ...empty, items: [sub] },
    [parent + "/kkr"]: { season_id: event.season_id, includes_volunteering: true, people: rows },
    [child + "/kkr"]: { season_id: event.season_id, includes_volunteering: false,
      people: rows.slice(1, 3).map(row => ({ ...row, head_merit_score: null, volunteer_score: null })) },
  };
  await page.route(/\/api\//, route => {
    const path = new URL(route.request().url()).pathname.slice(4);
    return route.fulfill({ json: responses[path] ?? empty });
  });
  for (const path of [parent, child]) {
    await page.goto(path);
    const name = path === parent ? "ККР по людям" : "ККР подмероприятия";
    const tab = page.getByRole("link", { name, exact: true });
    const actions = page.locator("header").getByRole("group", {
      name: path === parent ? "Действия мероприятия" : "Действия подмероприятия", exact: true,
    });
    await expect(actions.getByRole("link", { name, exact: true })).toBeVisible();
    await expect(tab).toHaveCount(1);
    await expect(tab).toHaveAttribute("href", path + "/kkr");
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(path === parent ? "event-header.png" : "subevent-header.png") });
    await tab.click();
    await expect(tab).toHaveAttribute("aria-current", "page");
    const table = page.getByRole("table", { name: "ККР по людям" });
    await expect(table.locator("tbody tr")).toHaveCount(path === parent ? 4 : 2);
    await expect(table.locator("tbody tr").first().locator("td:last-child")).toHaveText(path === parent ? "11,5" : "1,65");
    await expect(table.getByText("Бонус мастера")).toHaveCount(0);
    await expect(table.getByText("За волонтёрство")).toHaveCount(path === parent ? 1 : 0);
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(path === parent ? "event.png" : "subevent.png"), fullPage: true });
    await page.getByRole("link", { name: "Обзор", exact: true }).click();
    await expect(table).toHaveCount(0);
  }
  expect(external).toEqual([]);
});
