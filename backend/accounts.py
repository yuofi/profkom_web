"""Account archive and fresh access on return. Historical work survives the archive."""

import json
import secrets
from dataclasses import asdict
from pydantic import BaseModel, ConfigDict, Field
from fastapi import Depends
from database import (
    db,
    UserORM,
    ContactInfoORM,
    RoleAssignmentORM,
    LeadershipORM,
    BlockORM,
    SubeventORM,
)
from domain_models import (
    AccountArchiveORM,
    MembershipORM,
    BlockMetaORM,
    BlockApplicationORM,
    ScopeTenureORM,
)
from models import User
from auth import get_current_user
from validation import Command
from registration import audit, now, fail
from api_contract import Page
from domain_contract import ArchivedAccount, AccountState, UserReference
from participation import close_intervals, open_interval, record_roster
from membership import set_membership


class Archive(Command):
    reason: str = Field(min_length=1)


class Restore(Command):
    # Old clients submitted empty arrays. Never accept a command to reassign a role.
    master_conflicts: list[dict] = Field(default_factory=list, max_length=0)
    block_scope_mappings: list[dict] = Field(default_factory=list, max_length=0)


class PgasAdmin(BaseModel):
    model_config = ConfigDict(extra="forbid")
    pgas_admin: bool


class PgasAdminOut(BaseModel):
    user_id: int
    pgas_admin: bool


class TemporaryPasswordOut(BaseModel):
    user_id: int
    email: str
    temporary_password: str


def require(uid, action, message):
    import access

    if not access.allowed(uid, action):
        fail(403, message)


def require_chair(uid, action="account.archive"):
    import access

    if not access.allowed(uid, action):
        fail(403, "Only the chair and deputies manage archived accounts")


def require_leadership_change(uid):
    """Deputies share the chair's account rights, but only the chair changes who the
    deputies are: archiving a sitting deputy chair is such a change."""
    import access

    if not access.allowed(uid, "leadership.deputies"):
        fail(403, "Only the chair archives a chair deputy", "leadership_change_forbidden")


def chair_term(s):
    r = s.query(RoleAssignmentORM).filter_by(scope_kind="global", role="chair").first()
    return r.role_assignment_id if r else None


def rename_archived_block_scopes(session, old_name, new_name, block_id):
    """The live rename supplies a trusted stable ID, unlike a guessed old label."""
    # Observe current roles before the label changes. Unknown legacy intervals
    # close at this operation; their old dates and labels never become proof.
    record_roster(session, "block", old_name)
    for archive in session.query(AccountArchiveORM):
        if archive.purged_at:
            continue
        snapshot = json.loads(archive.snapshot_json)
        changed = False
        for role in snapshot.get("roles", []):
            if role.get("scope_kind") == "block" and role.get("scope_block_id") == block_id:
                role.update(scope_id=new_name, scope_block_id=block_id)
                changed = True
        if changed:
            archive.snapshot_json = json.dumps(snapshot)


def refresh_scopes(session, scopes):
    from database import EventORM
    from domain_models import MaterialORM

    for kind, id in scopes:
        if kind == "block":
            obj = session.query(BlockMetaORM).filter_by(legacy_name=id).first()
        elif kind == "event":
            obj = session.get(EventORM, id)
        elif kind == "subevent":
            obj = session.get(SubeventORM, id)
        elif kind == "material":
            obj = session.get(MaterialORM, id)
        else:
            continue
        if obj:
            obj.revision += 1
        if kind in ("block", "event", "subevent"):
            record_roster(session, kind, id)


def _clear_personal_access(s, user, actor, stamp):
    """Also run on restore for older archives which kept these grants active."""
    from database import TaskQueueMemberORM, TaskQueueRequestORM
    from event_workspace_models import EventWorkspaceMetaORM
    from support import WEB_CONFIG
    from support_models import SupportConfigORM, SupportStaffORM
    from tracker_collaboration_models import TaskAccessGrantORM, TaskMentionRequestORM
    from task_roster import leave_all_tasks

    uid = user.user_id
    user.admin = user.super_user = user.pgas_admin = False
    user.events_roles = "[]"
    for meta in s.query(BlockMetaORM).filter_by(hr_user_id=uid):
        meta.hr_user_id = None
        meta.revision += 1
    for meta in s.query(EventWorkspaceMetaORM).filter_by(hr_user_id=uid):
        meta.hr_user_id = None
        sub = s.get(SubeventORM, meta.owner_id)
        if sub:
            sub.revision += 1
    staff = s.get(SupportStaffORM, uid)
    if staff and staff.active:
        staff.active = False
        config = s.get(SupportConfigORM, WEB_CONFIG)
        if config:
            config.revision += 1
    for grant in s.query(TaskQueueMemberORM).filter_by(user_id=uid, active=True):
        grant.active = False
        grant.revoked_at = stamp
        request = s.get(TaskQueueRequestORM, grant.request_id)
        if request:
            request.revision += 1
    for grant in s.query(TaskAccessGrantORM).filter_by(user_id=uid, active=True):
        grant.active = False
        grant.revoked_at = stamp
    for request in s.query(TaskMentionRequestORM).filter_by(target_user_id=uid, status="pending"):
        request.status, request.decided_at, request.decided_by_user_id = "cancelled", stamp, actor
        request.revision += 1
    leave_all_tasks(s, uid, actor, stamp)


