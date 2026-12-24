"""Short-lived, shared SQLite limits for both ordinary password sign-in routes."""
from __future__ import annotations

import hmac
import secrets
from dataclasses import dataclass
from functools import lru_cache
from time import time

from fastapi import HTTPException

import auth
from database import db
from service_account import THROTTLE_WINDOW_S
from service_account_models import ServiceLoginThrottleORM as Bucket


PAIR_LIMIT = 10
EMAIL_LIMIT = 30
IP_LIMIT = 120


@lru_cache(maxsize=1)
def dummy_hash() -> str:
    """Run the same password verifier for unknown and VK-only accounts."""
    return auth.hash_password(secrets.token_urlsafe(32))


def _key(scope: str, *parts: str) -> str:
    # Distinct key space from the service account. No raw e-mail or IP in SQLite.
    message = "\0".join(("login-v1", scope, *parts)).encode()
    return "login:" + hmac.digest(auth.SECRET_KEY.encode(), message, "sha256").hex()


@dataclass(frozen=True)
class Reservation:
    keys: tuple[str, ...]
    window: int

    def release(self) -> None:
        """Only on success, in the same transaction that issues the session."""
        with db._session() as session:
            session.query(Bucket).filter(
                Bucket.key.in_(self.keys), Bucket.window == self.window, Bucket.count > 0
            ).update({Bucket.count: Bucket.count - 1}, synchronize_session=False)


def reserve(ip: str, email: str) -> Reservation:
    """Reserve before bcrypt. A refused attempt consumes no other bucket's budget."""
    email = email.strip().lower()
    limits = {
        _key("pair", ip, email): PAIR_LIMIT,
        _key("email", email): EMAIL_LIMIT,
        _key("ip", ip): IP_LIMIT,
    }
    with db.atomic(), db._session() as session:
        window, elapsed = divmod(int(time()), THROTTLE_WINDOW_S)
        rows = session.query(Bucket).filter(Bucket.key.in_(tuple(limits))).all()
        existing = {row.key: row for row in rows}
        for key, limit in limits.items():
            row = existing.get(key)
            if row is None:
                session.add(Bucket(key=key, window=window, count=1))
            elif row.window != window:
                row.window, row.count = window, 1
            elif row.count >= limit:
                raise HTTPException(
                    429, "Too many sign-in attempts; try again later",
                    headers={"Retry-After": str(THROTTLE_WINDOW_S - elapsed)},
                )
            else:
                row.count += 1
        # Both routes use the same fixed window as the service account. Flush first
        # because the renewed rows may have been stale at the start of this request.
        session.flush()
        session.query(Bucket).filter(Bucket.window < window - 1).delete(synchronize_session=False)
        return Reservation(tuple(limits), window)
