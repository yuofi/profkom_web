"""
JWT access + refresh token helpers.
Works with the project's custom `db` singleton.
"""

from __future__ import annotations

import hashlib
import os
import re
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional

from jose import jwt, JWTError
from passlib.context import CryptContext
from fastapi import Depends, HTTPException, status, Request
from fastapi.security import OAuth2PasswordBearer

import bot_link
import browser_sessions as browser
import service_account
from database import db
from errors import Forbidden
from models import User

# ── Config (hardcoded defaults; override via env vars) ─────
SECRET_KEY       = os.getenv("JWT_SECRET_KEY", "CHANGE-ME-IN-PROD-super-secret-key-1234567890")
if os.getenv("APP_ENV") == "production" and (not os.getenv("JWT_SECRET_KEY") or len(SECRET_KEY) < 32 or SECRET_KEY.startswith("CHANGE-ME")):
    raise RuntimeError("Production JWT_SECRET_KEY must be explicitly configured (at least 32 characters)")
ALGORITHM        = os.getenv("JWT_ALGORITHM", "HS256")
ACCESS_TTL_MIN   = int(os.getenv("ACCESS_TOKEN_EXPIRE_MINUTES", "30"))
REFRESH_TTL_DAYS = int(os.getenv("REFRESH_TOKEN_EXPIRE_DAYS", "7"))

pwd_ctx = CryptContext(schemes=["bcrypt"], deprecated="auto")

# tokenUrl is only used by the Swagger "Authorize" button
oauth2_scheme = OAuth2PasswordBearer(tokenUrl="/api/auth/login")
oauth2_scheme_optional = OAuth2PasswordBearer(tokenUrl="/api/auth/login", auto_error=False)


# ═══════════════════════════════════════════════════════════
# Password helpers
# ═══════════════════════════════════════════════════════════
def hash_password(plain: str) -> str:
    digest = hashlib.sha256(plain.encode("utf-8")).hexdigest()
    return pwd_ctx.hash(digest)


def verify_password(plain: str, hashed: str) -> bool:
    if not hashed or not plain:
        return False
    digest = hashlib.sha256(plain.encode("utf-8")).hexdigest()
    try:
        if pwd_ctx.verify(digest, hashed):
            return True
    except Exception:
        pass
    if len(plain.encode("utf-8")) <= 72:
        try:
            return pwd_ctx.verify(plain, hashed)
        except Exception:
            return False
    return False


# ═══════════════════════════════════════════════════════════
# Token creation
# ═══════════════════════════════════════════════════════════
def create_access_token(user_id: int) -> str:
    now = datetime.now(timezone.utc)
    payload = {
        "sub":  str(user_id),
        "type": "access",
        "sv": db.get_user(user_id).session_version if db.get_user(user_id) else 0,
        "iat":  now,
        "exp":  now + timedelta(minutes=ACCESS_TTL_MIN),
    }
    return jwt.encode(payload, SECRET_KEY, algorithm=ALGORITHM)


def create_refresh_token(user_id: int) -> str:
    """Generate a random UUID, store it in the DB, return the raw string."""
    token_value = str(uuid.uuid4())
    expires_at  = datetime.now(timezone.utc) + timedelta(days=REFRESH_TTL_DAYS)
    db.save_refresh_token(token_value, user_id, expires_at)
    return token_value


def create_token_pair(user_id: int) -> dict:
    return {
        "access_token":  create_access_token(user_id),
        "refresh_token": create_refresh_token(user_id),
        "token_type":    "bearer",
    }


# ═══════════════════════════════════════════════════════════
# Token verification / dependencies
# ═══════════════════════════════════════════════════════════
def _decode_access(token: str) -> dict:
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM])
        if payload.get("type") != "access":
            raise HTTPException(401, "Not an access token")
        sub = payload.get("sub")
        if sub is None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Access token invalid or expired",
                headers={"WWW-Authenticate": "Bearer"},
            )
        try:
            int(sub)
        except (ValueError, TypeError):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Access token invalid or expired",
                headers={"WWW-Authenticate": "Bearer"},
            )
        return payload
    except HTTPException:
        raise
    except JWTError:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Access token invalid or expired",
            headers={"WWW-Authenticate": "Bearer"},
        )


def unauthenticated():
    return HTTPException(401, "Not authenticated", headers={"WWW-Authenticate": "Bearer"})


def validate_account(user: User) -> None:
    if user.banned:
        raise HTTPException(403, "User is banned")
    if user.account_state in {"archived", "purged"}:
        raise HTTPException(403, "Account is archived")


def _bearer_user(token: str) -> User:
    if not browser.legacy_enabled():
        raise unauthenticated()
    payload = _decode_access(token)
    user = db.get_user(int(payload["sub"]))
    if not user:
        raise HTTPException(401, "User not found")
    if payload.get("sv", 0) != user.session_version or not service_account.session_allowed(user):
        raise HTTPException(401, "Session revoked")
    validate_account(user)
    return user


# Only direct file navigations can use a cookie without the tab's context.
FILE_CONTENT = re.compile(r"/api/files/[^/]+/content")


