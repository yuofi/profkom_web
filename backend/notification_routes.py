"""Authenticated notification inbox and unread count."""
from typing import Optional

from fastapi import Depends, Query
from pydantic import BaseModel

from api_contract import Page
from auth import get_current_user
from database import db
from models import User


class NotificationDetailsOut(BaseModel):
    """The facts of a service-account sign-in notice (owner 2026-11-08, item 25, variant Б): its
    moment (ISO), IP, short browser summary and, for failed attempts in a row, their number. The
    User-Agent itself is not kept."""
    at: Optional[str] = None
    ip: Optional[str] = None
    browser: Optional[str] = None
    failures: Optional[int] = None


class NotificationOut(BaseModel):
    id: str
    kind: str
    text: str
    created_at: str
    read_at: Optional[str] = None
    target: Optional[dict] = None
    # Only service_login and service_login_failed carry details; every other kind has null.
    details: Optional[NotificationDetailsOut] = None


class UnreadCountOut(BaseModel):
    count: int


def register_routes(router):
    @router.get("/notifications", response_model=Page[NotificationOut])
    def list_notifications(cursor: Optional[str] = None, limit: int = Query(30, ge=1, le=100), unread: bool = False,
                           cur: User = Depends(get_current_user)):
        """Newest first, one keyset page at a time; `unread` keeps only the unread (GL-16)."""
        from workspace import notification_page
        return notification_page(cur.user_id, cursor=cursor, limit=limit, unread=unread)


    @router.get("/notifications/unread-count", response_model=UnreadCountOut)
    def notification_unread_count(cur: User = Depends(get_current_user)):
        """The bell's badge without the list (GL-16)."""
        from workspace import unread_notifications
        return UnreadCountOut(count=unread_notifications(cur.user_id))


    @router.post("/notifications/{notification_id}/read")
    def mark_notification_read(notification_id: str, cur: User = Depends(get_current_user)):
        db.mark_notification_read(notification_id, cur.user_id)
        return {"status": "ok"}


    @router.post("/notifications/read-all")
    def mark_all_notifications_read(cur: User = Depends(get_current_user)):
        cnt = db.mark_all_notifications_read(cur.user_id)
        return {"status": "ok", "marked_count": cnt}
