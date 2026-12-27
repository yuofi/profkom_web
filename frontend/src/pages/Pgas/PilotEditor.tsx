import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { pilotPath } from "../../utils/routes";
import { pilotApi } from "../../utils/api/pgasPilot.api";
import type { PilotDoc, PilotAction, PilotMember } from "../../utils/api/types";
import { Page, Glyph, Loading } from "../../components/Workspace/WorkspaceUI";
import { Dialog } from "./PilotDialog";
import { forms, group, stages, stamp, message } from "./pilotLabels";
import s from "./Pilot.module.css";
import w from "../../components/Workspace/Workspace.module.css";

function labels(d: PilotDoc) {
  return [
    group(d.kind) && d.kind !== "reps" ? "Руководитель" : "Главорг",
    "Организатор",
    d.kind === "reps" ? "Профорг" : "Волонтёр",
  ];
}
const quota = (n: number) => Math.ceil((2 * n) / 5);
const project = (d: PilotDoc) => d.kind === "sub" || d.kind === "combined" || d.kind.startsWith("project");
function issue(d: PilotDoc) {
  const n = d.people.length;
  if (!n) return "Добавьте участника.";
  if (d.kind === "reps" && n === 1) return "Добавьте профоргов групп.";
  if ((d.kind === "main" || d.kind === "combined") && d.people.filter((p) => p.role === 0).length > 3) return "Можно выбрать до трёх главоргов.";
  if (d.kind === "sub" && d.people.filter((p) => p.role === 0).length !== Math.min(n, 3))
    return "Выберите главоргов · " + Math.min(n, 3) + " чел.";
  if (project(d) && d.people.filter((p) => p.role === 1).length > quota(n))
    return "Сократите число организаторов до " + quota(n) + ".";
}
export function PilotEditor({ id, review }: { id: string; review: boolean }) {
  const client = useQueryClient();

  const [modal, open] = useState(""),
    [selected, select] = useState<PilotMember>(),
    [search, setSearch] = useState(""),
    [only, setOnly] = useState(false);
  const detail = useQuery({
    queryKey: ["pgas-pilot", "detail", id],
    queryFn: () => pilotApi.detail(id),
    refetchOnWindowFocus: !modal,
    refetchInterval: modal ? false : 30000,
  });
  const run = useMutation({
    mutationFn: async (fn: () => Promise<void>) => fn(),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["pgas-pilot"] });
      open("");
      select(undefined);
    },
  });
  if (detail.error) return <p role="alert">{message(detail.error)}</p>;
  const d = detail.data;
  if (!d) return <Loading />;
  if (review && d.kind === "main") return <p>Главоргов утверждает администратор ПГАС.</p>;
  const master = group(d.kind),
    reps = d.kind === "reps",
    pending = d.status === "review",
    approved = d.status === "approved",
    signing = d.status === "signing";
  const edit = review ? pending : (pending || approved) && !reps;
  const canApprove = pending && (review || d.kind === "main");
  const busy = run.isPending,
    n = d.people.length,
    orgs = d.people.filter((p) => p.role === 1).length;
  const back = review ? pilotPath(true) : pilotPath(false) +
    "?tab=" + (signing || d.status === "published" ? d.status : "collection");
  const change = (a: PilotAction) => run.mutate(() => pilotApi.change(d, a));
  const show = (mode: string, p?: PilotMember) => {
    run.reset();
    select(p);
    open(mode);
  };
  const roles = labels(d);
  const rows = d.people.filter(
    (p) => (!only || p.initial !== p.role) && p.name.toLowerCase().includes(search.toLowerCase()),
  );

  const preview = (
    <button className={w.button} onClick={() => show("preview")}>
      <Glyph name="visibility" />
      Предпросмотр
    </button>
  );
  const warning = issue(d);
  const demoted =
    selected && project(d) ? d.people.filter((p) => p !== selected && p.role === 1).slice(quota(n - 1)) : [];
  return (
    <Page
      title={d.title}
      description={
        review
          ? (master ? "Мастер блока" : d.kind === "combined" ? "Главорг мероприятия" : "Ответственный за подмероприятие") + " · " + d.season
          : d.section + " · " + forms[d.kind] + " · " + d.season
      }
      actions={preview}
    >
      <div className={s.stack}>
        <div className={s.between}>
          <Link to={back}>← К документам</Link>
          <span className={s.test}>{stages[d.status]}</span>
        </div>
        <div className={s.between}>
          <div>
            <h3>
              {forms[d.kind]} · {n} чел.
            </h3>
            {pending && d.due && (
              <small>
                {review ? "Проверка" : "Ожидаем согласования"} до {stamp(d.due)} МСК
              </small>
            )}
            {project(d) && (
              <p>
                Руководители <b>{d.people.filter((p) => !p.role).length}</b> · Организаторы{" "}
                <b>
                  {orgs} / {quota(n)}
                </b>{" "}
                · {n ? Math.round((orgs / n) * 1000) / 10 : 0}% списка
              </p>
            )}
            {warning && <p role="alert">{warning}</p>}
            {!review && approved && !d.description && !warning && (
              <p>Заполните реквизиты перед подписанием.</p>
            )}
          </div>
          <div className={s.row}>
            {!review && (pending || approved) && (
              <button className={w.button} onClick={() => show("details")}>
                <Glyph name="edit" />
                Реквизиты
              </button>
            )}
            {canApprove && (
              <button className={s.primary} disabled={busy || !!warning} onClick={() => show("approve")}>
                Утвердить список
              </button>
            )}
            {!review && approved && d.kind !== "main" && (
              <button className={w.button} disabled={busy} onClick={() => change({ action: "review" })}>
                На повторную проверку
              </button>
            )}
            {!review && approved && (
              <button
                className={s.primary}
                disabled={busy || !d.description}
                onClick={() => change({ action: "sign" })}
              >
                На подписание
              </button>
            )}
            {!review && signing && (
              <>
                <button className={w.button} onClick={() => show("return")}>
                  Вернуть в сбор
                </button>
                <button
                  className={s.primary}
                  disabled={busy}
                  onClick={() => run.mutate(() => pilotApi.download(d.kind === "project2" ? { ...d, title: d.title + " — " + d.meta.event } : d, "docx"))}
                >
                  Скачать DOCX
                </button>
              </>
            )}
          </div>
        </div>
        {!review && (signing || d.file) && (
          <div className={s.signers}>
            {d.file && (
              <button
                className={s.link}
                disabled={busy}
                onClick={() => run.mutate(() => pilotApi.download(d, "file"))}
              >
                {d.file}
              </button>
            )}
            {d.status === "published" && (
              <button className={w.button} disabled={busy} onClick={() => show("unpublish")}>
                Снять с публикации
              </button>
            )}
            {signing && (
              <>
                <label>
                  {d.file ? "Заменить файл" : "Загрузить подписанный документ"}
                  <input
                    type="file"
                    disabled={busy}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = "";
                      if (f) run.mutate(() => pilotApi.upload(d, f));
                    }}
                  />
                  <small>Любой формат · до 20 МБ</small>
                </label>
                <button className={s.primary} disabled={busy || !d.file} onClick={() => show("publish")}>
                  Опубликовать
                </button>
              </>
            )}
          </div>
        )}
        {review && d.kind === "support" && "posts" in d.meta && (
          <section aria-label="Публикации группы" className={s.publications}>
            <div>
              <small>Группа</small>
              <b>{d.meta.team}</b>
            </div>
            <div>
              <small>Опубликовано постов</small>
              <b>{d.meta.posts}</b>
            </div>
            {pending && d.can_edit_social && (
              <button className={w.button} disabled={busy} onClick={() => show("social")}>
                <Glyph name="edit" />
                Изменить
              </button>
            )}
          </section>
        )}
        {!modal && run.error && <p role="alert">{message(run.error)}</p>}
        <div className={s.between}>
          <input
            type="search"
            value={search}
            placeholder="Найти участника"
            onChange={(e) => setSearch(e.target.value)}
          />
          <div className={s.row}>
            <button className={s.chip} aria-pressed={only} onClick={() => setOnly(!only)}>
              Только правки · {d.people.filter((p) => p.initial !== p.role).length + d.removed.length}
            </button>
            <button className={w.button} onClick={() => show("history")}>
              <Glyph name="pending_actions" />
              История
            </button>
            {edit && (
              <button className={w.button} disabled={busy} onClick={() => show(reps ? "rep" : "add")}>
                <Glyph name="add" />
                {reps ? "Добавить профорга" : "Добавить участника"}
              </button>
            )}
          </div>
        </div>
        <div className={s.panel}>
          <div className={s.head}>
            <span>Участник</span>
            <span>{reps ? "Курс" : "ККР ↓"}</span>
            <span>{project(d) ? "Предложено" : ""}</span>
            <span>{d.kind === "support" ? "" : "Итоговая роль"}</span>
          </div>
          {rows.map((p) => (
            <div key={p.id} className={s.member}>
              <div className={s.identity}>
                <span className={s.avatar}>
                  {p.name
                    .split(" ")
                    .slice(0, 2)
                    .map((x) => x[0])
                    .join("")}
                </span>
                <div>
                  <b>{p.name}</b>
                  <small>
                    {p.source} · гр. {p.group || "—"}
                  </small>
                  {edit && !reps && p.uid == null && (
                    <button className={s.link} disabled={busy} onClick={() => show("guest", p)}>
                      Исправить данные
                    </button>
                  )}
                </div>
              </div>
              <strong>
                {reps
                  ? p.course || "—"
                  : (p.score?.toLocaleString("ru-RU", {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2,
                    }) ?? "—")}
              </strong>
              <span className={s.initial}>
                {project(d) ? (p.initial === null ? "Вручную" : roles[p.initial]) : ""}
              </span>
              <div>
                {edit && project(d) ? (
                  <select
                    disabled={busy}
                    data-role={p.role}
                    aria-label={"Роль · " + p.name}
                    value={p.role}
                    onChange={(e) => change({ action: "role", person: p.id, role: +e.target.value })}
                  >
                    {roles.map((r, i) => (
                      <option key={r} value={i}>
                        {r}
                      </option>
                    ))}
                  </select>
                ) : reps && edit && p.course ? (
                  <button className={s.link} onClick={() => show("rep", p)}>
                    Изменить
                  </button>
                ) : d.kind === "support" ? null : (
                  roles[p.role]
                )}
              </div>
              {edit && (!reps || p.course) && (
                <button
                  className={s.icon}
                  aria-label={"Убрать · " + p.name}
                  onClick={() => show("remove", p)}
                >
                  <Glyph name="close" />
                </button>
              )}
            </div>
          ))}
          {!rows.length && <p className={s.empty}>Нет участников для отображения</p>}
        </div>
        {!!d.removed.length && (
          <details open={only}>
            <summary>Убраны из документа · {d.removed.length}</summary>
            {d.removed.map((p) => (
              <div className={s.between} key={p.id}>
                {p.name}
                {edit && (
                  <button
                    className={s.link}
                    disabled={busy}
                    onClick={() => change({ action: "restore", person: p.id })}
                  >
                    Вернуть
                  </button>
                )}
              </div>
            ))}
          </details>
        )}
        {modal && (
          <Dialog close={() => show("")} error={run.error} title={titles[modal]}>
            {modal === "details" && <Details d={d} busy={busy} change={change} />}
            {modal === "social" && <SocialHeader d={d} busy={busy} change={change} />}
            {modal === "preview" && <Preview d={d} />}
            {modal === "history" &&
              [...d.history].reverse().map((h, i) => (
                <p key={i}>
                  {h.text}
                  <small>
                    {stamp(h.at)} МСК · {h.actor}
                  </small>
                </p>
              ))}
            {modal === "add" && <Add d={d} busy={busy} change={change} />}
            {modal === "guest" && selected && <Guest person={selected} busy={busy} change={change} />}
            {modal === "rep" && (
              <form
                className={s.stack}
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  change({
                    action: "rep",
                    person: selected?.id,
                    name: String(f.get("name")),
                    course: Number(f.get("course")),
                    group: String(f.get("group")),
                  });
                }}
              >
                <label>
                  ФИО
                  <input name="name" required defaultValue={selected?.name} />
                </label>
                <label>
                  Курс
                  <select name="course" defaultValue={selected?.course}>
                    {[1, 2, 3].map((x) => (
                      <option key={x}>{x}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Группа
                  <input name="group" required defaultValue={selected?.group} />
                </label>
                <button className={s.primary} disabled={busy}>
                  Сохранить
                </button>
              </form>
            )}
            {modal === "remove" && selected && (
              <>
                <p>{selected.name} · Состав команды и начисления ККР сохранятся.</p>
                {!!demoted.length && (
                  <p>По лимиту организаторов в волонтёры перейдут {demoted.map((x) => x.name).join(", ")}.</p>
                )}
                <button
                  className={s.primary}
                  disabled={busy}
                  onClick={() => change({ action: "remove", person: selected.id })}
                >
                  Убрать из списка
                </button>
              </>
            )}
            {modal === "approve" && (
              <>
                <p>
                  {d.title} · {n} чел.
                </p>
                <button disabled={busy} className={s.primary} onClick={() => change({ action: "approve" })}>
                  Подтвердить
                </button>
              </>
            )}
            {modal === "return" && (
              <>
                <p>
                  {d.file ? "Загруженный файл будет удалён. " : ""}Список снова можно будет редактировать.
                </p>
                <button className={s.primary} disabled={busy} onClick={() => change({ action: "return" })}>
                  Вернуть
                </button>
              </>
            )}
            {modal === "unpublish" && (
              <div className={s.stack}>
                <p>
                  «{d.title}» вернётся во вкладку «На подписании». Файл «{d.file}» будет удалён. Список
                  участников и реквизиты сохранятся.
                </p>
                <div className={s.end}>
                  <button className={w.button} disabled={busy} onClick={() => show("")}>
                    Отмена
                  </button>
                  <button
                    className={s.primary}
                    disabled={busy}
                    onClick={() => change({ action: "unpublish" })}
                  >
                    Снять с публикации
                  </button>
                </div>
              </div>
            )}
            {modal === "publish" && (
              <>
                <p>Скачать документ смогут все участники из утверждённого списка.</p>
                <button className={s.primary} disabled={busy} onClick={() => change({ action: "publish" })}>
                  Опубликовать
                </button>
              </>
            )}
          </Dialog>
        )}
      </div>
    </Page>
  );
}
const titles: Record<string, string> = {
  social: "Публикации группы",
  details: "Реквизиты документа",
  rep: "Профорг группы",
  history: "История изменений",
  add: "Добавить участника",
  guest: "Исправить данные участника",
  remove: "Убрать участника?",
  approve: "Подтверждение списка",
  publish: "Опубликовать документ?",
  unpublish: "Снять с публикации?",
  return: "Вернуть в сбор?",
  preview: "Предпросмотр документа",
};
type EditorProps = { d: PilotDoc; busy: boolean; change: (a: PilotAction) => void };
function Guest({ person, busy, change }: Omit<EditorProps, "d"> & { person?: PilotMember }) {
  const [name, setName] = useState(person?.name ?? "");
  const [group, setGroup] = useState(person?.group ?? "");
  return (
    <form className={s.stack} onSubmit={(e) => {
      e.preventDefault();
      change({ action: "guest", person: person?.id, name: name.trim(), group: group.trim() });
    }}>
      <label>
        ФИО
        <input required maxLength={240} placeholder="Фамилия Имя Отчество" value={name}
          autoComplete="off" onChange={(e) => setName(e.target.value)} />
      </label>
      <label>
        Группа
        <input required maxLength={240} placeholder="Например, 317" value={group}
          autoComplete="off" onChange={(e) => setGroup(e.target.value)} />
      </label>
      <small>Данные останутся только в этом документе. Аккаунт на сайте не создаётся.</small>
      <button className={s.primary} disabled={busy || name.trim().split(/\s+/).length < 2 || !group.trim()}>
        {person ? "Сохранить" : "Добавить в список"}
      </button>
    </form>
  );
}

