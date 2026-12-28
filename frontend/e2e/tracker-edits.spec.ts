import { createFixtures } from "../src/mocks/fixtures";
import { richText } from "../src/utils/api/contract";
import { expect, test } from "./fixtures";

test.beforeEach(async ({ page, external }) => {
  expect(external).toHaveLength(0);
  const data = createFixtures("chair");
  const task = { ...data.tasks[0], capabilities: ["move_task", "comment_task"] };
  const season = { ...data.seasons[0], season_id: task.season_id, title: "Текущий сезон" };
  const comments = { items: [data.comments[0]], next_cursor: null };
  const headers = { "X-Session-Context": "synthetic" };
  const responses: Record<string, unknown> = {
    "/api/session": data.session,
    "/api/profile/me": data.profile,
    "/api/notifications/unread-count": { count: 0 },
    "/api/seasons": { items: [season], next_cursor: null },
    [`/api/tasks/${task.task_key}`]: task,
    [`/api/tasks/${task.task_id}`]: task,
    [`/api/tasks/${task.task_id}/comments`]: comments,
    [`/api/tasks/${task.task_id}/move-targets`]: [
      {
        queue_id: "destination",
        key: "FEST",
        name: "Подготовка фестиваля",
        scope_title: "Фестиваль",
        season_title: "Следующий сезон",
        requires_reason: true,
      },
    ],
  };
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (request.method() === "PATCH" && pathname === "/api/comments/comment-1") {
      comments.items[0] = {
        ...comments.items[0],
        revision: 2,
        content: richText("Правка коллеги"),
      };
      return route.fulfill({
        status: 409,
        headers,
        json: { detail: { code: "revision_conflict", message: "Conflict", fields: {} } },
      });
    }
    const json = responses[pathname];
    if (!json || request.method() !== "GET") return route.fulfill({ status: 404 });
    return route.fulfill({ json, headers });
  });
  await page.goto(`/tasks/${task.task_key}`);
});

test("the move confirmation names both seasons and the loss of KKR", async ({ page }) => {
  const parameters = page.getByRole("complementary", { name: "Параметры задачи" });
  await expect(parameters).toBeVisible();
  const move = parameters.getByRole("button", { name: "Перенести задачу" });
  if (!(await move.isVisible())) await parameters.locator("summary").first().click();
  await move.click();
  const dialog = page.getByRole("dialog", { name: "Перенести задачу" });
  await dialog.locator('[name="destination_queue"]').selectOption("destination");
  const next = dialog.getByRole("button", { name: "Продолжить" });
  await next.click();
  await expect(dialog.getByText("Обязательное поле")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Да, перенести" })).toHaveCount(0);
  await dialog.locator('[name="reason"]').fill("Переносим подготовку на следующий сезон");
  await next.click();
  const warning = dialog.getByRole("alert");
  await expect(warning).toContainText("Текущий сезон");
  await expect(warning).toContainText("Следующий сезон");
  await expect(warning).toContainText("ККР задачи сбросится");
  await dialog.getByRole("button", { name: "Да, перенести" }).click({ trial: true });
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test("a conflicting edit leaves the comment draft and the saved version accessible", async ({
  page,
}) => {
  const article = page.locator("#task-comment-comment-1");
  await article.locator('header [aria-haspopup="menu"]').click();
  await page.getByText("Редактировать", { exact: true }).click();
  const editor = article.locator("textarea").first();
  await editor.fill("Мой черновик");
  await article.getByRole("button", { name: "Сохранить комментарий" }).click();
  await article.getByRole("button", { name: "Обновить данные" }).click();
  await expect(editor).toHaveValue("Мой черновик");
  await article.getByText("Актуальные сохранённые значения").click();
  await expect(article.getByText("Правка коллеги")).toBeVisible();
  await article.getByRole("button", { name: "Заменить мой ввод сохранёнными значениями" }).click();
  await expect(editor).toHaveValue("Правка коллеги");
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(1);
});
