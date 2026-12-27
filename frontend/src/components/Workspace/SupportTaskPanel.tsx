import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { supportApi } from "../../utils/api/support.api";
import { canRetainData } from "../../utils/api/request";
import { useWorkspaceActions } from "../../utils/hooks/useWorkspace";
import { ActionForm } from "./ActionForm";
import { text } from "./formValues";
import { MarkdownContent } from "./MarkdownContent";
import { Card } from "./WorkspaceUI";
import { displayDate } from "../../utils/dates";
import { moscowInput, toUtc } from "../../utils/dates";
import type { Task } from "../../utils/api/contract";
import s from "./Workspace.module.css";

function Screenshot({
  taskId,
  index,
  multiple,
}: {
  taskId: string;
  index: number;
  multiple: boolean;
}) {
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);
  const label = multiple ? `Скриншот ${index + 1}` : "Скриншот обращения";
  useEffect(() => {
    const controller = new AbortController();
    let address: string | undefined;
    // A native image request cannot send the tab's X-Session-Context.
    void supportApi
      .screenshot(taskId, index, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        if (blob.type !== "image/png") throw Error("Expected a PNG screenshot");
        address = URL.createObjectURL(blob);
        setUrl(address);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => {
      controller.abort();
      if (address) URL.revokeObjectURL(address);
    };
  }, [taskId, index]);
  if (failed) return <span className={s.muted}>{label} недоступен.</span>;
  if (!url)
    return (
      <span className={s.muted} role="status">
        Загружаем скриншот…
      </span>
    );
  return (
    <a
      className={s.supportScreenshot}
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`Увеличить: ${label}`}
    >
      <img src={url} loading="lazy" decoding="async" alt={label} onError={() => setFailed(true)} />
    </a>
  );
}

function useSupportTask(taskId: string) {
  const query = useQuery({
    queryKey: ["supportTask", taskId],
    queryFn: () => supportApi.task(taskId),
  });
  return !query.error || canRetainData(query.error) ? query.data : undefined;
}

export function SupportReportDetails({ taskId }: { taskId: string }) {
  const current = useSupportTask(taskId);
  if (!current?.can_triage) return null;
  const count = current.screenshot_count ?? Number(current.has_screenshot);
  if (current.diagnostics_expired)
    return <p className={s.muted}>Срок хранения технической информации истёк.</p>;
  const diagnostics = current.diagnostics;
  if (!diagnostics && !count) return null;
  return (
    <>
      {count > 0 && (
        <div className={s.stack} aria-label="Скриншоты обращения">
          {Array.from({ length: count }, (_, index) => (
            <Screenshot
              key={`${taskId}:${index}`}
              taskId={taskId}
              index={index}
              multiple={count > 1}
            />
          ))}
        </div>
      )}
      {diagnostics && (
        <details className={s.disclosure}>
          <summary>Техническая информация</summary>
          <dl>
            <div>
              <dt>Страница</dt>
              <dd>
                <code>{diagnostics.route}</code>
              </dd>
            </div>
            <div>
              <dt>Версия сайта</dt>
              <dd>
                <code>{diagnostics.version}</code>
              </dd>
            </div>
            <div>
              <dt>Размер окна</dt>
              <dd>
                {diagnostics.width} × {diagnostics.height}
              </dd>
            </div>
          </dl>
          <pre className={s.supportTrace}>
            {JSON.stringify({ screen: diagnostics.screen, events: diagnostics.events }, null, 2)}
          </pre>
        </details>
      )}
    </>
  );
}

export function SupportTaskPanel({ task }: { task: Task }) {
  const taskId = task.task_id;
  const current = useSupportTask(taskId);
  const { perform, refresh } = useWorkspaceActions();
  if (!current?.can_triage) return null;
  return (
    <Card title={current.kind === "achievement" ? "Предложения ачивок" : "Поддержка сайта"}>
      <p className={s.muted}>
        Внутренние заметки видят сотрудники поддержки. Ответ пользователю напишите обычным
        комментарием.
      </p>
      <ActionForm
        fields={[
          {
            name: "deadline",
            label: "Дедлайн поддержки, МСК — необязательно",
            type: "datetime-local",
            value: task.deadline_at ? moscowInput(task.deadline_at) : "",
          },
        ]}
        revision={task.revision}
        record={`task:${taskId}`}
        onConflict={refresh}
        submitLabel="Сохранить срок"
        onSubmit={async (values, revision) =>
          perform(() =>
            supportApi.deadline(
              taskId,
              text(values, "deadline") ? toUtc(text(values, "deadline")) : null,
              revision!,
            ),
          )
        }
      />
      <section>
        <h3>Внутренние заметки</h3>
        {current.notes.map((note) => (
          <article key={note.note_id}>
            <time dateTime={note.created_at}>{displayDate(note.created_at)}</time>
            <MarkdownContent body={note.body} />
          </article>
        ))}
        <ActionForm
          resetOnSuccess
          fields={[{ name: "body", label: "Внутренняя заметка", type: "textarea", required: true }]}
          submitLabel="Добавить внутреннюю заметку"
          onSubmit={async (values) => {
            await perform(() => supportApi.note(taskId, text(values, "body")));
          }}
        />
      </section>
    </Card>
  );
}
