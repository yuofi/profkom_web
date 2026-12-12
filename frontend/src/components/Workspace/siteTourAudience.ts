import { useQueries, useQuery } from "@tanstack/react-query";
import type { Participation, Session } from "../../utils/api/contract";
import { eventsApi } from "../../utils/api/events.api";
import { membershipApi } from "../../utils/api/membership.api";
import { keys } from "../../utils/api/queryKeys";
import { taskQueuesApi } from "../../utils/api/taskQueues.api";
import { workspaceApi, type Workday } from "../../utils/api/workspace.api";
import { getBlockRoute, getEventRoute, getEventTasksRoute, getTaskCreateRoute } from "../../utils/routes";
import { can, isWorkingSession } from "../../utils/session";
import { genericSiteTourLeadershipStep, getSiteTourLeadershipSteps, type SiteTourLeadershipTeam, type SiteTourTeamRole } from "./siteTourLeadershipSteps";
import { useSiteTourPreview, type SiteTourPreviewRole } from "./siteTourPreview";
import { getSiteTourRoleSteps } from "./siteTourRoleSteps";
import { serviceAccountTourSteps, siteTourSteps, type SiteTourStep } from "./siteTourSteps";

const scopeKinds = ["block", "event", "subevent"] as const;
type ScopeKind = typeof scopeKinds[number];
const scopeRoles: Record<ScopeKind, Partial<Record<string, SiteTourTeamRole>>> = {
  block: { master: "leader", deputy_master: "deputy", block_hr: "hr" },
  event: { event_leader: "leader", deputy_event_leader: "deputy" },
  subevent: { subevent_leader: "leader", deputy_subevent_leader: "deputy", subevent_hr: "hr" },
};
const rolePriority = { leader: 2, deputy: 1, hr: 0 };

type Scope = { kind: ScopeKind; id: string; role: SiteTourTeamRole; capabilities?: Set<string> };

function leadershipScopes(session: Session, teams: readonly SiteTourLeadershipTeam[] = []): Scope[] {
  const scopes = new Map<string, Scope>();
  const add = (kind: ScopeKind, id: string, role: SiteTourTeamRole, caps?: string[]) => {
    const key = `${kind}:${id}`;
    const scope = scopes.get(key) ?? { kind, id, role };
    if (rolePriority[role] > rolePriority[scope.role]) scope.role = role;
    if (caps) {
      scope.capabilities ??= new Set();
      for (const capability of caps) scope.capabilities.add(capability);
    }
    scopes.set(key, scope);
  };
  for (const assignment of session.assignments ?? []) {
    const { scope_kind: kind, scope_id: id } = assignment;
    if (!id || (kind !== "block" && kind !== "event" && kind !== "subevent")) continue;
    const role = scopeRoles[kind][assignment.role];
    if (role) add(kind, id, role, assignment.capabilities);
  }
  // Curators are stored on team cards, independently of formal leadership assignments.
  for (const team of teams) {
    if (team.kind !== "event" && team.team.hr?.user_id === session.user_id) add(team.kind, teamId(team), "hr");
  }
  return [...scopes.values()];
}

function teamId(scope: SiteTourLeadershipTeam) {
  if (scope.kind === "block") return scope.team.block_id;
  return scope.kind === "event" ? scope.team.event_id : scope.team.subevent_id;
}

type AudienceContext = {
  approvals?: Workday["approvals"];
  canCreateTask?: boolean;
  participation?: Participation;
  teams?: readonly SiteTourLeadershipTeam[];
  previewRole?: SiteTourPreviewRole;
};

const decisionsStep: SiteTourStep = {
  group: "workspace",
  to: "/",
  anchor: "main #workspace-decisions",
  title: "Требует решения",
  body: "Здесь собраны заявки, которые ждут твоего ответа. Число рядом с разделом показывает, сколько заявок можно рассмотреть.",
  points: ["Открой нужный раздел из карточки, чтобы прочитать заявку и принять решение."],
};

const newTaskStep: SiteTourStep = {
  group: "tracker",
  to: getTaskCreateRoute(),
  anchor: "main form",
  title: "Новая задача",
  body: "Выбери доступную очередь и опиши, какой результат ждёшь от задачи.",
  points: [
    "Укажи дедлайн, если он известен. Список исполнителей зависит от очереди и твоих прав.",
    "Для знакомства с формой достаточно её открыть.",
  ],
};

function coveredActions(steps: readonly SiteTourStep[]) {
  return steps.reduce((total, step) => total + step.points.length + 1, 0);
}

