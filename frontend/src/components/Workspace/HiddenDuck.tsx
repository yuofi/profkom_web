import { useLayoutEffect, useRef } from "react";
import s from "./Collection.module.css";

const hidingPlaces: Record<string, [string, number, 'left'|'right'|'under'|'above']> = {
  "/": ['[data-site-tour-anchor="my-teams"]', .68, 'above'],
  "/blocks": ['ul[aria-label="Блоки Профкома"]', .76, 'left'],
  "/events": ['[aria-label="Лента мероприятий"]', .87, 'right'],
  "/calendar": ['[role="grid"],table', .34, 'under'],
  "/tasks": ['[aria-label="Активные фильтры"]', .93, 'right'],
  "/contacts": ['[data-site-tour-anchor="contact-filters"]', .58, 'under'],
  "/materials": ['[data-site-tour-anchor="guide-filters"]', .82, 'above'],
};

export function HiddenDuck({path, busy, collect}: {path:string; busy:boolean; collect:()=>void}) {
  const ref = useRef<HTMLButtonElement>(null);
  const place = hidingPlaces[path];
  useLayoutEffect(() => {
    const button = ref.current;
    const main = button?.closest("main");
    if (!place || !button || !main) return;
    const [selector, fraction, edge] = place;
    const arrange = () => {
      button.hidden = !!document.querySelector("[data-site-tour-active],[data-practice-panel]");
      if (button.hidden || !button.offsetParent) return;
      const origin = button.offsetParent.getBoundingClientRect();
      const bounds = main.getBoundingClientRect();
      const anchor = main.querySelector(selector)?.getBoundingClientRect();
      const area = anchor && anchor.height > 100 ? anchor : bounds;
      let x = edge === "right" ? bounds.right : bounds.left;
      let y = area.top + 16 + Math.max(0, area.height - 32) * fraction;
      if (anchor?.width && (edge === "above" || edge === "under")) {
        const cx = anchor.left + anchor.width * fraction;
        const cy = edge === "above" ? anchor.top - 9 : anchor.bottom + 9;
        // Don't sit on a form control if the space between sections collapses.
        const overlaps = Array.from(main.querySelectorAll("a,button,input,select,summary,[role=button]")).some(el => {
          if (el === button) return false;
          const r = el.getBoundingClientRect();
          return r.left < cx+16 && r.right > cx-16 && r.top < cy+16 && r.bottom > cy-16;
        });
        if (!overlaps && cy > bounds.top+16 && cy < bounds.bottom-16) { x=cx; y=cy; }
      }
      button.style.left = Math.round(Math.max(0, Math.min(innerWidth - 32, x - 16)) - origin.left) + "px";
      button.style.top = Math.round(y - 16 - origin.top) + "px";
    };
    const resize = new ResizeObserver(arrange);
    resize.observe(main);
    let frame=0;
    const changes = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame=requestAnimationFrame(arrange);
    });
    changes.observe(document.body, {subtree:true, childList:true});
    arrange();
    return () => { resize.disconnect(); changes.disconnect(); cancelAnimationFrame(frame); };
  },[place]);
  if (!place) return null;
  return <button ref={ref} type="button" aria-label="Уточка" className={s.duck} hidden
    disabled={busy} onClick={collect}><img alt="" src="/achievements/duck.jpg"/></button>;
}
