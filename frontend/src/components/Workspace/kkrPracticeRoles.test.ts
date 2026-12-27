import { describe, expect, it } from "vitest";
import type { Session } from "../../utils/api/contract";
import { kkrPracticeRoles } from "./siteTourLaunch";

const viewer = (...assignments: string[][]) => ({
  account_state: "active",
  registration_status: "approved",
  assignments: assignments.map(([role, scope_kind, scope_id]) => ({role, scope_kind, scope_id})),
} as Session);

describe("KKR tutorial access", () => {
  it("offers one exercise per leadership role, even for several teams", () => {
    expect(kkrPracticeRoles(viewer(["master","block","a"],["block_master","block","b"],
      ["subevent_leader","subevent","c"]))).toEqual(["master","responsible"]);
  });
  it("does not grant access through general permissions or unrelated roles", () => {
    const session = viewer(["master","event","a"],["subevent_leader","subevent"],
      ["deputy","block","b"],["organizer","subevent","c"],["hr","block","d"]);
    expect(kkrPracticeRoles({...session, service_account:true, capabilities:["view_kkr"]})).toEqual([]);
    expect(kkrPracticeRoles(null)).toEqual([]);
    expect(kkrPracticeRoles({...viewer(["master","block","a"]), password_change_required:true})).toEqual([]);
  });
});
