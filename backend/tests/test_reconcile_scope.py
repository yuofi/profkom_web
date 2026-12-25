"""PB-14/PB-12/PF-20: scoped queue-ownership rechecks.

Queue ownership: one sequence of access changes (members, organizers, roles, bans,
the HR master and block masters as successors, material editors, a queue's own
owner) runs once with the scoped recheck and once with every queue rechecked; the
owners and recorded transfers after every step are identical, and a full recheck
afterwards never finds more to do.

"""
import json

import queue_ownership
from conftest import _truncate, user_factory
from database import (db, AuditLogORM, BlockORM, LeadershipORM, RoleAssignmentORM, SeasonORM, EventORM,
                      SubeventORM, TaskQueueORM, UserORM)

STAMP = "2026-10-01T00:00:00+00:00"


def _world():
    make = user_factory()
    names = ["chair", "hr", "m1", "o1", "o2", "o3", "o4", "o5", "editor"]
    people = {name: make(password=None).user_id for name in names}
    with db._session() as s:
        s.add(LeadershipORM(id=1, chair_user_id=people["chair"], deputies_json="[]"))
        s.add(BlockORM(name="HR", master="", is_hr=True, master_user_id=people["hr"]))
        s.add(BlockORM(name="IT", master="", is_hr=False, master_user_id=people["m1"],
                       arr_of_human=json.dumps([people["o1"], people["o5"]])))
        s.add(SeasonORM(season_id="S", title="S", sequence_number=1, state="planned"))
        s.add(EventORM(event_id="E1", season_id="S", title="E1", report_series_id="ev"))
        s.add(SubeventORM(subevent_id="SUB", event_id="E1", title="SUB", report_series_id="sub",
                          organizer_user_ids_json=json.dumps([people["o2"]])))
        s.add(RoleAssignmentORM(role_assignment_id="ra-o3", user_id=people["o3"], role="event_leader",
                                scope_kind="event", scope_id="E1"))
        for queue_id, kind, scope_id, owner in [("q1", "block", "IT", "o1"), ("q2", "block", "IT", "m1"),
                                                ("q3", "subevent", "SUB", "o2"), ("q4", "event", "E1", "o3"),
                                                ("q5", "queue", "queue", "o4"), ("q6", "block", "IT", "o5")]:
            s.add(TaskQueueORM(queue_id=queue_id, name=queue_id, key=queue_id.upper(), scope_kind=kind, scope_id=scope_id,
                               owner_user_id=people[owner], is_private=False, is_default=False, next_task_number=1,
                               revision=1, created_at=STAMP))
        s.commit()
    return people


def _steps(people):
    def edit(model, key, **values):
        def run(s):
            row = s.get(model, key)
            for name, value in values.items():
                setattr(row, name, value)
        return run

    def delete_role(s):
        s.delete(s.get(RoleAssignmentORM, "ra-o3"))

    def add_editor(s):
        s.add(RoleAssignmentORM(role_assignment_id="ra-editor", user_id=people["editor"], role="material_editor",
                                scope_kind="material", scope_id="m-1"))
    return [
        # Every successor unavailable first: these queues stay with their owners.
        ("chair archived", edit(UserORM, people["chair"], account_state="archived")),
        ("hr master banned", edit(UserORM, people["hr"], banned=True)),
        ("block master banned", edit(UserORM, people["m1"], banned=True)),
        ("member leaves", edit(BlockORM, "IT", arr_of_human=json.dumps([people["o5"]]))),
        ("independent owner banned", edit(UserORM, people["o4"], banned=True)),
        # A returning successor recovers queues whose owners it does not concern.
        ("block master restored", edit(UserORM, people["m1"], banned=False)),
        ("hr master restored", edit(UserORM, people["hr"], banned=False)),
        ("organizer leaves", edit(SubeventORM, "SUB", organizer_user_ids_json="[]")),
        ("event role removed", delete_role),
        ("material editor", add_editor),
        ("queue given to a banned owner", edit(TaskQueueORM, "q6", owner_user_id=people["o4"])),
        ("chair restored", edit(UserORM, people["chair"], account_state="active")),
        ("hr master banned again", edit(UserORM, people["hr"], banned=True)),
        ("new block master", edit(BlockORM, "IT", master_user_id=people["o5"])),
    ]


def _state(s):
    owners = {q.queue_id: q.owner_user_id for q in s.query(TaskQueueORM)}
    transfers = sorted((a.target_id, a.new_values_json) for a in s.query(AuditLogORM).filter_by(target_kind="task_queue"))
    return owners, transfers


def _run(monkeypatch, scoped):
    _truncate()
    with monkeypatch.context() as patch:
        if not scoped:
            patch.setattr(queue_ownership, "_concerned", lambda session, scope: None)
        people = _world()
        states = []
        for label, step in _steps(people):
            with db.atomic():
                with db._session() as s:
                    step(s)
                    s.commit()
            with db._session() as s:
                states.append((label, _state(s)))
            # A full recheck afterwards finds nothing more to transfer.
            with db.atomic():
                with db._session() as lease:
                    assert queue_ownership.reconcile(lease.session) == 0, label
    return states


def test_scoped_queue_recheck_equals_full_recheck(monkeypatch):
    scoped = _run(monkeypatch, scoped=True)
    full = _run(monkeypatch, scoped=False)
    assert scoped == full
    # The sequence really transfers queues through every successor tier.
    tiers = {json.loads(new)["recovery_tier"] for _, (_, transfers) in scoped[-1:] for _, new in transfers}
    assert {"block_master", "hr_master", "chair"} <= tiers, tiers


def test_scope_collects_users_queues_and_full_triggers(monkeypatch):
    people = _world()
    seen = []
    original = queue_ownership.reconcile
    monkeypatch.setattr(queue_ownership, "reconcile", lambda session, scope=None: seen.append(scope) or original(session, scope))
    with db.atomic():
        with db._session() as s:
            s.get(UserORM, people["o4"]).banned = True
            s.add(RoleAssignmentORM(role_assignment_id="ra-x", user_id=people["editor"], role="material_editor",
                                    scope_kind="material", scope_id="m-1"))
            s.commit()
    assert seen[-1]["users"] == {people["o4"]} and not seen[-1]["full"]
    with db.atomic():
        with db._session() as s:
            s.get(BlockORM, "IT").is_hr = True
            s.commit()
    assert seen[-1]["full"]
    with db.atomic():
        with db._session() as s:
            s.query(UserORM).filter_by(user_id=people["o5"]).update({"banned": True}, synchronize_session=False)
            s.commit()
    assert seen[-1]["full"]
    count = len(seen)
    with db.atomic():
        with db._session() as s:
            s.get(RoleAssignmentORM, "ra-x").revision = 2  # a material editor alone: no recheck
            s.delete(s.get(RoleAssignmentORM, "ra-x"))
            s.commit()
    assert len(seen) == count
    # A site grant (bot maintainer, broadcast sender) reads no queue either (2026-11-04).
    with db.atomic():
        with db._session() as s:
            s.add(RoleAssignmentORM(role_assignment_id="ra-site", user_id=people["editor"], role="bot_maintainer",
                                    scope_kind="site", scope_id=None))
            s.commit()
    with db.atomic():
        with db._session() as s:
            s.delete(s.get(RoleAssignmentORM, "ra-site"))
            s.commit()
    assert len(seen) == count
