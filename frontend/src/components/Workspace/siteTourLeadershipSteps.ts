import type { Block, Event, ScopeRef, Subevent } from "../../utils/api/contract";
import {
  eventRoutes, eventSubeventsAnchor, eventTeamAnchor, getBlockKkrRoute, getBlockRoute, getTaskCreateRoute,
} from "../../utils/routes";
import { can } from "../../utils/session";
import type { SiteTourStep } from "./siteTourSteps";

type ScopedAssignment = { assignmentCapabilities?: readonly string[] };
export type SiteTourTeamRole = "leader" | "deputy" | "hr";
export type SiteTourLeadershipTeam = ScopedAssignment & (
  | { kind: "block"; team: Block }
  | { kind: "event"; team: Event }
  | { kind: "subevent"; team: Subevent }
);

const blockActions = 'main [aria-label="Действия блока"]';
const taskFilters = 'main [aria-label="Активные фильтры"]';
const pageHeading = "main h1";
const taskTitles = { block: "Новая задача блока", event: "Новая задача мероприятия", subevent: "Новая задача подмероприятия" };
const roleTitles = {
  block: { leader: "Управление блоком", deputy: "Заместитель мастера", hr: "HR блока" },
  event: { leader: "Команда мероприятия", deputy: "Заместитель главорга", hr: "Команда мероприятия" },
  subevent: { leader: "Команда подмероприятия", deputy: "Заместитель ответственного", hr: "HR подмероприятия" },
};

function taskSteps(scope: ScopeRef & { kind: keyof typeof taskTitles }, title: string, entry: string, team: Block | Event | Subevent): SiteTourStep[] {
  const mayCreate = can(team, "create_task");
  if (!can(team, "view_tasks") && !mayCreate) return [];
  const query = new URLSearchParams({ scope_kind: scope.kind, scope_id: scope.id });
  const points = [
    "Начни со статуса «Выполнена». Открой последнюю версию в комментариях и сверь её с описанием. Если нужны правки, перечисли их и верни задачу в работу.",
    "В «Параметрах» задачи видны исполнители. Если можешь назначать людей, там появится кнопка «Добавить исполнителя».",
  ];
  if (can(team, "edit_assessment_inputs")) {
    points.push("После приёмки закрой задачу и нажми «Заполнить ККР» над комментариями. В окне «Учёт работы и ККР» проверь часы каждого исполнителя.");
  }
  const steps: SiteTourStep[] = [{
    group: "tracker",
    title,
    body: `«${entry}» открывает трекер с фильтром по этой команде.`,
    points,
    to: `/tasks?${query}`,
    anchor: taskFilters,
  }];
  if (mayCreate) {
    steps.push({
      group: "tracker",
      title: taskTitles[scope.kind],
      body: "Укажи результат прямо в названии. Например, «Подготовить афишу встречи». В описании уточни формат и куда прислать готовый файл.",
      points: [
        "Сверь очередь, сезон и дедлайн. Исполнителя можно выбрать из всех активистов Профкома, в том числе из другой команды.",
        "Чтобы посмотреть поля формы, достаточно открыть её. Создание происходит после нажатия «Создать задачу».",
      ],
      to: getTaskCreateRoute({ scope }),
      anchor: 'main input[aria-label="Название задачи"]',
    });
  }
  return steps;
}

function mayRecord(scope: SiteTourLeadershipTeam, capability: string) {
  return can(scope.team, capability) && (scope.assignmentCapabilities?.includes(capability) ?? true);
}

function volunteerStep(kind: "block" | "subevent", id: string): SiteTourStep {
  const query = new URLSearchParams({ source_kind: `${kind}_volunteer`, scope_id: id }).toString();
  return {
    group: "tracker",
    title: "Волонтёрская работа",
    body: "Если человек помог без тикета, например встретил гостей на входе, используй «Учесть волонтёрскую работу».",
    points: [
      "Сверь команду и сезон. Если сезон один, он подставится автоматически. Укажи, кто помог, сколько времени потратил и как справился.",
      "Проверь, что эти же часы ещё не учтены в задаче.",
    ],
    to: `/merits?${query}`,
    anchor: pageHeading,
    views: [{ path: /^\/seasons\/[^/]+\/merits\/?$/, query, anchor: pageHeading }],
  };
}

