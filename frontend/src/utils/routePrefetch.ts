import { useEffect, useRef } from "react";
import { matchRoutes } from "react-router-dom";
import {
  hashKey,
  useQueryClient,
  type Query,
  type QueryClient,
  type QueryFunction,
} from "@tanstack/react-query";
import { tasksApi } from "./api/tasks.api";
import { taskQueuesApi } from "./api/taskQueues.api";
import type { Task } from "./api/contract";
import { referenceStaleTime } from "./api/invalidation";
import { isTaskKey, isTaskQueueKey } from "./routes";

const loadQueue = () => import("../pages/Workspace/TaskQueuePages");
const loadTask = () => import("../pages/Workspace/TrackerTaskDetail");

// Match the same paths and casing as App.tsx. NEW is a queue, new is the form.
// Only the dynamic address has a task or queue to read, never the fixed tabs.
const trackerRoutes = [
  { path: "tasks", load: () => import("../pages/Workspace/TrackerList") },
  {
    path: "tasks/unresolved",
    caseSensitive: true,
    load: () => import("../pages/Workspace/UnresolvedPage"),
  },
  { path: "tasks/queues", caseSensitive: true, load: loadQueue },
  { path: "tasks/queues/:id", load: loadQueue },
  {
    path: "tasks/new",
    caseSensitive: true,
    load: () => import("../pages/Workspace/TaskCreateForm"),
  },
  {
    path: "tasks/:address",
    load: (address: string) => (isTaskQueueKey(address) ? loadQueue() : loadTask()),
  },
];

const pages = (paths: string[], load: () => Promise<unknown>) =>
  paths.map((path) => ({ path, load }));

// Keep page modules lazy. The router handles trailing slashes, encoded keys and
// priority between static names (e.g. contacts/former) and dynamic segments.
const routeCode = [
  ...trackerRoutes,
  ...pages(["/", "calendar", "notifications"], () => import("../pages/Workspace/WorkspacePages")),
  ...pages(["auth"], () => import("../pages/Greeting/Greeting")),
  ...pages(
    [
      "events",
      "events/:id",
      "events/:id/kkr",
      "events/:id/edit",
      "events/:id/subevents/new",
      "subevents/:id",
      "subevents/:id/kkr",
      "subevents/:id/edit",
    ],
    () => import("../pages/Workspace/EventPages"),
  ),
  ...pages(
    ["contacts", "contacts/former", "info"],
    () => import("../pages/Workspace/DirectoryPages"),
  ),
  ...pages(["contacts/:id"], () => import("../pages/Workspace/MemberProfilePage")),
  ...pages(
    ["guides", "materials", "materials/:id"],
    () => import("../pages/Workspace/MaterialPages"),
  ),
  ...pages(
    ["guides/:id", "docs/:id", "docs/:id/edit"],
    () => import("../pages/Workspace/LegacyMaterialRedirect"),
  ),
  ...pages(["blocks", "blocks/:id"], () => import("../pages/Workspace/MembershipPages")),
  ...pages(["blocks/:id/kkr"], () => import("../pages/Workspace/BlockKkrPage")),
  ...pages(
    ["merits", "seasons/:id/merits", "seasons/:id/sources", "seasons/:id/corrections"],
    () => import("../pages/Workspace/MeritPages"),
  ),
  ...pages(
    ["seasons", "seasons/:id", "seasons/:id/summary"],
    () => import("../pages/Workspace/SeasonPages"),
  ),
  ...pages(
    ["reports", "reports/:id", "meetings/:kind/:id"],
    () => import("../pages/Workspace/ReportPages"),
  ),
  ...pages(["pgas"], () => import("../pages/Pgas/PgasPage")),
  ...pages(["admin", "admin/:tab"], () => import("../pages/Admin/AdminPage")),
  ...pages(["broadcasts", "broadcasts/:id"], () => import("../pages/Workspace/BroadcastPages")),
  ...pages(["bot"], () => import("../pages/Workspace/BotConsolePage")),
  ...pages(["support"], () => import("../pages/Workspace/SupportPage")),
  ...pages(["profile"], () => import("../pages/ProfilePage/ProfilePage")),
  ...pages(["profile/settings"], () => import("../pages/ProfilePage/ProfileSettingsPage")),
  ...pages(["profile/edit"], () => import("../pages/ProfileEditPage/ProfileEditPage")),
];

