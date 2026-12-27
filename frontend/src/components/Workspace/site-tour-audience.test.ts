import { describe, expect, it } from "vitest";
import { createFixtures } from "../../mocks/fixtures";
import type { Block, Participation, RoleAssignment, Session, Subevent } from "../../utils/api/contract";
import type { Workday } from "../../utils/api/workspace.api";
import { buildSiteTourSteps } from "./siteTourAudience";
import type { SiteTourLeadershipTeam } from "./siteTourLeadershipSteps";
import { canUseSiteTour } from "./siteTourLaunch";
import { buildSiteTourPreview } from "./siteTourPreview";
import { getSiteTourGroups, type SiteTourStep } from "./siteTourSteps";

const demo = createFixtures("organizer");
const userId = demo.session.user_id;
const person = demo.people.find(person => person.user_id === userId)!;
const master: RoleAssignment = {
  role_assignment_id: "office-master", user_id: userId, revision: 1,
  role: "master", scope_kind: "block", scope_id: "block-mine",
  capabilities: ["view_merits", "create_volunteer_merit"],
};
const organizer: RoleAssignment = {
  role_assignment_id: "event-organizer", user_id: userId, revision: 1,
  role: "organizer", scope_kind: "subevent", scope_id: "subevent-mine", capabilities: [],
};
const responsible: RoleAssignment = {
  ...organizer, role_assignment_id: "event-responsible", role: "subevent_leader",
  capabilities: ["view_merits", "create_volunteer_merit"],
};
const block: Block = {
  ...demo.blocks[0], block_id: master.scope_id!, name: "Мой блок",
  master: { ...demo.blocks[0].master!, user: person },
  capabilities: ["view_tasks", "create_task", "edit_block", "view_block_kkr", "create_volunteer_merit"],
};
const subevent: Subevent = {
  ...demo.subevents[0], subevent_id: responsible.scope_id!, title: "Моя команда",
  leaders: [{ ...demo.subevents[0].leaders[0], user: person }],
  organizer_user_ids: [], working_access: true,
  capabilities: ["view_tasks", "view_meeting", "create_report", "edit_subevent", "manage_organizers", "create_task"],
};
const foreignBlock: Block = {
  ...block, block_id: "block-foreign", name: "Чужой блок", master: demo.blocks[0].master,
};
const foreignSubevent: Subevent = {
  ...subevent, subevent_id: "subevent-foreign", title: "Чужая команда", leaders: demo.subevents[0].leaders,
};
const teams: SiteTourLeadershipTeam[] = [
  { kind: "block", team: foreignBlock },
  { kind: "subevent", team: foreignSubevent },
  { kind: "event", team: { ...demo.events[0], capabilities: ["view_tasks", "create_subevent"] } },
  { kind: "block", team: block },
  { kind: "subevent", team: subevent },
];
const blockRequests: Workday["approvals"] = [
  { kind: "block_requests", title: "Заявки в блоки", count: 2, to: "/blocks/requests" },
];
const blockGroup = "Управление блоком";
const eventGroup = "Управление мероприятиями";
const adminGroup = "Администрирование";
const sensitiveGroups = [blockGroup, eventGroup, adminGroup];

function activeSession(assignments: RoleAssignment[], capabilities = ["read"]): Session {
  return { ...demo.session, assignments, capabilities, service_account: false };
}

function groupSteps(steps: readonly SiteTourStep[], title: string) {
  return getSiteTourGroups(steps).find(group => group.title === title)?.steps.map(item => item.step) ?? [];
}

function scopesFrom(steps: readonly SiteTourStep[]) {
  return steps.flatMap(step => {
    const url = new URL(step.to, "https://profkom.test");
    const scope = url.searchParams.get("scope_id");
    return scope ? [scope] : [];
  });
}

