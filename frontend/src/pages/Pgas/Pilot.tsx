import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Page, Glyph, Loading } from "../../components/Workspace/WorkspaceUI";

import { useSession } from "../../utils/session";
import { pilotPath } from "../../utils/routes";
import { pilotApi } from "../../utils/api/pgasPilot.api";

import type { PilotRow, PilotSigners, PilotRegistry } from "../../utils/api/types";
import { PilotEditor } from "./PilotEditor";
import s from "./Pilot.module.css";
import w from "../../components/Workspace/Workspace.module.css";

import { Dialog } from "./PilotDialog";
import { forms, group, stages, stamp, message } from "./pilotLabels";
export function Pilot({ review = false }: { review?: boolean }) {
  const { session } = useSession();
  const { id } = useParams();
  if (!(session?.service_account || (!review && session?.pgas_admin)))
    return <Page title="ПГАС">Нет доступа к тестовому сбору.</Page>;
  return (
    <div className={s.pilot}>
      {id ? <PilotEditor key={id} id={id} review={review} /> : <Registry review={review} />}
    </div>
  );
}
function Registry({ review }: { review: boolean }) {
  const [season, setSeason] = useState("");
  const [query, setQuery] = useSearchParams();
  const tab = query.get("tab") || (review ? "blocks" : "collection");
  const [modal, open] = useState(""),
    [search, setSearch] = useState(""),
    [filter, setFilter] = useState("");
  const [batch, setBatch] = useState("");
  const navigate = useNavigate(),
    client = useQueryClient();
  const reg = useQuery({
    queryKey: ["pgas-pilot", "registry", season],
    queryFn: () => pilotApi.registry(season),
    refetchInterval: 30000,
  });
  const run = useMutation({
    mutationFn: async (fn: () => Promise<unknown>) => fn(),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["pgas-pilot"] });
      open("");
    },
  });
  const data = reg.data;
  if (reg.isError) return <p role="alert">{message(reg.error)}</p>;
  if (!data) return <Loading />;
  const docs = data.documents;
  const approved = docs.filter((d) => d.batch === batch && d.status === "approved");
  const tabs: [string, string][] = review
    ? [
        ["blocks", "Блоки"],
        ["events", "Мероприятия"],
        ["mine", "Мои документы"],
      ]
    : [
        ["collection", "Сбор"],
        ["signing", "На подписании"],
        ["published", "Актуальные документы"],
      ];
  const subset = (key: string) =>
    docs.filter((d) => {
      if (review)
        return key === "mine"
          ? d.status === "published"
          : (key === "blocks" ? group(d.kind) : d.kind === "sub" || d.kind === "combined") &&
              ["review", "approved"].includes(d.status);
      return key === "collection" ? ["review", "approved"].includes(d.status) : d.status === key;
    });
  const canUpload = !review && tab === "published";
  const signing = docs.filter((d) => d.status === "signing");
  const current = subset(tab),
    visible = current.filter(
      (d) =>
        (!filter || d.status === filter) &&
        [d.title, d.section, d.name].join(" ").toLowerCase().includes(search.toLowerCase()),
    );
  const batches = Array.from(new Set(visible.map((d) => d.batch)));
  const close = () => {
    open("");
    run.reset();
  };
  const show = (mode: string) => {
    run.reset();
    open(mode);
  };
  return (
    <Page
      title={review ? "Тестирование ПГАС" : "ПГАС"}
      description={
        review ? "Согласование от лица мастера или ответственного" : "Сбор и согласование документов"
      }
      actions={
        !review && (
          <button className={w.button} onClick={() => show("start")}>
            <Glyph name="add" />
            Начать сбор
          </button>
        )
      }
    >
      <div className={s.stack}>
        <div className={s.between}>
          <nav className={s.tabs}>
            {tabs.map(([key, title]) => (
              <button
                key={key}
                aria-pressed={tab === key}
                onClick={() => {
                  setQuery({ tab: key });
                  setSearch("");
                  setFilter("");
                }}
              >
                {title}
                <small>{subset(key).length}</small>
              </button>
            ))}
            {!review && <Link to="/pgas?archive">Архив</Link>}
          </nav>
          <span className={s.test}>Тестовый сбор</span>
        </div>
        {!review && (
          <div className={s.signers}>
            <button className={w.button} onClick={() => show("signers")}>
              <Glyph name="edit" />
              Подписи ПГАС
            </button>
            <div>
              {data.settings.signers.map((x) => x[1]).join(" · ")}
              <small>Общие для всех документов до публикации</small>
            </div>
          </div>
        )}
        {tab === "mine" ? (
          <Personal />
        ) : (
          <>
            {(!!current.length || canUpload) && (
              <div className={s.between}>
                <input
                  type="search"
                  aria-label="Найти документ"
                  placeholder="Найти документ"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                {canUpload && (
                  <button className={s.primary} disabled={!signing.length} onClick={() => show("upload")}>
                    <Glyph name="upload" />
                    Загрузить подписанный документ
                  </button>
                )}
                {tab === "collection" && (
                  <div className={s.row}>
                    {["", "review", "approved"].map((f) => (
                      <button
                        className={s.chip}
                        key={f}
                        aria-pressed={filter === f}
                        onClick={() => setFilter(f)}
                      >
                        {f ? stages[f as PilotRow["status"]] : "Все"} ·{" "}
                        {current.filter((d) => !f || d.status === f).length}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            {canUpload && !signing.length && (
              <small>Чтобы загрузить файл, сначала передайте документ на подписание.</small>
            )}
            {!visible.length && (
              <div className={s.empty}>
                <h3>
                  {current.length
                    ? "Документов по запросу нет"
                    : tab === "collection"
                      ? "Сбор ещё не начат"
                      : review
                        ? "Нет списков для согласования"
                        : "Здесь пока нет документов"}
                </h3>
                {tab === "collection" && !current.length && (
                  <p>Выберите блоки и мероприятия. Запросы на проверку получит только root.</p>
                )}
              </div>
            )}
            {batches.map((b) => {
              const rows = visible.filter((d) => d.batch === b);
              return (
                <section className={s.stack} key={b}>
                  <div className={s.between}>
                    <h3>
                      {rows[0].season} · {stamp(rows[0].started)} МСК
                    </h3>
                    {!review &&
                      tab === "collection" &&
                      docs.some((d) => d.batch === b && d.status === "approved") && (
                        <button
                          className={w.button}
                          onClick={() => {
                            setBatch(b);
                            show("sign");
                          }}
                        >
                          Передать согласованные на подписание
                        </button>
                      )}
                    {!review && (
                      <button
                        className={s.link}
                        onClick={() => {
                          setBatch(b);
                          show("discard");
                        }}
                      >
                        Удалить тестовый сбор
                      </button>
                    )}
                  </div>
                  <div className={s.panel}>
                    {rows.map((d) => (
                      <Link
                        className={s.doc}
                        to={pilotPath(review, d.id) + (review ? "?overview=1" : "")}
                        key={d.id}
                      >
                        <span className={s.marker}>
                          <Glyph name={group(d.kind) ? "groups" : "celebration"} />
                        </span>
                        <div>
                          <b>{d.title}</b>
                          <small>
                            {d.section} · {forms[d.kind]}
                          </small>
                        </div>
                        <div>
                          {d.count} чел.<small>{d.changes ? d.changes + " с правками" : "Без правок"}</small>
                        </div>
                        <div className={s.status} data-state={d.status}>
                          {d.kind === "main" && d.status === "review" ? "У администратора" : stages[d.status]}
                          {d.status === "review" && d.due && <small>До {stamp(d.due)} МСК</small>}
                        </div>
                        <span aria-hidden>→</span>
                      </Link>
                    ))}
                  </div>
                </section>
              );
            })}
          </>
        )}
        {modal === "upload" && canUpload && (
          <Dialog close={close} title="Загрузка файла" error={run.error}>
            <SignedUpload
              documents={signing}
              busy={run.isPending}
              submit={(doc, file) =>
                run.mutate(async () => {
                  await pilotApi.upload(doc, file, true);
                  setSearch("");
                })
              }
            />
          </Dialog>
        )}
        {modal === "start" && (
          <Dialog close={close} title="Собрать документы" error={run.error}>
            <Start
              data={data}
              season={season || data.seasons[0]?.id || ""}
              change={setSeason}
              busy={run.isPending}
              submit={(sid, keys) =>
                run.mutate(async () => {
                  await pilotApi.start(sid, keys);
                  navigate(pilotPath(false));
                  setFilter("");
                  setSearch("");
                })
              }
            />
          </Dialog>
        )}
        {modal === "signers" && (
          <Dialog close={close} title="Подписи ПГАС" error={run.error}>
            <Signatures
              settings={data.settings}
              busy={run.isPending}
              submit={(payload) => run.mutate(() => pilotApi.signers(payload))}
            />
          </Dialog>
        )}
        {modal === "sign" && (
          <Dialog close={close} title="Передать на подписание?" error={run.error}>
            <p>Проверьте все согласованные документы этого сбора. Для каждого нужны заполненные реквизиты.</p>
            <div className={s.stack}>
              {approved.map((d) => (
                <Link key={d.id} to={pilotPath(false, d.id)}>
                  {d.title} · {forms[d.kind]}
                </Link>
              ))}
              <button
                disabled={run.isPending || !approved.length}
                className={s.primary}
                onClick={() => run.mutate(() => pilotApi.sign(approved))}
              >
                На подписание · {approved.length}
              </button>
            </div>
          </Dialog>
        )}
        {modal === "discard" && (
          <Dialog close={close} title="Удалить весь тестовый сбор?" error={run.error}>
            <p>
              Будут удалены все документы этого запуска ({docs.filter((d) => d.batch === batch).length}),
              включая загруженные файлы и тестовые уведомления. Восстановить их будет нельзя.
            </p>
            <div className={s.end}>
              <button className={w.button} onClick={close}>
                Отмена
              </button>
              <button
                className={s.primary}
                disabled={run.isPending}
                onClick={() => run.mutate(() => pilotApi.discard(docs.find((d) => d.batch === batch)!))}
              >
                Удалить сбор
              </button>
            </div>
          </Dialog>
        )}
      </div>
    </Page>
  );
}
function SignedUpload({
  documents,
  busy,
  submit,
}: {
  documents: PilotRow[];
  busy: boolean;
  submit: (doc: PilotRow, file: File) => void;
}) {
  const [selected, select] = useState<PilotRow>();
  const [file, setFile] = useState<File>();
  const current = documents.find((d) => d.id === selected?.id && d.revision === selected.revision);
  const invalid = file && (file.size === 0 || file.size > 20 * 1024 * 1024);
  return (
    <form
      className={s.stack}
      onSubmit={(event) => {
        event.preventDefault();
        if (current && file && !invalid && !busy) submit(current, file);
      }}
    >
      <label>
        Документ на подписании
        <select
          required
          disabled={busy}
          value={current?.id ?? ""}
          onChange={(e) => {
            select(documents.find((d) => d.id === e.target.value));
            setFile(undefined);
          }}
        >
          <option value="">Выберите документ</option>
          {documents.map((d) => (
            <option key={d.id} value={d.id}>
              {d.title} · {d.section} · {forms[d.kind]} · {d.season} · {stamp(d.started)} МСК
            </option>
          ))}
        </select>
      </label>
      {selected && !current && <p role="alert">Документ изменился. Выберите его заново.</p>}
      {current && (
        <div>
          <b>{current.title}</b>
          <small>
            {current.section} · {forms[current.kind]} · {current.season} · {current.count} чел.
          </small>
          {current.file && <p>При публикации файл «{current.file}» будет заменён.</p>}
        </div>
      )}
      <label>
        Подписанный файл
        <input
          key={current?.id ?? ""}
          type="file"
          required
          disabled={busy || !current}
          onChange={(e) => setFile(e.target.files?.[0])}
        />
        {invalid ? (
          <span role="alert">{file.size ? "Размер файла превышает 20 МБ" : "Файл пуст"}</span>
        ) : (
          <small>Любой формат до 20 МБ</small>
        )}
      </label>
      <p>
        Документ перейдёт в «Актуальные» под выбранным названием. Участники тестовую публикацию не увидят.
      </p>
      <div className={s.end}>
        <button className={s.primary} disabled={busy || !current || !file || invalid}>
          {busy ? "Загружаем…" : "Загрузить и опубликовать в тесте"}
        </button>
      </div>
    </form>
  );
}

function Start({
  data,
  season,
  change,
  busy,
  submit,
}: {
  data: PilotRegistry;
  season: string;
  change: (id: string) => void;
  busy: boolean;
  submit: (id: string, keys: string[]) => void;
}) {
  const [selected, pick] = useState<string[]>([]);
  const semester = data.options.filter((o) => !o.event_id);
  const events = data.options.filter((o) => o.kind === "combined");
  const [formats, choose] = useState<Record<string, string>>({});
  const keysForEvents = data.options.filter((o) => {
    if (!o.event_id) return false;
    const format = formats[o.event_id];
    return o.kind === "combined" ? format === "combined" : format === "split";
  }).map((o) => o.key);
  const documents = [...selected, ...keysForEvents];
  const incomplete = events.some((o) => formats[o.event_id!] === "");
  return (
    <div className={s.stack}>
      <p>Тестовый сбор. Проверку получит только root. Список главоргов вы утверждаете сами.</p>
      <label>
        Сезон ККР
        <select
          value={season}
          onChange={(e) => {
            pick([]);
            choose({});
            change(e.target.value);
          }}
        >
          {data.seasons.map((x) => (
            <option key={x.id} value={x.id}>
              {x.title}
            </option>
          ))}
        </select>
      </label>
      {!data.options.length && <p>В этом сезоне нет команд с подходящими шаблонами.</p>}
      {events.map((event) => {
        const id = event.event_id!;
        const format = formats[id] ?? "skip";
        const options = data.options.filter((o) => o.event_id === id);
        const blocks = options.filter((o) => o.kind === "project2");
        const parts = event.subevents ?? [];
        return (
          <section key={id} className={s.stack}>
            <div className={s.between}>
              <label className={s.option}>
                <input type="checkbox" checked={format !== "skip"}
                  onChange={(e) => choose({ ...formats, [id]: e.target.checked ? "" : "skip" })} />
                <b>{event.title}</b>
              </label>
              {format !== "skip" && (
                <select aria-label={"Формат · " + event.title} value={format}
                  onChange={(e) => choose({ ...formats, [id]: e.target.value })}>
                  <option value="">Выбери формат</option>
                  <option value="combined">Один документ</option>
                  <option value="split">Комплект документов</option>
                </select>
              )}
            </div>
            {format === "combined" && <p>Один список для всех участников мероприятия без повторов.</p>}
            {format === "split" && (
              <details>
                <summary>На главоргов — 1 · На подмероприятия — {parts.length} · На блоки — {blocks.length}</summary>
                {parts.length > 0 && <p>{parts.join(" · ")}</p>}
                {blocks.length > 0 && <p>ККР за полугодие · {blocks.map((b) => b.title).join(" · ")}</p>}
              </details>
            )}
          </section>
        );
      })}
      {[...new Set(semester.map((o) => o.section))].map((section) => {
        const options = semester.filter((o) => o.section === section),
          keys = options.map((o) => o.key),
          all = keys.every((k) => selected.includes(k));
        return (
          <section key={section}>
            <div className={s.between}>
              <h3>{section} за полугодие</h3>
              <button
                className={s.link}
                onClick={() => pick([...selected.filter((k) => !keys.includes(k)), ...(all ? [] : keys)])}
              >
                {all ? "Снять выбор" : "Выбрать все"}
              </button>
            </div>
            {options.map((o) => (
              <label className={s.option} key={o.key}>
                <input
                  type="checkbox"
                  checked={selected.includes(o.key)}
                  onChange={(e) =>
                    pick(e.target.checked ? [...selected, o.key] : selected.filter((k) => k !== o.key))
                  }
                />
                {o.title}
                <small>{forms[o.kind]}</small>
              </label>
            ))}
          </section>
        );
      })}
      <div className={s.sticky}>
        <span>На проверку отводится 48 часов</span>
        <button
          disabled={busy || incomplete || !documents.length}
          className={s.primary}
          onClick={() => submit(season, documents)}
        >
          {busy ? "Собираем…" : "Начать сбор · " + documents.length}
        </button>
      </div>
    </div>
  );
}
function Signatures({
  settings,
  busy,
  submit,
}: {
  settings: PilotSigners;
  busy: boolean;
  submit: (v: PilotSigners) => void;
}) {
  const [list, set] = useState(settings.signers);
  return (
    <form
      className={s.stack}
      onSubmit={(e) => {
        e.preventDefault();
        submit({ ...settings, signers: list });
      }}
    >
      <p>Обновятся документы в сборе и на подписании. Опубликованные экземпляры сохранят прежние подписи.</p>
      {list.map((pair, i) => (
        <div className={s.sign} key={i}>
          {pair.map((v, j) => (
            <label key={j}>
              {j ? "Фамилия и инициалы" : "Должность"}
              <input
                required
                maxLength={240}
                value={v}
                onChange={(e) => {
                  const copy = structuredClone(list);
                  copy[i][j] = e.target.value;
                  set(copy);
                }}
              />
            </label>
          ))}
          <button
            type="button"
            className={s.icon}
            disabled={list.length === 1}
            onClick={() => set(list.filter((_, idx) => idx !== i))}
            aria-label="Удалить подпись"
          >
            ×
          </button>
        </div>
      ))}
      <div className={s.between}>
        <button
          type="button"
          className={w.button}
          disabled={list.length >= 10}
          onClick={() => set([...list, ["", ""]])}
        >
          Добавить подпись
        </button>
        <button disabled={busy} className={s.primary}>
          Сохранить
        </button>
      </div>
    </form>
  );
}
function Personal() {
  const [uid, set] = useState("");
  const result = useQuery({
    queryKey: ["pgas-pilot", "personal", uid],
    queryFn: () => pilotApi.personal(uid),
  });
  const dl = useMutation({
    mutationFn: (d: Pick<PilotRow, "file" | "title" | "id">) => pilotApi.download(d, "file"),
  });
  if (result.error) return <p role="alert">{message(result.error)}</p>;
  return (
    <div className={s.stack}>
      <label>
        Посмотреть от лица активиста
        <select value={uid} onChange={(e) => set(e.target.value)}>
          <option value="">Выберите активиста</option>
          {result.data?.people.map((p) => (
            <option key={p.uid} value={p.uid}>
              {p.name} · {p.group}
            </option>
          ))}
        </select>
      </label>
      {dl.error && <p role="alert">{message(dl.error)}</p>}
      {uid && result.data && !result.data.documents.length && <p>У активиста пока нет документов.</p>}
      {result.data?.documents.map((d) => (
        <div key={d.id} className={s.between}>
          <b>{d.title}</b>
          <button className={w.button} onClick={() => dl.mutate(d)}>
            Скачать · {d.file}
          </button>
        </div>
      ))}
    </div>
  );
}
