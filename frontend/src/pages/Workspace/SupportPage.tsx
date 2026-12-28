import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { supportApi } from "../../utils/api/support.api";
import { membershipApi } from "../../utils/api/membership.api";
import { canRetainData } from "../../utils/api/request";
import { getTaskQueueRoute, getTaskRoute } from "../../utils/routes";
import { usePeopleOptions, useWorkspaceActions } from "../../utils/hooks/useWorkspace";
import { ActionForm } from "../../components/Workspace/ActionForm";
import { ids, text, type Values } from "../../components/Workspace/formValues";
import { Page, Card, QueryState, Empty, Badge } from "../../components/Workspace/WorkspaceUI";
import { displayDate } from "../../utils/dates";
import { MarkdownContent } from "../../components/Workspace/MarkdownContent";
import s from "../../components/Workspace/Workspace.module.css";

function validateIdea(values: Values): Record<string, string> {
  const errors: Record<string, string> = {};
  if ([...text(values, "title")].length > 100) errors.title = "Название идеи — до 100 символов";
  if ([...text(values, "body")].length > 2000) errors.body = "Описание идеи — до 2 000 символов";
  return errors;
}

function editableTitle({ kind, title }: { kind: string; title: string }) {
  // The collection adds this label after validating the author's title.
  return kind === "achievement" ? title.replace(/^\[Ачивка\] /, "") : title;
}

