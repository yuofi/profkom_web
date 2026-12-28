import { useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Page, Glyph, Loading } from "../../components/Workspace/WorkspaceUI";

import { useSession } from "../../utils/session";
import { pilotPath } from "../../utils/routes";
import { pilotApi } from "../../utils/api/pgasPilot.api";

import type { PilotRow, PilotSigners } from "../../utils/api/types";
import { PilotStart } from "./PilotStart";
import { PilotEditor } from "./PilotEditor";
import s from "./Pilot.module.css";
import w from "../../components/Workspace/Workspace.module.css";

import { Dialog } from "./PilotDialog";
import { forms, group, stages, stamp, message } from "./pilotLabels";
export function Pilot({ review = false }: { review?: boolean }) {
  const { session } = useSession();
  const { id } = useParams();
  if (!review && !(session?.service_account || session?.pgas_admin))
    return <Page title="ПГАС">Нет доступа к управлению сбором.</Page>;
  return (
    <div className={s.pilot}>
      {id ? <PilotEditor key={id} id={id} review={review} /> : review ? <Personal /> : <Registry />}
    </div>
  );
}
function Registry() {
  const [season, setSeason] = useState("");
  const [query, setQuery] = useSearchParams();
  const tab = query.get("tab") || "collection";
  const [modal, open] = useState(""),
    [search, setSearch] = useState(""),
    [filter, setFilter] = useState("");
  const [batch, setBatch] = useState("");
  // Keep the exact selection the administrator saw, including other tabs and filtered rows.
  const [discardRows, setDiscardRows] = useState<Pick<PilotRow, "id" | "revision">[]>([]);
  const [pending, setPending] = useState<PilotRow[]>([]);
  const navigate = useNavigate(),
    client = useQueryClient();
  const reg = useQuery({
    queryKey: ["pgas-pilot", "registry", season],
    queryFn: () => pilotApi.registry(season),
    refetchInterval: modal === "start" ? false : 30000,
    refetchOnWindowFocus: modal !== "start",
  });
  const run = useMutation({
    mutationFn: async (fn: () => Promise<unknown>) => fn(),
    onError: async () => {
      if (modal === "discard" || modal === "finish") {
        await client.invalidateQueries({ queryKey: ["pgas-pilot"] });
      }
    },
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
  const tabs: [string, string][] = [
    ["collection", "Сбор"],
    ["signing", "На подписании"],
    ["published", "Актуальные документы"],
  ];
  const subset = (key: string) => docs.filter(d =>
    key === "collection" ? ["review", "approved"].includes(d.status) : d.status === key);
  const canUpload = tab === "published";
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
      title="ПГАС"
      description="Сбор и согласование документов"
      actions={
        <button className={w.button} onClick={() => show("start")}>
          <Glyph name="add" />
          Начать сбор
        </button>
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
            <Link to={pilotPath(true)}>Мои документы</Link>
            <Link to="/pgas?archive">Архив</Link>
          </nav>

        </div>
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
                  : "Здесь пока нет документов"}
            </h3>
            {tab === "collection" && !current.length && (
              <p>
                Нажмите «Начать сбор», выберите формат для каждого мероприятия и проверьте список
                документов.
              </p>
            )}
          </div>
        )}
        {batches.map((b) => {
          const rows = visible.filter((d) => d.batch === b);
          const awaiting = docs.filter((d) => d.batch === b && d.status === "review" && d.kind !== "main");
          return (
            <section className={s.stack} key={b}>
              <div className={s.between}>
                <h3>
                  {rows[0].season} · {stamp(rows[0].started)} МСК
                </h3>
                {tab === "collection" && awaiting.length > 0 && (
                  <button
                    className={w.button}
                    onClick={() => {
                      setBatch(b);
                      setPending(awaiting);
                      show("finish");
                    }}
                  >
                    Завершить все согласования
                  </button>
                )}
                {tab === "collection" &&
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
                {!docs.some(d => d.batch === b && d.status === "published") && (
                  <button
                    className={s.link}
                    onClick={() => {
                      setDiscardRows(docs.filter((d) => d.batch === b).map(({ id, revision }) => ({ id, revision })));
                      show("discard");
                    }}
                  >
                    Удалить сбор
                  </button>
                )}
              </div>
              <div className={s.panel}>
                {rows.map((d) => (
                  <Link
                    className={s.doc}
                    to={pilotPath(false, d.id)}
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
          <PilotStart
            key={season || data.seasons[0]?.id}
            close={close}
            error={run.error}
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
        {modal === "finish" && (
          <Dialog close={close} title="Завершить все согласования?" error={run.error}>
            <div className={s.stack}>
              <p>
                {pending[0].season} · сбор от {stamp(pending[0].started)} МСК.
                Списки получат статус «Согласовано» без ответа команды.
                Чтобы вернуть руководителям доступ к правкам, отправьте документ на повторную проверку.
              </p>
              <p>Документов на проверке с учётом скрытых фильтрами — {pending.length}.</p>
              {pending.map((d) => (
                <Link key={d.id} to={pilotPath(false, d.id)}>
                  {d.title}{d.section !== d.title && " · " + d.section} · {forms[d.kind]} · {d.count} чел.
                </Link>
              ))}
              <div className={s.end}>
                <button className={w.button} disabled={run.isPending} onClick={close}>Отмена</button>
                <button
                  className={s.primary}
                  disabled={run.isPending}
                  onClick={() => run.mutate(async () => {
                    await pilotApi.finishReviews(batch, pending);
                    setSearch("");
                    setFilter("");
                  })}
                >
                  Завершить согласования · {pending.length}
                </button>
              </div>
            </div>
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
          <Dialog close={close} title="Удалить весь сбор?" error={run.error}>
            <p>
              Будут удалены все документы этого запуска ({discardRows.length}),
              включая загруженные файлы и уведомления о согласовании. Восстановить их будет нельзя.
            </p>
            <div className={s.end}>
              <button className={w.button} onClick={close}>
                Отмена
              </button>
              <button
                className={s.primary}
                disabled={run.isPending || run.isError}
                onClick={() => run.mutate(() => pilotApi.discard(discardRows))}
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
        Документ перейдёт в «Актуальные» под выбранным названием. Скачать файл смогут участники из утверждённого списка.
      </p>
      <div className={s.end}>
        <button className={s.primary} disabled={busy || !current || !file || invalid}>
          {busy ? "Загружаем…" : "Загрузить и опубликовать"}
        </button>
      </div>
    </form>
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
  const { session } = useSession();
  const result = useQuery({
    queryKey: ["pgas-pilot", "personal", session?.user_id],
    queryFn: pilotApi.personal,
    refetchInterval: 30000,
  });
  const dl = useMutation({
    mutationFn: (d: Pick<PilotRow, "file" | "title" | "id">) => pilotApi.download(d, "file"),
  });
  const [query] = useSearchParams();
  const scope = query.get("scope");
  const reviews = result.data?.reviews.filter(d => !scope || d.scope === scope);
  return (
    <Page title="ПГАС" actions={<div className={w.row}>
      {(session?.pgas_admin || session?.service_account) && <Link className={w.button} to={pilotPath(false)}>Управление сбором</Link>}
      <Link className={w.button} to="/pgas?archive">Архив</Link>
    </div>}>
      {result.isLoading && <Loading />}
      {result.error && <p role="alert">{message(result.error)}</p>}
      {result.data && <div className={`${s.stack} ${s.personal}`}>
        {scope && <Link to={pilotPath(true)}>← Все мои документы</Link>}
        {(!!reviews?.length || scope) && <section className={s.stack}>
          <h2>Согласование</h2>
          {!reviews?.length && <p>Сейчас нет списков для согласования.</p>}
          {reviews?.map(d => (
            <Link className={s.personalCard} key={d.id} to={pilotPath(true, d.id)}>
              <div>
                <b>{d.title}{d.section !== d.title && " · " + d.section}</b>
                <small>{forms[d.kind]} · {d.season} · сбор от {stamp(d.started)}</small>
              </div>
              <span className={s.reviewStatus} data-state={d.status}>
                <Glyph name={d.status === "review" ? "event" : "check"} />
                <span>{d.status === "review" ? <>Проверить до <time dateTime={d.due}>{stamp(d.due)} МСК</time></> : "Согласовано"}</span>
              </span>
              <Glyph className={s.reviewArrow} name="expand_more" />
            </Link>
          ))}
        </section>}
        {!scope && <section className={s.stack}>
          <h2>Актуальные документы</h2>
          {dl.error && <p role="alert">{message(dl.error)}</p>}
          {!result.data.documents.length && <p>Здесь появятся подписанные документы, в которых вы указаны.</p>}
          {result.data.documents.map(d => (
            <div key={d.id} className={s.personalCard}>
              <div><b>{d.title}</b><small>{d.section} · {d.season}</small></div>
              <button className={w.button} disabled={dl.isPending} onClick={() => dl.mutate(d)}>Скачать · {d.file}</button>
            </div>
          ))}
        </section>}
      </div>}
    </Page>
  );
}
