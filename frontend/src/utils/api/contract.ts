import type { ChatAudienceSelection, TaskChatAnnouncement } from "./taskChat.types";
import type { JournalRender } from "./journal";
import type { BlockDeletionRequest } from "./blockLifecycle.types";
/** API 1.3. Public, assessment-input and calculated DTOs are deliberately separate. */
export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}
export interface Versioned {
  revision: number;
  capabilities: string[];
}
export interface Revision {
  expected_revision: number;
}
export interface RichText {
  format: "markdown";
  body: string;
}
export interface UserRef {
  user_id: number | null;
  display_name: string;
  avatar_url: string | null;
}
export interface ScopeRef {
  kind: "block" | "subevent" | "event" | "chair";
  id: string;
}
export type TaskScopeRef = ScopeRef | { kind: "queue"; id: string };
export interface FileRef {
  file_id: string;
  name: string;
  mime_type: string;
  size_bytes: number;
}
export interface RoleAssignment extends Versioned {
  role_assignment_id: string;
  user_id?: number;
  role: string;
  /** `site`: a site-wide grant (bot_maintainer, broadcaster), scope_id null (BOT_API.md). */
  scope_kind: "global" | "block" | "event" | "subevent" | "material" | "site";
  scope_id: string | null;
  principal_assignment_id?: string | null;
}
export interface Session {
  session_context?: string | null;
  user_id: number;
  account_state: "pending" | "active" | "archived";
  registration_status: "pending" | "approved" | "rejected";
  access_revision?: string;
  capabilities: string[];
  /** @deprecated Compatibility fields; permission checks use capabilities. */
  permissions?: string[];
  /** @deprecated Use capabilities and the dedicated leadership resource. */
  leadership?: { is_chair: boolean; is_deputy: boolean } | null;
  /** @deprecated Use capabilities. */
  super_user?: boolean;
  /** @deprecated Use capabilities. */
  admin?: boolean;
  /** @deprecated Use capabilities. */
  pgas_admin?: boolean;
  assignments?: RoleAssignment[];
  /** A temporary password is in use: it must be changed before any work (АВ-52). */
  password_change_required?: boolean;
  /** The VK link through HereBot (BOT_API.md, «Привязка VK»); null while the integration is
   *  off. An older server without stage 2 leaves it out, which reads as null. */
  bot_link?: SessionBotLink | null;
  /** The service (root) account for debugging (SERVICE_ACCOUNT.md): never offered as an assignee,
   *  watcher or any other person, and its refusals are explained. An older server leaves it out. */
  service_account?: boolean;
  /** First working session after the account's registration is approved. */
  site_tour_pending?: boolean;
}
/** The state of the VK link through HereBot: only `ok` meets the requirement. */
export type BotLinkState = "none" | "ok" | "messages_denied" | "token_missing" | "token_invalid";
/** The bot's last check of the user's VK token; `unknown` (VK did not answer) does not block. */
export type BotTokenStatus = "ok" | "missing" | "invalid" | "unknown";
export interface SessionBotLink {
  state: BotLinkState;
  /** The link is already mandatory: always for a pending account, from the deadline for an active one. */
  required: boolean;
  /** An active account is closed until the link is fixed. */
  blocked: boolean;
  /** BOT_LINK_DEADLINE for active accounts, or null without it. */
  deadline: string | null;
}
/** GET /bot-link/me. With the integration off: enabled false, the rest null or false. */
export interface BotLinkMe {
  enabled: boolean;
  state: BotLinkState | null;
  vk_user_id: number | null;
  messages_allowed: boolean | null;
  token_status: BotTokenStatus | null;
  linked_at: string | null;
  required: boolean;
  blocked: boolean;
  deadline: string | null;
  /** The dialog with the bot (BOT_VK_URL), or null without the setting. */
  bot_url: string | null;
  /** The expiry of the unused code, or null. */
  code_expires_at: string | null;
}
/** POST /bot-link/code: a new one-time code; it replaces the previous one. */
export interface BotLinkCode {
  code: string;
  expires_at: string;
  /** `<BOT_VK_URL>?ref=<code>`, or null without BOT_VK_URL. */
  link_url: string | null;
  /** «привязать ABCDE-FGHJK»: the command for the bot when `ref` did not arrive. */
  command: string;
}
/** A broadcast through HereBot (BOT_API.md, «Рассылки», stage 4): `sending` while recipients
 *  wait, `done` when none does, `cancelled` when stopped while some still waited. */
export type BroadcastState = "sending" | "done" | "cancelled";
/** Recipients in VK by state; only readers with `broadcast.send` get them. */
export interface BroadcastCounts {
  total: number;
  pending: number;
  sent: number;
  /** VK answered 901: messages from the community are not allowed. */
  denied: number;
  failed: number;
  cancelled: number;
  /** Not sent within 24 hours. */
  expired: number;
}
/** The bot console paused sending (BOT_API.md, «Пауза отправки»): when and by whom. */
export interface SendingPause {
  paused_at: string | null;
  /** null once that account was deleted by retention. */
  paused_by: UserRef | null;
}
/** BroadcastOut: GET /broadcasts/{id} for any active account, the list and the commands. */
export interface Broadcast {
  broadcast_id: string;
  text: string;
  /** null once the author's account was deleted by retention. */
  author: UserRef | null;
  created_at: string;
  state: BroadcastState;
  cancelled_at: string | null;
  /** null without the right to send broadcasts. */
  counts: BroadcastCounts | null;
  /** The console paused sending; only beside counts, while the broadcast is `sending`. */
  paused: SendingPause | null;
}
/** GET /broadcasts/audience: active accounts that get the site notice (the author excluded)
 *  and how many of them the broadcast reaches in VK. */
