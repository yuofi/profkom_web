import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useLocation, Link } from "react-router-dom";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import { isWorkingSession, useSession } from "../../utils/session";
import { supportApi, type FeedbackInput, type FeedbackReceipt } from "../../utils/api/support.api";
import { fieldMessage, userMessage } from "../../utils/api/messages";
import { canRetainData, normalizeApiError } from "../../utils/api/request";
import { clearDiagnostics, recordDiagnostic, snapshotDiagnostics } from "../../utils/diagnostics";
import { useConfirmedNavigation, useGuardedAction, useUnsavedChanges } from "./unsavedChangesHooks";
import { Glyph } from "./WorkspaceUI";
import { getTaskRoute, isTaskPagePath } from "../../utils/routes";
import { createClientId } from "../../utils/clientId";
import { FeedbackDialogContext, FeedbackSideMenuContext } from "./feedbackDialog";
import { FileButton } from "./FileButton";
import { INLINE_IMAGE_ACCEPT } from "../../utils/filePolicy";
import {
  BROKEN_SCREENSHOT,
  prepareScreenshot,
  SCREENSHOT_LIMIT,
  screenshotUrl,
} from "../../utils/feedbackScreenshot";
import { SiteTourLauncher } from "./SiteTour";
import s from "./Workspace.module.css";
import l from "./WorkspaceLayout.module.css";
import f from "./FeedbackButton.module.css";

function BugIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="22"
      height="22"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
    >
      <rect x="7" y="7" width="10" height="14" rx="5" />
      <path d="M9 7V5a3 3 0 0 1 6 0v2M3 10h4m10 0h4M3 15h4m10 0h4M5 21l3-3m8 0 3 3M12 8v12" />
    </svg>
  );
}
/** On a phone or a narrow tablet the button steps aside while the page scrolls down, so it
 *  does not sit on the status chips, deadlines and «×» buttons being read; it returns on any
 *  scroll up (GL-20). Up to 960 px the right column of a table still reaches under it. It
 *  also steps aside while a text field has focus: the field at the bottom of a phone screen
 *  (the phone number of a registration) is being filled in under it. */
const TEXT_FIELD =
  "input:not([type=checkbox],[type=radio],[type=button],[type=submit],[type=reset],[type=file],[type=range],[type=color]),textarea,select,[contenteditable=true]";
function useTuckedOnScroll() {
  const [tucked, setTucked] = useState(false);
  useEffect(() => {
    const phone = window.matchMedia?.("(max-width: 960px)");
    const field = (target: EventTarget | null) =>
      target instanceof Element && target.matches(TEXT_FIELD);
    let last = window.scrollY,
      typing = false;
    const scroll = () => {
      const y = window.scrollY;
      if (Math.abs(y - last) < 8) return;
      setTucked(typing || (!!phone?.matches && y > last && y > 80));
      last = y;
    };
    const focusin = (event: FocusEvent) => {
      typing = !!phone?.matches && field(event.target);
      if (typing) setTucked(true);
    };
    const focusout = (event: FocusEvent) => {
      if (typing && !field(event.relatedTarget)) {
        typing = false;
        setTucked(false);
      }
    };
    window.addEventListener("scroll", scroll, { passive: true });
    document.addEventListener("focusin", focusin);
    document.addEventListener("focusout", focusout);
    return () => {
      window.removeEventListener("scroll", scroll);
      document.removeEventListener("focusin", focusin);
      document.removeEventListener("focusout", focusout);
    };
  }, []);
  return tucked;
}
/** On a task page the «Параметры» panel runs down the right edge and its «×» buttons came under the
 *  button on the first screen (D-03), so there the button stands in the bottom-left corner, below the
 *  side menu, with the same 22 px offsets. Only while the menu is a column (from 961 px) and ends at
 *  least 8 px above the button: a short window or a long menu (the chair's, a long name) keeps it
 *  bottom-right. The sticky menu starts 24–28 px from the top; the check assumes 28. */
const MENU_TOP = 28,
  MENU_CLEARANCE = 8,
  BUTTON_ROOM = 22 + 48;
