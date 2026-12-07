import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Session } from "../../utils/api/contract";
import { sessionApi } from "../../utils/api/session.api";
import { isDemoMode } from "../../utils/demoData";
import { sessionIdentity, useSession } from "../../utils/session";
import { useConfirmedNavigation } from "./unsavedChangesHooks";
import { Glyph } from "./WorkspaceUI";
import { followSiteTourLink, serviceAccountTourSteps, siteTourSteps, siteTourView } from "./siteTourSteps";
import { canUseSiteTour, SITE_TOUR_REQUEST_EVENT } from "./siteTourLaunch";
import styles from "./SiteTour.module.css";

type Frame = { left: number; top: number; width: number; height: number };
type PanelPlacement = { top: boolean; left?: number; maxHeight?: number };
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
      const current = root.querySelector(selector) ?? root.querySelector("main h1");
      if (current && current !== target) {
        resize?.disconnect();
        resize?.observe(root);
        resize?.observe(current);
        if (panel.current) resize?.observe(panel.current);
      }
      let box = current?.getBoundingClientRect();
      const card = panel.current?.getBoundingClientRect();
      const content = panel.current?.querySelector("[data-site-tour-body]");
      let placement = bottomPlacement;
      if (current && box && box.width && box.height && card && content) {
        const narrow = window.innerWidth <= 700;
        const margin = narrow ? 14 : 22;
        const rightEdge = window.innerWidth - margin;
        const beside = box.left < rightEdge && box.right > rightEdge - card.width;
        const screenHeight = window.innerHeight;
        const idealHeight = Math.min(card.height - content.clientHeight + content.scrollHeight,
          narrow ? screenHeight * .54 : screenHeight - margin * 2);
        const roomAbove = () => box!.top - margin - 14;
        const roomBelow = () => screenHeight - box!.bottom - margin - 14;
        const roomLeft = () => box!.left - margin - 14;
        if (!browsing && (box.top < 12 || box.bottom > screenHeight - 12 ||
            beside && Math.max(roomAbove(), roomBelow()) < idealHeight && (narrow || roomLeft() < card.width))) {
          // A route may scroll back to the top or render more rows after its first paint.
          const preferredTop = Math.max(12, Math.min(92, screenHeight - idealHeight - margin - 14 - box.height));
          window.scrollBy({ top: box.top - preferredTop, behavior: "instant" });
          box = current.getBoundingClientRect();
        }
        if (beside && roomBelow() < idealHeight) {
          if (!narrow && roomLeft() >= card.width) {
            placement = { top: false, left: Math.floor(box.left - card.width - 14) };
          } else {
            // A short page may not scroll far enough to clear the target.
            const top = roomAbove() > roomBelow();
            placement = { top, maxHeight: Math.max(176, Math.floor(top ? roomAbove() : roomBelow())) };
          }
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
            previous.placement.maxHeight === placement.maxHeight &&
            (stored === frame || stored && frame && stored.left === left && stored.top === top &&
              stored.width === width && stored.height === height)) return previous;
        return { selector, address, frame, placement };
      });
    };
    const schedule = () => { if (!pending) pending = window.requestAnimationFrame(measure); };
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    const mutation = new MutationObserver(schedule);
    mutation.observe(root, { childList: true, subtree: true });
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

function SaveError() {
  return <p className={styles.error} role="alert">Не удалось сохранить прохождение. Попробуй закрыть гайд ещё раз.</p>;
}

function Welcome({ onStart, onClose, saving, saveError }: SaveState & { onStart: () => void; onClose: () => void }) {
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

  return <dialog ref={dialog} className={styles.welcome} aria-labelledby={title}
    onCancel={event => { event.preventDefault();onClose(); }}>
    <button className={styles.close} type="button" aria-label="Закрыть гайд" onClick={onClose} disabled={saving}><Glyph name="close" /></button>
    <span className={styles.welcomeIcon} aria-hidden="true"><TourStar /></span>
    <h2 id={title} ref={heading} tabIndex={-1}>Знакомство с сайтом Профкома</h2>
    <p>Посмотри, с чего начать день, кто работает в твоих командах и где обсуждают задачи. Гайд откроет нужные разделы прямо на сайте.</p>
    {saveError && <SaveError />}
    <footer className={styles.actions}>
      <button className={styles.secondary} type="button" onClick={onClose} disabled={saving}>Позже</button>
      <button className={styles.primary} type="button" onClick={onStart} disabled={saving}>Начать гайд <Glyph name="arrow_back" className={styles.forward} /></button>
    </footer>
  </dialog>;
}

