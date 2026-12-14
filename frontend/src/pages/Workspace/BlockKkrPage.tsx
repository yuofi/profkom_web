import { useQuery } from "@tanstack/react-query";
import { Link, Navigate, useParams, useSearchParams } from "react-router-dom";
import { DeniedPage, Empty, Page, QueryState, RouteLink } from "../../components/Workspace/WorkspaceUI";
import { kkrApi, type BlockKkrPerson, type BlockKkrTask } from "../../utils/api/kkr.api";
import { membershipApi } from "../../utils/api/membership.api";
import { seasonsApi } from "../../utils/api/seasons.api";
import { keys } from "../../utils/api/queryKeys";
import { getBlockKkrRoute, getBlockRoute, getTaskRoute } from "../../utils/routes";
import { can } from "../../utils/session";
import w from "../../components/Workspace/Workspace.module.css";
import s from "./BlockKkrPage.module.css";

const views = [{ id: "people", label: "По людям" }, { id: "tasks", label: "По задачам" }] as const;
const decimal = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
const amount = (value: number | null) => value === null ? "—" : decimal.format(value);
const categories = { activist: "Активист", junior: "Джун" };

function PeopleTable({ people, masterId }: { people: BlockKkrPerson[]; masterId?: number | null }) {
  if (!people.length) return <Empty>За этот сезон начислений пока нет.</Empty>;
  return <table className={`${s.table} ${s.peopleTable}`} role="table" aria-label="ККР по людям">
    <thead role="rowgroup"><tr role="row">
      <th scope="col">Участник</th><th scope="col">Задачи</th><th scope="col">Часы по задачам</th>
      <th scope="col">За задачи</th><th scope="col">За волонтёрство</th><th scope="col">Бонус мастера</th><th scope="col">Итого ККР</th>
    </tr></thead>
    <tbody role="rowgroup">{people.map((person, index) => {
      const currentRole = masterId != null && person.user.user_id === masterId ? "Мастер" : person.category && categories[person.category];
      return <tr role="row" key={person.user.user_id ?? `former-${index}`}>
        <th scope="row" className={s.person}>{person.user.display_name}{currentRole && <small>{currentRole}</small>}</th>
        <td data-label="Задачи">{person.task_count}</td>
        <td data-label="Часы по задачам">{amount(person.hours)}</td>
        <td data-label="За задачи">{amount(person.task_score)}</td>
        <td data-label="За волонтёрство">{amount(person.volunteer_score)}</td>
        <td data-label="Бонус мастера">{amount(person.master_bonus_score ?? 0)}</td>
        <td data-label="Итого ККР" className={s.total}>{amount(person.total_score)}</td>
      </tr>;
    })}</tbody>
  </table>;
}

function TasksTable({ tasks }: { tasks: BlockKkrTask[] }) {
  if (!tasks.length) return <Empty>За этот сезон пока нет задач с заполненным ККР.</Empty>;
  return <ul className={s.tasks}>{tasks.map(task => <li className={s.task} key={task.task_id}>
    <div className={s.taskHeading}>
      <Link to={getTaskRoute(task)}>{task.task_key && <span className={s.taskKey}>{task.task_key}</span>} {task.title}</Link>
      <span className={s.taskTotal}>Итого ККР <strong>{amount(task.total_score)}</strong></span>
    </div>
    <table className={s.table} aria-label={`Начисления за задачу «${task.title}»`}>
      <thead><tr><th scope="col">Исполнитель</th><th scope="col">Часы</th><th scope="col">Оценка</th><th scope="col">ККР</th></tr></thead>
      <tbody>{task.assignments.map((entry, index) => <tr key={index}>
        <th scope="row">{entry.assignee.display_name}</th>
        <td>{amount(entry.hours)}</td><td>{amount(entry.evaluation)}</td><td className={s.total}>{amount(entry.score)}</td>
      </tr>)}</tbody>
    </table>
  </li>)}</ul>;
}

export function BlockKkrPage() {
  const { id = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const view = params.get("view") === "tasks" ? "tasks" : "people";
  const block = useQuery({ queryKey: [...keys.blocks, id], queryFn: () => membershipApi.block(id, { include_deputies: true }) });
  const allowed = !block.error && can(block.data, "view_block_kkr");
  const canonical = block.data?.block_id === id;
  const seasons = useQuery({ queryKey: keys.seasons, queryFn: seasonsApi.list, enabled: allowed && canonical });
  const options = [...(seasons.data?.items ?? [])].sort((a, b) => b.sequence_number - a.sequence_number);
  const chosen = options.find(season => season.season_id === params.get("season_id"))
    ?? options.find(season => season.is_current) ?? options.find(season => season.state === "open")
    ?? options.find(season => season.state !== "planned") ?? options[0];
  const seasonId = chosen?.season_id ?? "";
  const summary = useQuery({ queryKey: [...keys.blockKkr, id, seasonId], queryFn: () => kkrApi.block(id, seasonId), enabled: allowed && canonical && !!seasonId });
  const back = { to: getBlockRoute(id), label: "К блоку" };
  const title = block.data ? `ККР блока «${block.data.name}»` : "ККР блока";
  if (block.data && !block.error && !canonical) {
    return <Navigate replace to={{ pathname: getBlockKkrRoute(block.data.block_id), search: params.toString() }} />;
  }
  if (block.data && !block.error && !allowed) {
    return <DeniedPage title={title} back={back}>ККР блока доступен мастеру, его заместителям и HR этого блока.</DeniedPage>;
  }
  const tabLink = (nextView: string) => {
    const next = new URLSearchParams(params);
    next.set("view", nextView);
    if (seasonId) next.set("season_id", seasonId);
    return `?${next}`;
  };
  return <Page title={title} actions={<RouteLink to={back.to}>{back.label}</RouteLink>}>
    <QueryState loading={block.isLoading || seasons.isLoading} error={block.error ?? seasons.error}
      retry={() => void (block.error ? block.refetch() : seasons.refetch())}>
      {allowed && (chosen ? <section className={s.panel}>
        <div className={s.controls}>
          <nav className={s.tabs} aria-label="Сводка ККР блока">
            {views.map(item => <Link key={item.id} to={tabLink(item.id)} aria-current={view === item.id ? "page" : undefined}>{item.label}</Link>)}
          </nav>
          <label className={`${w.field} ${s.season}`}>Сезон
            <select value={seasonId} onChange={event => {
              const next = new URLSearchParams(params);
              next.set("season_id", event.target.value);
              setParams(next);
            }}>{options.map(season => <option key={season.season_id} value={season.season_id}>{season.title}</option>)}</select>
          </label>
        </div>
        <QueryState loading={summary.isLoading} error={summary.error} retry={() => void summary.refetch()}>
          {summary.data && (view === "tasks" ? <TasksTable tasks={summary.data.tasks} /> : <PeopleTable people={summary.data.people} masterId={block.data?.master?.user.user_id} />)}
        </QueryState>
      </section> : <Empty>Сезонов пока нет.</Empty>)}
    </QueryState>
  </Page>;
}
