import type { CSSProperties } from "react";
import { Link } from "react-router-dom";
import type { Task, UserRef } from "../../utils/api/contract";
import { getTaskRoute } from "../../utils/routes";
import type { useTrackerRowActions } from "./useTrackerRowActions";
import { displayTaskDate, displayDate, shortDate } from "../../utils/dates";
import { UserChip } from "../../components/Workspace/UserChip";
import { TaskClassificationMenu } from "./TaskClassificationMenu";
import { TaskStatusMenu } from "./TaskStatusMenu";
import { TrackerFavoriteButton } from "./TrackerFavoriteButton";
import type { TrackerLocation } from "./useTrackerLocation";
import w from "../../components/Workspace/Workspace.module.css";
import s from "./TrackerList.module.css";

interface TableProps {
  actions: ReturnType<typeof useTrackerRowActions>;
  tasks: Task[];
  listBusy: boolean;
  showScope: boolean;
  filters: TrackerLocation["read"]["filters"];
  changeSort: TrackerLocation["changeSort"];
}

export function TrackerListTable({
  tasks,
  listBusy,
  showScope,
  filters,
  changeSort,
  actions,
}: TableProps) {
  return (
    <div className={s.tableWrap} aria-busy={listBusy || undefined}>
      <table className={s.table} aria-label="Список задач" {...columnFit(tasks)}>
        <thead>
          <tr>
            <th scope="col" className={s.colKey}>
              Ключ
            </th>
            <th scope="col">Задача</th>
            <th scope="col" className={s.colAssignees}>
              Исполнители
            </th>
            <th scope="col" className={s.colStatus}>
              Статус
            </th>
            <SortHeader
              label="Дедлайн"
              className={s.colDeadline}
              order={filters.sort === "deadline" ? filters.order : undefined}
              onClick={() => changeSort("deadline", true)}
            />
            {showScope && (
              <th scope="col" className={s.colScope}>
                Команда
              </th>
            )}
            <SortHeader
              label="Обновлено"
              className={s.colUpdated}
              order={filters.sort === "updated" ? filters.order : undefined}
              onClick={() => changeSort("updated", true)}
            />
          </tr>
        </thead>
        <tbody>
          {tasks.map((task) => (
            <TaskRow key={task.task_id} task={task} showScope={showScope} actions={actions} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function scopeLabel(task: Task) {
  if (task.scope_title != null) return task.scope_title;
  if (task.scope.kind === "block") return "Блок";
  if (task.scope.kind === "subevent") return "Подмероприятие";
  return "Очередь";
}

function TaskRow({
  task,
  showScope,
  actions,
}: {
  task: Task;
  showScope: boolean;
  actions: TableProps["actions"];
}) {
  const { prefetchTask, open, openKeyboard, onClosed } = actions;
  return (
    <tr
      tabIndex={0}
      aria-label={`Открыть задачу ${task.task_key ?? task.title}`}
      {...prefetchTask(task.task_id)}
      onClick={(event) => open(event, task)}
      onAuxClick={(event) => open(event, task)}
      onKeyDown={(event) => openKeyboard(event, task)}
    >
      <td className={s.key} data-label="Ключ">
        <div className={s.keyRow}>
          <div className={s.classificationControls}>
            <TaskClassificationMenu task={task} field="task_type" iconOnly />
            <TaskClassificationMenu task={task} field="priority" iconOnly />
          </div>
          <span className={s.keyName}>
            <span className={s.keyText}>{task.task_key ?? "Задача"}</span>
            <TrackerFavoriteButton task={task} compact />
          </span>
        </div>
      </td>
      <td className={s.taskTitle}>
        <Link to={getTaskRoute(task)}>{task.title}</Link>
      </td>
      <td className={s.assignees} data-label="Исполнители">
        <Assignees
          people={task.assignees ?? task.assignments.map((assignment) => assignment.assignee)}
        />
      </td>
      <td className={s.status} data-label="Статус">
        <TaskStatusMenu task={task} onClosed={onClosed} />
      </td>
      <td className={s.deadline} data-label="Дедлайн">
        {task.deadline_at ? (
          <>
            <span className={s.cellLabel}>Дедлайн: </span>
            <ListDate value={task.deadline_at} label="Дедлайн" allDay={task.deadline_all_day} />
          </>
        ) : (
          <span>Без дедлайна</span>
        )}
      </td>
      {showScope && (
        <td className={s.scope} data-label="Команда">
          <span title={task.scope_title ?? undefined}>{scopeLabel(task)}</span>
        </td>
      )}
      <td className={s.updated} data-label="Обновлено">
        {task.updated_at ? <ListDate value={task.updated_at} label="Обновлено" /> : "Нет данных"}
      </td>
    </tr>
  );
}

function SortHeader({
  label,
  className,
  order,
  onClick,
}: {
  label: string;
  className: string;
  order?: string;
  onClick: () => void;
}) {
  return (
    <th
      scope="col"
      className={className}
      aria-sort={order === "desc" ? "descending" : order === "asc" ? "ascending" : "none"}
    >
      <button type="button" onClick={onClick}>
        {label}
        <span aria-hidden="true">{order === "desc" ? "↓" : order === "asc" ? "↑" : "↕"}</span>
      </button>
    </th>
  );
}

/** One line per row (D-02): the first person stays visible, the rest are named in one accessible counter beside them;
 *  the task page lists everyone, and a tap on the counter opens it as the rest of the row does. */
function Assignees({ people }: { people: UserRef[] }) {
  const [first] = people,
    rest = people.slice(1),
    names = rest.map((person) => person.display_name).join(", ");
  return (
    <div>
      {first && <UserChip user={first} />}
      {rest.length > 0 && (
        <span className={s.morePeople} title={`Ещё: ${names}`}>
          +{rest.length}
          <span className={w.visuallyHidden}> — ещё исполнители: {names}</span>
        </span>
      )}
    </div>
  );
}

/** At a laptop width the key row and a date with its year stay on one line (owner 2026-11-09): the key column grows with
 *  the longest key on the page, and a date column that shows a year somewhere is as wide as such a date (the CSS). */
function columnFit(tasks: Task[]) {
  const longest = Math.max(0, ...tasks.map((task) => [...(task.task_key ?? "Задача")].length));
  const year = (value?: string | null) => !!value && shortDate(value) === displayDate(value);
  return {
    style: { "--key-chars": longest } as CSSProperties,
    "data-year-deadline": tasks.some((task) => year(task.deadline_at)) || undefined,
    "data-year-updated": tasks.some((task) => year(task.updated_at)) || undefined,
  };
}

/** A list date without the current year (D-02); the tooltip keeps the full date and what it is. */
function ListDate({ value, label, allDay }: { value: string; label: string; allDay?: boolean }) {
  const full = displayTaskDate(value, allDay),
    text = allDay ? full : shortDate(value);
  return (
    <time dateTime={value} title={`${label}: ${full}`} data-full={text === full || undefined}>
      {text}
    </time>
  );
}
