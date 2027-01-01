import { useState } from "react";
import type { PilotChoice, PilotRegistry } from "../../utils/api/types";
import { Dialog } from "./PilotDialog";
import { forms } from "./pilotLabels";
import s from "./Pilot.module.css";

type Format = "combined" | "split" | "skip";

function eventChoices(options: PilotChoice[]) {
  return options.flatMap((single) => {
    const id = single.event_id;
    if (!id || single.kind !== "combined") return [];
    const items = options.filter((o) => o.event_id === id);
    const children = items.filter((o) => o.kind === "sub");
    const blocks = items.filter((o) => o.kind === "project2");
    const split = [...items.filter((o) => o.kind === "main"), ...children, ...blocks];
    return [{ id, single, split, children, blocks }];
  });
}

function Contents({ documents }: { documents: PilotChoice[] }) {
  const sub = documents.filter((o) => o.kind === "sub");
  const blocks = documents.filter((o) => o.kind === "project2");
  return (
    <div className={s.contents}>
      <p>Главорги мероприятия · 1</p>
      {sub.length > 0 && (
        <p>
          Подмероприятия · {sub.length}
          <small>{sub.map((o) => o.title).join(" · ")}</small>
        </p>
      )}
      {blocks.length > 0 && (
        <p>
          Блоки · {blocks.length}
          <small>{blocks.map((o) => o.title).join(" · ")}</small>
        </p>
      )}
    </div>
  );
}

