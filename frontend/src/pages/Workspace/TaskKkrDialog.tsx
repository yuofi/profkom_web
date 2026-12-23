import { useQuery } from "@tanstack/react-query";
import { UnifiedKkrEditor } from "../../components/Workspace/UnifiedKkrEditor";
import { UnsavedChangesScope } from "../../components/Workspace/UnsavedChanges";
import { QueryState } from "../../components/Workspace/WorkspaceUI";
import type { Task } from "../../utils/api/contract";
import { tasksApi } from "../../utils/api/tasks.api";
import { TrackerTaskDialog } from "./TrackerTaskDialog";
import s from "./TrackerTaskDetail.module.css";

export function TaskKkrDialog({ taskId, task, onClose }: { taskId: string; task?: Task; onClose: () => void }) {
  const detail = useQuery({ queryKey: ["tasks", taskId], queryFn: () => tasksApi.get(taskId), enabled: !task });
  const current = task ?? detail.data;
  return <UnsavedChangesScope>
    <TrackerTaskDialog title="Учёт работы и ККР" onClose={onClose} className={s.kkrDialog}>
      <QueryState loading={!task && detail.isLoading} error={task ? null : detail.error} retry={() => void detail.refetch()}>
        {current && <UnifiedKkrEditor task={current} onClose={onClose} />}
      </QueryState>
    </TrackerTaskDialog>
  </UnsavedChangesScope>;
}
