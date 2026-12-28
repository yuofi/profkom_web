// A bare list shows unfinished work across all seasons. Even an empty value can
// be an explicit selection, e.g. unfinished= after removing the default chip.
const selectionKeys = [
  "queue_id",
  "mine",
  "live_only",
  "status",
  "season_id",
  "scope_kind",
  "scope_id",
  "assignee_user_id",
  "q",
  "task_type",
  "priority",
  "favorite",
  "unfinished",
  "overdue",
  "cursor",
];

export function trackerDefaults(
  params: URLSearchParams,
  { inQueue, sectionDefaults, view }: { inQueue: boolean; sectionDefaults: boolean; view: string },
) {
  const addUnfinished = !inQueue && !selectionKeys.some((key) => params.has(key));
  // Old versions tagged the current-season filter they added to a bare tracker URL.
  const oldDefaultSeason = !inQueue && sectionDefaults && params.has("season_id");
  const addSort = view === "list" && (!params.get("sort") || !params.get("order"));
  // The sort already has a fallback in trackerTaskRead. Only filter changes delay the read.
  return {
    addUnfinished,
    oldDefaultSeason,
    addSort,
    needsDefaults: addUnfinished || oldDefaultSeason,
  };
}

export function firstTrackerPage(params: URLSearchParams) {
  const next = new URLSearchParams(params);
  next.delete("cursor");
  next.delete("page");
  next.delete("prev_cursor");
  return next;
}

export function changeTrackerFilter(
  params: URLSearchParams,
  key: string,
  value: string,
  inQueue: boolean,
) {
  const next = firstTrackerPage(params);
  if (key === "mine") {
    next.delete("watching");
    if (value === "watching") next.set("watching", "true");
    if (value) next.set("mine", value === "watching" ? "true" : value);
    else next.delete("mine");
  } else if (key === "season_id") {
    next.delete("live_only");
    next.delete("season_id");
    if (value === "__live__") next.set("live_only", "true");
    else if (value) next.set("season_id", value);
  } else if (key === "scope") {
    next.delete("scope_kind");
    next.delete("scope_id");
    if (value) {
      const [kind, id] = JSON.parse(value) as [string, string];
      next.set("scope_kind", kind);
      next.set("scope_id", id);
    }
  } else if (key === "unfinished") {
    // Removing this chip opts out of the default on both pages. Queue links use "false".
    next.set(key, value || (inQueue ? "false" : ""));
  } else if (value) next.set(key, value);
  else next.delete(key);
  if (key === "status" && (value === "closed" || value === "cancelled")) {
    next.set("unfinished", "false");
  }
  return next;
}

export function clearTrackerFilters(params: URLSearchParams, inQueue: boolean) {
  const next = new URLSearchParams();
  for (const key of ["view", "month", "zoom"]) {
    const value = params.get(key);
    if (value) next.set(key, value);
  }
  if (inQueue) next.set("unfinished", "false");
  return next;
}