def _native_file(request: Request) -> bool:
    return request.method in {"GET", "HEAD"} and FILE_CONTENT.fullmatch(request.url.path) is not None


def request_token(request: Request) -> Optional[str]:
    """Legacy Bearer and the old read-only file cookie, available only in local mode."""
    from fastapi.security.utils import get_authorization_scheme_param

    if not browser.legacy_enabled():
        return None
    scheme, raw_token = get_authorization_scheme_param(request.headers.get("Authorization"))
    if scheme.lower() == "bearer":
        return raw_token
    return request.cookies.get("access_token") if _native_file(request) else None


def _browser_user(request: Request, token: str) -> User:
    cached = getattr(request.state, "browser_user", None)
    if cached is not None:
        return cached
    contexts = request.headers.getlist(browser.CONTEXT_HEADER)
    context = contexts[0] if len(contexts) == 1 else None
    user, public_id = browser.verify(token, context, check_context=(
        request.url.path != "/api/session" and not _native_file(request)
    ))
    request.state.browser_user = user
    request.state.browser_context = public_id
    return user


def _select_cookie(request: Request) -> str | None:
    cookie = request.cookies.get(browser.COOKIE)
    if cookie is not None and "authorization" in request.headers:
        raise HTTPException(401, "Present one authentication credential")
    return cookie


def get_current_user(
    token: Optional[str] = Depends(oauth2_scheme_optional),
    request: Request = None,
    cookie: Optional[str] = Depends(browser.browser_cookie),
) -> User:
    """Resolve the same principal for route dependencies and internal Bearer callers."""
    if request is not None:
        selected = _select_cookie(request)
        if selected is not None:
            return _browser_user(request, selected)
    if token is None and request is not None:
        token = request_token(request)
    if token is None:
        raise unauthenticated()
    return _bearer_user(token)


def get_file_reader(request: Request, cur: User = Depends(get_current_user)) -> User:
    # The global guard resolves the legacy file cookie before this dependency.
    return cur


def get_current_user_optional(request: Request) -> Optional[User]:
    cookie = _select_cookie(request)
    try:
        if cookie is not None:
            return _browser_user(request, cookie)
        token = request_token(request)
        return _bearer_user(token) if token else None
    except HTTPException as exc:
        # A stale authenticated tab must not silently create anonymous feedback.
        if exc.status_code == 409:
            raise
        return None



def require_admin(cur: User = Depends(get_current_user)) -> User:
    if not (service_account.is_service(cur) or db.is_tachki(cur.user_id)):
        raise HTTPException(403, "Admin rights required")
    return cur


def require_superuser(cur: User = Depends(get_current_user)) -> User:
    if not (service_account.is_service(cur) or db.is_chair(cur.user_id)):
        raise HTTPException(403, "SuperUser rights required")
    return cur


def require_pgas_admin(cur: User = Depends(get_current_user)) -> User:
    import access

    if not access.allowed(cur.user_id, "pgas.manage"):
        raise HTTPException(403, "PGAS admin rights required")
    return cur


# ═══════════════════════════════════════════════════════════
# Refresh & revoke
# ═══════════════════════════════════════════════════════════
# Another tab may have rotated this token a moment ago and set the new one (A-ROL-14).
REFRESH_USED = "Refresh token not found (revoked or already used)"


def refresh_tokens(refresh_token_value: str) -> dict:
    """Validate refresh token → delete it (rotation) → issue new pair."""
    rt = db.consume_refresh_token(refresh_token_value)
    if rt is None:
        raise HTTPException(401, REFRESH_USED)

    if rt["expires_at"] < datetime.now(timezone.utc):
        db.delete_refresh_token(refresh_token_value)
        raise HTTPException(401, "Refresh token expired")

    user_id = rt["user_id"]
    user = db.get_user(user_id)
    if not user:
        db.delete_refresh_token(refresh_token_value)
        raise HTTPException(401, "User not found")
    if not service_account.session_allowed(user):
        raise HTTPException(401, "Session revoked")
    if user.banned:
        db.delete_refresh_token(refresh_token_value)
        raise HTTPException(403, "User is banned")
    if getattr(user, "account_state", "active") == "archived":
        db.delete_refresh_token(refresh_token_value)
        raise HTTPException(403, "Account is archived")

    return create_token_pair(user_id)


def revoke_refresh_token(token_value: str):
    db.delete_refresh_token(token_value)


def revoke_all_user_tokens(user_id: int):
    db.revoke_sessions(user_id)

PASSWORD_CHANGE_REQUIRED = "Password change required"
BOT_LINK_REQUIRED = "VK link through the bot required"
# Open to any account that is not archived or banned: pending ones register there, and the
# VK link through the bot is part of registration (BOT_API.md, stage 2).
OPEN_TO_ACCOUNTS = {"/registrations/me", "/registrations/me/resubmit", "/bot-link/me", "/bot-link/code"}


def _access_rules(request: Request):
    path=request.url.path.removeprefix("/api")
    feedback_intake = path == "/feedback" and request.method == "POST"
    exempt=feedback_intake or path.startswith("/auth/") or path=="/session" or path in OPEN_TO_ACCOUNTS
    return path, feedback_intake, exempt