def _affiliations(s, uid):
    """Include deputies attached to this account's principal roles."""
    owned = s.query(RoleAssignmentORM).filter_by(user_id=uid).all()
    principals = {r.role_assignment_id for r in owned}
    roles = owned + [
        r
        for r in s.query(RoleAssignmentORM).filter(
            RoleAssignmentORM.principal_assignment_id.in_(principals)
        )
        if r.user_id != uid
    ]
    memberships = s.query(MembershipORM).filter_by(user_id=uid, left_at=None).all()
    organizers = [
        sub
        for sub in s.query(SubeventORM)
        if uid in json.loads(sub.organizer_user_ids_json or "[]")
    ]
    return roles, memberships, organizers


def _end_affiliations(s, uid, actor, stamp, roles, memberships, organizers):
    """Retire current assignments as well as permissions retained by older archives."""
    principals = {r.role_assignment_id for r in roles if r.user_id == uid}
    scopes = {
        (r.scope_kind, r.scope_id)
        for r in roles
        if r.scope_kind in ("block", "event", "subevent", "material")
    }
    # End deputy appointments before removing the corresponding memberships.
    changed_principals = {
        role.principal_assignment_id for role in roles
        if role.principal_assignment_id and role.principal_assignment_id not in principals
    }
    for identity in changed_principals:
        principal = s.get(RoleAssignmentORM, identity)
        if principal:
            principal.revision += 1
    for r in roles:
        s.delete(r)
    s.flush()
    for m in memberships:
        meta = s.get(BlockMetaORM, m.block_id)
        if meta and meta.archived_at:
            m.left_at = meta.archived_at
        else:
            set_membership(s, uid, m.block_id, False, actor, "Account archived")
    db._sync_blocks_for_user(s, uid, "", revoke_all=True)
    for sub in organizers:
        sub.organizer_user_ids_json = json.dumps(
            [x for x in json.loads(sub.organizer_user_ids_json) if x != uid]
        )
        sub.revision += 1
        scopes.add(("subevent", sub.subevent_id))
    for b in s.query(BlockORM).filter_by(master_user_id=uid):
        scopes.add(("block", b.name))
        b.master_user_id = None
        b.master = ""
    lead = s.get(LeadershipORM, 1)
    if lead:
        ids = json.loads(lead.deputies_json or "[]")
        if lead.chair_user_id == uid:  # pre-existing inconsistent archive only
            lead.chair_user_id = None
            lead.revision += 1
        if uid in ids:
            lead.deputies_json = json.dumps([x for x in ids if x != uid])
            lead.revision += 1
    for r in (
        s.query(BlockApplicationORM)
        .filter_by(user_id=uid)
        .filter(BlockApplicationORM.state.in_(["pending_hr", "pending_block"]))
    ):
        r.state = "withdrawn"
        r.revision += 1
        r.history_json = json.dumps(
            json.loads(r.history_json)
            + [dict(action="account_archived", actor=actor, at=stamp)]
        )
    for t in s.query(ScopeTenureORM).filter_by(user_id=uid, ended_at=None):
        t.ended_at = stamp
    from task_queues import cancel_account_requests
    cancel_account_requests(s, uid, stamp, actor)
    refresh_scopes(s, scopes)


def archive(uid, reason, actor):
    with db.atomic():
        return _archive(uid, reason, actor)


