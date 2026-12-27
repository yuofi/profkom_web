import {
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
  type Ref,
} from "react";
import { MarkdownContent } from "./MarkdownContent";
import { Glyph } from "./WorkspaceUI";
import { editorShortcut } from "../../utils/editorShortcuts";
import { INLINE_IMAGE_ACCEPT } from "../../utils/filePolicy";
import { insertMarkdown, transformMarkdownLines } from "../../utils/markdown";
import { useMarkdownLists } from "./useMarkdownLists";
import type { ListMode } from "../../utils/orderedMarkdownList";
import { FormattingTool as EditorTool, FormattingMenu, EditorIcon } from "./MarkdownTools";
import editor from "./MarkdownEditor.module.css";
import type { UserRef } from "../../utils/api/contract";

type Snapshot = { value: string; start: number; end: number };
export interface MarkdownInsertTools {
  insert: (source: string) => void;
}
type FileHandler = (files: File[], insert: MarkdownInsertTools["insert"]) => void;
export interface MarkdownEditorHandle {
  appendBlock: (source: string) => void;
}
/** The extension receives an event callback; rendering it never reads the textarea selection. */
function InsertTools({
  render,
  insert,
}: {
  render: (tools: MarkdownInsertTools) => ReactNode;
  insert: (source: string) => void;
}) {
  return render({ insert });
}
export interface MarkdownEditorProps {
  value: string;
  onChange: (value: string) => void;
  ref?: Ref<MarkdownEditorHandle>;
  draft?: boolean;
  label?: string;
  name?: string;
  rows?: number;
  context?: "material" | "comment" | "result" | "task";
  placeholder?: string;
  disabled?: boolean;
  autoLists?: ListMode;
  /** A cohesive comment frame; other editor contexts keep their established layout. */
  variant?: "default" | "comment";
  footer?: ReactNode;
  mentionUsers?: UserRef[];
  /** Form state of the source field, as for the other fields of a form. */
  required?: boolean;
  invalid?: boolean;
  describedBy?: string;
  /** A scoped editor extension; ordinary Markdown contexts never enable guide inserts. */
  renderInsertTools?: (tools: MarkdownInsertTools) => ReactNode;
  /** Mounted only while preview is open, so a remote preview does no background work. */
  renderPreview?: () => ReactNode;
  /** Receives images from the active text field. The handler inserts source synchronously. */
  onImageFiles?: FileHandler;
  /** Replaces the text field's image drop handler with a single target for the entire frame. */
  onDropFiles?: FileHandler;
}

