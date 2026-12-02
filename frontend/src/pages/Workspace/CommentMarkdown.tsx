import { useState } from "react";
import { MarkdownContent, type MarkdownContentProps } from "../../components/Workspace/MarkdownContent";
import { AttachmentPreview } from "../../components/Workspace/Attachments";
import { apiUrl } from "../../utils/api";
import { idPath } from "../../utils/api/request";
import type { FileRef } from "../../utils/api/contract";
import { isCommentImage } from "./commentImages";
import s from "./TrackerTaskDetail.module.css";

export function CommentMarkdown({ files, pending = [], ...props }: MarkdownContentProps & { files: FileRef[]; pending?: { id: string; state: string }[] }) {
  const [previewId, setPreviewId] = useState<string | null>(null);
  const images = new Map(files.filter(isCommentImage).map(file => [file.file_id, file]));
  const selected = previewId ? images.get(previewId) : undefined;
  return <>
    <MarkdownContent {...props} renderFileImage={(id, alt) => {
      const file = images.get(id);
      if (file) return <CommentImage key={id} file={file} alt={alt} onOpen={() => setPreviewId(id)} />;
      const waiting = pending.find(upload => upload.id === id);
      return <span className={s.commentImagePlaceholder}>{waiting?.state === "loading" ? "Картинка загружается…" : waiting ? "Картинка не загрузилась" : "Картинка недоступна"}{alt && ` · ${alt}`}</span>;
    }} />
    {selected && <AttachmentPreview key={selected.file_id} file={selected} onClose={() => setPreviewId(null)} />}
  </>;
}

function CommentImage({ file, alt, onOpen }: { file: FileRef; alt: string; onOpen: () => void }) {
  const [unavailable, setUnavailable] = useState(false);
  const name = alt || file.name;
  if (unavailable) return <span className={s.commentImagePlaceholder}>Картинка недоступна · {name}</span>;
  return <button type="button" className={s.commentImage} aria-label={`Увеличить ${name}`} onClick={onOpen}>
    <img src={apiUrl(`/api/files/${idPath(file.file_id)}/content`)} alt={name} loading="lazy" decoding="async" onError={() => setUnavailable(true)} />
  </button>;
}
