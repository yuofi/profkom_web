import { useEffect, useRef, useState } from "react";
import { Glyph } from "../../components/Workspace/WorkspaceUI";
import { isBackdropClick, useModalDialog } from "../../components/Workspace/useModalDialog";
import { directoryApi, type ContactColumn } from "../../utils/api/directory.api";
import type { ContactSummary } from "../../utils/api/types";
import { userMessage } from "../../utils/api/messages";
import { personName } from "../../utils/personName";
import s from "../../components/Workspace/Workspace.module.css";
import d from "../../components/Workspace/ContactDialog.module.css";
import c from "./ContactExport.module.css";

const columns: Record<ContactColumn, string> = {
  name: "ФИО", group_number: "Группа", blocks: "Блоки", email: "Почта", tg: "Telegram", vk: "VK",
};
const fields = Object.keys(columns) as ContactColumn[];

export function ContactExport({ people }: { people: ContactSummary[] }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={s.row}>
      <button type="button" className={s.button} disabled={!people.length} onClick={() => setOpen(true)}>
        Экспорт контактов · {people.length}
      </button>
      {open && <ExportDialog people={people} close={() => setOpen(false)} />}
    </div>
  );
}

function ExportDialog({ people, close }: { people: ContactSummary[]; close: () => void }) {
  const ref = useModalDialog();
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const [selected, setSelected] = useState(() => new Set(people.map(person => person.user_id)));
  const [mode, setMode] = useState<"copy" | "xlsx">("copy");
  const [column, setColumn] = useState<ContactColumn>("email");
  const [sheet, setSheet] = useState<ContactColumn[]>(fields);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [manual, setManual] = useState("");
  const normalize = (text: string) => text.toLowerCase().replaceAll("ё", "е");
  const displayName = (person: ContactSummary) => [personName(person), person.patronymic].filter(Boolean).join(" ");
  const shown = people.filter(person => normalize(displayName(person) + " " + person.group_number).includes(normalize(query.trim())));
  const allShown = shown.length > 0 && shown.every(person => selected.has(person.user_id));
  function clear() { setNotice(""); setError(""); setManual(""); }
  function toggle(rows: ContactSummary[], checked: boolean) {
    clear();
    const next = new Set(selected);
    for (const person of rows) {
      if (checked) next.add(person.user_id); else next.delete(person.user_id);
    }
    setSelected(next);
  }
  async function collect() {
    if (busy) return;
    clear();
    setBusy(true);
    const ids = people.filter(person => selected.has(person.user_id)).map(person => person.user_id);
    controller.current = new AbortController();
    const { signal } = controller.current;
    try {
      if (mode === "xlsx") {
        const blob = await directoryApi.exportContacts(ids, sheet, signal);
        if (signal.aborted) return;
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "contacts.xlsx";
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setNotice("Файл подготовлен.");
      } else {
        const { values } = await directoryApi.copyColumn(ids, column, signal);
        if (signal.aborted) return;
        if (!values.length) { setNotice("У выбранных людей это поле пустое."); return; }
        const text = values.join(column === "tg" || column === "vk" ? " " : "; ");
        try {
          await navigator.clipboard.writeText(text);
          setNotice(`Скопировано ${values.length} из ${ids.length}.` + (values.length < ids.length ? " Пустые значения пропущены." : ""));
        } catch {
          setManual(text);
          setNotice("Скопируйте текст вручную.");
        }
      }
    } catch (reason) {
      if (!signal.aborted) setError(userMessage(reason));
    } finally { if (!signal.aborted) setBusy(false); }
  }
  return (
    <dialog ref={ref} className={d.dialog} aria-labelledby="export-heading"
      onCancel={close} onClick={event => { if (isBackdropClick(event)) close(); }}>
      <header className={d.header}>
        <h2 id="export-heading">Экспорт контактов</h2>
        <button type="button" className={d.close} aria-label="Закрыть экспорт" onClick={close}><Glyph name="close" /></button>
      </header>
      <fieldset className={c.body} disabled={busy}>
        <details className={c.people}>
          <summary>Выбрано {selected.size} из {people.length}<span>Выбрать людей</span></summary>
          <div className={c.search}>
            <input type="search" aria-label="Поиск по найденным контактам" placeholder="Имя или группа"
              value={query} onChange={event => setQuery(event.target.value)} />
            <button type="button" className={s.linkButton} disabled={!shown.length} onClick={() => toggle(shown, !allShown)}>
              {allShown ? "Снять выбор" : "Выбрать всех"} · {shown.length}
            </button>
          </div>
          {query && <small>Поиск не снимает отметки с остальных участников.</small>}
          <div className={c.list}>
            {shown.map(person => <label key={person.user_id}>
              <input type="checkbox" checked={selected.has(person.user_id)} onChange={event => toggle([person], event.target.checked)} />
              {displayName(person)} <small>{person.group_number}</small>
            </label>)}
            {!shown.length && <span>Совпадений нет</span>}
          </div>
        </details>
        <div className={c.switcher} role="group" aria-label="Способ выгрузки">
          <button type="button" aria-pressed={mode === "copy"} onClick={() => { clear(); setMode("copy"); }}>Копировать</button>
          <button type="button" aria-pressed={mode === "xlsx"} onClick={() => { clear(); setMode("xlsx"); }}>Excel</button>
        </div>
        <div className={c.columns} role="group" aria-label="Поля выгрузки">
          {fields.map(key => <label key={key}>
            {mode === "copy"
              ? <input type="radio" name="copy-column" checked={column === key} onChange={() => { clear(); setColumn(key); }} />
              : <input type="checkbox" checked={sheet.includes(key)} onChange={event => {
                clear();
                setSheet(fields.filter(item => item === key ? event.target.checked : sheet.includes(item)));
              }} />}
            {columns[key]}
          </label>)}
        </div>
        {manual && <textarea readOnly aria-label="Текст для копирования" value={manual} onFocus={event => event.target.select()} />}
        {notice && <span role="status">{notice}</span>}
        {error && <span role="alert">{error}</span>}
        <button type="button" className={`${s.button} ${s.primary}`} disabled={!selected.size || (mode === "xlsx" && !sheet.length)} onClick={collect}>
          {busy ? "Готовим…" : mode === "copy" ? "Скопировать" : "Скачать XLSX"}
        </button>
      </fieldset>
    </dialog>
  );
}