/** A failed early load is ignored: the page itself reports it when opened (PF-04). */
export function preloadRouteCode(pathname: string) {
  const match = matchRoutes(routeCode, pathname)?.[0];
  if (match) void match.route.load(match.params.address ?? "").catch(() => undefined);
}

/** Data started by a prefetch counts as current for a short while, so the page mounting
 *  right after it does not read it a second time. Afterwards the usual rules apply. */
const PREFETCH_FRESH_MS = 10_000;
const prefetched = new Map<string, number>();
export const workspaceStaleTime = (query: Query) => {
  const at = prefetched.get(query.queryHash);
  if (at !== undefined && Date.now() - at < PREFETCH_FRESH_MS) return PREFETCH_FRESH_MS;
  if (at !== undefined) prefetched.delete(query.queryHash);
  return referenceStaleTime(query);
};
/** Starts a read for a page about to mount, or for a part a page mounts later (the queue
 *  page and its task list, PF-14); that reader then joins it instead of asking again. */
export function prefetchRead(
  client: QueryClient,
  queryKey: readonly unknown[],
  queryFn: QueryFunction,
) {
  const query = client.getQueryCache().find({ queryKey, exact: true });
  if (
    query &&
    (query.state.fetchStatus !== "idle" ||
      Date.now() - query.state.dataUpdatedAt < PREFETCH_FRESH_MS)
  )
    return;
  const started = Date.now();
  void client.prefetchQuery({ queryKey, queryFn }).then(() => {
    const current = client.getQueryCache().find({ queryKey, exact: true });
    if (current?.state.status === "success" && current.state.dataUpdatedAt >= started)
      prefetched.set(current.queryHash, current.state.dataUpdatedAt);
  });
}
/** A task and its comments, the same queries the task page reads, side by side. */
export function prefetchTask(client: QueryClient, taskId: string) {
  prefetchRead(client, ["tasks", taskId], () => tasksApi.get(taskId));
  prefetchRead(client, ["tasks", taskId, "comments"], () => tasksApi.comments(taskId));
}
/** A human-facing key resolves to the same cached task used by UUID-based commands. */
export async function readTaskAddress(client: QueryClient, address: string) {
  const task = await tasksApi.get(address);
  const key = ["tasks", task.task_id];
  client.setQueryData<Task>(key, (current) =>
    current && current.revision > task.revision ? current : task,
  );
  prefetched.set(hashKey(key), Date.now());
  return task.task_id;
}
/** The first data of a route, started with its code instead of after it. Call it only
 *  inside the workspace layout, i.e. for a confirmed active session (READ_PATHS.md). */
export function prefetchRouteData(client: QueryClient, pathname: string) {
  const address = matchRoutes(trackerRoutes, pathname)?.[0].params.address;
  if (!address) return;
  if (isTaskQueueKey(address)) {
    prefetchRead(client, ["tasks", "queues", address], () => taskQueuesApi.get(address));
  } else if (!isTaskKey(address)) {
    prefetchTask(client, address);
  } else {
    const key = ["task-address", address];
    const taskId = client.getQueryData<string>(key);
    if (taskId) prefetchTask(client, taskId);
    else prefetchRead(client, key, () => readTaskAddress(client, address));
  }
}
/** Hover or focus resting on a task row: its code and the task start loading before the
 *  click; the comments start with the click itself (prefetchRouteData). Passing over rows on
 *  the way elsewhere starts nothing, nor does resting on a control of the row such as a
 *  person's chip (`ignore`): that hover is meant for the control, not for opening the task. */
export function useTaskPrefetch(ignore?: (target: EventTarget | null) => boolean) {
  const client = useQueryClient(),
    timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const cancel = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };
  useEffect(() => () => clearTimeout(timer.current), [client]);
  const start =
    (taskId: string) =>
    ({ target }: { target: EventTarget | null }) => {
      cancel();
      if (ignore?.(target)) return;
      timer.current = setTimeout(() => {
        timer.current = undefined;
        // A filter can remove this row while the list itself stays mounted.
        if (target instanceof Node && !target.isConnected) return;
        void loadTask().catch(() => undefined);
        prefetchRead(client, ["tasks", taskId], async () => {
          const task = await tasksApi.get(taskId);
          if (task.task_key && isTaskKey(task.task_key))
            client.setQueryData(["task-address", task.task_key], task.task_id);
          return task;
        });
      }, 120);
    };
  return (taskId: string) => ({
    onPointerOver: start(taskId),
    onPointerLeave: cancel,
    onFocus: start(taskId),
    onBlur: cancel,
  });
}
