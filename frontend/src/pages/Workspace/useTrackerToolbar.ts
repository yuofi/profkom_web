import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { EntityOption } from "../../components/Workspace/EntityPicker";
import type { ScopeRef, TaskFacets, TaskQueue } from "../../utils/api/contract";
import type { ContactSummary } from "../../utils/api/types";
import { taskQueuesApi } from "../../utils/api/taskQueues.api";
import { tasksApi } from "../../utils/api/tasks.api";
import { seasonsApi } from "../../utils/api/seasons.api";
import { directoryApi } from "../../utils/api/directory.api";
import { canRetainData } from "../../utils/api/request";
import { isWorkingSession, useSession } from "../../utils/session";
import { scopeKindNames, trackerFilterChips } from "./trackerFilterChips";
import { useTrackerCreation } from "./useTrackerCreation";
import type { TrackerLocation } from "./useTrackerLocation";

type Filters = TrackerLocation["read"]["filters"];

function assignees(people: ContactSummary[] | undefined, ownAssigneeId: string | null) {
  const assigneeOptions: EntityOption[] = [{ value: "", label: "Все исполнители" }];
  for (const person of people ?? []) {
    if (!person.in_profcom) continue;
    const value = String(person.user_id);
    const label = [person.surname, person.name, person.patronymic].filter(Boolean).join(" ");
    assigneeOptions.push({
      value,
      label,
      searchAlias: value === ownAssigneeId ? "я" : undefined,
      user: { user_id: person.user_id, display_name: label, avatar_url: person.photo_url ?? null },
    });
  }
  if (ownAssigneeId && !assigneeOptions.some((option) => option.value === ownAssigneeId)) {
    assigneeOptions.push({ value: ownAssigneeId, label: "Я", searchAlias: "я" });
  }
  return assigneeOptions;
}

function teamOptions(filters: Filters, scopes: TaskFacets["scopes"]) {
  const selectedScope = scopes.find(
    (scope) => scope.kind === filters.scope_kind && scope.id === filters.scope_id,
  );
  const filterScope: ScopeRef | null =
    Object.hasOwn(scopeKindNames, filters.scope_kind) && filters.scope_id
      ? { kind: filters.scope_kind as ScopeRef["kind"], id: filters.scope_id }
      : null;
  const scopeValue = filterScope ? JSON.stringify([filterScope.kind, filterScope.id]) : "";
  const options: EntityOption[] = [{ value: "", label: "Все команды" }];
  if (filterScope && !selectedScope) {
    const kind = filterScope.kind;
    const label = kind === "chair" ? scopeKindNames.chair : "Текущая команда";
    options.push({ value: scopeValue, label, scope: { kind, name: label } });
  }
  for (const { kind, id, title } of scopes) {
    options.push({ value: JSON.stringify([kind, id]), label: title, scope: { kind, name: title } });
  }
  return { scope: filterScope, scopeValue, title: selectedScope?.title, options };
}

// Wait for fresh options when the panel reopens. Closed chips can already use the selected names.
function pickerData<T>(open: boolean, query: { isFetching: boolean; data?: T; error: unknown }) {
  if (!open || query.isFetching || (query.error && !canRetainData(query.error))) return undefined;
  return query.data;
}

function useToolbarQueries(address: TrackerLocation, filtersOpen: boolean) {
  const {
    inQueue,
    needsDefaults,
    oldDefaultSeason,
    read: { filters },
  } = address;
  const selection = Object.fromEntries(
    Object.entries({
      queue_id: filters.queue_id,
      season_id: filters.season_id,
      scope_kind: filters.scope_kind,
      scope_id: filters.scope_id,
    }).filter(([, value]) => value !== ""),
  );
  const scopeFiltered = !inQueue && !!filters.scope_kind && !!filters.scope_id;
  const facets = useQuery({
    queryKey: ["tasks", "facets", selection],
    queryFn: ({ signal }) => tasksApi.facets(selection, signal),
    enabled: !needsDefaults && (filtersOpen || scopeFiltered),
  });
  const queues = useQuery({
    queryKey: ["tasks", "queues", "catalog"],
    queryFn: taskQueuesApi.catalog,
    enabled: !inQueue && (filtersOpen || !!filters.queue_id),
  });
  const createAccess = useQuery({
    queryKey: ["tasks", "queues", "create-access"],
    queryFn: taskQueuesApi.createAccess,
    enabled: !inQueue,
  });
  const seasons = useQuery({
    queryKey: ["seasons"],
    queryFn: seasonsApi.list,
    enabled: filtersOpen || (!!filters.season_id && !oldDefaultSeason),
  });
  const people = useQuery({
    queryKey: ["contacts"],
    queryFn: directoryApi.contacts,
    enabled: filtersOpen || !!filters.assignee_user_id,
  });
  return { facets, queues, seasons, people, createAccess };
}

function useFilterOptions(
  address: TrackerLocation,
  filtersOpen: boolean,
  queries: ReturnType<typeof useToolbarQueries>,
) {
  const { session } = useSession();
  const { filters } = address.read;
  const { facets, queues, seasons, people } = queries;
  const team = address.inQueue ? null : teamOptions(filters, facets.data?.scopes ?? []);
  const ownAssigneeId =
    session && isWorkingSession(session) && !session.service_account
      ? String(session.user_id)
      : null;
  const active = trackerFilterChips(filters, {
    inQueue: address.inQueue,
    explicitMine: address.mine !== null,
    oldDefaultSeason: address.oldDefaultSeason,
    scope: team?.scope ?? null,
    scopeTitle: team?.title,
    ownAssigneeId,
    queues,
    seasons,
    people,
  });
  return {
    team,
    ownAssigneeId,
    assigneeOptions: assignees(pickerData(filtersOpen, people), ownAssigneeId),
    seasonOptions: pickerData(filtersOpen, seasons)?.items,
    queueOptions: address.inQueue
      ? undefined
      : queues.data?.items.filter((item) => item.access === "granted"),
    active,
    canClear: active.length > 1 && !(filters.season_id && seasons.isLoading),
  };
}

// Start these queries on the page after the task read. Effects inside a child
// component would run first, giving filter labels priority over the list.
export function useTrackerToolbar(address: TrackerLocation, queue?: TaskQueue) {
  const [filtersOpen, setFiltersOpen] = useState(false);
  const queries = useToolbarQueries(address, filtersOpen);
  const options = useFilterOptions(address, filtersOpen, queries);
  const { createAccess } = queries;
  const canCreateInCatalog =
    (!createAccess.error || canRetainData(createAccess.error)) &&
    createAccess.data?.can_create_task === true;
  const { eventNavigation, createRoute, refusal } = useTrackerCreation(
    address.read.filters,
    canCreateInCatalog,
    queue,
  );
  return {
    eventNavigation,
    toolbar: { address, queue, createRoute, refusal, options, setFiltersOpen },
  };
}

export type TrackerToolbarProps = ReturnType<typeof useTrackerToolbar>["toolbar"];
