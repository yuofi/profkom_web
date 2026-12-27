// Some flex/grid items fill the entire row even if just one action is available.
function union(items: DOMRect[]): DOMRect | null {
  const boxes = items.filter(r => r.width > 0 && r.height > 0);
  if (!boxes.length) return null;
  const left = Math.min(...boxes.map(r => r.left));
  const top = Math.min(...boxes.map(r => r.top));
  return new DOMRect(left, top, Math.max(...boxes.map(r => r.right)) - left,
    Math.max(...boxes.map(r => r.bottom)) - top);
}

function textBounds(element: Element) {
  const range = document.createRange();
  range.selectNodeContents(element);
  return Array.from(range.getClientRects());
}

export function tourBounds(target: Element): DOMRect {
  const box = target.getBoundingClientRect();
  const label = target.getAttribute("aria-label");
  if (target.matches("h1,summary") && !target.querySelector("button,input")) {
    const lines = textBounds(target);
    if (target.matches("header h1") && target.nextElementSibling?.matches("p")) {
      lines.push(...textBounds(target.nextElementSibling));
    }
    const bounds = union(lines);
    if (bounds && target.matches("summary")) return new DOMRect(box.left, box.top, bounds.right - box.left, box.height);
    return bounds ?? box;
  }
  if (target.matches('section[aria-label="Чеклист задачи"] li > label')) {
    return union(textBounds(target)) ?? box;
  }
  // With desktop rows, frame the requested column across executors. Stacked
  // mobile cards place each field at a different vertical position.
  const list = target.closest('ul[aria-label="Исполнители"]');
  if (list && list.getBoundingClientRect().width >= 830) {
    const column = ['label:has(input[aria-label^="Часы:"])','div:has(> [aria-label^="Оценка:"])','output']
      .find(selector => target.matches(selector));
    if (column) return union(Array.from(list.querySelectorAll(column), el => el.getBoundingClientRect())) ?? box;
  }
  let selector: string;
  switch (label) {
    case "Активные фильтры":
      selector = ":scope > span,:scope > button";
      break;
    case "Путь задачи":
      selector = '[aria-current="page"]';
      break;
    case "Действия блока":
    case "Вкладки мероприятия":
    case "Показать мероприятия":
    case "Представление календаря":
    case "Статус, тип и приоритет":
    case "Сведения о задаче":
      selector = 'a,button,[role="tab"]';
      break;
    case "Действия подмероприятия":
      selector = 'a[href^="/reports?"],a[href^="/meetings/"]';
      break;
    case "Параметры мероприятия":
      selector = ':scope > label:has(input[type="checkbox"]),:scope > div:has(input[name="starts"])';
      break;
    default:
      return box;
  }
  const visible = Array.from(target.querySelectorAll(selector))
    .filter(el => !el.closest('[hidden],dialog,[aria-hidden="true"]') && getComputedStyle(el).visibility === "visible")
    .map(el => el.getBoundingClientRect());
  return union(visible) ?? union(textBounds(target)) ?? box;
}
