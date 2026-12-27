// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFixtures } from "../../mocks/fixtures";
import { installMockTransport } from "../../mocks/transport";
import { change, mountWorkspace, waitForPage } from "../../test/workspace";
import { directoryApi } from "../../utils/api/directory.api";
import { membershipApi } from "../../utils/api/membership.api";
import { ApiError } from "../../utils/api/request";
import { taskQueuesApi } from "../../utils/api/taskQueues.api";
import { tasksApi } from "../../utils/api/tasks.api";
import { TrackerListPage } from "./TrackerList";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let transport: ReturnType<typeof installMockTransport>;
beforeEach(() => {
  transport = installMockTransport("chair", { delay: 0 });
});
afterEach(async () => {
  await page?.cleanup();
  page = undefined;
  transport.restore();
  vi.restoreAllMocks();
});

function Address() {
  const { pathname, search } = useLocation();
  return (
    <output data-location>
      {pathname}
      {search}
    </output>
  );
}

const task = { ...createFixtures("chair").tasks[0], task_key: "TEST-1" };
const firstPage = { items: [task], total: 45, next_cursor: "second" };

async function open(path: string, trackerCursors?: unknown) {
  // Keep old cached values on errors to exercise the page's own access checks.
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  const result = await mountWorkspace(
    <>
      <Routes>
        <Route
          path="/restore"
          element={<Navigate to={path} replace state={{ trackerCursors }} />}
        />
        <Route path="/tasks" element={<TrackerListPage />} />
        <Route path="/tasks/:key" element={<p>Карточка</p>} />
      </Routes>
      <Address />
    </>,
    { path: trackerCursors ? "/restore" : path, client },
  );
  page = result;
  await waitForPage(result);
  const { container } = result;
  const address = () => container.querySelector("[data-location]")!.textContent!;
  async function click(text: string) {
    const button = [...container.querySelectorAll("button")].find(
      (item) => item.textContent?.trim() === text,
    )!;
    await act(async () => button.click());
    await waitForPage(result);
  }
  return {
    ...result,
    click,
    address,
    params: () => new URL(address(), "http://localhost").searchParams,
  };
}

it.each([
  { stack: ["", "c2", "wrong"] },
  { stack: ["", 42, "c3"] },
  { stack: ["", "c2", "extra", "c3"] },
])("uses only the URL's return cursor when history is inconsistent ($stack)", async ({ stack }) => {
  vi.spyOn(tasksApi, "listPage").mockResolvedValue(firstPage);
  const { click, params } = await open("/tasks?cursor=c4&page=4&prev_cursor=c3&mine=true", stack);
  await click("Назад");
  expect(Object.fromEntries(params())).toEqual({
    mine: "true",
    cursor: "c3",
    page: "3",
    sort: "deadline",
    order: "asc",
  });
  await click("Назад");
  expect(Object.fromEntries(params())).toEqual({ mine: "true", sort: "deadline", order: "asc" });
});

it("walks forward twice and resets the cursor chain on a panel sort, keeping the search", async () => {
  const list = vi
    .spyOn(tasksApi, "listPage")
    .mockResolvedValueOnce(firstPage)
    .mockResolvedValueOnce({ ...firstPage, next_cursor: "third" })
    .mockResolvedValue(firstPage);
  const view = await open("/tasks?q=TEST");
  await view.click("Далее");
  await view.click("Далее");
  expect(Object.fromEntries(view.params())).toMatchObject({
    cursor: "third",
    prev_cursor: "second",
    page: "3",
  });
  await act(async () =>
    view.container.querySelector<HTMLElement>("summary[title='Добавить фильтр']")!.click(),
  );
  await waitForPage(view);
  const sort = view.container.querySelector<HTMLSelectElement>("select[aria-label='Сортировать']")!;
  await change(sort, "priority");
  await waitForPage(view);
  expect(Object.fromEntries(view.params())).toEqual({ q: "TEST", sort: "priority", order: "asc" });
  expect(list.mock.lastCall?.[0]).not.toHaveProperty("cursor");
  await change(sort, "updated");
  await waitForPage(view);
  expect(Object.fromEntries(view.params())).toEqual({ q: "TEST", sort: "updated", order: "desc" });
});

it("retries a transient failure on the same page and hides stale rows, paging and retry on refusal", async () => {
  const list = vi
    .spyOn(tasksApi, "listPage")
    .mockResolvedValueOnce(firstPage)
    .mockRejectedValueOnce(new ApiError("Сбой", 503))
    .mockRejectedValueOnce(new ApiError("Доступ закрыт", 403));
  const view = await open("/tasks?cursor=second&page=2&unfinished=true");
  const { container, client, click } = view;
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["tasks", "page"] });
  });
  await waitForPage(view);
  expect(container.querySelector("[role=alert]")).not.toBeNull();
  expect(container.textContent).toContain(task.title);
  expect(container.textContent).toContain("Страница 2");
  await click("Обновить данные");
  expect(container.querySelector("[role=alert]")).not.toBeNull();
  expect(container.textContent).not.toContain(task.title);
  expect(container.textContent).not.toContain("Страница 2");
  expect(container.textContent).not.toContain("Обновить данные");
  expect(list.mock.lastCall?.[0]).toMatchObject({ cursor: "second", unfinished: "true" });
});

