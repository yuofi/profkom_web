import { tourBounds } from "./tourBounds";
// The outline lives outside the highlighted element so it works the same on
// inline links, cards, scroll containers and form controls.
type Corner = "br" | "bl" | "tr" | "tl";
const corners: Corner[] = ["br", "bl", "tr", "tl"];
const gutter = 14;

function collision(rect: DOMRect, panel: DOMRect, corner: Corner) {
  const x = corner[1] === "l" ? gutter : innerWidth - gutter - panel.width;
  const y = corner[0] === "t" ? gutter : innerHeight - gutter - panel.height;
  const width = Math.min(x+panel.width, rect.right+18) - Math.max(x, rect.left-18);
  const height = Math.min(y+panel.height, rect.bottom+18) - Math.max(y, rect.top-18);
  return Math.max(0, width) * Math.max(0, height);
}

export function placePractice(target: HTMLElement, panel: HTMLElement, current: Corner): Corner {
  const box = panel.getBoundingClientRect();
  const popover = target.closest("[data-anchored-popover]");
  const mobile = innerWidth <= 890;
  let rect = tourBounds(target);
  if (!popover && (rect.top < gutter || rect.bottom > innerHeight-gutter)) {
    target.scrollIntoView({block:rect.height > innerHeight-50 ? "start":"center",inline:"nearest",behavior:"instant"});
    rect = tourBounds(target);
  }
  if (!collision(rect, box, current)) return current;
  // Prefer a small scroll to a corner change when there is enough room.
  if (!popover && !target.closest("dialog,[inert]") && rect.height+box.height+54 <= innerHeight) {
    const dy = current[0] === "b" ? rect.bottom + box.height + 36 - innerHeight : rect.top - box.height - 36;
    if (mobile || Math.abs(dy) < 260) {
      window.scrollBy({top:dy,behavior:"instant"});
      rect = tourBounds(target);
      if (!collision(rect, box, current)) return current;
    }
  }
  const choices = mobile ? corners.filter(c=>c[1]==="r") : corners;
  let best = current;
  for (const candidate of choices) {
    if (collision(rect, box, candidate) < collision(rect, box, best)) best = candidate;
  }
  return best;
}

export function drawPracticeRing(target: HTMLElement, ring: HTMLElement) {
  const rect = tourBounds(target);
  const origin = ring.parentElement!.getBoundingClientRect();
  const pad = rect.height < 50 ? 5 : 8;
  const x = Math.max(5, Math.floor(rect.left)-pad);
  const y = Math.max(4, Math.floor(rect.top)-pad);
  const width = Math.min(innerWidth-5, Math.ceil(rect.right)+pad)-x;
  const height = Math.min(innerHeight-4, Math.ceil(rect.bottom)+pad)-y;
  ring.hidden = width<=0 || height<=0 || rect.height<=0 || y>=innerHeight || y+height<=0;
  Object.assign(ring.style, {
    left: (x-origin.left)+"px", top:(y-origin.top)+"px",
    width:width+"px", height:height+"px",
    borderRadius:(height<60 ? 10 : 15)+"px"
  });
}
