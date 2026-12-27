// export const getDocRoute = (name: string) => {
//     return `/docs/${name}`;
// }

export const getDocRoute = (id: string | number = ":id") => {
  return `/docs/${id}`;
};

export const getAdminTabRoute = (tab: string | number = ":tab") => {
  return `/admin/${tab}`;
};

export const getDocEditRoute = (id: string | number = ":id") => {
  return `/docs/${id}/edit`;
};

export const getHomeRoute = () => "/";
export const getProfilePage = () => "/profile";
export const getProfileSettingsRoute = () => "/profile/settings";
export const getContactRoute = (id: number | string) => `/contacts/${encodeURIComponent(id)}`;
export const pilotPath = (review: boolean, id?: string) =>
  (review ? "/pgas/review" : "/pgas/collection") + (id ? "/" + encodeURIComponent(id) : "");
export const getPgasRoute = () => "/pgas";

export const getEventRoute = (id: string) => `/events/${encodeURIComponent(id)}`;
export const getEventCreateRoute = () => "/events/new";
export const getEventEditRoute = (id: string) => `/events/${encodeURIComponent(id)}/edit`;
export const getMeetingRoute = (kind: "event" | "subevent", id: string) =>
  `/meetings/${kind}/${encodeURIComponent(id)}`;
export const getSubeventRoute = (id: string) => `/subevents/${encodeURIComponent(id)}`;
export const getSubeventCreateRoute = (eventId: string) =>
  `/events/${encodeURIComponent(eventId)}/subevents/new`;
export const getSubeventEditRoute = (id: string) => `/subevents/${encodeURIComponent(id)}/edit`;
export type EventScopeAddress = { kind: "event" | "subevent"; id: string };
export const getEventTasksRoute = ({ kind, id }: EventScopeAddress) =>
  `/tasks?${new URLSearchParams({ scope_kind: kind, scope_id: id })}`;
type EventAddress = { event_id: string; subevent_id?: string };
export const eventTeamAnchor = "team";
export const eventSubeventsAnchor = "subevents";

export function eventRoutes(item: EventAddress) {
  const sub = item.subevent_id;
  const scope: EventScopeAddress = sub
    ? { kind: "subevent", id: sub }
    : { kind: "event", id: item.event_id };
  const overview = sub ? getSubeventRoute(scope.id) : getEventRoute(scope.id);
  return {
    scope,
    overview,
    kkr: `${overview}/kkr`,
    team: `${overview}#${eventTeamAnchor}`,
    tasks: getEventTasksRoute(scope),
    settings: sub ? getSubeventEditRoute(scope.id) : getEventEditRoute(scope.id),
  };
}

export function isEventTabAddress(item: EventAddress, address: unknown): address is string {
  if (typeof address !== "string") return false;
  const routes = eventRoutes(item);
  if (address === routes.overview || address === routes.team || address === routes.kkr) return true;
  if (routes.scope.kind === "event" && address === `${routes.overview}#${eventSubeventsAnchor}`)
    return true;
  if (!address.startsWith("/tasks?")) return false;
  const params = new URLSearchParams(address.slice("/tasks?".length).split("#")[0]);
  return (
    params.getAll("scope_kind").length === 1 &&
    params.getAll("scope_id").length === 1 &&
    params.get("scope_kind") === routes.scope.kind &&
    params.get("scope_id") === routes.scope.id
  );
}

export const isTaskKey = (value: string) => /^[A-Z][A-Z0-9]{0,31}-[1-9][0-9]{0,18}$/.test(value);
export const isTaskQueueKey = (value: string) => /^[A-Z][A-Z0-9]{0,31}$/.test(value);
export const getTaskRoute = (task: string | { task_id: string; task_key?: string | null }) => {
  const address =
    typeof task === "string"
      ? task
      : task.task_key && isTaskKey(task.task_key)
        ? task.task_key
        : task.task_id;
  return `/tasks/${encodeURIComponent(address)}`;
};
/** One variable path segment under the tracker. Fixed tracker tabs have their own routes. */
export function trackerAddress(pathname: string) {
  const match = /^\/tasks\/(?!(?:new|unresolved|queues)\/?$)([^/]+)\/?$/.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}
export const isTaskPagePath = (pathname: string) => {
  const address = trackerAddress(pathname);
  return address !== null && !isTaskQueueKey(address);
};
export const getTaskCreateRoute = ({
  queueId,
  scope,
  parentTaskId,
  relatedTaskId,
}: {
  queueId?: string;
  scope?: { kind: "block" | "subevent" | "event" | "chair"; id: string };
  parentTaskId?: string;
  relatedTaskId?: string;
} = {}) => {
  const query = new URLSearchParams();
  if (queueId) query.set("queue_id", queueId);
  if (scope) {
    query.set("scope_kind", scope.kind);
    query.set("scope_id", scope.id);
  }
  if (parentTaskId) query.set("parent_task_id", parentTaskId);
  if (relatedTaskId) query.set("related_task_id", relatedTaskId);
  return `/tasks/new${query.size ? `?${query}` : ""}`;
};
export const getBroadcastsRoute = () => "/broadcasts";
export const getBroadcastRoute = (id: string) => `/broadcasts/${encodeURIComponent(id)}`;
export const getBotConsoleRoute = () => "/bot";
export const getTaskQueuesRoute = () => "/tasks/queues";
export function getTaskQueueRoute(queue: string | { queue_id: string; key?: string | null }) {
  const key = typeof queue === "string" ? queue : queue.key;
  if (key && isTaskQueueKey(key)) return `/tasks/${key}`;
  const id = typeof queue === "string" ? queue : queue.queue_id;
  return `/tasks/queues/${encodeURIComponent(id)}`;
}
export const getBlockRoute = (id: string) => `/blocks/${encodeURIComponent(id)}`;
export const getBlockKkrRoute = (id: string) => `${getBlockRoute(id)}/kkr`;
export const getReportRoute = (id: string) => `/reports/${encodeURIComponent(id)}`;
export const getMaterialRoute = (id: string) => `/materials/${encodeURIComponent(id)}`;
export const getMaterialCreateRoute = () => "/materials/new";
export const getSeasonRoute = (id: string) => `/seasons/${encodeURIComponent(id)}`;
export const getSeasonCreateRoute = () => "/seasons/new";
export const getKkrTemplatesRoute = () => "/seasons/templates";
export function targetRoute(
  target: { kind: string; id: string } | null | undefined,
): string | null {
  if (!target || typeof target.id !== "string" || !target.id) return null;
  const builders: Record<string, (id: string) => string> = {
    event: getEventRoute,
    subevent: getSubeventRoute,
    task: getTaskRoute,
    task_queue: getTaskQueueRoute,
    block: getBlockRoute,
    report: getReportRoute,
    material: getMaterialRoute,
    season: getSeasonRoute,
    kkr_pending: (id) => `${getSeasonRoute(id)}?tab=pending`,
    pgas: getPgasRoute,
    pgas_review: (id) => pilotPath(true, id),
    pgas_pilot: (id) => pilotPath(false, id),
    // Notifications about requests and meetings open their own pages (GL-08).
    registrations: () => getAdminTabRoute("registrations"),
    block_requests: () => "/blocks/requests",
    meeting_event: (id) => getMeetingRoute("event", id),
    meeting_subevent: (id) => getMeetingRoute("subevent", id),
    broadcast: getBroadcastRoute,
  };
  return Object.hasOwn(builders, target.kind) ? builders[target.kind](target.id) : null;
}

// export const pages = [
//   { name: "guides", text: "гайды" },
//   { name: "KMB", text: "кмб" },
//   { name: "information", text: "информация" },
// ];
