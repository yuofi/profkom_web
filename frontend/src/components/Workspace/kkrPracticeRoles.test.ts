import { describe, expect, it } from "vitest";
import type { Session } from "../../utils/api/contract";
import { kkrPracticeRoles } from "./siteTourLaunch";

const viewer = (...assignments: string[][]) => ({
  account_state: "active",
  registration_status: "approved",
  capabilities: [] as string[],
  assignments: assignments.map(([role, scope_kind, scope_id]) => ({role, scope_kind, scope_id})),
} as Session);

describe("KKR tutorial access", () => {
  it("offers each authorized exercise once, even to curators without assignments", () => {
    expect(kkrPracticeRoles({ ...viewer(), capabilities: ["practice_kkr_block"] })).toEqual(["master"]);
    expect(kkrPracticeRoles({ ...viewer(), capabilities: ["practice_kkr_subevent"] })).toEqual(["responsible"]);
    expect(kkrPracticeRoles({ ...viewer(), capabilities: ["practice_kkr_subevent", "practice_kkr_block"] }))
      .toEqual(["master", "responsible"]);
    expect(kkrPracticeRoles(viewer(["subevent_leader", "subevent", "past"]))).toEqual([]);
  });
  it("does not grant access through general permissions or unrelated roles", () => {
    const session = viewer(["master","event","a"],["subevent_leader","subevent"],
      ["deputy","block","b"],["organizer","subevent","c"],["hr","block","d"]);
    expect(kkrPracticeRoles({...session, service_account:true, capabilities:["view_kkr"]})).toEqual([]);
    expect(kkrPracticeRoles(null)).toEqual([]);
    expect(kkrPracticeRoles({...viewer(), capabilities:["practice_kkr_block"], password_change_required:true})).toEqual([]);
  });
});
