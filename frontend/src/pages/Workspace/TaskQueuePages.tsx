import { isReservedQueue } from "../../utils/feedbackQueues";
import { TrackerHomeLink } from "../../components/Workspace/TrackerHomeLink";
import { BrandedHeader } from "../../components/Workspace/BrandedHeader";
import { useEffect, useState, type MouseEvent, type KeyboardEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation, useParams, useNavigate, useSearchParams } from "react-router-dom";
import type { EntityOption } from "../../components/Workspace/EntityPicker";
import { UserChip } from "../../components/Workspace/UserChip";
import { TeamChip } from "../../components/Workspace/TeamChip";
import { UnsavedChangesScope } from "../../components/Workspace/UnsavedChanges";
import { directoryApi } from "../../utils/api/directory.api";
import { TrackerTaskDialog } from "./TrackerTaskDialog";
import { ActionForm } from "../../components/Workspace/ActionForm";
import { useScopeMembers } from "../../components/Workspace/ScopeMembers";
import { text, number } from "../../components/Workspace/formValues";
import { Empty, QueryState, RouteLink } from "../../components/Workspace/WorkspaceUI";
import { taskQueuesApi } from "../../utils/api/taskQueues.api";
import type {
  ScopeRef,
  TaskQueue,
  TaskQueueAccessRequest,
  TaskQueueCatalog,
  TaskQueueSeason,
  UserRef,
} from "../../utils/api/contract";
import { normalizeApiError } from "../../utils/api/request";
import { useWorkspaceActions } from "../../utils/hooks/useWorkspace";
import { can } from "../../utils/session";
import {
  getSeasonRoute,
  getTaskQueueRoute,
  getTaskQueuesRoute,
  isTaskQueueKey,
} from "../../utils/routes";
import { displayDate } from "../../utils/dates";
import { TrackerListPage } from "./TrackerList";
import { trackerTaskRead } from "./trackerTaskRead";
import { prefetchRead } from "../../utils/routePrefetch";
import w from "../../components/Workspace/Workspace.module.css";
import s from "./TaskQueuePages.module.css";

