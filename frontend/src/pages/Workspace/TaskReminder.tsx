import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ActionForm } from "../../components/Workspace/ActionForm";
import { AnchoredPopover } from "../../components/Workspace/AnchoredPopover";
import { Glyph } from "../../components/Workspace/WorkspaceUI";
import { tasksApi } from "../../utils/api/tasks.api";
import { ApiError } from "../../utils/api/request";
import { userMessage } from "../../utils/api/messages";
import { requestKey, type RequestKey } from "../../utils/clientId";
import { displayDate, moscowInput } from "../../utils/dates";
import { TrackerTaskDialog } from "./TrackerTaskDialog";
import w from "../../components/Workspace/Workspace.module.css";
import s from "./TrackerTaskDetail.module.css";

function reminderTime(deadline: string | null, days: number) {
  if (!deadline || !Number.isFinite(Date.parse(deadline)) || !Number.isInteger(days) || days < 1 || days > 90) return null;
  const localDay = moscowInput(deadline).slice(0, 10);
  const reminder = new Date(localDay + "T12:00:00+03:00");
  reminder.setUTCDate(reminder.getUTCDate() - days);
  return reminder.toISOString();
}

export function TaskReminder({ taskId, deadline, canSendNow, canSchedule }: {
  taskId: string; deadline: string | null; canSendNow: boolean; canSchedule: boolean;
}) {
  const [menu, setMenu] = useState(false);
  const [dialog, setDialog] = useState<"now" | "schedule" | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const anchor = useRef<HTMLButtonElement>(null);
  const pending = useRef<RequestKey["current"]>(null);
  const client = useQueryClient();
  const scheduleKey = ["tasks", taskId, "reminder-schedule", deadline] as const;
  const schedule = useQuery({
    queryKey: scheduleKey,
    queryFn: ({ signal }) => tasksApi.reminderSchedule(taskId, signal),
    enabled: canSchedule && (menu || dialog === "schedule"),
  });
  const saved = schedule.data;
  const choose = (next: "now" | "schedule") => {
    anchor.current?.focus();
    setNotice("");
    setError("");
    setMenu(false);
    setDialog(next);
  };
  const save = async (days: number | null, expectedRevision: number) => {
    setBusy(true);
    setError("");
    try {
      const updated = await tasksApi.saveReminderSchedule(taskId, { days_before: days, expected_revision: expectedRevision });
      client.setQueryData(scheduleKey, updated);
      setNotice(days === null ? "Автонапоминание отключено" : "Автонапоминание сохранено");
      setDialog(null);
    } finally { setBusy(false); }
  };
  const disable = async () => {
    if (!saved) return;
    try {
      await save(null, saved.revision);
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) await schedule.refetch();
      setError(userMessage(failure));
    }
  };
  const scheduleLabel = saved?.due_at ? "Изменить автонапоминание" : "Настроить автонапоминание";

  return <div className={w.stack}>
    <div className={w.row}>
      <button ref={anchor} type="button" className={s.subtleButton} aria-haspopup="dialog" aria-expanded={menu}
        onClick={() => setMenu(!menu)}>
        <Glyph name="notifications" />Напомнить исполнителям<Glyph name="expand_more" />
      </button>
      {notice && <span role="status" className={w.muted}>{notice}</span>}
      {canSchedule && saved?.due_at && <span className={w.muted}>Автонапоминание · {displayDate(saved.due_at)} МСК</span>}
    </div>
    <AnchoredPopover open={menu} anchorRef={anchor} label="Напоминания" width={320} onRequestClose={() => setMenu(false)}>
      <div className={w.stack}>
        <button type="button" className={w.button} disabled={!canSendNow} onClick={() => choose("now")}>Напомнить сейчас</button>
        {!canSendNow && <p className={w.muted}>Ручное напоминание доступно, когда есть другие исполнители.</p>}
        {canSchedule && <button type="button" className={w.button} disabled={!deadline} onClick={() => choose("schedule")}>{scheduleLabel}</button>}
        {canSchedule && !deadline && <p className={w.muted}>Для автонапоминания нужен дедлайн.</p>}
        {canSchedule && saved?.sent_at && <p className={w.muted}>Отправлено {displayDate(saved.sent_at)} МСК</p>}
      </div>
    </AnchoredPopover>
    {dialog === "now" && canSendNow && <TrackerTaskDialog title="Напомнить исполнителям" onClose={() => setDialog(null)} busy={busy}>
      <p>Текущие исполнители получат уведомление о задаче.</p>
      <ActionForm fields={[]} submitLabel="Напомнить сейчас" allowExitSave={false}
        actions={<button type="button" className={w.button} disabled={busy} onClick={() => setDialog(null)}>Отмена</button>}
        onSubmit={async () => {
          setBusy(true);
          try {
            await tasksApi.remindAssignees(taskId, requestKey(pending, taskId));
            pending.current = null;
            setNotice("Напоминание отправлено");
            setDialog(null);
          } finally { setBusy(false); }
        }} />
    </TrackerTaskDialog>}
    {dialog === "schedule" && canSchedule && <TrackerTaskDialog title="Автонапоминание" onClose={() => setDialog(null)} busy={busy}>
      {schedule.isPending && <p role="status">Загружаем настройки…</p>}
      {schedule.isError && <div className={w.stack}>
        <p role="alert">{userMessage(schedule.error)}</p>
        <button type="button" className={w.button} onClick={() => void schedule.refetch()}>Повторить</button>
      </div>}
      {saved && <ActionForm
        fields={[{ name: "days_before", label: "За сколько дней до дедлайна", type: "number", min: 1, max: 90, required: true,
          value: String(saved.days_before ?? 2) }]}
        revision={saved.revision} onConflict={schedule.refetch} record={"task-reminder:" + taskId}
        beforeFields={form => {
          const time = reminderTime(deadline, Number(form.values.days_before));
          return time && <p className={w.muted} aria-live="polite">Исполнителям · {displayDate(time)} МСК</p>;
        }}
        validateValues={(values): Record<string, string> => {
          const days = Number(values.days_before);
          const time = reminderTime(deadline, days);
          if (!Number.isInteger(days) || days < 1 || days > 90) return { days_before: "Укажите целое число от 1 до 90." };
          if (!time || Date.parse(time) <= Date.now()) return { days_before: "Выберите время отправки в будущем." };
          return {};
        }}
        externalBusy={busy} allowExitSave={false}
        actions={<>
          {saved.due_at && <button type="button" className={w.button} disabled={busy} onClick={() => void disable()}>Отключить</button>}
          <button type="button" className={w.button} disabled={busy} onClick={() => setDialog(null)}>Отмена</button>
        </>}
        onSubmit={async (values, revision) => save(Number(values.days_before), revision ?? saved.revision)}
      />}
      {error && <p role="alert" className={w.error}>{error}</p>}
    </TrackerTaskDialog>}
  </div>;
}
