import { useQueries, useQuery } from "@tanstack/react-query";
import type { Participation, Session } from "../../utils/api/contract";
import { eventsApi } from "../../utils/api/events.api";
import { membershipApi } from "../../utils/api/membership.api";
import { keys } from "../../utils/api/queryKeys";
import { taskQueuesApi } from "../../utils/api/taskQueues.api";
import { workspaceApi, type Workday } from "../../utils/api/workspace.api";
import { getBlockRoute, getEventRoute, getTaskCreateRoute } from "../../utils/routes";
import { can } from "../../utils/session";
import { getSiteTourLeadershipSteps, type SiteTourLeadershipTeam } from "./siteTourLeadershipSteps";
import { serviceAccountTourSteps, siteTourSteps, type SiteTourStep } from "./siteTourSteps";

const leaderRoles = {
  block: ["master", "deputy_master"],
  event: ["event_leader", "deputy_event_leader"],
  subevent: ["subevent_leader", "deputy_subevent_leader"],
};

type Scope = { kind: keyof typeof leaderRoles; id: string; capabilities: Set<string> };

function leadershipScopes(session: Session): Scope[] {
  const scopes = new Map<string, Scope>();
  for (const assignment of session.assignments ?? []) {
    const { scope_kind: kind, scope_id: id } = assignment;
    if (!id || (kind !== "block" && kind !== "event" && kind !== "subevent") ||
        !leaderRoles[kind].includes(assignment.role)) continue;
    const key = `${kind}:${id}`;
    const scope = scopes.get(key) ?? { kind, id, capabilities: new Set<string>() };
    for (const capability of assignment.capabilities ?? []) scope.capabilities.add(capability);
    scopes.set(key, scope);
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

function administrationSteps(session: Session): SiteTourStep[] {
  const steps: SiteTourStep[] = [];
  if (can(session, "review_registrations")) steps.push({
    group: "administration",
    to: "/admin/registrations",
    anchor: "main h1",
    title: "Заявки на регистрацию",
    body: "Здесь можно проверить новые заявки на регистрацию и посмотреть уже обработанные.",
    points: ["Открой заявку, чтобы сверить данные и увидеть доступные решения."],
  });
  if (can(session, "view_summary") && can(session, "view_kkr")) steps.push({
    group: "administration",
    to: "/seasons",
    anchor: "main h1",
    title: "Сводка ККР сезона",
    body: "В «Сезоны и ККР» можно посмотреть начисления участников по всем источникам сезона.",
    points: ["Открой нужный сезон и перейди во вкладку «Участники и ККР», чтобы сверить итоги."],
  });
  return steps;
}

function coveredActions(steps: readonly SiteTourStep[]) {
  return steps.reduce((total, step) => total + step.points.length + 1, 0);
}

export function buildSiteTourSteps(session: Session, context: AudienceContext = {}): readonly SiteTourStep[] {
  const base = session.service_account ? serviceAccountTourSteps : siteTourSteps;
  const scopes = leadershipScopes(session);
  const roleSteps = new Map<Scope["kind"], SiteTourStep[]>();
  for (const scope of scopes) {
    const team = context.teams?.find(candidate => candidate.kind === scope.kind && teamId(candidate) === scope.id);
    if (!team) continue;
    const steps = getSiteTourLeadershipSteps({ ...team, assignmentCapabilities: [...scope.capabilities] },
      { viewBlockRequests: can(session, "view_block_requests") });
    const previous = roleSteps.get(scope.kind) ?? [];
    if (coveredActions(steps) > coveredActions(previous)) {
      const group = scope.kind === "block" ? "blockLeadership" : "eventLeadership";
      roleSteps.set(scope.kind, steps.map(step => ({ ...step, group })));
    }
  }
  const showSubeventTasks = !roleSteps.has("subevent") && (
    session.service_account || roleSteps.has("event") ||
    context.participation?.events.some(item => item.roles.some(role => role !== "subevent_hr"))
  );
  const myBlock = context.participation?.blocks[0];
  const myEvent = context.participation?.events[0];
  const intro = base.filter(step => step.group !== "tracker").map(step => {
    if (step.title === "Карточка блока" && myBlock) {
      return { ...step, to: getBlockRoute(myBlock.block_id), anchor: 'main [aria-label="Действия блока"]', follow: undefined, views: undefined };
    }
    if (step.title === "Подмероприятия" && myEvent) {
      return { ...step, to: getEventRoute(myEvent.event_id), anchor: "main #subevents", follow: undefined, views: undefined };
    }
    return step;
  })
    .flatMap(step => step.title === "Сегодня" && context.approvals?.some(item => item.count > 0) ? [step, decisionsStep] : [step]);
  const tracker = base.filter(step => step.group === "tracker" && (showSubeventTasks || step.title !== "Задачи подмероприятия"))
    .flatMap(step => step.title === "Трекер" && context.canCreateTask ? [step, newTaskStep] : [step]);
  return [
    ...intro,
    ...(roleSteps.get("block") ?? []),
    ...(roleSteps.get("event") ?? []),
    ...(roleSteps.get("subevent") ?? []),
    ...administrationSteps(session),
    ...tracker,
  ];
}

async function loadTeam({ kind, id }: Scope): Promise<SiteTourLeadershipTeam> {
  if (kind === "block") return { kind, team: await membershipApi.block(id, { include_deputies: true }) };
  if (kind === "event") return { kind, team: await eventsApi.get(id, { include_deputies: true }) };
  return { kind, team: await eventsApi.subevent(id, { include_deputies: true }) };
}

export function useSiteTourAudience(session: Session, enabled: boolean) {
  const home = useQuery({ queryKey: [...keys.dashboard, "home", false], queryFn: () => workspaceApi.home(), enabled, retry: false });
  const participation = useQuery({ queryKey: keys.participation, queryFn: workspaceApi.participation, enabled, retry: false });
  const createTask = useQuery({
    queryKey: [...keys.tasks, "queues", "create-access"], queryFn: taskQueuesApi.createAccess, enabled, retry: false,
  });
  const activeEventIds = new Set(participation.data?.events.map(event => event.event_id));
  const scopes = enabled && !participation.isPending ? leadershipScopes(session)
    .filter(scope => scope.kind !== "event" || !participation.data || activeEventIds.has(scope.id)) : [];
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
  return {
    steps: buildSiteTourSteps(session, {
      approvals: home.isError ? undefined : home.data?.approvals,
      participation: participation.data,
      canCreateTask: !createTask.isError && createTask.data?.can_create_task,
      teams: activeTeams,
    }),
    loading: enabled && (home.isLoading || participation.isLoading || createTask.isLoading || teams.some(team => team.isLoading)),
  };
}