export function buildSiteTourSteps(session: Session, context: AudienceContext = {}): readonly SiteTourStep[] {
  const previewRole = context.previewRole === "root" ? undefined : context.previewRole;
  const base = session.service_account && !previewRole ? serviceAccountTourSteps : siteTourSteps;
  const scopes = leadershipScopes(session, previewRole ? [] : context.teams);
  const roleSteps = new Map<string, { scope: Scope; label: string; steps: SiteTourStep[] }>();
  let hrRole: "master" | "deputy_master" | undefined;
  for (const scope of scopes) {
    const team = context.teams?.find(candidate => candidate.kind === scope.kind && teamId(candidate) === scope.id);
    if (!team) continue;
    if (team.kind === "block" && team.team.is_hr && scope.role !== "hr") {
      if (scope.role === "leader" || !hrRole) hrRole = scope.role === "leader" ? "master" : "deputy_master";
    }
    const steps = getSiteTourLeadershipSteps({
      ...team,
      assignmentCapabilities: scope.capabilities ? [...scope.capabilities] : team.assignmentCapabilities,
    }, { role: scope.role, viewBlockRequests: can(session, "view_block_requests") });
    const key = `${scope.kind}:${scope.role}`;
    const previous = roleSteps.get(key)?.steps ?? [];
    if (coveredActions(steps) > coveredActions(previous)) {
      const group = scope.kind === "block" ? "blockLeadership" : "eventLeadership";
      const label = team.kind === "block" ? team.team.name : team.team.title;
      roleSteps.set(key, { scope, label, steps: steps.map(step => ({ ...step, group })) });
    }
  }
  const selected = [...roleSteps.values()].sort((first, second) =>
    scopeKinds.indexOf(first.scope.kind) - scopeKinds.indexOf(second.scope.kind) || rolePriority[second.scope.role] - rolePriority[first.scope.role]);
  const titles = new Map<string, number>();
  for (const { steps } of selected) {
    for (const { title } of steps) titles.set(title, (titles.get(title) ?? 0) + 1);
  }
  const scopedSteps = selected.flatMap(({ label, steps }) =>
    steps.map(step => (titles.get(step.title) ?? 0) > 1 ? { ...step, title: `${step.title} · ${label}` } : step));
  if (previewRole && !scopedSteps.length) {
    for (const kind of scopeKinds) {
      const role = scopeRoles[kind][previewRole];
      if (role) scopedSteps.push(genericSiteTourLeadershipStep(kind, role));
    }
  }
  const showSubeventTasks = !selected.some(({ scope }) => scope.kind === "subevent") && (
    (!previewRole && session.service_account) || selected.some(({ scope }) => scope.kind === "event") || previewRole === "organizer" ||
    context.participation?.events.some(item => item.roles.some(role => role !== "subevent_hr"))
  );
  const myBlock = context.participation?.blocks[0];
  const myEvent = context.participation?.events[0];
  const intro = base.filter(step => step.group !== "tracker").map(step => {
    if (previewRole && step.title === "Мой профиль") {
      return {
        ...step, anchor: 'main section:has(> div > a[href="/support"])',
        points: [step.points[0], "В профиле участника ссылка «Редактировать свои данные» открывает форму профиля."],
      };
    }
    if (previewRole && step.title === "Данные профиля") {
      return { ...step, to: "/profile", anchor: 'main section:has(> div > a[href="/support"])',
        prompt: "В предпросмотре поля формы участника описаны в этом шаге." };
    }
    if (previewRole && step.title === "Настройки профиля") {
      return { ...step, to: "/profile/settings", anchor: "main h1",
        prompt: "Привязка бота и настройки участника описаны в этом шаге." };
    }
    if (step.title === "Карточка блока" && myBlock) {
      return { ...step, to: getBlockRoute(myBlock.block_id), anchor: 'main [aria-label="Действия блока"]', follow: undefined, views: undefined };
    }
    if (step.title === "Подмероприятия" && myEvent) {
      return { ...step, to: getEventRoute(myEvent.event_id), anchor: "main #subevents", follow: undefined, views: undefined };
    }
    return step;
  })
    .flatMap(step => step.title === "Сегодня" && context.approvals?.some(item => item.count > 0) ? [step, decisionsStep] : [step]);
  const exampleTaskScope = previewRole && context.teams?.find(example => can(example.team, "create_task"));
  const organizerExample = previewRole === "organizer" && context.teams?.find(example => example.kind === "subevent");
  const showTaskCreation = context.canCreateTask && (!previewRole || !scopedSteps.some(step => step.to.startsWith("/tasks/new")));
  const tracker = base.filter(step => step.group === "tracker" && (showSubeventTasks || step.title !== "Задачи подмероприятия"))
    .flatMap(step => {
      if (step.title === "Задачи подмероприятия" && organizerExample) {
        return [{ ...step, to: getEventTasksRoute({ kind: "subevent", id: teamId(organizerExample) }),
          anchor: 'main [aria-label="Активные фильтры"]', follow: undefined, views: undefined }];
      }
      if (step.title !== "Трекер" || !showTaskCreation) return [step];
      const to = exampleTaskScope ? getTaskCreateRoute({ scope: { kind: exampleTaskScope.kind, id: teamId(exampleTaskScope) } }) : newTaskStep.to;
      return [step, { ...newTaskStep, to }];
    });
  return [
    ...intro,
    ...scopedSteps,
    ...getSiteTourRoleSteps(session, { hrRole }),
    ...tracker,
  ];
}

