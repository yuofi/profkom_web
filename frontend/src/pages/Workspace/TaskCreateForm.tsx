import { practiceMode } from "../../utils/demoData";
import { TaskPlanningFields } from "./TrackerTaskPlanning";
import {
  planningDraft,
  planningPayload,
  checklistPayload,
  type ChecklistDraft,
} from "./trackerStage2Drafts";
import { ChecklistDraftFields } from "./TrackerTaskChecklist";
import { TrackerHomeLink } from "../../components/Workspace/TrackerHomeLink";
import { BrandedHeader } from "../../components/Workspace/BrandedHeader";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ActionForm } from "../../components/Workspace/ActionForm";
import { AttachmentPicker } from "../../components/Workspace/Attachments";
import { MarkdownEditor } from "../../components/Workspace/MarkdownEditor";
import { EntityPicker } from "../../components/Workspace/EntityPicker";
import { DeniedPage, Empty, Glyph, QueryState } from "../../components/Workspace/WorkspaceUI";
import { authApi } from "../../utils/api/auth.api";
import { tasksApi } from "../../utils/api/tasks.api";
import { taskQueuesApi } from "../../utils/api/taskQueues.api";
import { taskChatApi } from "../../utils/api/taskChat.api";
import { TaskChatToggle } from "./TaskChatAnnouncement";
import { audienceProblem, type ChatAudienceChoice } from "./chatAudience";
import { seasonsApi } from "../../utils/api/seasons.api";
import { eventsApi } from "../../utils/api/events.api";
import {
  richText,
  emptyCriteria,
  type FileRef,
  type FirstTaskContext,
  type ScopeRef,
  type Season,
  type Task,
  type TaskLinkKind,
  type TaskQueue,
  type UserRef,
} from "../../utils/api/contract";
import { can, useSession } from "../../utils/session";
import { toTaskDateUtc, displayDate, seasonLimit } from "../../utils/dates";
import { userMessage } from "../../utils/api/messages";
import { canRetainData, normalizeApiError } from "../../utils/api/request";
import {
  getTaskRoute,
  getTaskQueueRoute,
  getTaskQueuesRoute,
  getBlockRoute,
  getEventRoute,
  getSubeventRoute,
} from "../../utils/routes";
import { useWorkspaceActions } from "../../utils/hooks/useWorkspace";
import { requestKey, type RequestKey } from "../../utils/clientId";
import { TrackerParentSelector } from "./TrackerParentSelector";
import { TaskDateField } from "./TaskDateField";
import { TaskInlineImageStatus, TaskMarkdownWithImages } from "./TaskMarkdownWithImages";
import { removeInlineImages, useTaskImageUploads } from "./taskInlineImages";
import { queueCreationNotice, queueOptionLabel, queueTakesTasks } from "./queuePlace";
import w from "../../components/Workspace/Workspace.module.css";
import s from "./TaskCreateForm.module.css";

export function TrackerTaskCreatePage() {
  const [params] = useSearchParams();
  const kind = params.get("scope_kind"),
    id = params.get("scope_id");
  const scope =
    ["block", "subevent", "event", "chair"].includes(kind ?? "") && id
      ? ({ kind, id } as ScopeRef)
      : undefined;
  return (
    <TaskCreateForm
      scope={scope}
      queueId={params.get("queue_id") ?? undefined}
      parentTaskId={params.get("parent_task_id") ?? undefined}
      relatedTaskId={params.get("related_task_id") ?? undefined}
    />
  );
}
type ScopedCreation = FirstTaskContext & { scope: ScopeRef };
/** Where a team's own page is; a new task without a queue returns there. */
const scopeRoute = (scope: ScopeRef) =>
  scope.kind === "block"
    ? getBlockRoute(scope.id)
    : scope.kind === "event"
      ? getEventRoute(scope.id)
      : scope.kind === "chair"
        ? "/tasks?scope_kind=chair&scope_id=chair"
        : getSubeventRoute(scope.id);

