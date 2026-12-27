import { useId, useRef, useState, type MouseEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { Notification } from "../../utils/api/contract";
import { workspaceApi } from "../../utils/api/workspace.api";
import { canRetainData } from "../../utils/api/request";
import { userMessage } from "../../utils/api/messages";
import { targetRoute } from "../../utils/routes";
import { displayDate } from "../../utils/dates";
import { isWorkingSession, useSession } from "../../utils/session";
import { useNotificationCommands } from "../../utils/hooks/useWorkspace";
import { useConfirmedNavigation } from "./unsavedChangesHooks";
import { AnchoredPopover } from "./AnchoredPopover";
import { Glyph, QueryState } from "./WorkspaceUI";
import { ServiceSignInFacts, ServiceSignInTitle } from "./ServiceSignIn";
import { signInDetails } from "../../utils/serviceSignIn";
import s from "./NotificationBell.module.css";

const BELL_PAGE = 20;

export function NotificationBell() {
  const { session, loading, error: sessionError } = useSession(),
    active =
      isWorkingSession(session) && !loading && (!sessionError || canRetainData(sessionError));
  const [open, setOpen] = useState(false),
    [readingAll, setReadingAll] = useState(false),
    [error, setError] = useState("");
  const anchor = useRef<HTMLButtonElement>(null),
    list = useRef<HTMLDivElement>(null),
    pending = useRef(new Map<string, Promise<void>>()),
    allPending = useRef(false),
    panelId = `notifications-${useId()}`;
  const navigate = useConfirmedNavigation(),
    commands = useNotificationCommands();
  // The badge polls only the count; the latest page loads while the panel is open (GL-16).
  const poll = (error: unknown) => (error && !canRetainData(error) ? false : 60_000);
  const count = useQuery({
    queryKey: ["notifications", "unread-count"],
    queryFn: workspaceApi.unreadCount,
    enabled: active,
    refetchOnWindowFocus: true,
    refetchInterval: (value) => poll(value.state.error),
  });
  const query = useQuery({
    queryKey: ["notifications", "latest"],
    queryFn: () => workspaceApi.notifications({ limit: BELL_PAGE }),
    enabled: active && open,
    refetchOnWindowFocus: true,
    refetchInterval: (value) => poll(value.state.error),
  });
  const denied = [count.error, query.error].some((failure) => failure && !canRetainData(failure));
  const visible = active && !denied,
    known = visible && !!count.data;
  const items = visible ? (query.data?.items ?? []) : [];
  const unread = count.data?.count ?? 0,
    label = known ? `Уведомления, непрочитанных: ${unread}` : "Уведомления";
  const read = (notification: Notification, report = false) => {
    if (notification.read_at) return Promise.resolve();
    const existing = pending.current.get(notification.id);
    if (existing) return existing;
    if (report) setError("");
    // The explicit mark says why it failed; a followed link stays silent (GL-39).
    const action = commands
      .read(notification.id)
      .catch((failure) => {
        if (report) setError(userMessage(failure));
      })
      .finally(() => pending.current.delete(notification.id));
    pending.current.set(notification.id, action);
    return action;
  };
  const follow = (
    event: MouseEvent<HTMLAnchorElement>,
    route: string,
    notification?: Notification,
  ) => {
    if (event.altKey) return;
    const committed = async () => {
      setOpen(false);
      if (notification) await read(notification);
    };
    if (event.metaKey || event.ctrlKey || event.shiftKey) {
      void committed();
      return;
    }
    event.preventDefault();
    navigate(route, committed);
  };
  const readAll = async () => {
    if (allPending.current || !unread) return;
    allPending.current = true;
    setReadingAll(true);
    setError("");
    try {
      await commands.readAll();
    } catch (failure) {
      setError(userMessage(failure));
    } finally {
      allPending.current = false;
      setReadingAll(false);
    }
  };
  if (!active) return null;
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={s.bell}
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-busy={query.isLoading}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (["ArrowDown", "ArrowUp"].includes(event.key)) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <Glyph name="notifications" className={s.icon} />
        {known && unread > 0 && (
          <span className={s.badge} aria-hidden="true">
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>
      <AnchoredPopover
        open={open}
        anchorRef={anchor}
        label="Уведомления"
        onRequestClose={() => setOpen(false)}
        width={400}
        initialFocusRef={list}
        className={s.panel}
      >
        <div id={panelId} className={s.content}>
          <div className={s.toolbar}>
            <span>
              {known
                ? unread
                  ? `Непрочитанных: ${unread}`
                  : "Все уведомления прочитаны"
                : "Ваши уведомления"}
            </span>
            {unread > 0 && (
              <button
                type="button"
                className={s.readAll}
                aria-disabled={readingAll}
                aria-busy={readingAll}
                onClick={(event) => {
                  if (document.activeElement === event.currentTarget) list.current?.focus();
                  void readAll();
                }}
              >
                {readingAll ? "Отмечаем…" : "Прочитать все"}
              </button>
            )}
          </div>
          {error && (
            <p role="alert" className={s.error}>
              {error}
            </p>
          )}
          <div
            ref={list}
            className={s.list}
            role="region"
            aria-label="Список уведомлений"
            tabIndex={0}
            onKeyDown={(event) => {
              if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              const entries = [
                ...(list.current?.querySelectorAll<HTMLElement>("[data-notification-entry]") ?? []),
              ];
              if (!entries.length) return;
              const current = entries.indexOf(document.activeElement as HTMLElement),
                next =
                  event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? entries.length - 1
                      : current < 0
                        ? event.key === "ArrowUp"
                          ? entries.length - 1
                          : 0
                        : (current + (event.key === "ArrowDown" ? 1 : -1) + entries.length) %
                          entries.length;
              entries[next].focus();
            }}
          >
            <QueryState
              loading={query.isLoading}
              error={query.error ?? (denied ? count.error : null)}
              keepDataOnError={!!query.data && !denied}
              retry={() => {
                void query.refetch();
                void count.refetch();
              }}
            >
              {items.length ? (
                <ul>
                  {items.map((notification) => {
                    const route = targetRoute(notification.target),
                      signIn = signInDetails(notification);
                    const content = signIn ? (
                      <>
                        <ServiceSignInTitle
                          className={s.text}
                          kind={notification.kind}
                          details={signIn}
                        />
                        <ServiceSignInFacts
                          className={s.signInFacts}
                          kind={notification.kind}
                          details={signIn}
                        />
                      </>
                    ) : (
                      <>
                        <span className={s.text}>{notification.text}</span>
                        <time dateTime={notification.created_at}>
                          {displayDate(notification.created_at)}
                        </time>
                      </>
                    );
                    return (
                      <li
                        key={notification.id}
                        data-notification-id={notification.id}
                        data-unread={!notification.read_at}
                      >
                        {route ? (
                          <Link
                            to={route}
                            className={s.notice}
                            data-notification-entry
                            onClick={(event) => follow(event, route, notification)}
                            onAuxClick={(event) => {
                              if (event.button === 1) {
                                setOpen(false);
                                void read(notification);
                              }
                            }}
                          >
                            {content}
                          </Link>
                        ) : (
                          <div className={s.notice}>
                            {content}
                            {notification.kind === "access_revoked" && (
                              <small>Источник больше недоступен</small>
                            )}
                          </div>
                        )}
                        {!notification.read_at && (
                          <button
                            type="button"
                            className={s.markRead}
                            data-notification-entry={route ? undefined : true}
                            aria-label={`Отметить прочитанным: ${notification.text}`}
                            title="Отметить прочитанным"
                            onClick={(event) => {
                              if (document.activeElement === event.currentTarget)
                                list.current?.focus();
                              void read(notification, true);
                            }}
                          >
                            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                              <path d="m5 12 4 4L19 6" />
                            </svg>
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className={s.empty}>Уведомлений пока нет.</p>
              )}
            </QueryState>
          </div>
          <Link
            className={s.all}
            to="/notifications"
            onClick={(event) => follow(event, "/notifications")}
          >
            Все уведомления <span aria-hidden="true">→</span>
          </Link>
        </div>
      </AnchoredPopover>
    </>
  );
}