function Add({ d, busy, change }: EditorProps) {
  const [q, set] = useState("");
  const [guest, setGuest] = useState(false);
  const used = new Set([...d.people, ...d.removed].map((p) => p.uid));
  return (
    <div className={s.stack}>
      <label className={s.option}>
        <input type="checkbox" checked={guest} disabled={busy}
          onChange={(e) => setGuest(e.target.checked)} />
        Не зарегистрирован на сайте
      </label>
      {guest ? <Guest busy={busy} change={change} /> : (
        <>
          <input placeholder="ФИО или группа" value={q} onChange={(e) => set(e.target.value)} />
          {d.directory
            .filter((p) => !used.has(p.uid) && (p.name + " " + p.group).toLowerCase().includes(q.toLowerCase()))
            .slice(0, 30)
            .map((p) => (
              <button
                className={s.option}
                key={p.uid}
                disabled={busy}
                onClick={() => change({ action: "add", uid: p.uid })}
              >
                {p.name}
                <small>гр. {p.group}</small>
                <Glyph name="add" />
              </button>
            ))}
        </>
      )}
    </div>
  );
}
function SocialHeader({ d, busy, change }: EditorProps) {
  const [team, setTeam] = useState(String(d.meta.team ?? ""));
  const [posts, setPosts] = useState(String(d.meta.posts ?? ""));
  const count = Number(posts);
  const valid = team.trim() && posts !== "" && Number.isSafeInteger(count) && count >= 0;
  return (
    <form className={s.stack} onSubmit={(e) => {
      e.preventDefault();
      if (valid && !busy) change({ action: "social", social: { team: team.trim(), posts: count } });
    }}>
      <label>
        Название группы
        <input required name="team" value={team} maxLength={128} placeholder="pk.cmc.msu"
          onChange={(e) => setTeam(e.target.value)} />
      </label>
      <label>
        Опубликовано постов
        <input required name="posts" type="number" inputMode="numeric" min="0" step="1"
          value={posts} onChange={(e) => setPosts(e.target.value)} />
      </label>
      <small>Эти данные попадут в шапку документа. После сохранения проверьте её в предпросмотре.</small>
      <button className={s.primary} disabled={busy || !valid}>Сохранить</button>
    </form>
  );
}

