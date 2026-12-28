import { useState } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { ActionForm } from "../../components/Workspace/ActionForm";
import { text, type Values } from "../../components/Workspace/formValues";
import { QueryState } from "../../components/Workspace/WorkspaceUI";
import { useWorkspaceActions } from "../../utils/hooks/useWorkspace";
import type { Task } from "../../utils/api/contract";
import { seasonsApi } from "../../utils/api/seasons.api";
import { tasksApi, type TaskMoveTarget } from "../../utils/api/tasks.api";
import { TrackerTaskDialog } from "./TrackerTaskDialog";
import { useTaskFormCommand } from "./taskCommands";
import w from "../../components/Workspace/Workspace.module.css";

function moveConfirmation(task: Task, queue: TaskMoveTarget, currentSeason?: string) {
  return (
    <>
      Вы уверены, что хотите изменить очередь задачи?
      <br />
      <strong>
        {queue.key} · {queue.name}
      </strong>
      {queue.scope_title && <> · {queue.scope_title}</>}
      {queue.requires_reason ? (
        <>
          <br />
          Сезон изменится{currentSeason && ` с «${currentSeason}»`} на «{queue.season_title}».
        </>
      ) : (
        queue.season_title && <> · {queue.season_title}</>
      )}
      <br />
      Участники новой очереди увидят задачу и прежние комментарии.
      Участники старой очереди могут потерять доступ.
      {task.task_type !== "backlog" && (
        <>
          <br />
          <strong>ККР задачи сбросится.</strong> Начисленные баллы снимутся.
          {queue.scope_title && " Чтобы учесть работу в новой очереди, заполните ККР заново."}
        </>
      )}
    </>
  );
}

// runTaskCommand refreshes the workspace after saving. Drop the old team's private data
// first, including disabled queries, so a slow or failed reread cannot show the old grades.
function clearMovedAccounting(client: QueryClient, task: Task) {
  const assignments = new Set(task.assignments.map(row => row.assignment_id));
  for (const query of client.getQueryCache().getAll()) {
    const [group, id, taskId] = query.queryKey;
    const batch = group === "accounting-batch" && id === task.task_id;
    const inputs =
      group === "assessments" &&
      typeof id === "string" &&
      (id === "task" ? taskId === task.task_id : assignments.has(id));
    if (!batch && !inputs) continue;
    if (query.getObserversCount()) query.reset();
    else client.getQueryCache().remove(query);
  }
}

export function TrackerTaskMove({ task, onClose }: { task: Task; onClose: () => void }) {
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const { refresh } = useWorkspaceActions();
  const save = useTaskFormCommand(task.task_id);
  const targets = useQuery({
    queryKey: ["tasks", task.task_id, "move-targets", task.revision],
    queryFn: ({ signal }) => tasksApi.moveTargets(task.task_id, signal),
  });
  const destinations = targets.data ?? [];
  const seasons = useQuery({
    queryKey: ["seasons"],
    queryFn: seasonsApi.list,
    refetchOnMount: false,
  });
  const currentSeason = seasons.data?.items.find((s) => s.season_id === task.season_id)?.title;
  const selected = (values: Values) =>
    destinations.find((item) => item.queue_id === text(values, "destination_queue"));

  async function move(values: Values, revision?: number) {
    const queue = selected(values);
    if (!queue) throw new Error("Выберите доступную очередь.");
    setBusy(true);
    try {
      const moved = await save(revision!, async (expected) => {
        const saved = await tasksApi.move(task.task_id, {
          expected_revision: expected,
          queue_id: queue.queue_id,
          ...(queue.requires_reason && { reason: text(values, "reason") }),
        });
        clearMovedAccounting(client, task);
        return saved;
      });
      onClose();
      return moved;
    } finally {
      setBusy(false);
    }
  }

  return (
    <TrackerTaskDialog title="Перенести задачу" onClose={onClose} busy={busy}>
      <QueryState
        loading={targets.isLoading}
        error={targets.error}
        retry={() => void targets.refetch()}
      >
        {destinations.length ? (
          <ActionForm
            fields={[
              {
                name: "destination_queue",
                label: "Новая очередь",
                type: "select",
                required: true,
                options: destinations.map((queue) => ({
                  value: queue.queue_id,
                  label: `${queue.key} · ${queue.name}` +
                    (queue.requires_reason ? ` · ${queue.season_title}` : ""),
                })),
                onChangeValues: (values) => ({ ...values, reason: "" }),
              },
              {
                name: "reason",
                label: "Причина смены сезона",
                type: "textarea",
                required: true,
                visibleWhen: (values) => !!selected(values)?.requires_reason,
              },
            ]}
            revision={task.revision}
            changeRequired={(values) => selected(values)?.queue_id}
            onConflict={refresh}
            submitLabel="Продолжить"
            allowExitSave={false}
            confirm={{
              label: "Да, перенести",
              text: (values) => {
                const queue = selected(values);
                return queue ? moveConfirmation(task, queue, currentSeason) : null;
              },
            }}
            onSubmit={move}
          >
            <p className={w.muted}>
              Ключ задачи изменится. Статус и прежняя ссылка сохранятся.
              Доступ к задаче будет зависеть от правил новой очереди.
            </p>
          </ActionForm>
        ) : (
          targets.data && <p className={w.muted}>Нет доступных очередей для переноса этой задачи.</p>
        )}
      </QueryState>
    </TrackerTaskDialog>
  );
}