async function loadTeam({ kind, id }: Scope): Promise<SiteTourLeadershipTeam> {
  if (kind === "block") return { kind, team: await membershipApi.block(id, { include_deputies: true }) };
  if (kind === "event") return { kind, team: await eventsApi.get(id, { include_deputies: true }) };
  return { kind, team: await eventsApi.subevent(id, { include_deputies: true }) };
}

export function useSiteTourAudience(session: Session, enabled: boolean, previewRole: SiteTourPreviewRole = "root") {
  const role = enabled && session.service_account && isWorkingSession(session) ? previewRole : "root";
  const preview = useSiteTourPreview(session, enabled, role);
  const actual = enabled && role === "root";
  const home = useQuery({ queryKey: [...keys.dashboard, "home", false], queryFn: () => workspaceApi.home(), enabled: actual, retry: false });
  const participation = useQuery({ queryKey: keys.participation, queryFn: workspaceApi.participation, enabled: actual, retry: false });
  const createTask = useQuery({
    queryKey: [...keys.tasks, "queues", "create-access"], queryFn: taskQueuesApi.createAccess, enabled: actual, retry: false,
  });
  const discoverCurators = actual && !session.service_account;
  const catalogue = useQuery({ queryKey: keys.blocks, queryFn: membershipApi.blocks, enabled: discoverCurators, retry: false });
  const hrEvents = discoverCurators ? participation.data?.events.filter(event => event.roles.includes("subevent_hr")) ?? [] : [];
  const subevents = useQueries({ queries: hrEvents.map(({ event_id }) => ({
    queryKey: [...keys.events, event_id, "subevents"], queryFn: () => eventsApi.subevents(event_id), retry: false,
  })) });
  const scopedAssignments = actual && !participation.isPending ? leadershipScopes(session) : [];
  const activeEventIds = new Set(participation.data?.events.map(event => event.event_id));
  const knownTeams: SiteTourLeadershipTeam[] = [
    ...(discoverCurators && !catalogue.isError ? catalogue.data ?? [] : [])
      .filter(team => team.hr?.user_id === session.user_id || scopedAssignments.some(scope => scope.kind === "block" && scope.id === team.block_id))
      .map(team => ({ kind: "block" as const, team })),
    ...subevents.flatMap(result => (result.isError ? [] : result.data?.items ?? []))
      .filter(team => team.hr?.user_id === session.user_id)
      .map(team => ({ kind: "subevent" as const, team })),
  ];
  const scopes = scopedAssignments
    .filter(scope => !knownTeams.some(team => team.kind === scope.kind && teamId(team) === scope.id))
    .filter(scope => scope.kind !== "block" || !discoverCurators || !catalogue.isLoading)
    .filter(scope => scope.kind !== "event" || !participation.data || activeEventIds.has(scope.id));
  const teams = useQueries({
    queries: scopes.map(scope => ({
      queryKey: [...(scope.kind === "block" ? keys.blocks : keys.events), scope.id, "site-tour", scope.kind, session.access_revision],
      queryFn: () => loadTeam(scope),
      retry: false,
      staleTime: 60_000,
    })),
  });
  const activeTeams = teams.flatMap(result => {
    const scope = result.data;
    if (result.isError || !scope) return [];
    if (scope.kind === "subevent" && participation.data && !activeEventIds.has(scope.team.event_id)) return [];
    return [scope];
  });
  if (role !== "root") {
    return {
      steps: buildSiteTourSteps(preview.session, { ...preview.context, previewRole: role }),
      loading: preview.loading,
    };
  }
  return {
    steps: buildSiteTourSteps(session, {
      approvals: home.isError ? undefined : home.data?.approvals,
      participation: participation.data,
      canCreateTask: !createTask.isError && createTask.data?.can_create_task,
      teams: [...knownTeams, ...activeTeams],
    }),
    loading: actual && (home.isLoading || participation.isLoading || createTask.isLoading || discoverCurators && catalogue.isLoading
      || subevents.some(query => query.isLoading) || teams.some(team => team.isLoading)),
  };
}
