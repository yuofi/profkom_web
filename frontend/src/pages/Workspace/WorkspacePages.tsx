import { useEffect, useRef, useState } from "react";
import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router-dom";
import {
  Page,
  Card,
  QueryState,
  Badge,
  Empty,
  Glyph,
} from "../../components/Workspace/WorkspaceUI";
import { ActionForm } from "../../components/Workspace/ActionForm";
import { UrlSearchInput } from "../../components/Workspace/UrlSearchInput";
import { workspaceApi } from "../../utils/api/workspace.api";
import { seasonsApi } from "../../utils/api/seasons.api";
import {
  eventSubeventsAnchor,
  targetRoute,
  getEventRoute,
  getBlockRoute,
  getBlockKkrRoute,
  getTaskQueueRoute,
  eventRoutes,
} from "../../utils/routes";
import { displayDate } from "../../utils/dates";
import { moscowDay, normalizeMonth } from "../../utils/calendar";
import { useNotificationCommands } from "../../utils/hooks/useWorkspace";
import type { CalendarItem, ParticipationRole, TeamShortcut } from "../../utils/api/contract";
import s from "../../components/Workspace/Workspace.module.css";
import { EntityPicker } from "../../components/Workspace/EntityPicker";
import { membershipApi } from "../../utils/api/membership.api";
import { eventsApi } from "../../utils/api/events.api";
import { taskQueuesApi } from "../../utils/api/taskQueues.api";
import { WorkdayTasks } from "./WorkdayTasks";
import { publicStatusNames } from "./trackerStatus";
import c from "./calendar.module.css";
import { CalendarMonth, CalendarTimeGrid } from "./CalendarViews";
import { useNarrowScreen } from "./useNarrowScreen";
import {
  calendarTitle,
  calendarView,
  calendarWindow,
  shiftCalendarDate,
  validDay,
  type CalendarView,
} from "./calendarLayout";
import d from "./Dashboard.module.css";
import n from "./Notifications.module.css";
import { ChipAvatar } from "../../components/Workspace/ChipFace";
import { blockLogo, eventLogo } from "../../utils/teamLogos";
import { blockParticipationRoles } from "../../utils/participationRoles";
import { can, useSession } from "../../utils/session";
import { canRetainData } from "../../utils/api/request";
import { useDebouncedValue } from "../../utils/hooks/useDebouncedValue";
import { useConfirmedNavigation } from "../../components/Workspace/unsavedChangesHooks";
import { ServiceSignInFacts, ServiceSignInTitle } from "../../components/Workspace/ServiceSignIn";
import { signInDetails } from "../../utils/serviceSignIn";
function useSeasons() {
  return useQuery({ queryKey: ["seasons"], queryFn: seasonsApi.list });
}
const ROLE_LABELS: Record<ParticipationRole, string> = {
  member: "Участник блока",
  master: "Мастер",
  deputy_master: "Заместитель мастера",
  block_hr: "HR-куратор",
  event_leader: "Главорг",
  event_deputy: "Заместитель главорга",
  subevent_leader: "Ответственный за подмероприятие",
  subevent_deputy: "Заместитель ответственного",
  organizer: "Организатор",
  subevent_hr: "HR подмероприятия",
};
const TEAM_PAGE_SIZE = 8;
interface PersonalTeam {
  id: string;
  title: string;
  to: string;
  roles: ParticipationRole[];
  detail?: string;
  logo?: string;
  kind: "block" | "event";
  shortcuts?: TeamShortcut[];
}

