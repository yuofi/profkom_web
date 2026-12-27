// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { change, field, settle, submit, waitForPage } from "../../test/workspace";
import { createFixtures } from "../../mocks/fixtures";
import { installMockTransport } from "../../mocks/transport";
import { SessionContext } from "../../utils/session";
import { workspaceQueryCache } from "../../utils/api/invalidation";
import { workspaceApi } from "../../utils/api/workspace.api";
import { EventsListPage, SubeventEditPage, SubeventPage } from "./EventPages";
import { MaterialsPage } from "./MaterialPages";
import { CalendarPage, DashboardPage } from "./WorkspacePages";
import { TrackerListPage } from "./TrackerList";

type Mounted = Awaited<ReturnType<typeof mount>>;
let page: Mounted | undefined;
let mock: ReturnType<typeof installMockTransport> | undefined;
afterEach(async () => { await page?.cleanup(); page = undefined; mock?.restore(); mock = undefined; vi.restoreAllMocks(); });

/** A data router with a previous page, so "Back" shows whether filters added history entries. */
async function mount(path: string) {
  const container = document.createElement("div");document.body.append(container);
  const root = createRoot(container), client = new QueryClient({ queryCache: workspaceQueryCache(), defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  const router = createMemoryRouter([
    { path: "/previous", element: <p>Предыдущая страница</p> },
    { path: "/events", element: <EventsListPage /> },
    { path: "/materials", element: <MaterialsPage /> },
    { path: "/calendar", element: <CalendarPage /> },
    { path: "/subevents/:id", element: <SubeventPage /> },
    { path: "/subevents/:id/edit", element: <SubeventEditPage /> },
    { path: "/tasks", element: <TrackerListPage /> },
    { path: "/", element: <DashboardPage /> },
  ], { initialEntries: ["/previous", path], initialIndex: 1 });
  await act(async () => root.render(<QueryClientProvider client={client}><SessionContext.Provider value={{ session: createFixtures("chair").session, loading: false, error: null, refresh: () => {} }}><RouterProvider router={router} /></SessionContext.Provider></QueryClientProvider>));
  const result = { container, client, router, cleanup: async () => { await act(async () => root.unmount());router.dispose();client.clear();container.remove(); } };
  await waitForPage(result);return result;
}
async function type(input: HTMLInputElement, text: string) { for (let length = 1; length <= text.length; length++) await change(input, text.slice(0, length)); await settle(); }
async function back() { await act(async () => { await page!.router.navigate(-1); }); await settle(); }

it.each([
  ["/tasks", 'input[aria-label="Поиск задач"]'],
  ["/events", 'input[placeholder="Найти мероприятие"]'],
  ["/calendar", 'input[placeholder="Название или ключ задачи"]'],
  ["/materials", '[data-site-tour-anchor="guide-filters"] input'],
])("%s keeps the caret after a middle paste and follows history changes (WEBSUPPORT-56)", async (path, selector) => {
  mock = installMockTransport("chair", { delay: 0 });
  page = await mount(`${path}?q=Абвг`);
  const { container, router } = page;
  const input = container.querySelector<HTMLInputElement>(selector)!;
  input.focus();
  await act(async () => {
    // The browser inserts text and moves the caret before React receives input.
    input.setRangeText("12", 1, 1, "end");
    input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: "12" }));
  });
  expect(new URLSearchParams(router.state.location.search).get("q")).toBe("А12бвг");
  expect(router.state.historyAction).toBe("REPLACE");
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("А12бвг");
  expect([input.selectionStart, input.selectionEnd]).toEqual([3, 3]);

  await act(async () => { await router.navigate(path); });
  expect(input.value).toBe("");
  await back();
  expect(input.value).toBe("А12бвг");
});

it("event search, participation and phase filters replace the history entry (EV-03)", async () => {
  mock = installMockTransport("chair", { delay: 0 });page = await mount("/events");
  await type(page.container.querySelector<HTMLInputElement>('input[type="search"]')!, "Посвят");
  expect(page.router.state.location.search).toBe(`?q=${encodeURIComponent("Посвят")}`);
  await act(async () => [...page!.container.querySelectorAll<HTMLButtonElement>('[aria-label="Показать мероприятия"] button')].find(item => item.getAttribute("aria-label") === "Ближайшие")!.click());
  await change([...page.container.querySelectorAll<HTMLSelectElement>("select")][0], "mine");
  expect(new URLSearchParams(page.router.state.location.search).get("phase")).toBe("upcoming");
  expect(page.router.state.historyAction).toBe("REPLACE");
  await back();
  expect(page.router.state.location.pathname).toBe("/previous");
});

it("calendar search and filters replace the entry, while period navigation still adds steps (EV-03)", async () => {
  mock = installMockTransport("chair", { delay: 0 });page = await mount("/calendar?view=week&date=2026-11-02&month=2026-11");
  await type(page.container.querySelector<HTMLInputElement>('input[placeholder="Название или ключ задачи"]')!, "Созвон");
  await change(page.container.querySelector<HTMLSelectElement>("select")!, "all");
  expect(new URLSearchParams(page.router.state.location.search).get("q")).toBe("Созвон");
  expect(new URLSearchParams(page.router.state.location.search).get("mine")).toBe("false");
  await act(async () => [...page!.container.querySelectorAll<HTMLButtonElement>("button")].find(item => item.getAttribute("aria-label") === "Следующая неделя")!.click());await settle();
  expect(page.router.state.historyAction).toBe("PUSH");
  expect(new URLSearchParams(page.router.state.location.search).get("date")).toBe("2026-11-09");
  await back();
  expect(new URLSearchParams(page.router.state.location.search).get("date")).toBe("2026-11-02");
  expect(new URLSearchParams(page.router.state.location.search).get("q")).toBe("Созвон");
  await back();
  expect(page.router.state.location.pathname).toBe("/previous");
});

