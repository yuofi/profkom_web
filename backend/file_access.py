"""Private file contexts, attachment checks and verified object storage I/O.

Bytes are served only by GET /api/files/{id}/content, with the access check on every
request (decision 23, АВ-9). No signed storage link reaches a client: behind nginx the
response is an X-Accel-Redirect to an internal location that fetches the object with a
short signature; without nginx (local runs, tests) the backend streams the object.
"""

from errors import Forbidden, InvalidInput
import json
import hashlib
import re
from datetime import datetime, timezone
from urllib.parse import quote
from fastapi import HTTPException
from fastapi.responses import Response, StreamingResponse
from botocore.exceptions import BotoCoreError, ClientError
from database import (
    db,
    FileRecordORM,
    TaskORM,
    AssignmentORM,
    ReportORM,
    ReportVersionORM,
)
from utils.s3_service import s3_client
from settings import settings
from file_types import TYPES


def now():
    return datetime.now(timezone.utc)


def key(fid):
    """Upload staging key. Never use it to serve a completed file."""
    return "private/" + fid


def sealed_key(fid):
    return "sealed/" + fid


def content_url(fid):
    """The one address of a file's bytes that clients get."""
    return f"/api/files/{quote(fid, safe='')}/content"


# nginx sets this header on proxied API requests: answer with X-Accel-Redirect then.
DELIVERY_HEADER = "X-File-Delivery"
ACCEL_LOCATION = "/_storage"
# The internal location starts the fetch at once; the signature is never shown to a client.
ACCEL_TTL = 60
# Shown in place (avatars and pictures in materials); everything else is downloaded.
INLINE = ("image/png", "image/jpeg", "image/webp")


def storage_error(error):
    if isinstance(error, ClientError) and error.response.get("Error", {}).get("Code") in (
        "404", "NoSuchKey", "NotFound",
    ):
        raise HTTPException(409, {"code": "upload_missing", "message": "Uploaded object not found"}) from error
    raise HTTPException(503, "Object storage unavailable") from error


def check_metadata(fr, metadata):
    if (
        metadata.get("ContentLength") != fr.size_bytes
        or metadata.get("ContentType", "").split(";")[0] != fr.mime_type
    ):
        raise HTTPException(422, "Uploaded object metadata mismatch")


def _task_html(kind, name):
    return kind == "task" and name.lower().endswith(".html")


def validate_metadata(kind, purpose, name, mime, size):
    if kind not in ("avatar", "block", "assignment", "task", "report", "material", "pgas"):
        raise InvalidInput("Unsupported file context")
    expected = {
        "avatar": "avatar",
        "block": "avatar",
        "assignment": "submission",
        "report": "report",
        "material": "material",
        "pgas": "pgas",
    }
    if (kind == "task" and purpose not in {"attachment", "submission", "comment"}) or (kind != "task" and purpose != expected[kind]):
        raise InvalidInput("Invalid file purpose")
    limit = 10 if kind in ("avatar", "block") else 20
    if not 0 < size <= limit * 1024 * 1024:
        raise InvalidInput(f"File size must be between 1 byte and {limit} MiB")
    if not name or "/" in name or "\\" in name or any(ord(c) < 32 for c in name):
        raise InvalidInput("Invalid file name")
    mime = (mime or "").strip().lower()
    if _task_html(kind, name):
        # Sign, verify and seal HTML as UTF-8 source, never as a web page.
        if mime not in ("", "application/octet-stream", "text/plain", "text/html"):
            raise InvalidInput("File type is not allowed")
        return "text/plain"
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    canonical = next((m for m, extensions in TYPES.items() if ext in extensions), None)
    if mime in ("", "application/octet-stream"):
        mime = canonical
    mime = {
        "image/jpg": "image/jpeg",
        "application/x-zip-compressed": "application/zip",
    }.get(mime, mime)
    if canonical == "text/plain" and mime in {
        "text/markdown",
        "text/x-python",
        "text/x-python-script",
        "application/javascript",
        "text/javascript",
        "application/typescript",
        "text/typescript",
        "application/json",
        "text/yaml",
        "application/yaml",
        "application/toml",
        "text/x-shellscript",
        "text/x-csrc",
        "text/x-c++src",
        "text/x-java-source",
        "text/css",
    }:
        mime = "text/plain"
    if not canonical or mime != canonical:
        raise InvalidInput("File type is not allowed")
    if kind in ("avatar", "block") and mime not in ("image/png", "image/jpeg", "image/webp"):
        raise InvalidInput("Avatar must be PNG, JPEG or WebP")
    if kind == "pgas" and ext not in ("pdf", "doc", "docx", "png", "jpg", "jpeg"):
        raise InvalidInput("Only pdf, doc, docx, png and jpg files are allowed for PGAS")
    return mime


