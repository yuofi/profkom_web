import { useRef, type ChangeEvent, type KeyboardEvent } from "react";
import { continueMarkdownList, formatOrderedListInput, type ListMode } from "../../utils/orderedMarkdownList";

export function useMarkdownLists(value: string, mode?: ListMode) {
  const plainBreak = useRef(false);

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (!mode || event.key !== "Enter") return null;
    plainBreak.current = event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
      || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
    if (plainBreak.current) return null;
    const node = event.currentTarget;
    return continueMarkdownList(value, node.selectionStart, node.selectionEnd, mode);
  }

  function keyUp(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter") plainBreak.current = false;
  }

  function change(event: ChangeEvent<HTMLTextAreaElement>) {
    const native = event.nativeEvent as InputEvent;
    const skip = plainBreak.current;
    plainBreak.current = false;
    if (!mode || native.isComposing) return null;
    const node = event.currentTarget;
    // Virtual keyboards can replace the selection with a newline without a keydown.
    if (native.inputType === "insertLineBreak" || native.inputType === "insertParagraph") {
      const start = node.selectionStart - 1;
      if (skip || node.value[start] !== "\n") return null;
      const end = value.length - (node.value.length - node.selectionStart);
      return continueMarkdownList(value, start, end, mode);
    }
    return formatOrderedListInput(value, node.value, node.selectionStart, native.inputType ?? "");
  }

  return { keyDown, keyUp, change };
}
