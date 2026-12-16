import { expect, it } from "vitest";
import { continueMarkdownList, formatOrderedListInput } from "./orderedMarkdownList";

it.each([".", ")"])("adds a separator after a typed 1%s marker", delimiter => {
  const marker = `1${delimiter}`;
  expect(formatOrderedListInput(marker, marker + "а", 3, "insertText")).toEqual({
    value: marker + " а", start: 4,
  });
  expect(formatOrderedListInput(marker, marker + " ", 3, "insertText")).toBeNull();
});

it("keeps numbers and fenced code as literal text", () => {
  expect(formatOrderedListInput("1.", "1.5", 3, "insertText")).toBeNull();
  expect(continueMarkdownList("1.5", 3, 3)).toBeNull();
  const code = "```text\n1) слово\n```";
  const caret = code.indexOf("\n```");
  expect(continueMarkdownList(code, caret, caret)).toBeNull();
});

it("splits an item at the caret and renumbers the following items", () => {
  expect(continueMarkdownList("1) АБ\n2) В", 4, 4)).toEqual({ value: "1) А\n2) Б\n3) В", start: 8 });
});

it("leaves a paragraph break after exiting an empty list item", () => {
  expect(continueMarkdownList("1. А\n2. ", 8, 8)).toEqual({ value: "1. А\n\n", start: 6 });
  expect(continueMarkdownList("1)", 2, 2)).toEqual({ value: "", start: 0 });
});

it("keeps the caret before the next item when its number gets shorter", () => {
  expect(formatOrderedListInput("8. А\n9. Б\n10. В\n11. Г", "8. А\n10. В\n11. Г", 5, "deleteContentForward")).toEqual({
    value: "8. А\n9. В\n10. Г", start: 5,
  });
});

it("keeps unrelated Markdown untouched when the first item is removed", () => {
  const previous = "1) А\n2) Б\n3) В\n\nЗаметка\n\n4. Г\n9. Д";
  expect(formatOrderedListInput(previous, previous.slice(5), 0, "deleteByCut")).toEqual({
    value: "1) Б\n2) В\n\nЗаметка\n\n4. Г\n9. Д", start: 0,
  });
});

it.each(["-", "*", "+"])("continues and exits a %s list in guides, preserving its indent", bullet => {
  const marker = "  " + bullet + " ";
  const line = marker + "А";
  const first = continueMarkdownList(line + "Б", line.length, line.length, "all");
  expect(first).toEqual({ value: line + "\n" + marker + "Б", start: line.length + 1 + marker.length });
  const empty = line + "\n" + marker;
  expect(continueMarkdownList(empty, empty.length, empty.length, "all")).toEqual({
    value: line + "\n\n", start: line.length + 2,
  });
  expect(continueMarkdownList(line, line.length, line.length, "ordered")).toBeNull();
});

it.each(["---", "-5", "*курсив*", "**жирный**", "    - код", "~~~\n* код", "```profkom-html id=a\n- код"])(
  "does not turn literal guide content into a bullet list (%s)", text => {
    expect(continueMarkdownList(text, text.length, text.length, "all")).toBeNull();
  },
);

it("does not renumber other lists around a bullet list", () => {
  expect(continueMarkdownList("1. А\n- Б\n3. В", 8, 8, "all")).toEqual({
    value: "1. А\n- Б\n- \n3. В", start: 11,
  });
});
