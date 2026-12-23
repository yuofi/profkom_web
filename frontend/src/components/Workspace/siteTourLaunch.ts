import { pilot } from "../../utils/api/collection.api";
import type { Session } from "../../utils/api/contract";
import { isWorkingSession } from "../../utils/session";
import { isDemoMode } from "../../utils/demoData";

export const PARTICIPANT_GUIDE_MATERIAL_ID = "dd268682-8837-4b24-a072-d053cab7fadb";
export const SITE_TOUR_REQUEST_EVENT = "profkom:request-site-tour";

export function canUseSiteTour(session: Session | null): session is Session {
  return !!session && isWorkingSession(session) && (session.service_account === true || isDemoMode || pilot);
}

export function requestSiteTour(): void {
  window.dispatchEvent(new Event(SITE_TOUR_REQUEST_EVENT));
}
