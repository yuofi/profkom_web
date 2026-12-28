import { expect, it } from "vitest";
import { wireIssues } from "../../../test/wireContract";
import { liveLogin, liveParticipant, liveCloseSeasons, CLOSES_SEASONS_TIMEOUT } from "../../../test/liveApi";
import { authApi } from "../auth.api";
import { sessionApi } from "../session.api";
import { membershipApi } from "../membership.api";
import { seasonsApi } from "../seasons.api";
import { eventsApi } from "../events.api";
import { tasksApi } from "../tasks.api";
import { reportsApi } from "../reports.api";
import { materialsApi } from "../materials.api";
import { directoryApi } from "../directory.api";
import { workspaceApi } from "../workspace.api";
import { contactsApi } from "../contacts.api";
import { richText, emptyCriteria } from "../contract";
import { kkrApi } from "../kkr.api";
import { taskQueuesApi } from "../taskQueues.api";
import { taskCollaborationApi } from "../taskCollaboration.api";
import { publicParticipationApi } from "../publicParticipation.api";

it("INT-CAT-01: category batch wire matches individual reads for editors and ordinary readers", async () => {
  const person = await liveParticipant("category-batch");
  try {
    await liveLogin();
    const editor = await membershipApi.category(person.user_id);
    const batch = await membershipApi.categories([person.user_id, person.user_id]);
    expect(batch).toEqual([editor]);
    expect(wireIssues("ParticipantCategoryBatch", { items: batch })).toEqual([]);
    expect(editor.capabilities).toContain("edit_participant_category");
    await liveLogin(person.email);
    const ordinary = await membershipApi.category(person.user_id);
    const ordinaryBatch = await membershipApi.categories([person.user_id]);
    expect(ordinaryBatch).toEqual([ordinary]);
    expect(wireIssues("ParticipantCategoryBatch", { items: ordinaryBatch })).toEqual([]);
    expect(ordinary.capabilities).toEqual([]);
  } finally {
    await liveLogin();
  }
});

it("former members keep a restricted profile on the same ID until restored", async () => {
  const { user_id } = await liveParticipant("former-profile");
  await liveLogin();
  await directoryApi.archive(user_id, "Тест профиля");
  try {
    expect(await directoryApi.contact(user_id)).toEqual([]);
    const former = await directoryApi.formerProfile(user_id);
    expect(wireIssues("FormerProfile", former)).toEqual([]);
    expect(former?.user_id).toBe(user_id);
    const card = (await directoryApi.former()).items.find(c => c.profile_user_id === user_id);
    expect(wireIssues("FormerContact", card)).toEqual([]);
    for (const record of [card, former]) {
      expect(record).not.toHaveProperty("email");
      expect(record).not.toHaveProperty("phone");
    }
  } finally {
    await directoryApi.restore(user_id);
  }
  expect(await directoryApi.formerProfile(user_id)).toBeNull();
  expect(await directoryApi.contact(user_id)).toHaveLength(1);
});

