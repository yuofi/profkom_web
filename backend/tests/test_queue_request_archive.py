"""Archiving cancels pending requests and revokes existing personal grants."""

import pytest

import accounts
import auth
from database import TaskQueueRequestORM, UserORM, db
from task_queues import migrate
from test_tracker_queues import make_queue, request_grant, create_in
from test_v13_tracker import work  # noqa: F401


def request_path(queue):
    return f"/api/task-queues/{queue['queue_id']}/access-requests"


def apply(client, queue, actor):
    response = client.post(request_path(queue), headers=actor.headers, json={})
    assert response.status_code == 200
    data = response.json()
    assert data["access_request_status"] == "pending"
    return data["access_request_id"]


def test_archive_cancels_pending_only_and_invalidates_owner_decisions(client, work, superuser):
    owner, applicant = work["master"], work["outside"]
    first, second, granted = [
        make_queue(client, work, key=key, private=True) for key in ("ONE", "TWO", "THREE")
    ]
    approved = request_grant(client, granted, applicant, owner)
    pending = [apply(client, queue, applicant) for queue in (first, second)]
    unaffected = apply(client, first, work["member"])
    account = f"/api/accounts/{applicant.user_id}"
    archived = client.post(account + "/archive", headers=superuser.headers, json={"reason": "Архив"})
    assert archived.status_code == 200
    with db._session() as session:
        for request_id in pending:
            row = session.get(TaskQueueRequestORM, request_id)
            assert row.status == "cancelled" and row.revision == 2
            assert row.decided_at == archived.json()["archived_at"]
            assert row.decided_by_user_id == superuser.user_id
        assert session.get(TaskQueueRequestORM, unaffected).status == "pending"
        assert session.get(TaskQueueRequestORM, approved["request_id"]).status == "approved"
    path = request_path(first)
    items = client.get(path, headers=owner.headers).json()["items"]
    item = next(row for row in items if row["request_id"] == pending[0])
    assert item["status"] == "cancelled" and not item["capabilities"]
    for action in ("approve", "reject"):
        response = client.post(f"{path}/{pending[0]}/{action}", headers=owner.headers,
                               json={"expected_revision": 1})
        assert response.status_code == 409
        assert response.json()["detail"]["code"] == "revision_conflict"
    restored = client.post(account + "/restore", headers=superuser.headers, json={"master_conflicts": []})
    assert restored.status_code == 200
    with db._session() as session:
        assert session.get(TaskQueueRequestORM, pending[0]).status == "cancelled"


def test_archive_and_request_cancellation_roll_back_together(client, work, superuser, monkeypatch):
    queue = make_queue(client, work, private=True)
    applicant = work["outside"]
    request_id = apply(client, queue, applicant)

    def fail_archive(session, *_):
        assert session.get(TaskQueueRequestORM, request_id).status == "cancelled"
        raise RuntimeError("archive aborted")

    monkeypatch.setattr(accounts, "refresh_scopes", fail_archive)
    with pytest.raises(RuntimeError, match="archive aborted"):
        accounts.archive(applicant.user_id, "Архив", superuser.user_id)
    with db._session() as session:
        assert session.get(UserORM, applicant.user_id).account_state == "active"
        row = session.get(TaskQueueRequestORM, request_id)
        assert row.status == "pending" and row.revision == 1
        assert row.decided_at is None and row.decided_by_user_id is None


@pytest.mark.parametrize("state", ["archived", "purged"])
def test_startup_cancels_legacy_archived_requests_once(client, work, state):
    queue = make_queue(client, work, private=True)
    request_id = apply(client, queue, work["outside"])
    active_id = apply(client, queue, work["member"])
    # Simulate the old archive path leaving an outstanding request.
    db.update_user(work["outside"].user_id, account_state=state)
    migrate()
    migrate()
    with db._session() as session:
        row = session.get(TaskQueueRequestORM, request_id)
        assert row.status == "cancelled" and row.revision == 2
        assert row.decided_at and row.decided_by_user_id is None
        assert session.get(TaskQueueRequestORM, active_id).status == "pending"


