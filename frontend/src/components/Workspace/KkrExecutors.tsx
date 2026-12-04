import { useEffect, useId, useRef, useState } from "react";
import type { AccountingRow } from "../../utils/api/kkr.api";
import { formatHours, parseHours } from "../../utils/kkrAccounting";
import { metricValue } from "../../pages/Workspace/seasonAnalyticsView";
import { moscowInput, toUtc } from "../../utils/dates";
import { UserChip } from "./UserChip";
import k from "./KkrExecutors.module.css";
import w from "./Workspace.module.css";

type Evaluation = Exclude<AccountingRow["evaluation"], null>;
interface Props {
  rows: AccountingRow[];
  scores: ReadonlyMap<string, number | null>;
  disabled: boolean;
  historical?: { min: string; max: string };
  onPatch: (id: string, values: Partial<AccountingRow>) => void;
  onFill?: (hours: number, evaluation: Evaluation) => void;
}

/** The four evaluations: −1 and 0 are «не выполнено», 1 and 1,5 «зачтено». */
const evaluations: { value: Evaluation; label: string; done: boolean }[] = [
  { value: -1, label: "−1", done: false }, { value: 0, label: "0", done: false },
  { value: 1, label: "1", done: true }, { value: 1.5, label: "1,5", done: true },
];

/**
 * One row per executor under the shared headers. A narrow window stacks the editable fields.
 * The score belongs to the displayed draft and is supplied by the accounting API.
 */
export function KkrExecutors({ rows, scores, disabled, historical, onPatch, onFill }: Props) {
  const [hoursRevision, setHoursRevision] = useState(0);
  return <div className={k.executors}>
    {onFill && rows.length > 1 && <FillExecutors count={rows.filter(row => !row.excluded).length} disabled={disabled} onFill={(hours, evaluation) => {
      onFill(hours, evaluation);
      // Replace any unfinished hours text, even when the new number matches the old value.
      setHoursRevision(revision => revision + 1);
    }} />}
    <div className={k.head} aria-hidden="true"><span>Исполнитель</span><span>Часы</span><span>Оценка</span><span>Комментарий</span><span>Учёт</span><span>ККР</span></div>
    <ul aria-label="Исполнители">{rows.map(row => <Executor key={row.assignment_id} row={row} score={scores.get(row.assignment_id) ?? null} disabled={disabled} historical={historical} onPatch={onPatch} hoursRevision={row.excluded ? 0 : hoursRevision} />)}</ul>
  </div>;
}

const plural = new Intl.PluralRules("ru");

function FillExecutors({ count, disabled, onFill }: { count: number; disabled: boolean; onFill: NonNullable<Props["onFill"]> }) {
  const heading = useId();
  const [draftHours, setDraftHours] = useState("");
  const [evaluation, setEvaluation] = useState<Evaluation | null>(null);
  const [status, setStatus] = useState("");
  const hours = parseHours(draftHours);
  const executorWord = plural.select(count) === "one" ? "исполнителю" : "исполнителям";
  const blocked = disabled || count === 0 || hours == null || evaluation == null;
  const apply = () => {
    if (blocked || hours == null || evaluation == null) return;
    onFill(hours, evaluation);
    setStatus("Значения подставлены. При необходимости поправьте отдельные строки.");
  };
  return <section className={k.bulk} aria-labelledby={heading}>
    <h3 id={heading}>Заполнить всем</h3>
    <div className={k.bulkFields}>
      <label className={w.field}>Часы
        <input aria-label="Часы для всех" type="text" inputMode="decimal" autoComplete="off" value={draftHours} disabled={disabled}
          onChange={event => { setDraftHours(hoursText(event.target.value)); setStatus(""); }}
          onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); apply(); } }} />
      </label>
      <div className={k.bulkEvaluation}>
        <span aria-hidden="true">Оценка</span>
        <EvaluationInput label="Оценка для всех" value={evaluation} disabled={disabled} onChange={value => { setEvaluation(value); setStatus(""); }} />
      </div>
      <button type="button" className={w.button} disabled={blocked} onClick={apply}>Применить к {count} {executorWord}</button>
    </div>
    <p role="status">{status || "Часы и оценка подставятся всем, кто участвует в учёте. Затем можно поправить отдельные строки."}</p>
  </section>;
}

