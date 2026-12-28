// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { getByRole, queryByRole } from "@testing-library/dom";
import { act } from "react";
import { Route, Routes } from "react-router-dom";
import { liveLogin, liveParticipant } from "../../test/liveApi";
import { mountWorkspace, waitForPage } from "../../test/workspace";
import { eventsApi } from "../../utils/api/events.api";
import { seasonsApi } from "../../utils/api/seasons.api";
import { workspaceApi } from "../../utils/api/workspace.api";
import { richText } from "../../utils/api/contract";
import { moscowDay } from "../../utils/calendar";
import { CalendarPage } from "./WorkspacePages";
import { EventKkrPage, EventPage, SubeventPage } from "./EventPages";
let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
afterEach(async()=>{await page?.cleanup();page=undefined;});

async function openSeason() {
  const available = (await seasonsApi.list()).items;
  const current = available.find(item => item.state === "open");
  if (current) return current;
  const planned = available.find(item => item.state === "planned") ?? await seasonsApi.create({
    title: "Public event HTTP", type: "summer_autumn", starts_at: new Date(Date.now() - 86400000).toISOString(),
    ends_at: new Date(Date.now() + 45 * 86400000).toISOString(),
  });
  const result = await seasonsApi.command(planned.season_id, "open", { expected_revision: planned.revision });
  return "season" in result ? result.season : result;
}

it("real HTTP: public child announcements and cross-month calendar do not open private team data", async()=>{
  const outsider=await liveParticipant("public-event-visitor");await liveLogin();
  const season = await openSeason();
  const today=moscowDay(new Date().toISOString()),month=today.slice(0,7),monthStart=new Date(`${month}-01T00:00:00+03:00`),start=new Date(monthStart.getTime()-86400000).toISOString(),end=new Date(monthStart.getTime()+2*86400000+12*3600000).toISOString();
  const event=await eventsApi.create({season_id:season.season_id,title:"HTTP multi-day public event",description:richText("Public event"),starts_at:start,ends_at:end});
  const child=await eventsApi.createSubevent(event.event_id,{title:"HTTP safe announcement",description:richText("PRIVATE TEAM TEXT"),announcement:richText("Анонс для всех активистов"),starts_at:start,ends_at:end});
  const session=await liveLogin(outsider.email);const safe=await eventsApi.subevent(child.subevent_id);
  expect(safe.working_access).toBe(false);expect(safe.description.body).toBe("");expect(safe.report_series_id).toBeNull();expect(safe.capabilities).toEqual([]);
  page=await mountWorkspace(<Routes><Route path="/subevents/:id" element={<SubeventPage/>}/></Routes>,{path:`/subevents/${child.subevent_id}`,session});await waitForPage(page);
  expect(page.container.textContent).toContain("Анонс для всех активистов");expect(page.container.textContent).not.toContain("PRIVATE TEAM TEXT");expect(page.container.textContent).not.toContain("Задачи");
  await page.cleanup();page=undefined;
  const calendar=await workspaceApi.calendar(monthStart.toISOString(),new Date(monthStart.getTime()+3*86400000).toISOString(),{mine:false,event_id:event.event_id});
  expect(calendar.items.some(item=>item.target.id===child.subevent_id)).toBe(true);
  page=await mountWorkspace(<CalendarPage/>,{path:`/calendar?month=${month}&mine=false&event_id=${event.event_id}`,session});await waitForPage(page);
  expect(page.container.querySelector(`[aria-label="${month}-01"]`)?.textContent).toContain(child.title);
  expect(page.container.querySelector(`[aria-label="${month}-02"]`)?.textContent).toContain(child.title);
  expect(page.container.querySelector(`[aria-label="${month}-04"]`)?.textContent).not.toContain(child.title);
  expect(page.container.querySelector(`a[href="/events/${event.event_id}"]`)).toBeNull();
});

