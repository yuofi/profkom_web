import { useEffect, useRef, useState, type PointerEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import s from "./Collection.module.css";

export function moveBadge(items: string[], from: number, to: number) {
  const next = [...items];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

type Drag = {
  id: number;
  button: HTMLButtonElement;
  from: number;
  to: number;
  x: number;
  y: number;
  active: boolean;
  frame: number;
  edgeSince?: number;
};

function slot(drag: Drag) {
  const grid = drag.button.parentElement!;
  const rect = grid.getBoundingClientRect();
  const { x, y } = drag;
  if (x < rect.left - 12 || x > rect.right + 12 || y < rect.top - 12 || y > rect.bottom + 12) return -1;
  let best = -1;
  let nearest = Infinity;
  for (const child of grid.children) {
    const box = child.getBoundingClientRect();
    const distance = Math.hypot(x - box.left - box.width / 2, y - box.top - box.width / 2);
    if (distance < nearest) {
      nearest = distance;
      best = Number((child as HTMLElement).style.order);
    }
  }
  return best;
}

// Keep the original button mounted and captured. CSS order moves the placeholder
// without interrupting a touch gesture or changing the saved order before drop.
export function useBadgeOrder(items: string[], enabled: boolean, commit: (from: number, to: number) => void) {
  const current = useRef<Drag | null>(null);
  const signature = items.join("|");
  const suppressClick = useRef(false);
  const [preview, setPreview] = useState<{from:number; to:number; src:string} | null>(null);
  const ghost = useRef<HTMLImageElement>(null);

  function stop() {
    const drag = current.current;
    if (!drag) return;
    current.current = null;
    cancelAnimationFrame(drag.frame);
    if (drag.button.hasPointerCapture(drag.id)) drag.button.releasePointerCapture(drag.id);
    setPreview(null);
  }

  useEffect(() => {
    if (!enabled) return;
    const escape = (event: globalThis.KeyboardEvent) => { if (event.key === "Escape") stop(); };
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", stop);
      stop();
    };
  }, [enabled, signature]);

  function draw(drag: Drag) {
    if (current.current !== drag) return;
    const edge = 64;
    const distance = drag.y < edge ? drag.y - edge : Math.max(0, drag.y + edge - window.innerHeight);
    // Let a quick horizontal drop on the bottom row finish before scrolling.
    const now = performance.now();
    drag.edgeSince = distance ? (drag.edgeSince ?? now) : undefined;
    if (drag.edgeSince !== undefined && now - drag.edgeSince >= 250) {
      window.scrollBy(0, Math.sign(distance) * Math.min(14, Math.ceil(Math.abs(distance) / 4)));
    }
    if (ghost.current) ghost.current.style.transform = `translate3d(${drag.x}px, ${drag.y}px, 0) translate(-50%, -50%) rotate(-5deg)`;
    const to = slot(drag);
    if (drag.to !== to) {
      drag.to = to;
      setPreview(prev => prev && { ...prev, to });
    }
    drag.frame = requestAnimationFrame(() => draw(drag));
  }

  function start(event: PointerEvent<HTMLButtonElement>, from: number) {
    if (!event.isPrimary || event.button !== 0 || current.current) return;
    suppressClick.current = false;
    // Allow normal swipes on the artwork. Only the grip blocks touch scrolling.
    if (event.pointerType === "touch" && !(event.target as Element).closest("[data-grip]")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    current.current = { button:event.currentTarget, id:event.pointerId, from, to:from,
      x:event.clientX, y:event.clientY, active:false, frame:0 };
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const drag = current.current;
    if (!drag || drag.id !== event.pointerId) return;
    if (!drag.active) {
      if (Math.hypot(drag.x-event.clientX, drag.y-event.clientY) < 6) return;
      drag.active = suppressClick.current = true;
      setPreview({ from:drag.from, to:drag.to, src:drag.button.querySelector("img")!.src });
      drag.frame = requestAnimationFrame(() => draw(drag));
    }
    drag.x = event.clientX;
    drag.y = event.clientY;
  }

  function finish(event: PointerEvent<HTMLButtonElement>) {
    const drag = current.current;
    if (!drag || drag.id !== event.pointerId) return;
    const to = drag.active ? slot({ ...drag, x:event.clientX, y:event.clientY }) : -1;
    stop();
    if (to >= 0 && to !== drag.from) commit(drag.from, to);
  }

  function step(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (!event.shiftKey || current.current || !["ArrowLeft","ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    const next = index + (event.key === "ArrowLeft" ? -1 : 1);
    if (next >= 0 && next < items.length) commit(index, next);
  }

  const order = preview && preview.to >= 0 ? moveBadge(items, preview.from, preview.to) : items;
  return {
    dragging: !!preview,
    bind: (index: number) => enabled ? {
      style: { order: order.indexOf(items[index]) },
      "data-moving": index === preview?.from || undefined,
      "aria-keyshortcuts": "Shift+ArrowLeft Shift+ArrowRight",
      onPointerDown: (event: PointerEvent<HTMLButtonElement>) => start(event, index),
      onPointerMove: move, onPointerUp: finish, onPointerCancel: stop, onLostPointerCapture: stop,
      onClickCapture: (event: React.MouseEvent<HTMLButtonElement>) => {
        if (suppressClick.current && event.detail) {
          event.stopPropagation();
          suppressClick.current = false;
        }
      },
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => step(event, index),
    } : {},
    overlay: preview && createPortal(<img ref={ghost} className={s.ghost} alt="" src={preview.src} />, document.body),
  };
}