function blockSteps(scope: Extract<SiteTourLeadershipTeam, { kind: "block" }>, role: SiteTourTeamRole, viewBlockRequests: boolean): SiteTourStep[] {
  const { team } = scope;
  const id = team.block_id;
  const points = ["В карточке видны мастер, заместители, HR и состав блока."];
  if (!team.archived_at) {
    if (can(team, "edit_block")) points.push("В карточке «О блоке» можно изменить описание и ссылку на сообщество.");
    const settings = [
      can(team, "edit_block") ? "аватар" : "",
      can(team, "rename_block") ? "название" : "",
      can(team, "manage_chat") ? "чат команды в VK" : "",
    ].filter(Boolean);
    if (settings.length) points.push(`В «Настройках блока» можно изменить ${settings.join(", ")}.`);
    if (can(team, "manage_leaders") || can(team.master, "manage_deputies")) {
      points.push("Чтобы поменять руководство блока в пределах своих прав, открой «Изменить руководство».");
    }
    if (can(team, "edit_member_category") || can(team, "remove_member")) {
      const actions = [can(team, "edit_member_category") && "изменить категорию участника",
        can(team, "remove_member") && "удалить его из блока"].filter(Boolean);
      points.push(`В составе блока можно ${actions.join(" или ")}.`);
    }
    if (role !== "hr" && viewBlockRequests) points.push("В разделе «Блоки» открой «Заявки в блоки». Заявки передаются блоку после этапа HR.");
  }
  const steps: SiteTourStep[] = [{
    group: "teams",
    title: roleTitles.block[role],
    body: `Это рабочая страница блока «${team.name}».`,
    points,
    to: getBlockRoute(id),
    anchor: blockActions,
  }, ...taskSteps({ kind: "block", id }, "Задачи блока", "Задачи блока", team)];
  if (can(team, "view_block_kkr")) {
    steps.push({
      group: "tracker",
      title: "ККР блока",
      body: "В сводке собраны начисления этого блока за выбранный сезон.",
      points: [
        "«По людям» показывает итог по каждому участнику. «По задачам» показывает закрытые задачи с заполненным ККР.",
        "Если сумма не сходится, найди задачу по номеру. Сверь часы, даты и признаки. Нажми на название, чтобы открыть тикет и прочитать комментарии.",
      ],
      to: getBlockKkrRoute(id),
      anchor: 'main [aria-label="Сводка ККР блока"]',
    });
  }
  if (!team.archived_at && mayRecord(scope, "create_volunteer_merit")) steps.push(volunteerStep("block", id));
  return steps;
}