@pytest.mark.parametrize("access_type", ["approved", "watcher", "assignee"])
def test_restore_never_reactivates_private_work(client, work, superuser, access_type):
    actor = work["master"]
    guest = work["outside"]
    queue = make_queue(client, work, private=True)
    task = create_in(client, work, queue)
    path = "/api/tasks/" + task["task_id"]
    assert client.get(path, headers=guest.headers).status_code == 404
    if access_type == "approved":
        request_grant(client, queue, guest, actor)
    else:
        suffix = "watchers" if access_type == "watcher" else "assignees"
        response = client.post(f"{path}/{suffix}/{guest.user_id}/add", headers=actor.headers,
                               json={"expected_revision": task["revision"]})
        assert response.status_code == 200
    assert client.get(path, headers=guest.headers).status_code == 200

    account = f"/api/accounts/{guest.user_id}"
    assert client.post(account + "/archive", headers=superuser.headers, json={"reason": "Архив"}).status_code == 200
    assert client.post(account + "/restore", headers=superuser.headers, json={}).status_code == 200
    assert client.get(path, headers=guest.headers).status_code == 401
    renewed = {"Authorization": "Bearer " + auth.create_access_token(guest.user_id)}
    assert client.get("/api/task-queues/" + queue["queue_id"], headers=renewed).status_code == 403
    assert client.get(path, headers=renewed).status_code == 404
    current = client.get(path, headers=actor.headers).json()
    assert guest.user_id not in {user["user_id"] for user in current["watchers"]}
    assert guest.user_id not in {user["user_id"] for user in current["assignees"]}


def test_new_grant_does_not_restore_author_powers_on_older_tasks(client, work, superuser):
    author, owner = work["member"], work["master"]
    queue = make_queue(client, work, private=True)
    request_grant(client, queue, author, owner)
    payload = {**work["payload"], "queue_id": queue["queue_id"], "assignees": []}
    created = client.post("/api/tasks", headers=author.headers, json=payload)
    assert created.status_code == 200
    path = "/api/tasks/" + created.json()["task_id"]
    rights = {"edit_own_task_start", "manage_task_access"}
    assert rights <= set(created.json()["capabilities"])
    account = f"/api/accounts/{author.user_id}"
    assert client.post(account + "/archive", headers=superuser.headers, json={"reason": "Synthetic"}).status_code == 200
    assert client.post(account + "/restore", headers=superuser.headers, json={}).status_code == 200
    from types import SimpleNamespace
    renewed = SimpleNamespace(user_id=author.user_id,
                              headers={"Authorization": "Bearer " + auth.create_access_token(author.user_id)})
    assert client.get(path, headers=renewed.headers).status_code == 404
    request_grant(client, queue, renewed, owner)
    task = client.get(path, headers=renewed.headers).json()
    assert "edit_task" in task["capabilities"]
    assert rights.isdisjoint(task["capabilities"])
    assert task["created_by"]["user_id"] == author.user_id
    from database import NotificationORM
    comment = client.post(path + "/comments", headers=owner.headers, json={"content": "Synthetic feedback"})
    assert comment.status_code == 200
    with db._session() as session:
        assert not session.query(NotificationORM).filter_by(user_id=author.user_id, kind="task_comment").first()
    task = client.get(path, headers=renewed.headers).json()
    close = {"status": "closed", "expected_revision": task["revision"]}
    assert client.post(path + "/status", headers=renewed.headers, json=close).status_code == 403
    assert client.post(path + "/status", headers=owner.headers, json=close).status_code == 200
    fresh = client.post("/api/tasks", headers=renewed.headers, json={**payload, "title": "New"})
    assert fresh.status_code == 200 and rights <= set(fresh.json()["capabilities"])


def test_restore_keeps_past_work_and_discards_old_personal_privileges(client, work, superuser):
    from database import AssignmentORM, ContributionORM, TaskRosterORM
    from domain_models import BlockMetaORM
    from support_models import SupportStaffORM
    from test_block_kkr import assess

    member, task = work["member"], work["task"]
    uid, bid = member.user_id, work["block"]["block_id"]
    assigned = task["assignments"][0]["assignment_id"]
    score = assess(client, task, work["master"])["assignments"][0]["score"]
    assert score > 0
    account = f"/api/accounts/{uid}"
    assert client.post(account + "/archive", headers=superuser.headers, json={"reason": "Архив"}).status_code == 200
    # Recreate an older archive that still has privileged references.
    with db._session() as session:
        user = session.get(UserORM, uid)
        user.pgas_admin = user.admin = True
        session.get(BlockMetaORM, bid).hr_user_id = uid
        session.add(SupportStaffORM(user_id=uid, active=True, granted_at="2025-01-01T10:00:00+00:00"))
        session.commit()
    assert client.post(account + "/restore", headers=superuser.headers, json={}).status_code == 200
    with db._session() as session:
        user = session.get(UserORM, uid)
        assert not user.admin and not user.pgas_admin and not user.super_user
        assert session.get(BlockMetaORM, bid).hr_user_id is None
        assert not session.get(SupportStaffORM, uid).active
        assert session.query(TaskRosterORM).filter_by(user_id=uid, task_id=task["task_id"]).one().role == "left"
        assert session.get(AssignmentORM, assigned).assignee_user_id == uid
        assert session.query(ContributionORM).filter_by(assignment_id=assigned, user_id=uid).one().score == score
    assert not db.is_block_member(uid, work["block"]["name"])
