import { useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { QueryState } from "../../components/Workspace/WorkspaceUI";
import type { Task } from "../../utils/api/contract";
import { kkrApi } from "../../utils/api/kkr.api";
import { accountingCard } from "../../utils/kkrAccounting";
import s from "./TaskAccountingSection.module.css";

const icons = {
  empty: <><rect x="8" y="2.5" width="8" height="4" rx="1.7" /><path d="M7.8 4.5H6a2 2 0 0 0-2 2V19a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6.5a2 2 0 0 0-2-2h-1.8M8.2 13.5l2.4 2.4 5.2-5.3" /></>,
  saved: <><circle cx="12" cy="12" r="9.25" /><path d="m7.9 12.1 2.8 2.9 5.8-6" /></>,
  excluded: <><circle cx="12" cy="12" r="9.25" /><path d="M8 12h8" /></>,
  lock: <><rect x="4.25" y="10" width="15.5" height="11" rx="2.5" /><path d="M7.5 10V7a4.5 4.5 0 1 1 9 0v3M12 14.5v2" /></>,
  open: <path d="M4.5 12h15m-6-6 6 6-6 6" />,
  edit: <path d="M13.5 6.5 17.5 10.5 M4 20l4.7-1.1L20.1 7.5a2.83 2.83 0 0 0-4-4L4.9 14.8 4 20Z" />,
  view: <><path d="M2 12s3.2-7 10-7 10 7 10 7-3.2 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="3" /></>,
};

function Icon({ name }: { name: keyof typeof icons }) {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{icons[name]}</svg>;
}

export function TaskAccountingSection({ task, onOpen }: { task: Task; onOpen: () => void }) {
  const batch = useQuery({ queryKey: ["accounting-batch", task.task_id], queryFn: () => kkrApi.batch(task.task_id) });
  const detailId = useId();
  const card = batch.data && accountingCard(batch.data);
  return <section aria-label="Учёт работы и ККР">
    <QueryState loading={batch.isLoading} error={batch.error} keepDataOnError retry={() => void batch.refetch()}>
      {card && <button type="button" className={s.card} data-state={card.state} onClick={onOpen}
        aria-haspopup="dialog" aria-label={card.action ? `${card.title}. ${card.action}` : card.title}
        aria-describedby={detailId} title={card.action}>
        <span className={s.status}>
          <Icon name={card.state === "readonly" || card.state === "correction" ? "lock" : card.state} />
        </span>
        <span className={s.copy}>
          <strong>{card.title}</strong>
          <small id={detailId}>{card.detail}</small>
        </span>
        <span className={s.action}>
          <Icon name={card.state === "empty" ? "open" : card.state === "readonly" ? "view" : "edit"} />
        </span>
      </button>}
    </QueryState>
  </section>;
}
