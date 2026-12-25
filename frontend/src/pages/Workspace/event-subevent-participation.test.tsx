// @vitest-environment jsdom
import { getByRole, getByText, queryByText } from "@testing-library/dom";
import { act } from "react";
import { Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { installMockTransport } from "../../mocks/transport";
import { mountWorkspace, pick, settle, submit, waitForPage } from "../../test/workspace";
import { eventsApi } from "../../utils/api/events.api";
import { getEventRoute, getSubeventRoute } from "../../utils/routes";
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

const routes = <Routes>
  <Route path="/events/:id" element={<EventPage />} />
  <Route path="/subevents/:id" element={<SubeventPage />} />
</Routes>;

const titles = (list: HTMLElement) => [...list.querySelectorAll("h3 a")].map(link => link.textContent);

it("filters an event's subevents by personal roles without additional requests", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const { events, subevents, session, user } = mock.state;
  const event = events[0];
  const template = subevents[0];
  const inherited = { ...template, title: "Только доступ к работе", organizer_user_ids: [], leaders: [] };
  const deputy = {
    ...inherited,
    subevent_id: "platform",
    title: "Подготовка площадки",
    leaders: [{ ...template.leaders[0], deputy_user_ids: [session.user_id] }],
  };
  const organizer = {
    ...inherited,
    subevent_id: "registration",
    title: "Регистрация участников",
    organizer_user_ids: [session.user_id],
  };
  const lead = {
    ...inherited,
    subevent_id: "schedule",
    title: "Программа",
    leaders: [{ ...template.leaders[0], user, deputy_user_ids: [] }],
  };
  const hr = { ...inherited, subevent_id: "volunteers", title: "Волонтёры", hr: user };
  const multiple = { ...organizer, subevent_id: "guests", title: "Работа с гостями", leaders: lead.leaders };
  subevents.splice(0, subevents.length, inherited, deputy, organizer, lead, hr, multiple);
  const listRequest = vi.spyOn(eventsApi, "subevents");
  const detailRequest = vi.spyOn(eventsApi, "subevent");

  page = await mountWorkspace(routes, { path: getEventRoute(event.event_id), session });
  await waitForPage(page);
  const { container } = page;
  const filters = getByRole(container, "group", { name: "Показать подмероприятия" });
  const all = getByRole(filters, "button", { name: /^Все/ });
  const mine = getByRole(filters, "button", { name: /^С моим участием/ });
  const allRows = () => getByRole(container, "list", { name: "Все подмероприятия" });
  expect(all.textContent).toMatch(/6/);
  expect(mine.textContent).toMatch(/5/);
  expect(all.getAttribute("aria-pressed")).toBe("true");
  const mineTitles = [deputy.title, organizer.title, lead.title, hr.title, multiple.title];
  const allTitles = [inherited.title, ...mineTitles];
  expect(titles(allRows())).toEqual(allTitles);
  const [inheritedRow, deputyRow, organizerRow, leadRow, hrRow, multipleRow] = [...allRows().children] as HTMLElement[];
  for (const role of ["Организатор", "Ответственный", "Зам. ответственного", "HR подмероприятия"]) {
    expect(queryByText(inheritedRow, role)).toBeNull();
  }
  expect(getByText(deputyRow, "Зам. ответственного")).toBeTruthy();
  expect(getByText(organizerRow, "Организатор")).toBeTruthy();
  expect(getByText(leadRow, "Ответственный")).toBeTruthy();
  expect(getByText(hrRow, "HR подмероприятия")).toBeTruthy();
  expect(getByText(multipleRow, "Ответственный")).toBeTruthy();
  expect(queryByText(multipleRow, "Организатор")).toBeNull();

  const requests = mock.adapter.history.get.length;
  await act(async () => mine.click());
  const mineRows = () => getByRole(container, "list", { name: "Подмероприятия с моим участием" });
  expect(mine.getAttribute("aria-pressed")).toBe("true");
  expect(all.getAttribute("aria-pressed")).toBe("false");
  expect(titles(mineRows())).toEqual(mineTitles);
  await act(async () => all.click());
  expect(titles(allRows())).toEqual(allTitles);
  await act(async () => mine.click());
  expect(mock.adapter.history.get).toHaveLength(requests);
  expect(mock.adapter.history.get.some(request => request.url === "/participation")).toBe(false);
  expect(listRequest).toHaveBeenCalledExactlyOnceWith(event.event_id);
  expect(detailRequest).not.toHaveBeenCalled();

  const childLink = getByRole(mineRows(), "link", { name: deputy.title });
  expect(childLink.getAttribute("href")).toBe(getSubeventRoute(deputy.subevent_id));
  await act(async () => childLink.click());
  await waitForPage(page);
  expect(getByRole(container, "heading", { name: deputy.title, level: 1 })).toBeTruthy();
});

