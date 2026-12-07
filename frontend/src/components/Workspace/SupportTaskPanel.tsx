import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { supportApi } from "../../utils/api/support.api";
import { canRetainData } from "../../utils/api/request";
import { useWorkspaceActions } from "../../utils/hooks/useWorkspace";
import { ActionForm } from "./ActionForm";
import { text } from "./formValues";
import { MarkdownContent } from "./MarkdownContent";
import { Card, QueryState } from "./WorkspaceUI";
import { displayDate } from "../../utils/dates";
import { moscowInput, toUtc } from "../../utils/dates";
import type { Task } from "../../utils/api/contract";
import s from "./Workspace.module.css";

function Screenshot({ taskId, index, multiple }: { taskId: string; index: number; multiple: boolean }) {
  const [open, setOpen] = useState(false), picture = useRef<HTMLImageElement>(null);
  // The attached image never changes: it is read once per opening of the ticket, not polled (PF-22).
  const query = useQuery({ queryKey: ["supportTask", taskId, "screenshot", index], queryFn: () => supportApi.screenshot(taskId, index), enabled: open, gcTime: 0, staleTime: Infinity });
  const blob = !query.error ? query.data : undefined;
  useEffect(() => {
    const element = picture.current;
    if (!blob || !open || !element) return;
    const address = URL.createObjectURL(blob);element.src = address;
    return () => { element.removeAttribute("src");URL.revokeObjectURL(address); };
  }, [blob, open]);
  const number = multiple ? ` ${index + 1}` : "";
  return <div><button className={s.button} type="button" onClick={() => setOpen(value => !value)}>{open ? "Скрыть изображение" + number : "Открыть приложенное изображение" + number}</button>{open && <QueryState loading={query.isLoading} error={query.error}>{blob && <img ref={picture} alt={"Приложенное изображение обращения" + number} style={{ maxWidth: "100%", maxHeight: 600, objectFit: "contain" }} />}</QueryState>}</div>;
}

function useSupportTask(taskId: string) {
  const query = useQuery({ queryKey: ["supportTask", taskId], queryFn: () => supportApi.task(taskId) });
  return !query.error || canRetainData(query.error) ? query.data : undefined;
}

export function SupportReportDetails({ taskId }: { taskId: string }) {
  const current = useSupportTask(taskId);
  if (!current?.can_triage) return null;
  const count = current.screenshot_count ?? Number(current.has_screenshot);
  if (current.diagnostics_expired) return <p className={s.muted}>Срок хранения технической информации истёк.</p>;
  const diagnostics = current.diagnostics;
  if (!diagnostics && !count) return null;
  return <section className={s.stack} aria-label="Техническая информация">
    <h3>Техническая информация</h3>
    {diagnostics && <>
      <dl>
        <div><dt>Страница</dt><dd><code>{diagnostics.route}</code></dd></div>
        <div><dt>Версия сайта</dt><dd><code>{diagnostics.version}</code></dd></div>
        <div><dt>Размер окна</dt><dd>{diagnostics.width} × {diagnostics.height}</dd></div>
      </dl>
      <details><summary>Действия и коды ошибок</summary>
        <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 300, overflow: "auto" }}>{JSON.stringify({ screen: diagnostics.screen, events: diagnostics.events }, null, 2)}</pre>
      </details>
    </>}
    {Array.from({ length: count }, (_, index) => <Screenshot key={index} taskId={taskId} index={index} multiple={count > 1} />)}
  </section>;
}

export function SupportTaskPanel({ task }: { task: Task }) {
  const taskId = task.task_id;
  const current = useSupportTask(taskId);
  const { perform, refresh } = useWorkspaceActions();
  if (!current?.can_triage) return null;
  return <Card title="Поддержка сайта">
    <p className={s.muted}>Внутренние заметки видят сотрудники поддержки. Ответ пользователю напишите обычным комментарием.</p>
    <ActionForm fields={[{ name: "deadline", label: "Дедлайн поддержки, МСК — необязательно", type: "datetime-local", value: task.deadline_at ? moscowInput(task.deadline_at) : "" }]} revision={task.revision} record={`task:${taskId}`} onConflict={refresh} submitLabel="Сохранить срок" onSubmit={async (values, revision) => perform(() => supportApi.deadline(taskId, text(values, "deadline") ? toUtc(text(values, "deadline")) : null, revision!))} />
    <section><h3>Внутренние заметки</h3>{current.notes.map(note => <article key={note.note_id}><time dateTime={note.created_at}>{displayDate(note.created_at)}</time><MarkdownContent body={note.body} /></article>)}
      <ActionForm resetOnSuccess fields={[{ name: "body", label: "Внутренняя заметка", type: "textarea", required: true }]} submitLabel="Добавить внутреннюю заметку" onSubmit={async values => { await perform(() => supportApi.note(taskId, text(values, "body"))); }} />
    </section>
  </Card>;
}