export function SupportPage() {
  const context = useQuery({ queryKey: ["supportContext"], queryFn: supportApi.context });
  const current = !context.error || canRetainData(context.error) ? context.data : undefined;
  const blocks = useQuery({
    queryKey: ["workspaceBlocks"],
    queryFn: membershipApi.blocks,
    enabled: !!current?.can_configure,
  });
  const people = usePeopleOptions({
      includeNonMembers: true,
      enabled: !!current?.can_manage_staff,
    }),
    { perform, refresh } = useWorkspaceActions();
  const reports = useQuery({
    queryKey: ["supportReports"],
    queryFn: supportApi.reports,
    enabled: !!current?.can_triage,
    refetchInterval: 30000,
  });
  const visibleReports = !reports.error || canRetainData(reports.error) ? reports.data : undefined;
  const mine = useQuery({
    queryKey: ["feedbackMine"],
    queryFn: supportApi.mine,
    refetchInterval: 30000,
  });
  const ownReports = !mine.error || canRetainData(mine.error) ? mine.data : undefined;
  return (
    <Page title="Поддержка сайта" description="Очередь WEBSUPPORT и обращения пользователей.">
      <QueryState loading={context.isLoading} error={context.error}>
        {current && (
          <div className={s.stack}>
            {current.can_triage && current.queue_id && (
              <Link to={getTaskQueueRoute("WEBSUPPORT")}>Открыть очередь WEBSUPPORT</Link>
            )}
            {current.can_triage && current.ideas_queue_id && (
              <Link to={getTaskQueueRoute("ACHIEVEMENTS")}>Предложения ачивок</Link>
            )}
            {!current.configured && (
              <Empty>
                Очередь ещё не подключена. Отправленные обращения сохранены и ожидают настройки.
              </Empty>
            )}
            {current.can_configure && (
              <Card title="Блок поддержки">
                <p>
                  Обеими очередями владеет мастер IT. Если он недоступен, владельцем становится
                  председатель. Выбор блока определяет состав сотрудников.
                </p>
                <QueryState loading={blocks.isLoading} error={blocks.error}>
                  <ActionForm
                    fields={[
                      {
                        name: "block",
                        label: "Блок, отвечающий за поддержку",
                        type: "select",
                        entity: "block",
                        required: true,
                        value: current.block_id ?? "",
                        options: (blocks.data ?? []).map((block) => ({
                          value: block.block_id,
                          label: block.name,
                          block,
                        })),
                      },
                    ]}
                    revision={current.revision}
                    record="support:settings"
                    onConflict={refresh}
                    submitLabel="Сохранить блок поддержки"
                    onSubmit={async (values, revision) =>
                      perform(() => supportApi.configure(text(values, "block"), revision!))
                    }
                  />
                </QueryState>
              </Card>
            )}
            {current.configured && current.can_manage_staff && (
              <Card title="Сотрудники поддержки">
                <p>
                  Мастер выбранного блока и его заместители получают доступ по должности.
                  Дополнительных сотрудников назначают отдельно.
                </p>
                <ActionForm
                  fields={[
                    {
                      name: "staff",
                      label: "Дополнительные сотрудники",
                      type: "multi",
                      entity: "person",
                      value: current.staff_user_ids.map(String),
                      options: people.options,
                    },
                  ]}
                  revision={current.revision}
                  record="support:settings"
                  onConflict={refresh}
                  submitLabel="Сохранить сотрудников"
                  onSubmit={async (values, revision) =>
                    perform(() => supportApi.staff(ids(values, "staff"), revision!))
                  }
                />
              </Card>
            )}
            {current.can_triage ? (
              <section>
                <h2>Обращения</h2>
                <QueryState
                  loading={reports.isLoading}
                  error={reports.error}
                  keepDataOnError={!!visibleReports}
                >
                  {!visibleReports?.items.length && !reports.isLoading && (
                    <Empty>Обращений пока нет.</Empty>
                  )}
                  <div className={s.stack}>
                    {visibleReports?.items.map((report) => (
                      <Card key={report.report_id} title={report.title}>
                        <p className={s.muted}>
                          {report.kind === "bug" ? "Ошибка" : "Предложение"}
                          {" · "}
                          {report.state === "withdrawn"
                            ? "Отозвано"
                            : (report.task_key ?? "Ожидает создания тикета")}
                        </p>
                        <MarkdownContent body={report.body} />
                        {report.contact && <p>Контакт для ответа: {report.contact}</p>}
                        {report.task_id && (
                          <Link
                            to={getTaskRoute({
                              task_id: report.task_id,
                              task_key: report.task_key,
                            })}
                          >
                            Открыть тикет
                          </Link>
                        )}
                      </Card>
                    ))}
                  </div>
                </QueryState>
              </section>
            ) : null}
            <section data-site-tour-anchor="my-reports">
              <h2>Мои обращения</h2>
              <QueryState
                loading={mine.isLoading}
                error={mine.error}
                keepDataOnError={!!ownReports}
              >
                {!ownReports?.items.length && !mine.isLoading && (
                  <Empty>Отправьте обращение кнопкой с жучком на любой странице.</Empty>
                )}
                <div className={s.stack}>
                  {ownReports?.items.map((report) => (
                    <Card key={report.report_id} title={report.title}>
                      <div className={s.badges}>
                        <Badge
                          tone={
                            report.state === "withdrawn"
                              ? "rose"
                              : report.task_id
                                ? "mint"
                                : "yellow"
                          }
                        >
                          {report.state === "withdrawn"
                            ? "Отозвано"
                            : report.task_id
                              ? report.kind === "achievement"
                                ? "Идея отправлена"
                                : "Передано в поддержку"
                              : "Ожидает тикета"}
                        </Badge>
                        <small className={s.muted}>
                          Отправлено {displayDate(report.created_at)}
                        </small>
                      </div>
                      {report.task_id ? (
                        <Link
                          to={getTaskRoute({ task_id: report.task_id, task_key: report.task_key })}
                        >
                          Открыть {report.task_key}
                        </Link>
                      ) : report.state === "withdrawn" ? (
                        <p>Обращение отозвано.</p>
                      ) : (
                        <>
                          <p className={s.muted}>
                            Обращение сохранено и ожидает подключения очереди.
                          </p>
                          <ActionForm
                            fields={[
                              {
                                name: "title",
                                label: "Заголовок обращения",
                                required: true,
                                value: editableTitle(report),
                              },
                              {
                                name: "body",
                                label: "Описание обращения",
                                type: "textarea",
                                required: true,
                                value: report.body,
                              },
                            ]}
                            revision={report.revision}
                            record={`feedback:${report.report_id}`}
                            onConflict={refresh}
                            submitLabel="Дополнить обращение"
                            validateValues={report.kind === "achievement" ? validateIdea : undefined}
                            onSubmit={async (values, revision) =>
                              perform(() =>
                                supportApi.pending(report.report_id, {
                                  expected_revision: revision!,
                                  ...(text(values, "title") !== editableTitle(report) && {
                                    title: text(values, "title"),
                                  }),
                                  body: text(values, "body"),
                                }),
                              )
                            }
                          />
                          <ActionForm
                            fields={[]}
                            revision={report.revision}
                            record={`feedback:${report.report_id}`}
                            onConflict={refresh}
                            submitLabel="Отозвать обращение"
                            onSubmit={async (_values, revision) =>
                              perform(() =>
                                supportApi.pending(report.report_id, {
                                  expected_revision: revision!,
                                  withdraw: true,
                                }),
                              )
                            }
                          />
                        </>
                      )}
                    </Card>
                  ))}
                </div>
              </QueryState>
            </section>
          </div>
        )}
      </QueryState>
    </Page>
  );
}
