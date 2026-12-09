import type { ParticipationRole } from "./api/contract";

/** One block can still arrive with both roles on an older participation response. */
export function blockParticipationRoles(roles: ParticipationRole[]) {
  return roles.includes("master") ? roles.filter(role => role !== "member") : roles;
}
