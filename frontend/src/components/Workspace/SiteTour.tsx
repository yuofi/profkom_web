import { isReload, rememberGuide } from "../../utils/guideResume";
import { tourBounds } from "./tourBounds";
import { tourCompleted } from "../../utils/api/collection.api";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Session } from "../../utils/api/contract";
import { sessionApi } from "../../utils/api/session.api";
import { sessionIdentity, useSession } from "../../utils/session";
import { useConfirmedNavigation } from "./unsavedChangesHooks";
import { Glyph } from "./WorkspaceUI";
import { useSiteTourAudience } from "./siteTourAudience";
import { SITE_TOUR_PREVIEW_ROLES, type SiteTourPreviewRole } from "./siteTourPreview";
import { followSiteTourLink, getSiteTourGroups, type SiteTourStep, siteTourView } from "./siteTourSteps";
import { canUseSiteTour, SITE_TOUR_REQUEST_EVENT, TRACKER_GUIDE_MATERIAL_ID } from "./siteTourLaunch";
import styles from "./SiteTour.module.css";

type Frame = { left: number; top: number; width: number; height: number };
type PanelPlacement = { top: boolean; left?: number };
const bottomPlacement: PanelPlacement = { top: false };

function TourStar() {
  return <svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor" aria-hidden="true">
    <path d="M12 2.5 15 8.6l6.7 1-4.9 4.7 1.2 6.7-6-3.1L6 21l1.2-6.7-4.9-4.7 6.7-1L12 2.5Z" />
  </svg>;
}

function useSpotlight(selector: string | undefined, address: string, panel: RefObject<HTMLElement | null>) {
  const [spotlight, setSpotlight] = useState<{
    address: string; selector: string; frame: Frame | null; placement: PanelPlacement;
  }>();

  useLayoutEffect(() => {
    if (!selector) return;
    const root = document.getElementById("root") ?? document.body;

    let target: Element | null = null;
    let pending = 0;
    let browsing = false;
    const stopAutoScroll = () => { browsing = true; };
    const measure = () => {
      pending = 0;
      const current = Array.from(root.querySelectorAll(selector)).find(el => el.getClientRects().length > 0) ?? root.querySelector("main h1");
      if (current && current !== target) {
        resize?.disconnect();
        resize?.observe(root);
        resize?.observe(current);
        if (panel.current) resize?.observe(panel.current);
      }
      let box = current ? tourBounds(current) : undefined;
      const card = panel.current?.getBoundingClientRect();
      let placement = bottomPlacement;
      if (current && box && box.width && box.height && card) {
        const narrow = window.innerWidth <= 700;
        const margin = narrow ? 14 : 22;
        const gap = 21;
        const rightEdge = window.innerWidth - margin;
        const beside = box.left - gap < rightEdge && box.right + gap > rightEdge - card.width;
        const screenHeight = window.innerHeight;
        const fitsLeft = !narrow && box.left - margin - gap >= card.width;
        const preferredTop = Math.max(12, Math.min(92, screenHeight - card.height - margin - gap - box.height));
        const outOfView = box.top < 12 || box.bottom > screenHeight - 12;
        const needsRoom = beside && !fitsLeft && box.top < card.height + margin + gap &&
          box.bottom > screenHeight - card.height - margin - gap;
        if (!browsing && !panel.current?.querySelector('nav[aria-label="Разделы гайда"]') && (outOfView || needsRoom) && Math.abs(box.top - preferredTop) > 1) {
          window.scrollBy({ top: box.top - preferredTop, behavior: "instant" });
          box = tourBounds(current);
        }
        if (beside && box.bottom > screenHeight - margin - gap - card.height && box.top < screenHeight) {
          if (fitsLeft) placement = { top: false, left: Math.floor(box.left - card.width - gap) };
          else if (box.top - margin - gap >= card.height) placement = { top: true };
          // A tall target may fill the viewport. Keep the text readable at the bottom in that case.
        }
      }
      target = current;
      const left = Math.max(4, Math.floor((box?.left ?? 0) - 6));
      const top = Math.max(4, Math.floor((box?.top ?? 0) - 6));
      const width = Math.min(window.innerWidth - 4, Math.ceil((box?.right ?? 0) + 6)) - left;
      const height = Math.min(window.innerHeight - 4, Math.ceil((box?.bottom ?? 0) + 6)) - top;
      const frame = box && box.width > 0 && box.height > 0 && width > 0 && height > 0
        ? { left, top, width, height } : null;
      setSpotlight(previous => {
        const stored = previous?.frame;
        if (previous?.selector === selector && previous.address === address &&
            previous.placement.top === placement.top && previous.placement.left === placement.left &&
            (stored === frame || stored && frame && stored.left === left && stored.top === top &&
              stored.width === width && stored.height === height)) return previous;
        return { selector, address, frame, placement };
      });
    };
    const schedule = () => { if (!pending) pending = window.requestAnimationFrame(measure); };
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    const mutation = new MutationObserver(schedule);
    mutation.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden", "open", "aria-hidden", "class"] });
    resize?.observe(root);
    window.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", schedule);
    window.addEventListener("wheel", stopAutoScroll, { passive: true });
    window.addEventListener("touchmove", stopAutoScroll, { passive: true });
    schedule();
    return () => {
      window.cancelAnimationFrame(pending);
      resize?.disconnect();
      mutation.disconnect();
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("wheel", stopAutoScroll);
      window.removeEventListener("touchmove", stopAutoScroll);
    };
  }, [selector, address, panel]);

  return spotlight?.selector === selector && spotlight?.address === address ? spotlight : undefined;
}

