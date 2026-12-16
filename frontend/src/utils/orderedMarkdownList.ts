type Edit = { value: string; start: number };
type Item = { indent: string; number: string; delimiter: string; prefixLength: number };
type Line = { text: string; start: number; item: Item | null };

function listLines(value: string, bullets = false): Line[] {
  let start = 0;
  let fence = "";
  return value.split("\n").map(text => {
    const boundary = text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    let item: Item | null = null;
    if (fence) {
      if (boundary && boundary[1][0] === fence[0] && boundary[1].length >= fence.length && !boundary[2].trim()) {
        fence = "";
      }
    } else if (boundary) {
      fence = boundary[1];
    } else {
      const marker = text.match(/^( {0,3})(\d{1,9})([.)])(?:[ \t]+|$)/);
      if (marker) {
        const [prefix, indent, number, delimiter] = marker;
        item = { indent, number, delimiter, prefixLength: prefix.length };
      } else if (bullets) {
        const bullet = text.match(/^( {0,3})([-*+])(?:[ \t]+|$)/);
        if (bullet) item = { indent: bullet[1], number: "", delimiter: bullet[2], prefixLength: bullet[0].length };
      }
    }
    const line = { text, start, item };
    start += text.length + 1;
    return line;
  });
}

function lineAt(lines: Line[], position: number) {
  return lines.findIndex(line => line.start + line.text.length >= position);
}

function siblings(lines: Line[], index: number) {
  const item = lines[index].item;
  if (!item) return [];
  const sameList = (line: Line) => line.item?.indent === item.indent && line.item.delimiter === item.delimiter;
  const belongs = (line: Line) =>
    sameList(line) || !line.text.trim() || line.text.startsWith(item.indent + " ");

  let first = index;
  let last = index;
  while (first > 0 && belongs(lines[first - 1])) first--;
  while (last + 1 < lines.length && belongs(lines[last + 1])) last++;
  return lines.slice(first, last + 1).filter(sameList);
}

function numberItems(lines: Line[], firstNumber: number, edit: Edit): Edit {
  let value = edit.value;
  let start = edit.start;
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    const { indent, number } = line.item!;
    const ordinal = String(firstNumber + index);
    if (ordinal === number) continue;

    const from = line.start + indent.length;
    const to = from + number.length;
    value = value.slice(0, from) + ordinal + value.slice(to);
    if (start >= to) start += ordinal.length - number.length;
    else if (start > from) start = from + Math.min(start - from, ordinal.length);
  }
  return { value, start };
}

export type ListMode = "ordered" | "all";

export function continueMarkdownList(value: string, start: number, end: number, mode: ListMode = "ordered"): Edit | null {
  const lines = listLines(value, mode === "all");
  const index = lineAt(lines, start);
  const line = lines[index];
  if (!line?.item) return null;

  const { indent, number, delimiter, prefixLength } = line.item;
  const bodyStart = line.start + prefixLength;
  const lineEnd = line.start + line.text.length;
  if (start < bodyStart || end > lineEnd) return null;

  const original = number ? siblings(lines, index) : [];
  if (!(value.slice(bodyStart, start) + value.slice(end, lineEnd)).trim()) {
    // Leave a paragraph break after a preceding item so new text is outside its list.
    const gap = line.start > 0 && value[line.start - 2] !== "\n" ? "\n" : "";
    const next = value.slice(0, line.start) + gap + value.slice(lineEnd);
    if (!number) return { value: next, start: line.start + gap.length };
    const nextLines = listLines(next);
    const shift = gap.length - line.text.length;
    const survivors = new Set(original.filter(sibling => sibling !== line)
      .map(sibling => sibling.start < line.start ? sibling.start : sibling.start + shift));
    return numberItems(nextLines.filter(sibling => sibling.item && survivors.has(sibling.start)),
      Number(original[0].item!.number), { value: next, start: line.start + gap.length });
  }

  const marker = `\n${indent}${number ? Number(number) + 1 : ""}${delimiter} `;
  const next = value.slice(0, start) + marker + value.slice(end);
  const edit = { value: next, start: start + marker.length };
  return number ? numberItems(siblings(listLines(next), index), Number(original[0].item!.number), edit) : edit;
}

export function formatOrderedListInput(previous: string, value: string, start: number, inputType: string): Edit | null {
  if (inputType === "insertText") {
    // Both markers are valid empty Markdown items. Insert the gap only once item text
    // arrives so a number such as 1.5 can still be entered at the start of a line.
    const inserted = value.length - previous.length;
    if (inserted <= 0) return null;
    const caret = start - inserted;
    const entry = value.slice(caret, start);
    const lineStart = caret > 0 ? previous.lastIndexOf("\n", caret - 1) + 1 : 0;
    const leading = previous.slice(lineStart, caret);
    if (!/^ {0,3}1[.)]$/.test(leading) || /^\s/.test(entry) || (leading.endsWith(".") && /^\d/.test(entry))) return null;
    const lines = listLines(previous);
    const line = lines[lineAt(lines, caret)];
    if (!line?.item || caret !== line.start + line.text.length) return null;
    return { value: value.slice(0, caret) + " " + value.slice(caret), start: start + 1 };
  }

  const removed = previous.length - value.length;
  if (!inputType.startsWith("delete") || removed <= 0) return null;
  const lines = listLines(previous);
  const end = start + removed;
  const index = lines.findIndex(line =>
    line.item && line.start < end && line.start + line.item.prefixLength > start);
  if (index < 0) return null;

  const original = siblings(lines, index);
  const survivors = new Set(original.filter(line => line.start < start || line.start >= end)
    .map(line => line.start >= end ? line.start - removed : line.start));
  const remaining = listLines(value).filter(line => line.item && survivors.has(line.start));
  const edit = numberItems(remaining, Number(original[0].item!.number), { value, start });
  return edit.value === value ? null : edit;
}
