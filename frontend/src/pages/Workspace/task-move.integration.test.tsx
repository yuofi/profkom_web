// @vitest-environment jsdom
import { act } from "react";
import { Route, Routes } from "react-router-dom";
import { expect, it } from "vitest";
import { liveLogin, liveParticipant } from "../../test/liveApi";
import { change, field, mountWorkspace, waitForPage } from "../../test/workspace";
import { emptyCriteria, richText } from "../../utils/api/contract";
import { eventsApi } from "../../utils/api/events.api";
import { kkrApi, type AccountingBatch } from "../../utils/api/kkr.api";
import { seasonsApi } from "../../utils/api/seasons.api";
import { taskQueuesApi } from "../../utils/api/taskQueues.api";
import { tasksApi } from "../../utils/api/tasks.api";
import { TrackerTaskPage } from "./TrackerTaskDetail";

async function openSeason(title: string) {
  // The shared HTTP fixture can already have a planned season from event history.
  const planned = (await seasonsApi.list()).items.find((item) => item.state === "planned");
  const season = planned ?? await seasonsApi.create({
    title,
    type: "autumn_winter",
    starts_at: new Date(Date.now() - 86400000).toISOString(),
    ends_at: new Date(Date.now() + 30 * 86400000).toISOString(),
  });
  const result = await seasonsApi.command(season.season_id, "open", {
    expected_revision: season.revision,
  });
  return "season" in result ? result.season : result;
}

it("moves a graded closed task to a different season and reopens its accounting over HTTP", async () => {
  const worker = await liveParticipant("task-move");
  const session = await liveLogin();
  const key = () => "MOVE" + crypto.randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase();
  const open = (await seasonsApi.list()).items.filter(
    (item) => item.state === "open" && Date.parse(item.ends_at) > Date.now() + 86400000,
  );
  const source = open[0] ?? (await openSeason("Исходный сезон переноса"));
  const destination = open[1] ?? (await openSeason("Новый сезон переноса"));
  const event = await eventsApi.create({
    season_id: destination.season_id,
    title: "Принимающая команда",
    description: richText(),
  });
  const origin = await taskQueuesApi.create({
    name: "Подготовка",
    scope: { kind: "chair", id: "chair" },
    key: key(),
    is_private: false,
  });
  const target = await taskQueuesApi.create({
    name: "Проведение",
    scope: { kind: "event", id: event.event_id },
    key: key(),
    is_private: false,
  });
  const task = await tasksApi.create({
    queue_id: origin.queue_id,
    season_id: source.season_id,
    title: "Оформить афишу",
    description: richText(),
    deadline_at: new Date(Date.now() + 86400000).toISOString(),
    assignees: [{ user_id: worker.user_id }],
  });
  await tasksApi.changeStatus(task.task_id, { expected_revision: task.revision, status: "closed" });
  const grade = (batch: AccountingBatch) =>
    kkrApi.saveBatch(task.task_id, {
      expected_public_revision: batch.public_revision,
      expected_revision: batch.revision,
      criteria: { ...emptyCriteria(), creative: true },
      assignments: batch.assignments.map((row) => ({
        assignment_id: row.assignment_id,
        expected_revision: row.revision,
        hours: 2,
        evaluation: 1,
        excluded: false,
        comment: "Проверка оформления",
      })),
    });
  const before = await grade(await kkrApi.batch(task.task_id));

  const page = await mountWorkspace(
    <Routes>
      <Route path="/tasks/:id" element={<TrackerTaskPage />} />
    </Routes>,
    { path: `/tasks/${task.task_key}`, session },
  );
  const click = async (label: string) => {
    const button = [...page.container.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === label,
    );
    expect(button).toBeDefined();
    await act(async () => button!.click());
    await waitForPage(page);
  };
  try {
    await waitForPage(page);
    expect(page.container.textContent).toContain("ККР заполнен");
    await click("Перенести задачу");
    const dialog = page.container.querySelector("dialog")!;
    await change(field(dialog, "destination_queue"), target.queue_id);
    await change(field(dialog, "reason"), "Работа относится к новому сезону");
    await click("Продолжить");
    const confirmation = dialog.querySelector('[role="alert"]')!.textContent;
    expect(confirmation).toContain(source.title);
    expect(confirmation).toContain(destination.title);
    expect(confirmation).toContain("ККР задачи сбросится");
    await click("Да, перенести");
    await waitForPage(page, () => !page.container.querySelector("dialog"));
    expect(page.container.textContent).toContain("Заполнить ККР");
  } finally {
    await page.cleanup();
  }
  const moved = await tasksApi.get(task.task_key!);
  expect(moved).toMatchObject({
    task_id: task.task_id,
    task_key: `${target.key}-1`,
    season_id: destination.season_id,
    status: "closed",
  });
  const after = await kkrApi.batch(task.task_id);
  expect(after.criteria).toEqual(emptyCriteria());
  expect(after.assignments[0]).toMatchObject({
    hours: null,
    evaluation: null,
    score: null,
    comment: null,
    effective_completed_at: null,
  });
  await expect(grade(before)).rejects.toMatchObject({ status: 409 });
  const graded = await grade(after);
  expect(graded.assignments[0].score).toBeGreaterThan(0);
});
