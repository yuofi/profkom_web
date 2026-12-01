import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ActionForm } from "../../components/Workspace/ActionForm";
import { text } from "../../components/Workspace/formValues";
import { QueryState } from "../../components/Workspace/WorkspaceUI";
import { useWorkspaceActions } from "../../utils/hooks/useWorkspace";
import type { Task } from "../../utils/api/contract";
import { tasksApi } from "../../utils/api/tasks.api";
import { TrackerTaskDialog } from "./TrackerTaskDialog";
import { useTaskFormCommand } from "./taskCommands";
import w from "../../components/Workspace/Workspace.module.css";

export function TrackerTaskMove({ task, onClose }: { task: Task; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const { refresh } = useWorkspaceActions();
  const save = useTaskFormCommand(task.task_id);
  const targets = useQuery({
    queryKey: ["tasks", task.task_id, "move-targets", task.revision],
    queryFn: ({ signal }) => tasksApi.moveTargets(task.task_id, signal),
  });
  const destinations = targets.data ?? [];
  return <TrackerTaskDialog title="Перенести задачу" onClose={onClose} busy={busy}>
    <QueryState loading={targets.isLoading} error={targets.error} retry={() => { void targets.refetch(); }}>
      {destinations.length ? <ActionForm fields={[{
        name: "destination_queue", label: "Новая очередь", type: "select", required: true,
        options: destinations.map(queue => ({ value: queue.queue_id, label: `${queue.key} · ${queue.name}` })),
      }]} revision={task.revision} changeRequired={["destination_queue"]}
        onConflict={refresh} submitLabel="Продолжить" allowExitSave={false}
        confirm={{ label: "Да, перенести", text: values => {
          const queue = destinations.find(item => item.queue_id === text(values, "destination_queue"));
          return <>Вы уверены, что хотите изменить очередь задачи?
            {queue && <><br />{queue.key} · {queue.name}<br />{queue.scope_title}{queue.season_title && ` · ${queue.season_title}`}</>}
          </>;
        } }}
        onSubmit={async (values, expectedRevision) => {
          setBusy(true);
          try {
            const moved = await save(expectedRevision!, expected => tasksApi.move(task.task_id, {
              expected_revision: expected, queue_id: text(values, "destination_queue"),
            }));
            onClose();
            return moved;
          } finally { setBusy(false); }
        }}>
        <p className={w.muted}>У задачи будет новый ключ. Прежняя ссылка продолжит работать. Доступ к задаче будет зависеть от правил новой очереди.</p>
      </ActionForm> : targets.data && <p className={w.muted}>Нет доступных очередей для переноса этой задачи.</p>}
    </QueryState>
  </TrackerTaskDialog>;
}
