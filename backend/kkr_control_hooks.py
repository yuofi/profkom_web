"""Invalidate season caches only. Existing control epics are read-only archives."""
from sqlalchemy import event
from sqlalchemy.orm import Session

from database import BlockORM, EventORM, SubeventORM
from domain_models import BlockMetaORM


def install_hooks():
    if getattr(install_hooks, "installed", False):
        return
    install_hooks.installed = True

    def invalidate(session):
        for key in ("season_coefficient_block_ids", "season_coefficient_read_cache", "season_source_title_cache"):
            session.info.pop(key, None)

    @event.listens_for(Session, "before_flush")
    def track(session, _context, _instances):
        if any(isinstance(obj, (BlockORM, BlockMetaORM, EventORM, SubeventORM))
               for group in (session.new, session.dirty, session.deleted) for obj in group):
            invalidate(session)

    @event.listens_for(Session, "do_orm_execute")
    def bulk(state):
        if state.is_update or state.is_delete:
            invalidate(state.session)

    event.listen(Session, "after_commit", invalidate)
    event.listen(Session, "after_rollback", invalidate)