export interface BroadcastAudience {
  total: number;
  reachable: number;
  /** The console paused sending: a new broadcast waits in the queue. */
  paused: SendingPause | null;
}
/** POST /broadcasts: 1–4000 characters after trimming; the key is a UUID (GL-07). */
export interface BroadcastInput {
  text: string;
  idempotency_key: string;
}
/** PUT /broadcasts/senders/{user_id}. */
export interface BroadcastSenderChange {
  user_id: number;
  sender: boolean;
}
/** The bot's last heartbeat as it sent it (BOT_API.md, «POST /report»); the site keeps it as is. */
export interface BotHeartbeat {
  /** `2.3.0` a release, `2.3.0-3-gabc1234` a commit after it, `-dirty`, `-local`. */
  version: string;
  /** The short hash of the build, or "". */
  commit: string;
  started_at: string;
  interval_s: number;
  /** The bot's last report before it stops. */
  stopping: boolean;
  /** Seconds since the component's last health mark, as of the heartbeat; null without one. */
  components: Record<string, number | null>;
  longpoll_connected: boolean | null;
  /** `postgresql` or `sqlite`. */
  database: string;
  /** From the bot's database once a heartbeat; deliveries_* and broadcasts_* since its start.
   *  A counter the bot could not count is left out. */
  counters: Record<string, number | null>;
  /** Stage 5: the update channel as the bot reads it in `state/`; an older bot leaves it out. */
  updates?: BotUpdates | null;
}
/** `heartbeat.updates` (stage 5): every field null when its file is missing or unreadable.
 *  The site stores it unchecked, so a reader treats each value as possibly absent. */
export interface BotUpdates {
  /** `state/host`: updates through the bot allowed on the server (and a request format it reads). */
  remote: "on" | "off" | null;
  check: BotUpdateCheck | null;
  changelog: BotChangelog | null;
  job: BotUpdateJob | null;
}
/** `state/check`: the last check of the server. Empty strings stand for «none». */
export interface BotUpdateCheck {
  /** `available`, `up-to-date`, `major-available`, `blocked`, `dev-build`, `no-releases`, `error`. */
  status: string;
  checked_at: string | null;
  running: string;
  target: string;
  newer_major: string;
  blocked: string;
  previous: string;
  /** `bot`: a rollback through the bot is possible; `ssh`: only on the server. */
  rollback: string;
  /** Why the check failed: `network`, `denied`, `hostkey`. */
  error_kind: string;
}
/** `state/changelog`: the CHANGELOG of the available version, up to 8000 characters. */
export interface BotChangelog {
  version: string;
  from: string;
  truncated: boolean;
  text: string;
}
/** `state/job`: the current or last update or rollback on the server. */
export interface BotUpdateJob {
  id: string;
  source: string;
  action: string;
  /** Final: `ok`, `aborted`, `failed`, `inconclusive`, `interrupted`; else still going. */
  state: string;
  phase: string;
  reason: string;
  from: string;
  to: string;
  running: string;
  rolled_back: boolean;
  started_at: string | null;
  updated_at: string | null;
}
/** A group of the bot's log records of WARNING and above (BOT_API.md, «errors»). */
export interface BotLogError {
  fingerprint: string;
  level: string;
  logger: string;
  where: string;
  message: string;
  traceback: string | null;
  count: number;
  first_at: string;
  last_at: string;
}
/** GET /bot/console/status (stages 1 and 5). */
export interface BotConsoleStatus {
  /** The integration is on on the site. */
  enabled: boolean;
  /** Enabled, the last report recent enough and not the bot's goodbye. */
  online: boolean;
  last_seen_at: string | null;
  boot_id: string | null;
  heartbeat: BotHeartbeat | null;
  /** Up to 100 groups, the freshest first. */
  errors: BotLogError[];
  /** Stage 5: sending through the bot paused from the console. */
  paused: boolean;
  paused_at: string | null;
  paused_by: UserRef | null;
  /** VK deliveries and broadcast batches waiting to be sent. */
  queue: { deliveries: number; batches: number };
}
export type BotCommandKind = "restart" | "logs" | "updates_check" | "update" | "rollback";
/** `expired`: pending over 10 minutes or running over 30 without a result. */
export type BotCommandState = "pending" | "running" | "done" | "failed" | "unsupported" | "expired";
export type BotLogLevel = "DEBUG" | "INFO" | "WARNING" | "ERROR" | "CRITICAL";
/** `logs`: the last `lines` records (1–2000), not below `level`, with `contains` (1–100 characters). */
export interface BotLogsArgs {
  lines: number;
  level: BotLogLevel | null;
  contains: string | null;
}
/** `update`, `rollback`: the X.Y.Z the person saw (`check.target` or `check.previous`). */
export interface BotVersionArgs {
  version: string;
}
/** `restart`, `updates_check`. */
export type BotNoArgs = Record<never, never>;
export type BotCommandArgs = BotNoArgs | BotLogsArgs | BotVersionArgs;
/** POST /bot/console/commands; the key is a UUID (GL-07). */
export type BotCommandInput = { idempotency_key: string } & (
  | { kind: "restart" | "updates_check"; args: BotNoArgs }
  | { kind: "logs"; args: Partial<BotLogsArgs> }
  | { kind: "update" | "rollback"; args: BotVersionArgs });
