import { test, expect } from "./fixtures";
import { createFixtures } from "../src/mocks/fixtures";

test("the status menu stays reachable above the feedback button and returns focus", async ({
  page,
  external,
  isMobile,
}) => {
  const fixtures = createFixtures("chair");
  const task = fixtures.tasks[0];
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
