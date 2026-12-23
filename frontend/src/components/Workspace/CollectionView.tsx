import { requestKey, type RequestKey } from "../../utils/clientId";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Collection } from "../../utils/api/collection.api";
import w from "./Workspace.module.css";
import s from "./Collection.module.css";

const badges: Record<string, [string, string?]> = {
  start: ["Первые шаги","Пройди интерактивный гайд или прочитай гайд по сайту."],
  kkr: ["Теперь всё понятно","Прочитай гайд по ККР."],
  excellent: ["Отличник","Прочитай гайды по сайту, ККР и трекеру. Вместо первого можно пройти интерактивный гайд."],
  online: ["На связи","Подключи бота ВКонтакте и разреши сообщения."],
  first: ["Почин положен","Выполни первую задачу в трекере."],
  reliable: ["Ещё одну — и спать","Выполни 50 задач в трекере."],
  machine: ["Машина","Выполни 100 задач в трекере."],
  delegate: ["Есть минутка?","Поставь другому участнику задачу, которую он выполнит."],
  generator: ["Генератор задач","Поставь другим участникам 25 задач, которые они выполнят."],
  veteran: ["Старожил","Участвуй в работе Профкома 9 сезонов."],
  pension: ["Пенсия","Участвуй в работе Профкома 12 сезонов."],
  master: ["Мастер своего дела","Стань мастером блока."],
  control: ["Всё под контролем","Стань ответственным за подмероприятие."],
  chief: ["Главный по празднику","Стань главоргом мероприятия."],
  bug: ["А вот тут не работает","Сообщи об ошибке. Ачивка появится, когда поддержка закроет тикет."],
  sanitary: ["Санитар сайта","Помоги найти 10 ошибок. Засчитываются закрытые тикеты поддержки."],
  night: ["Ночной дозор"],
  duck: ["Что за утка?"],
  hunter: ["Охотник за пасхалками"],
};
const tabs = ["Все", "Полученные", "В витрине"];
const access = "Скрытая ачивка";
const arrow = <svg aria-hidden="true" width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="m9 5 7 7-7 7"/></svg>;
const lock = <svg aria-hidden="true" width="30%" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="5" y="10" width="14" height="11" rx="3"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3"/></svg>;

function Overlay({ title, children, close }: {title:string; children:ReactNode; close:()=>void}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return <dialog aria-label={title} className={s.dialog} ref={ref} onCancel={event=>{ event.preventDefault(); close(); }}
    onClick={e => { if(e.target === e.currentTarget && !e.currentTarget.matches(":hover")) close(); }}>
    <button className={s.close} aria-label="Закрыть" onClick={close}>
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="m5 5 14 14M5 19 19 5"/></svg>
    </button>
    {children}
  </dialog>;
}

