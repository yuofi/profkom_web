import { badges } from "./badges";
import { requestKey, type RequestKey } from "../../utils/clientId";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Collection } from "../../utils/api/collection.api";
import w from "./Workspace.module.css";
import s from "./Collection.module.css";
import { moveBadge, useBadgeOrder } from "./useBadgeOrder";

const tabs = ["Все", "Полученные", "В витрине"];
const shelfLimit = 10;
const access = "Скрытая ачивка";
const arrow = (
  <svg
    aria-hidden="true"
    width="21"
    height="21"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
  >
    <path d="m9 5 7 7-7 7" />
  </svg>
);
const lock = (
  <svg
    aria-hidden="true"
    width="30%"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
  >
    <rect x="5" y="10" width="14" height="11" rx="3" />
    <path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3" />
  </svg>
);

function Overlay({
  title,
  children,
  close,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return (
    <dialog
      aria-label={title}
      className={s.dialog}
      ref={ref}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !e.currentTarget.matches(":hover")) close();
      }}
    >
      <button className={s.close} aria-label="Закрыть" onClick={close}>
        <svg
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
        >
          <path d="m5 5 14 14M5 19 19 5" />
        </svg>
      </button>
      {children}
    </dialog>
  );
}

type Props = {
  data: Collection;
  own: boolean;
  full: boolean;
  openPage: () => void;
  save: (kind: string, key: string) => Promise<void>;
  reorder: (order: string[]) => Promise<void>;
  suggest: (title: string, body: string, token: string) => Promise<string>;
  support: () => void;
};
export function CollectionView({
  data,
  own,
  full,
  openPage,
  save,
  reorder,
  suggest,
  support,
}: Props) {
  const [tab, setTab] = useState(0);
  const [selected, select] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState("");
  const ideaKey: RequestKey = useRef(null);
  const count = Object.keys(data.earned).length;
  const [pending, setPending] = useState<string[] | null>(null);
  const [sortError, setSortError] = useState(false);
  const visible = pending ?? data.visible;
  const shelf = visible.slice(0, shelfLimit);
  const publicKeys = !full || tab === 2 ? shelf : visible;
  const hidden =
    full && own && tab !== 2
      ? Object.keys(badges).filter((key) => data.earned[key] && !visible.includes(key))
      : [];
  const locked =
    full && own && tab === 0 ? Object.keys(badges).filter((key) => !data.earned[key]) : [];
  const keys = [...publicKeys, ...hidden, ...locked];
  const sortable = own && full && publicKeys.length > 1;
  const sort = useBadgeOrder(publicKeys, sortable && !pending, async (from, to) => {
    const next = moveBadge(visible, from, to);
    setSortError(false);
    setPending(next);
    try {
      await reorder(next);
    } catch {
      setSortError(true);
    } finally {
      setPending(null);
    }
  });
  const close = () => {
    if (!busy) {
      select("");
      setError("");
      setReceipt("");
    }
  };
  const secret = (key: string) => !badges[key][1] && !data.earned[key];
  const label = (key: string) => (secret(key) ? access : badges[key][0]);
  const art = (key: string, grip = false) =>
    secret(key) ? (
      <span className={s.art + " " + s.unknown}>{lock}</span>
    ) : (
      <span className={s.art + (!data.earned[key] ? " " + s.held : "")}>
        <img alt="" src={"/achievements/" + key + ".jpg"} draggable={false} />
        {grip && (
          <span data-grip="" className={s.grip} aria-hidden="true">
            <svg width="14" height="18" viewBox="0 0 14 18" fill="currentColor">
              <circle cx="4" cy="3" r="1.5" />
              <circle cx="10" cy="3" r="1.5" />
              <circle cx="4" cy="9" r="1.5" />
              <circle cx="10" cy="9" r="1.5" />
              <circle cx="4" cy="15" r="1.5" />
              <circle cx="10" cy="15" r="1.5" />
            </svg>
          </span>
        )}
      </span>
    );
  const reason = badges[selected]?.[1];
  const awarded = data.earned[selected];
  const shown = data.visible.includes(selected);
  const goal = data.goals?.[selected] ?? 0;
  const score = data.scores?.[selected] ?? 0;
  async function change(kind: string) {
    setBusy(true);
    try {
      await save(kind, selected);
      select("");
    } catch {
      setError("Не удалось обновить витрину. Попробуй ещё раз.");
    } finally {
      setBusy(false);
    }
  }
  function grid(group: string[], movable = false) {
    const layout = !full ? s.shelf : tab === 2 ? s.shelfTab : s.grid;
    return (
      <div
        className={layout + (movable ? " " + s.sortable : "")}
        data-sorting={sort.dragging || undefined}
      >
        {group.map((key, index) => {
          const target = data.goals?.[key] ?? 0;
          const current = data.scores?.[key] ?? 0;
          return (
            <button
              type="button"
              className={s.badge}
              key={key}
              aria-label={label(key)}
              title={label(key)}
              onClick={() => {
                if (!pending) select(key);
              }}
              {...(movable ? sort.bind(index) : {})}
            >
              {art(key, movable)}
              {full && (
                <>
                  <span>{label(key)}</span>
                  {!data.earned[key] && target > 1 && (
                    <span className={s.caption}>
                      <progress max={target} value={current} />
                      {current} из {target}
                    </span>
                  )}
                </>
              )}
            </button>
          );
        })}
      </div>
    );
  }
  return (
    <div className={s.panel} data-site-tour-anchor={full ? undefined : "achievements"}>
      {!full && (
        <button className={s.title + " " + s.linkTitle} onClick={openPage}>
          Ачивки <span>{count}</span>
          {arrow}
        </button>
      )}
      {full && own && (
        <div className={s.tabs}>
          {tabs.map((t, i) => (
            <button key={t} aria-pressed={i === tab} onClick={() => setTab(i)}>
              {t} · {[Object.keys(badges).length, count, shelf.length][i]}
            </button>
          ))}
        </div>
      )}
      {sortable && (
        <p className={s.hint}>
          Перетащи ачивку за точки<span className={s.keyHint}> или нажми Shift + ← / →</span>.
          {tab !== 2 &&
            visible.length > shelfLimit &&
            ` Первые ${shelfLimit} видны в витрине профиля.`}
        </p>
      )}
      {sortError && <p role="alert">Не удалось сохранить порядок. Попробуй ещё раз.</p>}
      {sort.overlay}
      {!!publicKeys.length && grid(publicKeys, sortable)}
      {!!hidden.length && (
        <>
          <h3 className={s.group}>Скрыты из профиля</h3>
          {grid(hidden)}
        </>
      )}
      {!!locked.length && (
        <>
          <h3 className={s.group}>Ещё не получены</h3>
          {grid(locked)}
        </>
      )}
      {!keys.length && (
        <p className={s.dim}>
          {own
            ? count
              ? "Открой полученную ачивку и добавь её в витрину."
              : "Пройди гайд по сайту, чтобы получить первую ачивку."
            : "Витрина пока пуста."}
        </p>
      )}
      <div className={s.footer}>
        {own && (
          <button
            className={s.link}
            onClick={() => {
              ideaKey.current = null;
              select("idea");
            }}
          >
            <svg
              aria-hidden="true"
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M12 4v16M4 12h16" />
            </svg>
            Предложить ачивку
          </button>
        )}
        {!full && (
          <button className={s.link} onClick={openPage}>
            Все ачивки
          </button>
        )}
      </div>
      {selected && selected !== "idea" && (
        <Overlay title={label(selected)} close={close}>
          <div className={s.detail}>
            {art(selected)}
            <h2>{label(selected)}</h2>
            {reason && <p>{reason}</p>}
            {awarded ? (
              <>
                <span className={s.dim}>
                  {"Получена "}
                  {new Date(awarded).toLocaleDateString("ru-RU", {
                    day: "numeric",
                    month: "long",
                    year: "numeric",
                  })}
                </span>
                {own && (
                  <div className={s.tools}>
                    {shown && (
                      <button
                        className={w.button}
                        disabled={busy}
                        onClick={() => void change("hide")}
                      >
                        Скрыть из профиля
                      </button>
                    )}
                    {!shown && (
                      <button
                        className={w.button + " " + w.primary}
                        disabled={busy}
                        onClick={() => void change("show")}
                      >
                        В витрину
                      </button>
                    )}
                  </div>
                )}
              </>
            ) : (
              goal > 1 && (
                <>
                  <progress className={s.progress} value={score} max={goal} />
                  <span>
                    {score} из {goal}
                  </span>
                </>
              )
            )}
            {error && <p role="alert">{error}</p>}
          </div>
        </Overlay>
      )}
      {selected === "idea" && (
        <Overlay title="Предложить ачивку" close={close}>
          {receipt ? (
            <div className={s.detail}>
              <h2>Идея отправлена</h2>
              <p>{receipt}</p>
              <button className={w.button} onClick={support}>
                Мои обращения
              </button>
            </div>
          ) : (
            <form
              className={s.form}
              onSubmit={async (e) => {
                e.preventDefault();
                const fields = new FormData(e.currentTarget);
                const title = String(fields.get("title")).trim(),
                  body = String(fields.get("body")).trim();
                if (!title || !body) {
                  setError("Заполни оба поля.");
                  return;
                }
                setBusy(true);
                setError("");
                try {
                  setReceipt(await suggest(title, body, requestKey(ideaKey, { title, body })));
                } catch {
                  setError("Не удалось отправить идею. Попробуй ещё раз.");
                } finally {
                  setBusy(false);
                }
              }}
            >
              <h2>Предложить ачивку</h2>
              <p className={s.dim}>
                Идея попадёт в очередь «Предложения ачивок». Статус можно посмотреть в «Моих
                обращениях».
              </p>
              <label>
                Название
                <input
                  name="title"
                  placeholder="Например, «Душа команды»"
                  required
                  maxLength={100}
                />
              </label>
              <label>
                За что её выдавать?
                <textarea name="body" required rows={4} maxLength={2000} />
              </label>
              {error && <p role="alert">{error}</p>}
              <button className={w.button + " " + w.primary} disabled={busy}>
                {busy ? "Отправляем…" : "Отправить идею"}
              </button>
            </form>
          )}
        </Overlay>
      )}
    </div>
  );
}
