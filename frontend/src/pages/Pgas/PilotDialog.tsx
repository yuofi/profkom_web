import type { ReactNode } from "react";
import { Glyph } from "../../components/Workspace/WorkspaceUI";
import { useModalDialog } from "../../components/Workspace/useModalDialog";
import s from "./Pilot.module.css";
import { message } from "./pilotLabels";
export function Dialog({
  title,
  close,
  children,
  error,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  error?: unknown;
}) {
  const ref = useModalDialog();
  return (
    <dialog className={s.dialog} aria-label={title} ref={ref} onCancel={close}>
      <div className={s.between}>
        <h2>{title}</h2>
        <button className={s.icon} onClick={close} aria-label="Закрыть">
          <Glyph name="close" />
        </button>
      </div>
      {error != null && <p role="alert">{message(error)}</p>}
      {children}
    </dialog>
  );
}