it("keeps a current responsible out of the organizer list and picker on a stale response", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const { subevents, people, session } = mock.state;
  const sub = subevents[0];
  const leader = sub.leaders[0].user;
  const [organizer, candidate] = people.filter(person => person.user_id !== leader.user_id);
  sub.organizer_user_ids = [leader.user_id!, organizer.user_id!];
  const revision = sub.revision;
  const save = vi.spyOn(eventsApi, "organizers");

  page = await mountWorkspace(routes, { path: getSubeventRoute(sub.subevent_id), session });
  await waitForPage(page);
  const { container } = page;
  const team = container.querySelector("#team")!;
  const organizerSection = [...team.querySelectorAll("h3")].find(heading => heading.textContent === "Организаторы")!.parentElement!.parentElement!;
  expect(getByText(organizerSection, organizer.display_name)).toBeTruthy();
  expect(queryByText(organizerSection, leader.display_name)).toBeNull();
  await act(async () => getByRole(organizerSection, "button", { name: "Изменить состав организаторов" }).click());
  const organizerChoice = () => container.querySelector<HTMLInputElement>(`dialog input[type="hidden"][name="users"][value="${organizer.user_id}"]`);
  await waitForPage(page, () => !!organizerChoice());
  const dialog = container.querySelector("dialog")!;
  expect(dialog.querySelector(`input[type="hidden"][name="users"][value="${leader.user_id}"]`)).toBeNull();
  await expect(pick(dialog, "users", String(leader.user_id))).rejects.toThrow("Missing entity choice");
  await pick(dialog, "users", String(candidate.user_id));
  await submit(dialog.querySelector("form")!);
  expect(save).toHaveBeenCalledWith(sub.subevent_id, [organizer.user_id, candidate.user_id], { expected_revision: revision });
});

it("preserves direct roster roles in an archived event", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const { events, seasons, subevents, session } = mock.state;
  const event = events[0];
  seasons.find(season => season.season_id === event.season_id)!.state = "closed";
  event.is_closed = true;
  const direct = subevents[0];
  direct.organizer_user_ids = [session.user_id];
  direct.leaders = [];
  subevents.push({ ...direct, subevent_id: "archive-inherited", title: "Архив с доступом", organizer_user_ids: [] });

  page = await mountWorkspace(routes, { path: getEventRoute(event.event_id), session });
  await waitForPage(page);
  const { container } = page;
  const filters = getByRole(container, "group", { name: "Показать подмероприятия" });
  await act(async () => getByRole(filters, "button", { name: /^С моим участием/ }).click());
  const list = getByRole(container, "list", { name: "Подмероприятия с моим участием" });
  expect(titles(list)).toEqual([direct.title]);
  expect(getByText(list, "Организатор")).toBeTruthy();
});

it("scrolls to the subevents section after loading the list from a deep link", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  let release!: () => void;
  const loading = new Promise<void>(resolve => { release = resolve; });
  const subevents = eventsApi.subevents;
  vi.spyOn(eventsApi, "subevents").mockImplementation(async id => {
    await loading;
    return subevents(id);
  });
  const scroll = vi.fn();
  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
  Element.prototype.scrollIntoView = scroll;
  try {
    page = await mountWorkspace(routes, { path: `${getEventRoute(mock.state.events[0].event_id)}#subevents` });
    await settle();
    expect(document.getElementById("subevents")).toBeNull();
    expect(scroll).not.toHaveBeenCalled();
    release();
    await waitForPage(page);
    expect(scroll).toHaveBeenCalledExactlyOnceWith({ block: "start" });
    expect(scroll.mock.contexts[0]).toBe(document.getElementById("subevents"));
  } finally {
    release();
    if (descriptor) Object.defineProperty(Element.prototype, "scrollIntoView", descriptor);
    else Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  }
});