it("real HTTP: closing an event preserves team reads and freezes both levels even for the chair", async () => {
  const head = await liveParticipant("closing-event");
  const lead = await liveParticipant("closing-child");
  await liveLogin();
  const season = await openSeason();
  const event = await eventsApi.create({ season_id: season.season_id, title: "Фестиваль", description: richText() });
  const child = await eventsApi.createSubevent(event.event_id, { title: "Лекции", description: richText() });
  await eventsApi.leaders("events", event.event_id, [head.user_id], { expected_revision: event.revision });
  await eventsApi.leaders("subevents", child.subevent_id, [lead.user_id], { expected_revision: child.revision });
  const current = await eventsApi.get(event.event_id);
  const closed = await eventsApi.setClosed(event.event_id, true, { expected_revision: current.revision });
  expect(closed.capabilities).toContain("event_read_only");
  expect(closed.capabilities).not.toContain("edit_event");
  expect(closed.capabilities).not.toContain("create_subevent");
  const routes = <Routes>
    <Route path="/events/:id" element={<EventPage />} />
    <Route path="/subevents/:id" element={<SubeventPage />} />
  </Routes>;
  for (const [email, path, status, meeting] of [
    [head.email, `/events/${event.event_id}`, "Мероприятие закрыто", "Созвон руководителей"],
    [lead.email, `/subevents/${child.subevent_id}`, "Главное мероприятие закрыто", "Созвон"],
  ] as const) {
    const session = await liveLogin(email);
    page = await mountWorkspace(routes, { path, session });
    await waitForPage(page);
    expect(page.container.textContent).toContain(status);
    expect(page.container.querySelector(`a[href="${path}/kkr"]`)).not.toBeNull();
    expect(queryByRole(page.container, "link", { name: "Настройки" })).toBeNull();
    expect(queryByRole(page.container, "button", { name: /^Изменить/ })).toBeNull();
    for (const name of ["Задачи", "Отчёты", meeting]) {
      expect(getByRole(page.container, "link", { name })).toBeTruthy();
    }
    await page.cleanup();
    page = undefined;
  }
  await liveLogin();
  await eventsApi.setClosed(event.event_id, false, { expected_revision: closed.revision });
  await liveLogin(head.email);
  expect((await eventsApi.get(event.event_id)).capabilities).toContain("edit_event");
  await liveLogin(lead.email);
  expect((await eventsApi.subevent(child.subevent_id)).capabilities).toContain("edit_subevent");
});

it("real HTTP: KKR header actions follow chair, event lead and assigned HR permissions and revocation", async () => {
  const leader = await liveParticipant("event-kkr");
  const curator = await liveParticipant("subevent-hr");
  await liveLogin();
  const season = await openSeason();
  const event = await eventsApi.create({ season_id: season.season_id, title: "ККР фестиваля", description: richText() });
  const result = await eventsApi.leaders("events", event.event_id, [leader.user_id], { expected_revision: event.revision });
  const sub = await eventsApi.createSubevent(event.event_id, { title: "Выставка", description: richText() });
  await eventsApi.assignSubeventHr(sub.subevent_id, { expected_revision: sub.revision, user_id: curator.user_id });
  const routes = <Routes>
    <Route path="/events/:id" element={<EventPage />} />
    <Route path="/events/:id/kkr" element={<EventKkrPage kind="event" />} />
    <Route path="/subevents/:id" element={<SubeventPage />} />
    <Route path="/subevents/:id/kkr" element={<EventKkrPage kind="subevent" />} />
  </Routes>;
  const eventPath = `/events/${event.event_id}`, subPath = `/subevents/${sub.subevent_id}`;
  for (const [email, path] of [
    [leader.email, eventPath], [leader.email, subPath],
    [undefined, eventPath], [undefined, subPath], // chair
    [curator.email, subPath],
  ] as const) {
    const session = await liveLogin(email);
    page = await mountWorkspace(routes, { path, session });
    const tab = () => page!.container.querySelector<HTMLAnchorElement>(`a[href="${path}/kkr"]`);
    await waitForPage(page, () => !!tab());
    expect(tab()!.closest('header [role="group"]')).not.toBeNull();
    expect(page.container.querySelectorAll(`a[href="${path}/kkr"]`)).toHaveLength(1);
    expect(tab()!.textContent).toBe(path === subPath ? "ККР подмероприятия" : "ККР по людям");
    await act(async () => tab()!.click());
    await waitForPage(page, () => tab()?.getAttribute("aria-current") === "page" &&
      !!page?.container.textContent?.includes("Итого ККР"));
    const byTask = [...page.container.querySelectorAll("a")].find(link => link.textContent === "По задачам");
    if (path === subPath) {
      await act(async () => byTask!.click());
      await waitForPage(page, () => !!page?.container.textContent?.includes("пока нет задач с заполненным ККР"));
    } else {
      expect(byTask).toBeUndefined();
      expect(page.container.querySelector("tbody")?.textContent).toContain("Главорг");
      expect(page.container.querySelector("tbody td:last-child")?.textContent).toBe("0");
    }
    await page.cleanup();
    page = undefined;
  }
  await liveLogin();
  await eventsApi.leaders("events", event.event_id, [], { expected_revision: result.revision });
  const former = await liveLogin(leader.email);
  page = await mountWorkspace(routes, { path: eventPath + "/kkr", session: former });
  await waitForPage(page, () => !!page?.container.textContent?.includes("Нет доступа"));
  expect(page.container.querySelector("table")).toBeNull();
});