function Executor({ row, score, disabled, historical, onPatch, hoursRevision }: Omit<Props, "rows" | "scores" | "onFill"> & { row: AccountingRow; score: number | null; hoursRevision: number }) {
  const name = row.assignee.display_name, off = disabled || row.excluded;
  const patch = (values: Partial<AccountingRow>) => onPatch(row.assignment_id, values);
  return <li className={k.row} data-excluded={row.excluded || undefined}>
    <div className={k.who}><UserChip user={row.assignee} />{!row.is_current && <small>Прежний исполнитель</small>}</div>
    <label className={k.hours} data-disabled={off || undefined}>
      <HoursInput key={hoursRevision} value={row.hours} label={`Часы: ${name}`} disabled={off} required={!row.excluded} onChange={hours => patch({ hours })} />
      <span aria-hidden="true">ч</span>
    </label>
    <div className={k.evaluation}>
      <EvaluationInput label={`Оценка: ${name}`} value={row.evaluation} required={!row.excluded} disabled={off} onChange={evaluation => patch({ evaluation })} />
      <div className={k.caption} aria-hidden="true"><span>не выполнено</span><span>зачтено</span></div>
    </div>
    <label className={k.comment}>
      <span className={k.mobileLabel}>Комментарий</span>
      <span className={k.commentBox} data-comment={row.comment ?? ""}>
        <textarea rows={1} aria-label={`Комментарий: ${name}`} value={row.comment ?? ""} readOnly={disabled}
          onChange={event => patch({ comment: event.target.value })} />
      </span>
    </label>
    <label className={k.exclude}>
      <input type="checkbox" aria-label={`Исключить: ${name}`} disabled={disabled} checked={row.excluded} onChange={event => patch({ excluded: event.target.checked })} />
      Исключить
    </label>
    <div className={k.score}>
      <span className={k.mobileLabel} aria-hidden="true">ККР</span>
      <output aria-label={`ККР: ${name}`}>{metricValue(score === 0 ? 0 : score)}</output>
    </div>
    {historical && !row.excluded && (row.evaluation === 1 || row.evaluation === 1.5) && <label className={`${w.field} ${k.completion}`}>
      Фактическое завершение, МСК
      <input type="datetime-local" aria-label={`Фактическое завершение: ${name}`} disabled={off} required
        min={moscowInput(historical.min)} max={moscowInput(historical.max)}
        value={row.effective_completed_at ? moscowInput(row.effective_completed_at) : ""}
        onChange={event => patch({ effective_completed_at: event.target.value ? toUtc(event.target.value) : null })} />
    </label>}
  </li>;
}

function EvaluationInput({ label, value, disabled, required = false, onChange }: { label: string; value: Evaluation | null; disabled: boolean; required?: boolean; onChange: (value: Evaluation) => void }) {
  const name = useId();
  return <div className={k.choices} role="radiogroup" aria-label={label} aria-required={required}>
    {evaluations.map(option => <label key={option.value} data-done={option.done || undefined}>
      <input type="radio" name={name} value={option.value} required={required} disabled={disabled}
        checked={value === option.value} onChange={() => onChange(option.value)} />
      <span aria-hidden="true">{option.label}</span>
      <span className={k.hidden}>{option.label}, {option.done ? "зачтено" : "не выполнено"}</span>
    </label>)}
  </div>;
}

function hoursText(value: string) {
  const [head, ...tail] = value.replace(/[^\d.,]/g, "").replace(/\./g, ",").split(",");
  return tail.length ? `${head},${tail.join("")}` : head;
}

/** A text field for hours: a comma or a dot, no spin arrows; what is typed stays until it is a number. */
function HoursInput({ value, onChange, label, disabled, required }: { value: number | null; onChange: (value: number | null) => void; label: string; disabled: boolean; required: boolean }) {
  const [text, setText] = useState(() => formatHours(value)), [seen, setSeen] = useState(value), input = useRef<HTMLInputElement>(null);
  // A value from outside (a template, the saved values) replaces the text unless the text already reads as it.
  if (value !== seen) { setSeen(value); if ((parseHours(text) ?? null) !== value) setText(formatHours(value)); }
  // A lone comma is not a number: the form does not send the previous hours under it.
  useEffect(() => { input.current?.setCustomValidity(parseHours(text) === undefined ? "Укажите часы числом, например 2,5" : ""); }, [text]);
  return <input ref={input} type="text" inputMode="decimal" autoComplete="off" placeholder="0" aria-label={label} disabled={disabled} required={required} value={text}
    onChange={event => {
      const next = hoursText(event.target.value), parsed = parseHours(next);
      setText(next);
      onChange(parsed ?? null);
    }}
    onBlur={() => { if (parseHours(text) !== undefined) setText(formatHours(value)); }} />;
}
