import { useState, type ReactNode } from "react";
import { canRetainData } from "../../utils/api/request";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "react-router-dom";
import { useLogout } from "../../utils/hooks/useLogout";
import {
  Page,
  Card,
  Loading,
  ErrorState,
  QueryState,
} from "../../components/Workspace/WorkspaceUI";
import { ActionForm } from "../../components/Workspace/ActionForm";
import { number, ids } from "../../components/Workspace/formValues";
import { useSession, can } from "../../utils/session";
import { authApi } from "../../utils/api/auth.api";
import { text } from "../../components/Workspace/formValues";
import { membershipApi } from "../../utils/api/membership.api";
import { sessionApi } from "../../utils/api/session.api";
import { directoryApi } from "../../utils/api/directory.api";
import { clearPrivateCache } from "../../utils/api/invalidation";
import { leaveAuthNotice } from "../../utils/authSession";
import s from "../../components/Workspace/Workspace.module.css";
import { RegistrationForm } from "../../components/Workspace/RegistrationForm";
import { RegistrationDecision } from "../../components/Workspace/RegistrationDecision";
import { BotLinkStep } from "../../components/Workspace/BotLinkStep";
import { missingFields } from "../../utils/contactFields";
import { DemoRolePicker } from "../../components/Workspace/DemoRolePicker";
import { HistoryDisclosure } from "../../components/Workspace/HistoryPanel";
import { SECTIONS, SectionContext } from "../../components/Workspace/sections";
import ProfkomLogo from "../../components/profkomLogo";
import a from "./SessionPages.module.css";

/** The frame of a session without the workspace: the site's mark, a centred column, and a
 *  stamp that names this screen instead of the section in the address (GL-18). */
function AccountLayout({
  label,
  children,
  wide = false,
  actions,
}: {
  label: string;
  children: ReactNode;
  wide?: boolean;
  actions?: ReactNode;
}) {
  const { pathname } = useLocation();
  return (
    <div className={`${a.layout} ${wide ? a.wide : ""}`}>
      <div className={a.top}>
        <div className={a.brand}>
          <ProfkomLogo variant="desktop" width={42} strokeWidth={16} aria-hidden="true" />
          <span>
            Профком<small>ВМК МГУ</small>
          </span>
        </div>
        {actions}
      </div>
      <SectionContext.Provider value={{ ...SECTIONS[0], label, to: pathname }}>
        {children}
      </SectionContext.Provider>
    </div>
  );
}
import { UserChip } from "../../components/Workspace/UserChip";
export function AccountStatePage() {
  const { session } = useSession();
  const { logout, busy, error } = useLogout();
  const application = useQuery({
    queryKey: ["registrations", "me"],
    queryFn: membershipApi.registration,
    enabled: session?.account_state === "pending",
    retry: false,
  });
  const missing = application.data ? missingFields(application.data.fields) : [];
  const reason = application.data?.rejection_reason;
  // The VK link through the bot is a required step while the integration is on (stage 2).
  const bot = application.data ? (application.data.bot_link ?? session?.bot_link ?? null) : null;
  const botMissing = !!bot && bot.state !== "ok";
  const pending = application.data?.status === "pending";
  return (
    <AccountLayout
      label="Регистрация"
      wide
      actions={
        <button className={s.button} disabled={busy} onClick={() => void logout()}>
          {busy ? "Выходим…" : "Выйти"}
        </button>
      }
    >
      <Page
        title={
          session?.account_state === "archived"
            ? "Аккаунт в архиве"
            : session?.registration_status === "rejected"
              ? "Нужно уточнить сведения"
              : missing.length > 0
                ? "Давайте знакомиться"
                : "Заявка на рассмотрении"
        }
        headerClassName={a.registrationHero}
        description={
          missing.length > 0
            ? "Три коротких шага: личные данные, учёба и контакты. Рабочие разделы станут доступны после одобрения регистрации."
            : "Рабочие разделы станут доступны после одобрения регистрации."
        }
      >
        <div className={a.registrationBody}>
          <DemoRolePicker />
          <QueryState
            loading={application.isLoading}
            error={application.error}
            keepDataOnError={!!application.data}
          >
            <>
              {application.data && <RegistrationDecision application={application.data} />}
              {reason && <p className={s.warning}>Причина: {reason}</p>}
              {missing.length > 0 || botMissing ? (
                <p role="status">
                  {missing.length > 0 && "Заполните обязательные поля анкеты на трёх шагах."}
                  {missing.length > 0 && botMissing && " "}
                  {botMissing &&
                    (pending
                      ? "Привяжите бота ВКонтакте ниже."
                      : "Перед повторной отправкой привяжите бота ВКонтакте ниже.")}
                  {pending &&
                    (bot
                      ? " Заявка уйдёт на рассмотрение, когда все сведения будут сохранены и бот будет привязан."
                      : " Заявка уйдёт на рассмотрение, когда все сведения будут сохранены.")}
                </p>
              ) : (
                !reason && <p>Дождитесь решения руководства Профкома.</p>
              )}
              {application.data && (
                <p className={a.attempts}>
                  Использовано отправок: {application.data.attempts_used} из{" "}
                  {application.data.attempt_limit}.
                </p>
              )}
              {application.data && application.data.status !== "approved" && (
                <RegistrationForm application={application.data} />
              )}
            </>
          </QueryState>
          {error && (
            <p role="alert" className={s.error}>
              {error}
            </p>
          )}
        </div>
        {session?.account_state === "pending" &&
          application.data &&
          application.data.status !== "approved" && (
            <div className={a.step}>
              <BotLinkStep
                lead={
                  <p className={s.muted}>
                    Обязательный шаг регистрации: бот будет присылать уведомления сайта в личные
                    сообщения.
                  </p>
                }
              />
            </div>
          )}
      </Page>
    </AccountLayout>
  );
}
/** After BOT_LINK_DEADLINE an active account without a working VK link reaches nothing but
 *  this step (403 bot_link_required elsewhere); a working link lets the session in at its
 *  next read, which the step triggers itself (BOT_API.md, «Привязка VK»). */
