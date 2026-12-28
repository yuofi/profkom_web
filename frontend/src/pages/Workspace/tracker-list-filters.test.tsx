// @vitest-environment jsdom
import { act } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { installMockTransport } from "../../mocks/transport";
import { change, mountWorkspace, waitForPage } from "../../test/workspace";
import { tasksApi } from "../../utils/api/tasks.api";
import { TrackerListPage } from "./TrackerList";

function HistoryControls() {
  const { search, hash } = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-location>
        {search}
        {hash}
      </output>
      <button onClick={() => navigate(-1)}>Browser back</button>
    </>
  );
}

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let transport: ReturnType<typeof installMockTransport> | undefined;
afterEach(async () => {
  await page?.cleanup();
  page = undefined;
  transport?.restore();
  transport = undefined;
  vi.restoreAllMocks();
});

async function openList(path: string, inQueue = false) {
  transport = installMockTransport("chair", { delay: 0 });
  const list = vi.spyOn(tasksApi, "listPage").mockResolvedValue({
    items: [],
    next_cursor: null,
    total: 0,
    scopes: [],
    assignees: [],
  });
  const queue = inQueue ? transport.state.queues[0] : undefined;
  const mount = await mountWorkspace(
    <>
      <TrackerListPage queue={queue} />
      <HistoryControls />
    </>,
    { path },
  );
  page = mount;
  await waitForPage(mount);
  const { container } = mount;
  const active = container.querySelector('[aria-label="Активные фильтры"]')!;
  const click = async (label: string) => {
    const buttons = [...container.querySelectorAll("button")];
    const button = buttons.find(
      (item) => (item.getAttribute("aria-label") ?? item.textContent) === label,
    );
    await act(async () => button!.click());
    await waitForPage(mount);
  };
  return {
    ...mount,
    list,
    click,
    address: () => container.querySelector("[data-location]")!.textContent!,
    labels: () =>
      [...active.querySelectorAll("span > button")].map(
        (item) => item.parentElement!.firstChild!.textContent,
      ),
  };
}

it("keeps the chip order and restores the original cursor, search and season on browser back", async () => {
  const selection =
    "queue_id=queue-tasks&mine=false&status=open&task_type=epic&priority=urgent&favorite=false" +
    "&q=TASK%2B1&season_id=season-1&scope_kind=chair&scope_id=chair&assignee_user_id=999999&unfinished=true&overdue=true";
  const oldPage = "cursor=c3&page=3&prev_cursor=c2";
  const { address, labels, list, click } = await openList(`/tasks?${selection}&${oldPage}#list`);
  const original = `?${selection}&${oldPage}&sort=deadline&order=asc#list`;
  expect(address()).toBe(original);
  const originalLabels = [
    "Очередь: Задачи встречи",
    "Все доступные",
    "Статус: Открыта",
    "Тип: Эпик",
    "Приоритет: Срочный",
    "Неизбранные задачи",
    "Поиск: TASK+1",
    "Сезон: Осень и зима 2026",
    "Команда: Работа председателя",
    "Исполнитель: выбран",
    "Незавершённые",
    "Просроченные",
  ];
  expect(labels()).toEqual(originalLabels);
  await click("Убрать фильтр: Команда");
  const remaining = new URLSearchParams(selection);
  remaining.delete("scope_id");
  remaining.delete("scope_kind");
  expect(address()).toBe(`?${remaining}&sort=deadline&order=asc`);
  expect(list.mock.lastCall?.[0]).toEqual({
    ...Object.fromEntries(remaining),
    sort: "deadline",
    order: "asc",
    include_facets: false,
    limit: 20,
  });
  await click("Browser back");
  expect(address()).toBe(original);
  expect(labels()).toEqual(originalLabels);
});

it("keeps an explicit empty unfinished filter after removing a false mine filter", async () => {
  const { labels, address, click, list } = await openList("/tasks?mine=false&unfinished=");
  expect(labels()).toEqual(["Все доступные"]);
  await click("Убрать фильтр: Назначение");
  expect(labels()).toEqual([]);
  expect(address()).toBe("?unfinished=&sort=updated&order=desc");
  expect(list.mock.lastCall?.[0]).not.toHaveProperty("unfinished");
});

it.each([
  { path: "/tasks", status: "closed" },
  { path: "/tasks", status: "cancelled" },
  { path: "/tasks/TASK", status: "closed" },
  { path: "/tasks/TASK", status: "cancelled" },
])(
  "turns off unfinished at $path when selecting $status",
  async ({ path, status }) => {
    const inQueue = path !== "/tasks";
    const mounted = await openList(path + "?unfinished=true&sort=created&order=desc", inQueue);
    await change(
      mounted.container.querySelector<HTMLSelectElement>('select[aria-label="Статус"]')!,
      status,
    );
    await waitForPage(mounted);
    expect(mounted.labels()).toEqual([
      status === "closed" ? "Статус: Закрыта" : "Статус: Отменена",
    ]);
    expect(mounted.list.mock.lastCall?.[0]).toMatchObject({
      ...(inQueue ? { queue_id: "queue-tasks" } : {}),
      status,
      unfinished: "false",
      sort: "created",
      order: "desc",
    });
  },
);


it("keeps the home selection until the matching assignment and season chips are removed", async () => {
  const page = await openList("/tasks?mine=true&watching=true&live_only=true&unfinished=true&overdue=true");
  expect(page.labels()).toContain("Мои и наблюдаемые");
  expect(page.labels()).toContain("Без закрытых сезонов");
  expect(page.list.mock.lastCall?.[0]).toMatchObject({
    mine: "true", watching: "true", live_only: "true", unfinished: "true", overdue: "true",
  });
  await page.click("Убрать фильтр: Назначение");
  expect(page.address()).not.toContain("watching");
  expect(page.list.mock.lastCall?.[0]).not.toHaveProperty("watching");
  expect(page.list.mock.lastCall?.[0]).toHaveProperty("live_only", "true");
  await page.click("Убрать фильтр: Сезон");
  expect(page.list.mock.lastCall?.[0]).not.toHaveProperty("live_only");
  expect(page.list.mock.lastCall?.[0]).toHaveProperty("overdue", "true");
});