/** CommandOut: the list gives `output` null; GET /bot/console/commands/{id} gives it. */
export interface BotCommand {
  command_id: string;
  kind: BotCommandKind;
  args: BotCommandArgs;
  state: BotCommandState;
  /** The bot's machine reason: `rate_limited`, `busy`, `disabled`, `stale`, `no_reply`, `no_log` … */
  code: string | null;
  /** The bot's words for a person. */
  message: string | null;
  /** null once the account was deleted by retention. */
  requested_by: UserRef | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  /** A `logs` output is kept for 24 hours. */
  has_output: boolean;
  output: string | null;
}
/** PUT /bot/maintainers/{user_id}. */
export interface BotMaintainerChange {
  user_id: number;
  maintainer: boolean;
}
/** Shown once to the chair or deputy who handed it out; never stored by the client. */
export interface TemporaryPassword {
  user_id: number;
  email: string;
  temporary_password: string;
}
export interface Leadership extends Versioned {
  chair: UserRef | null;
  deputies: UserRef[];
}
export interface Leader extends Versioned {
  role_assignment_id: string;
  user: UserRef;
  deputy_user_ids: number[];
  /** With include_deputies=true: the deputies in deputy_user_ids order, under the policy of `user`. */
  deputies?: UserRef[];
}
export type Category = "junior" | "activist";
export interface ParticipantCategory extends Versioned {
  user_id: number;
  category: Category;
}
export interface ParticipantCategoryBatch {
  items: ParticipantCategory[];
}
export interface RegistrationFields {
  gender?: import("./types").Gender;
  surname: string;
  name: string;
  patronymic: string | null;
  /** Explicit applicant decision; old missing data never implies consent. */
  no_patronymic: boolean;
  group_number: string;
  phone: string;
  email: string;
  tg: string;
  vk: string;
  /** null: not chosen yet (a VK application, decision 28); approval needs a choice. */
  funding: "budget" | "contract" | null;
  residence: string;
}
export interface RegistrationDecision {
  outcome: "approved" | "rejected";
  actor: UserRef | null;
  at: string | null;
}
export interface RegistrationApplication extends Versioned {
  user_id: number;
  status: "pending" | "approved" | "rejected";
  attempts_used: number;
  attempt_limit: 5;
  total_submissions: number;
  rejection_reason: string | null;
  fields: RegistrationFields;
  /** The applicant's VK link (stage 2); null while the integration is off. A pending
   *  application is ready for review only with all fields and state `ok`. */
  bot_link?: ApplicationBotLink | null;
  /** Saved decision of this submission; historical gaps are not reconstructed. */
  decision?: RegistrationDecision | null;
}
export interface ApplicationBotLink {
  state: BotLinkState;
  /** null while nothing is linked. */
  vk_user_id: number | null;
}
export interface BlockRequestIntake extends Versioned {
  paused: boolean;
  can_manage: boolean;
}

export interface BlockRequest extends Versioned {
  request_id: string;
  user: UserRef;
  block_id: string;
  state: "pending_hr" | "pending_block" | "approved" | "rejected" | "withdrawn";
  created_at: string;
  stage_entered_at: string;
  substitute_available_at: string | null;
  /** A closed request: when it was decided and, for a rejection, why (decision 16). */
  decided_at?: string | null;
  decision_reason?: string | null;
  approvals: {
    stage: "hr" | "block" | "manual" | "master_assignment";
    actor: UserRef | null;
    at: string | null;
    substitute: boolean;
  }[];
}
export interface BlockRef {
  block_id: string;
  name: string;
  avatar_url?: string | null;
}
export interface Block extends Versioned, BlockRef {
  archived_at?: string | null;
  deletion_request?: BlockDeletionRequest | null;
  block_id: string;
  name: string;
  is_hr: boolean;
  description: RichText;
  master: Leader | null;
  /** Scoped HR curator; this service role does not imply ordinary block membership. */
  hr?: UserRef | null;
  members: { user: UserRef; block_category: "junior" | "member" }[];
  guide_material_id: string | null;
  community_url: string | null;
}
export type SeasonState = "planned" | "open" | "summarizing" | "closed";
export interface Season extends Versioned {
  season_id: string;
  title: string;
  sequence_number: number;
  previous_season_id: string | null;
  type: "winter_spring" | "summer_autumn" | "autumn_winter";
  starts_at: string;
  ends_at: string;
  state: SeasonState;
  is_current: boolean;
}
export interface Event extends Versioned {
  all_day?: boolean;
  is_closed?: boolean;
  closed_at?: string | null;
  event_id: string;
  season_id: string;
  title: string;
  description: RichText;
  leaders: Leader[];
  report_series_id: string;
  starts_at: string | null;
  ends_at: string | null;
}
export interface Subevent extends Versioned {
  /** Explicit status of the parent event. Subevents have no separate close command. */
  event_closed?: boolean;
  /** The parent event's title for breadcrumbs, without rereading the event. */
  event_title?: string;
  starts_at?: string | null;
  ends_at?: string | null;
  all_day?: boolean;
  announcement?: RichText;
  working_access?: boolean;
  outside_parent_dates?: boolean;
  hr?: UserRef | null;
  organizers?: UserRef[];
  subevent_id: string;
  event_id: string;
  title: string;
  description: RichText;
  leaders: Leader[];
  organizer_user_ids: number[];
  report_series_id: string | null;
}
export interface ReportSeries {
  series_id: string;
  owner_kind: "event" | "subevent";
  title: string;
  parent_series_id: string | null;
}
/** GET /report-series/continuable: a series a new event (or a new subevent of the parent)
 *  may continue, with its latest instance the reader can open; null when there is none. */