it("the watched-tasks choice is kept in the URL across returns without a history step (EV-31)", async () => {
  mock = installMockTransport("chair", { delay: 0 });const home = vi.spyOn(workspaceApi, "home");
  page = await mount("/");
  const box = () => page!.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(box().checked).toBe(false);
  await act(async () => box().click());await waitForPage(page);
  expect(box().checked).toBe(true);
  expect(page.router.state.location.search).toBe("?watching=1");
  expect(page.router.state.historyAction).toBe("REPLACE");
  expect(home).toHaveBeenLastCalledWith(true);
  await act(async () => { await page!.router.navigate("/events"); });await waitForPage(page);
  await back();await waitForPage(page);
  expect(page.router.state.location.search).toBe("?watching=1");
  expect(box().checked).toBe(true);
});

it("the subevent editor returns to the page it was opened from, so Back never repeats it (EV-07)", async () => {
  mock = installMockTransport("chair", { delay: 0 });const sub = mock.state.subevents[0];
  const link = (text: string) => [...page!.container.querySelectorAll<HTMLAnchorElement>("a")].find(item => item.textContent === text)!;
  const edit = async () => { await act(async () => link("Настройки").click());await waitForPage(page!, () => !!page!.container.querySelector('[name="title"]')); };
  page = await mount(`/subevents/${sub.subevent_id}`);
  // Saving goes back to the subevent's own entry instead of adding an identical one.
  await edit();
  expect(page.router.state.location.pathname).toBe(`/subevents/${sub.subevent_id}/edit`);
  await change(field(page.container, "title"), "Лекции и встречи — новое");await submit(page.container.querySelector("form")!);await waitForPage(page);
  expect(page.router.state.location.pathname).toBe(`/subevents/${sub.subevent_id}`);
  expect(page.router.state.historyAction).toBe("POP");
  // Cancel goes back too: Back from the subevent does not reopen the editor.
  await edit();
  await act(async () => link("Отмена").click());await waitForPage(page);
  expect(page.router.state.location.pathname).toBe(`/subevents/${sub.subevent_id}`);
  expect(page.router.state.historyAction).toBe("POP");
  await back();
  expect(page.router.state.location.pathname).toBe("/previous");
  await page.cleanup();
  // An editor opened at its own address replaces itself with the saved subevent.
  page = await mount(`/subevents/${sub.subevent_id}/edit`);await waitForPage(page, () => !!page!.container.querySelector('[name="title"]'));
  await change(field(page.container, "title"), "Лекции и встречи — ещё");await submit(page.container.querySelector("form")!);await waitForPage(page);
  expect(page.router.state.location.pathname).toBe(`/subevents/${sub.subevent_id}`);
  expect(page.router.state.historyAction).toBe("REPLACE");
  await back();
  expect(page.router.state.location.pathname).toBe("/previous");
});

it("returns from settings to the same filtered subevent tasks and links to the team", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const sub = mock.state.subevents[0];
  const event = mock.state.events.find(item => item.event_id === sub.event_id)!;
  const search = `?scope_kind=subevent&scope_id=${sub.subevent_id}&q=example`;
  const resolvedSearch = `${search}&sort=updated&order=desc`;
  page = await mount(`/tasks${search}`);
  const crumbs = page.container.querySelector('[aria-label="Путь к разделу мероприятия"]')!;
  const tabs = () => page!.container.querySelector('[aria-label="Вкладки мероприятия"]')!;
  const link = (label: string, scope: ParentNode = page!.container) =>
    [...scope.querySelectorAll<HTMLAnchorElement>("a")].find(item => item.textContent === label)!;

  expect(link(event.title, crumbs).getAttribute("href")).toBe(`/events/${event.event_id}`);
  expect(link(sub.title, crumbs).getAttribute("href")).toBe(`/subevents/${sub.subevent_id}`);
  expect(tabs().querySelector('[aria-current="page"]')?.textContent).toBe("Задачи");

  await act(async () => link("Настройки", tabs()).click());
  await waitForPage(page, () => !!page!.container.querySelector('[name="title"]'));
  expect(link("Задачи", tabs()).getAttribute("href")).toBe(`/tasks${resolvedSearch}`);
  await act(async () => link("Отмена").click());
  await waitForPage(page);

  expect(page.router.state.location.search).toBe(resolvedSearch);
  await act(async () => link("Команда", tabs()).click());
  await waitForPage(page);
  expect(page.router.state.location.hash).toBe("#team");
  expect(page.container.querySelector("#team h2")?.textContent).toBe("Команда");
  expect(tabs().querySelector('[aria-current="location"]')?.textContent).toBe("Команда");
});