def _archive(uid, reason, actor):
    require_chair(actor)
    if not reason.strip():
        fail(422, "Archive reason required")
    if db.is_chair(uid):
        fail(409, "Transfer the chair before archiving this account", "chair_transfer_required")
    if db.is_deputy_chair(uid):
        require_leadership_change(actor)
    with db._session() as s:
        u = s.get(UserORM, uid)
        if not u or u.is_service:  # removed only by its configuration (SERVICE_ACCOUNT.md)
            fail(404, "Account not found")
        if u.account_state == "purged":
            fail(409, "Account was permanently cleared")
        if u.account_state == "archived":
            return dict(user_id=uid, account_state="archived")
        if u.account_state != "active":
            fail(409, "Only approved accounts can be archived")
        stamp = now()
        contact = s.get(ContactInfoORM, uid)
        from former_profiles import preserve_card
        preserve_card(s, uid, stamp, rearchive=True)
        roles, memberships, organizers = _affiliations(s, uid)
        snapshot = dict(
            chair_term=chair_term(s),
            banned=u.banned,
            in_profcom=contact.in_profcom if contact else False,
            roles=[
                {
                    c.name: getattr(r, c.name)
                    for c in RoleAssignmentORM.__table__.columns
                }
                for r in roles
            ],
            memberships=[
                dict(block_id=m.block_id, category=m.category) for m in memberships
            ],
            organizer_subevent_ids=[x.subevent_id for x in organizers],
        )
        for role in snapshot["roles"]:
            if role["scope_kind"] == "block":
                meta = s.query(BlockMetaORM).filter_by(legacy_name=role["scope_id"]).first()
                if not meta and s.get(BlockORM, role["scope_id"]):
                    from domain_seed import meta_for
                    meta = meta_for(s, role["scope_id"])
                if meta:
                    role["scope_block_id"] = meta.block_id
        a = s.get(AccountArchiveORM, uid)
        if not a:
            a = AccountArchiveORM(user_id=uid)
            s.add(a)
        a.archived_at = stamp
        a.reason = reason
        a.snapshot_json = json.dumps(snapshot)
        a.restored_at = None
        a.purged_at = None
        _end_affiliations(s, uid, actor, stamp, roles, memberships, organizers)
        close_intervals(s, uid, stamp)
        u.account_state = "archived"
        _clear_personal_access(s, u, actor, stamp)
        if contact:
            contact.in_profcom = False
        db.revoke_sessions(uid)
        audit(
            s,
            "account",
            str(uid),
            actor,
            reason,
            dict(state="active"),
            dict(state="archived"),
        )
        s.commit()
        return dict(user_id=uid, account_state="archived", archived_at=stamp)


def restore(uid, payload, actor):
    with db.atomic():
        return _restore(uid, payload, actor)


def _restore(uid, payload, actor):
    from database import TaskQueueORM
    from queue_ownership import reconcile

    require_chair(actor, "account.restore")
    with db._session() as s:
        u = s.get(UserORM, uid)
        a = s.get(AccountArchiveORM, uid)
        if not u or not a:
            fail(404, "Archived account not found")
        if a.purged_at:
            fail(409, "Account was permanently cleared")
        contact = s.get(ContactInfoORM, uid)
        if not contact:
            fail(409, "Repair the missing contact profile before restore")
        if u.account_state == "active":
            return dict(user_id=uid, account_state="active")
        if u.account_state != "archived":
            fail(409, "Only archived accounts can be restored")

        # Older private stand-alone queues may still name the inactive account.
        # Resolve them before reactivation, when it is still ineligible to own one.
        if s.query(TaskQueueORM.queue_id).filter_by(scope_kind="queue", owner_user_id=uid).first():
            reconcile(getattr(s, "session", s))

        # Snapshots, including legacy ones, document history. Never replay a
        # saved team, leadership role, editor assignment or personal grant.
        snapshot = json.loads(a.snapshot_json)
        skipped = sorted(role["role_assignment_id"] for role in snapshot.get("roles", []))
        stamp = now()
        _end_affiliations(s, uid, actor, stamp, *_affiliations(s, uid))
        _clear_personal_access(s, u, actor, stamp)
        close_intervals(s, uid, a.archived_at)
        s.flush()
        u.account_state = "active"
        u.banned = snapshot.get("banned", False)
        contact.in_profcom = snapshot.get("in_profcom", False)
        if u.category != "activist":
            from domain_models import CategoryRevisionORM

            u.category = "activist"
            revision = s.get(CategoryRevisionORM, uid)
            if revision:
                revision.revision += 1
            else:
                s.add(CategoryRevisionORM(user_id=uid, revision=2))
        open_interval(s, uid, stamp)
        a.restored_at = stamp
        db.revoke_sessions(uid)
        audit(s, "account", str(uid), actor, "Account restored",
              dict(state="archived"), dict(state="active", skipped_assignments=skipped))
        s.commit()
        return dict(user_id=uid, account_state="active", skipped_assignment_ids=skipped)


