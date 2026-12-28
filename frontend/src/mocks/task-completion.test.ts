// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import type { TaskPublicStatus } from "../utils/api/contract";
import { kkrApi, type AccountingBatch, type AccountingSave } from "../utils/api/kkr.api";
import { workspaceApi } from "../utils/api/workspace.api";
import { tasksApi } from "../utils/api/tasks.api";
import { installMockTransport } from "./transport";

let mock: ReturnType<typeof installMockTransport>;
afterEach(() => mock?.restore());

function setup(role: "chair" | "leader" = "chair") {
  const clock = { delay: 0, now: "2026-10-19T10:00:00Z" };
  mock = installMockTransport(role, clock);
  const task = mock.state.tasks[0];
  task.created_by = mock.state.user;
  const change = (status: TaskPublicStatus, at: string) => {
    clock.now = at;
    return tasksApi.changeStatus(task.task_id, { expected_revision: task.revision, status });
  };
  return { id: task.task_id, change };
}

function grade(batch: AccountingBatch): AccountingSave {
  return {
    expected_revision: batch.revision,
    expected_public_revision: batch.public_revision,
    criteria: batch.criteria,
    assignments: batch.assignments.map(row => ({
      assignment_id: row.assignment_id, expected_revision: row.revision, hours: 2, evaluation: 1, excluded: false,
    })),
  };
}

it("keeps a manual correction on the same Moscow day across a new completion and a second save", async () => {
  const { id, change } = setup();
  await change("completed", "2026-10-19T10:00:00Z");
  await change("in_progress", "2026-10-20T11:00:00Z");
  const completed = "2026-10-21T11:00:00Z";
  await change("completed", completed);
  await change("closed", "2026-10-22T11:00:00Z");
  const batch = await kkrApi.batch(id);
  expect(batch.completion_at).toBe(completed);
  expect(batch.capabilities).toContain("edit_assessment_completion");
  const command = grade(batch);
  const manual = "2026-10-20T21:00:00Z";
  command.assignments[0].effective_completed_at = manual;
  await expect(kkrApi.saveBatch(id, command)).rejects.toMatchObject({ status: 422, code: "completion_reason_required" });
  const saved = await kkrApi.saveBatch(id, { ...command, reason: "Фактическая дата" });
  expect(saved.assignments[0]).toMatchObject({ effective_completed_at: manual, completion_overridden: true });
  expect(saved.assignments[1]).toMatchObject({ effective_completed_at: completed, completion_overridden: false });
  await change("open", "2026-10-23T12:00:00Z");
  const late = "2026-10-29T11:00:00Z";
  await change("completed", late);
  await change("closed", "2026-10-30T12:00:00Z");
  const reopened = await kkrApi.batch(id);
  expect(reopened.completion_at).toBe(late);
  const preview = await kkrApi.previewBatch(id, grade(reopened));
  expect(preview.assignments[0].score).toBeGreaterThan(0);
  expect(preview.assignments[1].score).toBe(0);
  const resaved = await kkrApi.saveBatch(id, grade(reopened));
  expect(resaved.assignments.map(row => row.effective_completed_at)).toEqual([manual, late]);
});

it("uses direct closure and refuses completion correction without its separate permission", async () => {
  const { id, change } = setup("leader");
  const closed = "2026-10-20T11:00:00Z";
  await change("closed", closed);
  const batch = await kkrApi.batch(id);
  expect(batch.completion_at).toBe(closed);
  expect(batch.capabilities).not.toContain("edit_assessment_completion");
  const command = grade(batch);
  command.assignments[0].effective_completed_at = closed;
  await expect(kkrApi.saveBatch(id, { ...command, reason: "Фактическая дата" })).rejects.toMatchObject({ status: 403 });
  expect(await kkrApi.batch(id)).toEqual(batch);
});

it("removes completed work from upcoming deadlines and restores it when reopened", async () => {
  const { id, change } = setup("leader");
  const task = mock.state.tasks[0];
  task.assignees = [mock.state.user];
  task.deadline_at = new Date(Date.now() + 86400000).toISOString();
  const upcoming = async () => (await workspaceApi.home()).tasks.some(item => item.task_id === id);
  await change("in_progress", "2026-10-19T10:00:00Z");
  expect(await upcoming()).toBe(true);
  await change("completed", "2026-10-20T10:00:00Z");
  expect(await upcoming()).toBe(false);
  await change("in_progress", "2026-10-21T10:00:00Z");
  expect(await upcoming()).toBe(true);
});

it("keeps completed tasks unfinished but stops marking them overdue until reopened", async () => {
  const { id, change } = setup();
  const contains = async (filters: object) => (await tasksApi.list(filters)).items.some(task => task.task_id === id);
  await change("in_progress", "2026-10-26T11:00:00Z");
  expect(await contains({ overdue: true })).toBe(true);
  await change("completed", "2026-10-27T11:00:00Z");
  expect(await contains({ unfinished: true })).toBe(true);
  expect(await contains({ overdue: true })).toBe(false);
  await change("open", "2026-10-28T11:00:00Z");
  expect(await contains({ overdue: true })).toBe(true);
});