/** The source stays Markdown: inserting a command never rewrites the rest of a document. */
export function MarkdownEditor({
  value,
  onChange,
  ref,
  label = "Содержимое в Markdown",
  name,
  rows = 18,
  context = "material",
  placeholder,
  disabled = false,
  variant = "default",
  footer,
  mentionUsers,
  required,
  invalid,
  describedBy,
  renderInsertTools,
  renderPreview,
  onImageFiles,
  onDropFiles,
  autoLists,
}: MarkdownEditorProps) {
  const input = useRef<HTMLTextAreaElement>(null),
    fieldId = useId(),
    Field = variant === "comment" ? "label" : "div";
  const imageInput = useRef<HTMLInputElement>(null);
  const selection = useRef<{ start: number; end: number; scrollTop?: number } | null>(null);
  const imageCaret = useRef<typeof selection.current>(null);
  const handlesImages = !!onImageFiles;
  const [draggingFiles, setDraggingFiles] = useState(false);
  const beforeInput = useRef<Snapshot | null>(null);
  const lists = useMarkdownLists(value, autoLists);
  const undo = useRef<Snapshot[]>([]);
  const redo = useRef<Snapshot[]>([]);
  const [preview, setPreview] = useState(false),
    [stacks, setStacks] = useState({ undo: false, redo: false });
  /** The undo/redo stacks live in refs; their emptiness is what the buttons show. */
  const track = () =>
    setStacks((current) =>
      current.undo === !!undo.current.length && current.redo === !!redo.current.length
        ? current
        : { undo: !!undo.current.length, redo: !!redo.current.length },
    );
  const remember = (stack: Snapshot[], item: Snapshot) => {
    stack.push(item);
    if (stack.length > 100) stack.shift();
  };
  const snapshot = (): Snapshot => ({
    value,
    start: input.current?.selectionStart ?? value.length,
    end: input.current?.selectionEnd ?? value.length,
  });
  const emit = (next: string, start: number, end = start) => {
    beforeInput.current = null;
    track();
    selection.current = { start, end };
    onChange(next);
  };
  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return;
    const command = selection.current;
    // Completing an upload replaces its Markdown destination while the user may be typing elsewhere.
    const next =
      command ?? (handlesImages && document.activeElement === node ? imageCaret.current : null);
    if (!next) return;
    selection.current = null;
    if (command) node.focus();
    node.setSelectionRange(next.start, next.end);
    if (next.scrollTop !== undefined) node.scrollTop = next.scrollTop;
    if (handlesImages)
      imageCaret.current = {
        start: node.selectionStart,
        end: node.selectionEnd,
        scrollTop: node.scrollTop,
      };
  }, [value, preview, handlesImages]);
  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return;
    // Native beforeinput runs before the DOM caret moves; onChange already sees the new caret.
    const capture = () => {
      beforeInput.current = { value, start: node.selectionStart, end: node.selectionEnd };
    };
    node.addEventListener("beforeinput", capture);
    return () => node.removeEventListener("beforeinput", capture);
  }, [value, preview]);
  const insert = (before: string, after = "", fallback = "") => {
    if (disabled) return;
    const old = snapshot();
    remember(undo.current, old);
    redo.current = [];
    const selected = value.slice(old.start, old.end);
    const middle = selected || fallback;
    setPreview(false);
    emit(
      insertMarkdown(value, old.start, old.end, before + (selected ? "" : fallback), after),
      old.start + before.length,
      old.start + before.length + middle.length,
    );
  };
  const insertSource = (source: string, atEnd = false) => {
    if (disabled) return;
    const old = snapshot();
    remember(undo.current, old);
    redo.current = [];
    setPreview(false);
    const start = atEnd ? value.length : old.start,
      end = atEnd ? start : old.end;
    emit(value.slice(0, start) + source + value.slice(end), start + source.length);
  };
  useImperativeHandle(ref, () => ({
    appendBlock(source) {
      const gap = !value || value.endsWith("\n\n") ? "" : value.endsWith("\n") ? "\n" : "\n\n";
      insertSource(gap + source + "\n\n", true);
    },
  }));
  const editLines = (transform: (line: string, index: number) => string) => {
    if (disabled) return;
    const old = snapshot();
    const next = transformMarkdownLines(value, old.start, old.end, transform);
    if (next.value === value) {
      input.current?.focus();
      input.current?.setSelectionRange(old.start, old.end);
      return;
    }
    remember(undo.current, old);
    redo.current = [];
    setPreview(false);
    emit(next.value, next.start, next.end);
  };
  const prefixLines = (prefix: (index: number) => string) =>
    editLines((line, index) => prefix(index) + line);
  const heading = (level: number) =>
    editLines((line) =>
      line.replace(
        /^([ \t]{0,3})(?:#{1,6}[ \t]+)?(.*)$/,
        (_all, indent: string, text: string) =>
          indent + "#".repeat(level) + (level ? " " : "") + text,
      ),
    );
  const list = (ordered: boolean) =>
    editLines((line, index) => {
      const bare = line.replace(/^([ \t]*)(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, "$1");
      return bare.replace(
        /^([ \t]*)(.*)$/,
        (_all, indent: string, text: string) =>
          `${indent}${ordered ? `${index + 1}.` : "-"} ${text}`,
      );
    });
  const indent = (out = false) => {
    const firstIndex =
      value.slice(0, input.current?.selectionStart ?? value.length).split("\n").length - 1;
    const lines = value.split("\n");
    const width = (space: string) => space.replace(/\t/g, "    ").length;
    const item = (line: string) => {
      const match = line.match(/^([ \t]*)([-+*]|\d+[.)])([ \t]+)(.*)$/);
      return match
        ? {
            space: match[1],
            depth: width(match[1]),
            marker: match[2],
            gap: match[3],
            ordered: /^\d/.test(match[2]),
          }
        : null;
    };
    const first = item(lines[firstIndex]);
    if (!first) {
      editLines((line) => (out ? line.replace(/^(?: {1,2}|\t)/, "") : "  " + line));
      return;
    }
    let predecessor: { index: number; entry: NonNullable<ReturnType<typeof item>> } | null = null;
    for (let index = firstIndex - 1; index >= 0; index--) {
      if (!lines[index].trim()) continue;
      const entry = item(lines[index]);
      if (entry && (out ? entry.depth < first.depth : entry.depth <= first.depth)) {
        predecessor = { index, entry };
        break;
      }
      if (!entry && width(lines[index].match(/^[ \t]*/)?.[0] ?? "") <= first.depth) break;
    }
    // A first item has no parent to nest under; indenting it would only create a code block.
    if (
      (!out && (!predecessor || predecessor.entry.depth !== first.depth)) ||
      (out && first.depth === 0)
    ) {
      input.current?.focus();
      return;
    }
    const target = out
      ? (predecessor?.entry.depth ?? Math.max(0, first.depth - 4))
      : predecessor!.entry.depth +
        Math.max(4, predecessor!.entry.marker.length + width(predecessor!.entry.gap));
    const delta = target - first.depth;
    let ordinal =
      out && predecessor?.entry.ordered ? Number.parseInt(predecessor.entry.marker, 10) + 1 : 1;
    if (!out && predecessor) {
      for (let index = predecessor.index + 1; index < firstIndex; index++) {
        const child = item(lines[index]);
        if (child?.ordered && child.depth === target)
          ordinal = Number.parseInt(child.marker, 10) + 1;
      }
    }
    editLines((line) => {
      const current = item(line);
      let next = line;
      if (current?.ordered && current.depth === first.depth)
        next = line.replace(
          /^(\s*)\d+([.)])/,
          (_all, space: string, delimiter: string) => `${space}${ordinal++}${delimiter}`,
        );
      if (delta >= 0) return " ".repeat(delta) + next;
      let remaining = -delta,
        index = 0;
      while (remaining > 0 && /[ \t]/.test(next[index] ?? "")) {
        remaining -= next[index] === "\t" ? 4 : 1;
        index++;
      }
      return " ".repeat(Math.max(0, -remaining)) + next.slice(index);
    });
  };
  const insertCodeBlock = () => {
    const selected = value.slice(
      input.current?.selectionStart ?? value.length,
      input.current?.selectionEnd ?? value.length,
    );
    const longest = Math.max(
      2,
      ...Array.from(selected.matchAll(/`+/g), (match) => match[0].length),
    );
    const fence = "`".repeat(longest + 1);
    insert(`\n${fence}text\n`, `\n${fence}\n`, "Код");
  };
  const restore = (direction: "undo" | "redo") => {
    if (disabled) return;
    const from = direction === "undo" ? undo.current : redo.current;
    const to = direction === "undo" ? redo.current : undo.current;
    const previous = from.pop();
    if (!previous) return;
    remember(to, snapshot());
    setPreview(false);
    emit(previous.value, previous.start, previous.end);
  };
  const togglePreview = () => {
    if (input.current)
      selection.current = {
        start: input.current.selectionStart,
        end: input.current.selectionEnd,
        scrollTop: input.current.scrollTop,
      };
    setPreview(!preview);
  };
  const dropHandlers = (receive?: FileHandler) => {
    if (!receive) return;
    return {
      onDragOver(event: DragEvent<HTMLElement>) {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = disabled ? "none" : "copy";
        if (onDropFiles && !disabled) setDraggingFiles(true);
      },
      onDragLeave(event: DragEvent<HTMLElement>) {
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        )
          return;
        setDraggingFiles(false);
      },
      onDrop(event: DragEvent<HTMLElement>) {
        setDraggingFiles(false);
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        if (!disabled) receive(Array.from(event.dataTransfer.files), insertSource);
      },
    };
  };
  const previewControl = (
    <EditorTool
      label={preview ? "Редактирование" : "Предпросмотр"}
      disabled={false}
      aria-pressed={preview}
      hint={preview ? "Вернуться к редактированию" : "Просмотр Markdown"}
      onClick={togglePreview}
    >
      <Glyph name={preview ? "edit" : "visibility"} />
    </EditorTool>
  );
  return (
    <div
      className={`${editor.editor} ${variant === "comment" ? editor.comment : ""}`}
      data-markdown-editor={variant}
      data-dragging-files={(draggingFiles && !disabled) || undefined}
      {...dropHandlers(onDropFiles)}
    >
      {/* In preview there is no textarea for the caption to name. */}
      {variant !== "comment" && (
        <label htmlFor={preview ? undefined : fieldId} className={editor.caption}>
          {label}
        </label>
      )}
      <div className={editor.toolbar} role="toolbar" aria-label="Форматирование Markdown">
        {variant !== "comment" && previewControl}
        {preview ? (
          <span className={editor.mode}>Просмотр Markdown</span>
        ) : (
          <>
            {renderInsertTools && <InsertTools render={renderInsertTools} insert={insertSource} />}
            <span className={editor.separator} aria-hidden="true" />
            {
              <EditorTool
                label={"Отменить"}
                disabled={disabled || !stacks.undo}
                onClick={() => restore("undo")}
                hint={"Отменить · Cmd/Ctrl+Z"}
              >
                <EditorIcon name="undo" />
              </EditorTool>
            }
            {
              <EditorTool
                label={"Повторить"}
                disabled={disabled || !stacks.redo}
                onClick={() => restore("redo")}
                hint={"Повторить · Cmd/Ctrl+Shift+Z"}
              >
                <EditorIcon name="redo" />
              </EditorTool>
            }
            <span className={editor.separator} aria-hidden="true" />
            {
              <EditorTool
                label={"Жирный"}
                disabled={disabled}
                onClick={() => insert("**", "**")}
                hint={"Жирный · Cmd/Ctrl+B"}
                className={editor.strong}
              >
                {"B"}
              </EditorTool>
            }
            {
              <EditorTool
                label={"Курсив"}
                disabled={disabled}
                onClick={() => insert("*", "*")}
                hint={"Курсив · Cmd/Ctrl+I"}
              >
                <span className={editor.italic}>{"I"}</span>
              </EditorTool>
            }
            {
              <EditorTool
                label={"Зачёркнутый"}
                disabled={disabled}
                onClick={() => insert("~~", "~~")}
                hint={"Зачёркнутый"}
                className={editor.strike}
              >
                {"S"}
              </EditorTool>
            }
            <FormattingMenu
              label="Заголовок"
              disabled={disabled}
              items={Array.from({ length: 7 }, (_, level) => ({
                label: level ? `Заголовок ${level}` : "Текст",
                icon: level ? `H${level}` : "T",
                shortcut: `⌥⌘${level}`,
                action: () => heading(level),
              }))}
            >
              <span>H</span>
            </FormattingMenu>
            <span className={editor.separator} aria-hidden="true" />
            <FormattingMenu
              label="Список"
              disabled={disabled}
              items={[
                {
                  label: "Маркированный список",
                  icon: <EditorIcon name="bullets" />,
                  shortcut: "⇧⌘L",
                  action: () => list(false),
                },
                {
                  label: "Нумерованный список",
                  icon: <EditorIcon name="numbered" />,
                  shortcut: "⇧⌘M",
                  action: () => list(true),
                },
                {
                  label: "Увеличить отступ",
                  icon: <EditorIcon name="indent" />,
                  action: () => indent(),
                },
                {
                  label: "Уменьшить отступ",
                  icon: <EditorIcon name="outdent" />,
                  action: () => indent(true),
                },
              ]}
            >
              <EditorIcon name="bullets" />
            </FormattingMenu>
            {
              <EditorTool
                label={"Чеклист"}
                disabled={disabled}
                onClick={() => prefixLines(() => "- [ ] ")}
              >
                {"☑"}
              </EditorTool>
            }
            {
              <EditorTool
                label={"Цитата"}
                disabled={disabled}
                onClick={() => prefixLines(() => "> ")}
              >
                {"❞"}
              </EditorTool>
            }
            <EditorTool
              label="Сворачиваемый блок"
              disabled={disabled}
              onClick={() => insert("\n\n:::cut Подробнее\n\n", "\n\n:::\n\n", "Содержимое блока")}
            >
              <Glyph name="expand_more" />
            </EditorTool>
            {
              <EditorTool
                label={"Ссылка"}
                disabled={disabled}
                onClick={() => insert("[", "](https://example.com)")}
                hint={"Ссылка · Cmd/Ctrl+K"}
              >
                <EditorIcon name="link" />
              </EditorTool>
            }
            {
              <EditorTool
                label={onImageFiles ? "Вставить изображение" : "Изображение"}
                disabled={disabled}
                onClick={() => {
                  if (onImageFiles) imageInput.current?.click();
                  else insert("![", "](/avatars/default.svg)", "Описание изображения");
                }}
              >
                <Glyph name="image" />
              </EditorTool>
            }
            {
              <EditorTool
                label={"Код в строке"}
                disabled={disabled}
                onClick={() => insert("`", "`", "код")}
                hint={"Код в строке"}
                className={editor.code}
              >
                {"‹›"}
              </EditorTool>
            }
            {
              <EditorTool
                label={"Блок кода"}
                disabled={disabled}
                onClick={insertCodeBlock}
                hint={"Блок кода"}
                className={editor.code}
              >
                {"{ }"}
              </EditorTool>
            }
            {
              <EditorTool
                label={"Таблица"}
                disabled={disabled}
                onClick={() =>
                  insert(
                    "\n\n| Заголовок 1 | Заголовок 2 | Заголовок 3 |\n| --- | --- | --- |\n| Ячейка 1 | Ячейка 2 | Ячейка 3 |\n| Ячейка 4 | Ячейка 5 | Ячейка 6 |\n\n",
                  )
                }
              >
                <EditorIcon name="table" />
              </EditorTool>
            }
            {
              <EditorTool
                label={"Формула в строке"}
                disabled={disabled}
                onClick={() => insert("$", "$", "x^2")}
              >
                {"𝑥²"}
              </EditorTool>
            }
            {
              <EditorTool
                label={"Формула отдельным блоком"}
                disabled={disabled}
                onClick={() => insert("\n$$\n", "\n$$\n", "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}")}
              >
                {"∑"}
              </EditorTool>
            }
            {
              <EditorTool
                label={"Разделитель"}
                disabled={disabled}
                onClick={() => insert("\n\n---\n\n")}
              >
                {"—"}
              </EditorTool>
            }
            {context === "material" && (
              <>
                {
                  <EditorTool
                    label={"Галерея"}
                    disabled={disabled}
                    onClick={() => insert("\n```gallery\n", "\n```\n")}
                  >
                    {<Glyph name="layers" />}
                  </EditorTool>
                }
                {
                  <EditorTool
                    label={"Контакт"}
                    disabled={disabled}
                    onClick={() => insert("\n```chip\nФамилия: \nИмя: \nПочта: \n", "\n```\n")}
                  >
                    {<Glyph name="contacts" />}
                  </EditorTool>
                }
              </>
            )}
          </>
        )}
        {variant === "comment" && <span className={editor.previewControl}>{previewControl}</span>}
      </div>
      {!preview && (
        <Field className={editor.label}>
          {variant === "comment" && <span className={editor.srOnly}>{label}</span>}
          <textarea
            ref={input}
            id={fieldId}
            name={name}
            className={editor.input}
            value={value}
            rows={rows}
            placeholder={placeholder}
            disabled={disabled}
            required={required}
            aria-invalid={invalid || undefined}
            aria-describedby={describedBy}
            onPaste={
              onImageFiles &&
              ((event) => {
                const { files, items } = event.clipboardData;
                const images = Array.from(files ?? []).filter((file) =>
                  file.type.startsWith("image/"),
                );
                if (!images.length)
                  for (const item of Array.from(items ?? [])) {
                    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
                    const file = item.getAsFile();
                    if (file) images.push(file);
                  }
                if (!images.length) return;
                event.preventDefault();
                if (!disabled) onImageFiles(images, insertSource);
              })
            }
            {...dropHandlers(onDropFiles ? undefined : onImageFiles)}
            onSelect={
              handlesImages
                ? (event) => {
                    const node = event.currentTarget;
                    imageCaret.current = {
                      start: node.selectionStart,
                      end: node.selectionEnd,
                      scrollTop: node.scrollTop,
                    };
                  }
                : undefined
            }
            onChange={(event) => {
              const node = event.currentTarget;
              const old = beforeInput.current ?? snapshot();
              remember(undo.current, old);
              redo.current = [];
              const next = lists.change(event);
              if (next) {
                emit(next.value, next.start);
                return;
              }
              track();
              beforeInput.current = null;
              if (handlesImages) {
                imageCaret.current = {
                  start: node.selectionStart,
                  end: node.selectionEnd,
                  scrollTop: node.scrollTop,
                };
              }
              onChange(event.target.value);
            }}
            onKeyDown={(event) => {
              const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
              if (!disabled && !composing) {
                const next = lists.keyDown(event);
                if (next) {
                  event.preventDefault();
                  remember(undo.current, snapshot());
                  redo.current = [];
                  emit(next.value, next.start);
                  return;
                }
                const digit =
                  event.code?.match(/^Digit([0-6])$/)?.[1] ??
                  (/^[0-6]$/.test(event.key) ? event.key : undefined);
                if ((event.metaKey || event.ctrlKey) && event.altKey && digit !== undefined) {
                  event.preventDefault();
                  heading(Number(digit));
                  return;
                }
                if (
                  (event.metaKey || event.ctrlKey) &&
                  event.shiftKey &&
                  !event.altKey &&
                  ["KeyL", "KeyM"].includes(event.code)
                ) {
                  event.preventDefault();
                  list(event.code === "KeyM");
                  return;
                }
                if (
                  event.key === "Tab" &&
                  (input.current?.selectionStart !== input.current?.selectionEnd ||
                    /^[ \t]*(?:[-+*]|\d+[.)])[ \t]+/.test(
                      value.slice(
                        value.lastIndexOf("\n", (input.current?.selectionStart ?? 0) - 1) + 1,
                      ),
                    ))
                ) {
                  event.preventDefault();
                  indent(event.shiftKey);
                  return;
                }
              }
              const key = editorShortcut(event);
              if (!key || disabled) return;
              if (["b", "i", "k", "z", "y"].includes(key)) event.preventDefault();
              if (key === "b") insert("**", "**");
              if (key === "i") insert("*", "*");
              if (key === "k") insert("[", "](https://example.com)");
              if (key === "z") restore(event.shiftKey ? "redo" : "undo");
              if (key === "y") restore("redo");
            }}
            onKeyUp={lists.keyUp}
          />
        </Field>
      )}
      {onImageFiles && !preview && (
        <input
          ref={imageInput}
          type="file"
          hidden
          multiple
          accept={INLINE_IMAGE_ACCEPT}
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            if (!disabled && files.length) onImageFiles(files, insertSource);
          }}
        />
      )}
      {preview && (
        <div className={editor.preview} role="region" aria-label={`Просмотр: ${label}`}>
          {renderPreview ? (
            renderPreview()
          ) : value.trim() ? (
            <MarkdownContent body={value} mentionUsers={mentionUsers} />
          ) : (
            <p className={editor.empty}>Здесь появится отформатированный текст.</p>
          )}
        </div>
      )}
      {footer && (
        <div className={editor.footer} data-editor-footer>
          {footer}
        </div>
      )}
    </div>
  );
}
