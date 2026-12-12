import { describe, expect, it } from "vitest";
import type { Session } from "../../utils/api/contract";
import { getSiteTourRoleSteps } from "./siteTourRoleSteps";

const session = (capabilities: string[]): Session => ({
  account_state: "active",
  registration_status: "approved",
  user_id: 1,
  capabilities,
});
const hr = ["view_block_requests", "view_kkr", "view_summary"];
const siteLeadership = [
  ...hr, "view_leadership", "assign_block_hr", "review_registrations", "archive_account",
  "restore_account", "manage_pgas", "grant_pgas_admin", "reset_password",
  "edit_former_contacts", "edit_participant_category", "create_event", "create_chair_merit",
  "send_broadcast", "manage_broadcast_senders",
];

describe("administration tour steps", () => {
  it("keeps ordinary block and scoped HR permissions out of site administration", () => {
    expect(getSiteTourRoleSteps(session(["view_block_requests", "view_merits", "edit_member_category"]))).toEqual([]);
  });

  it("gives both HR roles their review and accounting steps and the master intake and former contacts", () => {
    const deputy = getSiteTourRoleSteps(session(hr));
    const master = getSiteTourRoleSteps(session([...hr, "assign_block_hr", "edit_former_contacts", "edit_participant_category"]));
    expect(deputy.map(step => step.title)).toEqual(["Заявки в блоки", "Сводка и заполнение ККР"]);
    expect(master.map(step => step.title)).toEqual([
      "Заявки в блоки", "Приём заявок в блоки", "Назначение HR", "Категория участника Профкома",
      "Контакты бывших участников", "Сводка и заполнение ККР",
    ]);
    expect(deputy.at(-1)?.points.join(" ")).toContain("Призвать на заполнение");
  });

  it("shows a PGAS administrator the document controls without the delegation tab", () => {
    expect(getSiteTourRoleSteps(session(["manage_pgas"])).map(step => step.to)).toEqual(["/pgas"]);
  });

  it("shows the common leadership tabs and reserves lifecycle and appointments for the chair", () => {
    const deputy = getSiteTourRoleSteps(session(siteLeadership));
    const chair = getSiteTourRoleSteps(session([
      ...siteLeadership, "manage_chair_deputies", "transfer_chair", "open_season", "close_season",
    ]));
    expect(deputy.map(step => step.to)).toEqual(expect.arrayContaining([
      "/admin/registrations", "/admin/leadership", "/admin/accounts", "/admin/passwords", "/admin/pgas", "/pgas",
      "/broadcasts", "/merits?source_kind=chair_merit",
    ]));
    expect(chair.map(step => step.title)).toEqual(deputy.map(step => step.title));
    expect(deputy.flatMap(step => step.points).join(" ")).not.toMatch(/Создать сезон|Передача поста|Призвать на заполнение/);
    expect(chair.flatMap(step => step.points).join(" ")).toMatch(/Передача поста.*Создать сезон/);
    expect(deputy[0]?.points[0]).toContain("через 72 часа");
  });

  it("only explains delegation of broadcasts to someone with the management permission", () => {
    const sender = getSiteTourRoleSteps(session(["send_broadcast"]));
    expect(sender).toHaveLength(1);
    expect(sender[0]?.to).toBe("/broadcasts");
    expect(sender[0]?.points.join(" ")).not.toContain("выдать участнику право");
    const leader = getSiteTourRoleSteps(session(siteLeadership)).find(step => step.to === "/broadcasts");
    expect(leader?.points.join(" ")).toContain("выдать участнику право");
  });

  it("keeps the chair merit shortcut on the form after automatic season selection", () => {
    const [step] = getSiteTourRoleSteps(session(["create_chair_merit"]));
    expect(step.to).toBe("/merits?source_kind=chair_merit");
    expect(step.views?.[0]?.path.test("/seasons/season-1/merits")).toBe(true);
    expect(step.views?.[0]?.query).toBe("source_kind=chair_merit");
  });

  it("keeps one version of each topic when a leader also holds an HR assignment", () => {
    const steps = getSiteTourRoleSteps(session(siteLeadership), { hrRole: "master" });
    expect(steps.filter(step => step.title === "Заявки в блоки")).toHaveLength(1);
    expect(steps[0]?.points[0]).toContain("Этап HR — моё решение");
    expect(steps.map(step => step.title)).toContain("Приём заявок в блоки");
  });
});
