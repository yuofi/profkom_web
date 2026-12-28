import { moscowInput, seasonLimit, toTaskDateUtc } from "../utils/dates";
import { meritDateError } from "../utils/meritDates";
import { isFeedbackQueue, isReservedQueue } from "../utils/feedbackQueues";
/** Development/test transport. Synthetic state is discarded on reload; no KKR calculations. */
import { guideCollection } from "./guideCollection";
import { KKR_GUIDE_MATERIAL_ID, kkrPracticeRoles } from "../components/Workspace/siteTourLaunch";
import { publicStatus } from "../pages/Workspace/trackerStatus";
import axios, { type AxiosRequestConfig } from "axios";
import MockAdapter from "axios-mock-adapter";
import { api } from "../utils/api";
import { createFixtures, mockBotLinkDeadline, mockNow, mockVkId, type MockRole } from "./fixtures";
import { profileFeatureMock } from "./profileFeatures";
import { broadcastMock } from "./broadcasts";
import { botConsoleMock } from "./botConsole";
import { meritJournalMock } from "./meritJournal";
import { blockLifecycleMock } from "./blockLifecycle";
import { normalizeTelegram, normalizeVk, registrationFieldsSchema } from "../utils/contactFields";
import { criteriaFactors, criteriaKeys } from "../utils/kkrCriteria";
import type { AccountingSave, BlockKkr, BlockKkrPerson } from "../utils/api/kkr.api";
import {
  emptyCriteria,
  richText,
  type AssignmentStatus,
  type Block,
  type UserRef,
  type TaskPublicStatus,
  type Event,
  type Subevent,
  type Task,
  type ScopeRef,
  type TaskInputs,
  type TaskHistoryEvent,
  type TaskHistoryChange,
  type TaskQueue,
  type TaskQueueCatalog,
  type TaskQueueAccessRequest,
  type TaskQueueCreation,
  type TaskChecklistItem,
  type TaskLinkKind,
  type TrackerTaskRef,
  type TaskMentionRequest,
  type Comment,
  type Report,
  type ReportSeries,
  type ReportVersion,
  type Material,
  type FileRef,
  type Meeting,
  type Merit,
  type Decision,
  type Season,
  type SeasonBlocker,
  type SeasonAnalytics,
  type SummaryVersionSnapshot,
  type ParticipationRole,
  type CalendarItem,
  type BotLinkMe,
  type BotLinkState,
  type BotTokenStatus,
} from "../utils/api/contract";

/** The demo's VK link through the bot: by role (pending — not linked), or chosen in the picker. */
export type MockBotScenario = "ok" | "none" | "denied" | "blocked" | "off";
type Reply = [number, unknown];
type Body = Record<string, unknown>;
const fail = (
  status: number,
  code: string,
  message: string,
  fields?: object,
): Reply => [status, { detail: { code, message, fields } }];
const list = <T>(items: T[]): Reply => [200, { items, next_cursor: null }];
const mockReportSeries: ReportSeries[] = [
  { series_id: "series-event-1", owner_kind: "event", title: "День математика", parent_series_id: null },
  { series_id: "series-sub-1", owner_kind: "subevent", title: "Лекции и встречи", parent_series_id: "series-event-1" },
];
const dataOf = (config: AxiosRequestConfig): Body =>
  typeof config.data === "string"
    ? (JSON.parse(config.data) as Body)
    : ((config.data ?? {}) as Body);
const clone = <T>(value: T): T => structuredClone(value);
/** Synthetic points for the demo accounting UI. */
const demoScore = (hours: number | null, evaluation: number | null, excluded = false) =>
  excluded || hours === null || !Number.isFinite(hours) || hours < 0 || evaluation === null ? null : Math.round(hours * evaluation * 100) / 100;

/** As on the server: a command accepts exactly its own fields besides expected_revision. */
const extraInputs = (data: Body, accepted: string[]): Reply | undefined => {
  const extra = Object.keys(data).filter((key) => key !== "expected_revision" && !accepted.includes(key));
  return extra.length
    ? fail(422, "invalid_input", "Проверьте поля формы", {
        errors: extra.map((key) => ({ loc: ["body", key], msg: "Extra inputs are not permitted" })),
      })
    : undefined;
};
const publicSubmission = (text: unknown) =>
  typeof text === "object" && text
    ? (text as ReturnType<typeof richText>)
    : richText(String(text ?? ""));

const afterEnd = (end: string, ...dates: (string | null | undefined)[]) =>
  dates.some(date => date && Date.parse(date) > seasonLimit(end));

const savedMeritIssue = (merits: Merit[], season: Pick<Season, "starts_at" | "ends_at">) => {
  const outside = merits.find(merit => meritDateError(merit, season));
  if (outside) return fail(422, "merit_season_dates", "Проверьте даты работы", { subject: outside.title });
};

const eventAfterEnd = (end: string, event: Event | Subevent) => {
  const last = event.ends_at ?? event.starts_at;
  const finish = event.all_day && last
    ? toTaskDateUtc(moscowInput(last).slice(0, 10), true, true)
    : event.ends_at;
  return afterEnd(end, event.starts_at, finish);
};