function useStartCorner(enabled: boolean, menu: HTMLElement | null) {
  const [fits, setFits] = useState(false);
  // Measured before paint, so a task page does not show the button in the other corner for a frame.
  useLayoutEffect(() => {
    if (!enabled || !menu) return;
    const column = window.matchMedia?.("(min-width: 961px)");
    const check = () => {
      const box = menu.getBoundingClientRect();
      setFits(
        !!column?.matches &&
          box.height > 0 &&
          Math.max(box.top, MENU_TOP) + box.height + MENU_CLEARANCE <=
            window.innerHeight - BUTTON_ROOM,
      );
    };
    check();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(check) : null;
    observer?.observe(menu);
    window.addEventListener("resize", check);
    column?.addEventListener?.("change", check);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", check);
      column?.removeEventListener?.("change", check);
    };
  }, [enabled, menu]);
  return enabled && !!menu && fits;
}
export function FeedbackProvider({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false),
    [diagnostics, setDiagnostics] = useState<FeedbackInput["diagnostics"]>(null);
  const location = useLocation();
  const { session } = useSession();
  useEffect(() => {
    clearDiagnostics();
  }, [session?.user_id]);
  const start = () => {
    setDiagnostics(snapshotDiagnostics(location.pathname));
    setOpen(true);
  };
  useEffect(() => {
    recordDiagnostic("navigation", "route_open", location.pathname);
  }, [location.pathname]);
  useEffect(() => {
    const failure = () => recordDiagnostic("error", "unhandled_error", window.location.pathname);
    const click = (event: MouseEvent) => {
      if ((event.target as Element | null)?.closest?.("button,[role=button]"))
        recordDiagnostic("action", "button_click", window.location.pathname);
    };
    window.addEventListener("error", failure);
    window.addEventListener("unhandledrejection", failure);
    document.addEventListener("click", click);
    return () => {
      window.removeEventListener("error", failure);
      window.removeEventListener("unhandledrejection", failure);
      document.removeEventListener("click", click);
    };
  }, []);
  const tucked = useTuckedOnScroll();
  const [sideMenu, setSideMenu] = useState<HTMLElement | null>(null),
    atStart = useStartCorner(isTaskPagePath(location.pathname), sideMenu);
  const triggerClass = `${f.trigger} ${tucked ? f.tucked : ""} ${atStart ? f.start : ""}`;
  return (
    <>
      <FeedbackSideMenuContext.Provider value={setSideMenu}>
        <FeedbackDialogContext.Provider value={start}>{children}</FeedbackDialogContext.Provider>
      </FeedbackSideMenuContext.Provider>
      <SiteTourLauncher className={`${triggerClass} ${f.tourTrigger}`} paused={open} />
      <button
        type="button"
        className={triggerClass}
        aria-label="Сообщить об ошибке или предложить улучшение"
        title="Сообщить об ошибке или предложить улучшение"
        onClick={start}
      >
        <BugIcon />
      </button>
      {open && <FeedbackForm diagnostics={diagnostics} onClose={() => setOpen(false)} />}
    </>
  );
}
type FieldErrors = Partial<Record<"title" | "body" | "contact" | "screenshot", string>>;
const MAX_SCREENSHOTS = 4;
type ScreenshotDraft = { id: string; name: string; size: number; url: string };
/** A refusal of the submitted fields, shown at the field it concerns. */
function refusedFields(failure: unknown, screenshot: boolean): FieldErrors {
  const e = normalizeApiError(failure),
    errors: FieldErrors = {};
  if (e.status === 413)
    return screenshot
      ? { screenshot: "Изображение слишком большое. Уменьшите его или уберите." }
      : {};
  if (e.status !== 422 || !Array.isArray(e.fields.errors)) return errors;
  for (const item of e.fields.errors as { loc?: unknown[] }[]) {
    const name = item?.loc?.[1];
    if (name === "screenshot" || name === "screenshots") errors.screenshot = BROKEN_SCREENSHOT;
    else if (name === "title" || name === "body")
      errors[name] = /too_short|missing/.test(String((item as { type?: unknown }).type))
        ? "Заполните поле."
        : fieldMessage(item);
    else if (name === "contact") errors.contact = fieldMessage(item);
  }
  return errors;
}
function refusalText(failure: unknown) {
  const e = normalizeApiError(failure);
  if (e.status === 429)
    return "Слишком много обращений подряд. Подождите минуту и отправьте снова.";
  if (e.status === 413) return "Обращение слишком большое. Сократите описание.";
  if (e.status === 409 && e.code === "feedback_duplicate_key")
    return "Номер запроса уже занят другим обращением. Отправьте снова — будет выдан новый номер.";
  return userMessage(failure);
}
function FeedbackForm({
  diagnostics,
  onClose,
}: {
  diagnostics: FeedbackInput["diagnostics"];
  onClose: () => void;
}) {
  const { session } = useSession(),
    scope = useId(),
    leave = useGuardedAction(scope),
    navigate = useConfirmedNavigation(),
    dialog = useRef<HTMLDivElement>(null),
    restore = useRef<HTMLElement | null>(null);
  const canTrack = isWorkingSession(session);
  const context = useQuery({
    queryKey: ["supportContext"],
    queryFn: supportApi.context,
    enabled: isWorkingSession(session),
  });
  const [kind, setKind] = useState<"bug" | "feature">("bug"),
    [title, setTitle] = useState(""),
    [body, setBody] = useState(""),
    [contact, setContact] = useState(""),
    [include, setInclude] = useState(true),
    [screenshots, setScreenshots] = useState<ScreenshotDraft[]>([]);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [result, setResult] = useState<FeedbackReceipt | null>(null),
    [fields, setFields] = useState<FieldErrors>({});
  // Set only while the last attempt may have been stored (no answer, 5xx): the retry then
  // repeats the same payload under the same key; a definite refusal opens the form again.
  const [attempted, setAttempted] = useState(false);
  const payload = useRef<FeedbackInput | null>(null),
    nonce = useRef<string | null>(null),
    titleId = useId(),
    fileInput = useRef<HTMLInputElement>(null);
  const errorId = (name: keyof FieldErrors) =>
    fields[name] ? `${scope}-${name}-error` : undefined;
  const fieldError = (name: keyof FieldErrors) =>
    fields[name] && (
      <span id={errorId(name)} className={s.fieldError}>
        {fields[name]}
      </span>
    );
  const edited = (name: keyof FieldErrors) =>
    setFields((current) => {
      if (!current[name]) return current;
      const next = { ...current };
      delete next[name];
      return next;
    });
  const locked = busy || attempted;
  useUnsavedChanges({
    scope,
    dirty: !result && !!(title || body || contact || screenshots.length),
    busy,
    label: "Обращение в поддержку",
  });
  const close = () => leave(onClose);
  useEffect(() => {
    restore.current = document.activeElement as HTMLElement;
    dialog.current?.querySelector<HTMLInputElement>("input[name=feedback-title]")?.focus();
    return () => {
      if (restore.current?.isConnected) restore.current.focus();
    };
  }, []);
  // A control disabled while focused drops the focus to <body>, where Escape and Tab no longer
  // reach the dialog: a finished step brings it to its outcome (GL-03).
  const alert = useRef<HTMLParagraphElement>(null),
    [settled, setSettled] = useState<{ step: "send" | "screenshot" } | null>(null);
  useEffect(() => {
    const root = dialog.current;
    if (!settled || !root) return;
    const target =
      settled.step === "screenshot"
        ? fileInput.current?.parentElement?.querySelector<HTMLElement>("button")
        : (root.querySelector<HTMLElement>('[aria-invalid="true"]:not(:disabled)') ??
          alert.current ??
          root.querySelector<HTMLElement>('[role="status"]'));
    (target ?? root.querySelector<HTMLElement>('button[aria-label="Закрыть обращение"]'))?.focus();
  }, [settled]);
  const loadScreenshots = async (files: File[]) => {
    if (!files.length) return;
    setBusy(true);
    try {
      if (screenshots.length + files.length > MAX_SCREENSHOTS)
        throw Error("Можно приложить до четырёх изображений.");
      let remaining = SCREENSHOT_LIMIT - screenshots.reduce((size, file) => size + file.size, 0);
      const additions: ScreenshotDraft[] = [];
      for (const file of files) {
        const screenshot = await prepareScreenshot(file, remaining);
        remaining -= screenshot.size;
        additions.push({
          id: createClientId(),
          name: file.name,
          size: screenshot.size,
          url: await screenshotUrl(screenshot),
        });
      }
      setScreenshots((current) => [...current, ...additions]);
      edited("screenshot");
    } catch (failure) {
      setFields((current) => ({
        ...current,
        screenshot: failure instanceof Error ? failure.message : BROKEN_SCREENSHOT,
      }));
    } finally {
      if (fileInput.current) fileInput.current.value = "";
      setBusy(false);
      setSettled({ step: "screenshot" });
    }
  };
  const send = async () => {
    if (busy) return;
    setError("");
    if (!attempted) {
      const empty: FieldErrors = {
        ...(!title.trim() && { title: "Заполните поле." }),
        ...(!body.trim() && { body: "Заполните поле." }),
      };
      if (empty.title || empty.body) {
        setFields((current) => ({ ...current, ...empty }));
        return;
      }
    }
    setBusy(true);
    try {
      nonce.current ??= createClientId();
      payload.current ??= {
        kind,
        title: title.trim(),
        body: body.trim(),
        contact: contact.trim() || null,
        idempotency_key: nonce.current,
        diagnostics: include ? diagnostics : null,
        screenshots: screenshots.map((file) => file.url),
      };
    } catch (failure) {
      setError(userMessage(failure));
      setBusy(false);
      setSettled({ step: "send" });
      return;
    }
    try {
      setAttempted(true);
      setResult(await supportApi.submit(payload.current));
    } catch (failure) {
      if (canRetainData(failure))
        setError(`${userMessage(failure)} Повторная отправка использует тот же номер запроса.`);
      else {
        // 4xx: nothing was stored under this key (the same payload is refused the same way),
        // so the fields open for a fix and the next attempt gets a fresh key (GL-03).
        payload.current = null;
        nonce.current = null;
        setAttempted(false);
        const refused = refusedFields(failure, !!screenshots.length);
        setFields(refused);
        setError(Object.keys(refused).length ? "Исправьте отмеченные поля." : refusalText(failure));
      }
    } finally {
      setBusy(false);
      setSettled({ step: "send" });
    }
  };
  return createPortal(
    <div
      className={f.overlay}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) close();
      }}
    >
      <div
        ref={dialog}
        className={`${f.dialog} ${s.page} ${l.controls}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (!busy) close();
          }
          if (event.key === "Tab") {
            const nodes = [
              ...dialog.current!.querySelectorAll<HTMLElement>(
                "button:not(:disabled),a[href],input:not(:disabled):not([hidden]),textarea:not(:disabled),select:not(:disabled),summary",
              ),
            ];
            const first = nodes[0],
              last = nodes.at(-1);
            if (event.shiftKey && document.activeElement === first) {
              event.preventDefault();
              last?.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
              event.preventDefault();
              first?.focus();
            }
          }
        }}
      >
        <header className={f.header}>
          <h2 id={titleId}>Обращение в поддержку</h2>
          <button
            type="button"
            className={s.button}
            aria-label="Закрыть обращение"
            disabled={busy}
            onClick={close}
          >
            <Glyph name="close" />
          </button>
        </header>
        {result ? (
          <div className={s.stack}>
            <p role="status" tabIndex={-1}>
              {result.task_key
                ? `Создан тикет ${result.task_key}`
                : "Обращение сохранено. Тикет появится после подключения очереди поддержки."}
            </p>
            {result.task_id && canTrack && (
              <Link to={getTaskRoute(result.task_id)} onClick={onClose}>
                Открыть тикет
              </Link>
            )}
            <p className={s.muted}>Номер обращения: {result.report_id}</p>
            <button className={s.button} onClick={onClose}>
              Готово
            </button>
          </div>
        ) : (
          <form
            className={s.stack}
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void send();
            }}
          >
            <label className={s.field}>
              Тип обращения
              <select
                value={kind}
                disabled={locked}
                onChange={(event) => setKind(event.target.value as typeof kind)}
              >
                <option value="bug">Ошибка</option>
                <option value="feature">Предложение</option>
              </select>
            </label>
            <label className={s.field}>
              Кратко о проблеме
              <input
                name="feedback-title"
                value={title}
                maxLength={240}
                required
                disabled={locked}
                aria-invalid={!!fields.title || undefined}
                aria-describedby={errorId("title")}
                onChange={(event) => {
                  setTitle(event.target.value);
                  edited("title");
                }}
              />
              {fieldError("title")}
            </label>
            <label className={s.field}>
              Описание
              <textarea
                value={body}
                rows={7}
                maxLength={16000}
                required
                disabled={locked}
                aria-invalid={!!fields.body || undefined}
                aria-describedby={errorId("body")}
                onChange={(event) => {
                  setBody(event.target.value);
                  edited("body");
                }}
                placeholder="Что вы сделали, что ожидали и что произошло?"
              />
              {fieldError("body")}
            </label>
            {!canTrack && (
              <label className={s.field}>
                Контакт для ответа — необязательно
                <input
                  value={contact}
                  maxLength={300}
                  disabled={locked}
                  aria-invalid={!!fields.contact || undefined}
                  aria-describedby={errorId("contact")}
                  onChange={(event) => {
                    setContact(event.target.value);
                    edited("contact");
                  }}
                />
                {fieldError("contact")}
              </label>
            )}
            <label className={f.option}>
              <input
                type="checkbox"
                checked={include}
                disabled={locked}
                onChange={(event) => setInclude(event.target.checked)}
              />
              Приложить техническую диагностику
            </label>
            {include && (
              <details className={s.details}>
                <summary>Что будет приложено</summary>
                <p className={s.muted}>
                  Версия, маршрут, размер окна и последние действия/коды ошибок. Значения полей,
                  пароли и содержимое запросов не собираются. Хранение — 90 дней.
                </p>
                <pre className={f.diagnostics}>{JSON.stringify(diagnostics, null, 2)}</pre>
              </details>
            )}
            {window.location.hostname !== "test.profcom-cmc.online" && (
              <div className={s.field}>
                <span id={`${scope}-screenshot-label`}>
                  Изображения — PNG, JPEG или WebP, до 4 файлов и 2 МиБ всего
                </span>
                <FileButton
                  label="Выбрать изображения"
                  labelledBy={`${scope}-screenshot-label`}
                  showName={false}
                  accept={INLINE_IMAGE_ACCEPT}
                  multiple
                  disabled={locked}
                  inputRef={fileInput}
                  invalid={!!fields.screenshot}
                  describedBy={errorId("screenshot")}
                  onChange={(event) =>
                    void loadScreenshots(Array.from(event.currentTarget.files ?? []))
                  }
                />
                {fieldError("screenshot")}
              </div>
            )}
            {screenshots.map((file) => (
              <div key={file.id} className={s.stack}>
                <small>{file.name}</small>
                <img className={f.preview} src={file.url} alt={file.name} />
                <button
                  type="button"
                  className={s.button}
                  disabled={locked}
                  aria-label={`Убрать изображение ${file.name}`}
                  onClick={() => {
                    setScreenshots((current) => current.filter((item) => item.id !== file.id));
                    edited("screenshot");
                  }}
                >
                  Убрать изображение
                </button>
              </div>
            ))}
            {error && (
              <p ref={alert} role="alert" tabIndex={-1} className={s.error}>
                {error}
              </p>
            )}
            <button type="submit" className={`${s.button} ${s.primary}`} disabled={busy}>
              {busy ? "Отправляем…" : attempted ? "Повторить отправку" : "Отправить обращение"}
            </button>
            {(context.data?.can_configure || context.data?.can_triage) && (
              <Link
                to="/support"
                onClick={(event) => {
                  event.preventDefault();
                  navigate("/support", onClose);
                }}
              >
                Управление поддержкой сайта
              </Link>
            )}
            {canTrack && !context.data?.can_configure && !context.data?.can_triage && (
              <Link
                to="/support"
                onClick={(event) => {
                  event.preventDefault();
                  navigate("/support", onClose);
                }}
              >
                Мои обращения
              </Link>
            )}
          </form>
        )}
      </div>
    </div>,
    document.body,
  );
}