type SaveState = { saving: boolean; saveError: boolean };
type RolePreview = { role: SiteTourPreviewRole; change: (role: SiteTourPreviewRole) => void };

function SaveError() {
  return <p className={styles.error} role="alert">Не удалось сохранить прохождение. Попробуй закрыть гайд ещё раз.</p>;
}

function TourDialog({ completed, preparing = false, onContinue, onClose, saving, saveError, preview }: SaveState & {
  completed: boolean; preparing?: boolean; onContinue: () => void; onClose: () => void; preview?: RolePreview;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const title = useId();
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (typeof node.showModal === "function") node.showModal();
    else node.setAttribute("open", "");
    heading.current?.focus({ preventScroll: true });
    return () => { if (typeof node.close === "function" && node.open) node.close(); };
  }, []);

  const appearance = completed ? styles.complete : preview ? styles.previewWelcome : "";
  return <dialog data-site-tour-active="" ref={dialog} className={`${styles.welcome} ${appearance}`} aria-labelledby={title}
    onCancel={event => { event.preventDefault();onClose(); }}>
    {!completed && <button className={styles.close} type="button" aria-label="Закрыть гайд" onClick={onClose} disabled={saving}><Glyph name="close" /></button>}
    <span className={styles.welcomeIcon} aria-hidden="true">{completed ? <Glyph name="check" /> : <TourStar />}</span>
    <h2 id={title} ref={heading} tabIndex={-1}>{completed ? "Гайд пройден" : "Знакомство с сайтом Профкома"}</h2>
    <p>{completed ? "Чтобы пройти гайд ещё раз, нажми на жёлтую звезду. Инструкции по трекеру и другим разделам ты найдёшь в «Гайдах»." : preview
      ? "Список шагов зависит от выбранной роли. Страницы открываются с правами root."
      : "Посмотри, с чего начать день, кто работает в твоих командах и где обсуждают задачи. Гайд откроет нужные разделы прямо на сайте."}</p>
    {!completed && preview && <fieldset className={styles.rolePicker} disabled={saving}>
      <legend>Роль для просмотра</legend>
      <div className={styles.roleOptions}>
        {SITE_TOUR_PREVIEW_ROLES.map(option => <label key={option.value} className={styles.roleOption}>
          <input type="radio" name={`${title}-role`} value={option.value} checked={preview.role === option.value}
            onChange={() => preview.change(option.value)} />
          <span>{option.label}</span>
        </label>)}
      </div>
    </fieldset>}
    {saveError && <SaveError />}
    <footer className={styles.actions}>
      <button className={styles.secondary} type="button" onClick={completed ? onContinue : onClose} disabled={saving}>
        {completed ? "К последнему шагу" : "Позже"}
      </button>
      <button className={styles.primary} type="button" onClick={completed ? onClose : onContinue} disabled={saving || preparing}>
        {completed ? <>Закрыть гайд <Glyph name="check" /></> :
          preparing ? "Подбираем разделы…" : <>Начать гайд <Glyph name="arrow_back" className={styles.forward} /></>}
      </button>
    </footer>
  </dialog>;
}