function TourStep({ index, steps, go, close, saving, saveError }: SaveState & {
  index: number; steps: typeof siteTourSteps; go: (index: number) => void; close: () => void;
}) {
  const location = useLocation();
  const step = steps[index];
  const last = index === steps.length - 1;
  const view = siteTourView(step, location);
  const panel = useRef<HTMLElement>(null);
  const spotlight = useSpotlight(view?.anchor, location.key, panel);
  const maxHeight = spotlight?.placement.maxHeight;
  const left = spotlight?.placement.left;
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, [index]);

  return <div className={styles.layer}>
    {spotlight?.frame && <div className={styles.spotlight} style={spotlight.frame} data-site-tour-spotlight="" aria-hidden="true" />}
    <section ref={panel} className={`${styles.panel} ${spotlight?.placement.top ? styles.panelTop : ""}`}
      style={{
        maxHeight: maxHeight ? `min(var(--tour-panel-max), ${maxHeight}px)` : undefined,
        insetInlineStart: left,
        insetInlineEnd: left === undefined ? undefined : "auto",
      }}
      role="dialog" aria-labelledby={titleId} onKeyDown={event => {
      if (event.key === "Escape") { event.stopPropagation();close(); }
      if (saving || event.altKey || event.metaKey || event.ctrlKey || event.target instanceof HTMLSelectElement) return;
      if (event.key === "ArrowLeft" && index > 0) { event.preventDefault();go(index - 1); }
      if (event.key === "ArrowRight" && !last) { event.preventDefault();go(index + 1); }
    }}>
      <div className={styles.stepHeader}>
        <span className={styles.stepLabel}>Интерактивный гайд</span>
        <select className={styles.stepSelect} aria-label="Перейти к шагу" value="" disabled={saving}
          onChange={event => go(Number(event.target.value))}>
          <option value="" disabled>Все шаги</option>
          {steps.map((item, position) => <option value={position} key={item.title}>{item.title}</option>)}
        </select>
        <button className={styles.close} type="button" aria-label="Закрыть гайд" onClick={close} disabled={saving}><Glyph name="close" /></button>
      </div>
      <progress className={styles.progress} aria-label="Прогресс гайда" value={index + 1} max={steps.length} />
      <div className={styles.panelBody} key={index} data-site-tour-body="" tabIndex={0}>
        <h2 id={titleId} ref={heading} tabIndex={-1}>{step.title}</h2>
        <p>{step.body}</p>
        <ul className={styles.points}>{step.points.map(point => <li key={point}>{point}</li>)}</ul>
        {view?.prompt && <p className={styles.tip}>{view.prompt}</p>}
        {!view && <button className={styles.sectionLink} type="button" onClick={() => go(index)} disabled={saving}>
          Открыть раздел <Glyph name="arrow_back" className={styles.forward} />
        </button>}
        {saveError && <SaveError />}
      </div>
      <footer className={styles.actions}>
        {index > 0 && <button className={styles.secondary} type="button" onClick={() => go(index - 1)} disabled={saving}><Glyph name="arrow_back" /> Назад</button>}
        <button className={styles.primary} type="button" onClick={last ? close : () => go(index + 1)} disabled={saving}>
          {last ? "Готово" : "Дальше"} {last ? <Glyph name="check" /> : <Glyph name="arrow_back" className={styles.forward} />}
        </button>
      </footer>
    </section>
  </div>;
}

export function SiteTourLauncher({ className, paused }: { className: string; paused: boolean }) {
  const { session } = useSession();
  const { pathname } = useLocation();
  if (!canUseSiteTour(session) || pathname === "/auth") return null;
  return <SiteTour key={sessionIdentity(session)} session={session} className={className} paused={paused} />;
}

function SiteTour({ session, className, paused }: { session: Session; className: string; paused: boolean }) {
  const steps = session.service_account ? serviceAccountTourSteps : siteTourSteps;
  const query = useQueryClient();
  const navigate = useConfirmedNavigation();
  const location = useLocation();
  const { pathname, search, hash } = location;
  const [current, setCurrent] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const details = useRef(new Map<number, string>());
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
    setCurrent(-1);
  }, []);
  useEffect(() => {
    window.addEventListener(SITE_TOUR_REQUEST_EVENT, restart);
    return () => window.removeEventListener(SITE_TOUR_REQUEST_EVENT, restart);
  }, [restart]);

  // Keep the text in sync both for a tour transition and when the reader follows the real link.
  if (current !== null && current >= 0 && current + 1 < steps.length &&
      !siteTourView(steps[current], location) && siteTourView(steps[current + 1], location)) {
    setCurrent(current + 1);
  }

  const demoPending = isDemoMode && session.site_tour_pending === true;
  const open = paused ? null : current ?? (!dismissed && demoPending ? -1 : null);
  const go = (index: number) => {
    if (current !== null && current >= 0) {
      const previous = steps[current];
      if (pathname + search !== previous.to && siteTourView(previous, location)) {
        details.current.set(current, pathname + search + hash);
      }
    }
    const step = steps[index];
    const followed = followSiteTourLink(step, pathname);
    const remembered = details.current.get(index);
    if (!followed && siteTourView(step, location)) setCurrent(index);
    else navigate(remembered ?? followed ?? step.to, () => setCurrent(index));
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
  const close = () => {
    if (saving) return;
    if (demoPending) {
      // Keep the welcome visible while saving, even if a session refresh reaches us first.
      if (current === null) setCurrent(-1);
      acknowledge(undefined, { onSuccess: dismiss });
    } else dismiss();
  };
  return <>
    <button type="button" ref={button} className={className} aria-label="Интерактивный гайд"
      title="Интерактивный гайд" aria-expanded={open !== null} onClick={restart}>
      <TourStar />
    </button>
    {open !== null && createPortal(open < 0
      ? <Welcome onStart={() => go(0)} onClose={close} saving={saving} saveError={saveError} />
      : <TourStep index={open} steps={steps} go={go} close={close} saving={saving} saveError={saveError} />, document.body)}
  </>;
}