function TeamActions({ shortcut, team }: { shortcut: TeamShortcut; team: string }) {
  const { queues, team_id, subevent_id, title, kind } = shortcut;
  const routes = eventRoutes({ event_id: team_id, subevent_id });
  const label = title ?? team;
  return (
    <div className={d.quick} role="group" aria-label={label}>
      {title && (
        <Link className={d.subteam} to={routes.overview}>
          {title}
        </Link>
      )}
      {queues.length === 1 && (
        <Link to={getTaskQueueRoute(queues[0])} aria-label={`Очередь · ${label}`}>
          Очередь
        </Link>
      )}
      {queues.length > 1 && (
        <details>
          <summary>Очереди · {queues.length}</summary>
          {queues.map((queue) => (
            <Link key={queue.queue_id} to={getTaskQueueRoute(queue)}>
              {queue.name} · {queue.key}
            </Link>
          ))}
        </details>
      )}
      {shortcut.tasks && !queues.length && <Link to={routes.tasks}>Задачи мероприятия</Link>}
      {shortcut.kkr && (
        <Link
          to={kind === "block" ? getBlockKkrRoute(team_id) : routes.kkr}
          aria-label={`ККР · ${label}`}
        >
          ККР
        </Link>
      )}
    </div>
  );
}
function PersonalTeamRow({ team }: { team: PersonalTeam }) {
  const curated = team.roles.includes("block_hr");
  const summary = team.roles
    .filter((role) => role !== "block_hr")
    .map((role) => ROLE_LABELS[role])
    .join(" · ");
  return (
    <li>
      <div className={d.teamRow}>
        <Link to={team.to} className={d.teamLink}>
          <ChipAvatar
            src={team.logo}
            presentation="logo"
            className={d.teamAvatar}
            fallback={<Glyph name={team.kind === "block" ? "groups" : "celebration"} />}
          />
          <span className={curated ? d.curatedName : undefined}>
            {team.title}
            {curated && summary && <small>{summary}</small>}
          </span>
        </Link>
        {curated ? (
          <span className={d.hrRole}>
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.85"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="9.5" cy="7" r="3.5" />
              <path d="M2.5 20v-1.6c0-2.7 2.4-4.4 5-4.4h4.2c1 0 1.8.2 2.5.6M15 10l2.2 2.2L22 7.5" />
            </svg>
            {ROLE_LABELS.block_hr}
          </span>
        ) : (
          <span className={d.roleSummary}>{summary}</span>
        )}
        <DashboardArrow small className={d.teamArrow} />
      </div>
      {team.detail && <small className={d.teamDetail}>{team.detail}</small>}
      {team.shortcuts?.map((shortcut) => (
        <TeamActions key={shortcut.subevent_id ?? team.id} shortcut={shortcut} team={team.title} />
      ))}
    </li>
  );
}
function PersonalTeams({
  title,
  teams,
  empty,
}: {
  title: string;
  teams: PersonalTeam[];
  empty: string;
}) {
  const [selectedPage, setSelectedPage] = useState(0);
  const pages = Math.ceil(teams.length / TEAM_PAGE_SIZE);
  const page = Math.min(selectedPage, Math.max(0, pages - 1));
  // The ends are aria-disabled and ignore presses: `disabled` on the focused «Далее» or «Назад»
  // would drop the keyboard focus to <body>.
  const turn = (to: number) => {
    if (to >= 0 && to < pages) setSelectedPage(to);
  };
  return (
    <section className={`${s.card} ${d.panel}`} aria-label={title}>
      <DashboardHeading title={title} count={teams.length} />
      <ul className={d.teams}>
        {teams.slice(page * TEAM_PAGE_SIZE, (page + 1) * TEAM_PAGE_SIZE).map((team) => (
          <PersonalTeamRow key={team.id} team={team} />
        ))}
      </ul>
      {!teams.length && <Empty>{empty}</Empty>}
      {pages > 1 && (
        <nav className={d.paging} aria-label={`${title}: страницы`}>
          <button
            className={s.button}
            aria-disabled={page === 0 || undefined}
            onClick={() => turn(page - 1)}
          >
            Назад
          </button>
          <span role="status">
            {page + 1} из {pages}
          </span>
          <button
            className={s.button}
            aria-disabled={page + 1 >= pages || undefined}
            onClick={() => turn(page + 1)}
          >
            Далее
          </button>
        </nav>
      )}
    </section>
  );
}
function DashboardArrow({
  small = false,
  className = "",
}: {
  small?: boolean;
  className?: string;
}) {
  return (
    <svg
      className={className}
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={small ? "m9 6 6 6-6 6" : "M4 12h16m-6-6 6 6-6 6"} />
    </svg>
  );
}
function DashboardHeading({
  title,
  count,
  to,
  linkLabel,
}: {
  title: string;
  count?: number;
  to?: string;
  linkLabel?: string;
}) {
  return (
    <div className={d.sectionHeading}>
      <h2>
        {title}
        {count !== undefined && <span className={d.count}>{count}</span>}
      </h2>
      {to && (
        <Link className={d.sectionLink} to={to}>
          {linkLabel ?? "Все"}
          <DashboardArrow />
        </Link>
      )}
    </div>
  );
}