export function installMockTransport(
  role: MockRole = "organizer",
  options: {
    delay?: number;
    scenario?: "normal" | "empty" | "error" | "conflict";
    now?: string;
    bot?: MockBotScenario;
    guideDocuments?: import("../utils/api/types").PgasEntryOut[];
  } = {},
) {
  const state = createFixtures(role);
  const blockLifecycle = blockLifecycleMock(state, role);
  const blockRequestIntake = { paused: false, revision: 1, can_manage: role === "hr" };
  const commentLinks = (body: string) => {
    const prose = body.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*$/gm, "").replace(/^(?: {4}|\t).*$/gm, "").replace(/(`+)[\s\S]*?\1(?!`)/g, "");
    return [...prose.matchAll(/(?<!!|\\)\[(?:\\.|[^\]\\\n])*\]\(\/contacts\/([1-9][0-9]*)\)/g)];
  };
  const commentMentions = (body: string) => {
    const ids = new Set(commentLinks(body).map(match => Number(match[1])));
    return clone(state.people.filter(person => person.user_id !== null && ids.has(person.user_id)));
  };
  /** A comment as the reader sees it. Like tracker.can_comment on the server: every reader of its
   *  task edits, ticks and deletes any comment (owner 2026-11-08, V4/V5); the routes check the reading. */
  const commentView = (comment: Comment): Comment => clone({ ...comment, mentioned_users: commentMentions(comment.content.body),
    capabilities: state.session.account_state === "active" ? ["edit_comment", "toggle_comment_checklist", "delete_comment"] : [] });
  // As task_comments._label: the checklist item as plain text, up to 80 characters.
  const checklistLabel = (line: string) => {
    const kept: string[] = [];
    // A backslash escape or a code span is literal text: set it aside first.
    let text = line.replace(/\uE000[0-9]+\uE001/g, "").replace(/\\([!-/:-@[-`{-~])|(`+)(.+?)(?<!`)\2(?!`)/gu, (_match, escaped?: string, _fence?: string, code?: string) => {
      kept.push(escaped ?? (code!.trim() || code!));
      return `\uE000${kept.length - 1}\uE001`;
    });
    text = text.replace(/!?\[((?:\\.|[^\]\\\n])*)\]\((?:[^()\n]|\([^()\n]*\))*\)/gu, "$1").replace(/<((?:https?|mailto):[^>\s]*)>/gu, "$1");
    for (let pass = 0; pass < 3; pass++) text = text.replace(/(\*\*|__|~~)(?=\S)(.+?)(?<=\S)\1/gu, "$2");
    text = text.replace(/(?<![\p{L}\p{N}_*])\*(?=\S)(.+?)(?<=\S)\*(?![\p{L}\p{N}_*])|(?<![\p{L}\p{N}_])_(?=\S)(.+?)(?<=\S)_(?![\p{L}\p{N}_])/gu, (_match, star?: string, underscore?: string) => star ?? underscore ?? "");
    const chars = [...text.replace(/\uE000([0-9]+)\uE001/g, (_match, index: string) => kept[Number(index)]).split(/\s+/).filter(Boolean).join(" ")];
    return (chars.length > 80 ? chars.slice(0, 79).join("").trimEnd() + "…" : chars.join("")) || "без текста";
  };

  const profileFeatures = profileFeatureMock(state, () => taskHistory);
  if (options.scenario === "empty") {
    state.tasks = [];
    state.events = [];
    state.subevents = [];
    state.blocks = [];
    state.reports = [];
    state.meetings = [];
    state.materials = [];
    state.notifications = [];
    state.requests = [];
    state.former = [];
    state.archived = [];
    state.comments = [];
    state.summary.rows = [];
  }
  const adapter = new MockAdapter(api, { delayResponse: options.delay ?? 100 });
  const uploads = new MockAdapter(axios);
  const files = new Map<
    string,
    FileRef & { complete: boolean; uploaded: boolean; owner_kind?: string; owner_id?: string; purpose?: string; uploaded_by_user_id?: number }
  >();
  const deletedComments: Comment[] = [];
  const commentFiles=(ids:unknown,taskId:string,previous:FileRef[]=[]):FileRef[]|null=>{
    if(!Array.isArray(ids)||ids.length>100||new Set(ids).size!==ids.length)return null;
    const result:FileRef[]=[];
    for(const id of ids){
      if(typeof id!=="string")return null;
      const kept=previous.find(file=>file.file_id===id);if(kept){result.push(clone(kept));continue;}
      const file=files.get(id);if(!file?.complete||file.owner_kind!=="task"||file.owner_id!==taskId||file.purpose!=="comment"||file.uploaded_by_user_id!==state.session.user_id||deletedComments.some(comment=>comment.attachments.some(item=>item.file_id===id)))return null;
      result.push({file_id:file.file_id,name:file.name,mime_type:file.mime_type,size_bytes:file.size_bytes});
    }
    return result;
  };
  const accountingComments = new Map<string, string>();
  const historicalTasks = new Set<string>();
  const taskInputs = new Map<string, TaskInputs>([
    [state.inputs.task_id, state.inputs],
  ]);
  const legacyMaterialIds = new Map(state.materials.map((material, index) => [index + 1, material.material_id]));
  const materialWriteCapabilities = ["edit_material", "publish_material", "delete_material", "edit_html_material", "edit_audience"];
  const materialChair = () => state.chair || role === "chair-deputy" || state.session.service_account;
  const leadsTeam = (leader: Block["master"]) =>
    leader?.user.user_id === state.session.user_id || !!leader?.deputy_user_ids.includes(state.session.user_id);
  const activeEvent = (event: Event) =>
    state.seasons.some((season) => season.season_id === event.season_id && season.state !== "closed");
  const readsLeadershipMaterials = () => materialChair() ||
    state.blocks.some(block => !block.archived_at && leadsTeam(block.master)) ||
    state.events.some(event => activeEvent(event) && (
      event.leaders.some(leadsTeam) ||
      state.subevents.some(sub => sub.event_id === event.event_id && sub.leaders.some(leadsTeam))
    ));
  const materialOwner = (material: Material) => state.blocks.find(block => block.block_id === material.owner_block_id);
  const materialCapabilities = (material: Material) => {
    const assigned = material.editor_user_ids?.includes(state.session.user_id);
    const guide = material.kind === "guide" && !!material.owner_block_id;
    const owner = materialOwner(material);
    const leadsOwner = !!owner && !owner.archived_at && leadsTeam(owner.master);
    if (material.audience === "leadership" && !readsLeadershipMaterials() ||
        guide && !materialChair() && (owner?.archived_at || (!leadsOwner && !assigned))) {
      return material.capabilities.filter(capability => !materialWriteCapabilities.includes(capability));
    }
    if (leadsOwner || assigned) {
      return [...new Set([...material.capabilities, "edit_material", "publish_material", "delete_material", ...(guide ? ["edit_audience"] : [])])];
    }
    return material.capabilities;
  };
  const readsMaterial = (material: Material) => {
    if (materialCapabilities(material).includes("edit_material")) return true;
    if (!material.published_content) return !!materialChair();
    if (material.material_id === KKR_GUIDE_MATERIAL_ID && kkrPracticeRoles(state.session).length) return true;
    if (material.audience === "leadership") return readsLeadershipMaterials();
    if (material.kind !== "guide" || !material.owner_block_id || material.audience === "everyone") return true;
    const owner = materialOwner(material);
    return !!(materialChair() || leadsTeam(owner?.master ?? null) ||
      owner?.members.some(member => member.user.user_id === state.session.user_id));
  };
  const snapshot = (r: Report): ReportVersion => ({
    report_id: r.report_id,
    version: r.published_version!,
    title: r.title,
    content: clone(r.content),
    files: clone(r.files),
    published_at: r.published_at!,
    published_by: clone(state.user),
  });
  const versions = new Map<string, ReportVersion[]>(
    state.reports
      .filter((r) => r.published_version)
      .map((r) => [r.report_id, [snapshot(r)]]),
  );
  const summaries = new Map(
    state.seasons.map((s) => [
      s.season_id,
      { ...clone(state.summary), season_id: s.season_id },
    ]),
  );
  const summaryVersions = new Map<string, SummaryVersionSnapshot[]>();
  const rememberSummary = (seasonId: string, reason: string) => {
    const summary = summaries.get(seasonId)!;
    const history = summaryVersions.get(seasonId) ?? [];
    if (history.some(v => v.version === summary.version)) return;
    history.unshift({ version: summary.version, changed_by: clone(state.user), changed_at: mockNow,
      reason, previous_summary_version: null,
      summary: { ...clone(summary), capabilities: ["view_summary"] },
      contributions: summary.rows.flatMap(row => row.source_scores.map((c, index) => ({
        contribution_id: `${row.participant_id}-${index}`, participant_id: row.participant_id,
        source_kind: c.source_kind, source_id: c.source_id, source_title: c.title, score: c.score, calculation_version: "fixture_v1",
      }))), master_bonuses: [] });
    summaryVersions.set(seasonId, history);
  };
  const pgasAdmins = new Set<number>([102]);
  const categories = new Map(
    state.people.map((p) => [
      p.user_id,
      {
        user_id: p.user_id!,
        category: "junior" as "junior" | "activist",
        revision: 1,
        capabilities: state.global ? ["edit_participant_category"] : [],
      },
    ]),
  );
  const canArchive = (uid: number) => state.session.capabilities.includes("archive_account")
    && uid !== leadership.chair.user_id
    && (state.chair || (uid !== state.session.user_id && !leadership.deputies.some(person => person.user_id === uid)));
  const categoryRead = (item: { user_id: number; capabilities: string[] }) => ({ ...clone(item), capabilities: [...item.capabilities, ...(canArchive(item.user_id) ? ["archive_account"] : [])] });
  const queueApplication = {
    ...clone(state.registration),
    user_id: 105,
    status: "pending" as typeof state.registration.status,
    capabilities: ["approve_registration", "reject_registration", "reset_registration_limit"],
    fields: { ...clone(state.registration.fields), patronymic: null, no_patronymic: true },
    // A ready application: the applicant has linked the bot (stage 2).
    bot_link: { state: "ok" as BotLinkState, vk_user_id: mockVkId(105) } as typeof state.registration.bot_link,
  };
  // The VK link (BOT_API.md, «Привязка VK»). A code is «used by the bot» after a few polls.
  const pendingAccount = state.session.account_state === "pending";
  const scenario = options.bot ?? (pendingAccount ? "none" : "ok");
  const linkedAtStart = scenario === "ok" || scenario === "denied";
  const bot = {
    enabled: scenario !== "off" && state.session.account_state !== "archived",
    state: (scenario === "ok" ? "ok" : scenario === "denied" ? "messages_denied" : "none") as BotLinkState,
    vk_user_id: (linkedAtStart ? mockVkId(state.session.user_id) : null) as number | null,
    messages_allowed: (linkedAtStart ? scenario === "ok" : null) as boolean | null,
    token_status: (linkedAtStart ? "ok" : null) as BotTokenStatus | null,
    linked_at: (linkedAtStart ? mockNow : null) as string | null,
    // «Срок прошёл»: the deadline is behind, an active account without the link is closed.
    deadline: scenario === "blocked" ? "2026-11-01T00:00:00+03:00" : mockBotLinkDeadline,
    overdue: scenario === "blocked",
    bot_url: "https://vk.me/profkom_demo_bot" as string | null,
    code: null as { code: string; expires_at: string } | null,
    polls: 0,
    /** How many reads of /bot-link/me pass before the synthetic bot confirms the code. */
    confirmAfterPolls: 2,
    issued: [] as number[],
  };
  const botLinkView = () => {
    const required = pendingAccount || bot.overdue;
    return { state: bot.state, required, blocked: !pendingAccount && required && bot.state !== "ok", deadline: bot.deadline };
  };
  const syncBot = () => {
    state.session.bot_link = bot.enabled ? botLinkView() : null;
    state.registration.bot_link = bot.enabled ? { state: bot.state, vk_user_id: bot.vk_user_id } : null;
    if (!bot.enabled) queueApplication.bot_link = null;
  };
  syncBot();
  // A linked account has had VK on for «трекер» and «заявки» since its first link (stage 3).
  if (linkedAtStart && bot.enabled) profileFeatures.linkVk(true);
  // The bot console (stage 5): the demo's integration switch; the server's requests need the reader's VK.
  const botConsole = botConsoleMock(state, () => bot.enabled, () => bot.vk_user_id !== null);
  if (options.scenario === "empty") { botConsole.store.commands = [];botConsole.store.errors = [];botConsole.store.maintainers = []; }
  // Broadcasts (stage 4): the same switch turns the audience and sending off; the console's pause holds them.
  const broadcasts = broadcastMock(state, () => bot.enabled, botConsole.pause);
  if (options.scenario === "empty") { broadcasts.store.items = [];broadcasts.store.senders = []; }
  const liveCode = () => bot.code && Date.parse(bot.code.expires_at) > Date.now() ? bot.code : null;
  const botMe = (): BotLinkMe => bot.enabled
    ? { enabled: true, vk_user_id: bot.vk_user_id, messages_allowed: bot.messages_allowed, token_status: bot.token_status, linked_at: bot.linked_at, ...botLinkView(), bot_url: bot.bot_url, code_expires_at: liveCode()?.expires_at ?? null }
    : { enabled: false, state: null, vk_user_id: null, messages_allowed: null, token_status: null, linked_at: null, required: false, blocked: false, deadline: null, bot_url: null, code_expires_at: null };
  const confirmBotCode = () => {
    const first = bot.linked_at === null;
    Object.assign(bot, { state: "ok", vk_user_id: mockVkId(state.session.user_id), messages_allowed: true, token_status: "ok", linked_at: new Date().toISOString(), code: null, polls: 0 });
    syncBot();
    if (first) profileFeatures.linkVk();
  };
  const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  // Only personal participation includes HR curation. Public profiles keep membership roles.
  const participantTeams = (uid: number, { includeBlockHr = false } = {}) => ({
    blocks: state.blocks.flatMap(block => {
      if (block.archived_at) return [];
      const roles: ParticipationRole[] = [];
      const master = block.master?.user.user_id === uid;
      if (master) roles.push("master");
      if (block.master?.deputy_user_ids.includes(uid)) roles.push("deputy_master");
      if (!master && block.members.some(member => member.user.user_id === uid)) roles.push("member");
      if (includeBlockHr && block.hr?.user_id === uid) roles.push("block_hr");
      return roles.length ? [{ block_id: block.block_id, name: block.name, roles }] : [];
    }),
    events: state.events.flatMap(event => {
      if (state.seasons.find(season => season.season_id === event.season_id)?.state === "closed") return [];
      const roles: ParticipationRole[] = [];
      if (event.leaders.some(leader => leader.user.user_id === uid)) roles.push("event_leader");
      if (event.leaders.some(leader => leader.deputy_user_ids.includes(uid))) roles.push("event_deputy");
      for (const subevent of state.subevents.filter(item => item.event_id === event.event_id)) {
        const responsible = subevent.leaders.some(leader => leader.user.user_id === uid);
        if (responsible) roles.push("subevent_leader");
        if (subevent.leaders.some(leader => leader.deputy_user_ids.includes(uid))) roles.push("subevent_deputy");
        if (!responsible && subevent.organizer_user_ids.includes(uid)) roles.push("organizer");
        if (subevent.hr?.user_id === uid) roles.push("subevent_hr");
      }
      return roles.length ? [{ event_id: event.event_id, title: event.title, season_id: event.season_id, roles: [...new Set(roles)] }] : [];
    }),
  });
  const demoMasterBonus = {
    block_id: "block-info",
    recipient_participant_id: "participant-102",
    recipient: state.people[1],
    amount: 2.5,
  };
  const requestCapabilities = (r: (typeof state.requests)[number]) => {
    if (!["pending_hr", "pending_block"].includes(r.state)) return [];
    const expired =
      !!r.substitute_available_at &&
      Date.parse(options.now ?? mockNow) >=
        Date.parse(r.substitute_available_at);
    const substitute = (state.chair || role === "chair-deputy") && expired;
    return [
      ...(r.user.user_id === state.session.user_id ? ["withdraw_request"] : []),
      ...(r.state === "pending_hr"
        ? role === "hr" || substitute
          ? ["hr_review_request"]
          : []
        : state.blocks.find((b) => b.block_id === r.block_id)?.master?.user
              .user_id === state.session.user_id || substitute
          ? ["block_review_request"]
          : []),
    ];
  };
  const isProfcomMember = (uid: number | null) =>
    uid === state.session.user_id ? state.profile.in_profcom : true;
  const approveOpenRequest = (blockId: string, uid: number, stage: "manual" | "master_assignment") => {
    const pending = state.requests.find(r => r.block_id === blockId && r.user.user_id === uid &&
      (r.state === "pending_hr" || r.state === "pending_block"));
    if (!pending) return;
    pending.state = "approved";
    pending.revision++;
    pending.capabilities = [];
    pending.substitute_available_at = null;
    pending.decided_at = options.now ?? mockNow;
    const actor = state.session.service_account
      ? { user_id: null, display_name: "Сервисный аккаунт", avatar_url: null }
      : clone(state.user);
    pending.approvals.push({ stage, actor, at: pending.decided_at, substitute: false });
  };
  const visibleReport = (report: Report) => {
    const r = clone(report);
    r.owner_title = (report.owner_kind === "event" ? state.events.find(event => event.event_id === report.owner_id)?.title : state.subevents.find(sub => sub.subevent_id === report.owner_id)?.title) ?? "";
    if (!r.capabilities.includes("edit_report")) {
      delete r.draft_title;
      delete r.draft_content;
      delete r.draft_files;
    }
    return r;
  };
  const readsSubevent = (id: string) =>
    state.eventManager ||
    state.global ||  // the HR master reads every subevent too (УВ-4)
    state.subevents.some(
      (s) =>
        s.subevent_id === id &&
        (s.organizer_user_ids.includes(state.session.user_id) ||
          s.leaders.some(
            (l) =>
              l.user.user_id === state.session.user_id ||
              l.deputy_user_ids.includes(state.session.user_id),
          )),
    );
  const chairTeam = role === "chair" || role === "chair-deputy";
  const seasonClosed = (event: Event) => state.seasons.some(s => s.season_id === event.season_id && s.state === "closed");
  const eventFor = (scope: { kind: string; id: string }) => {
    const id = scope.kind === "event" ? scope.id : scope.kind === "subevent"
      ? state.subevents.find(sub => sub.subevent_id === scope.id)?.event_id : undefined;
    return id ? state.events.find(event => event.event_id === id) : undefined;
  };
  const closedEvent = () => fail(403, "forbidden", "Мероприятие закрыто");
  const duplicateSeries = () => fail(409, "subevent_series_used", "Серия уже занята");
  const parentOf = (item: Event | Subevent) =>
    "season_id" in item ? item : state.events.find(event => event.event_id === item.event_id);
  const eventView = <T extends Event | Subevent>(source: T): T => {
    const item = clone(source);
    const event = parentOf(item);
    if (!event) return item;
    const archived = seasonClosed(event);
    if ("subevent_id" in item) item.event_closed = !!event.is_closed;
    if (archived) item.capabilities = item.capabilities.filter(c => c === "view_event_kkr");
    else {
      if (item.capabilities.includes("create_task") && !item.capabilities.includes("view_tasks"))
        item.capabilities.push("view_tasks");
      if (event.is_closed) {
        const restricted = ["create_task", "create_subevent"];
        restricted.push("edit_meeting", "delete_meeting", "manage_chat", "edit_event", "edit_subevent", "manage_leaders", "manage_deputies",
          "manage_organizers", "assign_subevent_hr", "create_volunteer_merit", "create_head_merit");
        item.capabilities = [...item.capabilities.filter(c => !restricted.includes(c)), "event_read_only"];
      }
      if (chairTeam && "season_id" in item && item.capabilities.some(c => c === "close_event" || c === "reopen_event")) {
        item.capabilities = item.capabilities.filter(c => c !== "close_event" && c !== "reopen_event");
        item.capabilities.push(event.is_closed ? "reopen_event" : "close_event");
      }
    }
    if (archived || event.is_closed) {
      for (const leader of item.leaders) leader.capabilities = leader.capabilities.filter(c => c !== "manage_deputies");
    }
    return item;
  };
  const publicSubevent = (sub: Subevent): Subevent => {
    sub = eventView(sub);
    const working = readsSubevent(sub.subevent_id) || sub.hr?.user_id === state.session.user_id;
    return { ...clone(sub), event_title: state.events.find(event => event.event_id === sub.event_id)?.title ?? "", starts_at: sub.starts_at ?? null, ends_at: sub.ends_at ?? null,
      announcement: sub.announcement ?? richText(""), all_day: sub.all_day ?? false, working_access: working,
      organizers: sub.organizer_user_ids.flatMap(uid => { const person = state.people.find(person => person.user_id === uid);return person ? [person] : []; }),
      description: working ? sub.description : richText(""), report_series_id: working ? sub.report_series_id : null,
      capabilities: working ? sub.capabilities : [] };
  };
  /** include_deputies=true: each leader also carries its deputies as user references. */
  const withDeputies = <T extends { leaders: Event["leaders"] }>(item: T, url: URL): T =>
    url.searchParams.get("include_deputies") === "true"
      ? { ...item, leaders: item.leaders.map(leader => ({ ...leader, deputies: leader.deputy_user_ids.map(uid => clone(state.people.find(person => person.user_id === uid) ?? { user_id: null, display_name: "Участник", avatar_url: null })) })) }
      : item;
  const taskFacets = () => ({
    scopes: [...new Map(state.tasks.filter(readsTask).map(task => [`${task.scope.kind}:${task.scope.id}`, { ...task.scope, title: task.scope_title ?? "Команда" }])).values()],
    assignees: clone(state.people),
  });
  const readsEvent = (id: string) =>
    state.eventManager ||
    state.subevents.some(
      (s) => s.event_id === id && readsSubevent(s.subevent_id),
    );
  const readsScopeTask = (task: Task) =>
    task.scope.kind === "subevent"
      ? readsSubevent(task.scope.id)
      : state.chair ||
        role === "chair-deputy" ||
        state.blocks.some(
          (b) =>
            b.block_id === task.scope.id &&
            (b.members.some((m) => m.user.user_id === state.session.user_id) ||
              b.hr?.user_id === state.session.user_id ||
              b.master?.user.user_id === state.session.user_id ||
              b.master?.deputy_user_ids.includes(state.session.user_id)),
        );
  const queueRequests: (TaskQueueAccessRequest & { queue_id: string })[] = [];
  // As on the server (GL-07): a create repeated with its key returns the first result.
  const requestKeys=new Map<string,{body:string;owner:number;result:()=>unknown}>();
  const repeated=(data:Body,context:string):Reply|undefined=>{const key=data.idempotency_key;if(key===undefined)return undefined;if(typeof key!=="string"||!/^[0-9a-f-]{36}$/i.test(key))return fail(422,"invalid_input","Проверьте поля формы");const known=requestKeys.get(key);if(!known)return undefined;const {idempotency_key:_key,...body}=data;void _key;return known.owner===state.session.user_id&&known.body===context+JSON.stringify(body)?[200,clone(known.result())]:fail(409,"duplicate_request_key","Idempotency key has already been used");};
  const rememberKey=(data:Body,context:string,result:()=>unknown)=>{if(typeof data.idempotency_key!=="string")return;const {idempotency_key:_key,...body}=data;void _key;requestKeys.set(data.idempotency_key,{body:context+JSON.stringify(body),owner:state.session.user_id,result});};
  const mentionRequests:TaskMentionRequest[]=[];const taskGrants=new Map<string,Set<number>>();
  const trackerAdmin = ["chair", "chair-deputy", "hr", "hr-deputy"].includes(role);
  const queueCreateScopes = (): NonNullable<TaskQueueCatalog["create_scopes"]> => {
    if (state.session.account_state !== "active" || state.session.registration_status !== "approved") return [];
    const all = state.chair || role === "chair-deputy", uid = state.session.user_id;
    const leads = (leaders: Event["leaders"]) => leaders.some(leader => leader.user.user_id === uid || leader.deputy_user_ids.includes(uid));
    const eventLead = (id: string) => state.events.some(event => event.event_id === id && leads(event.leaders));
    return [
      ...(all ? [{ kind: "chair" as const, id: "chair", title: "Председатель" }] : []),
      ...state.events.filter(event => !event.is_closed && !seasonClosed(event) && (all || leads(event.leaders))).map(event => ({ kind: "event" as const, id: event.event_id, title: event.title })),
      ...state.blocks.filter(block => !block.archived_at && (all || block.master && leads([block.master]))).map(block => ({ kind: "block" as const, id: block.block_id, title: block.name })),
      ...state.subevents.filter(sub => state.events.some(event => event.event_id === sub.event_id && !event.is_closed && !seasonClosed(event))
        && (all || leads(sub.leaders) || eventLead(sub.event_id))).map(sub => ({ kind: "subevent" as const, id: sub.subevent_id, title: sub.title })),
    ];
  };
  const ownsQueue = (queue?: TaskQueue, uid = state.session.user_id) =>
    !!queue && (queue.owners?.some(person => person.user_id === uid) ?? (queue.owner?.user_id === uid));
  const readsQueue = (queue: TaskQueue) => trackerAdmin || ownsQueue(queue) || queueRequests.some(r => r.queue_id === queue.queue_id && r.user.user_id === state.session.user_id && r.status === "approved") || (!queue.scope || readsScopeTask({ scope: queue.scope } as Task)) && !queue.is_private;
  const readsTask = (task: Task) => !!taskGrants.get(task.task_id)?.has(state.session.user_id) || (task.queue && state.queues.some(q => q.queue_id === task.queue!.queue_id) ? readsQueue(state.queues.find(q => q.queue_id === task.queue!.queue_id)!) : trackerAdmin || readsScopeTask(task));
  /** The queue's team, its event season and the creation rule of POST /tasks (owner 2026-11-08, В8). */
  const queuePlace = (queue: TaskQueue): Pick<TaskQueue, "scope_title" | "season" | "task_creation"> => {
    const states = new Set(state.seasons.map(season => season.state)), creation = (reason: TaskQueueCreation["reason"]): TaskQueueCreation => ({ available: reason === null, reason });
    const service = isReservedQueue(queue.key), scope = queue.scope;
    const place = (scope_title: string | null, season: TaskQueue["season"], reason: TaskQueueCreation["reason"]) => ({ scope_title, season, task_creation: service ? null : creation(reason) });
    if (!scope) return place(null, null, states.has("planned") || states.has("open") ? null : "no_season");
    if (scope.kind === "chair") return place("Работа председателя", null, states.has("open") ? null : "no_open_season");
    if (scope.kind === "block") { const block = state.blocks.find(item => item.block_id === scope.id);return place(block?.name ?? null, null, !block ? "team_missing" : block.archived_at ? "block_archived" : null); }
    const sub = scope.kind === "subevent" ? state.subevents.find(item => item.subevent_id === scope.id) : undefined;
    const event = state.events.find(item => item.event_id === (scope.kind === "event" ? scope.id : sub?.event_id)), season = state.seasons.find(item => item.season_id === event?.season_id);
    const title = scope.kind === "event" ? event?.title : sub?.title;
    if (!title || !season) return place(title ?? null, null, "team_missing");
    return place(title, { season_id: season.season_id, title: season.title, state: season.state },
      season.state === "closed" ? "season_closed" : event?.is_closed ? "event_closed"
        : season.state === "summarizing" ? "season_summarizing" : null);
  };
  const visibleQueue = (queue: TaskQueue, includeAssignable = true): TaskQueue => {
    const own = queueRequests.filter(r => r.queue_id === queue.queue_id && r.user.user_id === state.session.user_id).at(-1);
    const access_request_status = own?.status === "revoked" ? null : own?.status ?? null;
    const frozen = queue.scope && eventFor(queue.scope)?.is_closed;
    if (!readsQueue(queue)) return { queue_id: queue.queue_id, name: queue.name, key: queue.key, access: "locked", capabilities: !frozen && access_request_status === "pending" ? ["cancel_queue_access_request"] : [], can_request_access: !frozen && access_request_status !== "pending", access_request_status, access_request_id: own?.request_id ?? null, access_request_revision: own?.revision ?? null };
    const result: TaskQueue = { ...clone(queue), access: "granted", can_request_access: false, access_request_status, capabilities: [...new Set([...queue.capabilities, "create_task"])], ...((state.manager || queue.key === "TRAIN") && queue.scope ? { assignable_users: clone(state.people), capabilities: [...new Set([...queue.capabilities, "create_task", "assign_task_others"])] } : {}), ...queuePlace(queue) };
    if (queue.owners && !isFeedbackQueue(queue.key) && queue.key !== "KKR") {
      const managed = result.capabilities.filter(cap => cap !== "manage_queue" && cap !== "view_queue_requests");
      result.capabilities = ownsQueue(queue) ? [...managed, "manage_queue", "view_queue_requests"] : managed;
    }
    if (isFeedbackQueue(queue.key)) {
      result.capabilities = result.capabilities.filter(cap => cap !== "create_task" && cap !== "assign_task_others");
      delete result.assignable_users;
    } else if (!includeAssignable) delete result.assignable_users;
    if (frozen) {
      result.capabilities = result.capabilities.filter(cap => cap === "view_queue_requests");
      result.task_creation = null;
      delete result.assignable_users;
    }
    return result;
  };
  /** The refusal of a queue the reader may not open: its read and its task list say the same. */
  const queueRefusal = (queue: TaskQueue): Reply => { const locked = visibleQueue(queue);return fail(403, "queue_access_required", "Нет доступа к очереди", { queue: { queue_id: queue.queue_id, name: queue.name, key: queue.key }, can_request_access: locked.can_request_access, access_request_status: locked.access_request_status, access_request_id: locked.access_request_id, access_request_revision: locked.access_request_revision }); };
  let sequence = 10;
  let leadership = {
    chair: state.people[3],
    deputies: [state.people[4]],
    revision: 1,
    capabilities: state.chair
      ? ["transfer_chair", "manage_chair_deputies"]
      : [],
  };
  function teamOwners(kind: string, scopeId: string) {
    if (kind === "chair") return [leadership.chair];
    const master = kind === "block" && state.blocks.find(block => block.block_id === scopeId)?.master;
    if (master) return [master.user];
    const leaders = kind === "subevent"
      ? state.subevents.find(item => item.subevent_id === scopeId)?.leaders
      : state.events.find(item => kind === "event" && item.event_id === scopeId)?.leaders;
    if (leaders?.length) return leaders.map(row => row.user).sort((a, b) => Number(a.user_id) - Number(b.user_id));
    return [state.blocks.find(block => block.is_hr && !block.archived_at && block.master)?.master?.user ?? leadership.chair];
  }
  function syncTeamOwners(kind?: string, scopeId?: string) {
    for (const queue of state.queues) {
      const scope = queue.scope;
      if (!scope || isFeedbackQueue(queue.key) || queue.key === "KKR") continue;
      if (kind && (scope.kind !== kind || (scopeId && scope.id !== scopeId))) continue;
      const owners = teamOwners(scope.kind, scope.id);
      if (owners[0].user_id !== queue.owner?.user_id) queue.revision = (queue.revision ?? 1) + 1;
      queue.owners = clone(owners);
      queue.owner = queue.owners[0];
    }
  }
  const id = (prefix: string) => `${prefix}-${++sequence}`;
  const mentionSources = new Map<string, Set<string>>();
  function syncMentions(task: Task, comment: Comment, recipients: number[], body?: string) {
    const linked = new Map<string, number>();
    if (body !== undefined) {
      for (const [token] of commentLinks(body)) linked.set(token, (linked.get(token) ?? 0) + 1);
    }
    const removed = new Set<number>();
    for (const [token, uid] of commentLinks(comment.content.body)) {
      const remaining = linked.get(token) ?? 0;
      if (remaining === 0) removed.add(Number(uid));
      else linked.set(token, remaining - 1);
    }
    const retained = new Set(commentLinks(comment.content.body).map(match => Number(match[1])));
    for (const row of mentionRequests) {
      if (row.task_id !== task.task_id || row.status !== "pending") continue;
      const sources = mentionSources.get(row.request_id), uid = row.target?.user_id;
      if (!sources?.has(comment.comment_id) || !uid || recipients.includes(uid)) continue;
      if (body === comment.content.body || (body !== undefined && retained.has(uid) && !removed.has(uid))) continue;
      sources.delete(comment.comment_id);
      if (row.comment_id !== comment.comment_id) continue;
      row.revision++;
      const next = sources.values().next().value;
      if (next) row.comment_id = next;
      else { row.status = "cancelled"; row.capabilities = []; }
    }
    for (const uid of new Set(recipients)) {
      if (taskGrants.get(task.task_id)?.has(uid)) continue;
      let row = mentionRequests.find(entry => entry.task_id === task.task_id && entry.target?.user_id === uid && entry.status === "pending");
      if (!row) {
        row = {
          request_id: id("mention"), task_id: task.task_id, task_key: task.task_key ?? null,
          target: clone(state.people.find(person => person.user_id === uid)!), requested_by: clone(state.user),
          comment_id: comment.comment_id, status: "pending", created_at: mockNow, revision: 1,
          capabilities: ["approve_task_mention", "reject_task_mention"],
        };
        mentionRequests.push(row);
        mentionSources.set(row.request_id, new Set());
      }
      mentionSources.get(row.request_id)!.add(comment.comment_id);
    }
  }
  const changed = <T extends { revision: number }>(item: T) => {
    item.revision++;
    return [200, clone(item)] as Reply;
  };
  const mismatch = (data: Body, item: { revision: number }) =>
    data.expected_revision !== undefined &&
    data.expected_revision !== item.revision;
  const conflict = () =>
    fail(
      409,
      "revision_conflict",
      "Данные изменились. Обновите страницу и повторите действие.",
    );
  const denied = () => fail(403, "forbidden", "Действие недоступно");
  // Dates of a task are moved by the chair, deputies and HR master only (УВ-5).
  const kkrGlobal = () => state.global || role === "hr-deputy" && state.session.account_state === "active" && state.session.capabilities.includes("view_summary");
  const inputsCaps = () => ["edit_assessment_inputs", ...(kkrGlobal() ? ["edit_assessment_dates"] : [])];
  const seasonBlockers = (season: Season): SeasonBlocker[] => {
    const blockers: SeasonBlocker[] = [];
    const previous = state.seasons.find(item => item.season_id === season.previous_season_id);
    if (previous && previous.state !== "closed") blockers.push({ kind: "previous_season_not_closed", owner_kind: "season", owner_id: previous.season_id, title: "Previous season not closed", subject: previous.title });
    for (const task of state.tasks.filter(item => item.season_id === season.season_id && item.scope.kind !== "queue")) {
      for (const assignment of task.assignments) {
        const inputs = state.assessments.find(item => item.assignment_id === assignment.assignment_id);
        const status = inputs?.workflow_status ?? assignment.status;
        const kind = !["accepted", "not_completed", "cancelled"].includes(status) ? "unfinished_assignment"
          : ["accepted", "not_completed"].includes(status) && (inputs?.evaluation == null || status === "accepted" && inputs.hours == null) ? "missing_assessment" : null;
        if (kind) blockers.push({ kind, owner_kind: "assignment", owner_id: assignment.assignment_id, title: task.title, subject: task.title, assignee: assignment.assignee.display_name, task_id: task.task_id });
      }
    }
    const events = state.events.filter(event => event.season_id === season.season_id);
    const owners = [...events.map(event => ({ kind: "event", id: event.event_id, title: event.title })),
      ...state.subevents.filter(sub => events.some(event => event.event_id === sub.event_id)).map(sub => ({ kind: "subevent", id: sub.subevent_id, title: sub.title }))];
    for (const owner of owners) if (!state.reports.some(report => report.owner_kind === owner.kind && report.owner_id === owner.id && report.kind === "final" && report.state === "published")) blockers.push({ kind: "missing_final_report", owner_kind: owner.kind, owner_id: owner.id, title: owner.title, subject: owner.title });
    return blockers;
  };
  const liveSeason = (id?: string | null) => !id || state.seasons.some(season => season.season_id === id && season.state !== "closed");
  const personalTask = (task: Task, watching: boolean) =>
    (task.assignees ?? task.assignments.map(row => row.assignee)).some(person => person.user_id === state.session.user_id) ||
    (watching && !!task.watchers?.some(person => person.user_id === state.session.user_id));
  const filter = <T extends { season_id?: string | null }>(items: T[], url: URL) =>
    url.searchParams.get("season_id")
      ? items.filter((x) => x.season_id === url.searchParams.get("season_id"))
      : items;
  // Like the server: a reader without a manager's rights reads the merits of the scopes where a role grants `view_merits`.
  const readsMerit = (merit: Merit) => !!state.session.assignments?.some((a) => a.capabilities?.includes("view_merits") && (a.scope_kind === "event" ? merit.event_id === a.scope_id : merit.scope?.kind === a.scope_kind && merit.scope.id === a.scope_id));
  const meritJournal = meritJournalMock(state, () => state.manager ? state.merits : state.merits.filter(readsMerit));
  const meritIssue = (merit: Merit) => {
    const season = state.seasons.find(s => s.season_id === merit.season_id);
    if (!season) return fail(404, "not_found", "Сезон недоступен");
    if (!merit.recipients?.length) return fail(422, "invalid_input", "Укажите получателей");
    const issue = meritDateError(merit, season);
    if (issue) return fail(422, issue, "Проверьте даты работы");
  };

  const taskHistory = new Map<string, TaskHistoryEvent[]>();
  const overriddenCompletions = new Set<string>();
  const moscowDay = (dt: string) => Math.floor((Date.parse(dt) + 10800000) / 86400000);
  const pendingWork = (task: Task) => ["open", "in_progress"].includes(publicStatus(task.status ?? task.assignments[0]?.status));
  const overdueTask = (task: Task, now: number) => pendingWork(task)
    && task.deadline_at != null && Date.parse(task.deadline_at) < now;
  const practiceScore = (task:Task, flags:TaskInputs["criteria"], hours:number|null, grade:number|null, excluded:boolean, completed:string|null) => {
    if (excluded || hours==null || grade==null) return null;
    const due=task.deadline_at;
    const days=due ? Math.max(1,moscowDay(due)-moscowDay(task.starts_at??task.created_at??mockNow)+1) : 1;
    const late=due&&completed ? Math.max(0,moscowDay(completed)-moscowDay(due)) : 0;
    const multiplier=criteriaKeys.reduce((n,k)=>flags[k]?n*criteriaFactors[k]:n,1);
    return Math.round(100*hours*grade*multiplier*(due?1+1/Math.sqrt(days):1)*(grade>0?Math.max(0,1-late/3):1))/100;
  };
  const workCompletedAt = (task: Task) => {
    if (!task.closed_at) return null;
    const closedAt = Date.parse(task.closed_at);
    const dates = (taskHistory.get(task.task_id) ?? []).filter(entry =>
      entry.kind === "status_changed" && ["completed", "submitted"].includes(entry.to_status ?? "") && Date.parse(entry.created_at) <= closedAt)
      .map(entry => entry.created_at);
    return dates.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? task.closed_at;
  };
  const rememberTask = (task: Task, kind: string, description: string, from?: AssignmentStatus | TaskPublicStatus, to?: AssignmentStatus | TaskPublicStatus, changes?: TaskHistoryChange[]) => {
    const events = taskHistory.get(task.task_id) ?? [];
    events.push({ event_id: id("task-event"), kind, description, created_at: options.now ?? mockNow, actor: clone(state.user), from_status: from, to_status: to, changes });
    taskHistory.set(task.task_id, events);task.updated_at = options.now ?? mockNow;
  };
  const taskFiles = (ids: unknown): FileRef[] => ((ids as string[]) ?? []).map(fileId => files.get(fileId)).filter(file => !!file).map(file => ({ file_id: file!.file_id, name: file!.name, mime_type: file!.mime_type, size_bytes: file!.size_bytes }));
  const personalFavorites = new Map<number, Set<string>>([[state.session.user_id, new Set(state.tasks.filter(task => task.is_favorite).map(task => task.task_id))]]);
  const taskLinks: { link_id: string; source: string; target: string; kind: "related" | "blocks" | "epic" }[] = [];
  const linkHistoryTargets = new Map<string, string>();
  const assignmentGrants = new Map<string, Set<number>>();
  const publicTaskWritable = (task: Task, supportRelation = false) => {
    if (state.session.account_state !== "active" || !readsTask(task)) return false;
    const queue = state.queues.find(item => item.queue_id === task.queue?.queue_id);
    const closed = state.seasons.some(season => season.season_id === task.season_id && season.state === "closed");
    const key = queue?.key ?? task.queue?.key;
    if (key === "KKR") return false;
    // TODO(read-only): distinguish readers once viewing-only grants exist.
    if (!closed && !isFeedbackQueue(key) && !supportRelation) return true;
    const uid = state.session.user_id;
    // The demo has no staff registry. Creating a request is not a staff grant.
    if (isFeedbackQueue(key) && !state.session.service_account && !ownsQueue(queue, uid)) return false;
    if (queue?.is_private && !readsQueue(queue) && assignmentGrants.get(task.task_id)?.has(uid)) return false;
    if (state.global || !closed && role === "hr-deputy") return true;
    if (closed && task.scope.kind !== "queue") return false;
    return task.created_by?.user_id === uid || ownsQueue(queue, uid) || !closed && state.manager;
  };
  const hydrateTask = (task: Task) => {
    task.status=publicStatus(task.status);
    task.task_type ??= "task";task.priority ??= "normal";task.starts_at ??= null;task.checklist ??= [];
    task.is_favorite = personalFavorites.get(state.session.user_id)?.has(task.task_id) ?? false;
    task.capabilities = task.capabilities.filter(cap => !["edit_task", "edit_task_description", "attach_task_file", "assign_season", "edit_task_metadata", "add_task_links", "manage_task_links", "create_subtask", "edit_task_checklist", "change_task_type", "change_task_priority", "toggle_task_checklist", "assign_task_participants", "add_task_watcher", "remove_task_watcher", "remove_task_assignee", "remove_self_task_assignee"].includes(cap));
    const editor = publicTaskWritable(task);
    if (editor) {
      task.capabilities.push("edit_task", "edit_task_description", "attach_task_file", "edit_task_metadata",
        "manage_task_links", "change_task_type", "change_task_priority", "edit_task_checklist");
      if (task.scope.kind === "block" && !task.season_id) task.capabilities.push("assign_season");
    }
    if (state.session.account_state === "active" && readsTask(task)) {
      task.capabilities.push("toggle_task_checklist");
      const assignee = !!task.assignees?.some(person => person.user_id === state.session.user_id);
      const participant = assignee || task.watchers?.some(person => person.user_id === state.session.user_id);
      const season = state.seasons.find(item => item.season_id === task.season_id);
      const queue = state.queues.find(item => item.queue_id === task.queue?.queue_id);
      const queueAccess = !!queue && readsQueue(queue);
      const assignmentOnly = assignmentGrants.get(task.task_id)?.has(state.session.user_id) && !queueAccess;
      const supportTask = isFeedbackQueue(task.queue?.key);
      if (task.queue?.key !== "KKR") {
        if (assignee) task.capabilities.push("remove_self_task_assignee");
        const managesRoster = season?.state !== "closed" && !supportTask ||
          !assignmentOnly && (editor || participant && queueAccess && season?.state !== "closed");
        if (managesRoster) {
          task.capabilities.push("add_task_watcher", "remove_task_watcher");
          if (task.assignees?.length) task.capabilities.push("remove_task_assignee");
          if (task.status !== "cancelled") task.capabilities.push("assign_task_participants");
        }
      }
      if (task.queue?.key !== "KKR" && season?.state !== "closed" && (!supportTask || queueAccess && assignee)) {
        task.capabilities.push("add_task_links");
        if (!supportTask && queue && !queue.deleted_at && readsQueue(queue) && queuePlace(queue).task_creation?.available
          && (task.scope.kind === "block" || season?.state === "open" || season?.state === "planned" && task.scope.kind !== "chair"))
          task.capabilities.push("create_subtask");
      }
    }
    if (task.task_type === "backlog") {
      task.capabilities = task.capabilities.filter(cap => !["join_task", "start_task", "take_task", "resume_task", "request_task_help", "assign_task_participants", "submit_task_result", "view_assessment_inputs", "edit_assessment_inputs", "review_task", "create_subtask", "change_task_type"].includes(cap));
    }
  };
  const assignmentStatus = (status: TaskPublicStatus): AssignmentStatus =>
    ({open:"assigned",completed:"submitted",closed:"accepted",in_progress:"in_progress",cancelled:"cancelled"} as const)[status];
  const taskAliases = new Map<string, string>();
  const nextQueueKey = (queue: TaskQueue) => {
    const prefix = `${queue.key}-`;
    const used = [...state.tasks.map(task => task.task_key ?? ""), ...taskAliases.keys()]
      .filter(key => key.startsWith(prefix)).map(key => Number(key.slice(prefix.length)));
    return prefix + (Math.max(0, ...used) + 1);
  };
  const movable = (task: Task) => !!task.queue && !isReservedQueue(task.queue.key)
    && state.seasons.find(season => season.season_id === task.season_id)?.state !== "closed"
    && publicTaskWritable(task);
  const moveTargets = (task: Task) => state.queues.flatMap(queue => {
    if (queue.queue_id === task.queue?.queue_id || queue.deleted_at || !readsQueue(queue)) return [];
    const place = queuePlace(queue);
    if (!place.task_creation?.available) return [];
    const current = state.seasons.find(item => item.season_id === task.season_id);
    let season = place.season ? state.seasons.find(item => item.season_id === place.season?.season_id) : current;
    if (!queue.scope || queue.scope.kind === "chair") {
      const suitable = (item: Season) => item.state === "open" || (!queue.scope && item.state === "planned");
      season ??= state.seasons.find(item => item.is_current && suitable(item)) ?? state.seasons.find(suitable);
      if (!season || !suitable(season)) return [];
    }
    const requires_reason = !!task.season_id && season?.season_id !== task.season_id;
    if (requires_reason) {
      if (!season || season.state === "planned" || season.state === "closed") return [];
      const canCarry = task.scope.kind === "block" && task.capabilities.includes("carry_task_forward")
        && season.previous_season_id === task.season_id;
      if (!state.session.capabilities.includes("correct_season") && !canCarry) return [];
    }
    if (season && season.season_id !== task.season_id && afterEnd(season.ends_at, task.starts_at, task.deadline_at)) return [];
    return [{ queue, season, scope_title: place.scope_title, requires_reason }];
  });
  const resetMovedAccounting = (task: Task) => {
    const inputs = taskInputs.get(task.task_id);
    if (inputs) {
      inputs.criteria = emptyCriteria();
      inputs.public_revision = task.revision;
      inputs.revision++;
    }
    for (const assignment of task.assignments) {
      assignment.status = "assigned";
      assignment.review_note = null;
      assignment.revision++;
      accountingComments.delete(assignment.assignment_id);
      overriddenCompletions.delete(assignment.assignment_id);
      const row = state.assessments.find(item => item.assignment_id === assignment.assignment_id);
      if (!row) continue;
      row.hours = row.evaluation = row.effective_completed_at = null;
      row.workflow_status = assignment.status;
      row.workflow_revision = assignment.revision;
      row.revision++;
    }
  };
  const taskRef = (task: Task): TrackerTaskRef => ({ task_id: task.task_id, task_key: task.task_key ?? "Задача", title: task.title, status: publicStatus(task.status), task_type: task.task_type ?? "task", starts_at: task.starts_at ?? null, deadline_at: task.deadline_at });
  const hierarchyEditable = (task: Task, other: Task) =>
    ![task, other].some(item => item.queue?.key === "KKR") &&
    (publicTaskWritable(task, isFeedbackQueue(other.queue?.key)) || publicTaskWritable(other, isFeedbackQueue(task.queue?.key)));
  const ownStartEditable = (task: Task) => state.session.account_state === "active"
    && task.created_by?.user_id === state.session.user_id && task.task_type !== "backlog"
    && !isReservedQueue(task.queue?.key ?? "") && readsTask(task);
  const canCloseTeamTask = (task: Task) => {
    // Delegating closure does not delegate cancellation or reopening.
    const teamQueue = state.queues.find(q => q.queue_id === task.queue?.queue_id);
    return teamQueue && teamQueue.scope?.kind === task.scope.kind && teamQueue.scope.id === task.scope.id
      && !teamQueue.deleted_at && !isReservedQueue(teamQueue.key)
      && readsQueue(teamQueue) && state.seasons.find(s => s.season_id === task.season_id)?.state !== "closed"
      && (task.scope.kind === "block" && state.blocks.some(b => b.block_id === task.scope.id && leadsTeam(b.master))
        || task.scope.kind === "subevent" && state.subevents.some(s => s.subevent_id === task.scope.id && s.leaders.some(leadsTeam)));
  };
  const visibleTask = (task: Task): Task => {
    hydrateTask(task);const result = clone(task);
    const parentId = task.parent_task_id ?? task.parent_task?.task_id, parent = state.tasks.find(item => item.task_id === parentId && readsTask(item));
    result.parent_task = parent ? { ...taskRef(parent), can_manage_relation: hierarchyEditable(task, parent) } : null;
    result.parent_task_id = parent?.task_id ?? null;result.parent_task_unavailable = !!parentId && !parent;
    result.children = state.tasks.filter(child => child.parent_task_id === task.task_id && readsTask(child))
      .map(child => ({ ...taskRef(child), can_manage_relation: hierarchyEditable(task, child) }));
    const inverse = { related: "related", blocks: "blocked_by", epic: "epic_member" } as const;
    result.links = taskLinks.filter(link => link.source === task.task_id || link.target === task.task_id).flatMap(link => {
      const outward = link.source === task.task_id, other = state.tasks.find(item => item.task_id === (outward ? link.target : link.source));
      return other && readsTask(other) ? [{ link_id: link.link_id, kind: outward ? link.kind : inverse[link.kind],
        task: { ...taskRef(other), can_manage_relation: publicTaskWritable(task, isFeedbackQueue(other.queue?.key)) } }] : [];
    });
    const closer = task.created_by?.user_id != null ? task.created_by.user_id === state.session.user_id
      : ownsQueue(state.queues.find(queue => queue.queue_id === task.queue?.queue_id));
    result.allowed_statuses ??= !result.capabilities.includes("change_task_status") ? [] : closer ? ["open", "in_progress", "completed", "closed", "cancelled"] : ["closed","cancelled"].includes(publicStatus(task.status)) ? [] : ["open", "in_progress", "completed"];
    if (result.allowed_statuses.includes("open") && !result.allowed_statuses.includes("closed") && canCloseTeamTask(task)) result.allowed_statuses.push("closed");
    if (task.task_type === "backlog") result.allowed_statuses = result.allowed_statuses.filter(status => status !== "in_progress" && status !== "completed");
    if (movable(task)) result.capabilities.push("move_task");
    if (ownStartEditable(task)) result.capabilities.push("edit_own_task_start");
    if (publicStatus(task.status) === "cancelled") {
      result.capabilities = result.capabilities.filter(cap => !["view_assessment_inputs","edit_assessment_inputs","review_task","join_task","take_task"].includes(cap));
    }
    if (result.capabilities.includes("view_assessment_inputs") && task.scope.kind !== "queue" && task.queue?.key !== "KKR"
      && (taskInputs.get(task.task_id) ?? state.inputs).capabilities.includes("edit_assessment_dates")) {
      result.capabilities.push("edit_assessment_dates");
    }
    return result;
  };
  const checklistValue = (raw: unknown, previous: TaskChecklistItem[] = []): { value?: TaskChecklistItem[]; error?: Reply } => {
    if (!Array.isArray(raw) || raw.length > 200) return { error: fail(422, "invalid_input", "Чеклист должен содержать не более 200 пунктов") };
    const used = new Set<string>(), value: TaskChecklistItem[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object" || Object.keys(item).some(key => !["item_id", "text", "checked"].includes(key)) || typeof item.text !== "string" || !item.text.trim() || item.text.trim().length > 1000 || (item.checked !== undefined && typeof item.checked !== "boolean")) return { error: fail(422, "invalid_input", "Проверьте пункт чеклиста") };
      if (item.item_id !== undefined && (typeof item.item_id !== "string" || !previous.some(old => old.item_id === item.item_id))) return { error: fail(422, "invalid_input", "Пункт чеклиста недоступен") };
      const itemId = item.item_id ?? id("checklist");if (used.has(itemId)) return { error: fail(422, "invalid_input", "Пункт чеклиста повторяется") };
      used.add(itemId);value.push({ item_id: itemId, text: item.text.trim(), checked: item.checked ?? false });
    }
    return { value };
  };
  const stage2Patch = (data: Body, task?: Task): { value?: Pick<Task, "task_type" | "priority" | "starts_at" | "starts_all_day" | "checklist">; error?: Reply } => {
    const type = "task_type" in data ? data.task_type : task?.task_type ?? "task", priority = "priority" in data ? data.priority : task?.priority ?? "normal";
    const starts = "starts_at" in data ? data.starts_at : task?.starts_at ?? null;
    if (!["task", "backlog", "epic"].includes(String(type)) || !["low", "normal", "high", "urgent"].includes(String(priority))) return { error: fail(422, "invalid_input", "Неизвестный тип или приоритет") };
    if (starts !== null && (typeof starts !== "string" || !Number.isFinite(Date.parse(starts)) || Date.parse(starts) > Date.parse(task?.deadline_at ?? String(data.deadline_at)))) return { error: fail(422, "invalid_input", "Проверьте плановую дату начала") };
    if (task && ((type === "backlog") !== (task.task_type === "backlog"))) return { error: fail(422, "invalid_input", "Тип «Бэклог» выбирается при создании") };
    if (type === "backlog" && (data.deadline_at || starts || data.starts_all_day || data.deadline_all_day || data.historical_entry || (data.assignees as unknown[] | undefined)?.length || data.chat_announcement)) return { error: fail(422, "invalid_input", "У бэклога нет плановых дат и исполнителей") };
    if (data.historical_entry && (!starts || !data.deadline_at || Date.parse(String(data.deadline_at)) >= Date.now()))
      return { error: fail(422, "invalid_historical_dates", "Укажите начало работы и прошедший дедлайн") };
    if (task && taskLinks.some(link => link.kind === "epic" && (link.source === task.task_id && type !== "task" || link.target === task.task_id && type !== "epic"))) return { error: fail(422, "task_type_conflict", "Тип несовместим с существующими связями") };
    const checklist = "checklist" in data ? checklistValue(data.checklist, task?.checklist) : { value: task?.checklist ?? [] };if (checklist.error) return { error: checklist.error };
    return { value: { task_type: type as Task["task_type"], priority: priority as Task["priority"], starts_at: starts as string | null, starts_all_day: !!starts && ("starts_at" in data ? data.starts_all_day === true : !!task?.starts_all_day), checklist: checklist.value } };
  };
  const linksReach = (from: string, to: string, exclude?: string) => {
    const seen = new Set<string>(), visit = [from];
    while (visit.length) { const item = visit.pop()!;if (item === to) return true;if (seen.has(item)) continue;seen.add(item);taskLinks.filter(link => link.link_id !== exclude && link.kind === "blocks" && link.source === item).forEach(link => visit.push(link.target)); }
    return false;
  };
  const rememberLink = (task: Task, other: Task, added: boolean) => {
    rememberTask(task, "task_links_changed", added ? "Добавлена связь задачи" : "Удалена связь задачи", undefined, undefined, [{ field: "links", label: "Связи", before: added ? null : `${other.task_key} · ${other.title}`, after: added ? `${other.task_key} · ${other.title}` : null }]);
    const event = taskHistory.get(task.task_id)!.at(-1)!;linkHistoryTargets.set(event.event_id, other.task_id);
  };
  const refreshTake = (task: Task) => {
    task.capabilities = task.capabilities.filter(capability => capability !== "take_task");
    const assigned = (task.assignees ?? task.assignments.filter(item => !item.assignee_unavailable_reason).map(item => item.assignee)).some(person => person.user_id === state.session.user_id);
    if (task.capabilities.includes("change_task_status") && (!assigned || task.status !== "in_progress" || task.legacy_mixed_statuses)) task.capabilities.push("take_task");
  };
  state.tasks.forEach(task => { refreshTake(task);hydrateTask(task); });
  const refreshRoster = (task: Task) => {
    task.assignees ??= task.assignments.filter(a => !a.assignee_unavailable_reason).map(a => a.assignee);task.watchers ??= [];
    task.capabilities = task.capabilities.filter(c => !["join_task", "take_task", "watch_task", "unwatch_task", "remove_task_assignee", "edit_task_description"].includes(c));
    task.capabilities.push("change_task_status", "submit_task_result");
    if (!task.assignees.some(u => u.user_id === state.session.user_id)) task.capabilities.push("join_task");
    refreshTake(task);
    task.capabilities.push(task.watchers.some(u => u.user_id === state.session.user_id) ? "unwatch_task" : "watch_task");
    if (task.capabilities.includes("edit_task")) task.capabilities.push("edit_task_description");
    hydrateTask(task);
  };
  const initialSeasonError = (task: Task, value: unknown): Reply | undefined => {
    if (task.scope.kind !== "block") return fail(422, "task_season_scope", "Сезон задаётся командой");
    if (task.season_id) return fail(409, "task_season_correction_required", "Используйте исправление сезона");
    if (!value) return fail(409, "task_season_required", "Укажите сезон");
    const season = state.seasons.find(item => item.season_id === value);
    if (!season) return fail(409, "task_season_unavailable", "Сезон недоступен");
    if (season.state === "closed") return fail(409, "season_closed", "Сезон закрыт");
  };
  const transitionTask = (task: Task, data: Body): Reply => {
    const extra = extraInputs(data, ["status", "message", "text", "links", "file_ids", "reason", "season_id"]);if (extra) return extra;
    if (!["open", "in_progress", "completed", "closed", "assigned", "help_required", "submitted", "accepted", "needs_revision", "not_completed", "cancelled"].includes(String(data.status))) return fail(422, "invalid_input", "Неизвестный статус");
    if (mismatch(data, task)) return conflict();
    const current = publicStatus(task.status), next = publicStatus(data.status as AssignmentStatus|TaskPublicStatus);
    const author=task.created_by?.user_id;const owning = ownsQueue(state.queues.find(q=>q.queue_id===task.queue?.queue_id));
    const closing = next === "closed" && current !== "closed" && current !== "cancelled" && canCloseTeamTask(task);
    if (!closing && [current,next].some(status => status === "closed" || status === "cancelled") && (author != null ? state.session.user_id !== author : !owning)) return denied();
    if (task.task_type === "backlog" && ["in_progress", "completed"].includes(next)) return denied();
    if (next === "closed" && task.task_type !== "backlog" && task.scope.kind === "block" && !task.season_id) {
      const error = initialSeasonError(task, data.season_id);if (error) return error;
      task.season_id = String(data.season_id);
    } else if ("season_id" in data) return fail(409, "task_season_correction_required", "Используйте исправление сезона");
    if(next==="closed"&&current!=="closed")task.closed_at=options.now ?? mockNow;
    if(next==="cancelled")task.closed_at=null;
    task.status = next;task.revision++;task.assignments.forEach(a => { a.status = assignmentStatus(next);a.revision++; });refreshTake(task);
    if (current !== next) rememberTask(task, "status_changed", "Изменён рабочий статус задачи", current, next);
    if (next === "closed" && current !== "closed" && !state.seasons.some(season => season.season_id === task.season_id && season.state === "closed")) {
      const completed = workCompletedAt(task);
      for (const { assignment_id } of task.assignments) {
        const row = state.assessments.find(item => item.assignment_id === assignment_id);
        if (row && (row.evaluation != null || row.effective_completed_at) && !overriddenCompletions.has(assignment_id) && row.effective_completed_at !== completed) {
          row.effective_completed_at = completed;
          row.revision++;
        }
      }
    }
    return [200, visibleTask(task)];
  };

  uploads.onAny().reply((config) => {
    const fileId = config.url?.split("/").pop() ?? "";
    const file = files.get(fileId);
    if (!file) return fail(404, "file_not_found", "Файл не найден");
    file.uploaded = true;
    config.onUploadProgress?.({
      loaded: file.size_bytes,
      total: file.size_bytes,
      bytes: file.size_bytes,
      lengthComputable: true,
      upload: true,
    });
    return [200, ""];
  });

  const collection = options.guideDocuments ? guideCollection() : null;
  adapter.onAny().reply((config) => {
    const url = new URL(config.url ?? "/", "https://mock.example");
    const path = url.pathname.replace(/^\/api(?=\/)/, "");
    if (config.params instanceof URLSearchParams) config.params.forEach((v, k) => url.searchParams.append(k, v));
    else Object.entries(config.params ?? {}).forEach(([k, v]) => {
      if (v !== undefined) url.searchParams.set(k, String(v));
    });
    const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
    const method = (config.method ?? "get").toLowerCase();
    const data = dataOf(config);
    if (
      options.scenario === "error" &&
      !["/session", "/profile/me"].includes(path) &&
      !path.startsWith("/auth/")
    )
      return fail(503, "unavailable", "Сервис временно недоступен");
    if (options.scenario === "conflict" && method !== "get") return conflict();
    if (collection && method === "post" && path === "/profile/me/collection") return [200, collection(data)];
    if (collection && method === "post" && path === "/profile/me/collection/ideas") return [200, {task_key: "DEMO-1"}];
    if (collection && method === "get" && /^\/profiles\/\d+\/collection$/.test(path)) return [200, collection({}, false)];
    if (path === "/session") return [200, clone(state.session)];
    if (path === "/session/site-tour/acknowledge" && method === "post") {
      state.session.site_tour_pending = false;
      return [204];
    }
    if (path.startsWith("/auth/browser/")) return [204];
    if (path.startsWith("/auth/"))
      return [
        200,
        {
          access_token: "development-only",
          refresh_token: "development-only",
          token_type: "bearer",
        },
      ];
    if (path === "/registrations/me") {
      if (method === "patch") {
        if (state.registration.status === "approved") return denied();
        if (mismatch(data, state.registration)) return conflict();
        const parsed = registrationFieldsSchema.safeParse(data.fields);
        if (!parsed.success) return fail(422, "validation_error", "Проверьте сведения", {
          errors: parsed.error.issues.map(issue => ({ loc: ["fields", ...issue.path], msg: issue.message })),
        });
        state.registration.fields = clone(parsed.data);
        return changed(state.registration);
      }
      return [200, clone(state.registration)];
    }
    if (path === "/registrations/me/resubmit") {
      if (mismatch(data, state.registration)) return conflict();
      if (state.registration.status !== "rejected") return conflict();
      if (!registrationFieldsSchema.safeParse(state.registration.fields).success)
        return fail(422, "validation_error", "Заполните все обязательные поля регистрации");
      if (state.registration.bot_link && state.registration.bot_link.state !== "ok")
        return fail(409, "bot_link_required", "The VK link is not ready");
      if (state.registration.attempts_used >= 5)
        return fail(
          409,
          "registration_attempt_limit",
          "Исчерпан лимит отправок",
        );
      state.registration.attempts_used++;
      state.registration.total_submissions++;
      state.registration.status = "pending";
      state.registration.decision = null;
      state.session.registration_status = "pending";
      state.registration.capabilities = [];
      return changed(state.registration);
    }
    if (path === "/bot-link/me" || path === "/bot-link/code") {
      if (state.session.account_state === "archived") return denied();
      if (path === "/bot-link/me" && method === "get") {
        if (liveCode() && ++bot.polls >= bot.confirmAfterPolls) confirmBotCode();
        return [200, botMe()];
      }
      if (path === "/bot-link/code" && method === "post") {
        if (!bot.enabled) return fail(404, "bot_api_disabled", "Bot integration is disabled");
        const hour = Date.now() - 3_600_000;
        bot.issued = bot.issued.filter((at) => at > hour);
        if (bot.issued.length >= 10) return fail(429, "link_code_rate_limited", "Too many link codes");
        bot.issued.push(Date.now());
        const raw = Array.from({ length: 10 }, () => CROCKFORD[Math.floor(Math.random() * CROCKFORD.length)]).join("");
        const code = `${raw.slice(0, 5)}-${raw.slice(5)}`;
        bot.code = { code, expires_at: new Date(Date.now() + 15 * 60_000).toISOString() };
        bot.polls = 0;
        return [200, { ...bot.code, link_url: bot.bot_url ? `${bot.bot_url}?ref=${raw}` : null, command: `привязать ${code}` }];
      }
      return fail(405, "method_not_allowed", "Method not allowed");
    }
    if (state.session.account_state !== "active") return denied();
    // After the deadline only the link and the feedback stay open (guard_working_access).
    if (state.session.bot_link?.blocked && !(path === "/feedback" && method === "post"))
      return fail(403, "bot_link_required", "The VK link is required");
    const profileReply = profileFeatures(path, method, data, url.searchParams);
    if (profileReply) return profileReply;
    const broadcastReply = broadcasts(path, method, data, url.searchParams);
    if (broadcastReply) return broadcastReply;
    const consoleReply = botConsole(path, method, data, url.searchParams);
    if (consoleReply) return consoleReply;
    if (
      parts[0] === "profile" &&
      /^\d+$/.test(parts[1] ?? "") &&
      Number(parts[1]) !== state.session.user_id &&
      method === "patch"
    )
      return denied();
    if (
      path === "/profile/me" ||
      path === `/profile/${state.profile.user_id}`
    ) {
      if (method === "patch") Object.assign(state.profile, data);
      return [200, clone(state.profile)];
    }
    if (path === "/contacts" || path === "/contacts/filter" || path === "/contacts/export" || path === "/accounts/candidates") {
      const candidates = path === "/accounts/candidates";
      const fullChoice = candidates && (state.manager || role === "it" || role === "hr-deputy" || state.session.service_account);
      const byId = path === "/contacts" && url.searchParams.has("user_id");
      const normalize = (text: string) => text.toLowerCase().replaceAll("ё", "е");
      const terms = normalize(String(data?.q ?? "")).split(/\s+/).filter(Boolean);
      const rows = state.people
        .filter((p) => !state.archived.some((a) => a.user_id === p.user_id))
        .filter((p) => fullChoice || isProfcomMember(p.user_id))
        .filter((p) => !byId || String(p.user_id) === url.searchParams.get("user_id"))
        .map((p) => ({
          ...state.profile,
          user_id: p.user_id,
          in_profcom: isProfcomMember(p.user_id),
          name: p.display_name.split(" ")[0],
          surname: p.display_name.split(" ")[1],
          kkr_name: p.display_name,
          email: `member${p.user_id}@example.com`,
          photo_url: p.user_id === state.session.user_id ? state.profile.photo_url : "/avatars/default.svg",
        }))
        .filter((p) => {
          if (data?.gender && data.gender !== (p.user_id === state.session.user_id ? p.gender ?? "unspecified" : "unspecified")) return false;
          if (data?.budget !== undefined && data.budget !== p.budget) return false;
          if (data?.in_profcom !== undefined && data.in_profcom !== p.in_profcom) return false;
          const fields = normalize([p.surname, p.name, p.patronymic, p.group_number, p.email, p.phone, p.tg, p.vk].join(" "));
          return terms.every(term => fields.includes(term.replace(/^@/, "")));
        });
      if (candidates) return [200, rows.map(({ user_id, surname, name, photo_url }) =>
        ({ user_id, surname, name, photo_url }))];
      if (path === "/contacts/export") {
        const ids = data.user_ids as number[];
        const selected = ids.map(id => rows.find(p => p.user_id === id && p.in_profcom));
        if (selected.some(person => !person)) return fail(409, "contact_selection_changed", "Обновите список");
        if (data.format === "xlsx") return fail(503, "demo_only", "Скачивание доступно с подключённым сервером");
        const column = (data.fields as string[])[0];
        return [200, { values: selected.map(p => {
          if (column === "name") return p!.kkr_name;
          if (column === "tg" && p!.tg) return "@" + normalizeTelegram(p!.tg).replace(/^@/, "");
          if (column === "vk" && p!.vk) {
            const handle = normalizeVk(p!.vk).replace("https://vk.ru/", "");
            return "@" + (/^\d+$/.test(handle) ? "id" : "") + handle;
          }
          return p![column as keyof typeof state.profile];
        }).filter(Boolean) }];
      }
      return [200, byId ? rows : rows.map(({ user_id, surname, name, patronymic, group_number, blocks, in_profcom, photo_url }) =>
        ({ user_id, surname, name, patronymic, group_number, blocks, in_profcom, photo_url }))];
    }
    if (path === "/contacts/emails")
      return [
        200,
        { emails: state.people.filter(p => isProfcomMember(p.user_id) && !state.archived.some(a => a.user_id === p.user_id)).map((p) => `member${p.user_id}@example.com`) },
      ];
    if (path === "/leadership") return [200, clone(leadership)];
    if (path === "/pgas-admins")
      return state.session.capabilities.includes("grant_pgas_admin") ? list(clone(state.people.filter((p) => pgasAdmins.has(p.user_id!)))) : denied();
    if (parts[0] === "users" && parts[2] === "pgas-admin") {
      if (!state.session.capabilities.includes("grant_pgas_admin")) return denied();
      if (data.pgas_admin) pgasAdmins.add(Number(parts[1]));
      else pgasAdmins.delete(Number(parts[1]));
      return [200, { user_id: Number(parts[1]), pgas_admin: !!data.pgas_admin }];
    }
    if (parts[0] === "accounts" && parts[2] === "temporary-password") {
      if (!state.session.capabilities.includes("reset_password")) return denied();
      const userId = Number(parts[1]);
      if (userId === leadership.chair.user_id || leadership.deputies.some((d) => d.user_id === userId))
        return fail(403, "forbidden", "Председатель и замы меняют пароль сами");
      return [200, { user_id: userId, email: `member${userId}@example.com`, temporary_password: "synthetic-temporary" }];
    }
    if (path === "/leadership/transfer") {
      if (!state.chair) return denied();
      if (mismatch(data, leadership)) return conflict();
      if (!isProfcomMember(Number(data.new_chair_user_id))) return fail(409, "profcom_membership_required", "Нужно членство в Профкоме");
      state.session.capabilities = [];
      state.session.assignments = [];
      state.chair = false;
      state.global = false;
      state.manager = false;
      state.eventManager = false;
      state.events = [];
      state.subevents = [];
      state.tasks = [];
      state.meetings = [];
      state.reports = [];
      state.blocks.forEach((b) => {
        b.capabilities = [];
      });
      state.materials.forEach((m) => {
        m.capabilities = [];
      });
      leadership = {
        chair: state.people.find((p) => p.user_id === data.new_chair_user_id)!,
        deputies: [],
        revision: leadership.revision + 1,
        capabilities: [],
      };
      syncTeamOwners("chair");
      return [200, clone(leadership)];
    }
    if (path === "/leadership/deputies") {
      if (!state.chair) return denied();
      if (mismatch(data, leadership)) return conflict();
      if ((data.user_ids as number[]).length > 3)
        return fail(422, "deputy_limit", "At most 3 deputies allowed", { limit: 3 });
      if ((data.user_ids as number[]).some(uid => !isProfcomMember(uid))) return fail(409, "profcom_membership_required", "Нужно членство в Профкоме");
      leadership.deputies = state.people.filter((p) =>
        (data.user_ids as number[]).includes(p.user_id!),
      );
      leadership.revision++;
      return [200, clone(leadership)];
    }
    if (path === "/seasons/current")
      return [200, clone(state.seasons.find((s) => s.is_current))];
    if (parts[0] === "seasons") {
      if (parts.length === 1) {
        if (method === "get")
          return list(options.scenario === "empty" ? [] : clone(state.seasons));
        if (!state.chair) return denied();
        if (state.seasons.some((s) => s.state === "planned"))
          return fail(
            409,
            "planned_exists",
            "Ближайший следующий сезон уже подготовлен",
          );
        const created: Season = {
          ...(data as unknown as Season),
          season_id: id("season"),
          state: "planned",
          is_current: false,
          sequence_number: state.seasons.length + 1,
          previous_season_id: state.seasons.at(-1)?.season_id ?? null,
          revision: 1,
          capabilities: ["open_season", "edit_season"],
        };
        state.seasons.push(created);
        return [201, clone(created)];
      }
      const season = state.seasons.find((s) => s.season_id === parts[1]);
      if (!season) return fail(404, "not_found", "Сезон не найден");
      if (parts[2] === "kkr-formula" && method === "get")
        return [200, { rules: { criteria_factors: criteriaFactors, urgency_bonus: 1, late_days: 3, high_evaluation_factor: 1.5 }, revision: 1, can_edit: false }];
      if (parts[2] === "readiness" && method === "get") {
        if (!kkrGlobal()) return denied();
        const linked = url.searchParams.get("include_task_ids") === "true";
        const taskOf = (assignmentId: string) => { const task = state.tasks.find(item => item.assignments.some(a => a.assignment_id === assignmentId));return task && readsTask(task) ? task.task_id : null; };
        const blockers = seasonBlockers(season).map(blocker => linked && blocker.owner_kind === "assignment" ? { ...blocker, task_id: taskOf(blocker.owner_id) } : blocker);
        return [200, { ready: blockers.length === 0 && ["open", "summarizing"].includes(season.state), blockers, revision: season.revision }];
      }
      if (parts[2] === "analytics" && method === "get") {
        if (!kkrGlobal()) return denied();
        const participantId = url.searchParams.get("participant_id"), blockId = url.searchParams.get("block_id");
        const summary = summaries.get(season.season_id)!;
        const closed = season.state === "closed";
        const blockKinds = ["block_task", "block_volunteer", "master_bonus", "block_deputy_bonus"];
        const selectedRows = (input: typeof summary) =>
          input.rows.filter(row => !participantId || row.participant_id === participantId);
        const selectedSources = (input: typeof summary) =>
          selectedRows(input).flatMap(row => row.source_scores).filter(source =>
            !blockId || (blockKinds.includes(source.source_kind) && source.source_id === blockId));
        const scoreFor = (id: string) => {
          const input = summaries.get(id);
          return input ? selectedSources(input).reduce((sum, source) => sum + source.score, 0) : null;
        };
        const rows = selectedRows(summary);
        const sources = selectedSources(summary);
        const kkr = scoreFor(season.season_id);
        const selectedUsers = new Set(rows.map(row => row.user.user_id));
        const accepted = state.tasks.filter(task => task.season_id === season.season_id && task.scope.kind !== "queue").flatMap(task => task.assignments.map(assignment => ({ task, assignment, inputs: state.assessments.find(input => input.assignment_id === assignment.assignment_id) }))).filter(item => selectedUsers.has(item.assignment.assignee.user_id) && item.inputs?.workflow_status === "accepted" && (!blockId || item.task.scope.kind === "block" && item.task.scope.id === blockId));
        const completed = new Set(accepted.map(item => item.task.task_id)).size, hours = accepted.reduce((sum, item) => sum + (item.inputs?.hours ?? 0), 0);
        const totals = { completed_tasks: closed ? null : completed, credited_hours: closed ? null : hours, kkr };
        const basis: SeasonAnalytics["basis"] = { kind: closed ? "approved_snapshot" : "current_ledger", version: closed ? summary.version : null, approved_at: closed ? season.ends_at : null };
        const analytics: SeasonAnalytics = {
          season: { season_id: season.season_id, title: season.title, state: season.state, starts_at: season.starts_at, ends_at: season.ends_at }, as_of: options.now ?? mockNow, basis,
          filters: { participant_id: participantId, block_id: blockId }, participants: summary.rows.map(row => ({ participant_id: row.participant_id, user: row.user })),
          blocks: [...new Map(summary.rows.flatMap(row => row.blocks).map(block => [block.block_id, block])).values()], totals, weekly: [],
          unallocated: { ...totals, contribution_count: sources.length },
          source_breakdown: sources.map(source => ({ source_kind: source.source_kind, kkr: source.score, contribution_count: 1 })),
          season_comparison: state.seasons.map(item => ({ season_id: item.season_id, title: item.title, state: item.state, starts_at: item.starts_at, ends_at: item.ends_at, basis: { kind: item.state === "closed" ? "approved_snapshot" : "current_ledger", version: item.state === "closed" ? summaries.get(item.season_id)?.version ?? 1 : null, approved_at: item.state === "closed" ? item.ends_at : null }, totals: item.season_id === season.season_id ? totals : { completed_tasks: null, credited_hours: null, kkr: scoreFor(item.season_id) } })),
          coverage: { accepted_assignments: closed ? null : accepted.length, missing_hours_assignments: closed ? null : 0, undated_accepted_assignments: closed ? null : accepted.length, undated_contributions: sources.length, notes: ["Синтетические тестовые данные: даты распределения по неделям не заданы."] },
        };
        return [200, clone(analytics)];
      }
      if (parts[2] === "summary.xlsx")
        return kkrGlobal()
          ? [
              200,
              new Blob(["Synthetic export fixture"], {
                type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
              }),
            ]
          : denied();
      if (parts[2] === "summary") {
        if (!kkrGlobal()) return denied();
        const summary = summaries.get(season.season_id)!;
        if (parts[3] === "versions") {
          const history = summaryVersions.get(season.season_id) ?? [];
          if (parts[4]) {
            const version = history.find(v => v.version === Number(parts[4]));
            return version ? [200, clone(version)] : fail(404, "not_found", "Версия не найдена");
          }
          return list(history.map(v => ({ version: v.version, changed_by: v.changed_by, changed_at: v.changed_at,
            reason: v.reason, previous_summary_version: v.previous_summary_version })));
        }
        // A closed season is changed by the chair, deputies and HR master (SE-13): the mock's global roles.
        // A planned season takes no marks (SE-21).
        summary.capabilities =
          season.state === "closed"
            ? state.global
              ? ["edit_decisions", "correct_summary"]
              : []
            : season.state === "planned" ? [] : ["edit_decisions"];
        if (parts[3] === "correct") {
          if (!state.global || season.state !== "closed") return denied();
          if (data.expected_version !== summary.version) return conflict();
          const changes = data.changes as {
            kind: "task_inputs" | "assessment_inputs" | "merit";
            id: string;
            expected_revision: number;
            values: object;
          }[];
          const recordFor = (c: (typeof changes)[number]) =>
            c.kind === "task_inputs"
              ? taskInputs.get(c.id)
              : c.kind === "merit"
                ? state.merits.find((m) => m.merit_id === c.id)
                : c.kind === "assessment_inputs"
                  ? state.assessments.find((a) => a.assignment_id === c.id)
                  : undefined;
          if (
            !changes?.length ||
            !String(data.reason ?? "").trim() ||
            changes.some(
              (c) =>
                !recordFor(c) ||
                Object.keys(c.values).some((k) =>
                  [
                    "score",
                    "total_score",
                    "season_id",
                    "capabilities",
                    "revision",
                  ].includes(k),
                ),
            )
          )
            return fail(
              422,
              "invalid_correction",
              "Проверьте исходные поля и причину",
            );
          if (
            changes.some((c) => recordFor(c)!.revision !== c.expected_revision)
          )
            return conflict();
          const refused = changes.map((c) => profileFeatures.checkTemplate((c.values as Body).template_selection)).find(Boolean);
          if (refused) return refused;
          for (const change of changes) {
            if (change.kind !== "merit") continue;
            const issue = meritIssue({ ...(recordFor(change) as Merit), ...change.values });
            if (issue) return issue;
          }
          changes.forEach((c) => {
            const a = recordFor(c)!;
            const values = { ...(c.values as Body) };delete values.template_selection;
            const before = clone(a);
            Object.assign(a, values);
            a.revision++;
            if (c.kind === "merit") meritJournal.remember(before as Merit, a as Merit, String(data.reason));
            if (c.kind === "task_inputs") {
              const task = state.tasks.find((t) => t.task_id === c.id);
              if (task && "deadline_at" in a) task.deadline_at = a.deadline_at;
            }
          });
          summary.version++;
          rememberSummary(season.season_id, String(data.reason));
          return [200, {...clone(summary), applied_revisions: changes.map(c => ({kind: c.kind, id: c.id, revision: recordFor(c)!.revision}))}];
        }
        if (method === "put") {
          if (season.state === "closed" && !state.global || season.state === "planned") return denied();
          const row = summary.rows.find(
            (r) => r.user.user_id === Number(parts[4]),
          );
          // An open season's mark answers to the participant's own marks when they are sent (PB-16).
          const seen = data.expected_decisions as Decision[] | undefined;
          const marks = (values: Decision[]) => [...new Set(values)].sort().join();
          if (season.state !== "closed" && seen) { if (!row || marks(seen) !== marks(row.decisions)) return conflict(); }
          else if (data.expected_version !== summary.version) return conflict();
          if (row) row.decisions = data.decisions as Decision[];
          summary.version++;
          if (season.state === "closed") rememberSummary(season.season_id, String(data.reason ?? "Изменение отметок"));
        }
        return [200, clone(summary)];
      }
      if (parts[2] === "master-bonuses")
        return kkrGlobal()
          ? list([
              {
                bonus_id: "bonus-1",
                season_id: season.season_id,
                ...demoMasterBonus,
                eligible_organizer_count: 1,
                calculation_version: "master_bonus_v1",
                basis: [
                  {
                    participant_id: "participant-101",
                    user: state.people[0],
                    member_task_score: 10,
                    included: true,
                    exclusion: null,
                  },
                  {
                    participant_id: "participant-105",
                    user: state.people[4],
                    member_task_score: 0,
                    included: false,
                    exclusion: "non_positive",
                  },
                  {
                    participant_id: "participant-102",
                    user: state.people[1],
                    member_task_score: 4,
                    included: false,
                    exclusion: "master",
                  },
                ],
              },
            ])
          : denied();
      if (method === "get") return [200, clone(season)];
      if (!state.chair) return denied();
      if (mismatch(data, season)) return conflict();
      if (parts[2] === "close") {
        const blockers = seasonBlockers(season);
        if (blockers.length)
          return fail(409, "season_not_ready", "Сезон пока нельзя закрыть", {
            blockers,
          });
        season.state = "closed";
        for (const event of state.events) {
          if (event.season_id !== season.season_id || event.is_closed) continue;
          event.is_closed = true;
          event.closed_at = mockNow;
          event.revision++;
        }
        season.is_current = false;
        season.capabilities = [];
        const summary = summaries.get(season.season_id)!;
        summary.state = "approved";
        summary.approved_at = mockNow;
        summary.version++;
        rememberSummary(season.season_id, "Утверждение итогов");
        return [200, { season: clone(season), summary: clone(summary) }];
      }
      if (parts[2] === "open") {
        state.seasons.forEach((s) => {
          s.is_current = false;
        });
        season.is_current = true;
        season.state = "open";
        season.capabilities = ["begin_summary", "edit_season"];
      } else if (parts[2] === "begin-summary") {
        season.state = "summarizing";
        season.capabilities = ["close_season", "edit_season"];
      } else if (method === "patch" && parts.length === 2) {
        if (season.state === "closed") return fail(409, "season_closed", "Сезон закрыт");
        if (typeof data.reason !== "string" || !data.reason.trim())
          return fail(422, "invalid_input", "Укажите основание изменения сезона");
        const start = typeof data.starts_at === "string" ? data.starts_at : season.starts_at;
        const end = typeof data.ends_at === "string" ? data.ends_at : season.ends_at;
        const shortened = seasonLimit(end) < seasonLimit(season.ends_at);
        if (shortened) {
          const events = state.events.filter(event => event.season_id === season.season_id);
          const late = state.tasks.find(t => t.season_id === season.season_id && afterEnd(end, t.starts_at, t.deadline_at))
            ?? events.find(event => eventAfterEnd(end, event))
            ?? state.subevents.find(sub => events.some(event => event.event_id === sub.event_id)
              && eventAfterEnd(end, sub));
          if (late) return fail(422, "season_shorter_than_tasks", "Работа выходит за конец сезона", { subject: late.title });
        }
        if (shortened || Date.parse(start) > Date.parse(season.starts_at)) {
          const issue = savedMeritIssue(state.merits.filter(m => m.season_id === season.season_id),
            { starts_at: start, ends_at: end });
          if (issue) return issue;
        }
        if (typeof data.title === "string") season.title = data.title;
        if (typeof data.starts_at === "string") season.starts_at = data.starts_at;
        season.ends_at = end;
      }
      return changed(season);
    }
    if (path === "/season-corrections") {
      if (!state.session.capabilities.includes("correct_season"))
        return denied();
      const target = state.seasons.find(s => s.season_id === data.target_season_id);
      if (!target || target.state === "closed") return conflict();
      if (data.object_kind === "merit") {
        const merit = state.merits.find(m => m.merit_id === data.object_id);
        if (!merit || mismatch(data, merit)) return conflict();
        const source = state.seasons.find(s => s.season_id === merit.season_id);
        if (!source || source.state === "closed") return conflict();
        if (target === source || target.state === "planned" ||
            !["chair_merit", "block_volunteer"].includes(merit.source_kind))
          return fail(422, "invalid_input", "Проверьте сезон и вид работы");
        const issue = savedMeritIssue([merit], target);
        if (issue) return issue;
        merit.season_id = target.season_id;
        merit.revision++;
        return [200, { object_kind: "merit", object_id: merit.merit_id, source_season_id: source.season_id,
          target_season_id: target.season_id, revision: merit.revision }];
      }
      const event = state.events.find((e) => e.event_id === data.object_id);
      if (!event || mismatch(data, event)) return conflict();
      if (event.is_closed) return closedEvent();
      if (state.seasons.find(s => s.season_id === event.season_id)?.state === "closed") return conflict();
      if (eventAfterEnd(target.ends_at, event))
        return fail(422, "invalid_input", "Мероприятие выходит за конец сезона");
      const late = state.subevents.find(sub => sub.event_id === event.event_id &&
        eventAfterEnd(target.ends_at, sub));
      if (late) return fail(422, "subevent_season_dates", "Проверьте даты подмероприятия", { subject: late.title });
      const source = event.season_id;
      const subs = state.subevents
        .filter((s) => s.event_id === event.event_id)
        .map((s) => s.subevent_id);
      const merits = state.merits.filter(m => m.event_id === event.event_id ||
        (m.scope?.kind === "subevent" && subs.includes(m.scope.id)));
      const issue = savedMeritIssue(merits, target);
      if (issue) return issue;
      event.season_id = target.season_id;
      event.revision++;
      state.tasks
        .filter((t) => t.scope.kind === "subevent" && subs.includes(t.scope.id))
        .forEach((t) => {
          t.season_id = event.season_id;
        });
      state.reports
        .filter(
          (r) => r.owner_id === event.event_id || subs.includes(r.owner_id),
        )
        .forEach((r) => {
          r.season_id = event.season_id;
        });
      for (const merit of merits) {
        merit.season_id = event.season_id;
        merit.revision++;
      }
      return [
        200,
        {
          object_kind: data.object_kind,
          object_id: data.object_id,
          source_season_id: source,
          target_season_id: event.season_id,
          revision: event.revision,
        },
      ];
    }
    if (path === "/events" && parts.length === 1) {
      if (method === "get")
        return list(
          options.scenario === "empty"
            ? []
            : clone(
                filter(state.events, url),  // event cards are visible to everyone (УВ-3)
              ).map(event => withDeputies(eventView(event), url)),
        );
      if (!state.session.capabilities.includes("create_event")) return denied();
      // As on the server: an existing series must be an event series.
      if (data.report_series_id && !state.events.some((e) => e.report_series_id === data.report_series_id))
        return fail(422, "invalid_input", "Invalid report_series_id for event");
      const event: Event = {
        ...(data as unknown as Event),
        event_id: id("event"),
        report_series_id: (data.report_series_id as string | undefined) ?? id("series"),
        leaders: [],
        starts_at: typeof data.starts_at === "string" ? data.starts_at : null,
        ends_at: typeof data.ends_at === "string" ? data.ends_at : null,
        all_day: !!data.all_day,
        revision: 1,
        capabilities: state.events[0]?.capabilities ?? [],
      };
      const season = state.seasons.find(entry => entry.season_id === event.season_id);
      if (season && eventAfterEnd(season.ends_at, event))
        return fail(422, "invalid_input", "Мероприятие выходит за конец сезона");
      state.events.push(event);
      return [201, clone(event)];
    }
    if (parts[0] === "events" || parts[0] === "subevents") {
      const isEvent = parts[0] === "events";
      const item = isEvent
        ? state.events.find((e) => e.event_id === parts[1])
        : state.subevents.find((s) => s.subevent_id === parts[1]);
      if (!item) return fail(404, "not_found", "Мероприятие недоступно");
      if ("season_id" in item && method === "post" && (parts[2] === "close" || parts[2] === "reopen")) {
        if (role !== "chair" && role !== "chair-deputy") return denied();
        if (state.seasons.find(s => s.season_id === item.season_id)?.state === "closed")
          return fail(409, "season_closed", "Сезон закрыт");
        if (mismatch(data, item)) return conflict();
        const closed = parts[2] === "close";
        if (!!item.is_closed === closed) return [200, eventView(item)];
        item.is_closed = closed;
        item.closed_at = closed ? mockNow : null;
        item.revision++;
        return [200, eventView(item)];
      }
      const ownerEvent = parentOf(item);
      if (method !== "get" && (parts.length === 2 || ["hr", "leaders", "organizers", "meeting"].includes(parts[2]))) {
        if (ownerEvent && seasonClosed(ownerEvent)) return fail(409, "season_closed", "Сезон закрыт");
        if (ownerEvent?.is_closed) return denied();
      }
      // Unreadable reads answer as missing ones (A-SEC-6); commands are refused.
      const hidden = () => (method === "get" ? fail(404, "not_found", "Объект недоступен") : denied());
      if (!isEvent && parts.length === 2 && method === "get") {
        return [200, withDeputies(publicSubevent(item as Subevent), url)];
      }
      if (!isEvent && parts[2] === "hr") {
        if (!["chair", "chair-deputy", "hr"].includes(role)) return denied();
        if (mismatch(data, item)) return conflict();
        const sub = item as Subevent;sub.hr = state.people.find(person => person.user_id === Number(data.user_id)) ?? null;return changed(sub);
      }
      if (!isEvent && !readsSubevent(parts[1])) return hidden();
      if (parts[2] === "meeting") {
        const kind = isEvent ? "event" : "subevent";
        // Same rule as the server: the owner's capabilities decide reading and writing.
        if (!item.capabilities.includes("view_meeting")) return hidden();
        const meeting = state.meetings.find(
          (m) => m.owner_kind === kind && m.owner_id === parts[1],
        );
        if (method === "get") return [200, clone(meeting ?? null)];
        if (!item.capabilities.includes("edit_meeting")) return denied();
        if (method === "delete" && (!data.expected_meeting_id || !data.expected_revision))
          return fail(422, "invalid_input", "Укажите объявление и его версию");
        if (meeting && (data.expected_revision !== meeting.revision || data.expected_meeting_id !== meeting.meeting_id))
          return conflict();
        if (!meeting && method === "put" && (data.expected_meeting_id != null || data.expected_revision != null))
          return conflict();
        if (method === "delete") {
          state.meetings = state.meetings.filter((m) => m !== meeting);
          return [200, {}];
        }
        const saved: Meeting = {
          ...(data as unknown as Meeting),
          meeting_id: meeting?.meeting_id ?? id("meeting"),
          owner_kind: kind,
          owner_id: parts[1],
          revision: (meeting?.revision ?? 0) + 1,
          capabilities: item.capabilities.filter((c) => c === "edit_meeting" || c === "delete_meeting"),
        };
        state.meetings = [
          ...state.meetings.filter((m) => m !== meeting),
          saved,
        ];
        return [200, clone(saved)];
      }
      if (isEvent && parts[2] === "meetings" && method === "get") {
        // GET /subevents/{id}/meeting per readable team, in one answer.
        return list(state.subevents.filter((s) => s.event_id === parts[1] && readsSubevent(s.subevent_id) && s.capabilities.includes("view_meeting"))
          .flatMap((s) => { const meeting = state.meetings.find((m) => m.owner_kind === "subevent" && m.owner_id === s.subevent_id);return meeting ? [{ subevent_id: s.subevent_id, subevent_title: s.title, meeting: clone(meeting) }] : []; })
          .sort((a, b) => a.meeting.starts_at.localeCompare(b.meeting.starts_at)));
      }
      if (isEvent && parts[2] === "subevents") {
        if (method === "get")
          return list(
            state.subevents.filter((s) => s.event_id === parts[1]).map(sub => withDeputies(publicSubevent(sub), url)),
          );
        if (!state.manager) return denied();
        // As on the server: an existing series must be a child series of the parent's.
        const parent = state.events.find((e) => e.event_id === parts[1]);
        if (parent?.is_closed) return closedEvent();
        if (data.report_series_id && state.subevents.some(x => x.event_id === parts[1] && x.report_series_id === data.report_series_id))
          return duplicateSeries();
        const parentSeries = parent?.report_series_id;
        if (data.report_series_id && !state.subevents.some((x) => x.report_series_id === data.report_series_id
          && state.events.find((e) => e.event_id === x.event_id)?.report_series_id === parentSeries))
          return fail(422, "invalid_input", "Invalid report_series_id for subevent: must be child series of parent event");
        const key = typeof data.queue_key === "string" && data.queue_key ? data.queue_key : `Q${sequence + 1}`;
        if (isReservedQueue(key) || state.queues.some(queue => queue.key === key)) return fail(409, "queue_key_conflict", "Ключ уже используется");
        const responsible = state.people.find(person => person.user_id === data.responsible_user_id);
        if (data.responsible_user_id && !responsible) return fail(422, "inactive_user", "Выберите действующего участника");
        const sub: Subevent = {
          ...(data as unknown as Subevent),
          subevent_id: id("subevent"),
          event_id: parts[1],
          leaders: responsible ? [{user: clone(responsible), role_assignment_id: id("leader"), deputy_user_ids: [], capabilities: [], revision: 1}] : [],
          organizer_user_ids: [],
          report_series_id: (data.report_series_id as string | undefined) ?? id("series"),
          revision: 1,
          capabilities: state.subevents[0]?.capabilities ?? [],
        };
        const season = state.seasons.find(entry => entry.season_id === parent?.season_id);
        if (season && eventAfterEnd(season.ends_at, sub))
          return fail(422, "invalid_input", "Подмероприятие выходит за конец сезона");
        state.subevents.push(sub);
        state.queues.push({ queue_id: id("queue"), key, name: String(data.queue_name || `Задачи команды ${sub.title}`),
          access: "granted", capabilities: [], scope: {kind: "subevent", id: sub.subevent_id},
          can_request_access: false, access_request_status: null,
          owner: teamOwners("subevent", sub.subevent_id)[0], revision: 1 });
        syncTeamOwners("subevent", sub.subevent_id);
        return [201, clone(sub)];
      }
      if (isEvent && parts[2] === "copy") {
        if (!state.session.capabilities.includes("create_event"))
          return denied();
        const series = state.subevents.filter(s => s.event_id === parts[1]).map(s => s.report_series_id).filter(Boolean);
        if (new Set(series).size !== series.length) return duplicateSeries();
        const event = {
          ...clone(item as Event),
          ...data,
          event_id: id("event"),
          is_closed: false,
          closed_at: null,
          leaders: [],
          revision: 1,
        } as Event;
        const subs = state.subevents
          .filter((s) => s.event_id === parts[1])
          .map((s) => ({
            ...clone(s),
            subevent_id: id("subevent"),
            event_id: event.event_id,
            leaders: [],
            organizer_user_ids: [],
            revision: 1,
          }));
        state.events.push(event);
        state.subevents.push(...subs);
        return [200, { event: clone(event), subevents: clone(subs) }];
      }
      if (method === "get") return [200, withDeputies(eventView(item), url)];
      if (!state.manager) return denied();
      if (mismatch(data, item)) return conflict();
      if (parts[2] === "leaders") {
        const selected = data.user_ids as number[];
        if ("subevent_id" in item) {
          const current = item.organizer_user_ids.filter(uid => !selected.includes(uid));
          const outgoing = item.leaders.flatMap(leader => {
            const uid = leader.user.user_id;
            return uid !== null && !selected.includes(uid) && !current.includes(uid) ? [uid] : [];
          }).sort((left, right) => left - right);
          item.organizer_user_ids = [...current, ...outgoing];
        }
        item.leaders = selected.map(
          (uid) =>
            item.leaders.find((l) => l.user.user_id === uid) ?? {
              role_assignment_id: id("leader"),
              user: state.people.find((p) => p.user_id === uid)!,
              deputy_user_ids: [],
              revision: 1,
              capabilities: ["manage_deputies"],
            },
        );
        syncTeamOwners(isEvent ? "event" : "subevent", parts[1]);
      } else if (parts[2] === "organizers" && "subevent_id" in item) {
        const selected = data.user_ids as number[];
        if (item.leaders.some(leader => leader.user.user_id !== null && selected.includes(leader.user.user_id))) {
          return fail(409, "active_subevent_leader", "Действующий ответственный уже руководит подмероприятием");
        }
        item.organizer_user_ids = selected;
      } else {
        const season = state.seasons.find(entry => entry.season_id === ownerEvent?.season_id);
        if (season && ["starts_at", "ends_at", "all_day"].some(key => key in data)
          && eventAfterEnd(season.ends_at, { ...item, ...data }))
          return fail(422, "invalid_input", "Период выходит за конец сезона");
        Object.assign(item, data);
      }
      return changed(item);
    }
    if (parts[0] === "role-assignments") {
      const leader = [...state.events, ...state.subevents, ...state.blocks]
        .flatMap((x) =>
          "leaders" in x ? x.leaders : x.master ? [x.master] : [],
        )
        .find((l) => l.role_assignment_id === parts[1]);
      if (!leader || !state.manager) return denied();
      const owner = [...state.events, ...state.subevents].find(item => item.leaders.includes(leader));
      if (owner && !eventView(owner).leaders.find(l => l.role_assignment_id === parts[1])?.capabilities.includes("manage_deputies"))
        return denied();
      if (mismatch(data, leader)) return conflict();
      if ((data.user_ids as number[]).length > 2)
        return fail(422, "deputy_limit", "At most 2 deputies allowed per leader", { limit: 2 });
      const block = state.blocks.find(item => item.master === leader);
      if (block && (data.user_ids as number[]).some(uid => !block.members.some(m => m.user.user_id === uid)))
        return fail(409, "block_membership_required", "Сначала нужно вступить в блок");
      leader.deputy_user_ids = data.user_ids as number[];
      return changed(leader);
    }
    if (path === "/report-series/continuable" && method === "get") {
      // Like the server (PB-11): the series a new event or a new subevent of the parent may
      // continue, with the latest instance whose series link the reader may see.
      const parentId = url.searchParams.get("parent_event_id");
      const parent = parentId ? state.events.find((event) => event.event_id === parentId) : undefined;
      if (parentId && !parent) return fail(404, "not_found", "Event not found");
      const children = (eventId: string) => state.subevents.filter((sub) => sub.event_id === eventId).map(publicSubevent);
      const used = new Set(parent ? children(parent.event_id).flatMap((sub) => sub.report_series_id ? [sub.report_series_id] : []) : []);
      const instances = parent
        ? state.events.filter((event) => event.report_series_id === parent.report_series_id && event.event_id !== parent.event_id)
          .flatMap((event) => children(event.event_id).map((sub) => ({ series: sub.report_series_id, title: sub.title, season_id: event.season_id })))
        : state.events.map((event) => ({ series: event.report_series_id, title: event.title, season_id: event.season_id }));
      const rank = (seasonId: string) => state.seasons.find((season) => season.season_id === seasonId)?.sequence_number ?? 0;
      return list(mockReportSeries
        .filter((x) => (parent ? x.owner_kind === "subevent" && x.parent_series_id === parent.report_series_id : x.owner_kind === "event") && !used.has(x.series_id))
        .map((x) => {
          const latest = instances.filter((i) => i.series === x.series_id).sort((a, b) => rank(b.season_id) - rank(a.season_id))[0];
          return { ...x, latest: latest ? { title: latest.title, season_id: latest.season_id, season_title: state.seasons.find((season) => season.season_id === latest.season_id)?.title ?? null } : null };
        }));
    }
    if (path === "/report-series")
      return list(clone(mockReportSeries));
    if (path === "/task-queues/create-access" && method === "get")
      return [200, { can_create_task: state.queues.some(queue => visibleQueue(queue, false).capabilities.includes("create_task")) }];
    if (path === "/task-queues/first-task" && method === "get") {
      const scope = { kind: url.searchParams.get("scope_kind"), id: url.searchParams.get("scope_id") ?? "" } as ScopeRef;
      const place = queuePlace({ scope } as TaskQueue);
      if (!place.scope_title) return fail(404, "not_found", "Нет такой команды");
      const sub = state.subevents.find(item => scope.kind === "subevent" && item.subevent_id === scope.id);
      const event = state.events.find(item => item.event_id === (sub?.event_id ?? scope.id));
      const block = state.blocks.find(item => scope.kind === "block" && item.block_id === scope.id);
      const uid = state.session.user_id;
      const humanIds = (leaders: Event["leaders"]) => leaders.flatMap(lead => [lead.user.user_id, ...lead.deputy_user_ids]);
      const canManage = queueCreateScopes().some(item => item.kind === scope.kind && item.id === scope.id) || sub?.hr?.user_id === uid || block?.hr?.user_id === uid;
      const readable = trackerAdmin || canManage || (event && readsEvent(event.event_id)) || readsScopeTask({ scope } as Task);
      if (!readable || !place.task_creation?.available || (sub ?? event ?? block)?.capabilities.includes("create_task") === false) return denied();
      const eligible = sub ? [...sub.organizer_user_ids, ...humanIds(sub.leaders)] : block
        ? [...block.members.map(member => member.user.user_id), ...humanIds(block.master ? [block.master] : [])]
        : event ? [...humanIds(event.leaders), ...state.subevents.filter(item => item.event_id === event.event_id).flatMap(item => [...item.organizer_user_ids, ...humanIds(item.leaders)])] : [];
      return [200, { title: place.scope_title, season_id: place.season?.season_id ?? null,
        assignable_users: canManage ? state.people.map(person => ({ ...person, can_watch: eligible.includes(person.user_id) })) : null, can_record_historical_task: false }];
    }
    if (parts[0] === "task-queues") {
      if (parts.length === 1) {
        if (method === "get") { const scopes = queueCreateScopes();return [200, { items: state.queues.map(queue => visibleQueue(queue, false)), next_cursor: null, create_scopes: scopes, can_create_queue: scopes.length > 0 }]; }
        if (state.session.account_state !== "active") return denied();
        const scope = data.scope as Record<string, unknown> | null | undefined;
        if (!scope || Object.keys(scope).some(key => !["kind", "id"].includes(key)) || !["block", "event", "subevent", "chair"].includes(String(scope.kind)) || typeof scope.id !== "string") return fail(422, "validation_error", "Требуется точный контекст команды");
        if (eventFor({ kind: String(scope.kind), id: scope.id })?.is_closed) return closedEvent();
        if (!queueCreateScopes().some(item => item.kind === scope.kind && item.id === scope.id)) return denied();
        if (!/^[A-Z][A-Z0-9]{0,31}$/.test(String(data.key))) return fail(422, "validation_error", "Проверьте ключ очереди");
        if (data.key === "KKR") return fail(409, "control_queue_conflict", "Ключ KKR зарезервирован");
        if (isFeedbackQueue(data.key) || state.queues.some(q => q.key === data.key)) return fail(409, "queue_key_conflict", "Ключ очереди уже занят");
        const owners = teamOwners(String(scope.kind), scope.id);
        const owner = owners[0];
        const manages = owners.some(row => row.user_id === state.session.user_id);
        if (data.owner_user_id !== undefined && !owners.some(row => row.user_id === data.owner_user_id)) return denied();
        const queue: TaskQueue = { queue_id: id("queue"), name: String(data.name), key: String(data.key), scope: data.scope ? clone(data.scope) as TaskQueue["scope"] : null, owner: clone(owner), owners: clone(owners), is_private: !!data.is_private, revision: 1, created_at: mockNow, access: "granted", can_request_access: false, access_request_status: null, capabilities: ["create_task", ...(manages ? ["manage_queue", "view_queue_requests"] : [])] };
        state.queues.push(queue);return [200, visibleQueue(queue)];
      }
      const readQueue = parts.length === 2 && method === "get";
      const queue = state.queues.find(q => q.queue_id === parts[1] || (readQueue && q.key === parts[1]));
      if (!queue) return fail(404, "not_found", "Очередь недоступна");
      const owns = ownsQueue(queue);
      if (parts[2] === "access-requests") {
        if (parts.length === 3 && method === "get") return owns ? list(clone(queueRequests.filter(r => r.queue_id === queue.queue_id))) : denied();
        if (parts.length === 3) {
          if (!visibleQueue(queue).can_request_access) return denied();
          const item: TaskQueueAccessRequest & { queue_id: string } = { request_id: id("queue-request"), queue_id: queue.queue_id, user: clone(state.user), message: String(data.message ?? ""), status: "pending", created_at: mockNow, revision: 1, capabilities: [] };
          queueRequests.push(item);return [201, visibleQueue(queue)];
        }
        if (parts[4] === "cancel") {
          const item=queueRequests.find(r=>r.request_id===parts[3]&&r.queue_id===queue.queue_id&&r.user.user_id===state.session.user_id);
          if(!item)return denied();if(mismatch(data,item))return conflict();if(item.status!=="pending")return fail(409,"conflict","Запрос уже обработан");
          item.status="cancelled";item.revision++;return [200,visibleQueue(queue)];
        }
        if (!owns) return denied();
        const item = queueRequests.find(r => r.request_id === parts[3] && r.queue_id === queue.queue_id);
        if (!item) return fail(404, "not_found", "Запрос недоступен");
        if (mismatch(data, item) || item.status !== "pending") return conflict();
        item.status = parts[4] === "approve" ? "approved" : "rejected";item.capabilities = [];return changed(item);
      }
      if (parts[2] === "members") {
        if (!owns) return denied();
        const item = queueRequests.find(r => r.queue_id === queue.queue_id && r.user.user_id === Number(parts[3]) && r.status === "approved");
        if (!item) return fail(404, "not_found", "Участник недоступен");
        if (mismatch(data, item)) return conflict();
        item.status = "revoked";return changed(item);
      }
      if (!readsQueue(queue)) return queueRefusal(queue);
      if (method === "get") return [200, visibleQueue(queue)];
      if (!owns) return denied();
      if (mismatch(data, { revision: queue.revision! })) return conflict();
      if (queue.scope && data.owner_user_id !== undefined && !ownsQueue(queue, Number(data.owner_user_id)))
        return fail(422, "queue_owner_managed", "Владельцы очереди определяются руководством команды");
      if (typeof data.name === "string") queue.name = data.name;
      if (typeof data.is_private === "boolean") queue.is_private = data.is_private;
      if (!queue.scope && data.owner_user_id !== undefined) queue.owner = state.people.find(p => p.user_id === Number(data.owner_user_id)) ?? queue.owner;
      queue.revision!++;return [200, visibleQueue(queue)];
    }
    if (path === "/tasks/facets" && method === "get") return [200, taskFacets()];
    // The role-picker demo has no VK chat or simulated confirmation. Ordinary task
    // creation remains usable; the full binding flow is covered by local API/e2e tests.
    if (path === "/tasks/chat-context" && method === "get") {
      const queue = state.queues.find(item => item.queue_id === url.searchParams.get("queue_id"));
      if (url.searchParams.has("queue_id") && (!queue || queue.deleted_at || !readsQueue(queue)))
        return fail(404, "not_found", "Очередь недоступна");
      if (queue && (queue.is_private || ["WEBSUPPORT", "KKR"].includes(queue.key)))
        return [200, { available: false, reason: "private_queue" }];
      const kind = queue ? queue.scope?.kind : url.searchParams.get("scope_kind"), id = queue ? queue.scope?.id : url.searchParams.get("scope_id");
      if (kind !== "block" && kind !== "event") return [200, { available: false, reason: "unsupported_scope" }];
      const block = kind === "block" && state.blocks.find(item => item.block_id === id);
      const event = kind === "event" && state.events.find(item => item.event_id === id);
      const uid = state.session.user_id;
      const manager = state.chair || role === "chair-deputy" || state.session.service_account
        || (block && block.master?.user.user_id === uid) || (event && event.leaders.some(leader => leader.user.user_id === uid));
      if (!id || (!block && !event) || (!queue && !manager && !trackerAdmin &&
          !(event ? readsEvent(id) : readsScopeTask({ scope: { kind, id } } as Task))))
        return fail(404, "not_found", "Команда недоступна");
      if (block && block.archived_at) return [200, { available: false, reason: "block_archived" }];
      if (!manager) return [200, { available: false, reason: "forbidden" }];
      const closed = event && (event.closed_at || !liveSeason(event.season_id));
      return [200, { scope: { kind, id }, binding: null, available: false, reason: closed ? "event_closed" : "no_chat",
        can_manage: true, bot_online: false, recipient_mode: url.searchParams.get("assignee_user_ids") ? "assignees" : "all", missing_vk_user_ids: [] }];
    }
    if (path === "/tasks") {
      if (method === "get") {
        // Like the server: a queue filter first runs the queue's own check (404, 403 with its body).
        const address = url.searchParams.get("queue_id");
        const listedQueue = address ? state.queues.find(q => q.queue_id === address || q.key === address) : undefined;
        if (address && !listedQueue) return fail(404, "not_found", "Очередь недоступна");
        if (listedQueue && !readsQueue(listedQueue)) return queueRefusal(listedQueue);
        let tasks = filter(state.tasks, url).filter(readsTask);
        if (listedQueue) tasks = tasks.filter(t => t.queue?.queue_id === listedQueue.queue_id);
        // The mock's KKR control epics are the tasks of a queue keyed KKR.
        if (url.searchParams.get("exclude_kkr_control") === "true") tasks = tasks.filter(t => t.queue?.key !== "KKR");
        if (url.searchParams.get("scope_id"))
          tasks = tasks.filter(
            (t) => t.scope.id === url.searchParams.get("scope_id"),
          );
        if (url.searchParams.get("mine") === "true")
          tasks = tasks.filter(task => personalTask(task, url.searchParams.get("watching") === "true"));
        if (url.searchParams.get("live_only") === "true")
          tasks = tasks.filter(task => liveSeason(task.season_id));
        if (url.searchParams.get("status")) tasks = tasks.filter(t => (t.status ?? t.assignments[0]?.status) === url.searchParams.get("status"));
        const query = (url.searchParams.get("q") ?? "").toLowerCase();
        if (query) tasks = tasks.filter(t => `${t.title} ${t.task_key ?? ""} ${t.description.body}`.toLowerCase().includes(query));
        const unfinished = (task: Task) => !["closed", "cancelled"].includes(publicStatus(task.status));
        if (url.searchParams.get("unfinished") === "true") tasks = tasks.filter(unfinished);
        if (url.searchParams.get("overdue") === "true") tasks = tasks.filter(task => overdueTask(task, Date.parse(options.now ?? mockNow)));
        if (url.searchParams.get("assignee_user_id")) tasks = tasks.filter(t => t.assignments.some(a => a.assignee.user_id === Number(url.searchParams.get("assignee_user_id"))));
        if (url.searchParams.has("task_type") && !["task", "backlog", "epic"].includes(url.searchParams.get("task_type")!)) return fail(422, "invalid_input", "Неизвестный тип задачи");
        if (url.searchParams.has("priority") && !["low", "normal", "high", "urgent"].includes(url.searchParams.get("priority")!)) return fail(422, "invalid_input", "Неизвестный приоритет");
        if (url.searchParams.has("favorite") && !["true", "false"].includes(url.searchParams.get("favorite")!)) return fail(422, "invalid_input", "Проверьте фильтр избранного");
        tasks.forEach(hydrateTask);
        if (url.searchParams.has("task_type")) tasks = tasks.filter(task => task.task_type === url.searchParams.get("task_type"));
        if (url.searchParams.has("priority")) tasks = tasks.filter(task => task.priority === url.searchParams.get("priority"));
        if (url.searchParams.has("favorite")) tasks = tasks.filter(task => !!task.is_favorite === (url.searchParams.get("favorite") === "true"));
        const from = url.searchParams.get("date_from"), until = url.searchParams.get("date_to");
        if (from && !Number.isFinite(Date.parse(from)) || until && !Number.isFinite(Date.parse(until))) return fail(422, "invalid_input", "Проверьте период");
        if (from) tasks = tasks.filter(task => !!task.deadline_at && Date.parse(task.deadline_at) >= Date.parse(from));
        const planningStart = (task: Task) => {
          const starts = task.starts_at ?? task.created_at;
          return !starts || task.deadline_at && Date.parse(starts) > Date.parse(task.deadline_at) ? task.deadline_at : starts;
        };
        if (until) tasks = tasks.filter(task => !!planningStart(task) && Date.parse(planningStart(task)!) < Date.parse(until));
        const sort = url.searchParams.get("sort"), direction = url.searchParams.get("order") === "desc" ? -1 : 1;
        const priorities = { low: 0, normal: 1, high: 2, urgent: 3 };
        const sortValue = (task: Task) => sort === "priority" ? String(priorities[task.priority ?? "normal"]) : sort === "starts" ? planningStart(task) : sort === "updated" ? task.updated_at ?? task.created_at ?? "" : sort === "created" ? task.created_at ?? "" : task.deadline_at;
        tasks = [...tasks].sort((a, b) => { const left = sortValue(a), right = sortValue(b);if (left == null || right == null) return left == null && right == null ? a.task_id.localeCompare(b.task_id) : left == null ? 1 : -1;return direction * (left.localeCompare(right) || a.task_id.localeCompare(b.task_id)); });
        if (options.scenario === "empty") tasks = [];
        const offset = Number((url.searchParams.get("cursor") ?? "mock:0").split(":")[1]), limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 20));
        const facets = url.searchParams.get("include_facets") === "false" ? {} : taskFacets();
        return [200, { items: tasks.slice(offset, offset + limit).map(visibleTask), total: tasks.length, ...facets, next_cursor: offset + limit < tasks.length ? `mock:${offset + limit}` : null }];
      }
      const extraTask = extraInputs(data, ["queue_id", "scope", "season_id", "title", "description", "deadline_at", "assignees", "watcher_user_ids", "file_ids", "parent_task_id", "criteria", "task_type", "priority", "starts_at", "starts_all_day", "deadline_all_day", "historical_entry", "checklist", "chat_announcement", "initial_link", "idempotency_key"]);if (extraTask) return extraTask;
      const initialLink = data.initial_link as { source_task_id: string; expected_revision: number; kind: TaskLinkKind } | undefined;
      const intent = initialLink ? { ...data, initial_link: { source_task_id: initialLink.source_task_id, kind: initialLink.kind } } : data;
      const repeatedTask = repeated(intent, "task");if (repeatedTask) return repeatedTask;
      const stage2 = stage2Patch(data);if (stage2.error) return stage2.error;
      const selectedQueue = state.queues.find(q => q.queue_id === data.queue_id);
      if (selectedQueue ? !readsQueue(selectedQueue) : !data.scope || !(trackerAdmin || readsScopeTask({ scope: data.scope } as Task))) return denied();
      if (isFeedbackQueue(selectedQueue?.key)) return denied();
      if (!state.manager && selectedQueue?.key !== "TRAIN" && ((data.assignees ?? []) as { user_id: number }[]).some(a => a.user_id !== state.session.user_id)) return denied();
      const chosenScope: Task["scope"] = selectedQueue?.scope ?? (selectedQueue ? { kind: "queue", id: selectedQueue.queue_id } : clone(data.scope) as Task["scope"]);
      if (selectedQueue && queuePlace(selectedQueue).task_creation?.available === false) return fail(409, queuePlace(selectedQueue).task_creation!.reason!, "Очередь не принимает задачи");
      if (eventFor(chosenScope)?.is_closed) return closedEvent();
      if (!data.season_id && chosenScope.kind !== "block") return fail(422, "task_season_required", "Укажите сезон");
      const task: Task = {
        season_id: data.season_id ? String(data.season_id) : null,
        scope: chosenScope,
        title: String(data.title),
        description: publicSubmission(data.description),
        deadline_at: typeof data.deadline_at === "string" ? data.deadline_at : null,
        deadline_all_day: data.deadline_all_day === true,
        task_id: id("task"),
        ...stage2.value,
        task_key: `TASK-${state.tasks.length + 1}`, status: "open", created_by: clone(state.user), created_at: mockNow, updated_at: mockNow,
        scope_title: chosenScope.kind === "queue" ? selectedQueue?.name : chosenScope.kind === "block" ? state.blocks.find(b => b.block_id === chosenScope.id)?.name : state.subevents.find(t => t.subevent_id === chosenScope.id)?.title,
        attachments: [], submissions: [], revision: 1,
        capabilities: ["change_task_status", "join_task", "watch_task", "remove_task_assignee", "submit_task_result", "edit_task_description", "edit_task", "comment_task", "view_assessment_inputs", "attach_task_file", "review_task", ...(((data.assignees ?? []) as { user_id: number }[]).some(a => a.user_id === state.session.user_id) ? ["start_task", "resume_task", "request_task_help", "submit_task_result"] : [])],
        assignments: (
          (data.assignees ?? []) as { user_id: number; hours: number }[]
        ).map((a) => ({
          assignment_id: id("assignment"),
          assignee: state.people.find((p) => p.user_id === a.user_id)!,
          status: "assigned",
          submissions: [],
          assignee_unavailable_reason: null,
          review_note: null,
          revision: 1,
          capabilities: [
            "review_assignment",
            "view_assessment_inputs",
            "edit_assessment_inputs",
            "reassign_assignment",
            ...(a.user_id === state.session.user_id
              ? ["start_assignment", "request_help", "submit_result"]
              : []),
          ],
        })),
      };
      if (task.task_type !== "backlog" && !task.deadline_at) return fail(422, "invalid_input", "Для обычной задачи нужен срок");
      const linked = initialLink && state.tasks.find(item => item.task_id === initialLink.source_task_id && readsTask(item));
      let newLink: typeof taskLinks[number] | undefined;
      if (initialLink) {
        if (!linked) return fail(404, "not_found", "Исходная задача недоступна");
        hydrateTask(linked);
        if (!linked.capabilities.some(cap => cap === "add_task_links" || cap === "manage_task_links")) return denied();
        if (mismatch(initialLink, linked)) return conflict();
        const { kind } = initialLink;
        if (!["related", "blocks", "blocked_by", "epic", "epic_member"].includes(kind)) return fail(422, "invalid_input", "Неизвестный тип связи");
        const supportReference = kind === "related" && state.queues.some(queue => isFeedbackQueue(queue.key)
          && [linked.queue?.queue_id, selectedQueue?.queue_id].includes(queue.queue_id) && readsQueue(queue));
        if (linked.season_id !== task.season_id && !supportReference) return fail(422, "invalid_input", "Связанные задачи должны быть в одном сезоне");
        let source = linked, target = task;
        if (kind === "blocked_by" || kind === "epic_member" || kind === "related" && linked.task_id > task.task_id) [source, target] = [target, source];
        const canonical = kind === "blocked_by" ? "blocks" : kind === "epic_member" ? "epic" : kind;
        if (canonical === "epic" && ((source.task_type ?? "task") !== "task" || target.task_type !== "epic")) return fail(422, "invalid_input", "Типы задач несовместимы с этой связью");
        if (canonical === "epic" && taskLinks.some(link => link.kind === "epic" && link.source === source.task_id)) return fail(409, "task_epic_conflict", "У задачи уже есть эпик");
        newLink = { link_id: id("task-link"), source: source.task_id, target: target.task_id, kind: canonical };
      }
      if (data.historical_entry) historicalTasks.add(task.task_id);
      if (task.task_type !== "backlog") taskInputs.set(task.task_id, {
        task_id: task.task_id,
        assigned_at: data.historical_entry ? task.starts_at! : mockNow,
        starts_at: task.starts_at ?? null,
        starts_all_day: !!task.starts_all_day,
        deadline_at: task.deadline_at,
        deadline_all_day: !!task.deadline_all_day,
        // As on the server, a criterion the client did not name is false.
        criteria: { ...emptyCriteria(), ...clone(data.criteria ?? {}) } as TaskInputs["criteria"],
        public_revision: task.revision,
        revision: 1,
        capabilities: inputsCaps(),
      });
      task.assignments.forEach((a, i) =>
        state.assessments.push({
          assignment_id: a.assignment_id,
          hours: ((data.assignees ?? []) as { hours?: number }[])[i].hours ?? 0,
          evaluation: null,
          effective_completed_at: null,
          revision: 1,
          capabilities: inputsCaps(),
        }),
      );
      const queue = selectedQueue ?? (!data.queue_id && state.queues.find(q =>
        !isReservedQueue(q.key) && q.scope?.id === task.scope.id && q.scope?.kind === task.scope.kind));
      if (queue) { task.queue = { queue_id: queue.queue_id, name: queue.name, key: queue.key };task.task_key = nextQueueKey(queue); }
      if (typeof data.parent_task_id === "string") { const parent = state.tasks.find(t => t.task_id === data.parent_task_id);if (parent) { task.parent_task_id = parent.task_id;task.parent_task = { task_id: parent.task_id, task_key: parent.task_key!, title: parent.title }; } }
      task.assignees = task.assignments.map(a => a.assignee);task.watchers = ((data.watcher_user_ids ?? []) as number[]).map(uid => state.people.find(p => p.user_id === uid)!).filter(Boolean);task.attachments = taskFiles(data.file_ids);refreshRoster(task);
      state.tasks.push(task);rememberTask(task, "task_created", "Создана задача");
      if (newLink && linked) {
        taskLinks.push(newLink);
        linked.revision++;task.revision++;
        rememberLink(linked, task, true);rememberLink(task, linked, true);
      }
      rememberKey(intent, "task", () => visibleTask(state.tasks.find(item => item.task_id === task.task_id) ?? task));
      return [201, visibleTask(task)];
    }
    if (parts[0] === "tasks") {
      const task = state.tasks.find((t) => t.task_id === parts[1])
        ?? (method === "get" && parts.length === 2 ? state.tasks.find(t => t.task_key === parts[1].toUpperCase() || t.task_id === taskAliases.get(parts[1].toUpperCase())) : undefined);
      if (!task) return fail(404, "not_found", "Задача недоступна");
      if (!readsTask(task))
        return method === "get" ? fail(404, "not_found", "Задача недоступна") : denied();
      if (parts[2] === "move-targets" || parts[2] === "move") {
        if (!movable(task)) return denied();
        const destinations = moveTargets(task);
        if (method === "get") return [200, destinations.map(({queue, season, scope_title, requires_reason}) => ({
          queue_id: queue.queue_id, key: queue.key, name: queue.name,
          scope_title, season_title: season?.title ?? null, requires_reason,
        }))];
        if (mismatch(data, task)) return conflict();
        const destination = destinations.find(item => item.queue.queue_id === data.queue_id);
        if (!destination) return fail(404, "not_found", "Очередь недоступна");
        if (destination.requires_reason && (typeof data.reason !== "string" || !data.reason.trim()))
          return fail(422, "task_move_reason_required", "Укажите причину смены сезона");
        const target = destination.queue;
        const previousQueue = task.queue?.name;
        if (task.task_key) taskAliases.set(task.task_key, task.task_id);
        task.task_key = nextQueueKey(target);
        task.queue = { queue_id: target.queue_id, key: target.key, name: target.name };
        task.scope = target.scope ?? { kind: "queue", id: target.queue_id };
        task.scope_title = destination.scope_title ?? target.name;
        task.season_id = destination.season?.season_id ?? null;
        task.revision++;
        resetMovedAccounting(task);
        rememberTask(task, "task_moved", "Задача перенесена в другую очередь", undefined, undefined,
          [{field: "queue_id", label: "Очередь", before: previousQueue ?? null, after: target.name}]);
        return [200, visibleTask(task)];
      }
      const taskQueue = state.queues.find(queue => queue.queue_id === task.queue?.queue_id);
      const managesAccess = task.created_by?.user_id === state.session.user_id || ownsQueue(taskQueue);
      const mayInviteAssignee = () => {
        if (isReservedQueue(taskQueue?.key)) return false;
        if (managesAccess) return true;
        if (!taskQueue || taskQueue.deleted_at || !readsQueue(taskQueue)
          || state.seasons.some(season => season.season_id === task.season_id && season.state === "closed")) return false;
        const scope = taskQueue.scope;
        if (scope?.kind === "block") return state.blocks.some(block => block.block_id === scope.id && leadsTeam(block.master));
        return scope?.kind === "subevent" && state.subevents.some(sub => sub.subevent_id === scope.id && sub.leaders.some(leadsTeam));
      };
      const candidateReads = (uid: number | null) => {
        if (!uid) return false;
        if (uid === state.session.user_id || uid === task.created_by?.user_id || ownsQueue(taskQueue, uid) || taskGrants.get(task.task_id)?.has(uid)
          || queueRequests.some(item => item.queue_id === taskQueue?.queue_id && item.user.user_id === uid && item.status === "approved")) return true;
        if (taskQueue?.is_private) return false;
        const block = state.blocks.find(item => item.block_id === task.scope.id);
        const sub = state.subevents.find(item => item.subevent_id === task.scope.id);
        return !!(task.scope.kind === "queue" || block?.members.some(item => item.user.user_id === uid)
          || block?.master?.user.user_id === uid || block?.master?.deputy_user_ids.includes(uid)
          || sub?.organizer_user_ids.includes(uid) || sub?.leaders.some(item => item.user.user_id === uid || item.deputy_user_ids.includes(uid)));
      };
      if(parts[2]==="mention-candidates") {
        const readersOnly = url.searchParams.get("readers_only") === "true";
        const invites = !readersOnly && mayInviteAssignee();
        return list(clone(state.people).filter(person => !readersOnly || candidateReads(person.user_id))
          .map(person => ({ ...person, can_assign: readersOnly || invites || candidateReads(person.user_id) })));
      }
      if(parts[2]==="mentions") {
        if(method==="get")return list(clone(managesAccess?mentionRequests.filter(row=>row.task_id===task.task_id):[]));
        if(!managesAccess)return denied();const row=mentionRequests.find(row=>row.request_id===parts[3]&&row.task_id===task.task_id);
        if(!row)return fail(404,"not_found","Призыв недоступен");if(mismatch(data,row))return conflict();if(row.status!=="pending")return fail(409,"conflict","Призыв уже обработан");
        row.status=parts[4]==="approve"?"approved":"rejected";row.revision++;row.capabilities=row.status==="approved"?["revoke_task_access"]:[];
        if(row.status==="approved"&&row.target?.user_id){const ids=taskGrants.get(task.task_id)??new Set<number>();ids.add(row.target.user_id);taskGrants.set(task.task_id,ids);assignmentGrants.get(task.task_id)?.delete(row.target.user_id);}return [200,clone(row)];
      }
      if(parts[2]==="access") {if(!managesAccess)return denied();const uid=Number(parts[3]);taskGrants.get(task.task_id)?.delete(uid);assignmentGrants.get(task.task_id)?.delete(uid);mentionRequests.filter(row=>row.task_id===task.task_id&&row.target?.user_id===uid).forEach(row=>row.capabilities=[]);return [200,{revoked:true}];}
      if(parts[2]==="description-checklist") {
        // Like the server, the offset counts UTF-16 code units (a JavaScript string index).
        if(mismatch(data,task))return conflict();const before=task.description.body,offset=data.offset;
        if(typeof offset!=="number"||typeof data.checked!=="boolean")return fail(422,"invalid_input","Укажите отметку");
        const prefix=before.slice(before.lastIndexOf("\n",offset-1)+1,offset);
        if(!/^(?:[ \t]*>[ \t]?)*[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)+\[$/.test(prefix)||!/[ xX]/.test(before[offset]??"")||before[offset+1]!=="]")return fail(403,"checklist_only","Только отметки чеклиста");
        const body=before.slice(0,offset)+(data.checked?"x":" ")+before.slice(offset+1);if(body.toLowerCase()===before.toLowerCase())return [200,visibleTask(task)];
        task.description=richText(body);task.revision++;rememberTask(task,"task_updated","Изменены отметки чеклиста",undefined,undefined,[{field:"description",before,after:body}]);return [200,visibleTask(task)];
      }
      if (parts[2] === "accounting-batch") {
        if (publicStatus(task.status) === "cancelled") return fail(409,"task_cancelled","Задача отменена");
        if (!task.capabilities.includes("view_assessment_inputs")) return denied();
        if (publicStatus(task.status) !== "closed") return fail(409,"task_not_closed","Сначала закройте задачу");
        const inputs = taskInputs.get(task.task_id) ?? { ...clone(state.inputs), task_id: task.task_id, deadline_at: task.deadline_at };
        const assessments = task.assignments.map(assignment => ({ assignment, inputs: state.assessments.find(row => row.assignment_id === assignment.assignment_id)! }));
        const closed = state.seasons.find(season => season.season_id === task.season_id)?.state === "closed";
        const completedAt = workCompletedAt(task);
        const capabilities = [...inputs.capabilities];
        const historical = historicalTasks.has(task.task_id);
        const canCorrect = !historical && task.closed_at && capabilities.includes("edit_assessment_inputs") &&
          (closed ? state.global : kkrGlobal()
            || task.scope.kind === "block" && state.blocks.some(block => block.block_id === task.scope.id &&
              (leadsTeam(block.master) || block.hr?.user_id === state.session.user_id))
            || task.scope.kind === "subevent" && state.subevents.some(sub => sub.subevent_id === task.scope.id && sub.hr?.user_id === state.session.user_id));
        if (canCorrect) capabilities.push("edit_assessment_completion");
        const preview = method === "post" && parts[3] === "preview";
        if (method === "put" || preview) {
          if (!inputs.capabilities.includes("edit_assessment_inputs")) return denied();
          if (data.expected_public_revision !== task.revision || data.expected_revision !== inputs.revision) return conflict();
          const given = data.assignments as AccountingSave["assignments"];
          if (!Array.isArray(given) || given.length !== assessments.length || new Set(given.map(row => row.assignment_id)).size !== assessments.length) return conflict();
          const updated = { ...task, ...data.dates as AccountingSave["dates"] };
          const issue = updated.starts_at ?? task.created_at ?? inputs.assigned_at;
          const completions = new Map<string, string | null>();
          for (const value of given) {
            const row = assessments.find(item => item.assignment.assignment_id === value.assignment_id);
            if (!row || value.expected_revision !== row.inputs.revision) return conflict();
            if (!preview && !value.excluded && demoScore(value.hours, value.evaluation) === null) return fail(422,"missing_assessment","Заполните часы и оценки");
            const date = value.effective_completed_at;
            if (historical) {
              const actual = date ?? row.inputs.effective_completed_at;
              if (!preview && !value.excluded && [1, 1.5].includes(value.evaluation ?? 0)) {
                if (!actual) return fail(422, "historical_completion_required", "Укажите дату выполнения");
                if (!(Date.parse(inputs.assigned_at) <= Date.parse(actual) && Date.parse(actual) <= Date.parse(task.closed_at ?? mockNow)))
                  return fail(422, "invalid_historical_dates", "Проверьте дату выполнения");
              }
              completions.set(value.assignment_id, actual ?? null);
              continue;
            }
            if (date != null) {
              if (!canCorrect) return denied();
              if (!Number.isFinite(Date.parse(date)) || moscowDay(date) < moscowDay(issue) || moscowDay(date) > moscowDay(task.closed_at!) ||
                  !preview && (value.excluded || ![1, 1.5].includes(value.evaluation ?? 0)))
                return fail(422, "invalid_completion_date", "Проверьте дату выполнения и оценку");
              if (!preview && !String(data.reason ?? "").trim())
                return fail(422, "completion_reason_required", "Укажите причину исправления даты");
            }
            const existing = row.inputs.effective_completed_at;
            completions.set(value.assignment_id, date ?? (overriddenCompletions.has(value.assignment_id) ? existing : completedAt ?? existing));
          }
          if (preview) {
            return [200, { completion_at: completedAt, assignments: given.map(value => ({
              assignment_id: value.assignment_id,
              score: practiceScore(updated, data.criteria as TaskInputs["criteria"], value.hours, value.evaluation,
                value.excluded, completions.get(value.assignment_id) ?? null),
            })) }];
          }
          if ((closed || data.dates) && !String(data.reason ?? '').trim()) return fail(422,"invalid_input","Укажите причину исправления");
          const refused = profileFeatures.checkTemplate(data.template_selection);
          if (refused) return refused;
          if (data.dates) {
            if (updated.deadline_at && Date.parse(updated.starts_at ?? updated.created_at!) > Date.parse(updated.deadline_at))
              return fail(422,"task_start_after_deadline","Дедлайн не может быть раньше даты начала.");
            Object.assign(task,data.dates);
            Object.assign(inputs,data.dates);
            inputs.public_revision = ++task.revision;
            inputs.revision++;
          }
          if (JSON.stringify(inputs.criteria) !== JSON.stringify(data.criteria)) { inputs.criteria = clone(data.criteria) as TaskInputs["criteria"]; inputs.revision++; }
          for (const value of given) {
            const row = assessments.find(item => item.assignment.assignment_id === value.assignment_id)!;
            const comment = value.comment?.trim();
            if (value.comment !== undefined) {
              if (comment) accountingComments.set(value.assignment_id, comment);
              else accountingComments.delete(value.assignment_id);
            }
            row.inputs.hours = value.hours;
            row.inputs.evaluation = value.excluded ? null : value.evaluation;
            row.inputs.workflow_status = value.excluded ? "cancelled" : value.evaluation! > 0 ? "accepted" : "not_completed";
            if (!value.excluded) {
              if (!historical && value.effective_completed_at != null) overriddenCompletions.add(value.assignment_id);
              row.inputs.effective_completed_at = completions.get(value.assignment_id) ?? null;
            }
            row.inputs.revision++;
          }
          taskInputs.set(task.task_id, inputs);
        }
        return [200, { task_id: task.task_id, public_revision: task.revision, revision: inputs.revision, criteria: clone(inputs.criteria), closed_at: task.closed_at ?? null, season_closed: closed, historical_entry: historical, assigned_at: inputs.assigned_at, created_at: task.created_at, starts_at: task.starts_at, starts_all_day: task.starts_all_day, deadline_all_day: task.deadline_all_day, deadline_at: task.deadline_at, completion_at: completedAt, completion_min: task.starts_at ?? task.created_at, capabilities, assignments: assessments.map(({ assignment, inputs: row }) => ({
          assignment_id: assignment.assignment_id, assignee: clone(assignment.assignee), hours: row.hours, evaluation: row.evaluation, excluded: row.workflow_status === "cancelled",
          comment: accountingComments.get(assignment.assignment_id) ?? null,
          score: practiceScore(task,inputs.criteria,row.hours,row.evaluation,row.workflow_status === "cancelled",row.effective_completed_at ?? completedAt),
          completion_overridden: overriddenCompletions.has(assignment.assignment_id),
          effective_completed_at: row.effective_completed_at, revision: row.revision, is_current: true,
        })) }];
      }
      if (parts[2] === "history") return list((taskHistory.get(task.task_id) ?? []).map(event => {
        const result = clone(event), targetId = linkHistoryTargets.get(event.event_id), target = state.tasks.find(item => item.task_id === targetId);
        if (targetId && (!target || !readsTask(target))) result.changes = [{ field: "links", label: "Связь недоступна", before: null, after: null }];return result;
      }));
      hydrateTask(task);
      if (parts[2] === "checklist" && parts[4] === "toggle" && parts.length === 5 && method === "post") {
        const extra = extraInputs(data, ["checked"]);if (extra) return extra;
        if (!Number.isInteger(data.expected_revision) || typeof data.checked !== "boolean") return fail(422, "invalid_input", "Укажите версию задачи и состояние пункта");
        if (mismatch(data, task)) return conflict();
        const item = task.checklist?.find(entry => entry.item_id === parts[3]);
        if (!item) return fail(404, "not_found", "Пункт чеклиста недоступен");
        if (item.checked === data.checked) return [200, visibleTask(task)];
        const before = (task.checklist ?? []).map(entry => `- [${entry.checked ? "x" : " "}] ${entry.text}`);
        item.checked = data.checked;
        const after = (task.checklist ?? []).map(entry => `- [${entry.checked ? "x" : " "}] ${entry.text}`);
        rememberTask(task, "task_updated", "Изменена отметка чеклиста", undefined, undefined, [{ field: "checklist", label: "Чеклист", before, after }]);
        task.revision++;return [200, visibleTask(task)];
      }
      if (parts[2] === "favorite" && method === "post") {
        if (Object.keys(data).some(key => key !== "favorite") || typeof data.favorite !== "boolean") return fail(422, "invalid_input", "Укажите состояние избранного");
        const saved = personalFavorites.get(state.session.user_id) ?? new Set<string>();
        if (data.favorite) saved.add(task.task_id);else saved.delete(task.task_id);personalFavorites.set(state.session.user_id, saved);
        return [200, visibleTask(task)];
      }
      if (parts[2] === "links" || parts[2] === "relations") {
        const replacing = parts[2] === "relations" && method === "patch";
        const editor = task.capabilities.includes("manage_task_links");
        if (!replacing && !editor && (method !== "post" || !task.capabilities.includes("add_task_links"))) return denied();
        if (!Number.isInteger(data.expected_revision)) return fail(422, "invalid_input", "Укажите версию задачи");
        if (mismatch(data, task)) return conflict();
        if (parts.length === 4 && method === "delete") {
          const extra = extraInputs(data, []);if (extra) return extra;
          const at = taskLinks.findIndex(link => link.link_id === parts[3] && (link.source === task.task_id || link.target === task.task_id));
          if (at < 0) return fail(404, "not_found", "Связь недоступна");
          const link = taskLinks[at], other = state.tasks.find(item => item.task_id === (link.source === task.task_id ? link.target : link.source));if (!other || !readsTask(other)) return fail(404, "not_found", "Связь недоступна");
          if (!publicTaskWritable(task, isFeedbackQueue(other.queue?.key))) return denied();
          taskLinks.splice(at, 1);task.revision++;other.revision++;rememberLink(task, other, false);rememberLink(other, task, false);return [200, visibleTask(task)];
        }
        if (parts.length !== 3 || !replacing && method !== "post") return fail(404, "not_found", "Действие недоступно");
        const extra = extraInputs(data, replacing ? ["target_task_id", "kind", "relation", "link_id"] : ["target_task_id", "kind"]);if (extra) return extra;
        const other = state.tasks.find(item => item.task_id === data.target_task_id && readsTask(item));
        if (!other) return fail(404, "not_found", "Задача недоступна");
        const relationEditor = publicTaskWritable(task, isFeedbackQueue(other.queue?.key));
        let previousIndex = -1;
        let previousChild: Task | undefined;
        if (replacing) {
          if (data.relation === "link") {
            if (!relationEditor) return denied();
            previousIndex = taskLinks.findIndex(link => link.link_id === data.link_id &&
              (link.source === task.task_id && link.target === other.task_id || link.source === other.task_id && link.target === task.task_id));
            if (previousIndex < 0) return fail(404, "not_found", "Связь недоступна");
          } else {
            if (!hierarchyEditable(task, other)) return denied();
            previousChild = data.relation === "parent" && task.parent_task_id === other.task_id ? task :
              data.relation === "child" && other.parent_task_id === task.task_id ? other : undefined;
            if (!previousChild) return fail(404, "not_found", "Связь недоступна");
          }
        }
        const removePrevious = () => {
          if (previousIndex >= 0) taskLinks.splice(previousIndex, 1);
          if (previousChild) { previousChild.parent_task_id = null;previousChild.parent_task = null; }
          task.revision++;other.revision++;rememberLink(task, other, false);rememberLink(other, task, false);
        };
        if (replacing && data.kind === null) { removePrevious();return [200, visibleTask(task)]; }
        const supportQueue = state.queues.find(queue => isFeedbackQueue(queue.key) && [task.queue?.queue_id, other.queue?.queue_id].includes(queue.queue_id));
        const supportReference = data.kind === "related" && supportQueue && readsQueue(supportQueue);
        if (isFeedbackQueue(other.queue?.key) && !relationEditor && !previousChild && !supportReference) return denied();
        if (other.task_id === task.task_id || other.season_id !== task.season_id && !supportReference) return fail(422, "invalid_input", "Недопустимая связь задач");
        if (other.season_id !== task.season_id && state.seasons.find(season => season.season_id === other.season_id)?.state === "closed"
            && !(publicTaskWritable(other) && other.capabilities.includes("edit_task"))) return denied();
        if (replacing && data.kind === "parent") {
          if (!relationEditor) return denied();
          if (previousChild === task) return [200, visibleTask(task)];
          if (task.parent_task_id) return fail(409, "task_parent_conflict", "У задачи уже есть родительская");
          const seen = new Set([task.task_id]);
          for (let ancestor: Task | undefined = other; ancestor && ancestor !== previousChild;) {
            if (seen.has(ancestor.task_id)) return fail(422, "invalid_input", "Цикл в связях задач");
            seen.add(ancestor.task_id);
            const parentId: string | null | undefined = ancestor.parent_task_id;
            ancestor = state.tasks.find(item => item.task_id === parentId);
          }
          removePrevious();task.parent_task_id = other.task_id;task.revision++;other.revision++;
          rememberLink(task, other, true);rememberLink(other, task, true);
          return [200, visibleTask(task)];
        }
        const requested = String(data.kind) as TaskLinkKind;
        if (!["related", "blocks", "blocked_by", "epic", "epic_member"].includes(requested)) return fail(422, "invalid_input", "Неизвестный тип связи");
        let source = task, target = other, kind: "related" | "blocks" | "epic";
        if (["blocked_by", "epic_member"].includes(requested)) { source = other;target = task;kind = requested === "blocked_by" ? "blocks" : "epic"; }
        else kind = requested as typeof kind;
        if (kind === "related" && source.task_id > target.task_id) [source, target] = [target, source];
        const existing = taskLinks.findIndex(link => link.kind === kind && link.source === source.task_id && link.target === target.task_id);
        if (existing >= 0) {
          if (replacing && existing !== previousIndex) removePrevious();
          return [200, visibleTask(task)];
        }
        if (kind === "blocks" && linksReach(target.task_id, source.task_id, taskLinks[previousIndex]?.link_id)) return fail(422, "invalid_input", "Зависимости образуют цикл");
        if (kind === "epic" && ((source.task_type ?? "task") !== "task" || (target.task_type ?? "task") !== kind)) return fail(422, "invalid_input", "Типы задач несовместимы с этой связью");
        if (kind === "epic" && taskLinks.some((link, index) => index !== previousIndex && link.kind === "epic" && link.source === source.task_id)) return fail(409, "task_epic_conflict", "У задачи уже есть эпик");
        if (replacing) removePrevious();
        taskLinks.push({ link_id: id("task-link"), source: source.task_id, target: target.task_id, kind });
        task.revision++;other.revision++;rememberLink(task, other, true);rememberLink(other, task, true);return [200, visibleTask(task)];
      }
      if (parts[2] === "take" && method === "post") {
        if (task.task_type === "backlog") return denied();
        const extra = extraInputs(data, []);if (extra) return extra;
        if (!Number.isInteger(data.expected_revision)) return fail(422, "invalid_input", "Укажите версию задачи");
        if (mismatch(data, task)) return conflict();refreshRoster(task);
        const assigned = task.assignees!.some(person => person.user_id === state.session.user_id), previous = task.status ?? "assigned";
        if (assigned && previous === "in_progress" && !task.legacy_mixed_statuses) return [200, visibleTask(task)];
        if (!assigned) task.assignees!.push(clone(state.user));task.watchers = task.watchers!.filter(person => person.user_id !== state.session.user_id);
        let assignment = task.assignments.find(item => item.assignee.user_id === state.session.user_id);
        if (!assignment) {
          const aid = id("assignment");assignment = { assignment_id: aid, assignee: clone(state.user), status: "in_progress", submissions: [], assignee_unavailable_reason: null, review_note: null, revision: 1, capabilities: [] };task.assignments.push(assignment);
          state.assessments.push({ assignment_id: aid, hours: 0, evaluation: null, effective_completed_at: null, revision: 1, workflow_revision: 1, workflow_status: "assigned", capabilities: state.manager && task.scope.kind !== "queue" ? inputsCaps() : [] });
        }
        assignment.assignee_unavailable_reason = null;task.status = "in_progress";task.legacy_mixed_statuses = false;
        task.assignments.filter(item => task.assignees!.some(person => person.user_id === item.assignee.user_id)).forEach(item => { item.status = "in_progress";item.revision++; });
        task.revision++;refreshRoster(task);
        if (!assigned) rememberTask(task, "task_people_updated", "Изменён состав задачи");
        if (previous !== "in_progress") rememberTask(task, "status_changed", "Изменён рабочий статус задачи", previous, "in_progress");
        return [200, visibleTask(task)];
      }
      if (parts[2] === "status") return transitionTask(task, data);
      if (parts[2] === "submit-result") {
        if (mismatch(data, task)) return conflict();
        const body = publicSubmission(data.text), links = (data.links ?? []) as string[], ids = (data.file_ids ?? []) as string[];
        if (!body.body.trim() && !links.length && !ids.length) return fail(422, "invalid_input", "Добавьте результат работы, ссылку или файл");
        const result = { submission_id: id("submission"), submitted_at: mockNow, submitted_by: clone(state.user), text: body, links, files: taskFiles(ids) };
        task.submissions ??= [];task.submissions.push(result);return transitionTask(task, { expected_revision: task.revision, status: "submitted" });
      }
      if(parts[2]==="watchers"&&parts[4]==="remove") {
        if(!task.capabilities.includes("remove_task_watcher"))return denied();if(mismatch(data,task))return conflict();
        const uid=Number(parts[3]);if(!task.watchers?.some(person=>person.user_id===uid))return fail(404,"not_found","Наблюдатель недоступен");task.watchers=task.watchers.filter(person=>person.user_id!==uid);refreshRoster(task);rememberTask(task,"roster_changed","Изменён состав задачи");return changed(task);
      }
      if(parts[2]==="watchers"&&parts[4]==="add") {
        if (!task.capabilities.includes("add_task_watcher")) return denied();
        if (mismatch(data, task)) return conflict();
        const person = state.people.find(item => item.user_id === Number(parts[3]));
        if (!person) return fail(422, "invalid_input", "Участник недоступен");
        if (!candidateReads(person.user_id)) return fail(403, "task_access_approval_required", "Сначала согласуйте доступ через призыв");
        if ([...(task.assignees ?? []), ...(task.watchers ?? [])].some(item => item.user_id === person.user_id)) return [200, visibleTask(task)];
        task.watchers ??= [];task.watchers.push(person);refreshRoster(task);rememberTask(task, "roster_changed", "Изменён состав задачи");return changed(task);
      }
      if(parts[2]==="assignees"&&parts[4]==="add") {
        if(!task.capabilities.includes("assign_task_participants"))return denied();if(mismatch(data,task))return conflict();
        const person=state.people.find(person=>person.user_id===Number(parts[3]));if(!person)return fail(422,"invalid_input","Участник недоступен");
        if (person.user_id !== null && !candidateReads(person.user_id)) {
          if (!mayInviteAssignee()) return fail(403,"task_access_approval_required","Сначала согласуйте доступ через призыв");
          for (const grants of [taskGrants, assignmentGrants]) {
            const granted = grants.get(task.task_id) ?? new Set<number>();
            granted.add(person.user_id);
            grants.set(task.task_id, granted);
          }
        }
        task.assignees??=[];if(task.assignees.some(row=>row.user_id===person.user_id))return [200,visibleTask(task)];task.assignees.push(clone(person));task.watchers=task.watchers?.filter(row=>row.user_id!==person.user_id);
        if(!task.assignments.some(row=>row.assignee.user_id===person.user_id)){const aid=id("assignment");task.assignments.push({assignment_id:aid,assignee:clone(person),status:assignmentStatus(publicStatus(task.status)),revision:1,capabilities:[],submissions:[],assignee_unavailable_reason:null,review_note:null});state.assessments.push({assignment_id:aid,hours:0,evaluation:null,effective_completed_at:null,revision:1,workflow_revision:1,workflow_status:"assigned",capabilities:inputsCaps()});}
        refreshRoster(task);rememberTask(task,"roster_changed","Изменён состав задачи");return changed(task);
      }
      if (["join", "watch", "unwatch"].includes(parts[2]) || parts[2] === "assignees") {
        if (parts[2] === "assignees" && !task.capabilities.includes("remove_task_assignee")
          && !(Number(parts[3]) === state.session.user_id && task.capabilities.includes("remove_self_task_assignee"))) return denied();
        if (mismatch(data, task)) return conflict();refreshRoster(task);
        if (parts[2] === "join") {
          if (task.task_type === "backlog") return denied();
          if (!task.assignees!.some(p => p.user_id === state.session.user_id)) task.assignees!.push(clone(state.user));
          task.watchers = task.watchers!.filter(p => p.user_id !== state.session.user_id);
          if (!task.assignments.some(a => a.assignee.user_id === state.session.user_id)) {
            const aid = id("assignment");task.assignments.push({ assignment_id: aid, assignee: clone(state.user), status: assignmentStatus(publicStatus(task.status)), submissions: [], assignee_unavailable_reason: null, review_note: null, revision: 1, capabilities: [] });
            state.assessments.push({ assignment_id: aid, hours: 0, evaluation: null, effective_completed_at: null, revision: 1, workflow_revision: 1, workflow_status: "assigned", capabilities: state.manager && task.scope.kind !== "queue" ? inputsCaps() : [] });
          }
        } else if (parts[2] === "watch") { if (!task.watchers!.some(p => p.user_id === state.session.user_id)) task.watchers!.push(clone(state.user)); }
        else if (parts[2] === "unwatch") task.watchers = task.watchers!.filter(p => p.user_id !== state.session.user_id);
        else {
          const uid = Number(parts[3]), person = task.assignees!.find(p => p.user_id === uid);if (!person) return fail(404, "not_found", "Исполнитель не найден");
          task.assignees = task.assignees!.filter(p => p.user_id !== uid);if (!task.watchers!.some(p => p.user_id === uid)) task.watchers!.push(person);
        }
        refreshRoster(task);rememberTask(task, "task_people_updated", "Изменён состав задачи");return changed(task);
      }
      if (parts[2] === "comments") {
        if (method === "get")
          return list(
            state.comments.filter((c) => c.task_id === task.task_id).map(commentView),
          );
        // As on the server, a repeat of a deleted comment does not bring it back.
        const repeatedComment=repeated(data,task.task_id);if(repeatedComment)return repeatedComment[0]===200&&deletedComments.some(item=>item.comment_id===(repeatedComment[1] as Comment).comment_id)?fail(404,"comment_deleted","Комментарий удалён"):repeatedComment;
        const attachments=commentFiles(data.file_ids??[],task.task_id);if(!attachments)return fail(422,"invalid_input","Некорректные файлы комментария");
        if(!publicSubmission(data.content).body.trim()&&!attachments.length)return fail(422,"invalid_input","Добавьте текст или файл");
        const comment = {
          attachments,
          comment_id: id("comment"),
          revision: 1,
          task_id: task.task_id,
          author: document.body.dataset.practiceActor==="executor" ? task.assignments[0]?.assignee ?? state.user : state.user,
          content: publicSubmission(data.content),
          created_at: new Date().toISOString(),
          updated_at: null,
          capabilities: ["edit_comment", "toggle_comment_checklist", "delete_comment"],
          mentioned_users: commentMentions(publicSubmission(data.content).body),
        };
        const mentions=(data.mentioned_user_ids??[]) as number[];
        if(!Array.isArray(mentions)||mentions.some(uid=>!state.people.some(person=>person.user_id===uid)))return fail(422,"invalid_input","Участник недоступен");
        syncMentions(task, comment, mentions, comment.content.body);
        state.comments.push(comment);rememberTask(task, "comment_added", "Добавлен комментарий");rememberKey(data,task.task_id,()=>comment);
        return [201, clone(comment)];
      }
      if (parts[2] === "start-date" && method === "patch") {
        if (!ownStartEditable(task)) return denied();
        const extra = extraInputs(data, ["starts_at", "starts_all_day", "reason"]);
        if (extra) return extra;
        if (!Number.isInteger(data.expected_revision) || typeof data.reason !== "string" || !data.reason.trim()
          || typeof data.starts_all_day !== "boolean" || !("starts_at" in data)
          || (data.starts_at === null && data.starts_all_day)) return fail(422, "invalid_input", "Проверьте дату начала и причину");
        if (mismatch(data, task)) return conflict();
        const date = stage2Patch(data, task);
        if (date.error) return date.error;
        const start = date.value!.starts_at ?? null;
        const season = state.seasons.find(item => item.season_id === task.season_id);
        if (start && season && seasonLimit(season.ends_at) < Date.parse(start))
          return fail(422, "task_season_dates", "Начало задачи позже конца сезона");
        const previous = task.starts_at ?? null;
        const allDay = !!date.value!.starts_all_day;
        if (start !== previous || allDay !== !!task.starts_all_day) {
          task.starts_at = start;
          task.starts_all_day = allDay;
          task.revision++;
          const inputs = taskInputs.get(task.task_id);
          if (inputs) inputs.revision++;
          rememberTask(task, "task_updated", "Изменено плановое начало задачи", undefined, undefined,
            [{ field: "starts_at", label: "Плановое начало", before: previous, after: start }]);
        }
        return [200, visibleTask(task)];
      }
      if (parts[2] === "assessment-inputs") {
        if (!task.season_id) return denied();
        if (!task.capabilities.includes("view_assessment_inputs"))
          return denied();
        const inputs = taskInputs.get(task.task_id) ?? {
          ...clone(state.inputs),
          task_id: task.task_id,
          assigned_at: mockNow,
          deadline_at: task.deadline_at,
        };
        taskInputs.set(task.task_id, inputs);
        if (method === "patch") {
          if ((data.assigned_at || data.deadline_at || "starts_at" in data) && !inputs.capabilities.includes("edit_assessment_dates"))
            return denied();
          if (mismatch(data, inputs) || ("starts_at" in data && data.expected_public_revision !== task.revision)) return conflict();
          if (typeof data.reason !== "string" || !data.reason.trim()) return fail(422, "invalid_input", "Укажите причину");
          const previousStart = task.starts_at ?? null;
          const startsAt = "starts_at" in data ? data.starts_at as string | null : previousStart;
          const startsAllDay = "starts_at" in data ? !!data.starts_all_day : !!task.starts_all_day;
          const deadlineAt = typeof data.deadline_at === "string" ? data.deadline_at : task.deadline_at;
          const deadlineAllDay = data.deadline_at ? !!data.deadline_all_day : !!task.deadline_all_day;
          if (startsAt && deadlineAt && Date.parse(startsAt) > Date.parse(deadlineAt))
            return fail(422, "task_start_after_deadline", "Начало задачи позже дедлайна");
          if (startsAt !== previousStart || startsAllDay !== !!task.starts_all_day ||
              deadlineAt !== task.deadline_at || deadlineAllDay !== !!task.deadline_all_day) task.revision++;
          task.starts_at = startsAt;
          task.starts_all_day = startsAllDay;
          task.deadline_at = deadlineAt;
          task.deadline_all_day = deadlineAllDay;
          if (typeof data.assigned_at === "string") inputs.assigned_at = data.assigned_at;
          if (data.criteria) inputs.criteria = { ...emptyCriteria(), ...clone(data.criteria) };
          inputs.revision++;
        }
        inputs.starts_at = task.starts_at ?? null;
        inputs.starts_all_day = !!task.starts_all_day;
        inputs.deadline_at = task.deadline_at;
        inputs.deadline_all_day = !!task.deadline_all_day;
        inputs.public_revision = task.revision;
        return [200, clone(inputs)];
      }
      if (method === "get") return [200, visibleTask(task)];
      const extraTask = extraInputs(data, ["title", "description", "parent_task_id", "file_ids", "task_type", "priority", "starts_at", "starts_all_day", "checklist", "season_id"]);if (extraTask) return extraTask;
      if (!Number.isInteger(data.expected_revision)) return fail(422, "invalid_input", "Укажите версию задачи");
      if (mismatch(data, task)) return conflict();
      if ("task_type" in data && !task.capabilities.includes("change_task_type")) return denied();
      if ("priority" in data && !task.capabilities.includes("change_task_priority")) return denied();
      if ("starts_at" in data && !task.capabilities.includes("edit_task_metadata")) return denied();
      if ("checklist" in data && !task.capabilities.includes("edit_task_checklist")) return denied();
      const hasClassic = ["title", "description", "parent_task_id", "file_ids"].some(key => key in data);
      if (hasClassic && !publicTaskWritable(task)) return denied();
      if (["title", "parent_task_id", "file_ids"].some(key => key in data) && !task.capabilities.includes("edit_task")) return denied();
      if ("description" in data && !task.capabilities.includes("edit_task_description") && !task.capabilities.includes("edit_task")) return denied();
      const stage2 = stage2Patch(data, task);if (stage2.error) return stage2.error;
      if ("season_id" in data) {
        if (!task.capabilities.includes("assign_season")) return fail(403, "task_season_forbidden", "Нельзя назначить сезон");
        const error = initialSeasonError(task, data.season_id);if (error) return error;
      }
      const changes: TaskHistoryChange[] = [];
      for (const field of ["task_type", "priority", "starts_at"] as const) {
        if (field in data && stage2.value![field] !== task[field]) changes.push({ field, label: field === "task_type" ? "Тип задачи" : field === "priority" ? "Приоритет" : "Плановое начало", before: task[field] ?? null, after: stage2.value![field] ?? null });
      }
      if (!!task.starts_all_day !== !!stage2.value?.starts_all_day)
        changes.push({ field: "starts_all_day", label: "Начало на весь день", before: task.starts_all_day ? "Да" : "Нет", after: stage2.value?.starts_all_day ? "Да" : "Нет" });
      if ("checklist" in data && JSON.stringify(stage2.value!.checklist) !== JSON.stringify(task.checklist)) changes.push({ field: "checklist", label: "Чеклист", before: (task.checklist ?? []).map(item => `- ${item.checked ? "[x]" : "[ ]"} ${item.text}`), after: (stage2.value!.checklist ?? []).map(item => `- ${item.checked ? "[x]" : "[ ]"} ${item.text}`) });
      if (typeof data.title === "string" && data.title !== task.title) changes.push({ field: "title", label: "Название", before: task.title, after: data.title });
      if (data.description && publicSubmission(data.description).body !== task.description.body) changes.push({ field: "description", label: "Описание", before: task.description.body, after: publicSubmission(data.description).body });
      if ("parent_task_id" in data) {
        const previousId = task.parent_task_id ?? task.parent_task?.task_id;
        if (previousId && previousId !== data.parent_task_id) {
          const previous = state.tasks.find(item => item.task_id === previousId && readsTask(item));
          if (!previous) return fail(404, "not_found", "Задача недоступна");
          if (!publicTaskWritable(task, isFeedbackQueue(previous.queue?.key))) return denied();
        }
        const parent = state.tasks.find(t => t.task_id === data.parent_task_id && readsTask(t));
        if (data.parent_task_id && (!parent || parent.task_id === task.task_id || parent.season_id !== task.season_id)) return fail(422, "invalid_input", "Недопустимая родительская задача");
        if (parent && !publicTaskWritable(task, isFeedbackQueue(parent.queue?.key))) return denied();
        const before = task.parent_task?.task_key ?? null;task.parent_task_id = parent?.task_id ?? null;task.parent_task = parent ? { task_id: parent.task_id, task_key: parent.task_key!, title: parent.title } : null;
        changes.push({ field: "parent_task", label: "Родительская задача", before, after: parent?.task_key ?? null });
      }
      if ("season_id" in data) { task.season_id = String(data.season_id);changes.push({ field: "season", label: "Сезон", before: null, after: task.season_id }); }
      Object.assign(task, stage2.value);
      if (data.file_ids) task.attachments = taskFiles(data.file_ids);
      if (typeof data.title === "string") task.title = data.title;
      if (data.description) task.description = publicSubmission(data.description);
      if (changes.length || hasClassic) {
        rememberTask(task, "task_updated", "Обновлена задача", undefined, undefined, changes);
        task.revision++;
      }
      return [200, visibleTask(task)];
    }
    if (path === "/assignments/unresolved") {
      if (!state.manager) return denied();
      // As on the server: season and orphaned_only filter, include_total counts the matches.
      const season = url.searchParams.get("season_id"), orphaned = url.searchParams.get("orphaned_only") === "true";
      const items = state.tasks
        .filter((t) => !season || t.season_id === season)
        .flatMap((t) =>
          t.assignments
            .filter(
              (a) =>
                a.capabilities.includes("reassign_assignment") &&
                !["accepted", "not_completed", "cancelled"].includes(
                  a.status,
                ) &&
                (!orphaned || !!a.assignee_unavailable_reason),
            )
            .map((assignment) => ({
              assignment: clone(assignment),
              task_id: t.task_id,
              task_title: t.title,
              season_id: t.season_id,
              scope: t.scope,
              deadline_at: t.deadline_at,
              task_status: publicStatus(t.status),
            })),
        );
      return [200, { items, next_cursor: null, ...(url.searchParams.get("include_total") === "true" ? { total: items.length } : {}) }];
    }
    if (parts[0] === "assignments") {
      const task = state.tasks.find((t) =>
        t.assignments.some((a) => a.assignment_id === parts[1]),
      );
      const assignment = task?.assignments.find(
        (a) => a.assignment_id === parts[1],
      );
      if (!task || !assignment)
        return fail(404, "not_found", "Назначение недоступно");
      // SE-12, as tracker.require_closed_task: hours, an evaluation, an acceptance or «не выполнено»
      // are KKR and wait until the author closes the task; a closed season's correction is not
      // refused. Checked after the right and before the revision; a return for revision and an
      // exclusion stay available on an open task.
      const awaitsClosure = () => publicStatus(task.status) !== "closed" && state.seasons.find(season => season.season_id === task.season_id)?.state !== "closed";
      const notClosed = () => fail(409, "task_not_closed", "Close the task before filling accounting", {});
      if (parts[2] === "assessment-inputs") {
        if (!assignment.capabilities.includes("view_assessment_inputs"))
          return denied();
        let assessment = state.assessments.find(
          (a) => a.assignment_id === assignment.assignment_id,
        );
        if (!assessment) {
          assessment = {
            assignment_id: assignment.assignment_id,
            workflow_status: "assigned", workflow_revision: assignment.revision,
            hours: 2,
            evaluation: null,
            effective_completed_at: null,
            revision: assignment.revision,
            capabilities: inputsCaps(),
          };
          state.assessments.push(assessment);
        }
        if (method === "patch") {
          if (data.effective_completed_at && !assessment.capabilities.includes("edit_assessment_dates"))
            return denied();
          if (awaitsClosure()) return notClosed();
          if (mismatch(data, assessment)) return conflict();
          let observedDate = assessment.effective_completed_at;
          if (Number(data.evaluation) > 0 && !data.effective_completed_at && !observedDate) {
            observedDate = workCompletedAt(task) ?? [...(task.submissions ?? []), ...task.assignments.flatMap(a => a.submissions)].map(s => s.submitted_at).sort().at(-1) ?? null;
            if (!observedDate) return fail(422, "invalid_input", "Для оценки нужна фактическая сдача или разрешённая расчётная дата");
          }
          Object.assign(assessment, data);
          if (data.effective_completed_at) overriddenCompletions.add(assignment.assignment_id);
          if (!assessment.effective_completed_at && observedDate) assessment.effective_completed_at = observedDate;
          assessment.revision++;
          // Inputs have their own revision; the assignee's moves only with the status.
          if (typeof data.evaluation === "number") assessment.workflow_status = data.evaluation >= 1 ? "accepted" : "not_completed";
          assessment.workflow_revision = assessment.revision;
        }
        return [200, clone(assessment)];
      }
      const privateReview = ["accept", "request-revision", "not-complete", "cancel"].includes(parts[2]);
      const privateInputs = state.assessments.find(a => a.assignment_id === assignment.assignment_id);
      const allowed: Record<string, string[]> = { start: [], resume: [], "request-help": ["message"], submit: ["text", "links", "file_ids"], accept: ["evaluation", "review_note"], "request-revision": ["review_note"], "not-complete": ["evaluation", "reason"], cancel: ["reason"] };
      // A foreign field is refused by the request schema first (422); the review right is checked
      // below, after the revision, and a caller without it keeps that answer.
      if (["accept", "not-complete"].includes(parts[2]) && assignment.capabilities.includes("review_assignment") && awaitsClosure()) return extraInputs(data, allowed[parts[2]]) ?? notClosed();
      if (mismatch(data, privateReview && privateInputs ? { revision: privateInputs.workflow_revision ?? privateInputs.revision } : assignment)) return conflict();
      const own = assignment.assignee.user_id === state.session.user_id;
      if (
        ["start", "resume", "request-help", "submit"].includes(parts[2])
          ? !own
          : !assignment.capabilities.includes("review_assignment")
      )
        return denied();
      if (parts[2] === "reassign") {
        if (
          ["accepted", "not_completed", "cancelled"].includes(assignment.status)
        )
          return conflict();
        const previous = clone(assignment);
        assignment.status =
          data.previous_outcome === "cancelled" ? "cancelled" : "not_completed";
        assignment.review_note = String(data.reason);
        assignment.revision++;
        const next = {
          ...clone(previous),
          assignment_id: id("assignment"),
          assignee: state.people.find(
            (p) => p.user_id === data.new_assignee_user_id,
          )!,
          status: "assigned" as const,
          submissions: [],
          revision: 1,
          assignee_unavailable_reason: null,
          review_note: null,
        };
        const previousInputs = state.assessments.find(
          (a) => a.assignment_id === assignment.assignment_id,
        );
        if (previousInputs) {
          previousInputs.evaluation =
            data.previous_outcome === "cancelled"
              ? null
              : (data.evaluation as 0 | -1);
          previousInputs.revision++;
        }
        state.assessments.push({
          assignment_id: next.assignment_id,
          hours: Number(data.hours),
          evaluation: null,
          effective_completed_at: null,
          revision: 1,
          capabilities: inputsCaps(),
        });
        task.assignments.push(next);
        return [
          200,
          { previous_assignment: clone(assignment), assignment: clone(next) },
        ];
      }
      const statuses: Record<string, AssignmentStatus> = { start: "in_progress", resume: "in_progress", "request-help": "help_required", submit: "submitted", accept: "accepted", "request-revision": "needs_revision", "not-complete": "not_completed", cancel: "cancelled" };
      const next = statuses[parts[2]];
      if (!next) return fail(404, "not_found", "Команда не найдена");
      const extra = extraInputs(data, allowed[parts[2]]);if (extra) return extra;
      if (privateReview) {
        const observedDate = privateInputs?.effective_completed_at ?? workCompletedAt(task) ?? [...(task.submissions ?? []), ...task.assignments.flatMap(a => a.submissions)].map(s => s.submitted_at).sort().at(-1) ?? null;
        if (next === "accepted" && !observedDate) return fail(422, "invalid_input", "Для приёмки нужна фактическая сдача");
        if (privateInputs) {
          if (next === "accepted" && !privateInputs.effective_completed_at) privateInputs.effective_completed_at = observedDate;
          privateInputs.workflow_status = next;privateInputs.workflow_revision = (privateInputs.workflow_revision ?? privateInputs.revision) + 1;privateInputs.revision++;
          if (["accepted", "not_completed"].includes(next)) privateInputs.evaluation = Number(data.evaluation) as -1 | 0 | 1 | 1.5;
          if (next === "cancelled") privateInputs.evaluation = null;
        }
        return [200, clone(assignment)];
      }
      if (next === "submitted") {
        const result = { submission_id: id("submission"), submitted_at: mockNow, submitted_by: clone(state.user), text: publicSubmission(data.text), links: (data.links ?? []) as string[], files: taskFiles(data.file_ids) };task.submissions ??= [];task.submissions.push(result);assignment.submissions.push(clone(result));
      }
      const response = transitionTask(task, { expected_revision: task.revision, status: next });
      return response[0] === 200 ? [200, clone(assignment)] : response;
    }
    if (path === "/assessment-inputs/bulk-hours") {
      if (!state.manager) return denied();
      const items = data.items as {
        assignment_id: string;
        expected_revision: number;
      }[];
      if (
        items.some(
          (item) =>
            state.assessments.find(
              (a) => a.assignment_id === item.assignment_id,
            )?.revision !== item.expected_revision,
        )
      )
        return conflict();
      const changedItems = state.assessments.filter((a) =>
        items.some((i) => i.assignment_id === a.assignment_id),
      );
      changedItems.forEach((a) => {
        a.hours = Number(data.hours);
        a.revision++;
      });
      return [200, { items: clone(changedItems) }];
    }
    if (parts[0] === "comments") {
      const removed = deletedComments.find(c => c.comment_id === parts[1]), removedTask = removed && state.tasks.find(t => t.task_id === removed.task_id);
      if (removed && removedTask && readsTask(removedTask)) return method === "delete" ? [204, null] : fail(404, "comment_deleted", "Комментарий удалён");
      const comment = state.comments.find((c) => c.comment_id === parts[1]);
      const task = comment && state.tasks.find(t => t.task_id === comment.task_id);
      if (!comment || !task || !readsTask(task)) return fail(404, "not_found", "Комментарий недоступен");
      if (method === "delete") {
        state.comments = state.comments.filter(item => item.comment_id !== comment.comment_id);
        deletedComments.push(comment);
        syncMentions(task, comment, []);
        rememberTask(task, "comment_deleted", "Комментарий удалён", undefined, undefined, [
          { field: "comment", label: "Комментарий", before: comment.content.body, after: null },
          ...(comment.attachments.length ? [{ field: "comment_attachments", label: "Вложения комментария", before: comment.attachments.map(file => file.name), after: [] }] : []),
        ]);
        return [204, null];
      }
      if (parts[2] === "checklist") {
        // The offset counts UTF-16 code units; the body the reader saw guards a foreign change.
        const before = comment.content.body, offset = data.offset, checked = data.checked;
        if (typeof data.expected_body !== "string" || typeof offset !== "number" || typeof checked !== "boolean") return fail(422, "invalid_input", "Укажите отметку");
        const marked = (body: string) => body.slice(0, offset) + (checked ? "x" : " ") + body.slice(offset + 1);
        if (data.expected_body !== before) return before === marked(data.expected_body) ? [200, commentView(comment)] : fail(409, "comment_changed", "Комментарий изменился");
        const prefix = before.slice(before.lastIndexOf("\n", offset - 1) + 1, offset);
        if (!/^(?:[ \t]*>[ \t]?)*[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)+\[$/.test(prefix) || !/[ xX]/.test(before[offset] ?? "") || before[offset + 1] !== "]") return fail(403, "checklist_only", "Только отметки чеклиста");
        if ((before[offset] !== " ") === checked) return [200, commentView(comment)];
        comment.content = richText(marked(before));
        comment.revision++;
        const label = checklistLabel(comment.content.body.slice(offset + 2).split("\n")[0]);
        rememberTask(task, "comment_checklist_toggled", checked ? `Отмечен пункт «${label}» в комментарии` : `Снята отметка с пункта «${label}» в комментарии`, undefined, undefined, [{ field: "comment", label: "Комментарий", before, after: comment.content.body }]);
        return [200, commentView(comment)];
      }
      if (!Number.isInteger(data.expected_revision) || Number(data.expected_revision) < 1)
        return fail(422, "invalid_input", "Укажите версию комментария");
      if (mismatch(data, comment)) return conflict();
      const attachments=data.file_ids===undefined?comment.attachments:commentFiles(data.file_ids,task.task_id,comment.attachments);
      if(!attachments)return fail(422,"invalid_input","Некорректные файлы комментария");
      if(!publicSubmission(data.content).body.trim()&&!attachments.length)return fail(422,"invalid_input","Добавьте текст или файл");
      const mentions = (data.mentioned_user_ids ?? []) as number[];
      if (!Array.isArray(mentions) || mentions.some(uid => !state.people.some(person => person.user_id === uid)))
        return fail(422, "invalid_input", "Участник недоступен");
      syncMentions(task, comment, mentions, publicSubmission(data.content).body);
      const before = comment.content.body;
      comment.revision++;
      comment.attachments=attachments;
      comment.content = publicSubmission(data.content);
      comment.mentioned_users = commentMentions(comment.content.body);
      rememberTask(task, "comment_edited", "Комментарий отредактирован", undefined, undefined, [{ field: "comment", label: "Комментарий", before, after: comment.content.body }]);
      comment.updated_at = mockNow;
      return [200, commentView(comment)];
    }
    if (parts[0] === "reports" || path === "/report-history") {
      if (parts.length === 1) {
        if (method === "get")
          return list(
            state.reports
              .filter(
                (r) =>
                  (r.state === "published" ||
                    r.capabilities.includes("edit_report")) &&
                  (path !== "/report-history" || r.state === "published") &&
                  (!url.searchParams.get("owner_id") ||
                    r.owner_id === url.searchParams.get("owner_id")) &&
                  (!url.searchParams.get("series_id") ||
                    r.report_series_id === url.searchParams.get("series_id")) &&
                  (!url.searchParams.get("year") ||
                    r.published_at?.startsWith(url.searchParams.get("year")!)),
              )
              .map(visibleReport),
          );
        if (!state.manager) return denied();
        const report: Report = {
          ...(data as unknown as Report),
          report_id: id("report"),
          season_id: "season-1",
          report_series_id:
            data.owner_kind === "event" ? "series-event-1" : "series-sub-1",
          content: publicSubmission(data.content),
          files: [],
          draft_content: publicSubmission(data.content),
          draft_title: String(data.title),
          draft_files: [],
          state: "draft",
          published_at: null,
          published_version: null,
          revision: 1,
          capabilities: [
            "edit_report",
            "publish_report",
            "view_report_versions",
          ],
        };
        state.reports.push(report);
        return [201, clone(report)];
      }
      const report = state.reports.find((r) => r.report_id === parts[1]);
      if (!report) return fail(404, "not_found", "Отчёт недоступен");
      if (parts[2] === "versions")
        return report.capabilities.includes("view_report_versions")
          ? list(clone(versions.get(report.report_id) ?? []))
          : fail(404, "not_found", "Отчёт недоступен");
      if (method === "get")
        return report.state === "published" ||
          report.capabilities.includes("edit_report")
          ? [200, visibleReport(report)]
          : fail(404, "not_found", "Отчёт недоступен");
      if (!report.capabilities.includes("edit_report")) return denied();
      if (mismatch(data, report)) return conflict();
      if (parts[2] === "publish") {
        const content = report.draft_content ?? report.content;
        const attachments = report.draft_files ?? report.files;
        if (!content.body.trim() && !attachments.length)
          return fail(422, "invalid_input", "Добавьте текст или файл");
        report.title = report.draft_title ?? report.title;
        report.content = clone(content);
        report.files = clone(attachments);
        report.state = "published";
        report.published_at = mockNow;
        report.published_version = (report.published_version ?? 0) + 1;
      } else {
        if (data.title) report.draft_title = String(data.title);
        if (data.content != null) report.draft_content = publicSubmission(data.content);
        if (data.file_ids)
          report.draft_files = (data.file_ids as string[])
            .map((fid) => files.get(fid)!)
            .filter(Boolean);
      }
      if (parts[2] === "publish")
        versions.set(report.report_id, [
          ...(versions.get(report.report_id) ?? []),
          snapshot(report),
        ]);
      return changed(report);
    }
    // As on the server: editors get the stored text, readers no draft.
    const materialView = (m: Material) => {
      const result = clone({ ...m, capabilities: materialCapabilities(m) });
      if (result.capabilities.includes("edit_material"))
        result.source_content = clone(m.draft_content ?? m.published_content ?? richText(""));
      else {
        delete result.draft_content;
        delete result.draft_metadata;
        delete result.source_content;
      }
      return result;
    };
    if (parts[0] === "materials" && parts[1] === "legacy-guides") {
      const material = state.materials.find(item => item.material_id === legacyMaterialIds.get(Number(parts[2])));
      if (method !== "get" || !material || !readsMaterial(material)) return fail(404, "not_found", "Гайд недоступен");
      return [200, { guide_id: Number(parts[2]), material_id: material.material_id, revision: material.revision }];
    }
    if (path === "/materials") {
      if (method === "get")
        return list(
          state.materials
            .filter(readsMaterial)
            .map(materialView),
        );
      if (!state.session.capabilities.includes("create_material"))
        return denied();
      if (data.kind !== "guide" && !state.session.capabilities.includes("create_shared_material"))
        return denied();
      if (data.kind === "guide" && !materialChair()) {
        const owner = state.blocks.find(block => block.block_id === data.owner_block_id);
        if (!owner || owner.archived_at || !leadsTeam(owner.master)) return denied();
      }
      const material: Material = {
        ...(data as unknown as Material),
        material_id: id("material"),
        owner_block_id: String(data.owner_block_id ?? "") || null,
        published_content: null,
        draft_content: publicSubmission(data.content),
        original_link: null,
        revision: 1,
        capabilities: ["edit_material", "publish_material", "delete_material"],
      };
      state.materials.push(material);
      return [201, materialView(material)];
    }
    if (path === "/materials/deleted") {
      if (!state.session.capabilities.includes("restore_material")) return denied();
      return list(state.deletedMaterials.map((m) => ({ ...clone(m), published_content: null, capabilities: ["restore_material"] })));
    }
    if (parts[0] === "materials" && parts[2] === "restore") {
      if (!state.session.capabilities.includes("restore_material")) return denied();
      const deleted = state.deletedMaterials.find((m) => m.material_id === parts[1]);
      if (!deleted) return fail(409, "conflict", "Материал не удалён");
      if (mismatch(data, deleted)) return conflict();
      state.deletedMaterials = state.deletedMaterials.filter((m) => m !== deleted);
      state.materials.push(deleted);
      return changed(deleted);
    }
    if (parts[0] === "materials") {
      const material = state.materials.find((m) => m.material_id === parts[1]);
      if (!material || !readsMaterial(material)) return fail(404, "not_found", "Материал недоступен");
      if (method === "get") return [200, materialView(material)];
      const capabilities = materialCapabilities(material);
      if (method === "delete") {
        if (!capabilities.includes("delete_material")) return denied();
        if (data.expected_revision === undefined) return fail(422, "invalid_input", "expected_revision is required");
        if (mismatch(data, material)) return conflict();
        state.materials = state.materials.filter((m) => m !== material);
        material.revision += 1;
        state.deletedMaterials.push(material);  // reversible, as on the server
        return [200, {}];
      }
      if (!capabilities.includes("edit_material")) return denied();
      if (mismatch(data, material)) return conflict();
      if (parts[2] === "editors")
        return [
          200,
          {
            material_id: material.material_id,
            editor_user_ids: data.user_ids,
            revision: ++material.revision,
          },
        ];
      if (parts[2] === "audience") {
        if (!material.audience) return fail(422, "invalid_input", "Только у гайда блока есть читатели");
        material.audience = data.audience as "block" | "everyone" | "leadership";
        material.revision += 1;
        return [200, materialView(material)];
      }
      if (parts[2] === "publish") {
        material.published_content = clone(
          material.draft_content ?? material.published_content,
        );
        Object.assign(material, material.draft_metadata);
        delete material.draft_metadata;
        delete material.draft_content;
      } else {
        material.draft_content = data.content ? publicSubmission(data.content)
          : clone(material.draft_content ?? material.published_content ?? richText(""));
        const { title, description, original_link } = material.draft_metadata ?? material;
        material.draft_metadata = {
          title: data.title ? String(data.title) : title,
          description: data.description !== undefined ? String(data.description) : description,
          original_link: data.original_link !== undefined ? data.original_link as string | null : original_link,
        };
        if (!material.published_content) Object.assign(material, material.draft_metadata);
      }
      material.revision += 1;
      return [200, materialView(material)];
    }
    const lifecycleReply = blockLifecycle.handle(path, method, data);if (lifecycleReply) return lifecycleReply;
    const canReadBlockKkr = (block: Block) => state.session.service_account ||
      block.hr?.user_id === state.session.user_id ||
      block.master?.user.user_id === state.session.user_id ||
      !!block.master?.deputy_user_ids.includes(state.session.user_id);
    const withBlockKkrCapability = (block: Block): Block => {
      const capabilities = block.capabilities.filter(capability => capability !== "view_block_kkr");
      if (canReadBlockKkr(block)) capabilities.push("view_block_kkr");
      return { ...block, capabilities };
    };
    if (path === "/blocks") return [200, clone(state.blocks
      .filter(block => url.searchParams.get("include_archived") === "true" || !block.archived_at)
      .map(blockLifecycle.decorate).map(withBlockKkrCapability))];
    if (parts[0] === "blocks" && parts[2] === "hr" && method === "put") {
      const block = state.blocks.find(item => item.block_id === parts[1]);
      if (!block) return fail(404, "not_found", "Блок недоступен");
      if (!block.capabilities.includes("assign_block_hr")) return denied();
      if (mismatch(data, block)) return conflict();
      const person = data.user_id === null ? null : state.people.find(item => item.user_id === data.user_id);
      if (data.user_id !== null && !person) return fail(422, "invalid_input", "Выберите действующего участника");
      block.hr = person ? clone(person) : null;
      return changed(block);
    }
    if (parts[0] === "blocks") {
      const block = state.blocks.find((b) => b.block_id === parts[1]);
      if (!block) return fail(404, "not_found", "Блок не найден");
      if (parts[2] === "kkr" && method === "get") {
        if (!canReadBlockKkr(block)) return denied();
        const seasonId = url.searchParams.get("season_id");
        if (!seasonId || !state.seasons.some(season => season.season_id === seasonId)) return fail(404, "not_found", "Сезон не найден");
        const people = new Map<number | null, BlockKkrPerson>();
        const master = block.master?.user;
        // The demo only has the current roster, without membership history.
        const teamIds = new Set([
          ...block.members.map(member => member.user.user_id),
          master?.user_id,
          ...(block.master?.deputy_user_ids ?? []),
        ]);
        const person = (user: UserRef) => {
          const existing = people.get(user.user_id);
          if (existing) return existing;
          const category = user.user_id === master?.user_id ? null : block.members.find(member => member.user.user_id === user.user_id)?.block_category;
          const entry: BlockKkrPerson = { user, category: category === "member" ? "activist" : category ?? null, task_count: 0, hours: 0, task_score: 0, volunteer_score: 0, master_bonus_score: 0, deputy_bonus_score: 0, total_score: 0 };
          people.set(user.user_id, entry);
          return entry;
        };
        const tasks = state.tasks.filter(task => task.scope.kind === "block" && task.scope.id === block.block_id && task.season_id === seasonId
          && task.task_type !== "backlog" && publicStatus(task.status) === "closed" && readsTask(task)).flatMap(task => {
          const counted = new Set<number | null>();
          const assignments = task.assignments.flatMap(assignment => {
            const row = state.assessments.find(item => item.assignment_id === assignment.assignment_id);
            if (!row || !["accepted", "not_completed"].includes(row.workflow_status ?? assignment.status)) return [];
            const score = demoScore(row.hours, row.evaluation);
            if (score === null) return [];
            const entry = person(assignment.assignee);
            if (!counted.has(entry.user.user_id)) entry.task_count++;
            counted.add(entry.user.user_id);
            entry.hours = (entry.hours ?? 0) + (row.hours ?? 0);
            if (entry.user.user_id !== null && teamIds.has(entry.user.user_id)) entry.task_score += score;
            else entry.volunteer_score += score;
            entry.total_score += score;
            return [{ assignee: entry.user, effective_completed_at: row.effective_completed_at ?? null, hours: row.hours, evaluation: row.evaluation, score }];
          });
          const can_edit = publicStatus(task.status) === "closed" && task.capabilities.includes("view_assessment_inputs")
            && (taskInputs.get(task.task_id) ?? state.inputs).capabilities.includes("edit_assessment_inputs")
            && state.seasons.find(season => season.season_id === seasonId)?.state !== "closed";
          const { criteria, assigned_at } = taskInputs.get(task.task_id) ?? state.inputs;
          return assignments.length ? [{
            task_id: task.task_id, can_edit, task_key: task.task_key ?? null, title: task.title,
            description: task.description.body, scope_kind: "block" as const,
            terms: {
              starts_at: task.starts_at ?? task.created_at ?? assigned_at, deadline_at: task.deadline_at, closed_at: task.closed_at ?? null,
              scope_factor: 1, criteria_factors: Object.fromEntries(criteriaKeys.filter(key => criteria[key]).map(key => [key, criteriaFactors[key]])),
            },
            assignments, total_score: assignments.reduce((sum, item) => sum + item.score, 0),
          }] : [];
        });
        for (const merit of state.merits.filter(item => item.season_id === seasonId && item.source_kind === "block_volunteer" && item.scope?.id === block.block_id)) {
          for (const recipient of merit.recipients) {
            const user = state.people.find(item => item.user_id === recipient.user_id);
            const score = demoScore(recipient.hours, recipient.evaluation);
            if (!user || score === null) continue;
            const entry = person(user);
            entry.volunteer_score += score;
            entry.total_score += score;
          }
        }
        for (const member of block.members) {
          if (member.block_category === "member" && member.user.user_id !== master?.user_id) person(member.user);
        }
        if (master) person(master);
        if (block.block_id === demoMasterBonus.block_id && demoMasterBonus.recipient) {
          const entry = person(demoMasterBonus.recipient);
          entry.master_bonus_score += demoMasterBonus.amount;
          entry.total_score += demoMasterBonus.amount;
        }
        const result: BlockKkr = { block_id: block.block_id, season_id: seasonId, people: [...people.values()], tasks };
        return [200, clone(result)];
      }
      // Like GET /blocks/{id}: the guide link opens only for a reader of the guide (GL-10).
      if (method === "get") {
        const card = withBlockKkrCapability(clone(block));
        const guide = block.guide_material_id && state.materials
          .filter((material) => material.owner_block_id === block.block_id)
          .sort((a, b) => Number(!a.published_content) - Number(!b.published_content) ||
            Number(!!a.placeholder) - Number(!!b.placeholder))
          .find(readsMaterial);
        card.capabilities = card.capabilities.filter(capability => capability !== "read_guide");
        if (guide) {
          card.guide_material_id = guide.material_id;
          card.capabilities.push("read_guide");
        }
        if (state.session.service_account && !block.archived_at) card.capabilities.push("override_roster");
        if (!block.archived_at && (state.session.service_account || block.master?.user.user_id === state.session.user_id || block.master?.deputy_user_ids.includes(state.session.user_id))) card.capabilities.push("edit_member_category");
        return [200, card.master ? { ...card, master: withDeputies({ leaders: [card.master] }, url).leaders[0] } : card];
      }
      if (parts[2] === "leave") {
        return fail(403, "self_leave_forbidden", "Попросите руководителя блока или HR исключить вас из состава");
      }
      if (parts[2] === "members" && parts[4] === "category" && method === "patch") {
        if (block.archived_at || !(state.session.service_account || block.master?.user.user_id === state.session.user_id || block.master?.deputy_user_ids.includes(state.session.user_id))) return denied();
        if (mismatch(data, block)) return conflict();
        const member = block.members.find(item => item.user.user_id === Number(parts[3]));
        if (!member || member.user.user_id === block.master?.user.user_id) return fail(404, "not_found", "Участник не найден");
        if (data.category !== "junior" && data.category !== "member") return fail(422, "invalid_input", "Выберите категорию");
        if (member.block_category !== data.category) {
          member.block_category = data.category;
          block.revision++;
        }
        return [200, { category: member.block_category, revision: block.revision }];
      }
      if (parts[2] === "members" && (method === "put" || method === "delete")) {
        if (block.archived_at) return fail(409, "block_archived", "Блок удалён");
        const override = state.session.service_account;
        const uid = Number(parts[3]);
        if (method === "put") {
          if (!override) return denied();
          const person = state.people.find(user => user.user_id === uid && uid !== state.session.user_id);
          if (!person) return fail(404, "inactive_user", "Участник не найден");
          if (block.master?.user.user_id === uid) return fail(409, "active_block_leader", "Действующий мастер уже руководит этим блоком");
          if (!block.members.some(member => member.user.user_id === uid)) {
            block.members.push({ user: clone(person), block_category: "junior" });
            approveOpenRequest(block.block_id, uid, "manual");
          }
          return [200, { block_id: block.block_id, membership_state: "joined" }];
        }
        if (!override && !block.capabilities.includes("remove_member")) return denied();
        if (uid === state.session.user_id) return fail(403, "self_leave_forbidden", "Самостоятельный выход недоступен");
        if (uid === block.master?.user.user_id || block.master?.deputy_user_ids.includes(uid))
          return fail(409, "active_block_leader", "Сначала передайте или снимите руководящую роль");
        block.members = block.members.filter(member => member.user.user_id !== uid);
        return [200, { block_id: block.block_id, membership_state: "left" }];
      }
      if (block.archived_at) return fail(409, "block_archived", "Блок удалён");
      if ("name" in data && !block.capabilities.includes("rename_block")) return denied();
      const avatarChange = Object.hasOwn(data, "avatar_file_id");
      if (avatarChange && !block.capabilities.includes("edit_block")) return denied();
      if (!state.manager && !avatarChange) return denied();
      if (mismatch(data, block)) return conflict();
      if (avatarChange) {
        const fid = data.avatar_file_id;
        const file = typeof fid === "string" ? files.get(fid) : undefined;
        if (fid !== null && (!file || !file.complete || file.owner_kind !== "block" || file.owner_id !== block.block_id || file.uploaded_by_user_id !== state.session.user_id)) return fail(422, "invalid_input", "Нужен завершённый собственный аватар блока");
        const previous = block.avatar_url?.match(/^\/api\/files\/([^/]+)\/content$/)?.[1];
        if (previous && previous !== fid) files.delete(decodeURIComponent(previous));
        block.avatar_url = typeof fid === "string" ? `/api/files/${encodeURIComponent(fid)}/content` : null;
        for (const task of state.tasks.filter(task => task.scope.kind === "block" && task.scope.id === block.block_id)) { task.scope_title = block.name;task.scope_avatar_url = block.avatar_url; }
      }
      if (parts[2] === "members")
        block.members = block.members.filter(
          (m) => m.user.user_id !== Number(parts[3]),
        );
      else if (parts[2] === "leader") {
        const previous = block.master?.user;
        const master = state.people.find(person => person.user_id === data.user_id);
        if (!master?.user_id || state.archived.some(a => a.user_id === master.user_id))
          return fail(409, "inactive_user", "Участник недоступен");
        if (!isProfcomMember(master.user_id))
          return fail(409, "profcom_membership_required", "Мастером может быть только участник Профкома");
        approveOpenRequest(block.block_id, master.user_id, "master_assignment");
        block.members = block.members.filter(member => member.user.user_id !== master.user_id);
        if (previous?.user_id != null && previous.user_id !== master.user_id) {
          const membership = block.members.find(member => member.user.user_id === previous.user_id);
          if (membership) membership.block_category = "member";
          else block.members.push({ user: previous, block_category: "member" });
        }
        block.master = {
          role_assignment_id: id("master"),
          user: master,
          deputy_user_ids: [],
          revision: 1,
          capabilities: ["manage_deputies"],
        };
        if (block.is_hr) syncTeamOwners();
        else syncTeamOwners("block", block.block_id);
      } else { const update = { ...data };delete update.avatar_file_id;Object.assign(block, update); }
      return changed(block);
    }
    if (path === "/block-request-intake") {
      if (method === "get") return [200, clone(blockRequestIntake)];
      if (!blockRequestIntake.can_manage) return fail(403, "forbidden", "Управлять приёмом заявок может мастер HR");
      if (mismatch(data, blockRequestIntake)) return conflict();
      if (typeof data.paused !== "boolean") return fail(422, "invalid_input", "Укажите состояние приёма заявок");
      if (blockRequestIntake.paused === data.paused) return [200, clone(blockRequestIntake)];
      blockRequestIntake.paused = data.paused;
      return changed(blockRequestIntake);
    }
    if (parts[0] === "block-requests") {
      if (parts.length === 1 && method === "get") {
        const states = url.searchParams.getAll("state"), blockId = url.searchParams.get("block_id");
        const visible = state.requests
            .map((r) => ({ ...clone(r), capabilities: requestCapabilities(r) }))
            .filter(
              (r) =>
                state.global ||
                r.user.user_id === state.session.user_id ||
                r.capabilities.length,
            )
            .filter(r => (!blockId || r.block_id === blockId) && (!states.length || states.includes(r.state))
              && (url.searchParams.get("mine") !== "true" || r.user.user_id === state.session.user_id));
        if (!url.searchParams.has("limit") && !url.searchParams.has("cursor")) return list(visible);
        const offset = Number((url.searchParams.get("cursor") ?? "mock:0").split(":")[1]), limit = Number(url.searchParams.get("limit")) || 100;
        const ordered = [...visible].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.request_id.localeCompare(b.request_id));
        if (url.searchParams.get("order") === "desc") ordered.reverse();
        return [200, { items: ordered.slice(offset, offset + limit), next_cursor: offset + limit < ordered.length ? `mock:${offset + limit}` : null }];
      }
      if (parts.length === 1) {
        if (
          state.requests.some(
            (r) =>
              r.user.user_id === state.session.user_id &&
              r.block_id === data.block_id &&
              ["pending_hr", "pending_block"].includes(r.state),
          )
        )
          return conflict();
        if (
          state.blocks
            .find((b) => b.block_id === data.block_id)
            ?.members.some((m) => m.user.user_id === state.session.user_id)
        )
          return conflict();
        if (blockRequestIntake.paused) return fail(409, "block_requests_paused", "Приём заявок в блоки временно закрыт");
        const created = options.now ?? mockNow;
        const req = {
          ...clone(state.requests[0]),
          request_id: id("request"),
          user: state.user,
          block_id: String(data.block_id),
          state: "pending_hr" as const,
          created_at: created,
          stage_entered_at: created,
          substitute_available_at: new Date(
            Date.parse(created) + 72 * 3600_000,
          ).toISOString(),
          approvals: [],
          revision: 1,
          capabilities: ["withdraw_request"],
        };
        state.requests.push(req);
        return [201, clone(req)];
      }
      const req = state.requests.find((r) => r.request_id === parts[1]);
      if (!req || mismatch(data, req)) return conflict();
      if (!["pending_hr", "pending_block"].includes(req.state))
        return conflict();
      const caps = requestCapabilities(req);
      if (
        parts[2] === "withdraw"
          ? !caps.includes("withdraw_request")
          : !caps.includes(
              req.state === "pending_hr"
                ? "hr_review_request"
                : "block_review_request",
            )
      )
        return denied();
      if (
        (parts[2] === "block-approve" && req.state !== "pending_block") ||
        (parts[2] === "hr-approve" && req.state !== "pending_hr")
      )
        return conflict();
      const states = {
        "hr-approve": "pending_block",
        "block-approve": "approved",
        reject: "rejected",
        withdraw: "withdrawn",
      } as const;
      if (parts[2] === "hr-approve" || parts[2] === "block-approve") {
        req.approvals.push({
          stage: req.state === "pending_hr" ? "hr" : "block",
          actor: clone(state.user),
          at: options.now ?? mockNow,
          substitute: (state.chair || role === "chair-deputy") && !!req.substitute_available_at && Date.parse(options.now ?? mockNow) >= Date.parse(req.substitute_available_at),
        });
      }
      req.state =
        parts[2] === "hr-approve" &&
        state.blocks.find((b) => b.block_id === req.block_id)?.is_hr
          ? "approved"
          : states[parts[2] as keyof typeof states];
      req.stage_entered_at = options.now ?? mockNow;
      req.substitute_available_at = ["pending_hr", "pending_block"].includes(
        req.state,
      )
        ? new Date(
            Date.parse(req.stage_entered_at) + 72 * 3600_000,
          ).toISOString()
        : null;
      req.capabilities = requestCapabilities(req);
      const block = state.blocks.find((b) => b.block_id === req.block_id);
      if (
        req.state === "approved" &&
        block &&
        !block.members.some((m) => m.user.user_id === req.user.user_id)
      )
        block.members.push({ user: req.user, block_category: "junior" });
      return changed(req);
    }
    if (parts[0] === "registrations") {
      if (!state.session.capabilities.includes("review_registrations"))
        return denied();
      if (state.archived.some(a => a.user_id === queueApplication.user_id))
        return method === "get" ? list([]) : fail(404, "not_found", "Заявка не найдена");
      if (method === "get") {
        const status = url.searchParams.get("status");
        const application = clone(queueApplication);
        if ((application.bot_link && application.bot_link.state !== "ok") ||
            !registrationFieldsSchema.safeParse(application.fields).success)
          application.capabilities = application.capabilities.filter(c => c !== "approve_registration");
        return list(!status || status === application.status ? [application] : []);
      }
      if (mismatch(data, queueApplication)) return conflict();
      if (parts[2] === "approve" && !registrationFieldsSchema.safeParse(queueApplication.fields).success)
        return fail(422, "validation_error", "Заполните все обязательные поля регистрации");
      if (parts[2] === "approve" && queueApplication.bot_link && queueApplication.bot_link.state !== "ok")
        return fail(409, "bot_link_required", "The application is not ready");
      if (parts[2] === "reset-attempts") queueApplication.attempts_used = 0;
      else {
        queueApplication.status =
          parts[2] === "approve" ? "approved" : "rejected";
        queueApplication.capabilities = queueApplication.status === "rejected" ? ["reset_registration_limit"] : [];
        queueApplication.decision = { outcome: queueApplication.status, actor: clone(state.user), at: new Date().toISOString() };
        queueApplication.rejection_reason = data.reason
          ? String(data.reason)
          : null;
      }
      return changed(queueApplication);
    }
    if (path === "/participants/categories" && method === "get") {
      const raw = url.searchParams.get("user_ids") ?? "";
      const pieces = raw.split(",").map(value => value.trim());
      const ids = [...new Set(pieces.map(Number))].sort((a, b) => a - b);
      if (raw.length > 4096 || pieces.some(value => !/^[1-9][0-9]{0,18}$/.test(value)) || ids.length > 200)
        return fail(422, "invalid_input", "Проверьте список участников");
      return [200, { items: ids.flatMap(id => { const item = categories.get(id);return item ? [categoryRead(item)] : []; }) }];
    }
    if (parts[0] === "participants" && parts[2] === "participation" && method === "get") {
      const target = Number(parts[1]);
      if (state.session.account_state !== "active" || state.session.registration_status !== "approved") return denied();
      if (!state.people.some(person => person.user_id === target) || state.archived.some(person => person.user_id === target)) return fail(404, "not_found", "Участник не найден");
      return [200, participantTeams(target)];
    }
    if (parts[0] === "participants") {
      if (method !== "get" && !state.global) return denied();
      const category = categories.get(Number(parts[1]));
      if (!category) return fail(404, "not_found", "Участник не найден");
      if (method === "patch") {
        if (mismatch(data, category)) return conflict();
        category.category = data.category as typeof category.category;
        category.revision++;
      }
      return [200, categoryRead(category)];
    }
    if (path === "/contacts/archive") {
      if (method === "get") return list(state.former
        .filter(c => !c.profile_user_id || state.archived.some(a => a.user_id === c.profile_user_id))
        .map(contact => {
          const result = { ...clone(contact), capabilities: state.global ? ["edit_former_contact"] : [] };
          if (!state.global || contact.profile_user_id) {
            delete result.phone;
            delete result.email;
          }
          if (contact.profile_user_id) delete result.participation_periods;
          return result;
        }));
      if (!state.global) return denied();
      if ("expected_revision" in data) return fail(422, "validation_error", "Unexpected creation revision", { errors: [{ loc: ["body", "expected_revision"], msg: "Extra inputs are not permitted" }] });
      const invalid = extraInputs(data, ["surname", "name", "patronymic", "phone", "email", "tg", "vk", "participation_periods"]);
      if (invalid) return invalid;
      const contact = {
        ...data,
        contact_id: id("former"),
        revision: 1,
        capabilities: ["edit_former_contact"],
      } as unknown as (typeof state.former)[number];
      state.former.push(contact);
      return [201, clone(contact)];
    }
    if (parts[0] === "contacts" && parts[1] === "archive") {
      if (!state.global) return denied();
      const contact = state.former.find((c) => c.contact_id === parts[2]);
      if (!contact) return fail(404, "not_found", "Контакт не найден");
      if (contact.profile_user_id && !state.archived.some(a => a.user_id === contact.profile_user_id)) return fail(404, "not_found", "Контакт не найден");
      if (contact.profile_user_id && (data.phone || data.email || (data.participation_periods as unknown[])?.length)) return fail(422, "validation_error", "Недоступные поля");
      const invalid = extraInputs(data, ["surname", "name", "patronymic", "phone", "email", "tg", "vk", "participation_periods"]);
      if (invalid) return invalid;
      if (!Number.isInteger(data.expected_revision) || Number(data.expected_revision) < 1) return fail(422, "validation_error", "Expected revision is required", { errors: [{ loc: ["body", "expected_revision"], msg: "A positive integer is required" }] });
      if (mismatch(data, contact)) return conflict();
      const fields = Object.fromEntries(Object.entries(data).filter(([name]) => name !== "expected_revision"));
      Object.assign(contact, fields);
      return changed(contact);
    }
    if (path === "/avatars")
      return [
        200,
        {
          items: Object.entries({
            sun: "Солнце",
            moon: "Луна",
            leaf: "Лист",
            wave: "Волна",
            star: "Звезда",
            mountain: "Горы",
            default: "По умолчанию",
          }).map(([preset_id, title]) => ({
            preset_id,
            title,
            image_url: `/avatars/${preset_id}.svg`,
          })),
        },
      ];
    if (path === "/profile/me/avatar") {
      if (data.file_id && !files.get(String(data.file_id))?.complete)
        return conflict();
      state.profile.photo_url = data.preset_id
        ? `/avatars/${data.preset_id}.svg`
        : "/avatars/wave.svg";
      return [200, clone(state.profile)];
    }
    if (path === "/accounts/archive")
      return state.session.capabilities.includes("restore_account") ? list(clone(state.archived)) : denied();
    if (parts[0] === "accounts") {
      if (!state.session.capabilities.includes("restore_account")) return denied();
      const account = state.archived.find(
        (a) => a.user_id === Number(parts[1]),
      );
      if (parts[2] === "archive") {
        if (Number(parts[1]) === leadership.chair.user_id)
          return fail(
            409,
            "chair_transfer_required",
            "Сначала передайте пост председателя",
          );
        const uid = Number(parts[1]);
        if (!canArchive(uid)) return denied();
        const person = state.people.find(p => p.user_id === uid);
        if (!person) return fail(404, "not_found", "Аккаунт не найден");
        if (leadership.deputies.some(user => user.user_id === uid)) {
          leadership.deputies = leadership.deputies.filter(user => user.user_id !== uid);
          leadership.revision++;
        }
        pgasAdmins.delete(uid);
        botConsole.store.maintainers = botConsole.store.maintainers.filter(id => id !== uid);
        broadcasts.store.senders = broadcasts.store.senders.filter(id => id !== uid);
        for (const block of state.blocks) {
          if (block.master?.user.user_id === uid) block.master = null;
          if (block.hr?.user_id === uid) block.hr = null;
          if (!block.archived_at) block.members = block.members.filter(member => member.user.user_id !== uid);
        }
        for (const team of [...state.events, ...state.subevents])
          team.leaders = team.leaders.filter(leader => leader.user.user_id !== uid);
        syncTeamOwners();
        for (const sub of state.subevents) {
          sub.organizer_user_ids = sub.organizer_user_ids.filter(id => id !== uid);
          if (sub.hr?.user_id === uid) sub.hr = null;
        }
        for (const leader of [...state.events, ...state.subevents, ...state.blocks].flatMap(team =>
          "leaders" in team ? team.leaders : team.master ? [team.master] : [])) {
          if (!leader.deputy_user_ids.includes(uid)) continue;
          leader.deputy_user_ids = leader.deputy_user_ids.filter(id => id !== uid);
          leader.revision++;
        }
        for (const material of state.materials)
          if (material.editor_user_ids) material.editor_user_ids = material.editor_user_ids.filter(id => id !== uid);
        for (const task of state.tasks) {
          taskGrants.get(task.task_id)?.delete(uid);
          assignmentGrants.get(task.task_id)?.delete(uid);
          const assignees = task.assignees ?? task.assignments.map(row => row.assignee);
          if (![...assignees, ...(task.watchers ?? [])].some(user => user.user_id === uid)) continue;
          task.assignees = assignees.filter(user => user.user_id !== uid);
          task.watchers = task.watchers?.filter(user => user.user_id !== uid);
          task.revision++;
        }
        for (const request of queueRequests) {
          if (request.user.user_id !== uid || !["pending", "approved"].includes(request.status)) continue;
          request.status = request.status === "pending" ? "cancelled" : "revoked";
          request.capabilities = [];
          request.revision++;
        }
        if (!state.former.some(c => c.profile_user_id === person.user_id)) {
          const [name, surname] = person.display_name.split(" ");
          state.former.push({ contact_id: id("former"), revision: 1, profile_user_id: person.user_id,
            capabilities: ["edit_former_contact"], surname, name, tg: "", vk: "" });
        }
        if (!account)
          state.archived.push({
            user_id: person.user_id!,
            display_name: person.display_name,
            archived_at: mockNow,
            capabilities: ["restore_account"],
          });
      }
      if (parts[2] === "restore") {
        if (!account) return fail(404, "not_found", "Аккаунт не найден");
        const category = categories.get(account.user_id);
        if (category && category.category !== "activist") {
          category.category = "activist";
          category.revision++;
        }
        state.archived = state.archived.filter((a) => a !== account);
      }
      return [
        200,
        { account_state: parts[2] === "restore" ? "active" : "archived" },
      ];
    }
    if (path === "/files/upload-intents") {
      if(data.owner_kind==="task"&&data.purpose==="comment") {const task=state.tasks.find(task=>task.task_id===data.owner_id);if(!task||!readsTask(task))return denied();}
      if (data.owner_kind === "block") {
        const block = state.blocks.find(block => block.block_id === data.owner_id);
        if (!block) return fail(404, "not_found", "Блок не найден");
        if (!block.capabilities.includes("edit_block")) return denied();
        if (data.purpose !== "avatar" || !["image/png", "image/jpeg", "image/webp"].includes(String(data.mime_type)) || Number(data.size_bytes) > 10 * 1024 * 1024) return fail(422, "invalid_input", "Некорректный аватар блока");
      }
      const file_id = id("file");
      files.set(file_id, {
        file_id,
        name: String(data.name),
        mime_type: String(data.mime_type),
        size_bytes: Number(data.size_bytes),
        complete: false,
        uploaded: false,
        owner_kind: typeof data.owner_kind === "string" ? data.owner_kind : undefined,
        owner_id: typeof data.owner_id === "string" ? data.owner_id : undefined,
        purpose: typeof data.purpose === "string" ? data.purpose : undefined,
        uploaded_by_user_id: state.session.user_id,
      });
      return [
        200,
        {
          file_id,
          upload_url: `https://uploads.mock.example/${file_id}`,
          method: "PUT",
          headers: { "Content-Type": data.mime_type },
          expires_at: "2026-10-18T13:00:00Z",
        },
      ];
    }
    if (parts[0] === "files") {
      const file = files.get(parts[1]);
      if (!file) return fail(404, "not_found", "Файл не найден");
      if(file.owner_kind==="task"&&file.purpose==="comment") {
        const task=state.tasks.find(task=>task.task_id===file.owner_id);
        const bound=state.comments.some(comment=>comment.task_id===file.owner_id&&comment.attachments.some(item=>item.file_id===file.file_id));
        const withdrawn=!bound&&deletedComments.some(comment=>comment.attachments.some(item=>item.file_id===file.file_id));
        if(!task||!readsTask(task)||withdrawn||(!bound&&file.uploaded_by_user_id!==state.session.user_id))return fail(404,"not_found","Файл не найден");
      }
      if (file.owner_kind === "block") {
        const block = state.blocks.find(block => block.block_id === file.owner_id);
        const own = file.uploaded_by_user_id === state.session.user_id && block?.capabilities.includes("edit_block");
        const bound = block?.avatar_url === `/api/files/${encodeURIComponent(file.file_id)}/content`;
        if (!block || (parts[2] === "complete" ? !own : !bound && !own)) return fail(404, "not_found", "Файл не найден");
      }
      if (parts[2] === "content") return file.complete ? [200, new Blob(["Mock attachment"], { type: file.mime_type })] : fail(404, "not_found", "Файл не готов");
      if (parts[2] === "complete") {
        if (!file.uploaded)
          return fail(409, "upload_missing", "Сначала загрузите файл");
        file.complete = true;
        return [
          200,
          {
            file_id: file.file_id,
            name: file.name,
            mime_type: file.mime_type,
            size_bytes: file.size_bytes,
          },
        ];
      }
      return [
        200,
        {
          download_url: `/api/files/${file.file_id}/content`,
          expires_at: "2026-10-18T13:00:00Z",
        },
      ];
    }
    if (path === "/participation") {
      const uid = state.session.user_id;
      const teams = participantTeams(uid, { includeBlockHr: true });
      const links = (kind: string, id: string) => state.queues.filter(q => !q.deleted_at && !isReservedQueue(q.key)
        && q.scope?.kind === kind && q.scope.id === id && readsQueue(q)).map(({ queue_id, key, name }) => ({ queue_id, key, name }));
      const shortcuts = [
        ...teams.blocks.map(b => ({ team_id: b.block_id, kind: "block", queues: links("block", b.block_id), tasks: false,
          kkr: state.blocks.find(item => item.block_id === b.block_id)?.capabilities.includes("view_block_kkr") || b.roles.includes("block_hr") })),
        ...teams.events.filter(e => e.roles.some(r => r === "event_leader" || r === "event_deputy"))
          .map(e => ({ team_id: e.event_id, kind: "event", queues: links("event", e.event_id), tasks: true, kkr: true })),
        ...state.subevents.filter(s => teams.events.some(e => e.event_id === s.event_id)
          && (s.leaders.some(leadsTeam) || s.organizer_user_ids.includes(uid) || s.hr?.user_id === uid))
          .map(s => ({ team_id: s.event_id, kind: "subevent", subevent_id: s.subevent_id, title: s.title,
            queues: links("subevent", s.subevent_id), tasks: false, kkr: s.capabilities.includes("view_event_kkr") })),
      ].filter(s => s.queues.length || s.kkr || s.tasks);
      return [200, { ...teams, shortcuts }];
    }
    if (path === "/dashboard")
      return [
        200,
        {
          my_tasks: clone(
            state.tasks.filter((t) =>
              t.assignments.some(
                (a) => a.assignee.user_id === state.session.user_id,
              ),
            ),
          ),
          upcoming_meetings: clone(
            state.meetings.filter((m) =>
              m.owner_kind === "event"
                ? state.eventManager
                : readsSubevent(m.owner_id),
            ),
          ),
          my_blocks: clone(
            state.blocks.filter(
              (b) =>
                state.session.capabilities.includes("view_all_areas") ||
                b.members.some(
                  (m) => m.user.user_id === state.session.user_id,
                ) ||
                b.master?.user.user_id === state.session.user_id ||
                b.master?.deputy_user_ids.includes(state.session.user_id),
            ),
          ),
          my_events: clone(state.events.filter((e) => readsEvent(e.event_id))),
          actionable_requests: clone(
            state.requests.filter((r) =>
              requestCapabilities(r).some((c) => c.endsWith("review_request")),
            ),
          ),
          unresolved_assignments: [],
          unread_notification_count: state.notifications.filter(
            (n) => !n.read_at,
          ).length,
          pending_registration_count:
            state.session.capabilities.includes("review_registrations") && queueApplication.status === "pending" ? 1 : 0,
        },
      ];
    if (path === "/calendar" || path === "/workspace/home") {
      const active = new Set(["open", "in_progress", "completed"]);
      const mine = url.searchParams.get("mine") !== "false", watching = url.searchParams.get("watching") === "true";
      const personal = (task: Task) => personalTask(task, watching);
      const publicState = (task: Task) => publicStatus(task.status ?? task.assignments[0]?.status);
      const rows: CalendarItem[] = [
        ...state.tasks.filter(task => readsTask(task) && !!task.deadline_at && (!mine || personal(task))).map(task => ({ id: `calendar-${task.task_id}`, season_id: task.season_id!, kind: "task_deadline" as const, title: task.title, starts_at: task.deadline_at!, ends_at: null, all_day: false, status: publicState(task), scope: task.scope, queue: task.queue, task_key: task.task_key, target: { kind: "task", id: task.task_id } })),
        ...state.meetings.filter(meeting => meeting.owner_kind === "event" ? state.eventManager : readsSubevent(meeting.owner_id)).map(meeting => ({ id: `calendar-${meeting.meeting_id}`, season_id: "season-1", kind: "meeting" as const, title: meeting.title, starts_at: meeting.starts_at, ends_at: null, target: { kind: meeting.owner_kind, id: meeting.owner_id } })),
        ...state.events.filter(event => event.starts_at && (!mine || readsEvent(event.event_id))).map(event => ({ id: `calendar-${event.event_id}`, season_id: event.season_id, kind: "event" as const, title: event.title, starts_at: event.starts_at!, ends_at: event.ends_at, all_day: event.all_day ?? false, event_id: event.event_id, target: { kind: "event", id: event.event_id } })),
        ...state.subevents.filter(sub => sub.starts_at && (!mine || readsSubevent(sub.subevent_id))).map(sub => ({ id: `calendar-${sub.subevent_id}`, season_id: state.events.find(event => event.event_id === sub.event_id)!.season_id, kind: "event" as const, title: sub.title, starts_at: sub.starts_at!, ends_at: sub.ends_at ?? null, all_day: sub.all_day ?? false, event_id: sub.event_id, target: { kind: "subevent", id: sub.subevent_id } })),
      ];
      const filtered = (from: string, to: string) => rows.filter(item => {
        const first = Date.parse(item.starts_at), last = Date.parse(item.ends_at ?? item.starts_at) + (item.all_day ? 86400000 : 0);
        if (!(first < Date.parse(to) && (last > first ? last > Date.parse(from) : first >= Date.parse(from)))) return false;
        if (url.searchParams.get("kind") && item.kind !== url.searchParams.get("kind")) return false;
        if (url.searchParams.get("season_id") ? item.season_id !== url.searchParams.get("season_id") : !liveSeason(item.season_id)) return false;
        if (url.searchParams.get("block_id") && (item.scope?.kind !== "block" || item.scope.id !== url.searchParams.get("block_id"))) return false;
        if (url.searchParams.get("queue_id") && item.queue?.queue_id !== url.searchParams.get("queue_id")) return false;
        if (url.searchParams.get("event_id") && item.event_id !== url.searchParams.get("event_id")) return false;
        if (item.kind === "task_deadline" && (url.searchParams.get("status") ? item.status !== url.searchParams.get("status") : !active.has(item.status ?? "assigned"))) return false;
        return `${item.title} ${item.task_key ?? ""}`.toLocaleLowerCase().includes((url.searchParams.get("q") ?? "").toLocaleLowerCase());
      });
      if (path === "/calendar") return list(filtered(url.searchParams.get("from") ?? "1970-01-01", url.searchParams.get("to") ?? "2099-12-31"));
      const today = new Date(Date.now() + 10800000).toISOString().slice(0, 10), first = `${today}T00:00:00+03:00`, last = new Date(Date.parse(first) + 86400000).toISOString();
      const tasks = state.tasks.filter(task => readsTask(task) && liveSeason(task.season_id) && personal(task) && active.has(publicState(task)));
      const now = Date.now();
      const overdue = tasks.filter(task => overdueTask(task, now)).sort((a, b) => a.deadline_at!.localeCompare(b.deadline_at!));
      return [200, { today, agenda: filtered(first, last), tasks: clone(tasks.filter(task => pendingWork(task) && task.deadline_at && Date.parse(task.deadline_at) >= now).sort((a, b) => a.deadline_at!.localeCompare(b.deadline_at!)).slice(0, 5)), overdue_tasks: clone(overdue.slice(0, 5)), overdue_count: overdue.length, undated_count: tasks.filter(task => !task.deadline_at).length,
        approvals: state.requests.some(request => requestCapabilities(request).some(cap => cap.endsWith("review_request"))) ? [{ kind: "block_requests", title: "Заявки в блоки", count: state.requests.length, to: "/blocks/requests" }] : [],
        merit_entries: state.blocks.filter(block => block.capabilities.includes("create_volunteer_merit")).map(block => ({ title: block.name, to: `/merits?source_kind=block_volunteer&scope_id=${block.block_id}` })) }];
    }
    if (path === "/notifications") {
      const unread = url.searchParams.get("unread") === "true", limit = Number(url.searchParams.get("limit") ?? 30), start = Number(url.searchParams.get("cursor") ?? 0);
      const ordered = clone(state.notifications).filter(n => !unread || !n.read_at).sort((a, b) => b.created_at.localeCompare(a.created_at) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
      return [200, { items: ordered.slice(start, start + limit), next_cursor: start + limit < ordered.length ? String(start + limit) : null }];
    }
    if (path === "/notifications/unread-count") return [200, { count: state.notifications.filter(n => !n.read_at).length }];
    if (parts[0] === "notifications") {
      state.notifications
        .filter((n) => parts[1] === "read-all" || n.id === parts[1])
        .forEach((n) => {
          n.read_at = mockNow;
        });
      return [200, {}];
    }
    if (path === "/assessments") {
      if (!kkrGlobal()) return denied();
      const seasonId = url.searchParams.get("season_id"), sourceKind = url.searchParams.get("source_kind");
      const taskItems = state.tasks.filter(t => !seasonId || t.season_id === seasonId).flatMap(t => t.assignments.map(a => ({
        contribution_id: `contribution-${a.assignment_id}`,
        season_id: t.season_id,
        participant_id: `participant-${a.assignee.user_id}`,
        user: a.assignee,
        source_kind: t.scope.kind === "block" ? "block_task" : "subevent_task",
        source_id: t.scope.id,
        source_title: t.title,
        score: a.status === "accepted" ? 12.5 : null,
        calculation_version: "synthetic_fixture",
        assignment_inputs: ((inputs) => inputs && url.searchParams.get("include_task_ids") === "true" ? { ...inputs, task_id: readsTask(t) ? t.task_id : null } : inputs)(clone(
          state.assessments.find((i) => i.assignment_id === a.assignment_id),
        )),
        capabilities: [],
      })));
      // Each recipient of a merit record has a contribution of the record's kind (B8). Its KKR is a
      // plain synthetic number, hours × evaluation, not the server's formula (docs/MOCKS.md).
      const meritItems = state.merits.filter(merit => !seasonId || merit.season_id === seasonId).flatMap(merit => merit.recipients.map(r => {
        const score = r.hours * r.evaluation;
        const user = clone(state.people.find(person => person.user_id === r.user_id) ?? { user_id: r.user_id, display_name: `Участник ${r.user_id}`, avatar_url: null });
        return { contribution_id: `contribution-${merit.merit_id}-${r.user_id}`, season_id: merit.season_id, participant_id: `participant-${r.user_id}`, user,
          source_kind: merit.source_kind, source_id: merit.scope?.id ?? merit.event_id ?? `chair-merits:${merit.season_id}`, source_title: merit.title,
          score, calculation_version: "synthetic_fixture", assignment_inputs: null, merit_id: merit.merit_id, capabilities: [] };
      }));
      return list([...taskItems, ...meritItems].filter(item => !sourceKind || item.source_kind === sourceKind));
    }
    if (path === "/merits/contexts" && method === "get") {
      const seasonId = url.searchParams.get("season_id");
      const merit = (caps: string[]) => caps.filter(cap => cap === "create_head_merit" || cap === "create_volunteer_merit");
      const events = state.events.filter(event => !seasonId || event.season_id === seasonId);
      return [200, {
        blocks: state.blocks.map(block => ({ block_id: block.block_id, name: block.name, avatar_url: block.avatar_url ?? null, capabilities: merit(block.capabilities) })),
        events: events.map(event => ({ event_id: event.event_id, season_id: event.season_id, title: event.title, capabilities: merit(event.capabilities) })),
        subevents: state.subevents.filter(sub => events.some(event => event.event_id === sub.event_id)).map(sub => ({ subevent_id: sub.subevent_id, event_id: sub.event_id, title: sub.title, capabilities: merit(publicSubevent(sub).capabilities) })),
      }];
    }
    if (path === "/merits/history" && method === "get") return meritJournal.list(url.searchParams);
    if (path === "/merits" || parts[0] === "merits") {
      // Like the server: the list holds what the session's scopes may read (`view_merits`), else it is empty.
      if (!state.manager && method === "get" && !parts[1]) return list(clone(filter(state.merits.filter(readsMerit), url)));
      if (!state.manager)
        return method === "get" && parts[1] ? fail(404, "not_found", "Запись недоступна") : denied();
      if (method === "get") {
        if (parts[1]) {
          const merit = state.merits.find((m) => m.merit_id === parts[1]);
          return merit
            ? [200, clone(merit)]
            : fail(404, "not_found", "Запись недоступна");
        }
        return list(clone(filter(state.merits, url)));
      }
      if (method === "patch") {
        const merit = state.merits.find((m) => m.merit_id === parts[1]);
        const extra = extraInputs(data, ["reason", "title", "description", "assigned_at", "deadline_at", "criteria", "recipients", "template_selection"]);
        if (extra) return extra;
        if (!merit || mismatch(data, merit)) return conflict();
        const refused = profileFeatures.checkTemplate(data.template_selection);
        if (refused) return refused;
        const fields = { ...data };delete fields.template_selection;
        const issue = meritIssue({ ...merit, ...fields });
        if (issue) return issue;
        const before = clone(merit);
        Object.assign(merit, fields);
        meritJournal.remember(before, merit, String(data.reason ?? ""));
        return changed(merit);
      }
      if (data.reason !== undefined && (typeof data.reason !== "string" || !data.reason.trim())) return fail(422, "invalid_input", "Причина не может быть пустой");
      const refused = profileFeatures.checkTemplate(data.template_selection);
      if (refused) return refused;
      const fields = { ...data };delete fields.template_selection;
      const merit: Merit = {
        ...(fields as unknown as Merit),
        reason: data.reason === undefined ? "Создание записи учёта работы" : String(data.reason),
        merit_id: parts[1] ?? id("merit"),
        created_by: state.user,
        created_at: mockNow,
        revision: 1,
        capabilities: ["edit_assessment_inputs"],
      };
      const issue = meritIssue(merit);
      if (issue) return issue;
      state.merits.push(merit);
      return [201, clone(merit)];
    }
    if (parts[0] === "guides") return fail(404, "not_found", "Такого API больше нет");
    if (path === "/pgas") return [200, options.guideDocuments ?? []];
    if (options.guideDocuments && method === "get") {
      if (path === "/support/context") return [200, { configured:true, revision:1, block_id:null, queue_id:null,
        can_configure:false, can_manage_staff:false, can_triage:false, staff_user_ids:[] }];
      if (path === "/feedback/mine") return list([]);
    }
    return fail(
      501,
      "mock_not_implemented",
      `Для ${method.toUpperCase()} ${path} ещё нет сценария мока`,
    );
  });
  return {
    state,
    legacyMaterialIds,
    adapter,
    bot,
    broadcasts: broadcasts.store,
    botConsole: botConsole.store,
    queueApplication,
    syncBot,
    restore: () => {
      adapter.restore();
      uploads.restore();
    },
  };
}
