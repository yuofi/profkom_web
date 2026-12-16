"""Same-origin browser sessions. The database stores only hashed credentials."""
import hashlib
import os
import re
import secrets
from contextvars import ContextVar
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from fastapi import HTTPException, Request, Response
from fastapi.security import APIKeyCookie
from sqlalchemy import delete

from database import BrowserSessionORM, db
from errors import Conflict, Forbidden

COOKIE = "__Host-profkom_session"
CONTEXT_HEADER = "X-Session-Context"
REQUEST_HEADER = "X-Profkom-Request"
SAFE_METHODS = frozenset(("GET", "HEAD", "OPTIONS"))
BROWSER_ENTRY = frozenset(("/api/auth/browser/login", "/api/auth/browser/register", "/api/auth/browser/vk"))
LEGACY_ENTRY = frozenset(("/api/auth/login", "/api/auth/register", "/api/auth/vk", "/api/auth/refresh", "/api/auth/logout"))
browser_cookie = APIKeyCookie(name=COOKIE, scheme_name="BrowserSession", auto_error=False)
credential = ContextVar("browser_session_credential", default=None)
_cookie_pattern = re.compile(r"[A-Za-z0-9_-]{43}")


def legacy_enabled() -> bool:
    """Keep the old contract for local tooling. The production server cannot issue it."""
    return (os.getenv("APP_ENV") in {"test", "integration-test", "development"}
            and os.getenv("PROFKOM_LEGACY_AUTH", "1") == "1")


def browser_origin() -> str:
    return os.getenv("BROWSER_AUTH_ORIGIN", os.getenv("FRONTEND_URL", "http://localhost:5173"))


def validate_origin_config() -> None:
    origin = browser_origin()
    parsed = urlsplit(origin)
    if (parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username
            or parsed.password or parsed.path or parsed.query or parsed.fragment
            or origin != f"{parsed.scheme}://{parsed.netloc}"
            or (os.getenv("APP_ENV") == "production" and parsed.scheme != "https")):
        raise RuntimeError("BROWSER_AUTH_ORIGIN must be a canonical browser origin")
    # Check malformed ports at startup too.
    _ = parsed.port


def check_csrf(request: Request) -> None:
    if (request.headers.getlist("origin") != [browser_origin()]
            or request.headers.getlist(REQUEST_HEADER) != ["browser"]
            or request.headers.get("sec-fetch-site") == "cross-site"):
        raise Forbidden("Browser request origin rejected", "csrf_rejected")


def digest(token: str) -> str:
    if not _cookie_pattern.fullmatch(token):
        raise HTTPException(401, "Invalid browser session")
    return hashlib.sha256(token.encode("ascii")).hexdigest()


def _live(row, now):
    return row is not None and row.expires_at > now


def verify(token: str, context: str | None = None, *, check_context=False):
    from auth import validate_account
    from service_account import session_allowed

    with db._session() as session:
        row = session.get(BrowserSessionORM, digest(token))
        if not _live(row, datetime.now(timezone.utc).timestamp()):
            raise HTTPException(401, "Browser session expired or revoked")
        if check_context and context != row.context_id:
            raise Conflict("Browser session changed", "session_changed")
        user = db.get_user(row.user_id)
        if not user or user.session_version != row.session_version or not session_allowed(user):
            raise HTTPException(401, "Browser session expired or revoked")
        validate_account(user)
        return user, row.context_id


def issue(user_id: int, request: Request) -> tuple[str, int]:
    """Call inside the same write transaction as the credential checks."""
    from auth import validate_account
    from service_account import session_allowed

    user = db.get_user(user_id)
    if not user or not session_allowed(user):
        raise HTTPException(401, "Account unavailable")
    validate_account(user)
    now = datetime.now(timezone.utc).timestamp()
    duration = timedelta(hours=8) if user.is_service else timedelta(days=30)
    ttl = int(duration.total_seconds())
    token = secrets.token_urlsafe(32)
    with db._session() as session:
        old_cookie = request.cookies.get(COOKIE)
        expected = request.headers.getlist(CONTEXT_HEADER)
        old = (session.get(BrowserSessionORM, digest(old_cookie))
               if old_cookie and _cookie_pattern.fullmatch(old_cookie) else None)
        old_user = db.get_user(old.user_id) if _live(old, now) else None
        old_context = (old.context_id if old_user and old.session_version == old_user.session_version
                       and not old_user.banned and old_user.account_state not in {"archived", "purged"}
                       and session_allowed(old_user) else None)
        if expected != ([old_context] if old_context is not None else []):
            raise Conflict("Browser session changed", "session_changed")
        if old_context is not None:
            session.delete(old)
        session.add(BrowserSessionORM(
            token_hash=digest(token), context_id=secrets.token_urlsafe(18), user_id=user_id,
            session_version=user.session_version, created_at=now, expires_at=now + ttl,
        ))
        session.commit()
    return token, ttl


def set_cookie(response: Response, issued: tuple[str, int]) -> None:
    token, ttl = issued
    response.headers["Cache-Control"] = "no-store"
    response.set_cookie(COOKIE, token, max_age=ttl, path="/", secure=True, httponly=True, samesite="lax")
    # Clean up cookies issued by older frontends. Old tokens are independently rejected in production.
    response.delete_cookie("access_token", path="/", secure=True)
    response.delete_cookie("refresh_token", path="/", secure=True, httponly=True)


def revoke(token: str) -> None:
    with db._session() as session:
        session.execute(delete(BrowserSessionORM).where(BrowserSessionORM.token_hash == digest(token)))
        session.commit()


def purge_expired(limit: int = 250) -> int:
    """Bound each maintenance transaction."""
    from sqlalchemy import select

    with db.atomic(), db._session() as session:
        expired = (select(BrowserSessionORM.token_hash)
                   .where(BrowserSessionORM.expires_at <= datetime.now(timezone.utc).timestamp())
                   .order_by(BrowserSessionORM.expires_at)
                   .limit(limit))
        result = session.execute(delete(BrowserSessionORM).where(BrowserSessionORM.token_hash.in_(expired)))
        return result.rowcount