export function BotLinkRequiredPage() {
  const { logout, busy, error } = useLogout();
  return (
    <AccountLayout label="Бот ВКонтакте">
      <Page
        title="Привяжите бота ВКонтакте"
        description="Срок привязки прошёл. Пока бот не привязан и не настроен, рабочие разделы закрыты."
      >
        <Card>
          <BotLinkStep frame="plain" />
          <div className={a.actions}>
            <button className={s.button} disabled={busy} onClick={() => void logout()}>
              {busy ? "Выходим…" : "Выйти"}
            </button>
          </div>
          {error && (
            <p role="alert" className={s.error}>
              {error}
            </p>
          )}
        </Card>
      </Page>
    </AccountLayout>
  );
}
/** A temporary password from the chair or a deputy: the server opens nothing else until
 *  it is changed (АВ-52). The change ends every session, this one too. */
export function PasswordChangePage() {
  const { logout, busy, error } = useLogout();
  // The address typed at the login with the temporary password, if this tab came from it.
  const loginEmail = (useLocation().state as { email?: string } | null)?.email ?? null;
  const [changed, setChanged] = useState(false);
  return (
    <AccountLayout label="Смена пароля">
      <Page
        title="Смените временный пароль"
        description="Пароль выдали председатель или зам. Пока он не сменён, рабочие разделы закрыты."
      >
        <Card>
          {changed ? (
            <p role="status">Пароль изменён. Войдите с новым паролем.</p>
          ) : (
            <ActionForm
              fields={[
                { name: "old", label: "Временный пароль", type: "password", required: true },
                { name: "password", label: "Новый пароль", type: "password", required: true },
                { name: "again", label: "Новый пароль ещё раз", type: "password", required: true },
              ]}
              submitLabel="Сменить пароль"
              onSubmit={async (v) => {
                const password = text(v, "password");
                if (password.length < 8) throw Error("Длина пароля должна быть хотя бы 8 символов");
                if (password !== text(v, "again")) throw Error("Пароли не совпадают");
                if (password === text(v, "old"))
                  throw Error("Новый пароль должен отличаться от временного");
                await authApi.changePassword({
                  old_password: text(v, "old"),
                  new_password: password,
                });
                setChanged(true);
                // The change ended every session, this one too: straight to the login, its address in (PE-21).
                leaveAuthNotice({
                  notice: "Пароль изменён. Войдите с новым паролем.",
                  email: loginEmail,
                });
                await logout();
              }}
            />
          )}
          <div className={a.actions}>
            <button className={s.button} disabled={busy} onClick={() => void logout()}>
              {busy ? "Выходим…" : changed ? "Ко входу" : "Выйти"}
            </button>
          </div>
          {error && (
            <p role="alert" className={s.error}>
              {error}
            </p>
          )}
        </Card>
      </Page>
    </AccountLayout>
  );
}
export function WorkspaceStartPage() {
  return (
    <Page title="Рабочий экран" description="Задачи, команды и ближайшие встречи в одном месте.">
      <div className={s.grid}>
        <Card title="Мои задачи">
          <Link className={s.linkButton} to="/tasks">
            Открыть задачи
          </Link>
        </Card>
        <Card title="Мероприятия">
          <Link className={s.linkButton} to="/events">
            Мои команды
          </Link>
        </Card>
        <Card title="Блоки">
          <Link className={s.linkButton} to="/blocks">
            Открыть блоки
          </Link>
        </Card>
      </div>
    </Page>
  );
}
export function ComingPage({ title }: { title: string }) {
  return (
    <Page title={title}>
      <Card>
        <p>Здесь пока нет доступных записей.</p>
      </Card>
    </Page>
  );
}
export function LeadershipPage() {
  const { session } = useSession();
  const client = useQueryClient();
  const leadership = useQuery({
    queryKey: ["leadership"],
    queryFn: sessionApi.leadership,
  });
  const contacts = useQuery({
    queryKey: ["contacts"],
    queryFn: directoryApi.contacts,
  });
  if (leadership.isLoading) return <Loading />;
  if (leadership.error && (!leadership.data || !canRetainData(leadership.error)))
    return <ErrorState error={leadership.error} />;
  if (contacts.isLoading) return <Loading />;
  if (contacts.error && (!contacts.data || !canRetainData(contacts.error)))
    return (
      <ErrorState
        error={contacts.error}
        retry={() => {
          void contacts.refetch();
        }}
      />
    );
  const current = leadership.data!;
  const choices =
    contacts.data
      ?.filter((p) => p.in_profcom && p.user_id !== current.chair?.user_id)
      .map((p) => ({
        value: String(p.user_id),
        label: `${p.surname} ${p.name}`,
        user: {
          user_id: p.user_id,
          display_name: `${p.surname} ${p.name}`,
          avatar_url: p.photo_url ?? null,
        },
      })) ?? [];
  const requireEligible = (userIds: number[]) => {
    if (userIds.some((id) => !choices.some((p) => Number(p.value) === id)))
      throw Error("Выбранный участник больше не доступен для назначения. Проверьте выбор.");
  };
  return (
    <Page title="Руководство Профкома">
      {(leadership.error || contacts.error) && (
        <ErrorState error={leadership.error || contacts.error} />
      )}
      <div className={s.stack}>
        <Card title="Текущий состав">
          <p className={s.row}>
            Председатель: {current.chair ? <UserChip user={current.chair} /> : "не назначен"}
          </p>
          <p className={s.row}>
            Заместители:{" "}
            {current.deputies.length
              ? current.deputies.map((p, index) => (
                  <UserChip key={p.user_id ?? `deputy-${index}`} user={p} />
                ))
              : "не назначены"}
          </p>
        </Card>
        <HistoryDisclosure kind="leadership" id="current" title="История руководства Профкома" />
        {can(current, "transfer_chair") && can(session, "transfer_chair") && (
          <Card title="Передача поста">
            <p>
              Новый председатель должен будет заново войти на всех устройствах. Прежние заместители
              потеряют глобальные права. Остальные назначения сохранятся.
            </p>
            <ActionForm
              key="transfer"
              revision={current.revision}
              fields={[
                {
                  name: "user",
                  label: "Новый председатель",
                  type: "select",
                  entity: "person",
                  options: choices,
                  required: true,
                },
              ]}
              submitLabel="Передать пост"
              confirm={{
                label: "Да, передать пост",
                // An unavailable candidate is refused by requireEligible below, before any question.
                text: (v) => {
                  const candidate = choices.find((choice) => choice.value === text(v, "user"));
                  return candidate
                    ? `Передать пост председателя: ${candidate.label}? Вы потеряете права председателя, а текущие заместители — глобальные права. Все сеансы нового председателя завершатся. Вернуть пост сможет только новый председатель.`
                    : null;
                },
              }}
              onSubmit={async (v, expectedRevision) => {
                const userId = number(v, "user");
                requireEligible([userId]);
                const saved = await sessionApi.transfer(userId, {
                  expected_revision: expectedRevision!,
                });
                await clearPrivateCache(client);
                return saved;
              }}
              onConflict={() => leadership.refetch({ throwOnError: true })}
            />
          </Card>
        )}
        {can(current, "manage_chair_deputies") && (
          <Card title="Заместители председателя">
            <ActionForm
              key="deputies"
              revision={current.revision}
              fields={[
                {
                  name: "users",
                  label: "До трёх заместителей",
                  type: "multi",
                  entity: "person",
                  value: current.deputies.map((p) => String(p.user_id)),
                  options: choices,
                },
              ]}
              onSubmit={async (v, expectedRevision) => {
                const selected = ids(v, "users");
                requireEligible(selected);
                // The server checks the limit and names it: 422 deputy_limit (2.13).
                const saved = await sessionApi.deputies(selected, {
                  expected_revision: expectedRevision!,
                });
                await client.invalidateQueries({ queryKey: ["leadership"] });
                await clearPrivateCache(client);
                return saved;
              }}
              onConflict={() => leadership.refetch({ throwOnError: true })}
            />
          </Card>
        )}
      </div>
    </Page>
  );
}
