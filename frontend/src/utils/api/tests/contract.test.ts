import { afterEach, describe, expect, it } from "vitest";
import { createFixtures, mockRoles } from "../../../mocks/fixtures";
import { installMockTransport } from "../../../mocks/transport";
import { sessionApi } from "../session.api";
import { tasksApi } from "../tasks.api";
import { reportsApi } from "../reports.api";
import { seasonsApi } from "../seasons.api";
import { filesApi } from "../files.api";
import { membershipApi } from "../membership.api";
import { page, normalizeApiError, ApiError } from "../request";
import { richText, emptyCriteria } from "../contract";
import { QueryClient } from "@tanstack/react-query";
import { clearPrivateCache } from "../invalidation";
import { eventsApi } from "../events.api";
import { workspaceApi } from "../workspace.api";
import { materialsApi } from "../materials.api";
import { directoryApi } from "../directory.api";
import { contactsApi } from "../contacts.api";
import { submitTaskResult } from "../../../test/taskResults";
let mock: ReturnType<typeof installMockTransport> | undefined;
afterEach(() => {
  mock?.restore();
  mock = undefined;
});
const useMock = (
  role: Parameters<typeof installMockTransport>[0] = "organizer",
) => (mock = installMockTransport(role, { delay: 0 }));

describe("Safe contract fixtures", () => {
  it.each(mockRoles)(
    "%s never puts assessment inputs or scores in public tasks",
    (role) => {
      const fixture = createFixtures(role);
      for (const task of fixture.tasks) {
        for (const hidden of ["criteria", "assigned_at", "score", "kkr_score"])
          expect(task).not.toHaveProperty(hidden);
        for (const assignment of task.assignments)
          for (const hidden of [
            "hours",
            "evaluation",
            "effective_completed_at",
            "score",
          ])
            expect(assignment).not.toHaveProperty(hidden);
      }
      expect(fixture.profile).not.toHaveProperty("kkr_score");
    },
  );
  it("HR deputy has the approved global accounting rights without chair-only administration", () => {
    const caps = createFixtures("hr-deputy").session.capabilities;
    expect(caps).toEqual(expect.arrayContaining(["view_kkr", "view_summary", "edit_decisions", "view_all_areas"]));
    expect(caps).not.toContain("transfer_chair");
    expect(caps).not.toContain("close_season");
  });
  it("never grants chair-only actions to chair deputies", () => {
    const caps = createFixtures("chair-deputy").session.capabilities;
    expect(caps).toContain("view_summary");
    expect(caps).not.toContain("transfer_chair");
    expect(caps).not.toContain("close_season");
  });
});
describe("API commands through mock transport", () => {
  it("keeps newly-created public tasks free of hidden inputs and permits a manager to perform own work", async () => {
    useMock("leader");
    const task = await tasksApi.create({
      season_id: "season-1",
      scope: { kind: "subevent", id: "subevent-1" },
      title: "Своя задача",
      description: richText("Описание"),
      deadline_at: "2026-10-25T12:00:00Z",
      criteria: emptyCriteria(),
      assignees: [{ user_id: 102, hours: 4 }],
    });
    expect(task).not.toHaveProperty("criteria");
    expect(task.assignees?.map(user => user.user_id)).toEqual([102]);
    for (const user of task.assignees ?? []) for (const field of ["hours", "evaluation", "effective_completed_at", "score", "kkr_score"]) expect(user).not.toHaveProperty(field);
    const own = task.assignments[0];
    const submitted = await tasksApi.command(own.assignment_id, "submit", {
      expected_revision: own.revision,
      text: richText("Сделано"),
    });
    expect(submitted.capabilities).toContain("review_assignment");
    // SE-12: the author closes the task before its KKR is filled.
    await tasksApi.changeStatus(task.task_id, { expected_revision: (await tasksApi.get(task.task_id)).revision, status: "closed" });
    const ownInputs = await tasksApi.assessment(own.assignment_id);
    await tasksApi.command(own.assignment_id, "accept", {
      expected_revision: ownInputs.workflow_revision!,
      evaluation: 1,
    });
    expect((await tasksApi.assessment(own.assignment_id)).hours).toBe(4);
  });
  it("counts a description mark after emoji in UTF-16 code units, as the server does", async () => {
    useMock("chair");
    const task = await tasksApi.get("task-1");
    const body = "- [ ] A " + "😀".repeat(11) + "\n- [ ] Бета\n- [ ] Гамма\n";
    const edited = await tasksApi.update(task.task_id, { expected_revision: task.revision, description: richText(body) });
    for (const offset of [9, 23, 35])
      await expect(tasksApi.descriptionChecklist(task.task_id, { expected_revision: edited.revision, offset, checked: true })).rejects.toMatchObject({ status: 403 });
    const marked = await tasksApi.descriptionChecklist(task.task_id, { expected_revision: edited.revision, offset: 34, checked: true });
    expect(marked.description.body).toBe(body.replace("- [ ] Бета", "- [x] Бета"));
  });
  it("lets the HR master read every task as well as the KKR (АВ-3)", async () => {
    useMock("hr");
    expect((await tasksApi.list({ mine: false })).items.map((x) => x.task_id)).toContain("task-1");
    expect((await tasksApi.get("task-1")).task_id).toBe("task-1");
    expect(
      (await seasonsApi.assessments({ season_id: "season-1" })).items.length,
    ).toBeGreaterThan(0);
  });
  it("loads all cursor pages and rejects a repeated cursor instead of losing work", async () => {
    const fixture = useMock();
    fixture.adapter.resetHandlers();
    fixture.adapter
      .onGet("/tasks")
      .reply((config) =>
        config.params?.cursor === "next"
          ? [200, { items: [{ task_id: "second" }], next_cursor: null }]
          : [200, { items: [{ task_id: "first" }], next_cursor: "next" }],
      );
    expect((await tasksApi.list()).items.map((t) => t.task_id)).toEqual([
      "first",
      "second",
    ]);
    fixture.adapter.resetHandlers();
    fixture.adapter
      .onGet("/tasks")
      .reply(200, { items: [], next_cursor: "loop" });
    await expect(tasksApi.list()).rejects.toMatchObject({
      code: "pagination_error",
    });
  });
  it("provides six local avatar choices and a default, and persists the own choice", async () => {
    useMock();
    const avatars = await directoryApi.avatars();
    expect(avatars.items.length).toBeGreaterThanOrEqual(7);
    expect(
      avatars.items.every((a) => a.image_url.startsWith("/avatars/")),
    ).toBe(true);
    await directoryApi.avatar({ preset_id: "leaf" });
    expect(
      (await directoryApi.contacts()).find((p) => p.user_id === 101)?.photo_url,
    ).toBe("/avatars/leaf.svg");
  });
  it("keeps former-contact editing distinct from active profiles and account restoration", async () => {
    useMock();
    const former = (await directoryApi.former()).items[0];
    await expect(
      directoryApi.saveFormer(former, former.contact_id),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      contactsApi.update(105, { name: "Чужой профиль" }),
    ).rejects.toMatchObject({ response: { status: 403 } });
    await expect(directoryApi.restore(110)).rejects.toMatchObject({
      status: 403,
    });
  });
  it("protects the current chair and restores without reassigning a master", async () => {
    useMock("chair");
    await expect(directoryApi.archive(104, "Тест")).rejects.toMatchObject({
      code: "chair_transfer_required",
    });
    await directoryApi.restore(110);
    expect((await directoryApi.archived()).items).toEqual([]);
  });
  it("round trips custom Markdown unchanged while keeping the old material publication", async () => {
    useMock("leader");
    const material = await materialsApi.get("material-1");
    const source =
      "**Жирный** и *курсив*\n\n- [Ссылка](https://example.com)\n\n```gallery\n/avatars/sun.svg | Подпись\n```\n\n```chip\nИмя: Анна\n```\n";
    const draft = await materialsApi.update(material.material_id, {
      expected_revision: material.revision,
      content: richText(source),
    });
    expect(draft.published_content).toEqual(material.published_content);
    expect(draft.draft_content?.body).toBe(source);
    await materialsApi.publish(material.material_id, {
      expected_revision: draft.revision,
    });
    expect(
      (await materialsApi.get(material.material_id)).published_content?.body,
    ).toBe(source);
  });
  it("denies an unassigned material editor and removes stale draft fields after revocation", async () => {
    const fixture = useMock("editor");
    await expect(
      materialsApi.update("material-1", {
        expected_revision: 1,
        content: richText("Чужой гайд"),
      }),
    ).rejects.toMatchObject({ status: 403 });
    fixture.state.materials[0].draft_content = richText("Закрытый черновик");
    expect(await materialsApi.get("material-1")).not.toHaveProperty(
      "draft_content",
    );
  });
  it("requires separate HR and master decisions and resets the stage deadline", async () => {
    const fixture = useMock("hr");
    const request = await membershipApi.join("block-info");
    const approvedHr = await membershipApi.requestCommand(
      request.request_id,
      "hr-approve",
      { expected_revision: request.revision },
    );
    expect(approvedHr.state).toBe("pending_block");
    expect(approvedHr.substitute_available_at).toBe("2026-10-21T12:00:00.000Z");
    expect(
      fixture.state.blocks[0].members.some((m) => m.user.user_id === 103),
    ).toBe(false);
    await expect(
      membershipApi.requestCommand(request.request_id, "block-approve", {
        expected_revision: approvedHr.revision,
      }),
    ).rejects.toMatchObject({ status: 403 });
  });
  it("uses one HR decision for the HR block and never creates membership twice", async () => {
    useMock("hr");
    const request = await membershipApi.join("block-hr");
    const approved = await membershipApi.requestCommand(
      request.request_id,
      "hr-approve",
      { expected_revision: request.revision },
    );
    expect(approved.state).toBe("approved");
    expect(approved.substitute_available_at).toBeNull();
    await expect(
      membershipApi.requestCommand(request.request_id, "hr-approve", {
        expected_revision: approved.revision,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await membershipApi.block("block-hr")).members).toHaveLength(1);
  });
  it.each([
    ["2026-10-17T11:59:59Z", false],
    ["2026-10-17T12:00:00Z", true],
  ] as const)(
    "uses the server capability at the 72-hour boundary %s",
    async (now, allowed) => {
      mock = installMockTransport("chair", { delay: 0, now });
      if (allowed)
        expect(
          (
            await membershipApi.requestCommand("request-1", "block-approve", {
              expected_revision: 1,
            })
          ).state,
        ).toBe("approved");
      else
        await expect(
          membershipApi.requestCommand("request-1", "block-approve", {
            expected_revision: 1,
          }),
        ).rejects.toMatchObject({ status: 403 });
    },
  );
  it("keeps one registration account and does not spend attempts on conflicts", async () => {
    const fixture = useMock("rejected");
    fixture.state.registration.fields.no_patronymic = true;
    const application = await membershipApi.registration();
    // Stage 2: an application without a working VK link is not sent again, nor spent.
    await expect(membershipApi.resubmit({ expected_revision: application.revision }))
      .rejects.toMatchObject({ status: 409, code: "bot_link_required" });
    expect((await membershipApi.registration()).attempts_used).toBe(1);
    fixture.bot.state = "ok";fixture.syncBot();
    const resubmitted = await membershipApi.resubmit({
      expected_revision: application.revision,
    });
    expect(resubmitted.user_id).toBe(application.user_id);
    await expect(
      membershipApi.resubmit({ expected_revision: application.revision }),
    ).rejects.toMatchObject({ status: 409 });
    expect((await membershipApi.registration()).attempts_used).toBe(2);
    fixture.state.registration.status = "rejected";
    fixture.state.registration.attempts_used = 5;
    await expect(
      membershipApi.resubmit({ expected_revision: resubmitted.revision }),
    ).rejects.toMatchObject({ code: "registration_attempt_limit" });
  });
  it("changes global category without changing the block newcomer flag", async () => {
    useMock("hr");
    const before = await membershipApi.category(101);
    await membershipApi.updateCategory(101, {
      expected_revision: before.revision,
      category: "activist",
      reason: "Решение HR",
    });
    expect((await membershipApi.category(101)).category).toBe("activist");
    expect(
      (await membershipApi.block("block-info")).members[0].block_category,
    ).toBe("junior");
  });
  it("marks notifications without changing their safe target and refreshes the dashboard count", async () => {
    useMock();
    const initial = (await workspaceApi.notifications()).items[0];
    await workspaceApi.read(initial.id);
    expect((await workspaceApi.dashboard()).unread_notification_count).toBe(0);
    expect((await workspaceApi.notifications()).items[0].target).toEqual(
      initial.target,
    );
  });
  it("opens the next season without hiding or changing the previous open work", async () => {
    useMock("chair");
    await seasonsApi.command("season-next", "open", { expected_revision: 1 });
    const seasons = (await seasonsApi.list()).items;
    expect(seasons.find((s) => s.season_id === "season-1")).toMatchObject({
      state: "open",
      is_current: false,
    });
    expect((await tasksApi.list({ mine: false })).items[0].season_id).toBe(
      "season-1",
    );
    expect(seasons.filter((s) => s.is_current)).toHaveLength(1);
  });
  it("moves all event-owned records with the explicit season correction", async () => {
    useMock("chair");
    await seasonsApi.correctSeason({
      object_kind: "event",
      object_id: "event-1",
      expected_revision: 1,
      target_season_id: "season-next",
      reason: "Ошибочный сезон",
    });
    expect((await tasksApi.get("task-1")).season_id).toBe("season-next");
    expect((await reportsApi.get("report-1")).season_id).toBe("season-next");
  });
  it("saves several decisions without archiving an account or altering another season", async () => {
    const fixture = useMock("hr");
    const before = (await seasonsApi.summary("season-1")).version;
    const result = await seasonsApi.decisions("season-1", 101, {
      expected_version: before,
      decisions: ["kick", "nice"],
      reason: "Решение",
    });
    expect(result.rows[0].decisions).toEqual(["kick", "nice"]);
    expect(fixture.state.session.account_state).toBe("active");
    expect(
      (await seasonsApi.summary("season-previous")).rows[0].decisions,
    ).not.toEqual(["kick", "nice"]);
  });
  it("answers an open-season mark by the participant's own marks, not the summary version (PB-16)", async () => {
    useMock("chair");
    const seen = await seasonsApi.summary("season-1");
    const [first, second] = seen.rows;
    const mark = (row: typeof first, data: Parameters<typeof seasonsApi.decisions>[2]) =>
      seasonsApi.decisions("season-1", row.user.user_id!, data);
    await mark(second, { expected_version: seen.version, expected_decisions: second.decisions, decisions: ["nice"] });
    const saved = await mark(first, { expected_version: seen.version, expected_decisions: [...first.decisions].reverse(), decisions: ["kick"] });
    expect(saved.rows.find((row) => row.participant_id === first.participant_id)?.decisions).toEqual(["kick"]);
    await expect(mark(first, { expected_version: saved.version, expected_decisions: first.decisions, decisions: ["nice"] }))
      .rejects.toMatchObject({ status: 409, code: "revision_conflict" });
    await expect(mark(first, { expected_version: seen.version, decisions: ["nice"] }))
      .rejects.toMatchObject({ status: 409, code: "revision_conflict" });
  });
  it("reads a planned season's summary without marks (SE-21)", async () => {
    useMock("chair");
    const planned = await seasonsApi.summary("season-next");
    expect(planned.capabilities).not.toContain("edit_decisions");
    await expect(seasonsApi.decisions("season-next", planned.rows[0].user.user_id!, { expected_version: planned.version, expected_decisions: planned.rows[0].decisions, decisions: ["nice"] }))
      .rejects.toMatchObject({ status: 403 });
    expect((await seasonsApi.summary("season-next")).version).toBe(planned.version);
  });
  it("retains old assignment history and records an independent replacement", async () => {
    useMock("leader");
    const result = await tasksApi.reassign("assignment-2", {
      expected_revision: 1,
      new_assignee_user_id: 101,
      hours: 4,
      previous_outcome: "not_completed",
      evaluation: -1,
      reason: "Исполнитель вышел",
    });
    expect(result.previous_assignment.status).toBe("not_completed");
    expect(result.assignment.assignment_id).not.toBe("assignment-2");
    expect(
      (await tasksApi.assessment(result.assignment.assignment_id)).hours,
    ).toBe(4);
    expect((await tasksApi.get("task-1")).assignments).toHaveLength(3);
    expect((await tasksApi.assessment("assignment-2")).evaluation).toBe(-1);
  });
  it("applies bulk hours atomically and rejects a stale item", async () => {
    useMock("leader");
    await expect(
      tasksApi.bulkHours(
        [
          { assignment_id: "assignment-1", expected_revision: 1 },
          { assignment_id: "assignment-2", expected_revision: 0 },
        ],
        9,
        "Правка",
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect((await tasksApi.assessment("assignment-1")).hours).toBe(2);
    await tasksApi.bulkHours(
      [
        { assignment_id: "assignment-1", expected_revision: 1 },
        { assignment_id: "assignment-2", expected_revision: 1 },
      ],
      9,
      "Правка",
    );
    expect((await tasksApi.assessment("assignment-2")).hours).toBe(9);
  });
  it("reviews a submission using its server submission time and retains revision history", async () => {
    const fixture = useMock("leader");
    const task = fixture.state.tasks[0];
    const a = task.assignments[0];
    task.status = "completed";
    task.assignments.forEach(assignment => { assignment.status = "submitted"; });
    a.submissions.push({
      submission_id: "s1",
      submitted_at: "2026-10-17T09:00:00Z",
      text: richText("Результат"),
      links: [],
      files: [],
    });
    task.submissions = [{ ...a.submissions[0], submitted_by: a.assignee }];
    const initialInputs = await tasksApi.assessment(a.assignment_id);
    const reviewed = await tasksApi.command(
      a.assignment_id,
      "request-revision",
      { expected_revision: initialInputs.workflow_revision!, review_note: "Уточнить" },
    );
    expect(reviewed.submissions).toHaveLength(1);
    task.status = "completed";
    task.assignments.forEach(assignment => { assignment.status = "submitted"; });
    const revisedInputs = await tasksApi.assessment(a.assignment_id);
    expect(revisedInputs.workflow_status).toBe("needs_revision");
    // A return for revision works on an open task; the acceptance waits until the author closes it (SE-12).
    await expect(tasksApi.command(a.assignment_id, "accept", { expected_revision: revisedInputs.workflow_revision!, evaluation: 1.5 })).rejects.toMatchObject({ status: 409, code: "task_not_closed" });
    task.status = "closed";
    await tasksApi.command(a.assignment_id, "accept", {
      expected_revision: revisedInputs.workflow_revision!,
      evaluation: 1.5,
    });
    expect(
      (await tasksApi.assessment(a.assignment_id)).effective_completed_at,
    ).toBe("2026-10-17T09:00:00Z");
    await expect(
      tasksApi.command(a.assignment_id, "cancel", {
        expected_revision: revisedInputs.workflow_revision!,
        reason: "Повтор",
      }),
    ).rejects.toMatchObject({ status: 409 });
  });
  it("refuses an assignment command with a field of another command, as the server does (A-TSK-1)", async () => {
    const fixture = useMock("leader");
    const task = fixture.state.tasks[0];
    const a = task.assignments[0];
    await submitTaskResult(task.task_id, { expected_revision: task.revision, text: richText("Фактическая сдача"), links: [], file_ids: [] });
    const publicRevision = task.revision;
    const initial = await tasksApi.assessment(a.assignment_id);
    const body = { expected_revision: initial.workflow_revision!, evaluation: 1, reason: "Лишнее поле" } as never;
    await expect(tasksApi.command(a.assignment_id, "accept", body)).rejects.toMatchObject({ status: 422 });
    expect(a.status).toBe("submitted");
    expect(task.status).toBe("completed");expect(task.revision).toBe(publicRevision);
    // Revision may be requested again after acceptance (database.request_revision_assignment).
    expect(await tasksApi.assessment(a.assignment_id)).toMatchObject({ revision: initial.revision, workflow_revision: initial.workflow_revision, evaluation: initial.evaluation });
    // The acceptance itself waits until the author closes the task (SE-12); the private
    // decisions below still leave the public status as it is.
    task.status = "closed";
    await tasksApi.command(a.assignment_id, "accept", { expected_revision: initial.workflow_revision!, evaluation: 1 });
    const acceptedInputs = await tasksApi.assessment(a.assignment_id);
    await tasksApi.command(a.assignment_id, "request-revision", { expected_revision: acceptedInputs.workflow_revision!, review_note: "Вернуть" });
    expect((await tasksApi.assessment(a.assignment_id)).workflow_status).toBe("needs_revision");
    expect((await tasksApi.get(task.task_id)).status).toBe("closed");
  });
  it("fills a task's KKR only after its author closed it, unless its season is closed, as the server does (SE-12)", async () => {
    const fixture = useMock("leader");
    const task = fixture.state.tasks[0], a = task.assignments[0];
    task.status = "completed";
    task.submissions = [{ submission_id: "s1", submitted_at: "2026-10-17T09:00:00Z", submitted_by: a.assignee, text: richText("Результат"), links: [], files: [] }];
    const inputs = await tasksApi.assessment(a.assignment_id), refused = { status: 409, code: "task_not_closed" };
    // Hours, an evaluation, an acceptance and «не выполнено» wait for the closure; the closure is
    // checked before the revision, and a foreign field is still the schema's 422.
    await expect(tasksApi.updateAssessment(a.assignment_id, { expected_revision: inputs.revision, hours: 5, reason: "Часы" })).rejects.toMatchObject(refused);
    await expect(tasksApi.updateAssessment(a.assignment_id, { expected_revision: inputs.revision + 7, evaluation: 1, reason: "Оценка" })).rejects.toMatchObject(refused);
    await expect(tasksApi.command(a.assignment_id, "accept", { expected_revision: inputs.workflow_revision!, evaluation: 1 })).rejects.toMatchObject(refused);
    await expect(tasksApi.command(a.assignment_id, "not-complete", { expected_revision: inputs.workflow_revision!, evaluation: 0, reason: "Не сделано" })).rejects.toMatchObject(refused);
    await expect(tasksApi.command(a.assignment_id, "accept", { expected_revision: inputs.workflow_revision!, evaluation: 1, reason: "Лишнее" } as never)).rejects.toMatchObject({ status: 422 });
    expect(await tasksApi.assessment(a.assignment_id)).toMatchObject({ revision: inputs.revision, hours: inputs.hours, evaluation: inputs.evaluation });
    // A return for revision and an exclusion are not KKR assessment: an open task allows them.
    await tasksApi.command(a.assignment_id, "request-revision", { expected_revision: inputs.workflow_revision!, review_note: "Уточнить" });
    const returned = await tasksApi.assessment(a.assignment_id);expect(returned.workflow_status).toBe("needs_revision");
    await tasksApi.command(a.assignment_id, "cancel", { expected_revision: returned.workflow_revision!, reason: "Исключить" });
    expect((await tasksApi.assessment(a.assignment_id)).workflow_status).toBe("cancelled");
    // A reader without the right keeps the refusal of the right, not the closure.
    mock!.restore();const reader = useMock("organizer"), readerTask = reader.state.tasks[0];readerTask.status = "completed";
    await expect(tasksApi.command(readerTask.assignments[1].assignment_id, "accept", { expected_revision: 1, evaluation: 1 })).rejects.toMatchObject({ status: 403 });
    await expect(tasksApi.updateAssessment(readerTask.assignments[1].assignment_id, { expected_revision: 1, hours: 5, reason: "Часы" })).rejects.toMatchObject({ status: 403 });
    // A closed season's correction is not refused, nor is the KKR of a closed task.
    mock!.restore();const corrector = useMock("leader"), open = corrector.state.tasks[0];open.status = "completed";
    corrector.state.seasons.find(season => season.season_id === open.season_id)!.state = "closed";
    const before = await tasksApi.assessment(open.assignments[0].assignment_id);
    expect(await tasksApi.updateAssessment(open.assignments[0].assignment_id, { expected_revision: before.revision, hours: 5, reason: "Исправление" })).toMatchObject({ hours: 5 });
    corrector.state.seasons.find(season => season.season_id === open.season_id)!.state = "open";open.status = "closed";
    const closed = await tasksApi.assessment(open.assignments[1].assignment_id);
    expect(await tasksApi.updateAssessment(open.assignments[1].assignment_id, { expected_revision: closed.revision, hours: 6, reason: "Часы" })).toMatchObject({ hours: 6 });
  });
  it("refuses a merit correction with fields fixed at creation, as the server does (A-KKR-1)", async () => {
    useMock("chair");
    const recipients = [{ user_id: 1, hours: 2, evaluation: 1 as const, completed_at: "2026-10-01T10:00:00Z" }];
    const created = await seasonsApi.createMerit({ season_id: "season-1", source_kind: "chair_merit", title: "Заслуга",
      description: richText("Сделано"), assigned_at: "2026-10-01T09:00:00Z", deadline_at: "2026-10-01T09:00:00Z",
      criteria: emptyCriteria(), recipients, reason: "Постфактум" });
    const body = { expected_revision: created.revision, reason: "Исправление", season_id: created.season_id } as never;
    await expect(seasonsApi.updateMerit(created.merit_id, body)).rejects.toMatchObject({ status: 422 });
    const fixed = await seasonsApi.updateMerit(created.merit_id, { expected_revision: created.revision, reason: "Исправление",
      recipients: [{ ...recipients[0], hours: 3 }] });
    expect(fixed).toMatchObject({ revision: 2, recipients: [{ hours: 3 }] });
  });
  it("validates all saved merit dates before a season edit, transfer or closed correction", async () => {
    const { state } = useMock("chair");
    const season = state.seasons.find(s => s.season_id === "season-1")!;
    const late = "2026-11-02T00:00:00Z";
    const merit = await seasonsApi.createMerit({
      season_id: season.season_id, source_kind: "chair_merit", title: "Заслуга",
      description: richText("Сделано"), assigned_at: season.starts_at, deadline_at: "2026-10-10T00:00:00Z",
      criteria: emptyCriteria(), recipients: [{ user_id: 101, hours: 2, evaluation: 1, completed_at: late }],
    });
    const reason = "Уточнение дат";
    await expect(seasonsApi.update(season.season_id, {
      expected_revision: season.revision, reason, starts_at: merit.deadline_at,
    })).rejects.toMatchObject({ status: 422, code: "merit_season_dates" });
    await expect(seasonsApi.correctSeason({
      object_kind: "merit", object_id: merit.merit_id, expected_revision: merit.revision, reason,
      target_season_id: "season-previous",
    })).rejects.toMatchObject({ status: 422, code: "merit_season_dates" });
    season.state = "closed";
    const before = await seasonsApi.summary(season.season_id);
    await expect(seasonsApi.correctSummary(season.season_id, {
      expected_version: before.version, reason,
      changes: [{ kind: "merit", id: merit.merit_id, expected_revision: merit.revision,
        values: { recipients: [{ ...merit.recipients[0], completed_at: "2026-09-30T23:59:59Z" }] } }],
    })).rejects.toMatchObject({ status: 422, code: "merit_completion_out_of_range" });
    expect(await seasonsApi.merit(merit.merit_id)).toEqual(merit);
    expect((await seasonsApi.summary(season.season_id)).version).toBe(before.version);
  });
  it("copies annual structure with empty assignments and no historical work", async () => {
    useMock("chair");
    const copied = await eventsApi.copy("event-1", {
      season_id: "season-next",
      title: "Новый экземпляр",
    });
    expect(copied.event.event_id).not.toBe("event-1");
    expect(copied.event.leaders).toEqual([]);
    expect(copied.subevents[0].organizer_user_ids).toEqual([]);
    expect(copied.subevents[0].leaders).toEqual([]);
    expect(copied.event.report_series_id).toBe("series-event-1");
  });
  it("preserves a shared deputy at another principal when one leader is removed", async () => {
    useMock("chair");
    let event = await eventsApi.get("event-1");
    event = (await eventsApi.leaders("events", event.event_id, [101, 102], {
      expected_revision: event.revision,
    })) as typeof event;
    await eventsApi.deputies(event.leaders[0].role_assignment_id, [105], {
      expected_revision: event.leaders[0].revision,
    });
    await eventsApi.deputies(event.leaders[1].role_assignment_id, [105], {
      expected_revision: event.leaders[1].revision,
    });
    event = await eventsApi.get("event-1");
    await eventsApi.leaders("events", event.event_id, [102], {
      expected_revision: event.revision,
    });
    expect((await eventsApi.get("event-1")).leaders[0].deputy_user_ids).toEqual(
      [105],
    );
  });
  it("updates chair deputies and revokes global actions after a chair transfer", async () => {
    useMock("chair");
    const initial = await sessionApi.leadership();
    const deputies = await sessionApi.deputies([101, 102], {
      expected_revision: initial.revision,
    });
    expect((await sessionApi.leadership()).deputies).toHaveLength(2);
    await sessionApi.transfer(102, { expected_revision: deputies.revision });
    expect((await sessionApi.leadership()).deputies).toEqual([]);
    expect((await sessionApi.get()).capabilities).not.toContain(
      "transfer_chair",
    );
    await expect(
      sessionApi.deputies([101], { expected_revision: deputies.revision }),
    ).rejects.toMatchObject({ status: 403 });
  });
  it("keeps empty and unavailable scenarios explicit without a real-network fallback", async () => {
    mock = installMockTransport("organizer", { delay: 0, scenario: "empty" });
    expect((await tasksApi.list()).items).toEqual([]);
    mock.restore();
    mock = installMockTransport("organizer", { delay: 0, scenario: "error" });
    await expect(tasksApi.list()).rejects.toMatchObject({
      status: 503,
      code: "unavailable",
    });
  });
  it("loads explicit session and cursor list shapes", async () => {
    useMock();
    expect((await sessionApi.get()).account_state).toBe("active");
    const result = await tasksApi.list({ mine: true });
    expect(result.items).toHaveLength(1);
    expect(result.next_cursor).toBeNull();
  });
  it("does not silently adapt a backend array into the new list contract", async () => {
    useMock();
    mock!.adapter.resetHandlers();
    mock!.adapter.onGet("/wrong-shape").reply(200, []);
    await expect(page("/wrong-shape")).rejects.toMatchObject({
      code: "contract_mismatch",
    });
  });
  it("preserves submissions across help, submit and concurrent repeat", async () => {
    useMock();
    const started = await tasksApi.command("assignment-1", "start", {
      expected_revision: 1,
    });
    const help = await tasksApi.command("assignment-1", "request-help", {
      expected_revision: started.revision,
      message: richText("Нужна помощь"),
    });
    expect(help.status).toBe("in_progress");
    const submitted = await tasksApi.command("assignment-1", "submit", {
      expected_revision: help.revision,
      text: richText("Готово"),
      links: [],
      file_ids: [],
    });
    expect(submitted.submissions[0].submitted_at).toBe("2026-10-18T12:00:00Z");
    await expect(
      tasksApi.command("assignment-1", "submit", {
        expected_revision: help.revision,
        text: richText("Повтор"),
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(
      (await tasksApi.get("task-1")).assignments[0].submissions,
    ).toHaveLength(1);
  });
  it("denies hidden inputs and calculated summaries to an organizer", async () => {
    useMock();
    await expect(tasksApi.inputs("task-1")).rejects.toMatchObject({
      status: 403,
    });
    await expect(seasonsApi.summary("season-1")).rejects.toMatchObject({
      status: 403,
    });
  });
  it("keeps published report content while saving a draft", async () => {
    useMock("leader");
    const before = await reportsApi.get("report-1");
    const draft = await reportsApi.update(before.report_id, {
      expected_revision: before.revision,
      content: richText("Новая версия"),
    });
    expect(draft.content).toEqual(before.content);
    expect(draft.draft_content?.body).toBe("Новая версия");
    const published = await reportsApi.publish(draft.report_id, {
      expected_revision: draft.revision,
    });
    expect(published.content.body).toBe("Новая версия");
    expect(published.published_version).toBe(2);
    const history = await reportsApi.versions(published.report_id);
    expect(history.items).toHaveLength(2);
    expect(history.items[0].content).toEqual(before.content);
  });
  it("removes draft access after a report role is revoked, including history reads", async () => {
    const fixture = useMock("leader");
    const report = fixture.state.reports[0];
    report.capabilities = ["view_report_versions"];
    expect(await reportsApi.get(report.report_id)).not.toHaveProperty(
      "draft_content",
    );
    expect(
      (await reportsApi.history(report.report_series_id, 2026)).items[0],
    ).not.toHaveProperty("draft_content");
    await expect(
      reportsApi.update(report.report_id, {
        expected_revision: report.revision,
        content: richText("Старый автор"),
      }),
    ).rejects.toMatchObject({ status: 403 });
  });
  it("keeps main meetings hidden from an organizer while showing the team meeting", async () => {
    useMock();
    await expect(eventsApi.meeting("events", "event-1")).rejects.toMatchObject({
      status: 404,
      code: "not_found",
    });
    expect(
      (await eventsApi.meeting("subevents", "subevent-1"))?.meeting_id,
    ).toBe("meeting-1");
  });
  it("returns structured blockers without closing the season", async () => {
    useMock("chair");
    const season = (await seasonsApi.list()).items.find(
      (s) => s.season_id === "season-1",
    )!;
    const result = await seasonsApi.command(season.season_id, "begin-summary", {
      expected_revision: season.revision,
    });
    if (!("revision" in result)) throw Error("Unexpected fixture");
    try {
      await seasonsApi.command(season.season_id, "close", {
        expected_revision: result.revision,
      });
      throw Error("Expected blocker");
    } catch (error) {
      expect(error).toBeInstanceOf(ApiError);
      expect((error as ApiError).blockers).toContainEqual(expect.objectContaining({ kind: "missing_final_report" }));
    }
  });
  it("requires binary upload before complete and returns a FileRef", async () => {
    useMock();
    const intent = await filesApi.intent({
      owner_kind: "assignment",
      owner_id: "assignment-1",
      purpose: "result",
      name: "result.txt",
      mime_type: "text/plain",
      size_bytes: 4,
    });
    await expect(filesApi.complete(intent.file_id)).rejects.toMatchObject({
      status: 409,
    });
    const file = await filesApi.upload(
      new File(["test"], "result.txt", { type: "text/plain" }),
      { owner_kind: "assignment", owner_id: "assignment-1", purpose: "result" },
    );
    expect(file.name).toBe("result.txt");
    expect(file.size_bytes).toBe(4);
    expect(file).not.toHaveProperty("download_url");
  });
  it("rejects working requests for pending accounts", async () => {
    useMock("pending");
    expect((await sessionApi.get()).account_state).toBe("pending");
    await expect(tasksApi.list()).rejects.toMatchObject({ status: 403 });
    expect((await membershipApi.registration()).status).toBe("pending");
  });
});
it("preserves structured and legacy error messages", () => {
  const error = new ApiError("Изменено", 409, "revision_conflict");
  expect(normalizeApiError(error)).toBe(error);
  expect(normalizeApiError(new Error("Сбой")).message).toBe("Сбой");
});
it("removes cached private objects when access changes", async () => {
  const client = new QueryClient();
  client.setQueryData(["session"], { user_id: 101 });
  client.setQueryData(["tasks", "task-private"], { title: "Закрытые данные" });
  await clearPrivateCache(client);
  expect(client.getQueryData(["tasks", "task-private"])).toBeUndefined();
  expect(client.getQueryData(["session"])).toEqual({ user_id: 101 });
  client.clear();
});
