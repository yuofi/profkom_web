import { useRef, useState } from "react";
import { ActionForm } from "../../components/Workspace/ActionForm";
import { Glyph } from "../../components/Workspace/WorkspaceUI";
import { tasksApi } from "../../utils/api/tasks.api";
import { requestKey, type RequestKey } from "../../utils/clientId";
import { TrackerTaskDialog } from "./TrackerTaskDialog";
import w from "../../components/Workspace/Workspace.module.css";
import s from "./TrackerTaskDetail.module.css";

export function TaskReminder({ taskId }: { taskId: string }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const pending = useRef<RequestKey["current"]>(null);

  return <div className={w.row}>
    <button type="button" className={s.subtleButton} onClick={() => { setOpen(true); setSent(false); }}>
      <Glyph name="notifications" />Напомнить исполнителям
    </button>
    {sent && <span role="status" className={w.muted}>Напоминание отправлено</span>}
    {open && <TrackerTaskDialog title="Напомнить исполнителям" onClose={() => setOpen(false)} busy={busy}>
      <p>Текущие исполнители получат уведомление о задаче.</p>
      <ActionForm fields={[]} submitLabel="Напомнить сейчас" allowExitSave={false}
        actions={<button type="button" className={w.button} disabled={busy} onClick={() => setOpen(false)}>Отмена</button>}
        onSubmit={async () => {
          setBusy(true);
          try {
            await tasksApi.remindAssignees(taskId, requestKey(pending, taskId));
            pending.current = null;
            setSent(true);
            setOpen(false);
          } finally {
            setBusy(false);
          }
        }} />
    </TrackerTaskDialog>}
  </div>;
}