export function PilotStart({
  data,
  season,
  change,
  busy,
  submit,
  close,
  error,
}: {
  data: PilotRegistry;
  season: string;
  change: (id: string) => void;
  busy: boolean;
  submit: (id: string, keys: string[]) => void;
  close: () => void;
  error?: unknown;
}) {
  const [formats, choose] = useState<Partial<Record<string, Format>>>({});
  const [selected, pick] = useState<string[]>([]);
  const [review, setReview] = useState(false);
  // Keep the reviewed list stable until the dialog closes. The API checks the keys again on submit.
  const [options] = useState(data.options);
  const events = eventChoices(options);
  const semester = options.filter((o) => !o.event_id);
  const term = semester.filter((o) => selected.includes(o.key));
  const pending = events.filter(({ id }) => !formats[id]);
  const groups = events.flatMap(({ id, single, split }) => {
    if (!formats[id] || formats[id] === "skip") return [];
    return [{ id, title: single.title, documents: formats[id] === "combined" ? [single] : split }];
  });
  const keys = [...groups.flatMap((g) => g.documents), ...term].map((o) => o.key);
  const ready = !!season && keys.length > 0 && !pending.length;
  const caption = data.seasons.find((item) => item.id === season)?.title;

  return (
    <Dialog
      key={review ? "review" : "selection"}
      title={review ? "Состав сбора" : "Собрать документы"}
      close={close}
      error={review ? error : undefined}
    >
      <div className={s.stack}>
        {review ? (
          <>
            <div className={s.between}>
              <b>{caption}</b>
              <span className={s.test}>Проверка перед отправкой</span>
            </div>
            {groups.map(({ id, title, documents }) => (
              <section key={id} className={s.package}>
                <div className={s.between}>
                  <h3>{title}</h3>
                  <b className={s.status}>
                    {documents[0].kind === "combined" ? "Один документ" : "Комплект · " + documents.length}
                  </b>
                </div>
                {documents[0].kind === "combined" ? (
                  <div className={s.contents}>
                    <p>Все участники мероприятия без повторов</p>
                    <small>{documents[0].subevents?.join(" · ")}</small>
                  </div>
                ) : (
                  <Contents documents={documents} />
                )}
              </section>
            ))}
            {term.length > 0 && (
              <section className={s.package}>
                <h3>За полугодие · {term.length}</h3>
                <small>{term.map((o) => o.title).join(" · ")}</small>
              </section>
            )}
            <div className={s.stack}>
              <b>Кто получит уведомления на сайте</b>
              {groups.some(g => g.documents[0].kind === "combined") &&
                <p>Единый документ получат только главорги мероприятия.</p>}
              {groups.some(g => g.documents[0].kind === "main") &&
                <p>Список главоргов утверждает администратор ПГАС. Документы подмероприятий получат их ответственные.</p>}
              {(term.length > 0 || groups.some(g => g.documents.some(o => o.kind === "project2"))) &&
                <p>Документы блоков получат их мастера.</p>}
            </div>
          </>
        ) : (
          <>
            <div className={s.between}>
              <label className={s.period}>
                Сезон ККР
                <select value={season} onChange={(e) => change(e.target.value)}>
                  {data.seasons.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.title}
                    </option>
                  ))}
                </select>
              </label>
              <span className={s.test}>Согласование без ограничения по времени</span>
            </div>
            {!options.length && <p>В этом сезоне нет команд с подходящими шаблонами.</p>}
            {events.length > 0 && <p>Выберите формат для каждого мероприятия или пропустите его.</p>}
            {events.map(({ id, single, split, children, blocks }) => {
              const format = formats[id];
              return (
                <section key={id} className={s.package}>
                  <div className={s.between}>
                    <h3>{single.title}</h3>
                    <button
                      className={s.link}
                      aria-pressed={format === "skip"}
                      onClick={() => {
                        const next = { ...formats };
                        if (format === "skip") delete next[id];
                        else next[id] = "skip";
                        choose(next);
                      }}
                    >
                      {format === "skip" ? "Вернуть в сбор" : "Пропустить"}
                    </button>
                  </div>
                  <div role="group" aria-label={"Формат · " + single.title} className={s.formats}>
                    <button
                      aria-pressed={format === "combined"}
                      onClick={() => choose({ ...formats, [id]: "combined" })}
                    >
                      <b>Один документ</b>
                      <small>Все участники мероприятия без повторов</small>
                    </button>
                    <button
                      aria-pressed={format === "split"}
                      onClick={() => choose({ ...formats, [id]: "split" })}
                    >
                      <b>Комплект · {split.length}</b>
                      <small>
                        Главорги · Подмероприятия ({children.length})<br />
                        Блоки ({blocks.length}) · ККР за полугодие
                      </small>
                    </button>
                  </div>
                  {format === "skip" && <small>Мероприятие не войдёт в сбор.</small>}
                  {format === "combined" && !!single.subevents?.length && (
                    <details>
                      <summary>Войдут в общий документ · {single.subevents.length}</summary>
                      <p>{single.subevents.join(" · ")}</p>
                    </details>
                  )}
                  {format === "split" && (
                    <details>
                      <summary>Что входит в комплект</summary>
                      <Contents documents={split} />
                      {blocks.length > 0 && (
                        <small>Участники каждого блока ранжируются по ККР блока за полугодие.</small>
                      )}
                    </details>
                  )}
                </section>
              );
            })}
            {semester.length > 0 && (
              <section className={s.package}>
                <label className={s.term}>
                  <input
                    type="checkbox"
                    checked={term.length === semester.length}
                    ref={(node) => {
                      if (node) node.indeterminate = !!term.length && term.length < semester.length;
                    }}
                    onChange={(e) => pick(e.target.checked ? semester.map((o) => o.key) : [])}
                  />
                  <b>
                    Документы за полугодие · {term.length} из {semester.length}
                  </b>
                </label>
                <small>Один раз за период, независимо от числа мероприятий.</small>
                <details>
                  <summary>Выбрать отдельные документы</summary>
                  {semester.map((o) => (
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
                </details>
              </section>
            )}
          </>
        )}
        <div className={s.sticky}>
          <div aria-live="polite">
            <b>Всего документов · {keys.length}</b>
            {!!pending.length && <small>Осталось выбрать формат · {pending.length}</small>}
          </div>
          {review ? (
            <div className={s.row}>
              <button className={s.link} disabled={busy} onClick={() => setReview(false)}>
                Назад
              </button>
              <button className={s.primary} disabled={!ready || busy} onClick={() => submit(season, keys)}>
                {busy ? "Собираем…" : "Начать сбор и отправить на согласование"}
              </button>
            </div>
          ) : (
            <button className={s.primary} disabled={!ready} onClick={() => setReview(true)}>
              Проверить состав →
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