def permitted(session, fr, uid, write=False):
    u = db.get_user(uid)
    if not u or u.banned or u.account_state != "active":
        return False
    if fr.owner_kind == "avatar":
        if str(uid) == fr.owner_id:
            return True
        if write:
            return False
        from domain_models import ProfileMetadataORM

        owner = db.get_user(int(fr.owner_id))
        meta = session.get(ProfileMetadataORM, int(fr.owner_id))
        if not owner or not meta or meta.avatar_file_id != fr.file_id:
            return False
        if owner.account_state == "active":
            return not owner.banned
        from former_profiles import FORMER_STATES, card_for
        return (owner.account_state in FORMER_STATES and not owner.is_service
                and fr.purpose == "avatar" and fr.state == "completed"
                and card_for(session, owner.user_id) is not None)
    if fr.owner_kind == "block":
        from database import BlockORM
        from domain_models import BlockMetaORM
        import access

        meta = session.get(BlockMetaORM, fr.owner_id) if fr.owner_id else None
        block = session.get(BlockORM, meta.legacy_name) if meta else None
        if not block or fr.purpose != "avatar":
            return False
        own_draft = not meta.archived_at and fr.uploaded_by_user_id == uid and access.allowed(uid, "block.edit", "block", block.name)
        return own_draft if write else meta.avatar_file_id == fr.file_id or own_draft
    if fr.owner_kind == "task":
        from tracker import metadata
        from database import TaskSubmissionORM
        if fr.owner_id is None:return fr.purpose=="attachment" and fr.uploaded_by_user_id==uid
        task = session.get(TaskORM,fr.owner_id)
        if not task or not db.can_read_task(uid,task,session):return False
        from access import event_locked
        if write and event_locked(uid, task.scope_kind, task.scope_id):return False
        if fr.purpose == "comment":
            # Upload/complete belongs to the uploader, including an ordinary
            # task reader. Publication is only a CURRENT comment binding; old
            # history metadata never grants byte/download/preview access.
            from database import CommentORM
            from read_context import cached
            def bindings():
                live, deleted = set(), set()
                for raw, deleted_at in session.query(CommentORM.files_json, CommentORM.deleted_at).filter_by(task_id=task.task_id):
                    (deleted if deleted_at else live).update(json.loads(raw or '[]'))
                return frozenset(live), frozenset(deleted - live)
            published, withdrawn = cached(session,'task.comment_files',task.task_id,bindings,copy_result=False)
            # A deleted comment takes its files out of the task, for its uploader too;
            # the stored bytes are kept.
            if fr.file_id in withdrawn:
                return False
            if write or fr.uploaded_by_user_id == uid:
                return fr.uploaded_by_user_id == uid
            return fr.file_id in published
        meta = metadata(session,task)
        attached = set(json.loads(meta.files_json or "[]"))
        for sub in session.query(TaskSubmissionORM).filter_by(task_id=task.task_id):attached.update(json.loads(sub.files_json or "[]"))
        import access
        if fr.purpose == "attachment":
            from tracker import can_edit_public
            writable = can_edit_public(session,task,uid)
        elif fr.purpose == "submission":
            writable = db.can_read_task(uid,task,session)
        else:return False
        if write:return writable and (fr.file_id in attached or fr.uploaded_by_user_id == uid)
        return fr.file_id in attached or (writable and fr.uploaded_by_user_id == uid)
    if fr.owner_kind == "assignment":
        a = session.get(AssignmentORM, fr.owner_id)
        if not a or (write and a.assignee_user_id != uid):return False
        task = session.get(TaskORM, a.task_id)
        if not task or not db.can_read_task(uid,task,session):return False
        from access import event_locked
        if write and event_locked(uid, task.scope_kind, task.scope_id):return False
        # An unsubmitted draft belongs to its assignee; the task's other readers see a
        # file only once it is in a submission of this assignment or of the task.
        if write:return fr.uploaded_by_user_id == uid
        if uid in (a.assignee_user_id, fr.uploaded_by_user_id):return True
        from database import SubmissionORM, TaskSubmissionORM
        submitted = [raw for (raw,) in session.query(SubmissionORM.files_json).filter_by(assignment_id=a.assignment_id)]
        submitted += [raw for (raw,) in session.query(TaskSubmissionORM.files_json).filter_by(task_id=task.task_id)]
        return any(fr.file_id in json.loads(raw or "[]") for raw in submitted)
    if fr.owner_kind == "report":
        r = session.get(ReportORM, fr.owner_id)
        if not r:
            return False
        if db.is_report_editor(uid, r, session):
            return True
        if write:
            return False
        if not db.can_read_report(uid, r, session):
            return False
        published = (
            set(json.loads(r.files_json or "[]")) if r.state == "published" else set()
        )
        for v in session.query(ReportVersionORM).filter_by(report_id=r.report_id):
            published.update(json.loads(v.files_json or "[]"))
        return fr.file_id in published
    if fr.owner_kind == "material":
        from materials import can_read, can_edit

        if can_edit(fr.owner_id, uid):
            return True
        if write or not can_read(fr.owner_id, uid):
            return False
        from domain_models import MaterialORM

        material = session.get(MaterialORM, fr.owner_id)
        from material_render import published_file_ids
        return fr.file_id in published_file_ids(session, material)
    if fr.owner_kind == "pgas":
        import access
        from database import PgasEntryORM

        if access.allowed(uid, "pgas.manage"):
            return True
        if write:
            return False
        # A completed upload may have no entry yet, or be shared by multiple entries.
        return fr.uploaded_by_user_id == uid or session.query(
            session.query(PgasEntryORM).filter_by(file_url="file:" + fr.file_id).exists()
        ).scalar()
    return False