it("withdraws creation in the selected block on access refusal, even if its old capability is cached", async () => {
  const block = transport.state.blocks[0];
  vi.spyOn(tasksApi, "listPage").mockResolvedValue(firstPage);
  vi.spyOn(taskQueuesApi, "createAccess").mockResolvedValue({ can_create_task: false });
  vi.spyOn(membershipApi, "block")
    .mockResolvedValueOnce({ ...block, capabilities: ["create_task"] })
    .mockRejectedValueOnce(new ApiError("Доступ закрыт", 403));
  const view = await open(`/tasks?scope_kind=block&scope_id=${block.block_id}`);
  const link = () => view.container.querySelector("a[title='Создать задачу']");
  expect(link()?.getAttribute("href")).toBe(
    `/tasks/new?scope_kind=block&scope_id=${block.block_id}`,
  );
  await act(async () => {
    await view.client.invalidateQueries();
  });
  await waitForPage(view);
  expect(link()).toBeNull();
  expect(view.container.textContent).toContain(task.title);
});

it("leaves keyboard events on inner controls alone and opens a focused row with Space", async () => {
  vi.spyOn(tasksApi, "listPage").mockResolvedValue(firstPage);
  const { container, address } = await open("/tasks");
  const row = container.querySelector<HTMLElement>("tbody tr")!;
  const inner = row.querySelector<HTMLAnchorElement>("a[href='/tasks/TEST-1']")!;
  const press = async (target: HTMLElement, key: string) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    await act(async () => {
      target.focus();
      target.dispatchEvent(event);
    });
    return event.defaultPrevented;
  };
  expect(await press(inner, "Enter")).toBe(false);
  expect(await press(row, "Tab")).toBe(false);
  expect(container.querySelector("table")).not.toBeNull();
  expect(await press(row, " ")).toBe(true);
  expect(address()).toBe("/tasks/TEST-1");
});

it("keeps the filter panel open in an assignee popup and closes one layer per Escape", async () => {
  const view = await open("/tasks");
  const summary = view.container.querySelector<HTMLElement>("summary[title='Добавить фильтр']")!;
  const panel = summary.closest("details")!;
  await act(async () => summary.click());
  await waitForPage(view);
  const picker = panel.querySelector<HTMLInputElement>("input[placeholder='Все исполнители']")!;
  await act(async () => picker.focus());
  const popup = document.querySelector("[role='listbox'][aria-label='Исполнитель']")!;
  await act(async () => {
    popup.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  });
  expect(panel.open).toBe(true);
  const escape = () =>
    act(async () => {
      picker.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
  await escape();
  expect(picker.getAttribute("aria-expanded")).toBe("false");
  expect(panel.open).toBe(true);
  await escape();
  expect(panel.open).toBe(false);
  expect(document.activeElement).toBe(summary);
});

it("offers ordinary assignees but no self filter for a service account", async () => {
  const session = { ...createFixtures("chair").session, service_account: true };
  page = await mountWorkspace(<TrackerListPage />, { path: "/tasks", session });
  await waitForPage(page);
  const { container } = page;
  await act(async () =>
    container.querySelector<HTMLElement>("summary[title='Добавить фильтр']")!.click(),
  );
  await waitForPage(page);
  expect(container.querySelector("[aria-label='Я — фильтр по себе']")).toBeNull();
  const picker = container.querySelector<HTMLInputElement>("input[placeholder='Все исполнители']")!;
  await act(async () => picker.focus());
  await change(picker, "мария");
  expect(
    document.querySelector("[role='listbox'][aria-label='Исполнитель']")?.textContent,
  ).toContain("Орлова Мария");
});

it("drops cached picker options on a directory refusal but still allows filtering by self", async () => {
  const contacts = vi.spyOn(directoryApi, "contacts");
  const view = await open("/tasks");
  const { container, client } = view;
  await act(async () =>
    container.querySelector<HTMLElement>("summary[title='Добавить фильтр']")!.click(),
  );
  await waitForPage(view);
  const picker = container.querySelector<HTMLInputElement>("input[placeholder='Все исполнители']")!;
  await act(async () => picker.focus());
  const options = () =>
    document.querySelector("[role='listbox'][aria-label='Исполнитель']")!.textContent;
  expect(options()).toContain("Орлова Мария");
  contacts.mockRejectedValue(new ApiError("Доступ закрыт", 403));
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["contacts"] });
  });
  await waitForPage(view);
  expect(options()).not.toContain("Орлова Мария");
  await view.click("Я");
  expect(view.params().get("assignee_user_id")).toBe(
    String(createFixtures("chair").session.user_id),
  );
});

it("starts the task list before looking up the labels of filters in a shared URL", async () => {
  const list = vi.spyOn(tasksApi, "listPage").mockResolvedValue(firstPage);
  const scopes = vi.spyOn(tasksApi, "facets");
  const people = vi.spyOn(directoryApi, "contacts");
  await open("/tasks?scope_kind=chair&scope_id=chair&assignee_user_id=101");
  expect(list).toHaveBeenCalledOnce();
  expect(scopes).toHaveBeenCalledOnce();
  expect(people).toHaveBeenCalledOnce();
  expect(list).toHaveBeenCalledBefore(scopes);
  expect(list).toHaveBeenCalledBefore(people);
});