def check_bot_link(user: User, path: str = "") -> None:
    """After BOT_LINK_DEADLINE an active account works only with a working VK link; the link
    routes and the bot console stay open (BOT_API.md, stage 2). Decided from the users row
    already read, after the active-account and temporary-password checks: no SQL."""
    if bot_link.blocked(user) and not path.startswith(bot_link.OPEN_PREFIXES):
        raise Forbidden(BOT_LINK_REQUIRED, "bot_link_required")


async def precheck_access_token(request: Request):
    """Refuse invalid authentication syntax and cross-origin writes before taking the lock."""
    path, feedback_intake, exempt = _access_rules(request)
    if request.url.path in browser.LEGACY_ENTRY and not browser.legacy_enabled():
        raise HTTPException(401, "Legacy browser authentication is disabled")
    if request.url.path in browser.BROWSER_ENTRY:
        browser.check_csrf(request)
        if "authorization" in request.headers:
            raise HTTPException(401, "Present one authentication credential")
        return
    cookie = _select_cookie(request)
    if cookie is not None:
        if request.method not in browser.SAFE_METHODS:
            browser.check_csrf(request)
        # Anonymous feedback can still be submitted by a visitor with an expired cookie.
        if not feedback_intake:
            browser.digest(cookie)
        return
    token = request_token(request)
    if not exempt and token is None:
        raise unauthenticated()
    if token is not None and not path.startswith("/auth/") and not feedback_intake:
        _decode_access(token)


async def guard_working_access(request: Request):
    from anyio import to_thread
    from access import actor_id

    path, feedback_intake, exempt = _access_rules(request)
    cookie, cur = None, None
    if request.url.path not in browser.BROWSER_ENTRY and not feedback_intake:
        cookie = _select_cookie(request)
        if cookie is not None:
            cur = await to_thread.run_sync(_browser_user, request, cookie)
        elif not path.startswith("/auth/"):
            token = request_token(request)
            if token is not None:
                cur = await to_thread.run_sync(_bearer_user, token)
    if not exempt:
        if cur is None:
            raise unauthenticated()
        if cur.account_state != "active":
            raise HTTPException(403, "Approved active account required")
        if cur.must_change_password:
            raise HTTPException(403, PASSWORD_CHANGE_REQUIRED)
        check_bot_link(cur, path)
    marker = actor_id.set(cur.user_id if cur else None)
    credential = browser.credential.set((cookie, request.state.browser_context) if cookie and cur else None)
    try:
        yield
    finally:
        browser.credential.reset(credential)
        actor_id.reset(marker)


# These wait on VK or on a password hash before they write. Holding the shared write lock
# meanwhile stopped every other writer (A-ROL-15): they open a short transaction after it.
OWN_TRANSACTION = {"/api/auth/login", "/api/auth/vk", "/api/auth/vk/link",
                   "/api/auth/register", "/api/auth/change-password"}
OWN_TRANSACTION_PATTERN = re.compile(r"/api/accounts/[^/]+/temporary-password")
MATERIAL_OWN_TRANSACTION = re.compile(r"/api/materials(?:/[^/]+(?:/(?:publish|preview))?)?")
KKR_PREVIEW = re.compile(r"/api/(?:seasons/[^/]+/kkr-formula|tasks/[^/]+/accounting-batch)/preview")


def own_transaction(path: str) -> bool:
    return path in OWN_TRANSACTION or path in browser.BROWSER_ENTRY or OWN_TRANSACTION_PATTERN.fullmatch(path) is not None


def recheck_current_user(cur: User, *, working: bool = False) -> User:
    """In the short transaction of an own-transaction route: the checks the session
    made before it (get_current_user and, for a working route, guard_working_access),
    against the current row, so a revoke, ban or archive in between still wins."""
    current_credential = browser.credential.get()
    if current_credential:
        user, _ = browser.verify(*current_credential, check_context=True)
        if user.user_id != cur.user_id:
            raise unauthenticated()
    else:
        user = db.get_user(cur.user_id)
    if not user:
        raise HTTPException(401, "User not found")
    if user.session_version != cur.session_version or not service_account.session_allowed(user):
        raise HTTPException(401, "Session revoked")
    if user.banned:
        raise HTTPException(403, "User is banned")
    if getattr(user, "account_state", "active") == "archived":
        raise HTTPException(403, "Account is archived")
    if working:
        if user.account_state != "active":
            raise HTTPException(403, "Approved active account required")
        if user.must_change_password:
            raise HTTPException(403, PASSWORD_CHANGE_REQUIRED)
        check_bot_link(user)
    return user


async def unit_of_work(request: Request):
    if own_transaction(request.url.path) or (request.method in {"POST", "PATCH"}
            and MATERIAL_OWN_TRANSACTION.fullmatch(request.url.path)):
        yield
        return
    preview = request.method == "POST" and KKR_PREVIEW.fullmatch(request.url.path)
    async with db.async_atomic(write=not preview and request.method not in {"GET", "HEAD", "OPTIONS"},
                               label=f"{request.method} {request.url.path}"):
        yield