export function TaskQueuesPage() {
  const catalog = useQuery({
    queryKey: ["tasks", "queues", "catalog"],
    queryFn: taskQueuesApi.catalog,
  });
  const [search, setSearch] = useState(""),
    [params, setParams] = useSearchParams();
  // Own queues come first: locked ones are one explicit choice away and the choice lives in the URL.
  const access = ["all", "locked"].includes(params.get("access") ?? "")
    ? params.get("access")!
    : "granted";
  const setAccess = (value: string) => {
    const next = new URLSearchParams(params);
    if (value === "granted") next.delete("access");
    else next.set("access", value);
    setParams(next, { replace: true });
  };
  const [creating, setCreating] = useState(false);
  const navigate = useNavigate();
  const open = (event: MouseEvent<HTMLTableRowElement>, queue: TaskQueue) => {
    if (
      event.target instanceof Element &&
      event.target.closest("a,button,input,select,[data-row-action]")
    )
      return;
    if (window.getSelection()?.toString()) return;
    const path = getTaskQueueRoute(queue);
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.button === 1)
      window.open(path, "_blank", "noopener,noreferrer");
    else if (event.button === 0) navigate(path);
  };
  // A locked queue that cannot be requested (KKR control, support) has no page to open.
  const closed = (queue: TaskQueue) => queue.access === "locked" && !queue.can_request_access;
  const keyboard = (event: KeyboardEvent<HTMLTableRowElement>, queue: TaskQueue) => {
    if (event.target === event.currentTarget && ["Enter", " "].includes(event.key)) {
      event.preventDefault();
      navigate(getTaskQueueRoute(queue));
    }
  };
  const items = (catalog.data?.items ?? []).filter(
    (queue) =>
      (access === "all" || queue.access === access) &&
      `${queue.name} ${queue.key}`.toLocaleLowerCase().includes(search.toLocaleLowerCase().trim()),
  );
  return (
    <section className={s.page}>
      <BrandedHeader className={s.header}>
        <div>
          <TrackerHomeLink />
          <h1 className={w.title}>Очереди</h1>
          <p className={w.description}>Общие и закрытые очереди задач.</p>
        </div>
        <div className={s.headerActions}>
          <RouteLink to="/tasks">Все задачи</RouteLink>
          {catalog.data?.can_create_queue && (
            <button className={`${w.button} ${w.primary}`} onClick={() => setCreating(true)}>
              Создать очередь
            </button>
          )}
        </div>
      </BrandedHeader>
      <div className={s.filters}>
        <label className={w.field}>
          Поиск очередей
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Название или ключ"
          />
        </label>
        <label className={w.field}>
          Доступ
          <select value={access} onChange={(e) => setAccess(e.target.value)}>
            <option value="granted">Доступные мне</option>
            <option value="all">Все очереди</option>
            <option value="locked">Закрытые для меня</option>
          </select>
        </label>
      </div>
      <QueryState
        loading={catalog.isLoading}
        error={catalog.error}
        keepDataOnError={!!catalog.data}
        retry={() => void catalog.refetch()}
      >
        <div className={s.tableWrap}>
          <table className={s.table} aria-label="Список очередей">
            <thead>
              <tr>
                <th scope="col">Имя очереди</th>
                <th scope="col">Ключ очереди</th>
                <th scope="col">Команда и сезон</th>
                <th scope="col">Владелец очереди</th>
              </tr>
            </thead>
            <tbody>
              {items.map((queue) => (
                <tr
                  key={queue.queue_id}
                  {...(closed(queue)
                    ? {}
                    : {
                        tabIndex: 0,
                        onClick: (event: MouseEvent<HTMLTableRowElement>) => open(event, queue),
                        onAuxClick: (event: MouseEvent<HTMLTableRowElement>) => open(event, queue),
                        onKeyDown: (event: KeyboardEvent<HTMLTableRowElement>) =>
                          keyboard(event, queue),
                        "aria-label": `Открыть очередь ${queue.name}`,
                      })}
                >
                  <td>
                    {closed(queue) ? (
                      <span className={s.queueName}>{queue.name}</span>
                    ) : (
                      <Link to={getTaskQueueRoute(queue)} className={s.queueName}>
                        {queue.name}
                      </Link>
                    )}
                    {queue.access === "locked" && (
                      <span className={s.tableBadge}>
                        <LockIcon />
                        Нет доступа
                      </span>
                    )}
                    {queue.access === "granted" && queue.is_private && (
                      <span className={s.tableBadge}>Закрытая очередь</span>
                    )}
                  </td>
                  <td className={s.key}>{queue.key}</td>
                  <td data-label="Команда и сезон">
                    {queue.access === "granted" ? (
                      <QueuePlace queue={queue} />
                    ) : (
                      <span className={w.muted}>Скрыта</span>
                    )}
                  </td>
                  <td data-label="Владелец очереди">
                    {queue.access === "granted" && queue.owner ? (
                      <span>
                        <UserChip user={queue.owner} />
                        {queue.owner_unavailable && (
                          <small className={w.muted}> · Ожидает передачи</small>
                        )}
                      </span>
                    ) : (
                      <span className={w.muted}>
                        {queue.access === "locked" ? "Скрыт" : "Не назначен"}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!items.length && (
          <Empty>
            {access === "granted" && !search.trim()
              ? "Доступных вам очередей пока нет. Выберите «Все очереди», чтобы запросить доступ."
              : "Очереди не найдены."}
          </Empty>
        )}
        {creating && catalog.data && (
          <UnsavedChangesScope>
            <TrackerTaskDialog title="Создать очередь" onClose={() => setCreating(false)}>
              <QueueCreateForm catalog={catalog.data} />
            </TrackerTaskDialog>
          </UnsavedChangesScope>
        )}
      </QueryState>
    </section>
  );
}
export function TaskQueuePage() {
  const { id = "" } = useParams(),
    [params] = useSearchParams(),
    client = useQueryClient();
  const location = useLocation(),
    navigate = useNavigate();
  const query = useQuery({
    queryKey: ["tasks", "queues", id],
    queryFn: () => taskQueuesApi.get(id),
    enabled: !!id,
  });
  // The queue's tasks need only the address: while the queue has not answered, their read
  // starts beside it under the list's key, and the list joins it (PF-14). The server refuses
  // that read with the queue's own 404/403 (the same body), so a queue the reader may not
  // open still shows only the queue's answer.
  const waiting = !!id && query.data === undefined && !query.error,
    address = params.toString();
  useEffect(() => {
    if (!waiting) return;
    const read = trackerTaskRead(new URLSearchParams(address), id),
      part = read.view === "list" ? read.list : read.planning;
    prefetchRead(client, part.queryKey, part.queryFn);
  }, [client, id, address, waiting]);
  const key = query.data?.key;
  useEffect(() => {
    if (query.error || !key || !isTaskQueueKey(key)) return;
    const pathname = getTaskQueueRoute(key);
    if (pathname !== location.pathname) {
      navigate(
        { pathname, search: location.search, hash: location.hash },
        { replace: true, state: location.state },
      );
    }
  }, [key, location, navigate, query.error]);
  const error = query.error ? normalizeApiError(query.error) : null;
  if (error?.status === 403 && error.code === "queue_access_required")
    return <QueueAccessScreen error={error} refresh={() => query.refetch()} />;
  if (error?.status === 404)
    return (
      <section className={s.page}>
        <TrackerHomeLink />
        <Empty>Очередь не найдена.</Empty>
        <div>
          <RouteLink to={getTaskQueuesRoute()}>К очередям</RouteLink>
        </div>
      </section>
    );
  return (
    <QueryState
      loading={query.isLoading}
      error={query.error}
      keepDataOnError={!!query.data}
      retry={() => void query.refetch()}
    >
      {query.data?.access === "granted" && (
        <>
          {query.data.key === "WEBSUPPORT" && (
            <RouteLink to="/support">Обращения и настройки поддержки</RouteLink>
          )}
          <TrackerListPage
            key={query.data.queue_id}
            queue={query.data}
            queueAddress={id}
            header={<QueueHeader queue={query.data} />}
          />
        </>
      )}
    </QueryState>
  );
}
/** The queue's team and, for an event or subevent queue, its season (owner 2026-11-08, В8). */
function QueuePlace({ queue }: { queue: TaskQueue }) {
  const team =
    queue.scope && queue.scope_title ? (
      <TeamChip scope={queue.scope} title={queue.scope_title} />
    ) : queue.scope ? (
      queue.scope_title === null && <span className={w.muted}>Команда недоступна</span>
    ) : (
      <span className={w.muted}>Без команды</span>
    );
  return (
    <span className={s.place}>
      {team}
      {queue.season && <SeasonPill season={queue.season} />}
    </span>
  );
}
const seasonStates: Record<TaskQueueSeason["state"], string> = {
  planned: "запланирован",
  open: "открыт",
  summarizing: "подводит итоги",
  closed: "закрыт",
};
/** The season with its state, coloured as on the seasons page, linking to the season (owner 2026-11-08, В8, variant В). */
function SeasonPill({ season }: { season: TaskQueueSeason }) {
  const state = seasonStates[season.state];
  return (
    <Link
      className={s.seasonPill}
      data-state={season.state}
      to={getSeasonRoute(season.season_id)}
      title={`Сезон «${season.title}» ${state}`}
    >
      <span className={s.seasonText}>
        {season.title}{" "}
        <span className={s.seasonState}>
          <span className={s.seasonSeparator}>· </span>
          {state}
        </span>
      </span>
    </Link>
  );
}
function LockIcon() {
  return (
    <svg
      aria-hidden="true"
      width="19"
      height="19"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
    >
      <rect x="5" y="10" width="14" height="11" rx="2" />
      <path d="M8 10V6a4 4 0 0 1 8 0v4" />
      <path d="M12 14v3" />
    </svg>
  );
}
/** The team and the season stand beside the title (owner 2026-11-08, В8, variant В); a queue that takes no task
 *  now says so at its disabled «Создать задачу» in the list's toolbar. */
function QueueHeader({ queue }: { queue: TaskQueue }) {
  const team =
    queue.scope && queue.scope_title !== undefined ? (
      queue.scope_title ? (
        <TeamChip scope={queue.scope} title={queue.scope_title} />
      ) : (
        <span className={s.teamMissing}>Команда недоступна</span>
      )
    ) : null;
  return (
    <>
      <BrandedHeader className={s.header}>
        <div>
          <TrackerHomeLink />
          <nav className={s.breadcrumbs} aria-label="Навигация очереди">
            <Link to={getTaskQueuesRoute()}>Очереди</Link>
            <span aria-hidden="true">›</span>
            <span>{queue.name}</span>
          </nav>
          <div className={s.titleRow}>
            <h1 className={w.title}>{queue.name}</h1>
            {(team || queue.season) && (
              <span className={s.titleChips}>
                {team}
                {queue.season && <SeasonPill season={queue.season} />}
              </span>
            )}
          </div>
          <p>
            <span className={s.key}>{queue.key}</span> ·{" "}
            {queue.is_private
              ? "Закрытая очередь"
              : queue.scope
                ? "Для участников команды"
                : "Для всех активных пользователей"}
          </p>
          {queue.owner && (
            <div className={s.facts}>
              <Owner user={queue.owner} />
            </div>
          )}
        </div>
        <RouteLink to="/tasks">Все задачи</RouteLink>
      </BrandedHeader>
      {queue.deleted_at && (
        <p role="status" className={w.warning}>
          Очередь удалена {displayDate(queue.deleted_at)}. Здесь сохранены её задачи и история.
          Новые задачи и запросы доступа не принимаются; владелец по-прежнему может отозвать
          выданный доступ.
        </p>
      )}
      {queue.owner_unavailable && (
        <p role="status" className={w.warning}>
          Владелец очереди недоступен. Передача владения ожидает доступного руководителя.
        </p>
      )}
      {(can(queue, "manage_queue") ||
        can(queue, "delete_queue") ||
        can(queue, "view_queue_requests")) && (
        <details className={s.manage}>
          <summary>Настройки очереди и доступ</summary>
          <div className={s.manageBody}>
            {can(queue, "manage_queue") && <QueueEditor queue={queue} />}
            <QueueRequests queue={queue} />
            {can(queue, "delete_queue") && <QueueDelete queue={queue} />}
          </div>
        </details>
      )}
    </>
  );
}
function QueueDelete({ queue }: { queue: TaskQueue }) {
  const { perform, refresh } = useWorkspaceActions();
  const navigate = useNavigate();
  return (
    <section className={s.deletion}>
      <h2>Удаление очереди</h2>
      <p>
        Очередь исчезнет из списка. Задачи, ККР и история сохранятся: задачи останутся в разделе
        «Все задачи» с прежними правами доступа. Из задачи можно открыть удалённую очередь и
        отозвать выданный доступ. Ключ очереди останется занят. Служебные очереди ККР и поддержки
        удалить нельзя.
      </p>
      <ActionForm
        fields={[]}
        revision={queue.revision!}
        record={`task-queue:${queue.queue_id}`}
        onConflict={refresh}
        submitLabel="Удалить очередь"
        variant="danger"
        allowExitSave={false}
        confirm={{
          text: (
            <>
              Удалить очередь «{queue.name}» ({queue.key})? Новые задачи и запросы доступа в ней
              станут недоступны. Ожидающие запросы будут отменены. Существующие задачи и ККР
              сохранятся.
            </>
          ),
          label: "Да, удалить очередь",
        }}
        onSubmit={async (_, revision) => {
          await perform(() => taskQueuesApi.delete(queue.queue_id, revision!));
          navigate(getTaskQueuesRoute(), { replace: true });
        }}
      />
    </section>
  );
}
function Owner({ user }: { user: UserRef }) {
  return (
    <div className={s.owner}>
      <small>Владелец очереди</small>
      <UserChip user={user} />
    </div>
  );
}
/** A Latin capital first, then capitals or digits (owner 2026-11-08, В9); the server checks the same and the reserved keys. */
const QUEUE_KEY = /^[A-Z][A-Z0-9]{0,31}$/;
function QueueCreateForm({ catalog }: { catalog: TaskQueueCatalog }) {
  const { perform } = useWorkspaceActions();
  const navigate = useNavigate();
  const scopes = catalog.create_scopes ?? [];
  return (
    <>
      <p className={w.muted}>Вы станете владельцем очереди своей команды.</p>
      <ActionForm
        fields={[
          { name: "name", label: "Название очереди", required: true },
          {
            name: "key",
            label: "Ключ очереди",
            required: true,
            normalize: (value) => value.toUpperCase(),
            hint: "Латинские заглавные буквы A–Z и цифры, первым символом — буква, не более\u00a032 символов; строчные буквы станут заглавными. Ключ после создания не меняется.",
          },
          {
            name: "scope",
            label: "Команда очереди",
            type: "select",
            entity: "scope",
            required: true,
            value: scopes[0] ? JSON.stringify([scopes[0].kind, scopes[0].id]) : "",
            options: scopes.map((scope) => ({
              value: JSON.stringify([scope.kind, scope.id]),
              label: scope.title,
              scope: { kind: scope.kind, name: scope.title },
            })),
          },
          {
            name: "visibility",
            label: "Доступ к очереди",
            type: "select",
            required: true,
            omitEmptyOption: true,
            value: "public",
            options: [
              { value: "public", label: "Участники команды" },
              { value: "private", label: "По одобрению владельца" },
            ],
          },
        ]}
        submitLabel="Создать очередь"
        resetOnSuccess
        allowExitSave={false}
        onSubmit={async (values) => {
          const key = text(values, "key").trim().toUpperCase();
          if (!QUEUE_KEY.test(key))
            throw Error(
              "Ключ начинается с латинской буквы и содержит только латинские буквы A–Z и цифры, не более\u00a032 символов",
            );
          if (isReservedQueue(key))
            throw Error(`Ключ ${key} зарезервирован для служебной очереди. Выберите другой ключ`);
          const chosen = text(values, "scope");
          const scope = scopes.find((item) => JSON.stringify([item.kind, item.id]) === chosen);
          if (!scope) throw Error("Выберите команду, которой вы руководите");
          const result = await perform(() =>
            taskQueuesApi.create({
              name: text(values, "name").trim(),
              key,
              scope,
              is_private: text(values, "visibility") === "private",
            }),
          );
          navigate(getTaskQueueRoute(result));
        }}
      />
    </>
  );
}
function QueueEditor({ queue }: { queue: TaskQueue }) {
  return queue.scope && ["block", "subevent"].includes(queue.scope.kind) ? (
    <ScopedQueueEditor queue={queue} scope={queue.scope} />
  ) : (
    <IndependentQueueEditor queue={queue} />
  );
}
function ScopedQueueEditor({ queue, scope }: { queue: TaskQueue; scope: ScopeRef }) {
  const members = useScopeMembers(scope);
  return (
    <QueryState loading={members.loading} error={members.error}>
      <QueueEditForm queue={queue} people={members.options} />
    </QueryState>
  );
}
function IndependentQueueEditor({ queue }: { queue: TaskQueue }) {
  const people = useQuery({ queryKey: ["contacts"], queryFn: directoryApi.contacts });
  return (
    <QueryState loading={people.isLoading} error={people.error}>
      <QueueEditForm
        queue={queue}
        people={
          people.data?.map((person) => ({
            value: String(person.user_id),
            label: [person.surname, person.name, person.patronymic].filter(Boolean).join(" "),
            user: {
              user_id: person.user_id,
              display_name: [person.surname, person.name, person.patronymic]
                .filter(Boolean)
                .join(" "),
              avatar_url: person.photo_url ?? null,
            },
          })) ?? []
        }
      />
    </QueryState>
  );
}
function QueueEditForm({ queue, people }: { queue: TaskQueue; people: EntityOption[] }) {
  const { perform, refresh } = useWorkspaceActions();
  const options = [...people];
  if (
    queue.owner?.user_id !== null &&
    queue.owner?.user_id !== undefined &&
    !options.some((p) => p.value === String(queue.owner!.user_id))
  )
    options.unshift({
      value: String(queue.owner.user_id),
      label: queue.owner.display_name,
      user: queue.owner,
    });
  return (
    <ActionForm
      title="Параметры очереди"
      fields={[
        { name: "name", label: "Название очереди", value: queue.name, required: true },
        {
          name: "owner",
          label: "Владелец очереди",
          type: "select",
          entity: "person",
          value: String(queue.owner?.user_id ?? ""),
          required: true,
          options,
        },
        {
          name: "visibility",
          label: "Доступ к очереди",
          type: "select",
          required: true,
          omitEmptyOption: true,
          value: queue.is_private ? "private" : "scope",
          options: [
            {
              value: "scope",
              label: queue.scope ? "Участники команды" : "Все активные пользователи",
            },
            { value: "private", label: "По одобрению владельца" },
          ],
        },
      ]}
      revision={queue.revision!}
      record={`task-queue:${queue.queue_id}`}
      onConflict={refresh}
      submitLabel="Сохранить очередь"
      onSubmit={async (values, expectedRevision) => {
        const saved = await perform(() =>
          taskQueuesApi.update(queue.queue_id, {
            expected_revision: expectedRevision!,
            name: text(values, "name").trim(),
            owner_user_id: number(values, "owner"),
            is_private: text(values, "visibility") === "private",
          }),
        );
        return { revision: saved.revision! };
      }}
    />
  );
}
function QueueRequests({ queue }: { queue: TaskQueue }) {
  const query = useQuery({
    queryKey: ["tasks", "queues", queue.queue_id, "access-requests"],
    queryFn: () => taskQueuesApi.requests(queue.queue_id),
    enabled: can(queue, "view_queue_requests"),
  });
  if (!can(queue, "view_queue_requests")) return null;
  return (
    <section className={s.requests}>
      <h2>Запросы доступа</h2>
      <QueryState loading={query.isLoading} error={query.error} keepDataOnError={!!query.data}>
        {query.data?.items.map((item) => (
          <QueueRequest key={item.request_id} queue={queue} item={item} />
        ))}
        {!query.data?.items.length && <Empty>Запросов пока нет.</Empty>}
      </QueryState>
    </section>
  );
}
function QueueRequest({ queue, item }: { queue: TaskQueue; item: TaskQueueAccessRequest }) {
  const { perform, refresh } = useWorkspaceActions();
  const states: Record<string, string> = {
    pending: "Ожидает решения",
    approved: "Доступ одобрен",
    rejected: "Отклонён",
    revoked: "Доступ отозван",
    cancelled: "Запрос отменён",
  };
  return (
    <article className={s.request}>
      <div>
        <UserChip user={item.user} />
        <span>
          {item.status === "approved" && item.access_granted === false
            ? "Доступ отозван"
            : states[item.status]}
        </span>
        <time dateTime={item.created_at}>{displayDate(item.created_at)}</time>
        {item.message && <p>{item.message}</p>}
      </div>
      <div className={s.requestActions}>
        {can(item, "approve_queue_access") && (
          <ActionForm
            fields={[]}
            revision={item.revision}
            onConflict={refresh}
            submitLabel="Одобрить доступ"
            allowExitSave={false}
            onSubmit={async (_, revision) => {
              const saved = await perform(() =>
                taskQueuesApi.decide(queue.queue_id, item.request_id, "approve", revision!),
              );
              return saved;
            }}
          />
        )}
        {can(item, "reject_queue_access") && (
          <ActionForm
            fields={[]}
            revision={item.revision}
            onConflict={refresh}
            submitLabel="Отклонить запрос"
            variant="quiet"
            allowExitSave={false}
            onSubmit={async (_, revision) => {
              const saved = await perform(() =>
                taskQueuesApi.decide(queue.queue_id, item.request_id, "reject", revision!),
              );
              return saved;
            }}
          />
        )}
        {item.user.user_id !== null && can(item, "revoke_queue_access") && (
          <ActionForm
            fields={[]}
            revision={item.revision}
            onConflict={refresh}
            submitLabel="Отозвать доступ"
            variant="danger"
            allowExitSave={false}
            onSubmit={async (_, revision) => {
              const saved = await perform(() =>
                taskQueuesApi.revoke(queue.queue_id, item.user.user_id!, revision!),
              );
              return saved;
            }}
          />
        )}
      </div>
    </article>
  );
}
function QueueAccessScreen({
  error,
  refresh,
}: {
  error: ReturnType<typeof normalizeApiError>;
  refresh: () => unknown;
}) {
  const { perform } = useWorkspaceActions();
  const details = error.fields.queue;
  const queue = details && typeof details === "object" ? (details as Record<string, unknown>) : {};
  const id = typeof queue.queue_id === "string" ? queue.queue_id : null;
  const pending = error.fields.access_request_status === "pending";
  const name = typeof queue.name === "string" ? queue.name : "Очередь недоступна",
    service = isReservedQueue(queue.key);
  return (
    <section className={s.page}>
      <TrackerHomeLink />
      <nav className={s.breadcrumbs} aria-label="Навигация очереди">
        <Link to={getTaskQueuesRoute()}>Очереди</Link>
        <span aria-hidden="true">›</span>
        <span>{name}</span>
      </nav>
      <div className={s.warning}>
        <LockIcon />
        <h1>Нет доступа к очереди</h1>
        <p>
          {name}
          {typeof queue.key === "string" ? ` · ${queue.key}` : ""}
        </p>
        {service ? (
          <p>
            {queue.key === "KKR" ? (
              "Это служебная очередь контроля ККР: доступ к ней выдаётся по должности и не запрашивается."
            ) : (
              <>
                {queue.key === "ACHIEVEMENTS"
                  ? "Это очередь предложений ачивок."
                  : "Это очередь поддержки сайта."}{" "}
                Свои обращения смотрите в разделе <Link to="/support">Мои обращения</Link>.
              </>
            )}
          </p>
        ) : (
          <p>Задачи этой очереди скрыты. Доступ подтверждает её владелец.</p>
        )}
        {service ? null : pending ? (
          <>
            <p role="status">Ваш запрос ожидает решения владельца.</p>
            {id &&
              typeof error.fields.access_request_id === "string" &&
              typeof error.fields.access_request_revision === "number" && (
                <ActionForm
                  fields={[]}
                  submitLabel="Отменить запрос"
                  allowExitSave={false}
                  onSubmit={async () => {
                    await perform(() =>
                      taskQueuesApi.cancelAccess(
                        id,
                        String(error.fields.access_request_id),
                        Number(error.fields.access_request_revision),
                      ),
                    );
                    await refresh();
                  }}
                />
              )}
          </>
        ) : id && error.fields.can_request_access === true ? (
          <ActionForm
            fields={[{ name: "message", label: "Сообщение владельцу", type: "textarea" }]}
            submitLabel="Запросить доступ"
            allowExitSave={false}
            successMessage="Запрос отправлен владельцу очереди"
            onSubmit={async (values) => {
              await perform(() => taskQueuesApi.requestAccess(id, text(values, "message")));
              await refresh();
            }}
          />
        ) : (
          <p>Запрос доступа сейчас недоступен.</p>
        )}
        <button type="button" className={w.button} onClick={() => void refresh()}>
          Проверить доступ
        </button>
      </div>
    </section>
  );
}
