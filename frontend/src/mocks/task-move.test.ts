// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import { emptyCriteria } from "../utils/api/contract";
import { kkrApi } from "../utils/api/kkr.api";
import { tasksApi } from "../utils/api/tasks.api";
import { installMockTransport } from "./transport";

let mock: ReturnType<typeof installMockTransport>;
afterEach(() => mock?.restore());

it("clears accounting on a same-season move without changing the public status or losing the old key", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const { tasks, inputs, assessments, queues } = mock.state;
  const task = tasks[0];
  task.status = "closed";
  inputs.criteria.creative = true;
  assessments[0].evaluation = 1;
  assessments[0].effective_completed_at = task.deadline_at;
  const before = await kkrApi.batch(task.task_id);
  const original = task.task_key!;
  const queue_id = queues[1].queue_id;
  expect(await tasksApi.moveTargets(task.task_id)).toContainEqual(
    expect.objectContaining({ queue_id, requires_reason: false }),
  );
  const moved = await tasksApi.move(task.task_id, { queue_id, expected_revision: task.revision });
  expect(moved.status).toBe("closed");
  expect(moved.task_key).not.toBe(original);
  expect((await tasksApi.get(original)).task_id).toBe(task.task_id);
  const after = await kkrApi.batch(moved.task_id);
  expect(after.criteria).toEqual(emptyCriteria());
  expect(after.revision).toBeGreaterThan(before.revision);
  expect(after.assignments[0].revision).toBeGreaterThan(before.assignments[0].revision);
  expect(after.assignments[0]).toMatchObject({
    hours: null,
    evaluation: null,
    score: null,
    effective_completed_at: null,
  });
});

it("checks season permissions and a non-blank reason before changing a task's assigned season", async () => {
  mock = installMockTransport("chair", { delay: 0 });
  const { tasks, seasons, queues, session } = mock.state;
  const task = tasks[0];
  const source = queues[1];
  task.queue = source;
  task.scope = source.scope!;
  task.season_id = seasons[0].season_id;
  const target = queues[0].queue_id;
  const destination = async () =>
    (await tasksApi.moveTargets(task.task_id)).find((item) => item.queue_id === target);
  session.capabilities = session.capabilities.filter((cap) => cap !== "correct_season");
  expect(await destination()).toBeUndefined();
  session.capabilities.push("correct_season");
  expect(await destination()).toMatchObject({
    requires_reason: true,
    season_title: seasons[1].title,
  });
  const request = { queue_id: target, expected_revision: task.revision };
  await expect(tasksApi.move(task.task_id, { ...request, reason: "   " })).rejects.toMatchObject({
    status: 422,
    code: "task_move_reason_required",
  });
  expect(task.revision).toBe(request.expected_revision);
  const moved = await tasksApi.move(task.task_id, { ...request, reason: "Сменилась команда" });
  expect(moved.season_id).toBe(seasons[1].season_id);
});
