import type { ReactNode } from "react";
import { keepPreviousData, useQuery, type UseQueryResult } from "@tanstack/react-query";
import { TrackerHomeLink } from "../../components/Workspace/TrackerHomeLink";
import { BrandedHeader } from "../../components/Workspace/BrandedHeader";
import { Empty, QueryState, RouteLink } from "../../components/Workspace/WorkspaceUI";
import type { TaskListPageResponse, TaskQueue } from "../../utils/api/contract";
import { canRetainData } from "../../utils/api/request";
import { getTaskQueuesRoute } from "../../utils/routes";
import { can, useSession } from "../../utils/session";
import { EventBreadcrumbs, EventTabs } from "./EventNavigation";
import { TrackerCalendar } from "./TrackerCalendar";
import { TrackerGantt } from "./TrackerGantt";
import { TrackerListTable } from "./TrackerListTable";
import { TrackerListToolbar } from "./TrackerListToolbar";
import { useTrackerToolbar } from "./useTrackerToolbar";
import { useTrackerLocation, type TrackerLocation } from "./useTrackerLocation";
import { useTrackerRowActions } from "./useTrackerRowActions";
import w from "../../components/Workspace/Workspace.module.css";
import s from "./TrackerList.module.css";

export function TrackerListPage({
  queue,
  queueAddress,
  header,
}: {
  queue?: TaskQueue;
  queueAddress?: string;
  header?: ReactNode;
}) {
  const { session } = useSession();
  const address = useTrackerLocation(queue, queueAddress);
  const { changeSort, update } = address;
  const { view, month, zoom, range, filters } = address.read;
  const { tasks, listBusy, page, status } = useTrackerTasks(address);
  const { eventNavigation, toolbar } = useTrackerToolbar(address, queue);
  const actions = useTrackerRowActions();
  return (
    <section className={s.page}>
      {header ?? (
        <BrandedHeader className={s.header}>
          <div>
            <TrackerHomeLink />
            {eventNavigation && <EventBreadcrumbs item={eventNavigation} current="tasks" />}
            <h1 className={w.title}>Задачи</h1>
            <p className={w.description}>Одна совместная работа — одна задача и общий статус.</p>
            {eventNavigation && <EventTabs item={eventNavigation} current="tasks" />}
          </div>
          <div className={s.headerLinks}>
            <RouteLink to={getTaskQueuesRoute()}>Очереди</RouteLink>
            {can(session, "view_unresolved_assignments") && (
              <RouteLink to="/tasks/unresolved">Оставшаяся работа</RouteLink>
            )}
          </div>
        </BrandedHeader>
      )}
      <TrackerListToolbar {...toolbar} />
      <QueryState {...status}>
        {view === "calendar" ? (
          <TrackerCalendar
            tasks={tasks}
            range={range}
            month={month}
            onMonth={(value) => update("month", value)}
          />
        ) : view === "gantt" ? (
          <TrackerGantt
            tasks={tasks}
            range={range}
            month={month}
            onMonth={(value) => update("month", value)}
            zoom={zoom}
            onZoom={(value) => update("zoom", value)}
          />
        ) : tasks.length ? (
          <TrackerListTable
            actions={actions}
            tasks={tasks}
            listBusy={listBusy}
            showScope={!queue?.scope}
            filters={filters}
            changeSort={changeSort}
          />
        ) : (
          <Empty>
            Подходящих задач нет. Измените фильтры или создайте задачу на странице своей команды.
          </Empty>
        )}
      </QueryState>
      {page && <Pagination address={address} page={page} listBusy={listBusy} />}
    </section>
  );
}

function queryStatus(query: UseQueryResult, pending: boolean) {
  return {
    loading: pending || query.isLoading,
    error: query.error,
    keepDataOnError: !!query.data,
    retry: () => void query.refetch(),
  };
}

function useTrackerTasks({ read, searchPending, needsDefaults }: TrackerLocation) {
  const isList = read.view === "list";
  const enabled = !searchPending && !needsDefaults;
  const list = useQuery({
    ...read.list,
    enabled: enabled && isList,
    placeholderData: keepPreviousData,
  });
  const timeline = useQuery({ ...read.planning, enabled: enabled && !isList });
  if (!isList) {
    return {
      tasks: timeline.data ?? [],
      page: undefined,
      listBusy: false,
      status: queryStatus(timeline, needsDefaults),
    };
  }
  const tasks = list.data?.items ?? [];
  const listBusy = searchPending || list.isPlaceholderData;
  // Stale rows can stay visible during a page change. A previous empty result
  // cannot justify an empty state or a zero count for this new selection.
  const listLoading = listBusy && !tasks.length;
  const showPage = !listLoading && (!list.error || canRetainData(list.error));
  return {
    tasks,
    listBusy,
    page: showPage ? list.data : undefined,
    status: queryStatus(list, needsDefaults || listLoading),
  };
}

function Pagination({
  address,
  page,
  listBusy,
}: {
  address: TrackerLocation;
  page: TaskListPageResponse;
  listBusy: boolean;
}) {
  const { cursor } = address.read;
  const { pageNumber, turnPage, goBack } = address.pagination;
  return (
    <footer className={s.pagination}>
      <span aria-live="polite">
        На странице: {page.items.length}
        {page.total != null && ` · Всего: ${page.total}`}
      </span>
      {(cursor || page.next_cursor) && (
        <div>
          <button className={w.button} disabled={!cursor || listBusy} onClick={goBack}>
            Назад
          </button>
          <span>Страница {pageNumber}</span>
          <button
            className={w.button}
            disabled={!page.next_cursor || listBusy}
            onClick={() => page.next_cursor && turnPage(page.next_cursor)}
          >
            Далее
          </button>
        </div>
      )}
    </footer>
  );
}
