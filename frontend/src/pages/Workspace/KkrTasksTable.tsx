import { useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Empty } from "../../components/Workspace/WorkspaceUI";
import w from "../../components/Workspace/Workspace.module.css";
import type { ScopedKkrTask } from "../../utils/api/kkr.api";
import { displayTaskDate } from "../../utils/dates";
import { criteriaKeys, criteriaLabels } from "../../utils/kkrCriteria";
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

const multiplier = new Intl.NumberFormat("ru-RU", { maximumSignificantDigits: 15 });

function TaskDetails({ task }: { task: ScopedKkrTask }) {
  const [expanded, setExpanded] = useState(false);
  const { terms } = task;
  const text = task.description?.trim();
  const long = text && (text.length > 200 || text.split("\n").length > 3);
  const selected = criteriaKeys.flatMap(key => {
    const value = terms?.criteria_factors[key];
    return value == null ? [] : [{ key, value }];
  });
  return <div className={s.details}>
    {text && <div>
      <p className={s.description}>{long && !expanded ? `${text.replace(/\s+/g, " ").slice(0, 200).trimEnd()}…` : text}</p>
      {long && <button className={s.expand} type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? "Свернуть описание" : "Показать описание целиком"}
      </button>}
    </div>}
    {terms ? <>
      <div className={s.dates} role="group" aria-label="Даты по Москве">
        <div><span>Дата выдачи</span><strong>{displayTaskDate(terms.starts_at, true)}</strong></div>
        <div><span>Дедлайн</span><strong>{terms.deadline_at ? displayTaskDate(terms.deadline_at, true) : "Без срока"}</strong></div>
        <div><span>Закрыта</span><strong>{displayTaskDate(terms.closed_at, true)}</strong></div>
      </div>
      <div className={s.factors} role="group" aria-label="Коэффициенты ККР">
        <span className={s.scope}>{task.scope_kind === "block" ? "Блок" : "Подмероприятие"} <b>×{multiplier.format(terms.scope_factor)}</b></span>
        {selected.length ? selected.map(({ key, value }) => <span className={s.factor} key={key}>
          {criteriaLabels[key]} <b>×{multiplier.format(value)}</b>
        </span>) : <span>Без дополнительных признаков</span>}
      </div>
    </> : <span>Даты и коэффициенты не сохранены в итогах сезона</span>}
  </div>;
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
    <TaskDetails task={task} />
    <table className={`${s.table} ${s.taskTable}`} aria-label={`Начисления за задачу «${task.title}»`}>
      <thead><tr><th scope="col">Исполнитель</th><th scope="col">Выполнение для ККР</th><th scope="col">Часы</th><th scope="col">Оценка</th><th scope="col">ККР</th></tr></thead>
      <tbody>{task.assignments.map((entry, index) => <tr key={index}>
        <th scope="row">{entry.assignee.display_name}</th>
        <td data-label="Дата для ККР" title="Дата выполнения для расчёта ККР">{displayTaskDate(entry.effective_completed_at, true)}</td>
        <td data-label="Часы">{amount(entry.hours)}</td>
        <td data-label="Оценка">{amount(entry.evaluation)}</td>
        <td data-label="ККР" className={s.total}>{amount(entry.score)}</td>
      </tr>)}</tbody>
    </table>
  </li>)}</ul>
    {editing && <TaskKkrDialog taskId={editing} onClose={() => setEditing(undefined)} />}
  </>;
}
