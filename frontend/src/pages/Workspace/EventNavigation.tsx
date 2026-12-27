import { useEffect } from "react";
import { Link, useLocation } from "react-router-dom";
import type { Event, Subevent } from "../../utils/api/contract";
import { can } from "../../utils/session";
import { eventRoutes, eventTeamAnchor, getEventRoute } from "../../utils/routes";
import s from "./EventNavigation.module.css";

type EventItem = Event | Subevent;
type Section = "overview" | "tasks" | "kkr" | "settings";
export function EventBreadcrumbs({
  item,
  current,
  parentTitle,
}: {
  item: EventItem;
  current: Section;
  parentTitle?: string;
}) {
  const { overview } = eventRoutes(item);
  const sub = "subevent_id" in item;
  if (!sub && current === "overview") return null;
  const eventTitle = parentTitle || (sub ? item.event_title : item.title) || "Главное мероприятие";
  const currentTitle = {
    overview: "Подмероприятие",
    tasks: "Задачи мероприятия",
    kkr: sub ? "ККР подмероприятия" : "ККР по людям",
    settings: "Настройки",
  }[current];
  return (
    <nav className={s.crumbs} aria-label="Путь к разделу мероприятия">
      <Link to={getEventRoute(item.event_id)} title={eventTitle}>
        {eventTitle}
      </Link>
      <span aria-hidden="true">›</span>
      {sub && current !== "overview" && (
        <>
          <Link to={overview} title={item.title}>
            {item.title}
          </Link>
          <span aria-hidden="true">›</span>
        </>
      )}
      <span aria-current="page">{currentTitle}</span>
    </nav>
  );
}

export function EventTabs({
  item,
  current,
  returnTo,
}: {
  item: EventItem;
  current: Section;
  returnTo?: string;
}) {
  const { pathname, search, hash, state } = useLocation();
  const routes = eventRoutes(item);
  const team = current === "overview" && hash === `#${eventTeamAnchor}`;
  useEffect(() => {
    if (team) document.getElementById(eventTeamAnchor)?.scrollIntoView?.({ block: "start" });
  }, [team, pathname]);
  const address = pathname + search + hash;
  const tasks =
    current === "tasks" ? address : returnTo?.startsWith("/tasks?") ? returnTo : routes.tasks;
  const maySeeTasks = current === "tasks" || can(item, "view_tasks") || can(item, "create_task");
  const mayEdit = can(item, routes.scope.kind === "event" ? "edit_event" : "edit_subevent");
  return (
    <nav className={s.tabs} aria-label="Вкладки мероприятия">
      <Link
        to={routes.overview}
        aria-current={current === "overview" && !team ? "page" : undefined}
      >
        Обзор
      </Link>
      {maySeeTasks && (
        <Link to={tasks} aria-current={current === "tasks" ? "page" : undefined}>
          Задачи
        </Link>
      )}
      {current !== "overview" && can(item, "view_event_kkr") && (
        <Link to={routes.kkr} aria-current={current === "kkr" ? "page" : undefined}>
          {routes.scope.kind === "subevent" ? "ККР подмероприятия" : "ККР по людям"}
        </Link>
      )}
      <Link to={routes.team} aria-current={team ? "location" : undefined}>
        Команда
      </Link>
      {mayEdit && (
        <Link
          to={routes.settings}
          aria-current={current === "settings" ? "page" : undefined}
          replace={current === "settings"}
          state={current === "settings" ? state : { returnTo: address }}
        >
          Настройки
        </Link>
      )}
    </nav>
  );
}