function TourStep({ index, steps, go, close, onTracker, saving, saveError, preview }: SaveState & {
  index: number; steps: readonly SiteTourStep[]; go: (index: number) => void; close: () => void; onTracker: () => void;
  preview?: { label: string; choose: () => void };
}) {
  const location = useLocation();
  const step = steps[index];
  const activeKey = stepKey(step);
  const last = index === steps.length - 1;
  const view = siteTourView(step, location);
  const panel = useRef<HTMLElement>(null);
  const spotlight = useSpotlight(view?.anchor, location.key, panel);
  const left = spotlight?.placement.left;
  const titleId = useId();
  const menuId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const selectedStep = useRef<HTMLButtonElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const restoreMenuFocus = useRef(false);
  const stepBody = useRef<HTMLDivElement>(null);
  const stepScroll = useRef(0);
  const openMenu = () => {
    stepScroll.current = stepBody.current?.scrollTop ?? 0;
    setMenuOpen(true);
  };
  useLayoutEffect(() => {
    if (menuOpen) {
      selectedStep.current?.scrollIntoView?.({ block: "nearest" });
      selectedStep.current?.focus({ preventScroll: true });
    } else if (restoreMenuFocus.current) {
      restoreMenuFocus.current = false;
      if (stepBody.current) stepBody.current.scrollTop = stepScroll.current;
      menuButton.current?.focus({ preventScroll: true });
    } else heading.current?.focus({ preventScroll: true });
  }, [activeKey, menuOpen]);

  const dismissMenu = () => {
    restoreMenuFocus.current = true;
    setMenuOpen(false);
  };

  return <div className={styles.layer} data-site-tour-active="">
    {spotlight?.frame && <div className={styles.spotlight} style={spotlight.frame} data-site-tour-spotlight="" aria-hidden="true" />}
    <section ref={panel} className={`${styles.panel} ${spotlight?.placement.top ? styles.panelTop : ""}`}
      style={{
        insetInlineStart: left,
        insetInlineEnd: left === undefined ? undefined : "auto",
      }}
      role="dialog" aria-label={menuOpen ? step.title : undefined} aria-labelledby={menuOpen ? undefined : titleId} onKeyDown={event => {
      if (event.key === "Escape") {
        event.stopPropagation();
        if (menuOpen) dismissMenu();
        else close();
        return;
      }
      if (menuOpen || saving || event.altKey || event.metaKey || event.ctrlKey) return;
      if (event.key === "ArrowLeft" && index > 0) { event.preventDefault();go(index - 1); }
      if (event.key === "ArrowRight") { event.preventDefault();go(index + 1); }
    }}>
      <div className={styles.stepHeader}>
        <button ref={menuButton} type="button" className={styles.stepPicker} aria-label="Разделы гайда"
          aria-describedby={`${menuId}-step`} aria-expanded={menuOpen}
          aria-controls={menuOpen ? menuId : undefined} disabled={saving}
          onClick={menuOpen ? dismissMenu : openMenu}>
          <Glyph name="menu_book" />
          <span className={styles.pickerCaption}><span>Разделы гайда</span><strong id={`${menuId}-step`}>{step.title}</strong></span>
          <Glyph name={menuOpen ? "expand_less" : "expand_more"} />
        </button>
        <button className={styles.close} type="button" aria-label={menuOpen ? "Вернуться к текущему шагу" : "Закрыть гайд"}
          onClick={menuOpen ? dismissMenu : close} disabled={saving}><Glyph name="close" /></button>
      </div>
      {preview && <button className={styles.roleSwitch} type="button" onClick={preview.choose} disabled={saving}>
        <span>Роль для просмотра <strong>{preview.label}</strong></span>
        <span>Сменить</span>
      </button>}
      <progress className={styles.progress} aria-label="Прогресс гайда" value={index + 1} max={steps.length} />
      {menuOpen ? <nav className={`${styles.panelBody} ${styles.stepMenu}`} id={menuId} aria-label="Разделы гайда">
        {getSiteTourGroups(steps).map(group => <section key={group.id} className={styles.stepGroup}>
          <h3>{group.title}</h3>
          <ul>
            {group.steps.map(({ step: item, index: position }) => <li key={stepKey(item)}>
              <button type="button" ref={position === index ? selectedStep : undefined} aria-current={position === index ? "step" : undefined}
                onClick={() => {
                  if (position === index) dismissMenu();
                  else { setMenuOpen(false);go(position); }
                }}>
                <span>{item.title}</span>{position === index && <Glyph name="check" />}
              </button>
            </li>)}
          </ul>
        </section>)}
      </nav> : <div ref={stepBody} className={styles.panelBody} key={activeKey} data-site-tour-body="" tabIndex={0}>
        <h2 id={titleId} ref={heading} tabIndex={-1}>{step.title}</h2>
        <p>{step.body}</p>
        <ul className={styles.points}>{step.points.map(point => <li key={point}>{point}</li>)}</ul>
        {step.group === "tracker" && <button type="button" className={styles.sectionLink} disabled={saving} onClick={onTracker}>
          Открыть гайд по трекеру <Glyph name="arrow_back" className={styles.forward} />
        </button>}
        {view?.prompt && <p className={styles.tip}>{view.prompt}</p>}
        {!view && <button className={styles.sectionLink} type="button" onClick={() => go(index)} disabled={saving}>
          Открыть раздел <Glyph name="arrow_back" className={styles.forward} />
        </button>}
        {saveError && <SaveError />}
      </div>}
      {!menuOpen && <footer className={styles.actions}>
        {index > 0 && <button className={styles.secondary} type="button" onClick={() => go(index - 1)} disabled={saving}><Glyph name="arrow_back" /> Назад</button>}
        <button className={styles.primary} type="button" onClick={() => go(index + 1)} disabled={saving}>
          {last ? "К завершению" : "Дальше"} <Glyph name="arrow_back" className={styles.forward} />
        </button>
      </footer>}
    </section>
  </div>;
}

