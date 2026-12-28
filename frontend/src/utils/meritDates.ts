import type { MeritCreate, Season } from "./api/contract";
import { moscowInput, seasonLimit, toUtc } from "./dates";

/** Minute-resolution inputs must retain saved seconds when another field changes. */
export function meritTimestamp(value: string, saved?: string | null) {
  return saved && moscowInput(saved) === value ? saved : toUtc(value);
}

export function meritDateError(
  merit: Pick<MeritCreate, "assigned_at" | "deadline_at" | "recipients">,
  season?: Pick<Season, "starts_at" | "ends_at">,
) {
  const issued = Date.parse(merit.assigned_at);
  const deadline = Date.parse(merit.deadline_at);
  const limit = season ? seasonLimit(season.ends_at) : Infinity;
  if (!Number.isFinite(issued) || !Number.isFinite(deadline)) return "invalid_input";
  if (season && issued < Date.parse(season.starts_at)) return "merit_before_season";
  if (issued > limit) return "assigned_out_of_range";
  if (deadline < issued || deadline > limit) return "deadline_out_of_range";
  for (const { completed_at } of merit.recipients) {
    if (completed_at == null) continue;
    const completed = Date.parse(completed_at);
    if (!(issued <= completed && completed <= limit)) return "merit_completion_out_of_range";
  }
}
