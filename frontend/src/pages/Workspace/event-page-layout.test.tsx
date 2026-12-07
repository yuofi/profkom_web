// @vitest-environment jsdom
import { Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { installMockTransport } from "../../mocks/transport";
import { mountWorkspace, waitForPage } from "../../test/workspace";
import { eventPeriod } from "./eventDates";
import { EventPage, SubeventPage } from "./EventPages";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let mock: ReturnType<typeof installMockTransport> | undefined;
afterEach(async () => { await page?.cleanup(); page = undefined; mock?.restore(); mock = undefined; vi.restoreAllMocks();vi.useRealTimers(); });
// Dates keep their words together with no-break spaces.
const plain = (text?: string | null) => (text ?? "").replace(/\u00a0/g, " ");
const routes = <Routes><Route path="/events/:id" element={<EventPage />} /><Route path="/subevents/:id" element={<SubeventPage />} /></Routes>;

it("keeps the cards of an event and a subevent page in one spaced stack (EV-12)", async () => {
  mock = installMockTransport("chair", { delay: 0 });const event = mock.state.events[0], sub = mock.state.subevents[0];
  for (const path of [`/events/${event.event_id}`, `/subevents/${sub.subevent_id}`]) {
    page = await mountWorkspace(routes, { path });await waitForPage(page);
    const stack = page.container.querySelector("header")!.parentElement!;
    expect(stack.className).toContain("stack");
    expect(stack.querySelectorAll(":scope > section").length).toBeGreaterThan(1);
    await page.cleanup();page = undefined;
  }
});

it("keeps navigation tabs and other work links under the full-width subevent title (EV-13)", async () => {
  mock = installMockTransport("chair", { delay: 0 });const sub = mock.state.subevents[0];
  page = await mountWorkspace(routes, { path: `/subevents/${sub.subevent_id}` });await waitForPage(page);
  const header = page.container.querySelector("header")!;
  // The header has one content column: the title is not squeezed by a side column of actions.
  expect([...header.children].filter(child => child.getAttribute("aria-hidden") !== "true")).toHaveLength(1);
  const actions = header.querySelector('[role="group"][aria-label="Действия подмероприятия"]')!;
  expect([...actions.querySelectorAll("a")].map(link => link.textContent)).toEqual(["Отчёты", "Созвон", "Учесть волонтёрскую работу"]);
  const tabs = header.querySelector('[aria-label="Вкладки мероприятия"]')!;
  expect([...tabs.querySelectorAll("a")].map(link => link.textContent)).toEqual(["Обзор", "Задачи", "Команда", "Настройки"]);
  expect(tabs.querySelector('[aria-current="page"]')?.textContent).toBe("Обзор");
  expect(page.container.querySelector("#team h2")?.textContent).toBe("Команда");
  const work = [...page.container.querySelectorAll("h2")].find(heading => heading.textContent === "Рабочая информация")!.closest("section")!;
  expect(work.querySelector("a[href^='/tasks'], a[href^='/reports'], a[href^='/meetings']")).toBeNull();
  expect(header.querySelector("nav a")?.getAttribute("title")).toBe(mock.state.events.find(event => event.event_id === sub.event_id)!.title);
});

it.each([[0, 0], [1, 1], [4, 4], [5, 4]])(
  "shows the first %i available subevents up to four (%i shown) in list order",
  async (total, shown) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-20T12:00:00Z"));
    mock = installMockTransport("chair", { delay: 0 });
    const event = mock.state.events[0];
    const template = mock.state.subevents[0];
    const children = [
      { title: "Прошедшее", starts_at: "2026-10-01T15:00:00Z", ends_at: "2026-10-01T17:00:00Z" },
      { title: "Поздняя встреча", starts_at: "2026-11-18T15:00:00Z" },
      { title: "Даты неизвестны", starts_at: null },
      { title: "Ранняя встреча", starts_at: "2026-11-02T15:00:00Z" },
      { title: "Первая по дате встреча", starts_at: "2026-10-21T15:00:00Z" },
    ].slice(0, total);
    mock.state.subevents.splice(0, mock.state.subevents.length, ...children.map((child, index) => ({
      ...template,
      ...child,
      ends_at: child.ends_at ?? null,
      subevent_id: `child-${index}`,
    })));

    page = await mountWorkspace(routes, { path: `/events/${event.event_id}` });
    await waitForPage(page);
    const nearest = page.container.querySelector('ul[aria-label="Ближайшие подмероприятия"]');
    const all = page.container.querySelector('ul[aria-label="Все подмероприятия"]');
    const titles = (list: Element) => [...list.querySelectorAll("h3 a")].map(link => link.textContent);
    if (shown === 0) {
      expect(nearest).toBeNull();
      expect(all).toBeNull();
      expect(page.container.textContent).toContain("Подмероприятий пока нет.");
      return;
    }

    expect(titles(nearest!)).toEqual(children.slice(0, shown).map(child => child.title));
    expect(titles(all!)).toEqual(children.map(child => child.title));
    expect(plain(nearest!.querySelector("li small")?.textContent)).toBe("1 окт. 2026 г., 18:00–20:00");
  },
);

it("shows both dates when an event spans more than one day (EV-27)", () => {
  expect(plain(eventPeriod({ starts_at: "2026-10-31T15:00:00Z", ends_at: "2026-11-01T17:00:00Z" }))).toBe("31 окт. 2026 г., 18:00 — 1 нояб. 2026 г., 20:00");
});