export function TaskCreateForm({
  scope,
  queueId,
  parentTaskId,
  relatedTaskId,
}: {
  scope?: ScopeRef;
  queueId?: string;
  parentTaskId?: string;
  relatedTaskId?: string;
}) {
  const catalog = useQuery({
    queryKey: ["tasks", "queues", "catalog"],
    queryFn: taskQueuesApi.catalog,
  });
  const seasons = useQuery({ queryKey: ["seasons"], queryFn: seasonsApi.list });
  const parent = useQuery({
    queryKey: ["tasks", parentTaskId],
    queryFn: () => tasksApi.get(parentTaskId!),
    enabled: !!parentTaskId,
  });
  const related = useQuery({
    queryKey: ["tasks", relatedTaskId],
    queryFn: () => tasksApi.get(relatedTaskId!),
    enabled: !!relatedTaskId,
  });
  const source = relatedTaskId ? related.data : undefined;
  const queues = (catalog.data?.items ?? []).filter(
    (queue) =>
      can(queue, "create_task") &&
      (!scope || (queue.scope?.kind === scope.kind && queue.scope.id === scope.id)),
  );
  // Without a chosen queue the first one that takes a task now comes first (owner 2026-11-08, В8).
  const initialQueue = queueId
    ? queues.find((queue) => queue.queue_id === queueId)
    : (queues.find(
        (queue) => queue.queue_id === source?.queue?.queue_id && queueTakesTasks(queue),
      ) ??
      queues.find(queueTakesTasks) ??
      queues[0]);
  const fallbackEnabled =
    !!scope &&
    !queueId &&
    !initialQueue &&
    !!catalog.data &&
    (!catalog.error || canRetainData(catalog.error));
  const fallback = useQuery({
    queryKey: ["tasks", "create-scope", scope?.kind, scope?.id],
    enabled: fallbackEnabled,
    queryFn: async (): Promise<ScopedCreation> => {
      if (!scope) throw Error("Выберите команду");
      return { ...(await taskQueuesApi.firstTaskContext(scope)), scope };
    },
  });
  const errors = [
    catalog.error,
    seasons.error,
    parent.error,
    relatedTaskId ? related.error : null,
    fallbackEnabled ? fallback.error : null,
  ].filter(Boolean);
  const error = errors.find((item) => !canRetainData(item)) ?? errors[0];
  const mayLink =
    !relatedTaskId || can(source, "add_task_links") || can(source, "manage_task_links");
  const retry = () => {
    void catalog.refetch();
    void seasons.refetch();
    if (parentTaskId) void parent.refetch();
    if (relatedTaskId) void related.refetch();
    if (fallbackEnabled) void fallback.refetch();
  };
  return (
    <section className={s.page}>
      <QueryState
        loading={
          catalog.isLoading ||
          seasons.isLoading ||
          parent.isLoading ||
          related.isLoading ||
          (fallbackEnabled && fallback.isLoading)
        }
        error={error}
        keepDataOnError={
          !!catalog.data &&
          !!seasons.data &&
          (!parentTaskId || !!parent.data) &&
          (!relatedTaskId || !!source)
        }
        retry={retry}
      >
        {!mayLink ? (
          <DeniedPage
            title="Новая связанная задача"
            back={{
              to: source ? getTaskRoute(source) : getTaskQueuesRoute(),
              label: source?.task_key ?? "Очереди",
            }}
          >
            У вас нет права добавлять связи к исходной задаче.
          </DeniedPage>
        ) : (initialQueue || (fallbackEnabled && fallback.data && !fallback.error)) &&
          seasons.data ? (
          <TaskCreationEditor
            key={relatedTaskId ?? parentTaskId}
            queues={queues}
            initialQueueId={initialQueue?.queue_id}
            seasons={seasons.data.items}
            parentTask={parentTaskId ? parent.data : undefined}
            fallback={initialQueue ? undefined : fallback.data}
            sourceTask={source}
            refreshSource={
              source
                ? async () => {
                    await related.refetch({ throwOnError: true });
                  }
                : undefined
            }
          />
        ) : (
          <DeniedPage title="Новая задача" back={{ to: getTaskQueuesRoute(), label: "Очереди" }}>
            Нет доступной очереди для создания задачи.
          </DeniedPage>
        )}
      </QueryState>
    </section>
  );
}
const linkKindNames: Record<TaskLinkKind, string> = {
  related: "Обычная связь",
  blocks: "Новая зависит от исходной",
  blocked_by: "Исходная зависит от новой",
  epic: "Исходная войдёт в новый эпик",
  epic_member: "Новая войдёт в исходный эпик",
};

