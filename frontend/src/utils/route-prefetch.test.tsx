// @vitest-environment jsdom
import { act, useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { mountWorkspace } from "../test/workspace";
import { tasksApi } from "./api/tasks.api";
import { taskQueuesApi } from "./api/taskQueues.api";
import { prefetchRouteData, preloadRouteCode, useTaskPrefetch } from "./routePrefetch";
import { getBlockKkrRoute, getTaskCreateRoute } from "./routes";
import type { Task, TaskQueue } from "./api/contract";

let page: Awaited<ReturnType<typeof mountWorkspace>> | undefined;
afterEach(async () => {
  await page?.cleanup();
  page = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// Paths that share a prefix do not necessarily load the same lazy page in App.tsx.
const routes = {
  "Greeting/Greeting": ["/auth/"],
  "Workspace/LegacyMaterialRedirect": ["/guides/5", "/docs/23/edit/"],
  "Workspace/MaterialPages": ["/materials/new", "/guides"],
  "Workspace/BlockKkrPage": [getBlockKkrRoute("demo"), "/blocks/demo/kkr/"],
  "Workspace/MembershipPages": ["/blocks/requests", "/blocks/kkr"],
  "Workspace/TrackerList": ["/tasks/"],
  "Workspace/TaskCreateForm": [
    "/tasks/new/",
    "/tasks/%6Eew",
    getTaskCreateRoute({ queueId: "queue-1" }),
  ],
  "Workspace/UnresolvedPage": ["/tasks/unresolved/"],
  "Workspace/TaskQueuePages": [
    "/tasks/queues/",
    "/tasks/queues/queue-1/",
    "/tasks/NEW",
    "/tasks/QUEUES/",
    "/tasks/UNRESOLVED/",
    "/tasks/%49T/",
  ],
  "Workspace/TrackerTaskDetail": ["/tasks/NEW-1/", "/tasks/New", "/TASKS/new", "/tasks/task-1/"],
  "Workspace/DirectoryPages": ["/contacts/former/", "/contacts/FORMER", "/info"],
  "Workspace/MemberProfilePage": ["/contacts/7/"],
  "Workspace/MeritPages": [
    "/merits/",
    "/seasons/s/merits/",
    "/seasons/s/sources/",
    "/seasons/s/corrections/",
  ],
  "Workspace/SeasonPages": ["/seasons/s/summary/", "/seasons/templates"],
  "Workspace/EventPages": ["/events/e/kkr/", "/subevents/s/kkr/"],
  "Workspace/WorkspacePages": ["/calendar/", "/notifications/"],
  "ProfilePage/ProfileSettingsPage": ["/profile/settings/"],
  "Pgas/PgasPage": ["/pgas/"],
};

const cases = Object.entries(routes).flatMap(([name, paths]) =>
  paths.map((path) => ({ path, name })),
);
it.each(cases)("preloads only $name for $path", async ({ path, name }) => {
  const loaded: string[] = [];
  const modules = [...Object.keys(routes), "Pgas/Pilot"];
  for (const entry of modules) {
    vi.doMock(`../pages/${entry}`, () => {
      loaded.push(entry);
      return {};
    });
  }
  try {
    preloadRouteCode(path);
    await vi.dynamicImportSettled();
    expect(loaded).toEqual([name]);
  } finally {
    for (const entry of modules) vi.doUnmock(`../pages/${entry}`);
  }
});

it("does not read tasks for fixed tabs and still prefetches uppercase queue keys", async () => {
  const get = vi.spyOn(tasksApi, "get").mockResolvedValue({ task_id: "task-1" } as Task);
  const comments = vi
    .spyOn(tasksApi, "comments")
    .mockResolvedValue({ items: [], next_cursor: null });
  const queue = vi.spyOn(taskQueuesApi, "get").mockResolvedValue({ key: "NEW" } as TaskQueue);
  page = await mountWorkspace(null);
  for (const path of [
    "/tasks/new/",
    "/tasks/%6Eew",
    getTaskCreateRoute({ queueId: "q" }),
    "/tasks/unresolved/",
    "/tasks/queues/",
  ]) {
    prefetchRouteData(page.client, path);
  }
  expect(get).not.toHaveBeenCalled();
  expect(comments).not.toHaveBeenCalled();
  expect(queue).not.toHaveBeenCalled();
  prefetchRouteData(page.client, "/tasks/NEW/");
  expect(queue).toHaveBeenCalledExactlyOnceWith("NEW");
});

function Row({ visible = true }: { visible?: boolean }) {
  const prefetch = useTaskPrefetch(
    (target) => target instanceof Element && !!target.closest("a,button"),
  );
  if (!visible) return null;
  return (
    <table>
      <tbody>
        <tr {...prefetch("task-1")}>
          <td data-cell>Задача</td>
          <td>
            <a href="/contacts/7">Иван Петров</a>
          </td>
        </tr>
      </tbody>
    </table>
  );
}
const over = (element: Element) =>
  act(async () => {
    element.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
  });
const rest = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

it.each(["unmount", "filter"])("does not read a vanished row after %s", async (action) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const get = vi.spyOn(tasksApi, "get").mockResolvedValue({ task_id: "task-1" } as Task);
  function List() {
    const [visible, setVisible] = useState(true);
    return (
      <>
        <button onClick={() => setVisible(false)}>Фильтр</button>
        <Row visible={visible} />
      </>
    );
  }
  page = await mountWorkspace(<List />);
  await over(page.container.querySelector("[data-cell]")!);
  if (action === "unmount") {
    await page.cleanup();
    page = undefined;
  } else {
    await act(async () => page!.container.querySelector("button")!.click());
    expect(page.container.querySelector("[data-cell]")).toBeNull();
  }
  await vi.advanceTimersByTimeAsync(200);
  expect(get).not.toHaveBeenCalled();
});

it("PF-04: resting on a row starts the task only; resting on a person's chip in it starts nothing", async () => {
  const get = vi
    .spyOn(tasksApi, "get")
    .mockResolvedValue({ task_id: "task-1", task_key: "IT-1" } as Task);
  const comments = vi
    .spyOn(tasksApi, "comments")
    .mockResolvedValue({ items: [], next_cursor: null });
  page = await mountWorkspace(<Row />);
  const chip = page.container.querySelector("a")!,
    cell = page.container.querySelector("[data-cell]")!;
  await over(chip);
  await rest(200);
  expect(get).not.toHaveBeenCalled();
  // From the chip back to the row: the rest there counts.
  await over(cell);
  await rest(60);
  await over(chip);
  await rest(200);
  expect(get).not.toHaveBeenCalled();
  await over(cell);
  await rest(200);
  expect(get).toHaveBeenCalledExactlyOnceWith("task-1");
  expect(comments).not.toHaveBeenCalled();
  prefetchRouteData(page.client, "/tasks/IT-1");
  await rest(0);
  expect(get).toHaveBeenCalledTimes(1);
  expect(comments).toHaveBeenCalledExactlyOnceWith("task-1");
});