function Details({ d, busy, change }: EditorProps) {
  const fields: Record<string, string> = {
    event: "Мероприятие",
    start: d.kind === "combined" ? "Начало мероприятия" : "Начало подготовки",
    end: d.kind === "combined" ? "Окончание мероприятия" : "Окончание подготовки",
    annual: "Заявлений за год",
    term: "Заявлений за семестр",
    posts: "Опубликовано постов",
    year: "Начало учебного года",
    team: "Название группы",
  };
  return (
    <form
      className={s.stack}
      onSubmit={(e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        const days: Record<string, number> = {};
        f.forEach((v, k) => {
          if (k.startsWith("days.")) {
            days[k.slice(5)] = Number(v);
          }
        });
        const details = Object.fromEntries([...f.entries()].filter(([k]) => !k.startsWith("days.")));
        change({ action: "details", details: { ...details, days } });
      }}
    >
      <label>
        Название в документе
        <input name="title" defaultValue={d.title} maxLength={128} required />
      </label>
      {!group(d.kind) && (
        <div className={s.grid}>
          {d.kind !== "combined" && <label>
            Дата проведения
            <input name="day" type="date" defaultValue={d.day} required />
          </label>}
          <label>
            Число участников
            <input type="number" min="1" name="attendance" defaultValue={d.attendance || ""} required />
          </label>
        </div>
      )}
      {!!d.subevents?.length && <p>В составе мероприятия · {d.subevents.join(" · ")}</p>}
      {Object.entries(d.meta).map(([key, v]) =>
        key === "semester" ? (
          <label key={key}>
            Семестр
            <select name={key} defaultValue={String(v)}>
              <option value="autumn">Осенний</option>
              <option value="spring">Весенний</option>
            </select>
          </label>
        ) : (
          <label key={key}>
            {fields[key]}
            <input
              name={key}
              type={
                ["event", "team"].includes(key) ? "text" : ["start", "end"].includes(key) ? "date" : "number"
              }
              min={key === "year" ? 1900 : 0}
              required={key !== "team" || "posts" in d.meta}
              defaultValue={v ?? ""}
            />
          </label>
        ),
      )}
      {(d.kind === "project2" || d.kind === "combined") && (
        <>
          <h3>Дни участия</h3>
          {d.people.map((p) => (
            <label key={p.id} className={s.between}>
              {p.name}
              <input type="number" min="1" required name={"days." + p.id} defaultValue={p.days} />
            </label>
          ))}
        </>
      )}
      <button className={s.primary} disabled={busy}>
        Сохранить
      </button>
    </form>
  );
}
function Preview({ d }: { d: PilotDoc }) {
  return (
    <article className={s.paper}>
      <small>ПГАС</small>
      <h3>В стипендиальную комиссию</h3>
      <p>{d.description || "Для полного текста заполните реквизиты и проверьте состав."}</p>
      {[0, 1, 2].map((role) => {
        const members = d.people.filter((p) => p.role === role);
        return members.length ? (
          <section key={role}>
            {d.kind !== "support" && <b>{labels(d)[role]}</b>}
            {members.map((p, i) => (
              <p key={p.id}>
                {i + 1}. {p.name} · {p.course ? p.course + " курс · " : ""}гр. {p.group}
                {(d.kind === "project2" || d.kind === "combined") ? " · дней участия — " + p.days : ""}
              </p>
            ))}
          </section>
        ) : null;
      })}
      {d.signers.map(([post, name], i) => (
        <p key={i}>
          {post}
          <br />
          {name} ______________
        </p>
      ))}
    </article>
  );
}