it("INT-06: actual response shapes, null relations and populated IDs match the public DTOs", async () => {
  const errors: string[] = [];
  const check = <T,>(name: string, value: T): T => { errors.push(...wireIssues(name, value)); return value; };
  const person = await liveParticipant("wire");
  let chair = check("Session", await liveLogin());
  check("Leadership", await sessionApi.leadership());
  const blocks = await membershipApi.blocks(); blocks.forEach(b => check("Block", b));
  check("ParticipantCategory", await membershipApi.category(person.user_id));
  const presets = await directoryApi.avatars(); presets.items.forEach(p => check("AvatarPreset", p));
  check("ContactInfoOut", await directoryApi.avatar({ preset_id: presets.items[0].preset_id }));
  (await directoryApi.contacts()).forEach(p => check("ContactSummary", p));
  const matches = await directoryApi.search({ q: person.email });
  expect(matches.some(row => row.user_id === person.user_id)).toBe(true);
  matches.forEach(p => check("ContactSummary", p));
  check("MeOut", (await authApi.getMe()).data);
  check("UserOut", await contactsApi.update(chair.user_id, { surname: "Тестовый" }));
  check("FormerContact", await directoryApi.saveFormer({ surname: "Бывший", name: "Участник", phone: "", email: "former@example.com", tg: "", vk: "", participation_periods: [{ from_year: 2021, to_year: 2023 }] }));
  await liveLogin(person.email); check("RegistrationApplication", await membershipApi.registration());
  const application = check("BlockRequest", await membershipApi.join(blocks.find(b => b.is_hr)!.block_id));
  await liveLogin(); check("BlockRequest", await membershipApi.requestCommand(application.request_id, "hr-approve", { expected_revision: application.revision }));

  let season = (await seasonsApi.list()).items.find(s => s.state === "open");
  if (!season) {
    const planned = (await seasonsApi.list()).items.find(s => s.state === "planned") ?? await seasonsApi.create({ title: "Wire contract", type: "autumn_winter", starts_at: new Date(Date.now() - 86400000).toISOString(), ends_at: new Date(Date.now() + 20 * 86400000).toISOString() });
    await seasonsApi.command(planned.season_id, "open", { expected_revision: planned.revision });
    season = await seasonsApi.current();
  }
  check("Season", season);
  const event = check("Event", await eventsApi.create({ season_id: season.season_id, title: "Wire event", description: richText() }));
  await eventsApi.leaders("events", event.event_id, [chair.user_id], { expected_revision: event.revision });
  const sub = check("Subevent", await eventsApi.createSubevent(event.event_id, { title: "Wire subevent", description: richText() }));
  const eventKkr = check("EventKkr", await kkrApi.event("event", event.event_id));
  expect(eventKkr.people.find(row => row.user.user_id === chair.user_id)?.roles).toContain("event_leader");
  check("EventKkr", await kkrApi.event("subevent", sub.subevent_id));
  (await eventsApi.series()).items.forEach(s => check("ReportSeries", s));
  // The series field of a new event and of a new subevent in one read each (PB-11).
  expect((await eventsApi.continuableSeries()).items.map(s => check("ContinuableSeries", s).series_id)).toContain(event.report_series_id);
  (await eventsApi.continuableSeries(event.event_id)).items.forEach(s => check("ContinuableSeries", s));
  check("Meeting", await eventsApi.saveMeeting("events", event.event_id, { title: "Wire meeting", starts_at: new Date(Date.now() + 86400000).toISOString(), join_url: "https://example.com/meeting" }));
  await eventsApi.saveMeeting("subevents", sub.subevent_id, { title: "Wire team meeting", starts_at: new Date(Date.now() + 86400000).toISOString(), join_url: "https://example.com/team" });
  const teams = (await eventsApi.teamMeetings(event.event_id)).items;
  expect(teams.map(item => item.subevent_id)).toEqual([sub.subevent_id]);teams.forEach(item => check("TeamMeeting", item));
  let report = check("Report", await reportsApi.create({ owner_kind: "event", owner_id: event.event_id, kind: "regular", title: "Wire report", content: richText("Published"), file_ids: [] }));
  report = check("Report", await reportsApi.publish(report.report_id, { expected_revision: report.revision }));
  (await reportsApi.versions(report.report_id)).items.forEach(v => check("ReportVersion", v));
  let material = check("Material", await materialsApi.create({ kind: "general", title: "Wire material", description: "Test", content: richText("Content") }));
  material = check("Material", await materialsApi.publish(material.material_id, { expected_revision: material.revision }));
  const task = check("Task", await tasksApi.create({ season_id: season.season_id, scope: { kind: "block", id: blocks.find(b => b.is_hr)!.block_id }, title: "Wire task", description: richText(), deadline_at: new Date(Date.now() + 86400000).toISOString(), criteria: emptyCriteria(), assignees: [{ user_id: chair.user_id, hours: 1 }] }));
  check("TaskInputs", await tasksApi.inputs(task.task_id));
  let assignment = task.assignments[0]; check("AssessmentInputs", await tasksApi.assessment(assignment.assignment_id));
  assignment = check("Assignment", await tasksApi.command(assignment.assignment_id, "submit", { expected_revision: assignment.revision, text: richText("Done") }));
  const submittedTask = check("Task", await tasksApi.get(task.task_id));
  const actualSubmissionTime = submittedTask.submissions?.at(-1)?.submitted_at;expect(actualSubmissionTime).toBeTruthy();
  // The legacy review waits for the author's closure (SE-12, owner 2026-11-01).
  const openInputs = check("AssessmentInputs", await tasksApi.assessment(assignment.assignment_id));
  await expect(tasksApi.command(assignment.assignment_id, "accept", { expected_revision: openInputs.workflow_revision!, evaluation: 1 })).rejects.toMatchObject({ status: 409, code: "task_not_closed" });
  const closedTask = check("Task", await tasksApi.changeStatus(task.task_id, { expected_revision: submittedTask.revision, status: "closed" }));
  expect(closedTask.closed_at).toBeTruthy();
  const privateInputs = check("AssessmentInputs", await tasksApi.assessment(assignment.assignment_id));
  expect(typeof privateInputs.workflow_revision).toBe("number");
  const publicBeforeReview = check("Task", await tasksApi.get(task.task_id));
  check("Assignment", await tasksApi.command(assignment.assignment_id, "accept", { expected_revision: privateInputs.workflow_revision!, evaluation: 1 }));
  const privateAccepted = check("AssessmentInputs", await tasksApi.assessment(assignment.assignment_id));
  expect(privateAccepted.workflow_status).toBe("accepted");expect(privateAccepted.evaluation).toBe(1);expect(privateAccepted.hours).toBe(1);
  expect(Date.parse(privateAccepted.effective_completed_at!)).toBe(Date.parse(actualSubmissionTime!));
  const publicAfterReview = check("Task", await tasksApi.get(task.task_id));
  expect([publicAfterReview.status, publicAfterReview.revision]).toEqual([publicBeforeReview.status, publicBeforeReview.revision]);
  const accounting = check("AccountingBatch", await kkrApi.batch(task.task_id));
  const accountingDraft = {
    expected_public_revision: accounting.public_revision, expected_revision: accounting.revision,
    criteria: accounting.criteria, assignments: accounting.assignments.map(row => ({
      assignment_id: row.assignment_id, expected_revision: row.revision,
      hours: 2, evaluation: row.evaluation, excluded: row.excluded,
      comment: "Первая строка.\nВторая строка.",
    })),
  };
  const proposed = check("AccountingPreview", await kkrApi.previewBatch(task.task_id, accountingDraft));
  expect(await kkrApi.batch(task.task_id)).toEqual(accounting);
  const recorded = check("AccountingBatch", await kkrApi.saveBatch(task.task_id, accountingDraft));
  expect(recorded.assignments[0].completion_overridden).toBe(false);
  expect(recorded.assignments[0].comment).toBe(accountingDraft.assignments[0].comment);
  expect(recorded.assignments[0].score).toBeGreaterThan(0);
  expect(proposed.assignments).toEqual(recorded.assignments.map(({ assignment_id, score, late_zero_days }) =>
    ({ assignment_id, score, late_zero_days })));
  expect(recorded.capabilities).toContain("edit_assessment_completion");
  const correction = {
    ...accountingDraft, expected_revision: recorded.revision, reason: "Фактическое завершение раньше срока",
    assignments: accountingDraft.assignments.map((row, i) => ({
      ...row, expected_revision: recorded.assignments[i].revision, effective_completed_at: recorded.closed_at!,
    })),
  };
  const corrected = check("AccountingBatch", await kkrApi.saveBatch(task.task_id, correction));
  expect(corrected.assignments[0].completion_overridden).toBe(true);
  expect(Date.parse(corrected.assignments[0].effective_completed_at!)).toBe(Date.parse(recorded.closed_at!));
  expect(corrected.deadline_at).toBe(recorded.deadline_at);
  const blockKkr = check("BlockKkr", await kkrApi.block(blocks.find(block => block.is_hr)!.block_id, season.season_id));
  expect(blockKkr.tasks.find(item => item.task_id === task.task_id)?.assignments).toEqual([
    { assignee: task.assignments[0].assignee, hours: 2, evaluation: 1, score: corrected.assignments[0].score,
      effective_completed_at: corrected.assignments[0].effective_completed_at },
  ]);
  expect(blockKkr.people.find(item => item.user.user_id === chair.user_id)?.task_score).toBe(corrected.assignments[0].score);

  (await kkrApi.coefficients(season.season_id)).items.forEach(row => check("Coefficient", row));
  (await kkrApi.statistics(season.season_id)).items.forEach(row => check("AccountingStatistic", row));
  check("KkrHistory", await kkrApi.history({ count: 4 }));
  (await kkrApi.controls(season.season_id)).items.forEach(row => check("KkrControl", row));
  check("Participation", await publicParticipationApi.get(person.user_id));
  check("TaskQueueCatalog", await taskQueuesApi.catalog());
  // A mention of an outsider creates an approval request, without opening the queue.
  await tasksApi.comment(task.task_id, richText("Нужна проверка"), [person.user_id]);
  const mentions = await taskCollaborationApi.mentions(task.task_id);
  mentions.items.forEach(row => check("TaskMentionRequest", row));
  if (mentions.items[0]) check("TaskMentionRequest", await taskCollaborationApi.decide(task.task_id,
    mentions.items[0].request_id, true, { expected_revision: mentions.items[0].revision }));
  const comment = check("Comment", await tasksApi.comment(task.task_id, richText("Comment")));
  const editedComment = check("Comment", await tasksApi.editComment(comment.comment_id, richText("Edited comment"), comment.revision));
  expect(editedComment.revision).toBe(comment.revision + 1);
  await expect(tasksApi.editComment(comment.comment_id, richText("Stale edit"), comment.revision))
    .rejects.toMatchObject({ status: 409, code: "revision_conflict" });
  expect(editedComment.history?.[0]?.content).toEqual(richText("Comment"));
  const merit = check("Merit", await seasonsApi.createMerit({ season_id: season.season_id, source_kind: "chair_merit", title: "Wire merit", description: richText("Contribution"), assigned_at: new Date(Date.now() - 3600000).toISOString(), deadline_at: new Date(Date.now() + 3600000).toISOString(), criteria: emptyCriteria(), recipients: [{ user_id: person.user_id, hours: 1, evaluation: 1, completed_at: new Date(Date.now() - 60000).toISOString() }], reason: "Wire acceptance" }));
  // B9: the season journal holds the record's edit, not its creation.
  check("Merit", await seasonsApi.updateMerit(merit.merit_id, { title: "Wire merit, corrected", recipients: [{ ...merit.recipients[0], hours: 2 }], reason: "Wire journal", expected_revision: merit.revision }));
  const journal = check("MeritJournalPage", await seasonsApi.meritJournal({ season_id: season.season_id }));
  expect(journal.items.filter(item => item.merit.merit_id === merit.merit_id).map(item => [item.entry.reason, item.entry.changes.map(change => change.field)])).toEqual([["Wire journal", ["recipients", "title"]]]);
  check("MeritJournalPage", await seasonsApi.meritJournal({ season_id: season.season_id, team: { kind: "chair", id: null }, user_id: person.user_id, limit: 1 }));
  (await seasonsApi.assessments({ season_id: season.season_id })).items.forEach(c => check("Contribution", c));
  // Opt-in light reads the pages use instead of fan-outs (PB-11, PF-13, PF-19, PF-06, PF-15, PB-22).
  const withDeputies = check("Event", await eventsApi.get(event.event_id, { include_deputies: true }));
  expect(withDeputies.leaders.every(leader => Array.isArray(leader.deputies))).toBe(true);
  check("Subevent", await eventsApi.subevent(sub.subevent_id, { include_deputies: true }));
  const hrBlock = check("Block", await membershipApi.block(blocks.find(b => b.is_hr)!.block_id, { include_deputies: true }));
  expect(!hrBlock.master || Array.isArray(hrBlock.master.deputies)).toBe(true);
  check("MeritContexts", await seasonsApi.meritContexts(season.season_id));
  const lightList = check("TaskListPageResponse", await tasksApi.listPage({ season_id: season.season_id, include_facets: false, limit: 5 }));
  expect([lightList.scopes, lightList.assignees]).toEqual([undefined, undefined]);
  check("TaskFacets", await tasksApi.facets({ season_id: season.season_id }));
  check("TaskCreateAccess", await taskQueuesApi.createAccess());
  check("SeasonReadiness", await seasonsApi.readiness(season.season_id, { include_task_ids: true }));
  const linked = await seasonsApi.assessments({ season_id: season.season_id, include_task_ids: true });
  linked.items.forEach(c => check("Contribution", c));
  expect(linked.items.some(c => c.assignment_inputs?.task_id === task.task_id)).toBe(true);
  (await directoryApi.contact(person.user_id)).forEach(p => check("ContactInfoOut", p));
  const ownRequests = await membershipApi.requests({ mine: true, state: ["approved", "rejected", "withdrawn"], limit: 5, order: "desc" });
  ownRequests.items.forEach(r => check("BlockRequest", r));
  check("Dashboard", await workspaceApi.dashboard());
  (await workspaceApi.calendar(new Date(Date.now() - 86400000).toISOString(), new Date(Date.now() + 3 * 86400000).toISOString())).items.forEach(c => check("CalendarItem", c));
  (await workspaceApi.notifications()).items.forEach(n => check("Notification", n));
  await liveCloseSeasons();
  const closedSeasons = (await seasonsApi.list()).items.filter(s => s.state === "closed");
  expect(closedSeasons.length).toBeGreaterThan(0);
  for (const s of closedSeasons) {
    check("SeasonSummary", await seasonsApi.summary(s.season_id));
    (await seasonsApi.bonuses(s.season_id)).items.forEach(b => check("MasterBonus", b));
    const versions = await seasonsApi.summaryVersions(s.season_id);
    for (const v of versions.items) { check("SummaryVersionMetadata", v); check("SummaryVersionSnapshot", await seasonsApi.summaryVersion(s.season_id, v.version)); }
  }
  chair = await liveLogin();
  expect(chair.user_id).toBeGreaterThan(0); expect(sub.subevent_id).toBeTruthy(); expect(report.published_version).toBe(1); expect(material.published_content).not.toBeNull();
  expect(errors, errors.join("\n")).toEqual([]);
}, CLOSES_SEASONS_TIMEOUT);
