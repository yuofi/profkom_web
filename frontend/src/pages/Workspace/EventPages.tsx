import { lazy, Suspense, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useParams, useSearchParams } from "react-router-dom";
import {
  Page,
  Card,
  QueryState,
  RouteLink,
  Badge,
  Empty,
  Glyph,
  Loading,
  DeniedPage,
  ErrorState,
} from "../../components/Workspace/WorkspaceUI";
import { Markdown } from "../../components/Workspace/WorkspaceMarkdown";
import { BrandedHeader } from "../../components/Workspace/BrandedHeader";
import { SectionHomeLink } from "../../components/Workspace/SectionHomeLink";
import { ActionForm } from "../../components/Workspace/ActionForm";
import { UrlSearchInput } from "../../components/Workspace/UrlSearchInput";
import { text, ids } from "../../components/Workspace/formValues";
import { eventRoleNames } from "./kkrDisplay";
import { KkrTabs, KkrTasksTable } from "./KkrTasksTable";
import { KkrPeopleTable } from "./KkrPeopleTable";
import { kkrApi } from "../../utils/api/kkr.api";
import { keys } from "../../utils/api/queryKeys";
import { eventsApi } from "../../utils/api/events.api";
import { seasonsApi } from "../../utils/api/seasons.api";
import { reportsApi } from "../../utils/api/reports.api";
import { workspaceApi } from "../../utils/api/workspace.api";
import type { Event, Subevent, ParticipationRole } from "../../utils/api/contract";
import { can, useSession } from "../../utils/session";
import {
  eventRoutes,
  eventSubeventsAnchor,
  eventTeamAnchor,
  getEventRoute,
  getEventCreateRoute,
  getSubeventCreateRoute,
  getSubeventRoute,
} from "../../utils/routes";
import { usePeopleOptions, useWorkspaceActions } from "../../utils/hooks/useWorkspace";
import s from "../../components/Workspace/Workspace.module.css";
import e from "./EventEditor.module.css";
import { Leaders } from "./EventLeaders";
import { EventBreadcrumbs, EventTabs } from "./EventNavigation";

const EventEditor = lazy(() =>
  import("./EventEditor").then((module) => ({ default: module.EventEditor })),
);
const SubeventEditor = lazy(() =>
  import("./EventEditor").then((module) => ({ default: module.SubeventEditor })),
);
import { TrackerTaskDialog } from "./TrackerTaskDialog";
import { TaskChatSettingsAction } from "./TaskChatSettings";
import { UnsavedChangesScope } from "../../components/Workspace/UnsavedChanges";
import { UserChip } from "../../components/Workspace/UserChip";
import { SeasonPlacementEditor } from "../../components/Workspace/SeasonPlacementEditor";
import { eventPeriod, eventPhase } from "./eventDates";
import { HistoryDisclosure } from "../../components/Workspace/HistoryPanel";
import { eventLogo } from "../../utils/teamLogos";
import { moscowDay } from "../../utils/calendar";
import { initials } from "../../utils/initials";
import { canRetainData } from "../../utils/api/request";
import { isStale, userMessage } from "../../utils/api/messages";
import c from "./EventCatalogue.module.css";

/** Event and subevent pages show deputies from the response, without the whole directory (PF-13). */
const withDeputies = { include_deputies: true };
/** The reports link shows to who may write a report or read one; the server lists only the
 *  readable ones. An event's list is read by every reader who is not a creator, so it starts
 *  by the address with the event's own read (PF-14); the event's answer decides whether it
 *  counts, and a creator does not read it again. A subevent's list stays unasked until the
 *  subevent says the reader works on that team: its public readers ask for no team work. */
function useReportsLink(
  owner_kind: "event" | "subevent",
  owner_id: string,
  owner: Event | Subevent | undefined,
  working = true,
) {
  const canCreate = can(owner, "create_report"),
    shown = !!owner && working;
  const early = owner_kind === "event" && !owner;
  const readable = useQuery({
    queryKey: ["reports", "owner", owner_kind, owner_id],
    queryFn: () => reportsApi.list({ owner_kind, owner_id }),
    enabled: !!owner_id && (early || (shown && !canCreate)),
  });
  return shown && (canCreate || (!readable.error && !!readable.data?.items.length));
}
type EventCataloguePhase = "all" | "current" | "upcoming" | "undated";
const cataloguePhases: { value: EventCataloguePhase; label: string }[] = [
  { value: "all", label: "Все" },
  { value: "current", label: "Сейчас идут" },
  { value: "upcoming", label: "Ближайшие" },
  { value: "undated", label: "Без даты" },
];
const monthLabel = new Intl.DateTimeFormat("ru-RU", {
  month: "long",
  year: "numeric",
  timeZone: "Europe/Moscow",
});
const dateNumber = new Intl.DateTimeFormat("ru-RU", { day: "2-digit", timeZone: "Europe/Moscow" });
const shortMonth = new Intl.DateTimeFormat("ru-RU", { month: "short", timeZone: "Europe/Moscow" });
const validEventStart = (event: Event) =>
  !!event.starts_at && Number.isFinite(Date.parse(event.starts_at));
const catalogueMonthTitle = (key: string) => {
  const label = monthLabel.format(new Date(key + "-15T12:00:00Z")).replace(/\s*г\.$/, "");
  return label[0].toLocaleUpperCase("ru") + label.slice(1);
};
const eventOrder = (left: Event, right: Event) =>
  (validEventStart(left) ? Date.parse(left.starts_at!) : Infinity) -
    (validEventStart(right) ? Date.parse(right.starts_at!) : Infinity) ||
  left.title.localeCompare(right.title, "ru");
