import type { Page } from "@playwright/test";
import type { Task } from "../src/utils/api/contract";
import { test, expect } from "./fixtures";
import { createFixtures } from "../src/mocks/fixtures";

async function openList(page: Page, overrides: Partial<Task> = {}) {
  const fixtures = createFixtures("chair");
  const task = { ...fixtures.tasks[0], ...overrides };
  const responses: Record<string, unknown> = {
    "/api/session": fixtures.session,
    "/api/profile/me": fixtures.profile,
    "/api/notifications/unread-count": { count: 0 },
    "/api/tasks": { items: [task], total: 1, next_cursor: null },
    "/api/task-queues/create-access": { can_create_task: true },
    [`/api/tasks/${task.task_id}`]: task,
  };
  await page.route("**/api/**", (route) => {
    const { pathname } = new URL(route.request().url());
    const json = responses[pathname];
    if (!json || route.request().method() !== "GET") return route.fulfill({ status: 404 });
    return route.fulfill({ json, headers: { "X-Session-Context": "synthetic" } });
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/tasks");
}

test("choosing a closed status clears the default unfinished filter", async ({ page, external }) => {
  expect(external).toHaveLength(0);
  await openList(page);
  const chips = page.locator('[aria-label="Активные фильтры"]');
  await expect(chips).toContainText("Незавершённые");
  await page.locator('summary[title="Добавить фильтр"]').click();
  const query = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === "/api/tasks" && url.searchParams.get("status") === "closed";
  });
  await page.locator('select[aria-label="Статус"]').selectOption("closed");
  expect(new URL((await query).url()).searchParams.get("unfinished")).toBe("false");
  await expect(chips).toContainText("Статус: Закрыта");
  await expect(chips).not.toContainText("Незавершённые");
});

test("the status menu stays reachable above the feedback button and returns focus", async ({
  page,
  external,
  isMobile,
}) => {
  await openList(page);
  const trigger = page.getByRole("button", { name: /^Статус задачи:/ });
  const menu = page.getByRole("menu", { name: "Выбор статуса задачи" });
  const feedback = page.getByRole("button", {
    name: "Сообщить об ошибке или предложить улучшение",
  });
  await expect(trigger).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await trigger.click();
  await expect(menu).toBeVisible();
  await expect(menu).toBeInViewport({ ratio: 1 });
  if (isMobile) {
    // Check the hit target at the overlap, including ancestor stacking contexts.
    await expect(feedback).toBeInViewport({ ratio: 1 });
    const box = (await feedback.boundingBox())!;
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    expect(
      await menu.evaluate((el, { x, y }) => el.contains(document.elementFromPoint(x, y)), point),
    ).toBe(true);
  }
  await menu.getByRole("menuitem", { name: "В работе" }).click({ trial: true });
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(feedback).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(0);
  expect(
    external.filter(
      (origin) =>
        !/(^|\.)(vk\.(ru|com)|fonts\.(googleapis|gstatic)\.com)$/.test(new URL(origin).hostname),
    ),
  ).toEqual([]);
});

test("the task title stays readable when navigation and team columns appear", async ({
  page,
  external,
  isMobile,
}) => {
  const title = "Подготовить раздаточные материалы для участников конференции";
  await openList(page, {
    task_key: "DM2026REGATTA-1180",
    title,
    deadline_at: "2038-02-28T20:59:00Z",
    updated_at: "2020-12-29T18:44:00Z",
    scope_title: "Зимняя смена студенческой школы",
  });
  const table = page.getByRole("table", { name: "Список задач" });
  const link = table.getByRole("link", { name: title });
  await expect(link).toBeVisible();
  await page.evaluate(() => document.fonts.ready);

  // Resize the same list across the sidebar, team, and long date breakpoints.
  const widths = isMobile
    ? [320, 390, 768]
    : [
        769, 792, 793, 960, 961, 1024, 1088, 1089, 1100, 1101, 1240, 1241, 1268, 1269, 1280, 1360,
        1468, 1469, 961,
      ];
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    const dimensions = await link.evaluate((titleLink) => {
      const row = titleLink.closest("tr")!;
      const visible = (selector: string) =>
        row.querySelector(selector)!.getBoundingClientRect().width > 0;
      const headers = Array.from(row.closest("table")!.querySelectorAll("th"));
      return {
        titleWidth: titleLink.getBoundingClientRect().width,
        clippedHeaders: headers
          .filter((cell) => cell.scrollWidth > cell.clientWidth + 1)
          .map((cell) => cell.textContent),
        sortButtons: headers.filter((cell) => cell.querySelector("button")?.getClientRects().length)
          .length,
        team: visible('[data-label="Команда"]'),
        status: visible('[data-label="Статус"]'),
        overflow: document.documentElement.scrollWidth - innerWidth,
      };
    });
    const at = "viewport " + width;
    expect.soft(dimensions.titleWidth, at).toBeGreaterThanOrEqual(120);
    expect.soft(dimensions.clippedHeaders, at).toEqual([]);
    expect.soft(dimensions.sortButtons, at).toBe(isMobile ? 0 : 2);
    expect.soft(dimensions.team, at).toBe(width > 1100);
    expect.soft(dimensions.status, at).toBe(true);
    expect.soft(dimensions.overflow, at).toBeLessThanOrEqual(0);
  }
  expect(external).toEqual([]);
});
