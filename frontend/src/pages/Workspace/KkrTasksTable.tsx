import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Empty } from "../../components/Workspace/WorkspaceUI";
import w from "../../components/Workspace/Workspace.module.css";
import type { ScopedKkrTask } from "../../utils/api/kkr.api";
import { getTaskRoute } from "../../utils/routes";
import { amount } from "./kkrDisplay";
import { TaskKkrDialog } from "./TaskKkrDialog";
import s from "./KkrSummary.module.css";

const views = [{ id: "people", label: "По людям" }, { id: "tasks", label: "По задачам" }] as const;

export function KkrTabs({ label, seasonId }: { label: string; seasonId?: string }) {
  const [params] = useSearchParams();
  const view = params.get("view") === "tasks" ? "tasks" : "people";
  return <nav className={s.tabs} aria-label={label}>
    {views.map(item => {
      const next = new URLSearchParams(params);
      next.set("view", item.id);
      if (seasonId) next.set("season_id", seasonId);
      return <Link key={item.id} to={`?${next}`} aria-current={view === item.id ? "page" : undefined}>{item.label}</Link>;
    })}
  </nav>;
}

export function KkrTasksTable({ tasks }: { tasks: ScopedKkrTask[] }) {
  const [editing, setEditing] = useState<string>();
  if (!tasks.length) return <Empty>За этот сезон пока нет задач с заполненным ККР.</Empty>;
  return <><ul className={s.tasks}>{tasks.map(task => <li className={s.task} key={task.task_id}>
    <div className={s.taskHeading}>
      <Link to={getTaskRoute(task)}>{task.task_key && <span className={s.taskKey}>{task.task_key}</span>} {task.title}</Link>
      <div className={s.taskActions}>
        <span className={s.taskTotal}>Итого ККР <strong>{amount(task.total_score)}</strong></span>
        {task.can_edit && <button className={w.button} type="button" onClick={() => setEditing(task.task_id)}>
          Изменить ККР
        </button>}
      </div>
    </div>
    <table className={s.table} aria-label={`Начисления за задачу «${task.title}»`}>
      <thead><tr><th scope="col">Исполнитель</th><th scope="col">Часы</th><th scope="col">Оценка</th><th scope="col">ККР</th></tr></thead>
      <tbody>{task.assignments.map((entry, index) => <tr key={index}>
        <th scope="row">{entry.assignee.display_name}</th>
        <td>{amount(entry.hours)}</td><td>{amount(entry.evaluation)}</td><td className={s.total}>{amount(entry.score)}</td>
      </tr>)}</tbody>
    </table>
  </li>)}</ul>
    {editing && <TaskKkrDialog taskId={editing} onClose={() => setEditing(undefined)} />}
  </>;
}
