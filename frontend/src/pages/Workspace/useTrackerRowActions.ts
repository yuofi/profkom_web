import type { KeyboardEvent, MouseEvent } from "react";
import { useNavigate } from "react-router-dom";
import type { Task } from "../../utils/api/contract";
import { getTaskRoute } from "../../utils/routes";
import { can } from "../../utils/session";
import { useTaskPrefetch } from "../../utils/routePrefetch";

const rowAction =
  "a,button,input,select,textarea,label,summary,dialog,[role='dialog'],[data-row-action]";
function interactive(target: EventTarget | null) {
  return target instanceof Element && !!target.closest(rowAction);
}

export function useTrackerRowActions() {
  const navigate = useNavigate();
  // Resting on the task's own link counts; on another control of the row (a person's chip,
  // the star, the status menu) it is meant for that control and starts nothing.
  const prefetchTask = useTaskPrefetch(
    (target) =>
      interactive(target) && !(target instanceof Element && target.closest('a[href^="/tasks/"]')),
  );
  const open = (event: MouseEvent<HTMLTableRowElement>, task: Task) => {
    if (interactive(event.target) || window.getSelection()?.toString()) return;
    const route = getTaskRoute(task);
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.button === 1)
      window.open(route, "_blank", "noopener,noreferrer");
    else if (event.button === 0) navigate(route);
  };
  const openKeyboard = (event: KeyboardEvent<HTMLTableRowElement>, task: Task) => {
    if (event.target === event.currentTarget && ["Enter", " "].includes(event.key)) {
      event.preventDefault();
      navigate(getTaskRoute(task));
    }
  };

  function onClosed(saved: Task) {
    if (can(saved, "view_assessment_inputs")) navigate(`${getTaskRoute(saved)}?kkr=1`);
  }

  return { prefetchTask, open, openKeyboard, onClosed };
}