export interface ContinuableSeries extends ReportSeries {
  latest: { title: string; season_id: string; season_title: string | null } | null;
}
/** The KKR criteria in the order of the owner's table (utils/kkrCriteria.ts names them). The
 *  server answers with exactly these keys: a missing one reads as false, an unknown one is dropped. */
export interface Criteria {
  unique: boolean;
  in_person: boolean;
  creative: boolean;
  external_communication: boolean;
  fixed_time: boolean;
}
export type AssignmentStatus =
  | "assigned"
  | "in_progress"
  | "help_required"
  | "submitted"
  | "accepted"
  | "needs_revision"
  | "not_completed"
  | "cancelled";
export interface Submission {
  submission_id: string;
  submitted_at: string;
  text: RichText;
  links: string[];
  files: FileRef[];
}
export interface Assignment extends Versioned {
  assignment_id: string;
  assignee: UserRef;
  status: AssignmentStatus;
  submissions: Submission[];
  assignee_unavailable_reason: "left_scope" | "archived" | null;
  review_note: string | null;
}
export interface TaskSubmission extends Submission {
  submitted_by?: UserRef | null;
}
export interface TaskQueueRef {
  queue_id: string;
  name: string;
  key: string;
}
export interface TaskQueue extends TaskQueueRef {
  /** Removed from the catalogue; retained tasks and existing grant revocation stay accessible. */
  deleted_at?: string;
  access: "granted" | "locked";
  capabilities: string[];
  can_request_access: boolean;
  access_request_status: "pending" | "approved" | "rejected" | "cancelled" | null;
  access_request_id?: string | null;
  access_request_revision?: number | null;
  scope?: ScopeRef | null;
  /** Detail/create/update only. The catalogue does not calculate candidates. */
  assignable_users?: TaskCreationCandidate[];
  /** First owner for compatibility. All principals in owners have equal rights. */
  owner?: UserRef | null;
  owners?: UserRef[];
  is_private?: boolean;
  revision?: number;
  created_at?: string | null;
  owner_unavailable?: boolean;
  /** Readers who see `scope` also see where the queue lives (owner 2026-11-08, В8): the
   *  team's title (null for an independent queue), the season of an event or subevent
   *  queue (a queue has no season of its own) and whether a task can be created now. */
  scope_title?: string | null;
  season?: TaskQueueSeason | null;
  /** Null for the service queues (KKR control, website support). */
  task_creation?: TaskQueueCreation | null;
}
export interface TaskQueueSeason {
  season_id: string;
  title: string;
  state: SeasonState;
}
/** Server decision for POST /tasks, including the state of the team and its season. */
export interface TaskQueueCreation {
  available: boolean;
  reason: "season_summarizing" | "season_closed" | "event_closed" | "no_open_season" | "no_season" | "team_missing" | "block_archived" | null;
}
export interface TaskQueueCatalog extends Page<TaskQueue> {
  can_create_queue?: boolean;
  create_scopes?: (ScopeRef & { title: string })[];
}
export interface TaskQueueAccessRequest extends Versioned {
  request_id: string;
  user: UserRef;
  message: string;
  access_granted?: boolean;
  status: "pending" | "approved" | "rejected" | "revoked" | "cancelled";
  created_at: string;
}
export interface TaskHistoryChange {
  field: string;
  label?: string;
  before: string | string[] | null;
  after: string | string[] | null;
  before_users?: UserRef[];
  after_users?: UserRef[];
}
export interface TaskHistoryEvent {
  event_id: string;
  kind: string;
  created_at: string;
  actor: UserRef | null;
  description: string;
  changes?: TaskHistoryChange[];
  from_status?: AssignmentStatus | TaskPublicStatus | null;
  to_status?: AssignmentStatus | TaskPublicStatus | null;
}
export interface TaskMentionRequest {
  request_id:string;task_id:string;task_key:string|null;target:UserRef|null;requested_by:UserRef|null;
  /** "cancelled": its comment was deleted before a decision. A pending request moves to another live comment that still calls the person. */
  comment_id:string|null;status:"pending"|"approved"|"rejected"|"cancelled";created_at:string;revision:number;capabilities:string[];
}
/** A person offered by GET /tasks/{id}/mention-candidates. */
export interface TaskCandidate extends UserRef {
  /** Reads the task already, or the actor approves access: assigning is accepted. */
  can_assign: boolean;
}
export type TaskPublicStatus = "open" | "in_progress" | "completed" | "closed" | "cancelled";
export type TaskType = "task" | "backlog" | "epic";
export type TaskPriority = "low" | "normal" | "high" | "urgent";
export interface TaskChecklistItem { item_id: string; text: string; checked: boolean }
export interface TaskChecklistInput { item_id?: string; text: string; checked: boolean }
export interface TrackerTaskRef {
  task_id: string; task_key: string; title: string; status: TaskPublicStatus;
  deadline_at: string | null; starts_at: string | null; task_type: TaskType;
  can_manage_relation?: boolean;
}
export type TaskLinkKind = "related" | "blocks" | "blocked_by" | "epic" | "epic_member";
export interface TaskLink { link_id: string; kind: TaskLinkKind; task: TrackerTaskRef; managed?: boolean }
export interface TaskPlanning {
  task_type: TaskType; priority: TaskPriority; starts_at?: string | null;
  starts_all_day?: boolean;
}
export interface TaskPublicPatch extends Partial<TaskPlanning> {
  /** Initial season assignment for a block task; later moves use season corrections. */
  season_id?: string | null;
  title?: string; description?: RichText; file_ids?: string[]; parent_task_id?: string | null;
  checklist?: TaskChecklistInput[];
}
export interface Task extends Versioned {
  chat_announcement?: TaskChatAnnouncement | null;
  task_type?: TaskType;
  priority?: TaskPriority;
  starts_at?: string | null;
  starts_all_day?: boolean;
  deadline_all_day?: boolean;
  is_favorite?: boolean;
  checklist?: TaskChecklistItem[];
  links?: TaskLink[];
  children?: TrackerTaskRef[];
  task_id: string;
  season_id: string | null;
  scope: TaskScopeRef;
  title: string;
  description: RichText;
  deadline_at: string | null;
  assignments: Assignment[];
  assignees?: UserRef[];
  watchers?: UserRef[];
  allowed_statuses?: TaskPublicStatus[];
  task_key?: string;
  /** readable: the queue page opens for this user; a reader of one task may not read its queue. */
  queue?: TaskQueueRef & { readable?: boolean };
  parent_task?: Pick<TrackerTaskRef, "task_id" | "task_key" | "title"> & Partial<TrackerTaskRef> | null;
  parent_task_id?: string | null;
  parent_task_unavailable?: boolean;
  status?: TaskPublicStatus;
  created_by?: UserRef | null;
  created_at?: string;
  updated_at?: string | null;
  closed_at?: string | null;
  scope_title?: string;
  scope_avatar_url?: string | null;
  attachments?: FileRef[];
  submissions?: TaskSubmission[];
  legacy_status_conflict?: boolean;
  legacy_mixed_statuses?: boolean;
}
export interface TaskListPageResponse extends Page<Task> {
  total?: number;
  scopes?: (ScopeRef & { title: string })[];
  assignees?: UserRef[];
}
/** GET /tasks/facets: the list facets of one selection, for the open filter panel. */
export interface TaskFacets {
  scopes: (ScopeRef & { title: string })[];
  assignees: UserRef[];
}
/** GET /task-queues/create-access: some catalogue queue offers create_task. */
export interface TaskCreateAccess {
  can_create_task: boolean;
}
/** An assignee may be invited to one ticket without being eligible as a watcher. */
export interface TaskCreationCandidate extends UserRef {
  can_watch?: boolean;
}
/** null means a member may only select themselves. */
export interface FirstTaskContext {
  title: string;
  season_id: string | null;
  assignable_users: TaskCreationCandidate[] | null;
  can_record_historical_task: boolean;
}
export interface TaskStatusChange extends Revision {
  /** Atomically assign the first season when closing a block task. */
  season_id?: string | null;
  status: TaskPublicStatus | AssignmentStatus;
  message?: RichText;
  text?: RichText;
  links?: string[];
  file_ids?: string[];
  evaluation?: -1 | 0 | 1 | 1.5;
  evaluations?: { assignment_id: string; evaluation: -1 | 0 | 1 | 1.5 }[];
  review_note?: string;
  reason?: string;
}
export interface UnresolvedAssignment {
  assignment: Assignment;
  task_id: string;
  task_title: string;
  season_id: string | null;
  scope: ScopeRef;
  deadline_at: string | null;
  scope_title?: string;
  scope_avatar_url?: string | null;
  /** Public task status; the accounting dialog opens only for a closed task. */
  task_status?: TaskPublicStatus | null;
}
/** GET /assignments/unresolved: one keyset page; `total` (all matching rows) with include_total. */
export interface UnresolvedAssignmentPage extends Page<UnresolvedAssignment> {
  total?: number;
}
export interface TaskInputs extends Versioned {
  task_id: string;
  assigned_at: string;
  starts_at: string | null;
  starts_all_day: boolean;
  deadline_at: string | null;
  deadline_all_day: boolean;
  criteria: Criteria;
  public_revision: number;
}
export interface AssessmentInputs extends Versioned {
  workflow_revision?: number | null;
  workflow_status?: AssignmentStatus | null;
  assignment_id: string;
  /** With include_task_ids=true on /assessments: the task when the reader may open it. */
  task_id?: string | null;
  hours: number | null;
  evaluation: -1 | 0 | 1 | 1.5 | null;
  effective_completed_at: string | null;
}
export type SourceKind =
  | "block_task"
  | "subevent_task"
  | "event_task"
  | "chair_task"
  | "head_merit"
  | "chair_merit"
  | "block_volunteer"
  | "subevent_volunteer"
  | "master_bonus"
  | "block_deputy_bonus"
  | "subevent_leader_bonus"
  | "subevent_deputy_bonus";
