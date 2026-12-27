import { useState } from "react";
import {
  MarkdownContent,
  type MarkdownContentProps,
} from "../../components/Workspace/MarkdownContent";
import { AttachmentPreview } from "../../components/Workspace/Attachments";
import { apiUrl } from "../../utils/api";
import { idPath } from "../../utils/api/request";
import type { FileRef } from "../../utils/api/contract";
import { isInlineImage, type useTaskImageUploads } from "./taskInlineImages";
import s from "./TrackerTaskDetail.module.css";
import w from "../../components/Workspace/Workspace.module.css";

export function TaskInlineImageStatus({
  images,
  onRemove,
}: {
  images: ReturnType<typeof useTaskImageUploads>;
  onRemove: (id: string) => void;
}) {
  return (
    <>
      {images.notice && (
        <p className={w.error} role="status">
          {images.notice}
        </p>
      )}
      {images.pending.length > 0 && (
        <ul className={s.commentUploads} aria-label="Загрузка картинок">
          {images.pending.map(
            (upload) =>
              upload.state !== "ready" && (
                <li key={upload.id}>
                  <span role={upload.state === "failed" ? "alert" : "status"}>
                    {upload.file.name} · {upload.state === "failed" ? upload.error : "Загружается…"}
                  </span>
                  {upload.state === "failed" && (
                    <button
                      className={s.subtleButton}
                      type="button"
                      onClick={() => {
                        void images.retry(upload.id, upload.file);
                      }}
                    >
                      Повторить
                    </button>
                  )}
                  <button
                    className={s.subtleButton}
                    type="button"
                    onClick={() => onRemove(upload.id)}
                  >
                    Убрать
                  </button>
                </li>
              ),
          )}
        </ul>
      )}
    </>
  );
}

export function TaskMarkdownWithImages({
  files,
  pending = [],
  ...props
}: MarkdownContentProps & { files: FileRef[]; pending?: { id: string; state: string }[] }) {
  const [previewId, setPreviewId] = useState<string | null>(null);
  const images = new Map(files.filter(isInlineImage).map((file) => [file.file_id, file]));
  const selected = previewId ? images.get(previewId) : undefined;
  return (
    <>
      <MarkdownContent
        {...props}
        renderFileImage={(id, alt) => {
          const file = images.get(id);
          if (file)
            return <InlineImage key={id} file={file} alt={alt} onOpen={() => setPreviewId(id)} />;
          const waiting = pending.find((upload) => upload.id === id);
          return (
            <span className={s.commentImagePlaceholder}>
              {waiting?.state === "loading"
                ? "Картинка загружается…"
                : waiting
                  ? "Картинка не загрузилась"
                  : "Картинка недоступна"}
              {alt && ` · ${alt}`}
            </span>
          );
        }}
      />
      {selected && (
        <AttachmentPreview
          key={selected.file_id}
          file={selected}
          onClose={() => setPreviewId(null)}
        />
      )}
    </>
  );
}

function InlineImage({ file, alt, onOpen }: { file: FileRef; alt: string; onOpen: () => void }) {
  const [unavailable, setUnavailable] = useState(false);
  const name = alt || file.name;
  if (unavailable)
    return <span className={s.commentImagePlaceholder}>Картинка недоступна · {name}</span>;
  return (
    <button
      type="button"
      className={s.commentImage}
      aria-label={`Увеличить ${name}`}
      onClick={onOpen}
    >
      <img
        src={apiUrl(`/api/files/${idPath(file.file_id)}/content`)}
        alt={name}
        loading="lazy"
        decoding="async"
        onError={() => setUnavailable(true)}
      />
    </button>
  );
}