function EventCatalogueFace({ event, current = false }: { event: Event; current?: boolean }) {
  if (current) return <span className={c.liveDot} aria-label="Сейчас идёт" />;
  if (validEventStart(event))
    return (
      <span className={c.dateTile} aria-hidden="true">
        <b>{dateNumber.format(new Date(event.starts_at!))}</b>
        <small>{shortMonth.format(new Date(event.starts_at!)).replace(".", "")}</small>
      </span>
    );
  const logo = eventLogo(event.title);
  return (
    <span className={c.eventFace} aria-hidden="true">
      {logo ? <img src={logo} alt="" /> : initials(event.title) || <Glyph name="event" />}
    </span>
  );
}
function EventCatalogueGroup({
  title,
  items,
  own,
  current = false,
}: {
  title: string;
  items: Event[];
  own: Set<string>;
  current?: boolean;
}) {
  return (
    <section className={`${c.panel} ${current ? c.currentPanel : ""}`} aria-label={title}>
      <h2 aria-label={title}>
        {title}
        <span className={c.count} aria-hidden="true">
          {items.length}
        </span>
      </h2>
      <ul className={c.eventList} aria-label={title}>
        {items.map((event) => (
          <li key={event.event_id}>
            <Link className={c.eventRow} to={getEventRoute(event.event_id)}>
              <EventCatalogueFace event={event} current={current} />
              <span className={c.eventLabel}>
                <strong>{event.title}</strong>
                <small>{eventPeriod(event)}</small>
              </span>
              {event.is_closed && <span className={c.rowState}>Закрыто</span>}
              {own.has(event.event_id) && (
                <span className={c.rowRole} title="Я в команде">
                  Я в команде
                </span>
              )}
              <span className={c.chevron} aria-hidden="true">
                ›
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
export function EventsListPage() {
  const { session } = useSession(),
    [params, setParams] = useSearchParams();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60000);
    return () => window.clearInterval(timer);
  }, []);
  const events = useQuery({ queryKey: ["events"], queryFn: () => eventsApi.list() });
  const seasons = useQuery({ queryKey: ["seasons"], queryFn: seasonsApi.list });
  const participation = useQuery({
    queryKey: ["participation"],
    queryFn: workspaceApi.participation,
  });
  // /participation covers only non-closed seasons by design: the archive offers no "mine" filter.
  const archive = params.get("archive") === "true",
    mine = !archive && params.get("mine") === "true",
    search = params.get("q") ?? "",
    seasonId = params.get("season_id") ?? "";
  const phase: EventCataloguePhase = cataloguePhases.some(
    (item) => item.value === params.get("phase"),
  )
    ? (params.get("phase") as EventCataloguePhase)
    : "all";
  // Search and filters replace the current history entry: "Back" leaves the catalogue, not one letter.
  const update = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };
  const updatePeriod = (value: string) => {
    const next = new URLSearchParams(params);
    next.delete("season_id");
    next.delete("archive");
    if (value === "archive") next.set("archive", "true");
    else if (value.startsWith("season:")) {
      const id = value.slice(7);
      next.set("season_id", id);
      if (seasons.data?.items.find((season) => season.season_id === id)?.state === "closed")
        next.set("archive", "true");
    }
    setParams(next, { replace: true });
  };
  const errors = [events.error, seasons.error, mine ? participation.error : null].filter(
      (error) => !!error,
    ),
    error = errors.find((error) => !canRetainData(error)) ?? errors[0] ?? null;
  const mayRetain = errors.every((error) => canRetainData(error));
  const eventData = mayRetain ? events.data : undefined,
    seasonData = mayRetain ? seasons.data : undefined;
  const ownRows =
    participation.error && !canRetainData(participation.error)
      ? []
      : (participation.data?.events ?? []);
  const own = new Set(ownRows.map((event) => event.event_id));
  const periodEvents = (eventData?.items ?? []).filter(
    (event) =>
      (!seasonId || event.season_id === seasonId) &&
      (seasonData?.items.find((season) => season.season_id === event.season_id)?.state ===
        "closed") ===
        archive,
  );
  const matching = periodEvents
    .filter(
      (event) =>
        (!mine || own.has(event.event_id)) &&
        event.title.toLocaleLowerCase("ru").includes(search.toLocaleLowerCase("ru").trim()),
    )
    .sort(eventOrder);
  // Closed events stay in the dated stream until their season moves to the archive.
  const phaseOf = (event: Event) => {
    if (!validEventStart(event)) return "undated";
    return event.is_closed || archive ? "closed" : eventPhase(event, now);
  };
  const shown = matching.filter((event) => phase === "all" || phaseOf(event) === phase),
    current = shown.filter((event) => phaseOf(event) === "current"),
    undated = shown.filter((event) => phaseOf(event) === "undated");
  const months = new Map<string, Event[]>();
  for (const event of shown) {
    if (["current", "undated"].includes(phaseOf(event))) continue;
    const key = moscowDay(event.starts_at!).slice(0, 7);
    months.set(key, [...(months.get(key) ?? []), event]);
  }
  const mineInPeriod = periodEvents.filter((event) => own.has(event.event_id)).sort(eventOrder);
  const next = [...periodEvents]
    .filter((event) => phaseOf(event) === "upcoming")
    .sort(eventOrder)[0];
  const nextDay = next?.starts_at
    ? Math.round(
        (Date.parse(moscowDay(next.starts_at) + "T00:00:00Z") -
          Date.parse(moscowDay(new Date(now).toISOString()) + "T00:00:00Z")) /
          86400000,
      )
    : null;
  const retry = () => {
    void events.refetch();
    void seasons.refetch();
    void participation.refetch();
  };
  return (
    <Page
      className={c.page}
      headerClassName={c.header}
      title="Мероприятия"
      description="Что происходит сейчас и к чему готовится Профком."
      actions={
        can(session, "create_event") && (
          <RouteLink to={getEventCreateRoute()}>
            <Glyph name="add" />
            Создать мероприятие
          </RouteLink>
        )
      }
    >
      <div className={c.filters} aria-label="Фильтры мероприятий">
        <label className={c.search}>
          <svg className={c.searchIcon} viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="10.5" cy="10.5" r="6.5" />
            <path d="m16 16 5 5" />
          </svg>
          <span className={c.srOnly}>Поиск мероприятий</span>
          <UrlSearchInput
            type="search"
            value={search}
            placeholder="Найти мероприятие"
            onChange={(event) => update("q", event.target.value)}
          />
        </label>
        <label className={c.selectField}>
          <span className={c.srOnly}>Участие</span>
          <select
            value={mine ? "mine" : "all"}
            onChange={(event) => update("mine", event.target.value === "mine" ? "true" : "")}
          >
            <option value="all">Все мероприятия</option>
            {!archive && <option value="mine">С моим участием</option>}
          </select>
        </label>
        <label className={c.selectField}>
          <span className={c.srOnly}>Период</span>
          <select
            value={seasonId ? "season:" + seasonId : archive ? "archive" : "current"}
            onChange={(event) => updatePeriod(event.target.value)}
          >
            <option value="current">Текущие сезоны</option>
            <option value="archive">Архив</option>
            <optgroup label="Сезоны">
              {seasonData?.items.map((season) => (
                <option key={season.season_id} value={"season:" + season.season_id}>
                  {season.title}
                  {season.state === "closed" ? " · архив" : ""}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
      </div>
      <div className={c.phaseTabs} role="group" aria-label="Показать мероприятия">
        {cataloguePhases.map((item) => (
          <button
            type="button"
            key={item.value}
            aria-label={item.label}
            aria-pressed={phase === item.value}
            onClick={() => update("phase", item.value === "all" ? "" : item.value)}
          >
            {item.label}
            <span className={c.count} aria-hidden="true">
              {item.value === "all"
                ? matching.length
                : matching.filter((event) => phaseOf(event) === item.value).length}
            </span>
          </button>
        ))}
      </div>
      <QueryState
        loading={events.isLoading || seasons.isLoading || (mine && participation.isLoading)}
        error={error}
        keepDataOnError={!!events.data && !!seasons.data}
        retry={retry}
      >
        <div className={c.catalogue}>
          <section className={c.stream} aria-label="Лента мероприятий">
            {current.length > 0 && (
              <EventCatalogueGroup title="Сейчас идут" items={current} own={own} current />
            )}
            {[...months].map(([key, items]) => (
              <EventCatalogueGroup
                key={key}
                title={catalogueMonthTitle(key)}
                items={items}
                own={own}
              />
            ))}
            {undated.length > 0 && (
              <EventCatalogueGroup title="Даты уточняются" items={undated} own={own} />
            )}{" "}
            {!shown.length && (
              <div className={c.panel}>
                <Empty>Мероприятия по выбранным условиям не найдены.</Empty>
              </div>
            )}
          </section>
          <aside className={c.sidebar} aria-label="Ваши мероприятия">
            {!archive && participation.data && !participation.error && !mineInPeriod.length ? (
              <p className={c.ownEmpty}>С моим участием: в выбранном периоде мероприятий нет.</p>
            ) : (
              <section className={c.panel}>
                <h2 aria-label="С моим участием">
                  С моим участием
                  {!archive && (
                    <span className={c.count} aria-hidden="true">
                      {mineInPeriod.length}
                    </span>
                  )}
                </h2>
                {archive ? (
                  <p className={c.empty}>
                    Для архива участие не показывается: роли в командах учитываются только в
                    незакрытых сезонах.
                  </p>
                ) : (
                  <QueryState
                    loading={participation.isLoading}
                    error={participation.error}
                    keepDataOnError={!!participation.data}
                    retry={() => void participation.refetch()}
                  >
                    <ul className={c.ownList} aria-label="Моё участие в мероприятиях">
                      {mineInPeriod.slice(0, 5).map((event) => (
                        <li key={event.event_id}>
                          <Link to={getEventRoute(event.event_id)}>
                            <EventCatalogueFace event={{ ...event, starts_at: null }} />
                            <span>
                              <strong>{event.title}</strong>
                              <small>
                                {ownRows
                                  .find((item) => item.event_id === event.event_id)
                                  ?.roles.map((role) => eventRoleNames[role] ?? "В команде")
                                  .join(" · ") || "В команде"}
                              </small>
                            </span>
                            <span className={c.chevron} aria-hidden="true">
                              ›
                            </span>
                          </Link>
                        </li>
                      ))}
                    </ul>
                    {mineInPeriod.length > 5 && (
                      <button
                        type="button"
                        className={c.allMine}
                        onClick={() => update("mine", "true")}
                      >
                        Все мои мероприятия
                      </button>
                    )}
                    {!mineInPeriod.length && (
                      <p className={c.empty}>
                        В выбранном периоде нет мероприятий с вашим участием.
                      </p>
                    )}
                    <p className={c.note}>Ваши роли в командах мероприятий</p>
                  </QueryState>
                )}
              </section>
            )}
            <section className={`${c.panel} ${c.nextEvent}`} aria-label="Ближайшее мероприятие">
              <span className={c.kicker}>Ближайшее мероприятие</span>
              {next ? (
                <>
                  <h2>{next.title}</h2>
                  <p className={c.countdown}>
                    {nextDay === 0 ? "Сегодня" : nextDay === 1 ? "Завтра" : `Через ${nextDay} дн.`}
                  </p>
                  <p className={c.note}>{eventPeriod(next)}</p>
                  <Link className={c.openEvent} to={getEventRoute(next.event_id)}>
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="M4 12h16m-6-6 6 6-6 6" />
                    </svg>
                    Открыть мероприятие
                  </Link>
                </>
              ) : (
                <p className={c.empty}>Ближайших мероприятий с известными датами пока нет.</p>
              )}
            </section>
          </aside>
        </div>
      </QueryState>
    </Page>
  );
}
export function EventCreatePage() {
  const { session } = useSession();
  return can(session, "create_event") ? (
    <Suspense fallback={<Loading />}>
      <EventEditor />
    </Suspense>
  ) : (
    <DeniedPage title="Новое мероприятие" back={{ to: "/events", label: "Все мероприятия" }}>
      Создавать мероприятия могут председатель и его заместители.
    </DeniedPage>
  );
}
export function EventEditPage() {
  const { id = "" } = useParams();
  const query = useQuery({
    queryKey: ["events", id],
    queryFn: () => eventsApi.get(id, withDeputies),
    enabled: !!id,
  });
  if (query.error && !query.data)
    return (
      <MissingEvent
        title="Редактирование мероприятия"
        error={query.error}
        retry={() => void query.refetch()}
      />
    );
  return (
    <QueryState
      keepDataOnError={!!query.data}
      loading={query.isLoading}
      error={query.error}
      retry={() => void query.refetch()}
    >
      {query.data &&
        (can(query.data, "edit_event") ? (
          <Suspense fallback={<Loading />}>
            <EventEditor event={query.data} />
          </Suspense>
        ) : (
          <DeniedPage
            title="Редактирование мероприятия"
            back={{ to: getEventRoute(id), label: "К мероприятию" }}
          >
            Изменение мероприятия вам недоступно.
          </DeniedPage>
        ))}
    </QueryState>
  );
}
/** An event that is gone or closed to the reader keeps the page and the way to the list (GL-21). */
function MissingEvent({
  title,
  error,
  retry,
}: {
  title: string;
  error: unknown;
  retry: () => void;
}) {
  return (
    <Page title={title} actions={<RouteLink to="/events">Все мероприятия</RouteLink>}>
      <ErrorState error={error} retry={retry} />
    </Page>
  );
}
export function SubeventCreatePage() {
  const { id = "" } = useParams();
  const query = useQuery({
    queryKey: ["events", id],
    queryFn: () => eventsApi.get(id, withDeputies),
    enabled: !!id,
  });
  return (
    <QueryState
      keepDataOnError={!!query.data}
      loading={query.isLoading}
      error={query.error}
      retry={() => void query.refetch()}
    >
      {query.data &&
        (can(query.data, "create_subevent") ? (
          <UnsavedChangesScope>
            <Suspense fallback={<Loading />}>
              <SubeventEditor parent={query.data} />
            </Suspense>
          </UnsavedChangesScope>
        ) : (
          <Empty>Добавление подмероприятия вам недоступно.</Empty>
        ))}
    </QueryState>
  );
}
export function SubeventEditPage() {
  const { id = "" } = useParams();
  const query = useQuery({
      queryKey: ["events", "subevent", id],
      queryFn: () => eventsApi.subevent(id, withDeputies),
      enabled: !!id,
    }),
    sub = query.data;
  const parent = useQuery({
    queryKey: ["events", sub?.event_id],
    queryFn: () => eventsApi.get(sub!.event_id, withDeputies),
    enabled: !!sub,
  });
  return (
    <QueryState
      keepDataOnError={!!(sub && parent.data)}
      loading={query.isLoading || parent.isLoading}
      error={query.error ?? parent.error}
      retry={() => void (query.error ? query.refetch() : parent.refetch())}
    >
      {sub &&
        parent.data &&
        (can(sub, "edit_subevent") ? (
          <UnsavedChangesScope>
            <Suspense fallback={<Loading />}>
              <SubeventEditor subevent={sub} parent={parent.data} />
            </Suspense>
          </UnsavedChangesScope>
        ) : (
          <Empty>Изменение подмероприятия вам недоступно.</Empty>
        ))}
    </QueryState>
  );
}
function LeadersEditor({
  owner,
  kind,
  onSaved,
}: {
  owner: Event | Subevent;
  kind: "events" | "subevents";
  onSaved: () => void;
}) {
  const people = usePeopleOptions({ includeNonMembers: true }),
    { perform, refresh } = useWorkspaceActions();
  const id =
    "event_id" in owner && !("subevent_id" in owner)
      ? owner.event_id
      : (owner as Subevent).subevent_id;
  return (
    <ActionForm
      revision={owner.revision}
      record={`${kind === "events" ? "event" : "subevent"}:${id}`}
      changeRequired={["users"]}
      fields={[
        {
          name: "users",
          label: kind === "events" ? "Равноправные руководители" : "Равноправные ответственные",
          type: "multi",
          value: owner.leaders.map((leader) => String(leader.user.user_id)),
          options: people.options,
        },
      ]}
      onConflict={refresh}
      onSubmit={async (values, revision) => {
        const saved = await perform(() =>
          eventsApi.leaders(kind, id, ids(values, "users"), { expected_revision: revision! }),
        );
        onSaved();
        return saved;
      }}
    />
  );
}
function subeventRoles(sub: Subevent, userId: number | undefined): ParticipationRole[] {
  if (userId === undefined) return [];
  const roles: ParticipationRole[] = [];
  const responsible = sub.leaders.some((leader) => leader.user.user_id === userId);
  if (responsible) roles.push("subevent_leader");
  if (sub.leaders.some((leader) => leader.deputy_user_ids.includes(userId)))
    roles.push("subevent_deputy");
  if (!responsible && sub.organizer_user_ids.includes(userId)) roles.push("organizer");
  if (sub.hr?.user_id === userId) roles.push("subevent_hr");
  return roles;
}

type SubeventRow = { subevent: Subevent; roles: ParticipationRole[] };

function SubeventList({
  rows,
  label,
  announcement = false,
}: {
  rows: SubeventRow[];
  label: string;
  announcement?: boolean;
}) {
  return (
    <ul className={e.children} aria-label={label}>
      {rows.map(({ subevent, roles }) => (
        <li
          key={subevent.subevent_id}
          className={roles.length ? `${e.childCard} ${e.mySubevent}` : e.childCard}
        >
          <div className={e.childTop}>
            <small className={e.childDate}>{eventPeriod(subevent)}</small>
            {roles.length > 0 && (
              <div className={e.childRoles} role="group" aria-label="Ваши роли">
                {roles.map((role) => (
                  <span className={e.childRole} key={role}>
                    {eventRoleNames[role]}
                  </span>
                ))}
              </div>
            )}
          </div>
          <h3>
            <Link to={getSubeventRoute(subevent.subevent_id)}>{subevent.title}</Link>
          </h3>
          {announcement && subevent.announcement?.body && (
            <Markdown content={subevent.announcement} preview />
          )}
        </li>
      ))}
    </ul>
  );
}

function SubeventsCard({ event, rows }: { event: Event; rows: SubeventRow[] }) {
  const { hash, key } = useLocation();
  const [onlyMine, setOnlyMine] = useState(false);
  const mine = rows.filter((row) => row.roles.length > 0);
  const mineSelected = onlyMine && mine.length > 0;
  const canCreate = can(event, "create_subevent");

  useEffect(() => {
    if (hash === `#${eventSubeventsAnchor}`) {
      document.getElementById(eventSubeventsAnchor)?.scrollIntoView?.({ block: "start" });
    }
  }, [hash, key]);

  return (
    <Card id={eventSubeventsAnchor} title="Подмероприятия" className={e.subeventsCard}>
      {(mine.length > 0 || canCreate) && (
        <div className={e.childrenHeading}>
          {mine.length > 0 && (
            <div className={e.childFilters} role="group" aria-label="Показать подмероприятия">
              <button type="button" aria-pressed={!mineSelected} onClick={() => setOnlyMine(false)}>
                Все <span>{rows.length}</span>
              </button>
              <button type="button" aria-pressed={mineSelected} onClick={() => setOnlyMine(true)}>
                С моим участием <span>{mine.length}</span>
              </button>
            </div>
          )}
          {canCreate && (
            <RouteLink to={getSubeventCreateRoute(event.event_id)}>
              Добавить подмероприятие
            </RouteLink>
          )}
        </div>
      )}
      {rows.length > 0 ? (
        <SubeventList
          rows={mineSelected ? mine : rows}
          label={mineSelected ? "Подмероприятия с моим участием" : "Все подмероприятия"}
          announcement
        />
      ) : (
        <Empty>Подмероприятий пока нет.</Empty>
      )}
    </Card>
  );
}
export function EventKkrPage({ kind }: { kind: "event" | "subevent" }) {
  const { id = "" } = useParams();
  const parent = kind === "event";
  const [params] = useSearchParams();
  const tasksView = !parent && params.get("view") === "tasks";
  const item = useQuery<Event | Subevent>({
    queryKey: parent ? keys.event(id) : [...keys.events, "subevent", id],
    queryFn: () =>
      parent ? eventsApi.get(id, withDeputies) : eventsApi.subevent(id, withDeputies),
  });
  const allowed = !item.error && can(item.data, "view_event_kkr");
  const summary = useQuery({
    queryKey: [...keys.eventKkr, kind, id],
    queryFn: () => kkrApi.event(kind, id),
    enabled: allowed,
  });
  if (item.data && !item.error && !allowed) {
    const back = { to: parent ? getEventRoute(id) : getSubeventRoute(id), label: "К обзору" };
    return (
      <DeniedPage title={parent ? "ККР по людям" : "ККР подмероприятия"} back={back}>
        Нет доступа к начислениям этой команды.
      </DeniedPage>
    );
  }
  return (
    <section className={s.page}>
      <QueryState loading={item.isLoading} error={item.error} retry={() => void item.refetch()}>
        {item.data && allowed && (
          <div className={`${s.stack} ${e.pageStack}`}>
            <BrandedHeader className={e.eventHeader}>
              <div className={e.headerMain}>
                <SectionHomeLink to="/events" label="Мероприятия" />
                <EventBreadcrumbs item={item.data} current="kkr" />
                <h1 className={s.title}>{item.data.title}</h1>
                <p className={e.period}>{eventPeriod(item.data)}</p>
                <EventTabs item={item.data} current="kkr" />
              </div>
            </BrandedHeader>
            <Card title={parent ? "ККР по людям" : "ККР подмероприятия"}>
              {!parent && <KkrTabs label="Сводка ККР подмероприятия" />}
              <QueryState
                loading={summary.isLoading}
                error={summary.error}
                retry={() => void summary.refetch()}
              >
                {summary.data &&
                  !summary.error &&
                  (tasksView ? (
                    <KkrTasksTable key={id} tasks={summary.data.tasks ?? []} />
                  ) : (
                    <>
                      <p className={s.muted}>
                        {parent
                          ? "В итог входят задачи мероприятия и всех подмероприятий, волонтёрская работа, особые заслуги и бонусы за руководство подмероприятиями."
                          : summary.data.includes_volunteering
                            ? "В итог входят баллы за задачи, волонтёрскую работу и руководство этим подмероприятием."
                            : "В итог входят баллы за задачи и руководство этим подмероприятием."}
                      </p>
                      <KkrPeopleTable
                        kind={kind}
                        people={summary.data.people}
                        volunteering={summary.data.includes_volunteering}
                      />
                    </>
                  ))}
              </QueryState>
            </Card>
          </div>
        )}
      </QueryState>
    </section>
  );
}

export function EventPage() {
  const { id = "" } = useParams(),
    { session } = useSession();
  const { perform, refresh } = useWorkspaceActions();
  const [statePending, setStatePending] = useState(false),
    [stateError, setStateError] = useState(""),
    [confirmClose, setConfirmClose] = useState<{ id: string; revision: number } | null>(null);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const query = useQuery({
    queryKey: ["events", id],
    queryFn: () => eventsApi.get(id, withDeputies),
  });
  // The list needs only the address; a refused event refuses it too and the page shows the event's error.
  const subs = useQuery({
    queryKey: ["events", id, "subevents"],
    queryFn: () => eventsApi.subevents(id),
  });
  const seasons = useQuery({ queryKey: ["seasons"], queryFn: seasonsApi.list });
  const [editor, setEditor] = useState<"leaders" | "season" | null>(null);
  const event = query.data,
    season = seasons.data?.items.find((item) => item.season_id === event?.season_id),
    canMove =
      can(session, "correct_season") && !can(event, "event_read_only") && !!season && season.state !== "closed",
    canChangeStatus =
      season?.state !== "closed" && can(event, event?.is_closed ? "reopen_event" : "close_event"),
    asking =
      canChangeStatus &&
      !event?.is_closed &&
      confirmClose?.id === id &&
      confirmClose.revision === event?.revision,
    reportsLink = useReportsLink("event", id, event);
  const changeClosed = async () => {
    if (!event || statePending || !canChangeStatus) return;
    setStatePending(true);
    setStateError("");
    try {
      await perform(() =>
        eventsApi.setClosed(id, !event.is_closed, { expected_revision: event.revision }),
      );
    } catch (failure) {
      setStateError(userMessage(failure));
      if (isStale(failure)) await refresh();
    } finally {
      setConfirmClose(null);
      setStatePending(false);
    }
  };
  const childRows = (subs.data?.items ?? []).map((subevent) => ({
    subevent,
    roles: subeventRoles(subevent, session?.user_id),
  }));
  const nearest = childRows
    .filter(({ subevent }) => {
      const phase = eventPhase(subevent, now);
      return phase === "current" || phase === "upcoming";
    })
    .sort(
      (left, right) => Date.parse(left.subevent.starts_at!) - Date.parse(right.subevent.starts_at!),
    )
    .slice(0, 4);
  if (query.error && !event)
    return (
      <MissingEvent title="Мероприятие" error={query.error} retry={() => void query.refetch()} />
    );
  return (
    <section className={s.page}>
      <QueryState
        keepDataOnError={!!query.data}
        loading={query.isLoading}
        error={query.error}
        retry={() => void query.refetch()}
      >
        {event && (
          <div className={`${s.stack} ${e.pageStack}`}>
            <BrandedHeader className={e.eventHeader}>
              <div className={e.headerMain}>
                <SectionHomeLink to="/events" label="Мероприятия" />
                <h1 className={s.title}>
                  {eventLogo(event.title) && (
                    <img src={eventLogo(event.title)!} alt="" className={e.titleLogo} />
                  )}
                  {event.title}
                </h1>
                <p className={e.period}>{eventPeriod(event)}</p>
                {event.is_closed && <Badge>Мероприятие закрыто</Badge>}
                <EventTabs item={event} current="overview" />
              </div>
              {(can(event, "view_event_kkr") || can(event, "manage_chat") || canChangeStatus) && (
                <div
                  className={`${s.row} ${e.headerActions}`}
                  role="group"
                  aria-label="Действия мероприятия"
                >
                  {can(event, "view_event_kkr") && (
                    <RouteLink to={eventRoutes(event).kkr}>ККР по людям</RouteLink>
                  )}
                  {session && event.leaders.some((l) => l.user.user_id === session.user_id) && (
                    <RouteLink to={`/pgas/review?scope=${encodeURIComponent(event.event_id)}`}>ПГАС</RouteLink>
                  )}
                  {can(event, "manage_chat") && (
                    <TaskChatSettingsAction scope={{ kind: "event", id: event.event_id }} />
                  )}
                  {canChangeStatus && (
                    <button
                      type="button"
                      className={s.button}
                      disabled={statePending}
                      aria-haspopup={event.is_closed ? undefined : "dialog"}
                      onClick={() => {
                        if (event.is_closed) void changeClosed();
                        else setConfirmClose({ id, revision: event.revision });
                      }}
                    >
                      {event.is_closed ? "Открыть мероприятие" : "Закрыть мероприятие"}
                    </button>
                  )}
                </div>
              )}
            </BrandedHeader>
            {asking && (
              <TrackerTaskDialog
                title="Закрыть мероприятие?"
                onClose={() => setConfirmClose(null)}
                busy={statePending}
              >
                <p>
                  «{event.title}» можно закрыть с незавершёнными задачами и без финальных отчётов.
                  Отчёты останутся доступны. Мастер HR сможет закрыть задачи и заполнить ККР.
                </p>
                <p>
                  Изменения в мероприятии, подмероприятиях, очередях, задачах и созвонах будут
                  заблокированы даже для председателя. Ожидающие отправки в чат отменятся.
                </p>
                <p>До закрытия сезона председатель или его заместитель сможет открыть мероприятие снова.</p>
                <div className={s.row}>
                  <button
                    type="button"
                    className={s.button}
                    disabled={statePending}
                    onClick={() => setConfirmClose(null)}
                  >
                    Отмена
                  </button>
                  <button
                    type="button"
                    className={`${s.button} ${s.danger}`}
                    disabled={statePending}
                    onClick={() => void changeClosed()}
                  >
                    Да, закрыть мероприятие
                  </button>
                </div>
              </TrackerTaskDialog>
            )}
            {stateError && <p role="alert">{stateError}</p>}
            <Card>
              <div className={e.seasonLabel}>
                <Badge>{season?.title ?? "Сезон"}</Badge>
                {canMove && (
                  <button
                    type="button"
                    className={e.iconButton}
                    aria-label="Изменить сезон мероприятия"
                    onClick={() => setEditor("season")}
                  >
                    <Glyph name="edit" />
                  </button>
                )}
              </div>
              <Markdown content={event.description} />
              <div className={s.row}>
                {can(event, "create_head_merit") && (
                  <RouteLink
                    to={`/seasons/${encodeURIComponent(event.season_id)}/merits?source_kind=head_merit&scope_id=${encodeURIComponent(id)}`}
                  >
                    Учесть особую заслугу
                  </RouteLink>
                )}
                {reportsLink && (
                  <RouteLink to={`/reports?owner_kind=event&owner_id=${encodeURIComponent(id)}`}>
                    Отчёты
                  </RouteLink>
                )}
                {can(event, "view_meeting") && (
                  <RouteLink to={`/meetings/event/${encodeURIComponent(id)}`}>
                    Созвон руководителей
                  </RouteLink>
                )}
              </div>
            </Card>
            {/* The heads are the event's team, in a card of their own above the subevents (D-04). */}
            <Card id={eventTeamAnchor} title="Команда" className={e.team}>
              <div className={e.teamPart}>
                <div className={e.sectionHeading}>
                  <h3>Главорги</h3>
                  {can(event, "manage_leaders") && (
                    <button
                      type="button"
                      className={e.iconButton}
                      aria-label="Изменить главоргов"
                      onClick={() => setEditor("leaders")}
                    >
                      <Glyph name="edit" />
                    </button>
                  )}
                </div>
                <Leaders leaders={event.leaders} />
              </div>
            </Card>
            <QueryState
              loading={subs.isLoading}
              error={subs.error}
              retry={() => void subs.refetch()}
            >
              {!event.is_closed && season?.state !== "closed" && nearest.length > 0 && (
                <Card title="Ближайшие подмероприятия">
                  <SubeventList rows={nearest} label="Ближайшие подмероприятия" />
                </Card>
              )}
              <SubeventsCard key={event.event_id} event={event} rows={childRows} />
            </QueryState>
            <HistoryDisclosure kind="event" id={id} />
            {editor === "leaders" && can(event, "manage_leaders") && (
              <UnsavedChangesScope>
                <TrackerTaskDialog title="Главорги мероприятия" onClose={() => setEditor(null)}>
                  <LeadersEditor owner={event} kind="events" onSaved={() => setEditor(null)} />
                </TrackerTaskDialog>
              </UnsavedChangesScope>
            )}
            {editor === "season" && canMove && (
              <UnsavedChangesScope>
                <TrackerTaskDialog title="Сезон мероприятия" onClose={() => setEditor(null)}>
                  <SeasonPlacementEditor
                    objectKind="event"
                    objectId={event.event_id}
                    currentSeasonId={event.season_id}
                    revision={event.revision}
                    onSaved={() => setEditor(null)}
                  />
                </TrackerTaskDialog>
              </UnsavedChangesScope>
            )}
          </div>
        )}
      </QueryState>
    </section>
  );
}
export function SubeventPage() {
  const { session } = useSession();
  const { id = "" } = useParams(),
    { perform, refresh } = useWorkspaceActions();
  const query = useQuery({
    queryKey: ["events", "subevent", id],
    queryFn: () => eventsApi.subevent(id, withDeputies),
  });
  const sub = query.data;
  const working = sub?.working_access ?? !!sub?.capabilities.length;
  const reportsLink = useReportsLink("subevent", id, sub, working);
  const [editor, setEditor] = useState<"leaders" | "organizers" | "hr" | null>(null);
  const canEdit = editor !== null && can(sub, editor === "hr" ? "assign_subevent_hr" : `manage_${editor}`);
  // The directory is read for an open organizer/HR editor or a response without organizer references (PF-13).
  const people = usePeopleOptions({
    includeNonMembers: true,
    enabled: (canEdit && editor !== "leaders") || (!!sub && !sub.organizers),
  });
  if (query.error && !sub)
    return (
      <MissingEvent title="Подмероприятие" error={query.error} retry={() => void query.refetch()} />
    );
  const responsibleIds = new Set(sub?.leaders.map((leader) => leader.user.user_id));
  const organizerIds = sub?.organizer_user_ids.filter((uid) => !responsibleIds.has(uid)) ?? [];
  const organizers =
    sub?.organizers?.filter((user) => user.user_id === null || !responsibleIds.has(user.user_id)) ??
    organizerIds.flatMap((uid) => {
      const user = people.options.find((item) => item.value === String(uid))?.user;
      return user ? [user] : [];
    });
  // Editing and the team's work links form one row under the header text, so the title keeps the full width.
  const actions = [
    working && sub && can(sub, "view_event_kkr") && (
      <RouteLink key="kkr" to={eventRoutes(sub).kkr}>
        ККР подмероприятия
      </RouteLink>
    ),
    session && responsibleIds.has(session.user_id) && (
      <RouteLink key="pgas" to={`/pgas/review?scope=${encodeURIComponent(id)}`}>ПГАС</RouteLink>
    ),
    working && reportsLink && (
      <RouteLink
        key="reports"
        to={`/reports?owner_kind=subevent&owner_id=${encodeURIComponent(id)}`}
      >
        Отчёты
      </RouteLink>
    ),
    working && can(sub, "view_meeting") && (
      <RouteLink key="meeting" to={`/meetings/subevent/${encodeURIComponent(id)}`}>
        Созвон
      </RouteLink>
    ),
    working && can(sub, "create_volunteer_merit") && (
      <RouteLink
        key="merit"
        to={`/merits?source_kind=subevent_volunteer&scope_id=${encodeURIComponent(id)}`}
      >
        Учесть волонтёрскую работу
      </RouteLink>
    ),
  ].filter(Boolean);
  return (
    <section className={s.page}>
      <QueryState
        keepDataOnError={!!query.data}
        loading={query.isLoading}
        error={query.error}
        retry={() => void query.refetch()}
      >
        {sub && (
          <div className={`${s.stack} ${e.pageStack}`}>
            <BrandedHeader className={e.eventHeader}>
              <div>
                <SectionHomeLink to="/events" label="Мероприятия" />
                <EventBreadcrumbs item={sub} current="overview" />
                <h1 className={s.title}>{sub.title}</h1>
                <p className={e.period}>{eventPeriod(sub)}</p>
                {sub.event_closed && <Badge>Главное мероприятие закрыто</Badge>}
                <EventTabs item={sub} current="overview" />
                {actions.length > 0 && (
                  <div
                    className={`${s.row} ${e.headerNav}`}
                    role="group"
                    aria-label="Действия подмероприятия"
                  >
                    {actions}
                  </div>
                )}
              </div>
            </BrandedHeader>
            {sub.outside_parent_dates && (
              <p className={e.warning}>Даты выходят за период главного мероприятия.</p>
            )}
            <Card title="О мероприятии">
              {sub.announcement?.body ? (
                <Markdown content={sub.announcement} />
              ) : (
                <Empty>Анонс пока не опубликован.</Empty>
              )}
            </Card>
            {working && (
              <Card title="Рабочая информация">
                <Markdown content={sub.description} />
              </Card>
            )}
            {/* The whole team in one card: the leaders with their deputies, the organizers, HR (D-04). */}
            <Card id={eventTeamAnchor} title="Команда" className={e.team}>
              <div className={e.teamPart}>
                <div className={e.sectionHeading}>
                  <h3>Ответственные</h3>
                  {can(sub, "manage_leaders") && (
                    <button
                      type="button"
                      className={e.iconButton}
                      aria-label="Изменить ответственных"
                      onClick={() => setEditor("leaders")}
                    >
                      <Glyph name="edit" />
                    </button>
                  )}
                </div>
                <Leaders leaders={sub.leaders} />
              </div>
              <div className={e.teamPart}>
                <div className={e.sectionHeading}>
                  <h3>Организаторы</h3>
                  {can(sub, "manage_organizers") && (
                    <button
                      type="button"
                      className={e.iconButton}
                      aria-label="Изменить состав организаторов"
                      onClick={() => setEditor("organizers")}
                    >
                      <Glyph name="edit" />
                    </button>
                  )}
                </div>
                <div className={e.leaders}>
                  {organizers.map((user) => (
                    <UserChip key={user.user_id} user={user} />
                  ))}
                  {!organizers.length && <Empty>Организаторы пока не назначены.</Empty>}
                </div>
              </div>
              <div className={e.teamPart}>
                <div className={e.sectionHeading}>
                  <h3>HR подмероприятия</h3>
                  {can(sub, "assign_subevent_hr") && (
                    <button
                      type="button"
                      className={e.iconButton}
                      aria-label="Изменить HR подмероприятия"
                      onClick={() => setEditor("hr")}
                    >
                      <Glyph name="edit" />
                    </button>
                  )}
                </div>
                <div className={s.row}>
                  {sub.hr ? (
                    <UserChip user={sub.hr} />
                  ) : (
                    <span className={s.muted}>HR не назначен</span>
                  )}
                </div>
              </div>
            </Card>
            {working && <HistoryDisclosure kind="subevent" id={id} />}
            {canEdit && (
              <UnsavedChangesScope>
                <TrackerTaskDialog
                  title={
                    editor === "leaders"
                      ? "Ответственные"
                      : editor === "hr"
                        ? "HR подмероприятия"
                        : "Организаторы"
                  }
                  onClose={() => setEditor(null)}
                >
                  {editor === "leaders" ? (
                    <LeadersEditor owner={sub} kind="subevents" onSaved={() => setEditor(null)} />
                  ) : (
                    <ActionForm
                      revision={sub.revision}
                      record={`subevent:${id}`}
                      changeRequired={[editor === "hr" ? "user" : "users"]}
                      fields={[
                        editor === "hr"
                          ? {
                              name: "user",
                              label: "HR подмероприятия",
                              type: "select",
                              entity: "person",
                              options: people.options,
                              value: sub.hr?.user_id == null ? "" : String(sub.hr.user_id),
                            }
                          : {
                              name: "users",
                              label: "Организаторы",
                              type: "multi",
                              options: people.options.filter(
                                (option) => !responsibleIds.has(Number(option.value)),
                              ),
                              value: organizerIds.map(String),
                            },
                      ]}
                      onConflict={refresh}
                      onSubmit={async (values, revision) => {
                        const expected_revision = revision!;
                        const saved = await perform(() =>
                          editor === "hr"
                            ? eventsApi.assignSubeventHr(id, {
                                expected_revision,
                                user_id: text(values, "user") ? Number(text(values, "user")) : null,
                              })
                            : eventsApi.organizers(
                                id,
                                ids(values, "users").filter((uid) => !responsibleIds.has(uid)),
                                { expected_revision },
                              ),
                        );
                        setEditor(null);
                        return saved;
                      }}
                    />
                  )}
                </TrackerTaskDialog>
              </UnsavedChangesScope>
            )}
          </div>
        )}
      </QueryState>
    </section>
  );
}