export interface Contribution {
  contribution_id: string;
  season_id: string;
  participant_id: string;
  user: UserRef;
  source_kind: SourceKind;
  source_id: string;
  source_title: string;
  score: number | null;
  calculation_version: string;
  assignment_inputs?: AssessmentInputs | null;
  merit_id?: string | null;
  bonus_id?: string | null;
  capabilities: string[];
}
export interface MeritCreate {
  season_id: string;
  source_kind:
    | "head_merit"
    | "chair_merit"
    | "block_volunteer"
    | "subevent_volunteer";
  event_id?: string | null;
  scope?: ScopeRef | null;
  title: string;
  description: RichText;
  assigned_at: string;
  deadline_at: string;
  criteria: Criteria;
  recipients: {
    user_id: number;
    hours: number;
    evaluation: -1 | 0 | 1 | 1.5;
    completed_at: string | null;
  }[];
  reason?: string;
}
/** GET /merits/contexts: the merit forms' scopes with only their merit capabilities. */
export interface MeritContexts {
  blocks: (BlockRef & { avatar_url: string | null; capabilities: string[] })[];
  events: { event_id: string; season_id: string; title: string; capabilities: string[] }[];
  subevents: { subevent_id: string; event_id: string; title: string; capabilities: string[] }[];
}
/** The fields PATCH /merits/{id} accepts: kind, season and scope are fixed at creation. */
export type MeritPatch = Pick<MeritCreate, "title" | "description" | "assigned_at" | "deadline_at" | "criteria" | "recipients">;
export interface Merit extends MeritCreate, Versioned {
  reason: string;
  merit_id: string;
  created_by: UserRef;
  created_at: string;
}
export type HistoryTargetKind = "task" | "assignment" | "merit" | "season" | "block" | "event" | "subevent" | "leadership";
/** One changed value of a history entry; before/after keep the recorded shape (a recipient is {user, hours, …}). */
export interface HistoryChange { field: string; label: string; before: unknown; after: unknown; before_users?: UserRef[]; after_users?: UserRef[] }
/** GET /history: one recorded version of an object; a hidden version keeps no changes or reason. */
export interface HistoryEntry {
  id: string; source_kind: "activity" | "audit"; source_id: string; target: { kind: HistoryTargetKind; id: string };
  changed_by: UserRef; created_at: string; description: string; changes: HistoryChange[]; reason: string | null;
  hidden: boolean; hidden_by: UserRef | null; hidden_at: string | null; revision: number; can_hide: boolean;
}
/** The team a merit record counts for: `id` is the stable block id of a block, null for the chair, as is `title`. */
export interface MeritTeam { kind: "chair" | "block" | "event" | "subevent"; id: string | null; title: string | null }
/** GET /merits/history (B9, owner 2026-11-08): one edit of a season's merit record, as GET /history shows it. */
export interface MeritJournalItem {
  entry: HistoryEntry;
  merit: { merit_id: string; title: string; source_kind: MeritCreate["source_kind"]; team: MeritTeam };
}
/** A page of the journal; `total` edits in `records` distinct records count every page. */
export interface MeritJournalPage extends Page<MeritJournalItem> { total: number; records: number }
export type Decision = "golden_red_bull" | "kick_warning" | "kick" | "nice";
export interface SummaryRow {
  participant_id: string;
  user: UserRef;
  group_number: string;
  category: Category;
  blocks: { block_id: string; name: string }[];
  is_master: boolean;
  is_archived: boolean;
  source_scores: {
    source_kind: SourceKind;
    source_id: string;
    title: string;
    score: number;
  }[];
  total_score: number;
  evaluated_task_count: number;
  rank: number;
  previous_rank: number | null;
  decisions: Decision[];
  previous_decisions: Decision[];
}
export interface SeasonAnalyticsTotals {
  completed_tasks: number | null;
  credited_hours: number | null;
  kkr: number | null;
}
export interface SeasonAnalyticsBasis {
  kind: "current_ledger" | "approved_snapshot" | "unavailable";
  version: number | null;
  approved_at: string | null;
}
export interface SeasonAnalytics {
  season: Pick<Season, "season_id" | "title" | "state" | "starts_at" | "ends_at">;
  as_of: string;
  basis: SeasonAnalyticsBasis;
  filters: { participant_id: string | null; block_id: string | null };
  participants: { participant_id: string; user: UserRef }[];
  blocks: { block_id: string; name: string }[];
  totals: SeasonAnalyticsTotals;
  weekly: (SeasonAnalyticsTotals & { starts_on: string })[];
  unallocated: SeasonAnalyticsTotals & { contribution_count: number | null };
  source_breakdown: { source_kind: SourceKind | "unallocated"; kkr: number | null; contribution_count: number | null }[];
  season_comparison: {
    season_id: string; title: string; state: Season["state"]; starts_at: string; ends_at: string;
    basis: SeasonAnalyticsBasis; totals: SeasonAnalyticsTotals;
  }[];
  coverage: {
    accepted_assignments: number | null; missing_hours_assignments: number | null;
    undated_accepted_assignments: number | null; undated_contributions: number | null; notes: string[];
  };
}
export interface SeasonSummary {
  season_id: string;
  state: "draft" | "approved";
  version: number;
  approved_at: string | null;
  rows: SummaryRow[];
  capabilities: string[];
}
export interface SummaryVersionMetadata {
  version: number;
  changed_by: UserRef;
  changed_at: string;
  reason: string;
  previous_summary_version: number | null;
}
export interface SummaryVersionSnapshot extends SummaryVersionMetadata {
  summary: SeasonSummary;
  contributions: Pick<Contribution, "contribution_id" | "participant_id" | "source_kind" | "source_id" | "source_title" | "score" | "calculation_version">[];
  master_bonuses: Pick<MasterBonus, "bonus_id" | "recipient_participant_id" | "basis" | "amount" | "calculation_version">[];
}
export interface MasterBonus {
  bonus_id: string;
  season_id: string;
  block_id: string;
  recipient_participant_id: string | null;
  recipient: UserRef | null;
  eligible_organizer_count: number;
  amount: number;
  basis: {
    participant_id: string;
    user: UserRef;
    member_task_score: number;
    included: boolean;
    exclusion: "master" | "non_positive" | null;
  }[];
  calculation_version: "master_bonus_v1";
  is_final?: boolean;
}
export interface Report extends Versioned {
  report_id: string;
  owner_kind: "event" | "subevent";
  owner_id: string;
  report_series_id: string;
  season_id: string;
  kind: "regular" | "final";
  title: string;
  content: RichText;
  files: FileRef[];
  draft_title?: string;
  draft_content?: RichText;
  draft_files?: FileRef[];
  state: "draft" | "published";
  published_at: string | null;
  published_version: number | null;
  /** The owner event's or subevent's title, to name and link it. */
  owner_title?: string;
}
export interface ReportVersion {
  report_id: string;
  version: number;
  title: string;
  content: RichText;
  files: FileRef[];
  published_at: string;
  published_by: UserRef;
}
/** Guides alone opt in to checked HTML inserts; ordinary RichText stays Markdown. */
export interface GuideNode {
  tag: string;
  text: string;
  attrs: {
    classes?: string[];
    href?: string;
    src?: string;
    alt?: string;
    width?: number;
    height?: number;
    scope?: "row" | "col" | "rowgroup" | "colgroup";
    colspan?: number;
    rowspan?: number;
    start?: number;
    value?: number;
    anchor?: string;
  };
  children: GuideNode[];
}
export interface GuideDiagnostic { block_id: string | null; line: number; code: string; message: string }
export interface GuideRender {
  schema_version: number;
  policy_version: number;
  source_hash: string;
  blocks: { id: string; source: string; nodes: GuideNode[]; text: string }[];
  diagnostics: GuideDiagnostic[];
  file_ids: string[];
}
export interface MaterialText {
  format: "markdown" | "markdown-embeds-v1" | "journal-v1";
  body: string;
  render?: GuideRender | JournalRender | null;
}
export interface Material extends Versioned {
  deleted_at?: string | null;
  placeholder?: boolean;
  community_url?: string | null;
  editor_user_ids?: number[];
  material_id: string;
  kind: string;
  /** Catalogue placement only; ownership, format and permissions stay authoritative. */
  catalog_section?: "guide" | "general" | null;
  owner_block_id: string | null;
  title: string;
  description: string;
  original_link: string | null;
  published_content: MaterialText | null;
  draft_content?: MaterialText;
  draft_metadata?: { title: string; description: string; original_link: string | null };
  /** Editors only: the stored text with file:<id> links, never signed URLs. */
  source_content?: MaterialText;
  /** Block guides only: "block" reads to the block and the chair's team, "everyone" to all. */
  audience?: "block" | "everyone" | "leadership";
  /** When the readers' version was published; null for older publications. */
  published_at?: string | null;
}
export interface Comment {
  comment_id: string;
  revision: number;
  attachments: FileRef[];
  task_id: string;
  author: UserRef;
  content: RichText;
  created_at: string;
  updated_at: string | null;
  history?: { content: RichText; edited_at: string; attachments?: FileRef[] }[];
  capabilities: string[];
  /** Safe current identities for canonical local profile links; never an access grant. */
  mentioned_users?: UserRef[];
}
export interface Meeting extends Versioned {
  meeting_id: string;
  owner_kind: "event" | "subevent";
  owner_id: string;
  title: string;
  starts_at: string;
  join_url: string;
}
/** A child team's announcement readable by the actor (GET /events/{id}/meetings). */
export interface TeamMeeting {
  subevent_id: string;
  subevent_title: string;
  meeting: Meeting;
}
export interface Target {
  kind: string;
  id: string;
}
export interface Notification {
  id: string;
  kind: string;
  text: string;
  created_at: string;
  read_at: string | null;
  target: Target | null;
  /** Only `service_login` and `service_login_failed`; null for other kinds, absent from an older server. */
  details?: NotificationDetails | null;
}
/** The facts of a service-account sign-in notice (owner 2026-11-08, item 25, variant Б): its moment,
 *  IP, short browser summary and, for failed attempts in a row, their number. No User-Agent. */
