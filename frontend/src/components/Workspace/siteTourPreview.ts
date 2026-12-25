import { useQuery } from "@tanstack/react-query";
import type { Block, Event, Participation, ParticipationRole, RoleAssignment, Session, Subevent } from "../../utils/api/contract";
import { eventsApi } from "../../utils/api/events.api";
import { membershipApi } from "../../utils/api/membership.api";
import { keys } from "../../utils/api/queryKeys";
import { can, isWorkingSession } from "../../utils/session";
import type { SiteTourLeadershipTeam } from "./siteTourLeadershipSteps";

export const SITE_TOUR_PREVIEW_ROLES = [
  { value: "root", label: "Root" },
  { value: "activist", label: "Активист" },
  { value: "organizer", label: "Организатор" },
  { value: "master", label: "Мастер блока" },
  { value: "deputy_master", label: "Заместитель мастера блока" },
  { value: "event_leader", label: "Главорг" },
  { value: "deputy_event_leader", label: "Заместитель главорга" },
  { value: "subevent_leader", label: "Ответственный за подмероприятие" },
  { value: "deputy_subevent_leader", label: "Заместитель ответственного" },
  { value: "hr_master", label: "Мастер HR" },
  { value: "hr_deputy", label: "Заместитель мастера HR" },
  { value: "block_hr", label: "HR блока" },
  { value: "subevent_hr", label: "HR подмероприятия" },
  { value: "pgas_admin", label: "Администратор ПГАС" },
  { value: "chair", label: "Председатель" },
  { value: "chair_deputy", label: "Заместитель председателя" },
] as const;

export type SiteTourPreviewRole = typeof SITE_TOUR_PREVIEW_ROLES[number]["value"];
type PreviewRole = Exclude<SiteTourPreviewRole, "root">;
type Scope = "block" | "event" | "subevent";
type ScopePolicy = {
  kind: Scope;
  teamCapabilities: readonly string[];
  participationRole?: ParticipationRole;
  assignmentRole?: string;
  managesBlockDeputies?: boolean;
};

const blockLead = ["edit_block", "view_tasks", "create_task", "view_block_kkr",
  "remove_member", "edit_member_category", "view_assessment_inputs", "edit_assessment_inputs", "read_guide"];
const eventLead = ["edit_event", "create_subevent", "create_task", "manage_organizers",
  "view_meeting", "edit_meeting", "create_report", "create_head_merit"];
const subeventLead = ["edit_subevent", "view_tasks", "create_task", "view_meeting", "edit_meeting",
  "view_reports", "create_report", "view_assessment_inputs", "edit_assessment_inputs"];
const curatorTasks = ["view_tasks", "create_task", "view_assessment_inputs", "edit_assessment_inputs", "view_unresolved_assignments"];
const master = { kind: "block", participationRole: "master", assignmentRole: "master",
  teamCapabilities: [...blockLead, "manage_chat"], managesBlockDeputies: true } as const;
const deputyMaster = { kind: "block", participationRole: "deputy_master", assignmentRole: "deputy_master",
  teamCapabilities: blockLead } as const;

const scopePolicies: Partial<Record<PreviewRole, ScopePolicy>> = {
  activist: { kind: "block", participationRole: "member", teamCapabilities: ["view_tasks", "create_task", "read_guide"] },
  organizer: { kind: "subevent", participationRole: "organizer", teamCapabilities: ["view_tasks", "create_task", "view_meeting", "view_reports"] },
  master,
  deputy_master: deputyMaster,
  event_leader: { kind: "event", participationRole: "event_leader", assignmentRole: "event_leader", teamCapabilities: [...eventLead, "manage_chat"] },
  deputy_event_leader: { kind: "event", participationRole: "event_deputy", assignmentRole: "deputy_event_leader", teamCapabilities: eventLead },
  subevent_leader: { kind: "subevent", participationRole: "subevent_leader", assignmentRole: "subevent_leader", teamCapabilities: subeventLead },
  deputy_subevent_leader: { kind: "subevent", participationRole: "subevent_deputy", assignmentRole: "deputy_subevent_leader", teamCapabilities: subeventLead },
  hr_master: { ...master, teamCapabilities: [...master.teamCapabilities, "assign_block_hr"] },
  hr_deputy: deputyMaster,
  // Curators do not have a persisted assignment. A guide-only scope marker
  // lets their preview find the example without pretending root holds its HR field.
  block_hr: { kind: "block", assignmentRole: "block_hr", teamCapabilities: [...curatorTasks, "view_block_kkr"] },
  subevent_hr: { kind: "subevent", participationRole: "subevent_hr", assignmentRole: "subevent_hr", teamCapabilities: curatorTasks },
};

