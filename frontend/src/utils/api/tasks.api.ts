import type {
  Task,
  TaskListPageResponse,
  TaskFacets,
  TaskStatusChange,
  TaskHistoryEvent,
  Page,
  TaskCreate,
  Assignment,
  Revision,
  RichText,
  TaskInputs,
  AssessmentInputs,
  Comment,
  UnresolvedAssignment,
  UnresolvedAssignmentPage,
  TaskPublicPatch,
  TaskLinkKind,
} from "./contract";
import { idPath, allPages as page, page as onePage, request } from "./request";

export interface TaskReminderSchedule {
  revision: number;
  days_before: number | null;
  due_at: string | null;
  sent_at: string | null;
}

export interface TaskMoveTarget {
  queue_id: string;
  name: string;
  key: string;
  scope_title: string | null;
  season_title: string | null;
}
/** Body of each assignment command, exactly as the server accepts it: extra keys are 422. */
export interface AssignmentCommands {
  start: Revision;
  resume: Revision;
  "request-help": Revision & { message?: RichText };
  submit: Revision & { text: RichText; links?: string[]; file_ids?: string[] };
  accept: Revision & { evaluation: 1 | 1.5; review_note?: string };
  "request-revision": Revision & { review_note: string };
  "not-complete": Revision & { evaluation: 0 | -1; reason: string };
  cancel: Revision & { reason: string };
}
export const tasksApi = {
  list: (params?: object) => page<Task>("/tasks", params),
  listPage: (params?: object, signal?: AbortSignal) => request<TaskListPageResponse>("get", "/tasks", undefined, params, signal),
  /** The scopes/assignees of GET /tasks for the same queue, season and scope selection. */
  facets: (params: { queue_id?: string; season_id?: string; scope_kind?: string; scope_id?: string }, signal?: AbortSignal) => request<TaskFacets>("get", "/tasks/facets", undefined, params, signal),
  changeStatus: (id: string, data: TaskStatusChange) => request<Task>("post", `/tasks/${idPath(id)}/status`, data),
  join: (id: string, data: Revision) => request<Task>("post", `/tasks/${idPath(id)}/join`, data),
  watch: (id: string, data: Revision) => request<Task>("post", `/tasks/${idPath(id)}/watch`, data),
  remindAssignees: (id: string, idempotencyKey: string) =>
    request<{ recipient_count: number }>("post", `/tasks/${idPath(id)}/reminders`, { idempotency_key: idempotencyKey }),
  reminderSchedule: (id: string, signal?: AbortSignal) =>
    request<TaskReminderSchedule>("get", `/tasks/${idPath(id)}/reminder-schedule`, undefined, undefined, signal),
  saveReminderSchedule: (id: string, data: Revision & { days_before: number | null }) =>
    request<TaskReminderSchedule>("put", `/tasks/${idPath(id)}/reminder-schedule`, data),
  unwatch: (id: string, data: Revision) => request<Task>("post", `/tasks/${idPath(id)}/unwatch`, data),
  removeAssignee: (id: string, userId: number, data: Revision) => request<Task>("post", `/tasks/${idPath(id)}/assignees/${idPath(userId)}/remove`, data),
  assign: (id: string, userId: number, data: Revision) => request<Task>("post", `/tasks/${idPath(id)}/assignees/${idPath(userId)}/add`, data),
  addWatcher: (id: string, userId: number, data: Revision) => request<Task>("post", `/tasks/${idPath(id)}/watchers/${idPath(userId)}/add`, data),
  removeWatcher: (id: string, userId: number, data: Revision) => request<Task>("post", `/tasks/${idPath(id)}/watchers/${idPath(userId)}/remove`, data),
  /** Marks one Markdown task marker of the description by its source offset: a JavaScript
   * string index (UTF-16 code units, an emoji counts twice), which the server maps itself. */
  descriptionChecklist: (id: string, data: Revision & { offset: number; checked: boolean }) => request<Task>("post", `/tasks/${idPath(id)}/description-checklist`, data),
  history: (id: string) => request<Page<TaskHistoryEvent>>("get", `/tasks/${idPath(id)}/history`),
  get: (id: string) => request<Task>("get", `/tasks/${idPath(id)}`),
  moveTargets: (id: string, signal?: AbortSignal) => request<TaskMoveTarget[]>("get", `/tasks/${idPath(id)}/move-targets`, undefined, undefined, signal),
  move: (id: string, data: Revision & { queue_id: string }) => request<Task>("post", `/tasks/${idPath(id)}/move`, data),
  create: (data: TaskCreate) => request<Task>("post", "/tasks", data),
  update: (
    id: string,
    data: Revision & TaskPublicPatch,
  ) => request<Task>("patch", `/tasks/${idPath(id)}`, data),
  correctStart: (id: string, data: Revision & { starts_at: string | null; starts_all_day: boolean; reason: string }) =>
    request<Task>("patch", `/tasks/${idPath(id)}/start-date`, data),
  setFavorite: (id: string, favorite: boolean) => request<Task>("post", `/tasks/${idPath(id)}/favorite`, { favorite }),
  toggleChecklist: (id: string, itemId: string, data: Revision & { checked: boolean }) => request<Task>("post", `/tasks/${idPath(id)}/checklist/${idPath(itemId)}/toggle`, data),
  addLink: (id: string, data: Revision & { target_task_id: string; kind: TaskLinkKind }) => request<Task>("post", `/tasks/${idPath(id)}/links`, data),
  removeLink: (id: string, linkId: string, data: Revision) => request<Task>("delete", `/tasks/${idPath(id)}/links/${idPath(linkId)}`, data),
  changeRelation: (id: string, data: Revision & { target_task_id: string; relation: "link" | "parent" | "child"; link_id?: string; kind: TaskLinkKind | "parent" | null }) =>
    request<Task>("patch", `/tasks/${idPath(id)}/relations`, data),
  command: <C extends keyof AssignmentCommands>(
    id: string,
    command: C,
    data: AssignmentCommands[C],
  ) =>
    request<Assignment>("post", `/assignments/${idPath(id)}/${command}`, data),
  /** One page (filters, cursor, include_total): the screen reads further pages on demand. */
  unresolved: (params?: object, signal?: AbortSignal): Promise<UnresolvedAssignmentPage> =>
    onePage<UnresolvedAssignment>("/assignments/unresolved", params, signal),
  reassign: (
    id: string,
    data: Revision & {
      new_assignee_user_id: number;
      hours: number;
      previous_outcome: "cancelled" | "not_completed";
      evaluation?: 0 | -1;
      reason: string;
    },
  ) =>
    request<{ previous_assignment: Assignment; assignment: Assignment }>(
      "post",
      `/assignments/${idPath(id)}/reassign`,
      data,
    ),
  inputs: (id: string) =>
    request<TaskInputs>("get", `/tasks/${idPath(id)}/assessment-inputs`),
  updateInputs: (
    id: string,
    data: Revision &
      Partial<Omit<TaskInputs, "task_id" | "capabilities" | "revision" | "public_revision">> & {
        expected_public_revision?: number;
        reason: string;
      },
  ) =>
    request<TaskInputs>(
      "patch",
      `/tasks/${idPath(id)}/assessment-inputs`,
      data,
    ),
  assessment: (id: string) =>
    request<AssessmentInputs>(
      "get",
      `/assignments/${idPath(id)}/assessment-inputs`,
    ),
  updateAssessment: (
    id: string,
    data: Revision &
      Partial<
        Pick<
          AssessmentInputs,
          "hours" | "evaluation" | "effective_completed_at"
        >
      > & { reason: string; template_selection?: { template_id: string; revision: number } },
  ) =>
    request<AssessmentInputs>(
      "patch",
      `/assignments/${idPath(id)}/assessment-inputs`,
      data,
    ),
  bulkHours: (
    items: { assignment_id: string; expected_revision: number }[],
    hours: number,
    reason: string,
  ) =>
    request<{ items: AssessmentInputs[] }>(
      "post",
      "/assessment-inputs/bulk-hours",
      { items, hours, reason },
    ),
  comments: (id: string) => page<Comment>(`/tasks/${idPath(id)}/comments`),
  comment: (id: string, content: RichText, mentioned_user_ids: number[] = [], file_ids?: string[], idempotency_key?: string) =>
    request<Comment>("post", `/tasks/${idPath(id)}/comments`, { content, mentioned_user_ids, ...(file_ids === undefined ? {} : {file_ids}), ...(idempotency_key ? { idempotency_key } : {}) }),
  editComment: (id: string, content: RichText, mentioned_user_ids: number[] = [], file_ids?: string[]) =>
    request<Comment>("patch", `/comments/${idPath(id)}`, { content, mentioned_user_ids, ...(file_ids === undefined ? {} : {file_ids}) }),
  /** Marks one task marker of a comment by its UTF-16 offset in the body the reader saw;
   * another current body is 409 comment_changed. The comment is not marked edited. */
  commentChecklist: (id: string, data: { expected_body: string; offset: number; checked: boolean }) =>
    request<Comment>("post", `/comments/${idPath(id)}/checklist`, data),
  /** Deletes for everyone, without a placeholder; the task history keeps who did it. */
  deleteComment: (id: string) => request<void>("delete", `/comments/${idPath(id)}`),
};