function visibleCalendarItems(items: CalendarItem[] = []) {
  return items.filter((item) => item.kind !== "event" || item.target.kind !== "event");
}

export function DashboardPage() {
  const { session } = useSession();
  const query = useQuery({ queryKey: ["participation"], queryFn: workspaceApi.participation });
  const seasons = useSeasons();
  // The watched-tasks choice survives reloads and returns through the URL, without new history steps.
  const [params, setParams] = useSearchParams();
  // The box follows the click at once; the address commits it a moment later.
  const addressed = params.get("watching") === "1",
    [chosen, setChosen] = useState<boolean | null>(null);
  if (chosen !== null && chosen === addressed) setChosen(null);
  const watching = chosen ?? addressed;
  const setWatching = (checked: boolean) => {
    setChosen(checked);
    const next = new URLSearchParams(params);
    if (checked) next.set("watching", "1");
    else next.delete("watching");
    setParams(next, { replace: true });
  };
  // Every 5 minutes and on focus: the day changes slowly, each tab polls (GL-16). The other choice
  // of the watched-tasks box keeps the previous day on screen while it loads, so the box under the
  // pointer and its keyboard focus stay put (D-01).
  const day = useQuery({
    queryKey: ["dashboard", "home", watching],
    queryFn: () => workspaceApi.home(watching),
    refetchInterval: 300_000,
    placeholderData: keepPreviousData,
  });
  const blocks = [...(query.data?.blocks ?? [])].sort(
    (a, b) =>
      Number(b.roles.includes("block_hr")) - Number(a.roles.includes("block_hr")) ||
      a.name.localeCompare(b.name, "ru"),
  );
  const events = query.data?.events ?? [];
  const shortcuts = query.data?.shortcuts;
  const shown = day.error ? undefined : day.data;
  const watched = watching ? "&watching=true" : "";
  const personalTasks = `/tasks?mine=true&unfinished=true&live_only=true${watched}`;
  const calendarLink = `/calendar?view=day&date=${shown?.today}${watched}`;
  const agenda = visibleCalendarItems(shown?.agenda);
  const workEntry = ["create_volunteer_merit", "create_head_merit", "create_chair_merit"].some(
    (capability) =>
      can(session, capability) ||
      !!session?.assignments?.some((assignment) => can(assignment, capability)),
  );
  const seasonTitle = (id: string | null) =>
    seasons.data?.items.find((season) => season.season_id === id)?.title ?? "Сезон";
  // D-01: tasks lead the main column; the day, the decisions and the teams stand beside them and
  // follow the tasks on a narrow screen. Zero overdue tasks are one line, not a card.
  return (
    <Page
      className={d.page}
      headerClassName={d.header}
      title="Рабочее пространство"
      description="Сегодня, ближайшие задачи и решения, которые ждут вас."
      actions={
        workEntry && (
          <Link className={s.button} to="/merits">
            <Glyph name="fact_check" />
            Учёт выполненной работы
          </Link>
        )
      }
    >
      <div className={d.board}>
        <div
          className={d.taskPanels}
          role="region"
          aria-label="Задачи по срокам"
          aria-busy={day.isPlaceholderData || undefined}
        >
          {!!shown?.overdue_count && (
            <Card className={`${d.panel} ${d.overdue}`}>
              <DashboardHeading
                title="Просроченные"
                count={shown.overdue_count}
                to={`${personalTasks}&overdue=true`}
                linkLabel="Все просроченные задачи"
              />
              <WorkdayTasks tasks={shown.overdue_tasks} overdue />
            </Card>
          )}
          {/* The box filters both lists and stays here while the day loads or fails, so it can always be turned back. */}
          <Card className={d.panel}>
            <DashboardHeading
              title="Ближайшие задачи"
              to={personalTasks}
              linkLabel="Все мои задачи"
            />
            <div className={d.taskMeta}>
              {shown && !shown.overdue_count && (
                <span className={d.note}>Просроченных задач нет</span>
              )}
              <label className={d.watching}>
                <input
                  type="checkbox"
                  checked={watching}
                  onChange={(event) => setWatching(event.target.checked)}
                />
                Также задачи, за которыми я наблюдаю
              </label>
            </div>
            <QueryState loading={day.isLoading} error={day.error} retry={() => void day.refetch()}>
              {day.data && (
                <>
                  <WorkdayTasks tasks={day.data.tasks} />
                  {!day.data.tasks.length && (
                    <p className={d.note}>Нет задач с будущим дедлайном.</p>
                  )}
                  {!!day.data.undated_count && (
                    <p className={d.undated}>Без срока: {day.data.undated_count}</p>
                  )}
                </>
              )}
            </QueryState>
          </Card>
        </div>
        <div className={d.side} role="region" aria-label="Сегодня, решения и команды">
          {shown && (
            <Card className={`${d.panel} ${d.todayPanel}`}>
              <DashboardHeading
                title="Сегодня"
                to={calendarLink}
                linkLabel="Весь календарь"
              />
              <div className={d.calendar} role="region" aria-label="Сегодняшний день">
                {agenda.length ? (
                  <CalendarTimeGrid
                    days={[shown.today]}
                    items={agenda}
                    seasonTitle={seasonTitle}
                    today={shown.today}
                    compact
                  />
                ) : (
                  <p className={d.todayEmpty}>
                    {"Сегодня событий нет · "}
                    <Link to={calendarLink}>открыть календарь</Link>
                  </p>
                )}
              </div>
            </Card>
          )}
          {!!shown?.approvals.length && (
            <Card id="workspace-decisions" className={`${d.panel} ${d.decisions}`}>
              <DashboardHeading title="Требует решения" />
              <ul className={d.approvals}>
                {shown.approvals.map((item) => (
                  <li key={`${item.kind}-${item.to}`}>
                    <Link to={item.to}>
                      <span>{item.title}</span>
                      <span className={d.count}>{item.count}</span>
                      <DashboardArrow small />
                    </Link>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          <section className={d.myTeams} data-site-tour-anchor="my-teams">
            <h2 className={s.visuallyHidden}>Мои команды</h2>
            <QueryState
              loading={query.isLoading || seasons.isLoading}
              error={query.error ?? seasons.error}
              retry={() => {
                void query.refetch();
                void seasons.refetch();
              }}
            >
              {query.data && (
                <div className={d.teamColumns}>
                  <PersonalTeams
                    title="Мои блоки"
                    empty="Вы пока не участвуете в блоках."
                    teams={blocks.map((block) => ({
                      id: block.block_id,
                      title: block.name,
                      to: getBlockRoute(block.block_id),
                      kind: "block",
                      roles: blockParticipationRoles(block.roles),
                      logo: blockLogo(block.name),
                      shortcuts: shortcuts?.filter(
                        (link) => link.kind === "block" && link.team_id === block.block_id,
                      ),
                    }))}
                  />
                  <PersonalTeams
                    title="Мои мероприятия"
                    empty="Вы пока не участвуете в мероприятиях незакрытых сезонов."
                    teams={events.map((event) => ({
                      id: event.event_id,
                      title: event.title,
                      kind: "event",
                      logo: eventLogo(event.title),
                      to: `${getEventRoute(event.event_id)}#${eventSubeventsAnchor}`,
                      roles: event.roles,
                      detail: seasonTitle(event.season_id),
                      shortcuts: shortcuts?.filter(
                        (link) => link.kind !== "block" && link.team_id === event.event_id,
                      ),
                    }))}
                  />
                </div>
              )}
            </QueryState>
          </section>
        </div>
      </div>
    </Page>
  );
}
export function CalendarPage() {
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [today, setToday] = useState(() => moscowDay(new Date().toISOString()));
  useEffect(() => {
    const update = () => setToday(moscowDay(new Date().toISOString()));
    const timer = window.setInterval(update, 60_000);
    window.addEventListener("focus", update);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", update);
    };
  }, []);
  const [params, setParams] = useSearchParams();
  // A phone opens the day by default; a view chosen in the address always wins.
  const narrow = useNarrowScreen(),
    view = params.get("view") ? calendarView(params.get("view")) : narrow ? "day" : "month";
  const requestedDate = params.get("date");
  const month = normalizeMonth(
    params.get("month") ??
      (validDay(requestedDate) ? requestedDate.slice(0, 7) : today.slice(0, 7)),
  );
  const date =
    validDay(requestedDate) && requestedDate.startsWith(month)
      ? requestedDate
      : month === today.slice(0, 7)
        ? today
        : `${month}-01`;
  const filters = {
    mine: params.get("mine") !== "false",
    watching: params.get("mine") !== "false" && params.get("watching") === "true",
    kind: params.get("kind") ?? "",
    season_id: params.get("season_id") ?? "",
    block_id: params.get("block_id") ?? "",
    event_id: params.get("event_id") ?? "",
    queue_id: params.get("queue_id") ?? "",
    status: params.get("status") ?? "",
    q: params.get("q") ?? "",
  };
  const settledSearch = useDebouncedValue(filters.q),
    searchPending = settledSearch !== filters.q;
  const requestFilters = { ...filters, q: settledSearch };
  const seasons = useSeasons();
  const blocks = useQuery({
    queryKey: ["workspaceBlocks"],
    queryFn: membershipApi.blocks,
    enabled: filtersOpen || !!filters.block_id,
  });
  const events = useQuery({
    queryKey: ["events"],
    queryFn: () => eventsApi.list(),
    enabled: filtersOpen || !!filters.event_id,
  });
  const queues = useQuery({
    queryKey: ["tasks", "queues", "catalog"],
    queryFn: taskQueuesApi.catalog,
    enabled: filtersOpen || !!filters.queue_id,
  });
  // Closed filters expose no cached directory metadata; opening waits for current reads.
  const blockOptions =
    filtersOpen && !blocks.isFetching && (!blocks.error || canRetainData(blocks.error))
      ? blocks.data
      : undefined;
  const eventOptions =
    filtersOpen && !events.isFetching && (!events.error || canRetainData(events.error))
      ? events.data
      : undefined;
  const queueOptions =
    filtersOpen && !queues.isFetching && (!queues.error || canRetainData(queues.error))
      ? queues.data
      : undefined;
  const range = calendarWindow(view, date);
  const query = useQuery({
    queryKey: ["calendar", view, range.from, range.to, requestFilters],
    queryFn: ({ signal }) =>
      workspaceApi.calendar(
        range.from,
        range.to,
        Object.fromEntries(Object.entries(requestFilters).filter(([, value]) => value !== "")),
        signal,
      ),
    enabled: !searchPending,
  });
  // Filters and search replace the entry; only period navigation below adds history steps.
  const update = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    next.set("month", month);
    next.set("date", date);
    if (key === "mine") {
      next.delete("mine");
      next.delete("watching");
      if (value === "all") next.set("mine", "false");
      if (value === "watching") next.set("watching", "true");
    } else if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };
  const navigatePeriod = (target: string, mode: CalendarView = view) => {
    const next = new URLSearchParams(params);
    next.set("date", target);
    next.set("month", target.slice(0, 7));
    next.set("view", mode);
    setParams(next);
  };
  const periodName = view === "month" ? "месяц" : view === "week" ? "неделя" : "день";
  const label = (id: string | null) =>
    seasons.data?.items.find((season) => season.season_id === id)?.title ?? "Сезон";
  const items = visibleCalendarItems(query.data?.items).filter(
    (item) => !filters.season_id || item.season_id === filters.season_id,
  );
  const names: Record<string, string> = {
    kind: "Вид записи",
    season_id: "Сезон",
    block_id: "Блок",
    event_id: "Мероприятие",
    queue_id: "Очередь",
    status: "Статус",
    q: "Поиск",
  };
  const filtered =
    Object.keys(names).some((key) => filters[key as keyof typeof filters]) ||
    filters.watching || !filters.mine;
  // Past seasons stay selectable as an archive; events are offered from the chosen or the live seasons.
  const liveSeasons = new Set(
    seasons.data?.items
      .filter((season) => season.state !== "closed")
      .map((season) => season.season_id),
  );
  const archive = seasons.data?.items.find(
    (season) => season.season_id === filters.season_id && season.state === "closed",
  );
  return (
    <Page
      title="Календарь"
      description="Дедлайны, подмероприятия и доступные созвоны. Время указано по МСК."
    >
      <div className={c.calendarToolbar}>
        <div className={c.monthNav} role="group" aria-label="Выбор периода">
          <button
            className={s.button}
            aria-label={view === "week" ? "Предыдущая неделя" : `Предыдущий ${periodName}`}
            onClick={() => navigatePeriod(shiftCalendarDate(date, view, -1))}
          >
            ←
          </button>
          <strong className={c.monthTitle} aria-live="polite">
            {calendarTitle(view, date)}
          </strong>
          <button
            className={s.button}
            aria-label={view === "week" ? "Следующая неделя" : `Следующий ${periodName}`}
            onClick={() => navigatePeriod(shiftCalendarDate(date, view, 1))}
          >
            →
          </button>
          <button className={s.button} onClick={() => navigatePeriod(today)}>
            Сегодня
          </button>
        </div>
        <div className={c.viewSwitch} role="group" aria-label="Представление календаря">
          {(
            [
              ["day", "День"],
              ["week", "Неделя"],
              ["month", "Месяц"],
            ] as const
          ).map(([mode, title]) => (
            <button
              type="button"
              className={s.button}
              key={mode}
              aria-pressed={view === mode}
              onClick={() => navigatePeriod(date, mode)}
            >
              {title}
            </button>
          ))}
        </div>
      </div>
      <div className={c.topFilters}>
        <label className={s.field}>
          Показывать
          <select
            value={filters.watching ? "watching" : filters.mine ? "mine" : "all"}
            onChange={(event) => update("mine", event.target.value)}
          >
            <option value="mine">Мои записи</option>
            <option value="watching">Мои и наблюдаемые</option>
            <option value="all">Все доступные</option>
          </select>
        </label>
        <label className={s.field}>
          Поиск
          <UrlSearchInput
            value={filters.q}
            placeholder="Название или ключ задачи"
            onChange={(event) => update("q", event.target.value)}
          />
        </label>
      </div>
      <details
        className={c.filterPanel}
        onToggle={(event) => setFiltersOpen(event.currentTarget.open)}
      >
        <summary>Фильтры календаря</summary>
        <div className={c.filterGrid}>
          <label className={s.field}>
            Вид записи
            <select value={filters.kind} onChange={(event) => update("kind", event.target.value)}>
              <option value="">Все виды</option>
              <option value="event">Подмероприятия</option>
              <option value="meeting">Созвоны</option>
              <option value="task_deadline">Дедлайны</option>
            </select>
          </label>
          <label className={s.field}>
            Сезон
            <select
              value={filters.season_id}
              onChange={(event) => update("season_id", event.target.value)}
            >
              <option value="">Все незакрытые</option>
              {seasons.data?.items.map((season) => (
                <option value={season.season_id} key={season.season_id}>
                  {season.title}
                  {season.state === "closed" ? " · архив" : ""}
                </option>
              ))}
            </select>
          </label>
          <EntityPicker
            label="Блок"
            entity="block"
            value={filters.block_id}
            onChange={(value) => update("block_id", value)}
            placeholder="Все блоки"
            options={
              blockOptions?.map((block) => ({
                value: block.block_id,
                label: block.name,
                block: { block_id: block.block_id, name: block.name, avatar_url: block.avatar_url },
              })) ?? []
            }
          />
          <EntityPicker
            label="Мероприятие"
            value={filters.event_id}
            onChange={(value) => update("event_id", value)}
            placeholder="Все мероприятия"
            options={
              eventOptions?.items
                .filter((event) =>
                  filters.season_id
                    ? event.season_id === filters.season_id
                    : liveSeasons.has(event.season_id),
                )
                .map((event) => ({ value: event.event_id, label: event.title })) ?? []
            }
          />
          <EntityPicker
            label="Очередь"
            value={filters.queue_id}
            onChange={(value) => update("queue_id", value)}
            placeholder="Все очереди"
            options={
              queueOptions?.items
                .filter((queue) => queue.access === "granted")
                .map((queue) => ({ value: queue.queue_id, label: queue.name })) ?? []
            }
          />
          <label className={s.field}>
            Статус задач
            <select
              value={filters.status}
              onChange={(event) => update("status", event.target.value)}
            >
              <option value="">Незавершённые</option>
              {Object.entries(publicStatusNames).map(([key, title]) => (
                <option key={key} value={key}>
                  {title}
                </option>
              ))}
            </select>
          </label>
        </div>
      </details>
      <div className={c.activeFilters} aria-label="Активные фильтры">
        {Object.entries(names)
          .filter(([key]) => filters[key as keyof typeof filters])
          .map(([key, title]) => (
            <button
              type="button"
              key={key}
              className={s.button}
              aria-label={`Убрать фильтр: ${title}`}
              onClick={() => update(key, "")}
            >
              {title} ×
            </button>
          ))}
        {filtered && (
          <button
            className={s.button}
            onClick={() => setParams({ month, date, view }, { replace: true })}
          >
            Сбросить фильтры
          </button>
        )}
      </div>
      {archive && !filters.status && (
        <p className={s.muted} role="status">
          Сезон «{archive.title}» закрыт, его задачи завершены. Чтобы увидеть их дедлайны, выберите
          статус «Выполнена» или «Закрыта».
        </p>
      )}
      <QueryState
        loading={searchPending || query.isLoading || seasons.isLoading}
        error={query.error ?? seasons.error}
        retry={() => {
          void query.refetch();
          void seasons.refetch();
        }}
      >
        {view === "month" ? (
          <CalendarMonth
            days={range.days}
            offset={range.offset}
            items={items}
            today={today}
            seasonTitle={label}
            openDay={(day) => navigatePeriod(day, "day")}
          />
        ) : (
          <CalendarTimeGrid days={range.days} items={items} today={today} seasonTitle={label} />
        )}
        {!items.length && (
          <p className={s.muted}>На этот период нет доступных событий по выбранным условиям.</p>
        )}
      </QueryState>
    </Page>
  );
}
const NOTIFICATIONS_PAGE = 30;
/** Compact rows, a page at a time, all or only the unread (GL-16). */
export function NotificationsPage() {
  const navigate = useConfirmedNavigation();
  const notices = useNotificationCommands();
  const [params, setParams] = useSearchParams(),
    unreadOnly = params.get("show") === "unread";
  const query = useInfiniteQuery({
    queryKey: ["notifications", "page", unreadOnly],
    queryFn: ({ pageParam }) =>
      workspaceApi.notifications({
        cursor: pageParam,
        limit: NOTIFICATIONS_PAGE,
        unread: unreadOnly,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
  });
  const count = useQuery({
    queryKey: ["notifications", "unread-count"],
    queryFn: workspaceApi.unreadCount,
  });
  const items = query.data?.pages.flatMap((page) => page.items) ?? [],
    shown = items.length;
  const read = (id: string) => notices.read(id);
  // «Показать ещё» keeps the keyboard focus while its page loads: aria-disabled, as `disabled`
  // on the focused button drops the focus to <body>. The last page removes the button, so its
  // focus moves to the first notification that page added.
  const list = useRef<HTMLUListElement>(null),
    more = useRef<HTMLButtonElement>(null),
    firstAdded = useRef<number | null>(null);
  const loadingMore = query.isFetchingNextPage;
  useEffect(() => {
    const index = firstAdded.current;
    if (index === null || loadingMore) return;
    firstAdded.current = null;
    if (
      shown > index &&
      !more.current &&
      (!document.activeElement || document.activeElement === document.body)
    )
      list.current?.children[index]?.querySelector<HTMLElement>("a, [tabindex]")?.focus();
  }, [shown, loadingMore]);
  return (
    <Page
      title="Уведомления"
      actions={
        (count.data?.count ?? 0) > 0 && (
          <ActionForm
            fields={[]}
            submitLabel="Прочитать все"
            onSubmit={async () => {
              await notices.readAll();
            }}
          />
        )
      }
    >
      <div className={n.filter} role="group" aria-label="Какие уведомления показать">
        {(
          [
            [false, "Все"],
            [true, `Непрочитанные${count.data ? ` · ${count.data.count}` : ""}`],
          ] as const
        ).map(([value, label]) => (
          <button
            key={label}
            type="button"
            className={s.button}
            aria-pressed={unreadOnly === value}
            onClick={() =>
              setParams(
                (current) => {
                  const next = new URLSearchParams(current);
                  if (value) next.set("show", "unread");
                  else next.delete("show");
                  return next;
                },
                { replace: true },
              )
            }
          >
            {label}
          </button>
        ))}
      </div>
      <QueryState
        loading={query.isLoading}
        error={query.error}
        keepDataOnError={!!query.data}
        retry={() => {
          void query.refetch();
        }}
      >
        {items.length > 0 && (
          <ul ref={list} className={n.list}>
            {items.map((item) => {
              const route = targetRoute(item.target),
                signIn = signInDetails(item);
              // A service-account sign-in reads as in the bell: its title, then its facts in place of the date (variant Б).
              const text = signIn ? (
                <ServiceSignInTitle kind={item.kind} details={signIn} />
              ) : (
                item.text
              );
              return (
                <li key={item.id} className={n.row} data-unread={!item.read_at}>
                  <div className={n.body}>
                    {route ? (
                      <Link
                        className={n.text}
                        to={route}
                        onClick={(event) => {
                          const done = () =>
                            item.read_at ? Promise.resolve() : read(item.id).catch(() => undefined);
                          if (event.altKey) return;
                          if (event.metaKey || event.ctrlKey || event.shiftKey) {
                            void done();
                            return;
                          }
                          event.preventDefault();
                          navigate(route, done);
                        }}
                        onAuxClick={(event) => {
                          if (event.button === 1 && !item.read_at)
                            void read(item.id).catch(() => undefined);
                        }}
                      >
                        {text}
                      </Link>
                    ) : (
                      <span className={n.text} tabIndex={-1}>
                        {text}
                      </span>
                    )}
                    <small className={s.muted}>
                      {signIn ? (
                        <ServiceSignInFacts kind={item.kind} details={signIn} />
                      ) : (
                        <time dateTime={item.created_at}>{displayDate(item.created_at)}</time>
                      )}
                      {item.kind === "access_revoked" && " · Источник больше недоступен"}
                    </small>
                  </div>
                  {!item.read_at && <Badge tone="yellow">Новое</Badge>}
                  {!item.read_at && (
                    <ActionForm
                      fields={[]}
                      submitLabel="Отметить прочитанным"
                      variant="quiet"
                      onSubmit={async () => {
                        await read(item.id);
                      }}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {query.hasNextPage && (
          <button
            ref={more}
            type="button"
            className={`${s.button} ${n.more}`}
            aria-disabled={loadingMore || undefined}
            aria-busy={loadingMore || undefined}
            onClick={() => {
              if (loadingMore) return;
              firstAdded.current = shown;
              void query.fetchNextPage();
            }}
          >
            {loadingMore ? "Загружаем…" : "Показать ещё"}
          </button>
        )}
        {query.data && !items.length && (
          <Empty>{unreadOnly ? "Непрочитанных уведомлений нет." : "Уведомлений пока нет."}</Empty>
        )}
      </QueryState>
    </Page>
  );
}