const blockLeadGlobal = ["create_material", "view_block_requests", "view_unresolved_assignments"];
const hrGlobal = [...blockLeadGlobal, "view_kkr", "view_summary"];
const chairDeputyGlobal = ["review_registrations", "view_leadership", "archive_account", "restore_account",
  "manage_pgas", "grant_pgas_admin", "reset_password", "create_event", "view_summary", "view_kkr",
  "view_block_requests", "correct_season", "assign_block_hr", "edit_former_contacts", "edit_participant_category",
  "create_chair_merit", "create_block", "create_material", "create_shared_material", "manage_material_editors",
  "restore_material", "view_all_areas", "view_unresolved_assignments", "send_broadcast", "manage_broadcast_senders"];
const globalCapabilities: Partial<Record<PreviewRole, readonly string[]>> = {
  master: blockLeadGlobal,
  deputy_master: blockLeadGlobal,
  event_leader: ["view_unresolved_assignments"],
  deputy_event_leader: ["view_unresolved_assignments"],
  subevent_leader: ["view_unresolved_assignments"],
  deputy_subevent_leader: ["view_unresolved_assignments"],
  hr_master: [...hrGlobal, "assign_block_hr", "edit_former_contacts", "edit_participant_category", "view_all_areas"],
  hr_deputy: hrGlobal,
  block_hr: ["view_merits"],
  subevent_hr: ["view_merits"],
  pgas_admin: ["manage_pgas"],
  chair: [...chairDeputyGlobal, "transfer_chair", "manage_chair_deputies", "open_season", "close_season"],
  chair_deputy: chairDeputyGlobal,
};

type PreviewExamples = {
  blocks?: readonly Block[];
  event?: Event;
  subevent?: { event: Event; team: Subevent };
};
type PreviewContext = {
  participation?: Participation;
  teams?: readonly SiteTourLeadershipTeam[];
  canCreateTask?: boolean;
};

const noContext: PreviewContext = {};

function chooseBlock(role: PreviewRole, blocks: readonly Block[] | undefined) {
  const isHr = role === "hr_master" || role === "hr_deputy";
  return blocks?.find(block => !block.archived_at && block.is_hr === isHr);
}

function teamPreview<T extends Block | Event | Subevent>(team: T, policy: ScopePolicy): T {
  // The actual server result limits the example (season, archive, working access).
  return { ...team, capabilities: team.capabilities.filter(capability => policy.teamCapabilities.includes(capability)) };
}

