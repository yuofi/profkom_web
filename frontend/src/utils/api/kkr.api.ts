import type { TemplateSelection } from "./profileFeatures.api";
import type { Criteria, Decision, UserRef } from "./contract";
import { idPath, request } from "./request";
export type CoefficientKind =
  "block" | "subevent" | "event" | "chair" | "chair_merit" | "head_merit";
export interface Coefficient {
  source_kind: CoefficientKind;
  source_id: string;
  title: string;
  parent_title: string | null;
  parent_id?: string | null;
  value: number;
  revision: number;
  capabilities: string[];
}
export interface FormulaRules {
  criteria_factors: Record<keyof Criteria, number>;
  urgency_bonus: number;
  late_days: number;
  high_evaluation_factor: number;
}
export interface SeasonFormula {
  rules: FormulaRules;
  revision: number;
  can_edit: boolean;
}
export interface FormulaImpact {
  evaluated: number;
  changed: number;
  before: number;
  after: number;
  example: number;
  summary_version: number;
}
type FormulaPreview = { rules: FormulaRules; expected_revision: number };
export interface AccountingStatistic extends Coefficient {
  task_count: number | null;
  people_count: number | null;
  tasks_per_person: number | null;
  mean_kkr: number | null;
  mean_person_hours: number | null;
}
export interface AccountingScore {
  assignment_id: string;
  score: number | null;
  late_zero_days?: number | null;
}
export interface AccountingRow extends AccountingScore {
  assignee: UserRef;
  hours: number | null;
  evaluation: -1 | 0 | 1 | 1.5 | null;
  excluded: boolean;
  comment: string | null;
  effective_completed_at: string | null;
  completion_overridden?: boolean;
  revision: number;
  is_current: boolean;
}
export interface AccountingDates {
  starts_at?: string | null;
  starts_all_day?: boolean;
  deadline_at?: string | null;
  deadline_all_day?: boolean;
}
export interface AccountingBatch extends AccountingDates {
  task_id: string;
  public_revision: number;
  revision: number;
  criteria: Criteria;
  closed_at: string | null;
  completion_at?: string | null;
  completion_min?: string | null;
  created_at?: string;
  season_closed: boolean;
  assigned_at: string;
  deadline_at: string | null;
  historical_entry?: boolean;
  assignments: AccountingRow[];
  capabilities: string[];
}
export interface AccountingSave {
  dates?: AccountingDates;
  expected_public_revision: number;
  expected_revision: number;
  criteria: Criteria;
  reason?: string;
  template_selection?: TemplateSelection;
  assignments: {
    assignment_id: string;
    expected_revision: number;
    hours: number | null;
    evaluation: -1 | 0 | 1 | 1.5 | null;
    excluded: boolean;
    effective_completed_at?: string;
    comment?: string | null;
  }[];
}
export interface AccountingPreview {
  completion_at?: string | null;
  assignments: AccountingScore[];
}
export interface KkrHistory {
  seasons: { season_id: string; title: string; state: string }[];
  rows: {
    participant_id: string;
    user: UserRef;
    group_number: string | null;
    cells: {
      season_id: string;
      rank: number | null;
      total_score: number | null;
      decisions: Decision[];
      preliminary: boolean;
    }[];
  }[];
}
export interface ReminderTiming {
  last_sent_at: string | null;
  next_allowed_at: string | null;
}
interface KkrControlTask {
  task_id: string;
  task_key: string | null;
  task_type: "task" | "epic";
  title: string;
}
export interface KkrControl {
  control_id: string;
  open_tasks: KkrControlTask[];
  title: string;
  source_kind: string;
  source_id: string;
  status: string;
  responsibles: UserRef[];
  missing_count: number;
  missing_tasks: (KkrControlTask & { missing_assignees: UserRef[] })[];
}
export interface EventKkrPerson {
  user: UserRef;
  roles: (
    | "event_leader"
    | "event_deputy"
    | "subevent_leader"
    | "subevent_deputy"
    | "organizer"
    | "subevent_hr"
  )[];
  task_count: number;
  hours: number | null;
  task_score: number;
  volunteer_score: number | null;
  head_merit_score: number | null;
  leadership_bonus_score: number;
  total_score: number;
}
export interface EventKkr {
  season_id: string;
  includes_volunteering: boolean;
  people: EventKkrPerson[];
  tasks?: ScopedKkrTask[];
}
export interface BlockKkrPerson {
  user: UserRef;
  category: "activist" | "junior" | null;
  task_count: number;
  hours: number | null;
  task_score: number;
  volunteer_score: number;
  master_bonus_score: number;
  deputy_bonus_score: number;
  total_score: number;
}
export interface ScopedKkrTask {
  can_edit: boolean;
  task_id: string;
  task_key: string | null;
  title: string;
  description: string;
  scope_kind: "block" | "subevent";
  terms: {
    starts_at: string;
    deadline_at: string | null;
    closed_at: string | null;
    scope_factor: number;
    criteria_factors: Partial<Record<keyof Criteria, number>>;
  } | null;
  assignments: {
    assignee: UserRef;
    effective_completed_at: string | null;
    hours: number | null;
    evaluation: number | null;
    score: number;
  }[];
  total_score: number;
}
export interface BlockKkr {
  block_id: string;
  season_id: string;
  people: BlockKkrPerson[];
  tasks: ScopedKkrTask[];
}
export const kkrApi = {
  event: (kind: "event" | "subevent", id: string) =>
    request<EventKkr>("get", `/${kind}s/${idPath(id)}/kkr`),
  block: (id: string, seasonId: string) =>
    request<BlockKkr>("get", `/blocks/${idPath(id)}/kkr`, undefined, { season_id: seasonId }),
  batch: (id: string) => request<AccountingBatch>("get", `/tasks/${idPath(id)}/accounting-batch`),
  saveBatch: (id: string, data: AccountingSave) =>
    request<AccountingBatch>("put", `/tasks/${idPath(id)}/accounting-batch`, data),
  previewBatch: (id: string, data: AccountingSave, signal?: AbortSignal) =>
    request<AccountingPreview>(
      "post",
      `/tasks/${idPath(id)}/accounting-batch/preview`,
      data,
      undefined,
      signal,
    ),
  statistics: (id: string) =>
    request<{ items: AccountingStatistic[]; preliminary: boolean }>(
      "get",
      `/seasons/${idPath(id)}/statistics`,
    ),
  coefficients: (id: string) =>
    request<{ items: Coefficient[] }>("get", `/seasons/${idPath(id)}/coefficients`),
  coefficient: (
    id: string,
    data: {
      source_kind: CoefficientKind;
      source_id: string;
      value: number;
      expected_revision: number;
      reason?: string;
      expected_summary_version?: number;
    },
  ) => request<Coefficient>("put", `/seasons/${idPath(id)}/coefficients`, data),
  formula: (id: string) => request<SeasonFormula>("get", `/seasons/${idPath(id)}/kkr-formula`),
  previewFormula: (id: string, data: FormulaPreview) =>
    request<FormulaImpact>("post", `/seasons/${idPath(id)}/kkr-formula/preview`, data),
  saveFormula: (
    id: string,
    data: FormulaPreview & { expected_summary_version: number; reason: string },
  ) => request<SeasonFormula>("put", `/seasons/${idPath(id)}/kkr-formula`, data),
  history: (params: { count: number; search?: string; block_id?: string; course?: string }) =>
    request<KkrHistory>("get", "/kkr/history", undefined, params),
  controls: (id: string, personal = false) =>
    request<{ items: KkrControl[]; capabilities: string[] }>(
      "get",
      `/seasons/${idPath(id)}/kkr-control${personal ? "?personal=true" : ""}`,
    ),
  reminderTiming: (id: string) =>
    request<ReminderTiming>("get", `/seasons/${idPath(id)}/kkr-control?timing_only=true`),
  remind: (id: string) =>
    request<ReminderTiming & { recipient_count: number }>(
      "post",
      `/seasons/${idPath(id)}/kkr-control/remind`,
      {},
    ),
};
