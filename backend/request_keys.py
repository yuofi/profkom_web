"""Idempotent creation (GL-07).

A task or a comment created with an idempotency key is returned again when the same author
repeats the same request with that key, e.g. after the answer was lost to a timeout. The key
with other data or by another person is a conflict, as for feedback (support.py).
"""
import hashlib
import uuid

from pydantic import field_validator

from errors import Conflict


def canonical_key(value):
    """The key in its canonical UUID form, or None when it is not a UUID."""
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, TypeError, AttributeError):
        return None


@field_validator("idempotency_key")
def validate_key(value: str | None) -> str | None:
    """Normalize an optional command key, preserving the field validation error."""
    if value is None:
        return None
    key = canonical_key(value)
    if key is None:
        raise ValueError("A UUID idempotency key is required")
    return key


def digest(payload, *context) -> str:
    excluded = {"idempotency_key"}
    # An omitted/disabled additive intent keeps the pre-feature task digest exactly,
    # including a response lost before deployment. Enabled intent is immutable data.
    intent = getattr(payload, "chat_announcement", None)
    if hasattr(payload, "chat_announcement") and not (intent and intent.enabled):
        excluded.add("chat_announcement")
    for field in ("starts_all_day", "deadline_all_day", "historical_entry"):
        if not getattr(payload, field, False):
            excluded.add(field)
    fields = dict.fromkeys(excluded, True)
    if hasattr(payload, "initial_link"):
        fields["initial_link"] = {"expected_revision"} if payload.initial_link else True
    if intent and intent.enabled:
        # A roster token is a write precondition. A refreshed snapshot must not
        # turn a retry after a lost response into a second task and announcement.
        fields["chat_announcement"] = {"audience": {"token"}} if intent.audience else {"audience"}
    body = payload.model_dump_json(exclude=fields)
    return hashlib.sha256("\n".join([*map(str, context), body]).encode()).hexdigest()


def previous(session, orm, owner_column: str, owner_id: int, key, request_hash: str):
    """The row the first request with this key created, or None."""
    if not key:
        return None
    row = session.query(orm).filter(orm.idempotency_key == key).first()
    if row is None:
        return None
    if getattr(row, owner_column) != owner_id or row.request_hash != request_hash:
        raise Conflict("Idempotency key has already been used", "duplicate_request_key")
    return row


def remember(session, row, key, request_hash: str) -> None:
    if key:
        row.idempotency_key, row.request_hash = key, request_hash
        session.flush()
