import { moscowInput } from "../../utils/dates";
import w from "../../components/Workspace/Workspace.module.css";

export function TaskDateField({ name, label, value, allDay, onChange, min, max, end, disabled, error, hint, required }: {
  name: string; label: string; value: string; allDay: boolean; onChange: (value: string, allDay: boolean) => void;
  min?: string; max?: string; end?: boolean; disabled?: boolean; error?: string; hint?: string; required?: boolean;
}) {
  const bound = (date: string | undefined) => date && (allDay ? moscowInput(date).slice(0, 10) : moscowInput(date));
  return <div className={w.field}>
    <label className={w.field}>{label}
      <input name={name} type={allDay ? "date" : "datetime-local"} value={value} min={bound(min)} max={bound(max)}
        disabled={disabled} required={required} aria-invalid={!!error || undefined} aria-describedby={error ? `${name}-error` : hint ? `${name}-hint` : undefined}
        onChange={event => onChange(event.target.value, allDay)} />
      {error ? <small id={`${name}-error`} className={w.fieldError}>{error}</small>
        : hint && <small id={`${name}-hint`} className={w.muted}>{hint}</small>}
    </label>
    <label className={w.checkField}><input type="checkbox" aria-label={`${label} — весь день`} checked={allDay} disabled={disabled}
      onChange={event => onChange(!value ? "" : event.target.checked ? value.slice(0, 10) : `${value}T${end ? "23:59" : "00:00"}`, event.target.checked)} /> Весь день</label>
  </div>;
}