function eventSteps(scope: Exclude<SiteTourLeadershipTeam, { kind: "block" }>, role: SiteTourTeamRole): SiteTourStep[] {
  const { kind, team } = scope;
  const sub = kind === "subevent";
  const { scope: address, overview, settings } = eventRoutes(team);
  const working = !sub || (scope.team.working_access ?? scope.team.capabilities.length > 0);
  const points = [sub
    ? "Во вкладке «Команда» видны ответственные, заместители, организаторы и HR."
    : "Во вкладке «Команда» видны главорги и их заместители."];
  if (sub && can(team, "manage_organizers")) points.push("Состав можно поменять через «Изменить состав организаторов».");
  const steps: SiteTourStep[] = [{
    group: "teams",
    title: roleTitles[kind][role],
    body: `Это рабочая страница «${team.title}».`,
    points,
    to: overview,
    anchor: `main #${eventTeamAnchor}`,
  }];
  if (can(team, sub ? "edit_subevent" : "edit_event")) steps.push({
    group: "teams",
    title: sub ? "Настройки подмероприятия" : "Настройки мероприятия",
    body: sub ? "Здесь можно изменить даты, публичный анонс и рабочее описание для команды." :
      "Здесь можно изменить даты и описание мероприятия.",
    points: [
      sub ? "В анонсе напиши, что ждёт гостей. В рабочем описании оставь для команды план подготовки и время сбора."
        : "В описании расскажи об общей программе. В каждом подмероприятии укажи его дату и время.",
      "Если известно точное время, сними флажок «Целый день» и укажи начало и окончание по Москве.",
    ],
    to: settings,
    anchor: 'main aside[aria-label="Параметры мероприятия"]',
  });

  const workPoints = [];
  if (!sub) {
    workPoints.push("В «Подмероприятиях» видны их даты и ответственные.");
    if (can(team, "create_subevent")) workPoints.push("Кнопка «Добавить подмероприятие» открывает форму новой части программы.");
  }
  if (working && can(team, "view_meeting")) {
    workPoints.push(sub
      ? "«Созвон» открывает время встречи команды и ссылку для подключения."
      : "«Созвон руководителей» открывает время встречи и ссылку для подключения.");
  }
  if (working && can(team, "edit_meeting")) workPoints.push("Во вкладке созвона можно указать время встречи и ссылку.");
  if (working && can(team, "create_report")) workPoints.push("В «Отчётах» можно создать новый отчёт и проверить уже оформленные.");
  if (workPoints.length) steps.push({
    group: "teams",
    title: sub ? "Созвоны и отчёты команды" : "Работа мероприятия",
    body: sub ? "Здесь собраны ссылки для работы команды." : "На странице собраны подмероприятия и рабочие разделы.",
    points: workPoints,
    to: overview,
    anchor: sub ? 'main [aria-label="Действия подмероприятия"]' : `main #${eventSubeventsAnchor}`,
  });

  steps.push(...taskSteps(address, sub ? "Задачи подмероприятия" : "Задачи мероприятия", "Задачи", team));
  if (sub && working && mayRecord(scope, "create_volunteer_merit")) steps.push(volunteerStep("subevent", address.id));
  if (scope.kind === "event" && mayRecord(scope, "create_head_merit")) {
    const query = new URLSearchParams({ source_kind: "head_merit", scope_id: address.id });
    steps.push({
      group: "tracker",
      title: "Особые заслуги мероприятия",
      body: "«Учесть особую заслугу» открывает форму учёта уже выполненной работы.",
      points: ["Выбери получателей, укажи часы и оценки. Сезон и мероприятие берутся из карточки."],
      to: `/seasons/${encodeURIComponent(scope.team.season_id)}/merits?${query}`,
      anchor: pageHeading,
    });
  }
  return steps;
}

export function getSiteTourLeadershipSteps(
  scope: SiteTourLeadershipTeam,
  { role = "leader", viewBlockRequests = false }: { role?: SiteTourTeamRole; viewBlockRequests?: boolean } = {},
): SiteTourStep[] {
  return scope.kind === "block" ? blockSteps(scope, role, viewBlockRequests) : eventSteps(scope, role);
}

/** When the preview has no matching example, use the public catalogue to explain the role. */
export function genericSiteTourLeadershipStep(kind: SiteTourLeadershipTeam["kind"], role: SiteTourTeamRole): SiteTourStep {
  if (kind === "block") {
    return {
      group: "blockLeadership",
      title: roleTitles.block[role],
      to: "/blocks",
      anchor: 'main ul[aria-label="Блоки Профкома"]',
      body: "Рабочие ссылки находятся в карточке твоего блока.",
      points: role === "hr"
        ? ["Через «Задачи блока» можно назначать работу и заполнять ККР после закрытия задачи."]
        : ["В «Задачах блока» можно распределять работу, а в «ККР блока» — смотреть начисления за сезон."],
    };
  }
  return {
    group: "eventLeadership",
    title: roleTitles[kind][role],
    to: "/events",
    anchor: 'main [aria-label="Лента мероприятий"]',
    body: kind === "subevent"
      ? "Рабочая страница открывается из списка подмероприятий внутри мероприятия."
      : "Рабочие ссылки находятся в карточке твоего мероприятия.",
    points: role === "hr"
      ? ["Через вкладку «Задачи» можно назначать работу и заполнять начисления после закрытия задачи."]
      : ["Через вкладку «Задачи» можно распределять работу команды. Остальные действия собраны в карточке."],
  };
}
