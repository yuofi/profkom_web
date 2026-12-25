import { Empty } from "../../components/Workspace/WorkspaceUI";
import { amount, eventRoleNames } from "./kkrDisplay";
import type { BlockKkrPerson, EventKkrPerson } from "../../utils/api/kkr.api";
import s from "./KkrSummary.module.css";

const categories = { activist: "Активист", junior: "Джун" };

type Props =
  | { kind: "block"; people: BlockKkrPerson[]; masterId?: number | null }
  | { kind: "event" | "subevent"; people: EventKkrPerson[]; volunteering: boolean };

export function KkrPeopleTable(props: Props) {
  const { kind, people } = props;
  const masterId = kind === "block" ? props.masterId : null;
  const volunteers = kind === "block" || props.volunteering;
  if (!people.length) return <Empty>За этот сезон начислений пока нет.</Empty>;
  return <div className={s.peopleContainer}>
    <table className={`${s.table} ${s.peopleTable}`} role="table" aria-label="ККР по людям">
      <thead role="rowgroup"><tr role="row">
        <th scope="col">Участник</th><th scope="col">Задачи</th><th scope="col">Часы по задачам</th>
        <th scope="col">За задачи</th>
        {volunteers && <th scope="col">За волонтёрство</th>}
        <th scope="col">Бонус за руководство</th>
        {kind === "event" && <th scope="col">Особые заслуги</th>}
        <th scope="col">Итого ККР</th>
      </tr></thead>
      <tbody role="rowgroup">{people.map((person, index) => {
        const currentRole = "roles" in person
          ? person.roles.map(role => eventRoleNames[role]).join(" · ")
          : masterId != null && person.user.user_id === masterId ? "Мастер" : person.category && categories[person.category];
        return <tr role="row" key={person.user.user_id ?? `former-${index}`}>
          <th scope="row" className={s.person}>{person.user.display_name}{currentRole && <small>{currentRole}</small>}</th>
          <td data-label="Задачи">{person.task_count}</td>
          <td data-label="Часы по задачам">{amount(person.hours)}</td>
          <td data-label="За задачи">{amount(person.task_score)}</td>
          {volunteers && <td data-label="За волонтёрство">{amount(person.volunteer_score)}</td>}
          {"master_bonus_score" in person
            ? <td data-label={person.master_bonus_score ? "Бонус мастера" : "Бонус за руководство"}>
                {amount(person.master_bonus_score + (person.deputy_bonus_score ?? 0))}
              </td>
            : <td data-label="Бонус за руководство">{amount(person.leadership_bonus_score ?? 0)}</td>}
          {kind === "event" && "head_merit_score" in person && <td data-label="Особые заслуги">{amount(person.head_merit_score)}</td>}
          <td data-label="Итого ККР" className={s.total}>{amount(person.total_score)}</td>
        </tr>;
      })}</tbody>
    </table>
  </div>;
}