def register_routes(router):
    @router.get("/accounts/archive", response_model=Page[ArchivedAccount])
    def listing(cur: User = Depends(get_current_user)):
        require_chair(cur.user_id, "account.view_archive")
        with db._session() as s:
            return Page(
                items=[
                    dict(
                        user_id=a.user_id,
                        display_name=db._get_user_ref(s, a.user_id).display_name,
                        archived_at=a.archived_at,
                        master_conflicts=[],
                        capabilities=["restore_account"],
                    )
                    for a in s.query(AccountArchiveORM).filter_by(
                        restored_at=None, purged_at=None
                    )
                ]
            )

    @router.post(
        "/accounts/{user_id}/archive",
        response_model=AccountState,
        response_model_exclude_unset=True,
    )
    def do_archive(
        user_id: int, payload: Archive, cur: User = Depends(get_current_user)
    ):
        return archive(user_id, payload.reason, cur.user_id)

    @router.post(
        "/accounts/{user_id}/restore",
        response_model=AccountState,
        response_model_exclude_unset=True,
    )
    def do_restore(
        user_id: int, payload: Restore, cur: User = Depends(get_current_user)
    ):
        return restore(user_id, payload, cur.user_id)

    @router.get("/pgas-admins", response_model=Page[UserReference])
    def pgas_admins(cur: User = Depends(get_current_user)):
        require(cur.user_id, "pgas.grant", "Only the chair and deputies manage PGAS admins")
        with db._session() as s:
            from service_account import visible
            rows = s.query(UserORM).filter_by(pgas_admin=True).filter(visible()).order_by(UserORM.user_id)
            return Page(items=[asdict(db._get_user_ref(s, u.user_id)) for u in rows])

    @router.put("/users/{user_id}/pgas-admin", response_model=PgasAdminOut)
    def set_pgas_admin(user_id: int, payload: PgasAdmin, cur: User = Depends(get_current_user)):
        """Any active account may edit PGAS; the chair and deputies decide who (decision 14)."""
        require(cur.user_id, "pgas.grant", "Only the chair and deputies manage PGAS admins")
        with db._session() as s:
            u = s.get(UserORM, user_id)
            if not u or u.is_service or (payload.pgas_admin and u.account_state != "active"):
                fail(404, "Active user not found")
            if u.pgas_admin != payload.pgas_admin:
                audit(s, "user", user_id, cur.user_id, "pgas_admin",
                      {"pgas_admin": u.pgas_admin}, {"pgas_admin": payload.pgas_admin})
                u.pgas_admin = payload.pgas_admin
            s.commit()
            return PgasAdminOut(user_id=user_id, pgas_admin=u.pgas_admin)

    @router.post("/accounts/{user_id}/temporary-password", response_model=TemporaryPasswordOut)
    def temporary_password(user_id: int, cur: User = Depends(get_current_user)):
        """There is no mail: the chair or a deputy hands the password over in person. It is
        shown once, never logged, and must be changed after the login (АВ-52 (а))."""
        from auth import hash_password, recheck_current_user

        def permitted():
            require(cur.user_id, "account.reset_password", "Only the chair and deputies reset passwords")
            if db.is_chair(user_id) or db.is_deputy_chair(user_id):
                # A deputy must not take over the chair or another deputy.
                fail(403, "The chair and deputies change their own passwords")
        permitted()
        password = secrets.token_urlsafe(12)
        # Hashed outside the write lock (own transaction); the short transaction
        # repeats the session and permission checks against the current rows.
        hashed = hash_password(password)
        with db.atomic(), db._session() as s:
            recheck_current_user(cur, working=True)
            permitted()
            u, c = s.get(UserORM, user_id), s.get(ContactInfoORM, user_id)
            # The service account's password lives in the server configuration only.
            if not u or u.account_state == "archived" or not c or u.is_service:
                fail(404, "Account not found")
            audit(s, "user", user_id, cur.user_id, "temporary_password",
                  {"has_password": bool(u.hashed_password)}, {"must_change_password": True})
            u.hashed_password, u.must_change_password = hashed, True
            s.commit()
            email = c.email
            # Sessions signed in before the reset end with it.
            db.revoke_sessions(user_id)
        return TemporaryPasswordOut(user_id=user_id, email=email, temporary_password=password)