export function SiteTourLauncher({ className, paused }: { className: string; paused: boolean }) {
  const { session } = useSession();
  const { pathname } = useLocation();
  if (!canUseSiteTour(session) || pathname === "/auth") return null;
  return <SiteTour key={sessionIdentity(session)} session={session} className={className} paused={paused} />;
}

function stepKey(step: SiteTourStep) {
  return `${step.title}:${step.to}`;
}

type TourPosition = "welcome" | "complete" | { stepKey: string } | null;

function SiteTour({ session, className, paused }: { session: Session; className: string; paused: boolean }) {
  const query = useQueryClient();
  const navigate = useConfirmedNavigation();
  const location = useLocation();
  const { pathname, search, hash } = location;
  const [resume] = useState(() => {
    if (!isReload()) return null;
    const saved = history.state?.profkomTour;
    if (saved?.id !== session.user_id || saved.service !== !!session.service_account) return null;
    const role = SITE_TOUR_PREVIEW_ROLES.find(item => item.value === saved.role)?.value ?? "root";
    const current: TourPosition = saved.at === "welcome" || saved.at === "complete" ? saved.at
      : typeof saved.at?.stepKey === "string" ? { stepKey: saved.at.stepKey } : null;
    return { current, role };
  });
  const [current, setCurrent] = useState<TourPosition>(resume?.current ?? null);
  const [dismissed, setDismissed] = useState(false);
  const [previewRole, setPreviewRole] = useState<SiteTourPreviewRole>(resume?.role ?? "root");
  const button = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const details = useRef(new Map<string, string>());
  const identity = sessionIdentity(session);
  const { mutate: acknowledge, isPending: saving, isError: saveError, reset } = useMutation({
    mutationFn: sessionApi.acknowledgeSiteTour,
    onSuccess: () => {
      query.setQueryData<Session>(["session"], value =>
        value && sessionIdentity(value) === identity ? { ...value, site_tour_pending: false } : value);
    },
  });

  const restart = useCallback(() => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    details.current.clear();
    setCurrent("welcome");
  }, []);
  useEffect(() => {
    window.addEventListener(SITE_TOUR_REQUEST_EVENT, restart);
    return () => window.removeEventListener(SITE_TOUR_REQUEST_EVENT, restart);
  }, [restart]);

  const tourPending = session.site_tour_pending === true;
  const open = paused ? null : current ?? (!dismissed && tourPending ? "welcome" : null);
  const preview = session.service_account === true ? { role: previewRole, change: setPreviewRole } : undefined;
  const previewLabel = preview && SITE_TOUR_PREVIEW_ROLES.find(option => option.value === preview.role)?.label;
  const chooseRole = () => {
    details.current.clear();
    setCurrent("welcome");
  };
  const { steps, loading } = useSiteTourAudience(session, open !== null, preview?.role);
  const position = current && typeof current === "object" ? steps.findIndex(step => stepKey(step) === current.stepKey) : -1;

  useLayoutEffect(() => {
    if (!current && !history.state?.profkomTour) return;
    rememberGuide("profkomTour", current ? {
      id: session.user_id, service: !!session.service_account, role: previewRole, at: current,
    } : null);
  }, [location.key, current, session.user_id, session.service_account, previewRole]);

  // When the reader opens a real link, show the next matching step.
  if (position >= 0 && position + 1 < steps.length &&
      !siteTourView(steps[position], location) && siteTourView(steps[position + 1], location)) {
    setCurrent({ stepKey: stepKey(steps[position + 1]) });
  }

  const go = (index: number) => {
    const address = pathname + search + hash;
    if (position >= 0) {
      const previous = steps[position];
      if (address !== previous.to && siteTourView(previous, location)) {
        details.current.set(stepKey(previous), address);
      }
    }
    if (index === steps.length) {
      if (!session.service_account) void tourCompleted(query, session.user_id).catch(() => undefined);
      setCurrent("complete");
      return;
    }
    const step = steps[index];
    const key = stepKey(step);
    const followed = followSiteTourLink(step, pathname);
    const remembered = details.current.get(key);
    const destination = remembered ?? followed ?? step.to;
    const alternateView = !followed && pathname !== step.to.split(/[?#]/, 1)[0] && siteTourView(step, location);
    if (address === destination || alternateView) setCurrent({ stepKey: key });
    else navigate(destination, () => setCurrent({ stepKey: key }));
  };
  const dismiss = () => {
    setDismissed(true);
    setCurrent(null);
    reset();
    window.requestAnimationFrame(() => {
      const target = returnFocus.current?.isConnected ? returnFocus.current : button.current;
      target?.focus({ preventScroll: true });
    });
  };
  const close = (afterClose?: () => void) => {
    if (saving) return;
    const finish = () => { dismiss();afterClose?.(); };
    if (tourPending) {
      // Keep the welcome visible while saving, even if a session refresh reaches us first.
      if (current === null) setCurrent("welcome");
      acknowledge(undefined, { onSuccess: finish });
    } else finish();
  };
  return <>
    <button type="button" ref={button} className={className} aria-label="Интерактивный гайд"
      title="Интерактивный гайд" aria-expanded={open !== null} onClick={restart}>
      <TourStar />
    </button>
    {open !== null && !(position < 0 && typeof open === "object" && loading) && createPortal(open === "welcome" || open === "complete"
      ? <TourDialog completed={open === "complete"} preparing={open === "welcome" && loading}
          onContinue={() => go(open === "welcome" ? 0 : steps.length - 1)}
          onClose={() => close()} saving={saving} saveError={saveError} preview={preview} />
      : <TourStep index={Math.max(0, position)} steps={steps} go={go} close={() => close()} saving={saving} saveError={saveError}
          onTracker={() => close(() => {
            if (!session.service_account) void tourCompleted(query, session.user_id).catch(() => undefined);
            navigate(`/materials/${TRACKER_GUIDE_MATERIAL_ID}`);
          })}
          preview={previewLabel ? { label: previewLabel, choose: chooseRole } : undefined} />, document.body)}
  </>;
}