function TaskCreationEditor({
  queues,
  initialQueueId,
  seasons,
  parentTask,
  fallback,
  sourceTask,
  refreshSource,
}: {
  queues: TaskQueue[];
  initialQueueId?: string;
  seasons: Season[];
  parentTask?: Task;
  fallback?: ScopedCreation;
  sourceTask?: Task;
  refreshSource?: () => Promise<void>;
}) {
  const navigate = useNavigate(),
    { perform } = useWorkspaceActions(),
    { session } = useSession();
  const [queueId, setQueueId] = useState(initialQueueId ?? ""),
    [title, setTitle] = useState(""),
    [body, setBody] = useState("");
  const [deadline, setDeadline] = useState(""),
    [deadlineError, setDeadlineError] = useState("");
  const [historicalStart, setHistoricalStart] = useState(""),
    [startAllDay, setStartAllDay] = useState(false);
  const [deadlineAllDay, setDeadlineAllDay] = useState(false),
    [pastDeadline, setPastDeadline] = useState(false);
  const [season, setSeason] = useState(() =>
    parentTask || sourceTask ? ((parentTask ?? sourceTask)?.season_id ?? "") : undefined,
  );
  const [linkKind, setLinkKind] = useState<TaskLinkKind>("related");
  const [assignees, setAssignees] = useState<string[]>([]),
    [watchers, setWatchers] = useState<string[]>([]),
    [parentId, setParentId] = useState(parentTask?.task_id ?? "");
  const [planning, setPlanning] = useState(() => planningDraft()),
    [checklist, setChecklist] = useState<ChecklistDraft[]>([]);
  const [files, setFiles] = useState<FileRef[]>([]),
    [uploading, setUploading] = useState(false),
    [saving, setSaving] = useState(false),
    [attempted, setAttempted] = useState(false);
  useEffect(() => {
    if (!practiceMode) return;
    function example(event: Event) {
      const what = (event as CustomEvent).detail;
      const date = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
      if (what === "tracker-brief") {
        setTitle((v) => v || "Подготовить памятку для гостей встречи");
        setBody(
          (v) =>
            v ||
            "Собери на одной странице программу, схему прохода и контакты организатора. Приложи PDF в комментарии.",
        );
        setChecklist((v) =>
          v.length
            ? v
            : [
                { key: "agenda", text: "Добавить программу и схему прохода", checked: false },
                { key: "pdf", text: "Проверить контакты и сохранить PDF", checked: false },
              ],
        );
      }
      if (what === "tracker-person") setAssignees((v) => (v.length ? v : ["105"]));
      if (what === "short") {
        setTitle(
          (v) =>
            v ||
            (initialQueueId === "queue-tasks"
              ? "Согласовать темы лекций"
              : "Собрать новости факультета"),
        );
        setBody((v) => v || "Пришлите в комментарии список тем и контакты участников.");
        setDeadline((v) => v || date);
        setDeadlineAllDay(true);
        setAssignees((v) => (v.length ? v : ["105"]));
      }
      if (what === "brief") {
        setTitle((v) => v || "Подготовить афишу Дня математика");
        setBody(
          (v) =>
            v ||
            "Сверстайте афишу для поста ВКонтакте. Укажите время и место лекций.\n\nПриложите PNG и ссылку на исходник в комментарии.",
        );
        setChecklist((v) =>
          v.length
            ? v
            : [
                { key: "copy", text: "Сверить программу лекций", checked: false },
                { key: "art", text: "Подготовить макет", checked: false },
              ],
        );
      }
      if (what === "deadline") {
        setDeadline(date);
        setDeadlineAllDay(true);
        setDeadlineError("");
      }
      if (what === "people") {
        setAssignees(["103", "105", "104"]);
        setWatchers([]);
      }
    }
    window.addEventListener("kkr-example", example);
    return () => window.removeEventListener("kkr-example", example);
  }, [initialQueueId]);
  const images = useTaskImageUploads(undefined, body);
  const allFiles = [...files, ...images.files];
  const backlog = planning.task_type === "backlog";
  const linkKinds: TaskLinkKind[] = ["related", "blocked_by", "blocks"];
  const sourceType = sourceTask?.task_type ?? "task";
  if (
    sourceTask &&
    sourceType === "task" &&
    planning.task_type === "epic" &&
    !sourceTask.links?.some((link) => link.kind === "epic")
  )
    linkKinds.push("epic");
  if (sourceType === "epic" && planning.task_type === "task") linkKinds.push("epic_member");
  const selectedLink = linkKinds.includes(linkKind) ? linkKind : "related";
  const selectedQueue = queues.find((item) => item.queue_id === (queueId || initialQueueId));
  // The catalogue is intentionally light. Only the selected editor reads the
  // authoritative queue/candidate projection; missing/empty is never all contacts.
  const queueDetails = useQuery({
    queryKey: ["tasks", "queues", selectedQueue?.queue_id],
    queryFn: () => taskQueuesApi.get(selectedQueue!.queue_id),
    enabled: !!selectedQueue,
  });
  const queue =
    queueDetails.data?.queue_id === selectedQueue?.queue_id ? queueDetails.data : selectedQueue;
  const queueReady =
    !!selectedQueue &&
    queueDetails.data?.queue_id === selectedQueue.queue_id &&
    queueDetails.data.access === "granted" &&
    can(queueDetails.data, "create_task") &&
    !queueDetails.error;
  const queuePending = !!selectedQueue && queueDetails.isFetching;
  const creationScope = queue?.scope ?? fallback?.scope;
  const [chatChoice, setChatChoice] = useState<{
    place: string;
    bindingRevision: number;
    audienceRequired: boolean;
    audience?: ChatAudienceChoice;
  } | null>(null);
  const chatPlace = selectedQueue
    ? `queue:${selectedQueue.queue_id}`
    : `${creationScope?.kind}:${creationScope?.id}`;
  const chatEnabled = !backlog && chatChoice?.place === chatPlace;
  const chatContext = useQuery({
    queryKey: ["tasks", "chat-context", chatPlace, [...assignees].sort()],
    queryFn: () =>
      taskChatApi.context(selectedQueue?.queue_id, creationScope, assignees.map(Number), true),
    enabled: !backlog && (queueReady || !!fallback),
  });
  const availableChat = chatContext.data?.available ? chatContext.data : undefined;
  // Queue availability is authoritative; block work may begin without a season.
  const creationNotice = queue ? queueCreationNotice(queue) : null;
  const previousSeason = useRef<string | undefined>(undefined),
    sent = useRef<RequestKey["current"]>(null);
  const context = useQuery({
    queryKey: ["tasks", "create-queue-season", queue?.scope?.kind, queue?.scope?.id],
    enabled: (creationScope?.kind === "subevent" || creationScope?.kind === "event") && !fallback,
    queryFn: async () => {
      if (queue!.scope!.kind === "event") return (await eventsApi.get(queue!.scope!.id)).season_id;
      const subevent = await eventsApi.subevent(queue!.scope!.id);
      return (await eventsApi.get(subevent.event_id)).season_id;
    },
  });
  const profile = useQuery({
    queryKey: ["tasks", "create-self"],
    queryFn: async () => (await authApi.getMe()).data,
  });
  const self: UserRef = {
    user_id: session?.user_id ?? null,
    display_name: profile.data
      ? [profile.data.surname, profile.data.name, profile.data.patronymic]
          .filter(Boolean)
          .join(" ") || "Вы"
      : "Вы",
    avatar_url: profile.data?.photo_url ?? null,
  };
  // The service account is never an assignee or a watcher (owner 2026-11-08): the server refuses it as unknown_user.
  const service = !!session?.service_account,
    selfChoice = service || !session ? [] : [self];
  const candidateContext = queueReady ? queueDetails.data : fallback;
  const assignablePeople = selectedQueue
    ? queueReady && queue?.scope && can(queue, "assign_task_others")
      ? (queue.assignable_users ?? [])
      : null
    : (fallback?.assignable_users ?? null);
  const watcherCandidates = [
    ...selfChoice,
    ...(assignablePeople ?? []).filter(
      (person) => person.user_id !== self.user_id && person.can_watch !== false,
    ),
  ];
  const watcherPeople = watcherCandidates.filter(
    (person) => !assignees.includes(String(person.user_id)),
  );
  const mayBackdate = selectedQueue
    ? queueReady && can(queue, "record_historical_task")
    : !!fallback?.can_record_historical_task;
  const backdating = !backlog && pastDeadline && mayBackdate;
  const [candidateBaseline, setCandidateBaseline] = useState(candidateContext);
  if (candidateContext !== candidateBaseline) {
    setCandidateBaseline(candidateContext);
    const allowed = new Set(
      (assignablePeople ?? selfChoice).map((person) => String(person.user_id)),
    );
    setAssignees((previous) =>
      previous.every((id) => allowed.has(id)) ? previous : previous.filter((id) => allowed.has(id)),
    );
    const allowedWatchers = new Set(watcherCandidates.map((person) => String(person.user_id)));
    setWatchers((previous) =>
      previous.every((id) => allowedWatchers.has(id))
        ? previous
        : previous.filter((id) => allowedWatchers.has(id)),
    );
  }
  const eventScope = creationScope?.kind === "subevent" || creationScope?.kind === "event";
  const optionalSeason = creationScope?.kind === "block",
    openSeasonOnly = creationScope?.kind === "chair";
  const seasonChoices = seasons.filter((item) =>
    optionalSeason
      ? item.state !== "closed"
      : openSeasonOnly
        ? item.state === "open"
        : ["open", "planned"].includes(item.state),
  );
  const defaultSeason =
    seasonChoices.find((item) => item.is_current) ??
    seasonChoices.find((item) => item.state === "open") ??
    (optionalSeason ? undefined : seasonChoices[0]);
  // An explicit "later" selection must survive queue projections and season refetches.
  const chosenSeason =
    optionalSeason && season === ""
      ? ""
      : (seasonChoices.find((item) => item.season_id === season)?.season_id ??
        defaultSeason?.season_id ??
        "");
  const seasonId = eventScope
    ? (fallback?.season_id ?? context.data ?? parentTask?.season_id ?? "")
    : chosenSeason;
  useEffect(() => {
    if (previousSeason.current !== undefined && previousSeason.current !== seasonId)
      setParentId("");
    previousSeason.current = seasonId;
  }, [seasonId]);
  const seasonEnd = seasons.find((item) => item.season_id === seasonId)?.ends_at;
  // A season past its end but not closed yet allows no deadline; min above max would only confuse.
  const [openedAt] = useState(() => Date.now()),
    seasonEnded = !!seasonEnd && seasonLimit(seasonEnd) < openedAt;
  const chooseAssignees = (value: string[]) => {
    setAssignees(value);
    setWatchers((previous) => previous.filter((id) => !value.includes(id)));
  };
  const returnRoute = sourceTask
    ? getTaskRoute(sourceTask)
    : queue
      ? getTaskQueueRoute(queue)
      : fallback
        ? scopeRoute(fallback.scope)
        : getTaskQueuesRoute();
  const returnLabel = sourceTask
    ? (sourceTask.task_key ?? sourceTask.title)
    : (queue?.name ?? fallback?.title ?? "Очереди");
  const assigneesLabel = useId(),
    watchersLabel = useId();
  const external = {
    queueId,
    title,
    body: images.body,
    deadline,
    deadlineAllDay,
    pastDeadline,
    historicalStart,
    startAllDay,
    season,
    assignees,
    watchers,
    parentId,
    files: allFiles,
    planning,
    checklist: checklistPayload(checklist),
    chatChoice,
    selectedLink,
  };
  const [initial] = useState(external);
  return (
    <>
      <BrandedHeader className={s.header}>
        <TrackerHomeLink className={s.brandLabel} />
        <nav aria-label="Путь новой задачи">
          <Link to={returnRoute}>{returnLabel}</Link>
          <span>›</span>
          <span>
            {sourceTask ? "Новая связанная задача" : backlog ? "Новый бэклог" : "Новая задача"}
          </span>
        </nav>
        <div className={s.titleRow}>
          <h1 className={`${w.title} ${s.headerTitle}`}>
            <input
              name="title"
              aria-label="Название задачи"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="Название задачи"
              aria-invalid={attempted && !title.trim()}
              disabled={saving}
            />
          </h1>
          <Link className={`${w.button} ${s.headerCancel}`} to={returnRoute}>
            Отмена
          </Link>
        </div>
      </BrandedHeader>
      <ActionForm
        fields={[]}
        submitLabel={
          sourceTask ? "Создать и связать" : backlog ? "Создать бэклог" : "Создать задачу"
        }
        externalState={external}
        savedExternalState={initial}
        externalBusy={
          uploading || saving || queuePending || (eventScope && !fallback && context.isFetching)
        }
        {...(sourceTask && refreshSource
          ? {
              revision: sourceTask.revision,
              onConflict: refreshSource,
              record: `task:${sourceTask.task_id}`,
            }
          : { onConflict: undefined })}
        disabled={(!queue && !fallback) || (!!selectedQueue && !queueReady) || saving}
        submitDisabled={images.pending.length > 0}
        allowExitSave={false}
        actions={
          <Link className={`${w.button} ${s.bottomCancel}`} to={returnRoute}>
            Отмена
          </Link>
        }
        onSubmit={async (_, expectedRevision) => {
          setAttempted(true);
          if (!queue && !fallback) throw Error("Выберите доступную очередь");
          if (selectedQueue && (!queueReady || queuePending))
            throw Error("Дождитесь проверки доступа к выбранной очереди");
          if (creationNotice) throw Error(creationNotice);
          if (!title.trim()) throw Error("Введите название задачи");
          const deadlineAt = backlog ? null : toTaskDateUtc(deadline, deadlineAllDay, true),
            planned = planningPayload(planning);
          const startAt = backdating ? toTaskDateUtc(historicalStart, startAllDay) : null;
          if (backdating && !startAt) throw Error("Укажите начало работы");
          if (backdating && (!deadlineAt || Date.parse(deadlineAt) >= Date.now()))
            throw Error("Укажите прошедший дедлайн");
          if (startAt && deadlineAt && Date.parse(startAt) > Date.parse(deadlineAt))
            throw Error("Начало работы должно быть не позже дедлайна");
          if (checklist.some((item) => !item.text.trim()))
            throw Error("Заполните каждый пункт чеклиста");
          const selectedSeason = seasons.find((item) => item.season_id === seasonId);
          if (openSeasonOnly && selectedSeason?.state !== "open")
            throw Error("Для работы председателя нужен открытый сезон");
          if (
            optionalSeason
              ? seasonId && (!selectedSeason || selectedSeason.state === "closed")
              : !selectedSeason || !["open", "planned"].includes(selectedSeason.state)
          )
            throw Error(
              optionalSeason
                ? "Выберите незакрытый сезон или укажите его позже"
                : "Выберите открытый или запланированный сезон",
            );
          if (!session) throw Error("Войдите в аккаунт");
          if (
            chatEnabled &&
            (chatContext.isFetching || chatContext.error || !availableChat?.binding)
          )
            throw Error(
              "Проверьте доступность чата или выключите рассылку, чтобы создать задачу без сообщения.",
            );
          if (chatEnabled && chatChoice.bindingRevision !== availableChat?.binding?.revision)
            throw Error(
              "Привязка чата изменилась. Выключите и снова включите рассылку после проверки нового чата.",
            );
          const chatView = chatEnabled ? availableChat : undefined;
          const audience = chatView?.audience;
          if (chatEnabled && chatChoice.audienceRequired && !audience)
            throw Error("Список участников недоступен. Проверьте чат или выключите рассылку.");
          const selection = chatEnabled ? chatChoice.audience : undefined;
          const issue = chatView && audienceProblem(chatView, selection);
          if (issue) throw Error(issue);
          const audienceRequest =
            audience && chatView
              ? {
                  mode: selection?.mode ?? chatView.recipient_mode,
                  token: audience.token,
                  ...(selection?.vk_ids ? { vk_ids: selection.vk_ids } : {}),
                }
              : undefined;
          const announcement = chatEnabled
            ? {
                enabled: true,
                binding_revision: chatChoice.bindingRevision,
                audience: audienceRequest,
              }
            : undefined;
          const link =
            sourceTask && expectedRevision !== undefined
              ? {
                  source_task_id: sourceTask.task_id,
                  expected_revision: expectedRevision,
                  kind: selectedLink,
                }
              : undefined;
          if (sourceTask && !link) throw Error("Обновите данные исходной задачи");
          setSaving(true);
          try {
            setDeadlineError("");
            const payload = {
              ...(queue ? { queue_id: queue.queue_id } : { scope: fallback!.scope }),
              season_id: seasonId || null,
              title: title.trim(),
              description: richText(images.body),
              deadline_at: deadlineAt,
              ...(deadlineAt && deadlineAllDay ? { deadline_all_day: true } : {}),
              ...(startAt
                ? { historical_entry: true, starts_at: startAt, starts_all_day: startAllDay }
                : {}),
              ...planned,
              checklist: checklistPayload(checklist),
              ...(backlog
                ? { assignees: [] }
                : {
                    criteria: emptyCriteria(),
                    assignees: assignees.map((user) => ({ user_id: Number(user), hours: 0 })),
                  }),
              watcher_user_ids: watchers.map(Number),
              parent_task_id: parentId || null,
              file_ids: allFiles.map((file) => file.file_id),
              ...(announcement ? { chat_announcement: announcement } : {}),
              ...(link ? { initial_link: link } : {}),
            };
            // A repeat after a lost answer returns the same task instead of a second one (GL-07).
            const keyPayload = {
              ...payload,
              ...(announcement && audienceRequest
                ? {
                    chat_announcement: {
                      ...announcement,
                      audience: { ...audienceRequest, token: undefined },
                    },
                  }
                : {}),
              ...(link
                ? { initial_link: { source_task_id: link.source_task_id, kind: link.kind } }
                : {}),
            };
            const created = await perform(() =>
              tasksApi.create({ ...payload, idempotency_key: requestKey(sent, keyPayload) }),
            );
            sent.current = null;
            // «Назад» from the new task skips the spent form (GL-32).
            navigate(getTaskRoute(created), { replace: true });
          } catch (failure) {
            // The server owns the range; its answer is shown at the deadline itself.
            const failureCode = normalizeApiError(failure).code;
            if (["chat_audience_changed", "chat_audience_unavailable"].includes(failureCode))
              void chatContext.refetch();
            if (!["deadline_out_of_range", "season_ended"].includes(failureCode)) throw failure;
            setDeadlineError(userMessage(failure));
            throw Error("Исправьте дедлайн задачи");
          } finally {
            setSaving(false);
          }
        }}
      >
        {(footer) => (
          <div className={s.workspace}>
            <section className={s.main} aria-label="Описание новой задачи">
              {sourceTask && (
                <div className={s.relationContext}>
                  <span>
                    {"Связь с "}
                    <Link to={getTaskRoute(sourceTask)}>
                      {sourceTask.task_key ?? sourceTask.title}
                      {sourceTask.task_key ? ` · ${sourceTask.title}` : ""}
                    </Link>
                  </span>
                </div>
              )}
              <div className={w.stack}>
                <MarkdownEditor
                  value={images.body}
                  onChange={setBody}
                  name="description"
                  label="Описание задачи"
                  rows={16}
                  context="task"
                  autoLists="ordered"
                  disabled={saving}
                  draft={false}
                  onImageFiles={(input, insert) =>
                    images.add(input, 100 - allFiles.length - images.pending.length, insert)
                  }
                  renderPreview={() => (
                    <TaskMarkdownWithImages
                      body={images.body}
                      files={allFiles}
                      pending={images.pending}
                    />
                  )}
                />
                <TaskInlineImageStatus
                  images={images}
                  onRemove={(id) => {
                    const removed = images.remove(id);
                    setBody((current) => removeInlineImages(current, removed));
                  }}
                />
              </div>
              <section className={s.files}>
                <h2>{backlog ? "Список задач" : "Чеклист"}</h2>
                <ChecklistDraftFields items={checklist} onChange={setChecklist} disabled={saving} />
              </section>
              <section className={s.files}>
                <h2>Вложения</h2>
                <fieldset className={s.pickerFields} disabled={saving}>
                  <AttachmentPicker
                    owner_kind="task"
                    purpose="attachment"
                    files={files}
                    onChange={setFiles}
                    onBusyChange={setUploading}
                  />
                </fieldset>
              </section>
            </section>
            <aside className={s.parameters} aria-label="Параметры новой задачи">
              <h2>Параметры</h2>
              {sourceTask && (
                <label className={`${w.field} ${s.field}`}>
                  Тип связи
                  <select
                    name="initial_link_kind"
                    value={selectedLink}
                    onChange={(event) => setLinkKind(event.target.value as TaskLinkKind)}
                  >
                    {linkKinds.map((kind) => (
                      <option key={kind} value={kind}>
                        {linkKindNames[kind]}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <TaskPlanningFields
                value={planning}
                disabled={saving}
                creating
                onChange={(value) => {
                  setPlanning(value);
                  if (value.task_type === "backlog") {
                    setAssignees([]);
                    setDeadline("");
                    setDeadlineAllDay(false);
                    setDeadlineError("");
                    setPastDeadline(false);
                    setChatChoice(null);
                  }
                }}
              />
              {queue ? (
                <>
                  <label className={`${w.field} ${s.field}`}>
                    Очередь
                    <select
                      name="queue"
                      value={queue?.queue_id ?? queueId}
                      disabled={saving}
                      aria-describedby={creationNotice ? "task-queue-notice" : undefined}
                      onChange={(event) => {
                        setQueueId(event.target.value);
                        setAssignees([]);
                        setWatchers((previous) =>
                          previous.filter((id) => id === String(self.user_id)),
                        );
                        setChatChoice(null);
                      }}
                    >
                      {queues.map((item) => (
                        <option key={item.queue_id} value={item.queue_id}>
                          {queueOptionLabel(item)}
                        </option>
                      ))}
                    </select>
                  </label>
                  {creationNotice && (
                    <p id="task-queue-notice" role="status" className={w.warning}>
                      {creationNotice}
                    </p>
                  )}
                </>
              ) : (
                <div className={s.field}>
                  <span>Очередь</span>
                  <strong>Очередь команды по умолчанию</strong>
                  <small className={w.muted}>Задача появится в очереди этой команды.</small>
                </div>
              )}
              {eventScope ? (
                <div className={s.field}>
                  <span>Сезон</span>
                  <span className={s.fixedValue}>
                    <Glyph name="calendar_month" />
                    {!fallback && context.isLoading
                      ? "Загрузка…"
                      : (seasons.find((item) => item.season_id === seasonId)?.title ??
                        "Не определён")}
                  </span>
                  <small className={w.muted}>Определяется мероприятием.</small>
                  {context.error && (
                    <QueryState loading={false} error={context.error}>
                      {null}
                    </QueryState>
                  )}
                </div>
              ) : (
                <label className={`${w.field} ${s.field}`}>
                  Сезон
                  <select
                    name="season"
                    value={chosenSeason}
                    onChange={(event) => setSeason(event.target.value)}
                    disabled={saving}
                    required={!optionalSeason}
                  >
                    {optionalSeason && <option value="">Укажу позже</option>}
                    {seasonChoices.map((item) => (
                      <option key={item.season_id} value={item.season_id}>
                        {item.title}
                      </option>
                    ))}
                  </select>
                  {optionalSeason && !seasonId && !backlog && (
                    <small className={w.muted}>Сезон потребуется перед закрытием задачи.</small>
                  )}
                </label>
              )}
              {!backlog && (
                <>
                  <div className={s.field}>
                    {mayBackdate && (
                      <label className={w.checkField}>
                        <input
                          type="checkbox"
                          checked={backdating}
                          onChange={(event) => setPastDeadline(event.target.checked)}
                          disabled={saving}
                        />
                        Указать прошедший дедлайн
                      </label>
                    )}
                    {backdating && (
                      <TaskDateField
                        name="starts_at"
                        label="Начало работы, МСК"
                        value={historicalStart}
                        allDay={startAllDay}
                        min={seasons.find((item) => item.season_id === seasonId)?.starts_at}
                        max={toTaskDateUtc(deadline, deadlineAllDay, true) ?? seasonEnd}
                        required
                        disabled={saving}
                        onChange={(value, allDay) => {
                          setHistoricalStart(value);
                          setStartAllDay(allDay);
                        }}
                      />
                    )}
                    <TaskDateField
                      name="deadline"
                      label="Дедлайн, МСК"
                      value={deadline}
                      allDay={deadlineAllDay}
                      min={backdating || seasonEnded ? undefined : new Date().toISOString()}
                      max={seasonEnd}
                      end
                      disabled={saving}
                      required={backdating}
                      error={deadlineError}
                      hint={
                        !backdating && seasonEnded
                          ? `Сезон закончился ${displayDate(seasonEnd)}, МСК: дедлайн в нём поставить нельзя.`
                          : undefined
                      }
                      onChange={(value, allDay) => {
                        setDeadline(value);
                        setDeadlineAllDay(allDay);
                        setDeadlineError("");
                      }}
                    />
                  </div>
                  <section className={s.people}>
                    <h3 id={assigneesLabel}>Исполнители</h3>
                    <QueryState
                      loading={queuePending}
                      error={queueDetails.error}
                      retry={() => void queueDetails.refetch()}
                    >
                      {selectedQueue && !queueReady ? (
                        <Empty>Создание задачи в этой очереди недоступно.</Empty>
                      ) : assignablePeople !== null ? (
                        <PeopleChoices
                          people={assignablePeople}
                          value={assignees}
                          onChange={chooseAssignees}
                          name="users"
                          labelledBy={assigneesLabel}
                          disabled={saving}
                        />
                      ) : (
                        <SelfChoice
                          service={service}
                          self={self}
                          value={assignees}
                          onChange={chooseAssignees}
                          labelledBy={assigneesLabel}
                          disabled={saving}
                        />
                      )}
                    </QueryState>
                  </section>
                  <TaskChatToggle
                    context={chatContext.error ? undefined : chatContext.data}
                    loading={chatContext.isFetching || chatContext.isPending}
                    error={!!chatContext.error}
                    retry={() => void chatContext.refetch()}
                    enabled={chatEnabled}
                    onChange={(value) =>
                      setChatChoice(
                        value && availableChat?.binding
                          ? {
                              place: chatPlace,
                              bindingRevision: availableChat.binding.revision,
                              audienceRequired: !!availableChat.audience,
                            }
                          : null,
                      )
                    }
                    selection={chatChoice?.audience}
                    audienceRequired={chatChoice?.audienceRequired}
                    onSelect={(audience) =>
                      setChatChoice((current) => (current ? { ...current, audience } : null))
                    }
                    title={title}
                    teamTitle={queue?.scope_title ?? queue?.name ?? fallback?.title ?? "Команда"}
                    deadline={deadline}
                    assignees={(assignablePeople ?? selfChoice).filter((person) =>
                      assignees.includes(String(person.user_id)),
                    )}
                    disabled={saving}
                  />
                </>
              )}
              <section className={s.people}>
                <h3 id={watchersLabel}>Наблюдатели</h3>
                <QueryState
                  loading={queuePending}
                  error={queueDetails.error}
                  retry={() => void queueDetails.refetch()}
                >
                  {selectedQueue && !queueReady ? null : assignablePeople !== null ? (
                    <PeopleChoices
                      people={watcherPeople}
                      value={watchers}
                      onChange={setWatchers}
                      name="watchers"
                      labelledBy={watchersLabel}
                      disabled={saving}
                    />
                  ) : service ? (
                    <small className={w.muted}>Сервисный аккаунт не может быть наблюдателем.</small>
                  ) : watcherPeople.length > 0 ? (
                    <label className={w.checkField}>
                      <input
                        type="checkbox"
                        checked={watchers.includes(String(self.user_id))}
                        onChange={(event) =>
                          setWatchers(event.target.checked ? [String(self.user_id)] : [])
                        }
                        disabled={saving}
                      />
                      Следить за задачей
                    </label>
                  ) : (
                    <small className={w.muted}>Нет доступных наблюдателей.</small>
                  )}
                </QueryState>
              </section>
              <TrackerParentSelector
                value={parentId}
                onChange={setParentId}
                seasonId={seasonId || null}
                disabled={(!seasonId && !optionalSeason) || saving}
              />
            </aside>
            <div className={s.submit}>{footer}</div>
          </div>
        )}
      </ActionForm>
    </>
  );
}
/** Where a person may pick only themselves; the service account is no one to pick. */
function SelfChoice({
  service,
  self,
  value,
  onChange,
  labelledBy,
  disabled,
}: {
  service: boolean;
  self: UserRef;
  value: string[];
  onChange: (value: string[]) => void;
  labelledBy: string;
  disabled: boolean;
}) {
  return service ? (
    <small className={w.muted}>Сервисный аккаунт не может быть исполнителем.</small>
  ) : (
    <PeopleChoices
      people={[self]}
      value={value}
      onChange={onChange}
      name="users"
      labelledBy={labelledBy}
      disabled={disabled}
    />
  );
}
/** The section heading names the picker; it carries no second visible label. */
function PeopleChoices({
  people,
  value,
  onChange,
  name,
  labelledBy,
  disabled,
}: {
  people: UserRef[];
  value: string[];
  onChange: (value: string[]) => void;
  name: string;
  labelledBy: string;
  disabled: boolean;
}) {
  return (
    <div className={s.peopleChoices}>
      <EntityPicker
        multiple
        name={name}
        labelledBy={labelledBy}
        value={value}
        onChange={onChange}
        options={people.map((person) => ({
          value: String(person.user_id),
          label: person.display_name,
          user: person,
        }))}
        disabled={disabled}
        placeholder="Введите имя"
        emptyMessage="Нет доступных участников"
      />
    </div>
  );
}