export function buildSiteTourPreview(actual: Session, role: SiteTourPreviewRole, examples: PreviewExamples = {}) {
  if (actual.service_account !== true || !isWorkingSession(actual) || role === "root") {
    return { session: actual, context: noContext };
  }

  const capabilities = [...(globalCapabilities[role] ?? [])];
  const assignments: RoleAssignment[] = [];
  const participation: Participation = { blocks: [], events: [] };
  const teams: SiteTourLeadershipTeam[] = [];
  const policy = scopePolicies[role];
  function addAssignment(scopeId: string | null, kind: Scope | "global", assignmentRole: string, assignmentCapabilities: string[] = []) {
    assignments.push({
      role_assignment_id: `site-tour-preview-${role}`, role: assignmentRole,
      scope_kind: kind, scope_id: scopeId, revision: 1, capabilities: assignmentCapabilities,
    });
  }
  function addEvent(event: Event, participationRole: ParticipationRole) {
    participation.events.push({ event_id: event.event_id, title: event.title, season_id: event.season_id, roles: [participationRole] });
  }

  if (role === "chair" || role === "chair_deputy") {
    addAssignment(null, "global", role === "chair" ? "chair" : "deputy_chair", [...capabilities]);
  }
  if (policy?.kind === "block") {
    const block = chooseBlock(role, examples.blocks);
    if (block) {
      const team = teamPreview(block, policy);
      if (team.master) team.master = { ...team.master, capabilities: policy.managesBlockDeputies
        ? team.master.capabilities.filter(capability => capability === "manage_deputies") : [] };
      teams.push({ kind: "block", team });
      if (policy.assignmentRole) addAssignment(block.block_id, "block", policy.assignmentRole, ["view_merits"]);
      if (policy.participationRole) participation.blocks.push({
        block_id: block.block_id, name: block.name, roles: [policy.participationRole],
      });
    }
  }
  if (policy?.kind === "event" && examples.event && policy.assignmentRole && policy.participationRole) {
    const team = teamPreview(examples.event, policy);
    team.leaders = team.leaders.map(leader => ({ ...leader, capabilities: [] }));
    teams.push({ kind: "event", team });
    const merits = can(team, "create_head_merit") ? ["view_merits", "create_head_merit"] : ["view_merits"];
    addAssignment(team.event_id, "event", policy.assignmentRole, merits);
    addEvent(team, policy.participationRole);
  }
  if (policy?.kind === "subevent" && examples.subevent && policy.participationRole) {
    const { event, team: source } = examples.subevent;
    const team = { ...teamPreview(source, policy), leaders: source.leaders.map(leader => ({ ...leader, capabilities: [] })) };
    teams.push({ kind: "subevent", team });
    if (policy.assignmentRole) addAssignment(team.subevent_id, "subevent", policy.assignmentRole,
      role === "subevent_hr" ? ["view_merits"] : []);
    addEvent(event, policy.participationRole);
  }

  return {
    // This projection belongs only to the guide's step builder. The app keeps the authenticated root.
    session: { user_id: actual.user_id, account_state: actual.account_state, registration_status: actual.registration_status,
      service_account: false, capabilities, assignments },
    context: { participation, teams, canCreateTask: role === "chair" || role === "chair_deputy" ||
      teams.some(({ team }) => can(team, "create_task")) },
  };
}

export function useSiteTourPreview(session: Session, enabled: boolean, role: SiteTourPreviewRole) {
  const scope = enabled && session.service_account === true && isWorkingSession(session) && role !== "root"
    ? scopePolicies[role]?.kind : undefined;
  const identity = [session.user_id, session.access_revision] as const;
  const blocks = useQuery({ queryKey: [...keys.blocks, "site-tour-preview", ...identity], queryFn: membershipApi.blocks,
    enabled: scope === "block", staleTime: 60_000, retry: false });
  const events = useQuery({ queryKey: [...keys.events, "site-tour-preview", ...identity], queryFn: () => eventsApi.list(),
    enabled: scope === "event" || scope === "subevent", staleTime: 60_000, retry: false });
  const candidates = events.isError ? [] : events.data?.items.filter(event => !event.is_closed && can(event, "edit_event")) ?? [];
  const open = candidates.filter(event => can(event, "create_subevent"));
  const active = [...open, ...candidates.filter(event => !can(event, "create_subevent"))];
  // A role preview needs one illustrative team. The generic steps cover an empty sample.
  const sampleParents = active.slice(0, 3);
  const subevent = useQuery({
    queryKey: [...keys.events, "site-tour-preview-subevent", ...identity, sampleParents.map(event => event.event_id)],
    enabled: scope === "subevent" && sampleParents.length > 0,
    staleTime: 60_000, retry: false,
    queryFn: async ({ signal }) => {
      const results = await Promise.allSettled(sampleParents.map(async event => {
        const { items } = await eventsApi.subevents(event.event_id);
        const team = items.find(item => item.working_access !== false && can(item, "view_tasks"));
        return team ? { event, team } : null;
      }));
      signal.throwIfAborted();
      for (const result of results) if (result.status === "fulfilled" && result.value) return result.value;
      return null;
    },
  });
  const examples = {
    blocks: scope === "block" && !blocks.isError ? blocks.data : undefined,
    event: scope === "event" ? active[0] : undefined,
    subevent: scope === "subevent" && !subevent.isError ? subevent.data ?? undefined : undefined,
  };
  return {
    ...buildSiteTourPreview(session, enabled ? role : "root", examples),
    loading: scope === "block" ? blocks.isLoading : scope === "event" || scope === "subevent"
      ? events.isLoading || scope === "subevent" && subevent.isLoading : false,
  };
}