type Props = {
  data: Collection;
  own: boolean;
  full: boolean;
  openPage: () => void;
  save: (kind:string, key:string) => Promise<void>;
  suggest: (title:string, body:string, token:string) => Promise<string>;
  support: () => void;
};
export function CollectionView({data, own, full, openPage, save, suggest, support}: Props) {
  const [tab, setTab] = useState(0);
  const [selected, select] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState("");
  const ideaKey: RequestKey = useRef(null);
  const count = Object.keys(data.earned).length;
  const shelf = data.visible.slice(0,12);
  const keys = !full || tab === 2 ? shelf : !own ? data.visible
    : Object.keys(badges).filter(key => !tab || data.earned[key]);
  const close = () => { if (!busy) {select("");setError("");setReceipt("");} };
  const secret = (key:string) => !badges[key][1] && !data.earned[key];
  const label = (key:string) => secret(key) ? access : badges[key][0];
  const art = (key:string) => secret(key) ? <span className={s.art+" "+s.unknown}>{lock}</span>
    : <span className={s.art+(!data.earned[key] ? " "+s.held : "")}><img alt="" src={"/achievements/"+key+".jpg"} draggable={false}/></span>;
  const reason = badges[selected]?.[1];
  const awarded = data.earned[selected];
  const shown = data.visible.includes(selected);
  const goal = data.goals?.[selected] ?? 0;
  const score = data.scores?.[selected] ?? 0;
  async function change(kind:string) {
    setBusy(true);
    try { await save(kind, selected); select(""); }
    catch { setError("Не удалось обновить витрину. Попробуй ещё раз."); }
    finally { setBusy(false); }
  }
  return <div className={s.panel}>
    {!full && <button className={s.title+" "+s.linkTitle} onClick={openPage}>Ачивки <span>{count}</span>{arrow}</button>}
    {full && own && <div className={s.tabs}>{tabs.map((t,i) => <button key={t} aria-pressed={i===tab} onClick={()=>setTab(i)}>{t} · {[Object.keys(badges).length,count,shelf.length][i]}</button>)}</div>}
    {keys.length ? <div className={full ? s.grid : s.shelf}>
      {keys.map(key => <button type="button" className={s.badge} key={key} aria-label={label(key)}
        title={label(key)} onClick={() => select(key)}>
        {art(key)}
        {full && <><span>{label(key)}</span>
        {!data.earned[key] && (data.goals?.[key] ?? 0)>1 && <span className={s.caption}>{data.scores?.[key]} из {data.goals?.[key]}</span>}</>}
      </button>)}
    </div> : <p className={s.dim}>{own ? count ? "Открой полученную ачивку и добавь её в витрину." : "Пройди гайд по сайту, чтобы получить первую ачивку." : "Витрина пока пуста."}</p>}
    <div className={s.footer}>
      {own && <button className={s.link} onClick={()=>{ideaKey.current=null;select("idea");}}>
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 4v16M4 12h16"/></svg>Предложить ачивку</button>}
      {!full && <button className={s.link} onClick={openPage}>Все ачивки</button>}
    </div>
    {selected && selected !== "idea" && <Overlay title={label(selected)} close={close}><div className={s.detail}>
      {art(selected)}<h2>{label(selected)}</h2>
      {reason && <p>{reason}</p>}
      {awarded ? <><span className={s.dim}>Получена {new Date(awarded).toLocaleDateString("ru-RU",{day:"numeric",month:"long",year:"numeric"})}</span>
        {own && <div className={s.tools}>
          {shown && <button className={w.button} disabled={busy} onClick={()=>void change("hide")}>Скрыть из профиля</button>}
          {(!shown || data.visible[0] !== selected) && <button className={w.button+" "+w.primary} disabled={busy} onClick={()=>void change(shown?"pin":"show")}>{shown?"Поставить первой":"В витрину"}</button>}
        </div>}</> : goal>1 && <><progress className={s.progress} value={score} max={goal}/><span>{score} из {goal}</span></>}
      {error && <p role="alert">{error}</p>}
    </div></Overlay>}
    {selected==="idea" && <Overlay title="Предложить ачивку" close={close}>
      {receipt ? <div className={s.detail}><h2>Идея отправлена</h2><p>{receipt}</p><button className={w.button} onClick={support}>Мои обращения</button></div>
        : <form className={s.form} onSubmit={async e=>{
          e.preventDefault();
          const fields=new FormData(e.currentTarget);
          const title=String(fields.get("title")).trim(), body=String(fields.get("body")).trim();
          if (!title || !body) { setError("Заполни оба поля.");return; }
          setBusy(true);setError("");
          try { setReceipt(await suggest(title,body,requestKey(ideaKey,{title,body}))); }
          catch { setError("Не удалось отправить идею. Попробуй ещё раз."); }
          finally { setBusy(false); }
        }}>
          <h2>Предложить ачивку</h2>
          <p className={s.dim}>Идею рассмотрит мастер IT. Статус можно посмотреть в «Моих обращениях».</p>
          <label>Название<input name="title" placeholder="Например, «Душа команды»" required maxLength={100}/></label>
          <label>За что её выдавать?<textarea name="body" required rows={4} maxLength={2000}/></label>
          {error && <p role="alert">{error}</p>}
          <button className={w.button+" "+w.primary} disabled={busy}>{busy?"Отправляем…":"Отправить идею"}</button>
        </form>}
    </Overlay>}
  </div>;
}