export interface NotificationDetails {
  at: string | null;
  ip: string | null;
  browser: string | null;
  failures: number | null;
}
export interface CalendarItem {
  all_day?: boolean;
  task_key?: string | null;
  scope?: TaskScopeRef | null;
  queue?: { queue_id: string; name: string; key: string } | null;
  status?: TaskPublicStatus | AssignmentStatus | null;
  event_id?: string | null;
  id: string;
  season_id: string | null;
  kind: "task_deadline" | "meeting" | "event";
  title: string;
  starts_at: string;
  ends_at: string | null;
  target: Target;
}
export interface Dashboard {
  my_tasks: Task[];
  upcoming_meetings: Meeting[];
  my_blocks: Block[];
  my_events: Event[];
  actionable_requests: BlockRequest[];
  unresolved_assignments: UnresolvedAssignment[];
  unread_notification_count: number;
  /** Waiting registrations; 0 without review_registrations (A-ROL-21). */
  pending_registration_count: number;
}
export type ParticipationRole = "member" | "master" | "deputy_master" | "block_hr" | "event_leader" | "event_deputy" | "subevent_leader" | "subevent_deputy" | "organizer" | "subevent_hr";
export interface TeamShortcut {
  team_id: string;
  kind: "block" | "event" | "subevent";
  subevent_id?: string;
  title?: string;
  queues: TaskQueueRef[];
  kkr: boolean;
  tasks: boolean;
}
export interface Participation {
  shortcuts?: TeamShortcut[];
  blocks: { block_id: string; name: string; roles: ParticipationRole[] }[];
  events: { event_id: string; title: string; season_id: string; roles: ParticipationRole[] }[];
}
export interface UploadIntent {
  file_id: string;
  upload_url: string;
  method: string;
  headers: Record<string, string>;
  expires_at: string;
}
export interface UploadIntentCreate {
  owner_kind: string;
  owner_id?: string;
  purpose: string;
  name: string;
  mime_type: string;
  size_bytes: number;
}
export interface AvatarPreset {
  preset_id: string;
  title: string;
  image_url: string;
}
export interface FormerProfile {
  user_id: number;
  surname: string;
  name: string;
  patronymic: string | null;
  tg: string;
  vk: string;
  avatar_url: string | null;
  achievements: { title: string; description: string; icon: string; issued_at: string }[];
}
export interface FormerContact {
  contact_id: string;
  profile_user_id?: number | null;
  revision: number;
  capabilities: string[];
  surname: string;
  name: string;
  patronymic?: string | null;
  phone?: string;
  email?: string;
  tg: string;
  vk: string;
  participation_periods?: { from_year: number; to_year: number }[];
}
export interface ArchivedAccount {
  user_id: number;
  display_name: string;
  archived_at: string;
  master_conflicts?: { block_id: string; block_name?: string; current_master: UserRef }[];
  /** restore_account: absent for a deputy chair unless the viewer is the chair (PE-01). */
  capabilities?: string[];
}
export interface TaskCreate {
  chat_announcement?: { enabled: boolean; binding_revision: number; audience?: ChatAudienceSelection } | null;
  initial_link?: { source_task_id: string; expected_revision: number; kind: TaskLinkKind };
  task_type?: TaskType;
  priority?: TaskPriority;
  starts_at?: string | null;
  starts_all_day?: boolean;
  deadline_all_day?: boolean;
  historical_entry?: boolean;
  checklist?: TaskChecklistInput[];
  queue_id?: string;
  parent_task_id?: string | null;
  season_id?: string | null;
  scope?: ScopeRef;
  title: string;
  description: RichText;
  deadline_at: string | null;
  criteria?: Criteria;
  assignees?: { user_id: number; hours?: number }[];
  watcher_user_ids?: number[];
  file_ids?: string[];
  /** A UUID: a repeat with the same key returns the task created by the first request. */
  idempotency_key?: string;
}
export interface SeasonBlocker {
  kind:
    | "unfinished_assignment"
    | "missing_assessment"
    | "missing_final_report"
    | "previous_season_not_closed";
  owner_kind: string;
  owner_id: string;
  /** Technical English; the screen builds its line from kind, subject and assignee. */
  title: string;
  subject?: string | null;
  assignee?: string | null;
  /** The task of a readable assignment blocker (readiness with include_task_ids=true). */
  task_id?: string | null;
}
export interface SeasonReadiness {
  ready: boolean;
  blockers: SeasonBlocker[];
  revision: number;
}
export const richText = (body = ""): RichText => ({ format: "markdown", body });
export const emptyCriteria = (): Criteria => ({
  unique: false,
  in_person: false,
  creative: false,
  external_communication: false,
  fixed_time: false,
});