def owner_readable(session, kind, owner_id, uid):
    """Whether the user may read the object an upload targets; an unreadable owner answers
    like a missing one (GL-24). The upload right itself is checked by permitted()."""
    if owner_id is None:
        return True
    if kind == "task":
        task = session.get(TaskORM, owner_id)
        return bool(task and db.can_read_task(uid, task, session))
    if kind == "assignment":
        a = session.get(AssignmentORM, owner_id)
        task = session.get(TaskORM, a.task_id) if a else None
        return bool(task and db.can_read_task(uid, task, session))
    if kind == "report":
        r = session.get(ReportORM, owner_id)
        return bool(r and (db.is_report_editor(uid, r, session) or db.can_read_report(uid, r, session)))
    if kind == "material":
        from materials import can_read
        return can_read(owner_id, uid)
    return True


def owner_exists(session, kind, owner_id):
    """An upload into a missing assignment, report or material is a 404 (A-SEC-7)."""
    from domain_models import MaterialORM, BlockMetaORM

    if kind == "block":
        from database import BlockORM
        meta = session.get(BlockMetaORM, owner_id) if owner_id else None
        return bool(meta and session.get(BlockORM, meta.legacy_name))
    if kind=="task" and owner_id is None:return True
    model = {"assignment": AssignmentORM, "task": TaskORM, "report": ReportORM, "material": MaterialORM}.get(kind)
    return model is None or session.get(model, owner_id) is not None


def presign_upload(fr):
    return s3_client.generate_presigned_url(
        "put_object",
        Params={
            "Bucket": settings.S3_BUCKET_NAME,
            "Key": key(fr.file_id),
            "ContentType": fr.mime_type,
        },
        ExpiresIn=900,
    )


