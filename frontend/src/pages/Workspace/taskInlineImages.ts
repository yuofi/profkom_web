import { imageReferences, replaceReferences } from "./taskMarkdownReferences";
import { useEffect, useMemo, useRef, useState } from "react";
import { createClientId } from "../../utils/clientId";
import { fileMetadata } from "../../utils/filePolicy";
import { filesApi } from "../../utils/api/files.api";
import { userMessage } from "../../utils/api/messages";
import type { FileRef } from "../../utils/api/contract";

const extensions = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/jpg", "jpg"],
  ["image/webp", "webp"],
]);
type UploadItem = { id: string; inline: boolean };
type Upload = UploadItem &
  (
    | { state: "loading" | "failed"; file: File; error?: string }
    | { state: "ready"; result: FileRef }
  );

export const isInlineImage = (file: FileRef) => extensions.has(file.mime_type);
export function inlineImageIds(source: string) {
  return new Set(imageReferences(source).map((ref) => ref.id));
}

export function removeInlineImages(source: string, ids: string[]) {
  const remove = new Set(ids);
  return replaceReferences(source, imageReferences(source), (ref) =>
    remove.has(ref.id) ? "" : undefined,
  );
}

function prepareImage(file: File) {
  const extension =
    extensions.get(file.type) ??
    (!file.type && file.name.match(/\.(png|jpe?g|webp)$/i)?.[1].toLowerCase());
  if (!extension) throw Error("Картинка должна быть в формате PNG, JPEG или WebP.");
  const label = file.name || `Скриншот.${extension}`;
  // Clipboard providers may supply no filename or one with an extension inconsistent with the bytes.
  const name =
    file.type && !new RegExp(`\\.${extension === "jpg" ? "jpe?g" : extension}$`, "i").test(label)
      ? `${label.replace(/\.[^.]*$/, "")}.${extension}`
      : label;
  const normalized = name === file.name ? file : new File([file], name, { type: file.type });
  fileMetadata("task", normalized);
  return normalized;
}

export function useTaskImageUploads(
  taskId: string | undefined,
  source: string,
  purpose: "comment" | "attachment" = "attachment",
) {
  const [uploads, setUploads] = useState<Upload[]>([]),
    [notice, setNotice] = useState("");
  const controllers = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const active = controllers.current;
    return () => {
      for (const controller of active.values()) controller.abort();
      active.clear();
    };
  }, []);
  const ready = new Map(
    uploads.flatMap((upload) =>
      upload.state === "ready" && upload.inline ? [[upload.id, upload.result] as const] : [],
    ),
  );
  // Undo snapshots can still contain the original placeholder after its upload finished.
  const images = useMemo(() => imageReferences(source), [source]);
  const refs = new Set<string>();
  const body = replaceReferences(source, images, ({ id, label }) => {
    const file = ready.get(id);
    refs.add(file?.file_id ?? id);
    return file ? `![${label}](file:${file.file_id})` : undefined;
  });
  // Documents belong to the comment even when its text is empty or an image insertion is undone.
  const files = uploads.flatMap((upload) =>
    upload.state === "ready" && (!upload.inline || refs.has(upload.result.file_id))
      ? [upload.result]
      : [],
  );
  const pending = uploads.filter(
    (upload) => upload.state !== "ready" && (!upload.inline || refs.has(upload.id)),
  );

  const start = async ({ id, inline, file }: UploadItem & { file: File }) => {
    if (controllers.current.has(id)) return;
    const controller = new AbortController();
    controllers.current.set(id, controller);
    setUploads((current) =>
      current.map((upload) => (upload.id === id ? { id, inline, file, state: "loading" } : upload)),
    );
    try {
      const result = await filesApi.upload(
        file,
        { owner_kind: "task", owner_id: taskId, purpose },
        undefined,
        controller.signal,
      );
      if (!controller.signal.aborted)
        setUploads((current) =>
          current.map((upload) =>
            upload.id === id ? { id, inline, result, state: "ready" } : upload,
          ),
        );
    } catch (error) {
      if (!controller.signal.aborted)
        setUploads((current) =>
          current.map((upload) =>
            upload.id === id
              ? { id, inline, file, state: "failed", error: userMessage(error) }
              : upload,
          ),
        );
    } finally {
      controllers.current.delete(id);
    }
  };

  const add = (
    input: File[],
    available: number,
    insert: (source: string) => void,
    mode: "images" | "mixed" = "images",
  ) => {
    const batch: (UploadItem & { file: File; state: "loading" })[] = [];
    const errors = new Set<string>();
    for (const item of input) {
      if (batch.length >= available) {
        errors.add("Можно прикрепить до 100 файлов.");
        break;
      }
      try {
        const image = mode === "images" || extensions.has(item.type);
        const file = image ? prepareImage(item) : item;
        const inline = image || extensions.has(fileMetadata("task", file).mime_type);
        batch.push({ id: `temp-${createClientId()}`, file, inline, state: "loading" });
      } catch (error) {
        errors.add(userMessage(error));
      }
    }
    setNotice([...errors].join(" "));
    if (!batch.length) return;
    const tokens = batch
      .filter((job) => job.inline)
      .map(({ file, id }) => `![${file.name.replace(/[[\]\\]/g, "\\$&")}](file:${id})`);
    if (tokens.length) insert(`\n\n${tokens.join("\n\n")}\n\n`);
    setUploads((current) => [...current, ...batch]);
    for (const job of batch) void start(job);
  };

  const remove = (fileId: string) => {
    const id =
      uploads.find((upload) => upload.state === "ready" && upload.result.file_id === fileId)?.id ??
      fileId;
    controllers.current.get(id)?.abort();
    setUploads((current) => current.filter((upload) => upload.id !== id));
    return [id, fileId];
  };

  const reset = () => {
    for (const controller of controllers.current.values()) controller.abort();
    controllers.current.clear();
    setUploads([]);
    setNotice("");
  };
  return { body, files, pending, notice, add, remove, retry: start, reset };
}