describe("role-specific site tour", () => {
  it.each([
    ["activist", []],
    ["organizer", [organizer]],
  ] satisfies [string, RoleAssignment[]][])("offers the common steps to an %s without approval or leadership actions", (_, assignments) => {
    const scopedTeams = teams.filter(({ team }) => team !== block && team !== subevent);
    const participation: Participation = {
      blocks: [{ block_id: block.block_id, name: block.name, roles: ["member"] }],
      events: assignments.length ? [{
        event_id: subevent.event_id, title: demo.events[0].title, season_id: demo.events[0].season_id, roles: ["organizer"],
      }] : [],
    };
    if (assignments.length) scopedTeams.push({
      kind: "subevent",
      team: { ...subevent, leaders: demo.subevents[0].leaders, organizer_user_ids: [userId], capabilities: ["view_tasks", "view_meeting", "view_reports"] },
    });
    const steps = buildSiteTourSteps(activeSession(assignments), { approvals: [], participation, teams: scopedTeams });
    const titles = steps.map(step => step.title);
    expect(titles).toEqual(expect.arrayContaining(["Рабочее пространство", "Сегодня", "Мои команды", "Трекер"]));
    expect(titles.slice(-7)).toEqual(["Контакты", "Как найти людей из блока", "Если человек уже кикнулся", "Гайды",
      "Как пользоваться статьёй", "ПГАС", "Трекер"]);
    expect(titles).toContain("С чего начать в своём блоке");
    expect(new Set(titles).size).toBe(titles.length);
    expect(titles).not.toContain("Требует решения");
    expect(titles).not.toContain("Новая задача");
    for (const group of sensitiveGroups) expect(groupSteps(steps, group)).toEqual([]);
    expect(scopesFrom(steps)).not.toContain(foreignSubevent.subevent_id);
    expect(scopesFrom(steps)).not.toContain(foreignBlock.block_id);
  });

  it("keeps the common tracker intro last and leaves practice to its own guide", () => {
    const steps = buildSiteTourSteps(activeSession([], ["read", "create_task"]));
    expect(steps.filter(step => step.group === "tracker")).toEqual([steps.at(-1)]);
    expect(steps.some(step => step.title === "С чего начать в своём блоке")).toBe(false);
    expect(steps.slice(-2).map(step => step.to)).toEqual([ "/pgas?archive", "/tasks"]);
    expect(steps.some(step => step.to.startsWith("/tasks/new"))).toBe(false);
  });

  it("gives a master links for the assigned block and only shows current decisions", () => {
    const session = activeSession([master], ["read", "view_block_requests"]);
    const participation: Participation = {
      blocks: [
        { block_id: foreignBlock.block_id, name: foreignBlock.name, roles: ["member"] },
        { block_id: block.block_id, name: block.name, roles: ["master"] },
      ], events: [],
    };
    const steps = buildSiteTourSteps(session, { approvals: blockRequests, participation, teams });
    const management = groupSteps(steps, blockGroup);
    expect(management.map(step => step.to)).toEqual(expect.arrayContaining([
      "/blocks/block-mine", "/tasks?scope_kind=block&scope_id=block-mine", "/blocks/block-mine/kkr",
    ]));
    expect(new Set(scopesFrom(management))).toEqual(new Set([block.block_id]));
    expect(management.map(step => step.to).join(" ")).not.toContain(foreignBlock.block_id);
    expect(groupSteps(steps, eventGroup)).toEqual([]);
    expect(groupSteps(steps, adminGroup)).toEqual([]);
    expect(steps.filter(step => step.title === "Требует решения")).toHaveLength(1);
    const emptyRequests = blockRequests.map(request => ({ ...request, count: 0 }));
    expect(buildSiteTourSteps(session, { approvals: emptyRequests, participation, teams }).find(step => step.title === "Требует решения")).toBeUndefined();
  });

  it("does not offer block KKR when the selected block does not grant it", () => {
    const steps = buildSiteTourSteps(activeSession([master]), { teams: [
      { kind: "block", team: { ...block, capabilities: ["view_tasks"] } },
      { kind: "block", team: foreignBlock },
    ] });
    expect(steps.some(step => step.to === "/tasks?scope_kind=block&scope_id=block-mine")).toBe(true);
    expect(steps.some(step => step.title === "ККР блока")).toBe(false);
  });

  it("gives a responsible person links for the assigned subevent only", () => {
    const steps = buildSiteTourSteps(activeSession([responsible]), { teams });
    const management = groupSteps(steps, eventGroup);
    expect(management.map(step => step.to)).toEqual(expect.arrayContaining([
      "/subevents/subevent-mine", "/tasks?scope_kind=subevent&scope_id=subevent-mine",
    ]));
    expect(new Set(scopesFrom(management))).toEqual(new Set([subevent.subevent_id]));
    expect(management.flatMap(step => step.points).join(" ")).toContain("Изменить состав организаторов");
    expect(management.map(step => step.to).join(" ")).not.toContain(foreignSubevent.subevent_id);
    expect(groupSteps(steps, blockGroup)).toEqual([]);
    expect(groupSteps(steps, adminGroup)).toEqual([]);
  });

  it("merges distinct scopes for a multi-role account without repeating team actions", () => {
    const deputy: RoleAssignment = {
      ...master, role_assignment_id: "office-deputy", role: "deputy_master",
    };
    const context = { teams };
    const steps = buildSiteTourSteps(activeSession([organizer, deputy, responsible, master]), context);
    const managed = [...groupSteps(steps, blockGroup), ...groupSteps(steps, eventGroup)];
    expect(managed.length).toBeGreaterThan(0);
    expect(new Set(managed.map(({ title, to }) => `${title}|${to}`)).size).toBe(managed.length);
    expect(steps.filter(step => step.title === "Задачи подмероприятия")).toHaveLength(1);
    expect(new Set(scopesFrom(managed))).toEqual(new Set([block.block_id, subevent.subevent_id]));
    expect(groupSteps(steps, blockGroup)).toEqual(groupSteps(buildSiteTourSteps(activeSession([master]), context), blockGroup));
    expect(groupSteps(steps, eventGroup)).toEqual(groupSteps(buildSiteTourSteps(activeSession([responsible]), context), eventGroup));
  });

  it("adds the real curator roles from team cards while keeping leadership from other teams", () => {
    const curatorCaps = ["view_tasks", "create_task", "edit_assessment_inputs"];
    const curatedBlock = { ...foreignBlock, hr: person, capabilities: [...curatorCaps, "view_block_kkr"] };
    const curatedSubevent = { ...foreignSubevent, hr: person, capabilities: curatorCaps };
    const steps = buildSiteTourSteps(activeSession([master], ["view_block_requests"]), { teams: [
      { kind: "block", team: block },
      { kind: "block", team: curatedBlock },
      { kind: "subevent", team: curatedSubevent },
    ] });
    const blocks = groupSteps(steps, blockGroup);
    const events = groupSteps(steps, eventGroup);
    expect(blocks.find(step => step.title === "HR блока")?.to).toBe("/blocks/block-foreign");
    expect(events.find(step => step.title === "HR подмероприятия")?.to).toBe("/subevents/subevent-foreign");
    expect(blocks.filter(step => step.title.startsWith("ККР блока")).map(step => step.to)).toEqual([
      "/blocks/block-mine/kkr", "/blocks/block-foreign/kkr",
    ]);
    expect(blocks.find(step => step.title === "HR блока")?.points.join(" ")).not.toContain("Заявки в блоки");
    expect(events.flatMap(step => step.points).join(" ")).toContain("Учёт работы и ККР");
    expect(events.some(step => /созвон|отчёт/i.test(step.title))).toBe(false);
    expect(groupSteps(steps, adminGroup)).toEqual([]);
  });

  it("uses the chosen virtual curator's capabilities on the example and keeps root-only steps out", () => {
    const actual: Session = { ...activeSession([responsible], ["review_registrations", "view_leadership", "view_kkr", "view_summary"]),
      service_account: true };
    const preview = buildSiteTourPreview(actual, "block_hr", { blocks: [{ ...block, is_hr: false }] });
    const steps = buildSiteTourSteps(preview.session, { ...preview.context, previewRole: "block_hr" });
    const work = groupSteps(steps, blockGroup);
    expect(work.find(step => step.title === "HR блока")?.to).toBe("/blocks/block-mine");
    const kkr = work.find(step => step.title === "ККР блока");
    expect(kkr?.to).toBe("/blocks/block-mine/kkr");
    expect(kkr?.points.join(" ")).toMatch(/По людям.+По задачам/);
    expect(groupSteps(steps, eventGroup)).toEqual([]);
    expect(groupSteps(steps, adminGroup)).toEqual([]);
    const profile = steps.find(step => step.title === "Мой профиль");
    expect(profile?.points.join(" ")).toContain("«Редактировать свои данные» открывает форму профиля");
    expect(profile?.points.join(" ")).not.toContain("Дальше откроем");
    expect(steps.find(step => step.title === "Данные профиля")).toMatchObject({
      to: "/profile", prompt: "В предпросмотре поля формы участника описаны в этом шаге.",
    });
    expect(steps.find(step => step.title === "Настройки профиля")).toMatchObject({ to: "/profile/settings", anchor: "main h1" });
    expect(buildSiteTourSteps(actual).find(step => step.title === "Данные профиля")?.to).toBe("/profile/edit");
  });

  it("shows a real catalogue and role explanation when preview has no scoped example", () => {
    const actual: Session = { ...activeSession([]), service_account: true };
    const preview = buildSiteTourPreview(actual, "deputy_subevent_leader");
    const steps = buildSiteTourSteps(preview.session, { ...preview.context, previewRole: "deputy_subevent_leader" });
    expect(groupSteps(steps, eventGroup)).toEqual([
      expect.objectContaining({ title: "Заместитель ответственного", to: "/events" }),
    ]);
    expect(scopesFrom(steps)).toEqual([]);
    expect(groupSteps(steps, adminGroup)).toEqual([]);
  });

  it("only exposes the administrative action covered by the account's capability", () => {
    const registrations = activeSession([], ["read", "review_registrations"]);
    expect(groupSteps(buildSiteTourSteps(registrations), adminGroup).map(step => step.to)).toEqual(["/admin/registrations"]);
    const kkr = activeSession([], ["read", "view_kkr", "view_summary"]);
    expect(groupSteps(buildSiteTourSteps(kkr), adminGroup).map(step => step.to)).toEqual(["/seasons"]);
  });
});

it("offers the launcher to working accounts only", () => {
  const chairman = { ...createFixtures("chair").session, service_account: false, site_tour_pending: true };
  const root: Session = { ...activeSession([]), user_id: 91017, service_account: true };
  expect(canUseSiteTour(activeSession([master, responsible]))).toBe(true);
  expect(canUseSiteTour(chairman)).toBe(true);
  expect(canUseSiteTour(root)).toBe(true);
  expect(canUseSiteTour({ ...root, account_state: "archived" })).toBe(false);
});
