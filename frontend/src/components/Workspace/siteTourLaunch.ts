import type { Session } from "../../utils/api/contract";
import { isWorkingSession } from "../../utils/session";
import { practiceMode } from "../../utils/demoData";

export const PARTICIPANT_GUIDE_MATERIAL_ID = "dd268682-8837-4b24-a072-d053cab7fadb";
export const KKR_GUIDE_MATERIAL_ID = "897ffde7-b9cc-486f-bc99-042401ecaf97";
export const TRACKER_GUIDE_MATERIAL_ID = "6d7192f2-74cb-4967-9e35-3938e8a0b15c";
export const TRACKER_PRACTICE_EVENT = "tracker-start";

export function requestTrackerPractice(): void {
  if (!practiceMode) window.dispatchEvent(new Event(TRACKER_PRACTICE_EVENT));
}

export const KKR_PRACTICE_EVENT = "kkr-start";

export type KkrPracticeRole = "master" | "responsible";

export function kkrPracticeRoles(session: Session | null | undefined): KkrPracticeRole[] {
  if (!session || !isWorkingSession(session)) return [];
  const roles = new Set<KkrPracticeRole>();
  for (const { role, scope_kind, scope_id } of session.assignments ?? []) {
    if (!scope_id) continue;
    if (scope_kind === "block" && (role === "master" || role === "block_master")) roles.add("master");
    if (scope_kind === "subevent" && role === "subevent_leader") roles.add("responsible");
  }
  return [...roles];
}

export function requestKkrPractice(): void {
  if (!practiceMode) window.dispatchEvent(new Event(KKR_PRACTICE_EVENT));
}

export const SITE_TOUR_REQUEST_EVENT = "profkom:request-site-tour";

export function canUseSiteTour(session: Session | null): session is Session {
  return !!session && isWorkingSession(session) && !practiceMode;
}

export function requestSiteTour(): void {
  window.dispatchEvent(new Event(SITE_TOUR_REQUEST_EVENT));
}
