// @vitest-environment jsdom
import { getByRole, queryByRole } from "@testing-library/dom";
import { act } from "react";
import { Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { installMockTransport } from "../../mocks/transport";
import { mountWorkspace, waitForPage } from "../../test/workspace";
import { eventsApi } from "../../utils/api/events.api";
import { EventPage, SubeventPage } from "./EventPages";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
let mock: ReturnType<typeof installMockTransport> | undefined;
afterEach(async () => {
  await page?.cleanup();
  page = undefined;
  mock?.restore();
  mock = undefined;
  vi.restoreAllMocks();
});

async function click(name: string) {
  await act(async () => getByRole(page!.container, "button", { name }).click());
  await waitForPage(page!);
}

it("confirms closure before sending the displayed revision, then refreshes actions for reopening", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const event = mock.state.events[0];
  event.capabilities = ["edit_event", "manage_leaders", "create_task", "view_meeting", "create_report", "close_event", "create_subevent"];
  const revision = event.revision;
  const command = vi.spyOn(eventsApi, "setClosed");
  page = await mountWorkspace(
    <Routes><Route path="/events/:id" element={<EventPage />} /></Routes>,
    { path: `/events/${event.event_id}` },
  );
  await waitForPage(page);
  const { container } = page;
  const transfer = () => queryByRole(container, "button", { name: "Изменить сезон мероприятия" });
  expect(transfer()).toBeTruthy();
  const reads = mock.adapter.history.get.length;
  await click("Закрыть мероприятие");
  const dialog = getByRole(container, "dialog", { name: "Закрыть мероприятие?" });
  expect(dialog.textContent).toContain("незавершёнными задачами");
  expect(dialog.textContent).toContain("без финальных отчётов");
  expect(dialog.textContent).toContain("заполнить ККР");
  expect(mock.adapter.history.get).toHaveLength(reads);
  await click("Отмена");
  expect(queryByRole(container, "dialog")).toBeNull();
  expect(command).not.toHaveBeenCalled();

  await click("Закрыть мероприятие");
  await click("Да, закрыть мероприятие");
  expect(command).toHaveBeenCalledExactlyOnceWith(event.event_id, true, { expected_revision: revision });
  expect(transfer()).toBeNull();
  expect(queryByRole(container, "link", { name: "Добавить подмероприятие" })).toBeNull();
  expect(queryByRole(container, "link", { name: "Настройки" })).toBeNull();
  for (const name of ["Задачи", "Созвон руководителей", "Отчёты"]) {
    expect(getByRole(container, "link", { name })).toBeTruthy();
  }
  await click("Открыть мероприятие");
  expect(command).toHaveBeenLastCalledWith(event.event_id, false, { expected_revision: revision + 1 });
  expect(transfer()).toBeTruthy();
  expect(getByRole(container, "link", { name: "Настройки" })).toBeTruthy();
  expect(getByRole(container, "link", { name: "Добавить подмероприятие" })).toBeTruthy();
});

it("withdraws a pending confirmation when the event changes elsewhere", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const event = mock.state.events[0];
  event.capabilities = ["close_event"];
  const command = vi.spyOn(eventsApi, "setClosed");
  page = await mountWorkspace(
    <Routes><Route path="/events/:id" element={<EventPage />} /></Routes>,
    { path: `/events/${event.event_id}` },
  );
  await waitForPage(page);
  await click("Закрыть мероприятие");
  event.revision++;
  await act(async () => { await page!.client.invalidateQueries({ queryKey: ["events"] }); });
  await waitForPage(page);
  expect(queryByRole(page.container, "dialog")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("keeps a closed event's subevent work available without restoring its team editor", async () => {
  mock = installMockTransport("leader", { delay: 0 });
  const sub = mock.state.subevents[0];
  mock.state.events[0].is_closed = true;
  sub.capabilities = ["create_task", "view_meeting", "view_event_kkr", "create_report", "edit_subevent", "manage_leaders"];
  page = await mountWorkspace(
    <Routes><Route path="/subevents/:id" element={<SubeventPage />} /></Routes>,
    { path: `/subevents/${sub.subevent_id}`, role: "leader" },
  );
  await waitForPage(page);
  const { container } = page;
  expect(container.textContent).toContain("Главное мероприятие закрыто");
  expect(queryByRole(container, "link", { name: "Настройки" })).toBeNull();
  expect(queryByRole(container, "button", { name: /^Изменить/ })).toBeNull();
  for (const name of ["Задачи", "Созвон", "ККР подмероприятия", "Отчёты"]) {
    expect(getByRole(container, "link", { name })).toBeTruthy();
  }
});