def verify_object(fr):
    """Return the bounded GET snapshot that was actually verified, not a copy source."""
    try:
        metadata = s3_client.head_object(
            Bucket=settings.S3_BUCKET_NAME, Key=key(fr.file_id)
        )
        check_metadata(fr, metadata)
        if not 0 < fr.size_bytes <= (10 if fr.owner_kind in ("avatar", "block") else 20) * 1024 * 1024:
            raise HTTPException(422, "Uploaded object exceeds context limit")
        response = s3_client.get_object(
            Bucket=settings.S3_BUCKET_NAME, Key=key(fr.file_id)
        )
        body = response["Body"]
        try:
            check_metadata(fr, response)
            data = body.read(fr.size_bytes + 1)
        finally:
            body.close()
    except (ClientError, BotoCoreError) as error:
        storage_error(error)
    if len(data) != fr.size_bytes:
        raise HTTPException(422, "Uploaded object metadata mismatch")
    sample = data[:512]
    checks = {
        "image/png": sample.startswith(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg": sample.startswith(b"\xff\xd8\xff"),
        "image/webp": sample.startswith(b"RIFF") and sample[8:12] == b"WEBP",
        "application/pdf": sample.startswith(b"%PDF-"),
    }
    valid = checks.get(fr.mime_type)
    if fr.mime_type=="text/plain":
        try:
            decoded=data.decode("utf-8")
            valid=not any(ord(char)<32 and char not in "\t\n\r\f" for char in decoded)
        except UnicodeDecodeError:valid=False
    if fr.mime_type in ("application/zip",) or "openxmlformats" in fr.mime_type:
        valid = sample.startswith(b"PK\x03\x04")
    if fr.mime_type in (
        "application/msword",
        "application/vnd.ms-excel",
        "application/vnd.ms-powerpoint",
    ):
        valid = sample.startswith(bytes.fromhex("d0cf11e0a1b11ae1"))
    if valid is False:
        raise HTTPException(422, "Uploaded file content does not match type")
    return data


def ensure_sealed(fr):
    """Create once, including old completed IDs; GETs never use the staging key.

    The conditional put resolves competing completes/legacy reads without a DB
    write from GET. A late staging PUT cannot alter the verified in-memory bytes.
    """
    destination = sealed_key(fr.file_id)
    try:
        metadata = s3_client.head_object(Bucket=settings.S3_BUCKET_NAME, Key=destination)
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") not in ("404", "NoSuchKey", "NotFound"):
            storage_error(error)
    except BotoCoreError as error:
        storage_error(error)
    else:
        check_metadata(fr, metadata)
        return destination
    data = verify_object(fr)
    try:
        s3_client.put_object(
            Bucket=settings.S3_BUCKET_NAME, Key=destination, Body=data,
            ContentType=fr.mime_type, IfNoneMatch="*",
            Metadata={"sha256": hashlib.sha256(data).hexdigest()},
        )
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") not in ("412", "PreconditionFailed"):
            storage_error(error)
        # A concurrent operation already sealed its verified snapshot. Never replace it.
        try:
            check_metadata(fr, s3_client.head_object(Bucket=settings.S3_BUCKET_NAME, Key=destination))
        except (ClientError, BotoCoreError) as error:
            storage_error(error)
    except BotoCoreError as error:
        storage_error(error)
    return destination


def complete(fid, uid):
    with db._session() as s:
        fr = s.get(FileRecordORM, fid)
        if not fr or fr.uploaded_by_user_id != uid or not permitted(s, fr, uid, True):
            raise HTTPException(404, "File not found")
        if fr.state != "completed":
            if datetime.fromisoformat(fr.expires_at) < now():
                raise HTTPException(409, {"code": "upload_expired", "message": "Upload intent expired"})
            ensure_sealed(fr)
            fr.state = "completed"
            fr.sealed_at = now().isoformat()
            s.commit()
        elif not fr.storage_key:
            ensure_sealed(fr)
            if not fr.sealed_at:
                fr.sealed_at = now().isoformat()
                s.commit()
        return dict(
            file_id=fr.file_id,
            name=fr.name,
            mime_type=fr.mime_type,
            size_bytes=fr.size_bytes,
        )


def readable(s, fid, uid):
    fr = s.get(FileRecordORM, fid)
    if not fr or fr.state != "completed" or not permitted(s, fr, uid):
        raise HTTPException(404, "File not found")
    return fr


def download(fid, uid):
    """Checks access now and gives the address; the bytes are checked again (decision 23)."""
    with db._session() as s:
        readable(s, fid, uid)
        return dict(download_url=content_url(fid), expires_at=None)


def stored_key(fr):
    """Key of the verified bytes. Only a record sealed before this marker existed costs
    a storage check here; seal_completed_files marks those at cutover (A-MAT-9)."""
    if fr.storage_key:
        return fr.storage_key
    return sealed_key(fr.file_id) if fr.sealed_at else ensure_sealed(fr)


def _delivery_mime(fr):
    # Older records may predate upload normalization. Both delivery paths use this type.
    return "text/plain" if _task_html(fr.owner_kind, fr.name) else fr.mime_type


def disposition(fr):
    """RFC 6266 with the original name (A-MAT-15): an ASCII fallback and the UTF-8 form."""
    name = re.sub(r'[\x00-\x1f\x7f"\\]', "", fr.name).strip() or "file"
    fallback = re.sub(r"[^\x20-\x7e]", "_", name)
    kind = "inline" if _delivery_mime(fr) in INLINE else "attachment"
    return f"{kind}; filename=\"{fallback}\"; filename*=UTF-8''{quote(name, safe='')}"


def delivery_headers(fr):
    return {
        "Content-Type": _delivery_mime(fr),
        "Content-Disposition": disposition(fr),
        # Every use asks again, so a revoked reader stops at once (decision 23).
        "Cache-Control": "private, no-cache",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
    }


def deliver(fid, uid, accel):
    with db._session() as s:
        fr = readable(s, fid, uid)
        object_key = stored_key(fr)
        headers = delivery_headers(fr)
    if accel:
        url = s3_client.generate_presigned_url(
            "get_object",
            Params={"Bucket": settings.S3_BUCKET_NAME, "Key": object_key},
            ExpiresIn=ACCEL_TTL,
        )
        return Response(
            status_code=200,
            headers={**headers, "X-Accel-Redirect": ACCEL_LOCATION, "X-Storage-Url": url},
        )
    try:
        stored = s3_client.get_object(Bucket=settings.S3_BUCKET_NAME, Key=object_key)
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") in ("404", "NoSuchKey", "NotFound"):
            raise HTTPException(404, "File not found") from error
        raise HTTPException(503, "Object storage unavailable") from error
    except BotoCoreError as error:
        raise HTTPException(503, "Object storage unavailable") from error
    body = stored["Body"]

    def chunks():
        try:
            while chunk := body.read(64 * 1024):
                yield chunk
        finally:
            body.close()

    if stored.get("ContentLength") is not None:
        headers["Content-Length"] = str(stored["ContentLength"])
    return StreamingResponse(chunks(), headers=headers)


def check_attachments(session, file_ids, kind, owner_id, uid):
    if len(file_ids) != len(set(file_ids)):
        raise InvalidInput("Duplicate files", "duplicate_files")
    for fid in file_ids:
        fr = session.get(FileRecordORM, fid)
        if (
            not fr
            or fr.state != "completed"
            or fr.owner_kind != kind
            or fr.owner_id != owner_id
            or not permitted(session, fr, uid, True)
        ):
            raise Forbidden("Forbidden: invalid attachment or context")


def check_comment_attachments(session, file_ids, task_id, uid, *, existing=()):
    """New bindings are own uploads; an authorized edit may retain another author's files."""
    if not isinstance(file_ids,list) or len(file_ids)>100 or any(not isinstance(fid,str) or not fid for fid in file_ids):
        raise InvalidInput("Invalid comment attachments")
    if len(file_ids)!=len(set(file_ids)):
        raise InvalidInput("Duplicate files", "duplicate_files")
    preserved=set(existing)
    for fid in file_ids:
        record=session.get(FileRecordORM,fid)
        if (not record or record.state!='completed' or record.owner_kind!='task'
                or record.owner_id!=task_id or record.purpose!='comment'
                or (fid not in preserved and record.uploaded_by_user_id!=uid)
                or not permitted(session,record,uid,write=fid not in preserved)):
            raise Forbidden("Forbidden: invalid comment attachment or context")
