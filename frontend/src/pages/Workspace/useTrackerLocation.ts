import { useEffect } from "react";
import {
  useLocation,
  useNavigate,
  useSearchParams,
  type SetURLSearchParams,
} from "react-router-dom";
import type { TaskQueue } from "../../utils/api/contract";
import { useDebouncedValue } from "../../utils/hooks/useDebouncedValue";
import {
  changeTrackerFilter,
  clearTrackerFilters,
  firstTrackerPage,
  trackerDefaults,
} from "./trackerListParams";
import { trackerTaskRead } from "./trackerTaskRead";

type Read = ReturnType<typeof trackerTaskRead>;
export type TrackerLocation = ReturnType<typeof useTrackerLocation>;

function historyCursors(saved: unknown, page: number, previous: string): string[] | null {
  if (page === 1) return [];
  if (!Array.isArray(saved) || saved.length !== page - 1) return null;
  if (!saved.every((item) => typeof item === "string")) return null;
  return (saved.at(-1) ?? "") === previous ? saved : null;
}

function pagination(
  params: URLSearchParams,
  setParams: SetURLSearchParams,
  saved: unknown,
  { cursor, filters }: Read,
  inQueue: boolean,
) {
  const pageNumber = Math.max(1, Number(params.get("page")) || 1);
  // Cursors of earlier pages live in this history entry (they survive a reload); the URL
  // keeps the immediately previous cursor so an opened link can still step back once.
  const previousCursor = params.get("prev_cursor") ?? "";
  const stack = historyCursors(saved, pageNumber, previousCursor);
  function pageParams() {
    const next = new URLSearchParams(params);
    if (inQueue) next.set("unfinished", filters.unfinished);
    next.set("sort", filters.sort);
    next.set("order", filters.order);
    return next;
  }

  function turnPage(nextCursor: string) {
    const next = pageParams();
    next.set("cursor", nextCursor);
    next.set("page", String(pageNumber + 1));
    if (cursor) next.set("prev_cursor", cursor);
    else next.delete("prev_cursor");
    setParams(next, { state: stack ? { trackerCursors: [...stack, cursor] } : null });
  }

  function goBack() {
    const before = stack ? (stack.at(-1) ?? "") : previousCursor;
    const earlier = stack?.slice(0, -1) ?? null;
    const next = pageParams();
    if (!before) {
      setParams(firstTrackerPage(next), { state: null });
      return;
    }
    next.set("cursor", before);
    next.set("page", String(Math.max(2, pageNumber - 1)));
    const previous = earlier?.at(-1);
    if (previous) next.set("prev_cursor", previous);
    else next.delete("prev_cursor");
    setParams(next, { state: earlier ? { trackerCursors: earlier } : null });
  }
  return { pageNumber, turnPage, goBack };
}

function sortOrder(filters: Read["filters"], sort: string, toggle: boolean) {
  if (toggle && filters.sort === sort) return filters.order === "asc" ? "desc" : "asc";
  return sort === "updated" ? "desc" : "asc";
}

export function useTrackerLocation(queue?: TaskQueue, queueAddress?: string) {
  const inQueue = !!queue;
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const search = params.get("q") ?? "";
  const settledSearch = useDebouncedValue(search);

  // The same read a queue page starts with the queue (PF-14): one definition, one key.
  const read = trackerTaskRead(params, queueAddress ?? queue?.queue_id, settledSearch);
  const { view, filters } = read;
  const { addUnfinished, oldDefaultSeason, needsDefaults, addSort } = trackerDefaults(params, {
    inQueue,
    sectionDefaults: location.state?.sectionDefaults === true,
    view,
  });
  useEffect(() => {
    if (!needsDefaults && !addSort) return;
    const next = new URLSearchParams(params);
    if (oldDefaultSeason) next.delete("season_id");
    if (addUnfinished) next.set("unfinished", "true");
    if (addSort) {
      next.set("sort", filters.sort);
      next.set("order", filters.order);
    }
    // The bare list with only its defaults is still the section's own page: the stamp stays current (GL-36).
    const state = addUnfinished && !params.size ? { sectionDefaults: true } : location.state;
    navigate({ search: `?${next}`, hash: location.hash }, { replace: true, state });
  }, [
    needsDefaults,
    addSort,
    oldDefaultSeason,
    addUnfinished,
    filters.sort,
    filters.order,
    params,
    navigate,
    location.hash,
    location.state,
  ]);

  function update(key: string, value: string, replace = false) {
    setParams(changeTrackerFilter(params, key, value, inQueue), { replace });
  }

  function changeSort(sort: string, toggle = false) {
    const next = firstTrackerPage(params);
    next.set("sort", sort);
    next.set("order", sortOrder(filters, sort, toggle));
    setParams(next);
  }

  return {
    read,
    inQueue,
    mine: params.get("mine"),
    needsDefaults,
    oldDefaultSeason,
    searchPending: search !== settledSearch,
    update,
    changeSort,
    clear: () => setParams(clearTrackerFilters(params, inQueue)),
    pagination: pagination(params, setParams, location.state?.trackerCursors, read, inQueue),
  };
}
