"""Public roster commands share a revision but have different access and retry rules."""

import json

import pytest

import notifications
from database import db, TaskTrackerORM
from errors import InvalidInput
from test_tracker_take import private_snapshot, snapshot
from test_v13_tracker import work  # noqa: F401
from tracker_collaboration_models import TaskAccessGrantORM, TaskMentionRequestORM


def post(client, task, actor, action):
    return client.post(
        f"/api/tasks/{task['task_id']}/{action}",
        headers=actor.headers,
        json={"expected_revision": task["revision"]},
    )


def test_stale_commands_do_not_reveal_membership_or_override_task_rules(client, work):
    task, author, guest = work["task"], work["master"], work["outside"]
    cancelled = client.post(
        f"/api/tasks/{task['task_id']}/status",
        headers=author.headers,
        json={"expected_revision": task["revision"], "status": "cancelled"},
    )
    assert cancelled.status_code == 200
    before = snapshot()
    for actor, version, status, code in (
        (guest, task, 404, "not_found"),
        (author, task, 409, "revision_conflict"),
        (author, cancelled.json(), 409, "task_cancelled"),
    ):
        result = post(client, version, actor, "join")
        assert result.status_code == status
        assert result.json()["detail"]["code"] == code
    assert snapshot() == before


def test_removing_a_missing_role_and_repeating_an_add_are_distinct(client, work):
    task, author, member = work["task"], work["master"], work["member"]
    before = snapshot()
    # Watching an already assigned task must not demote its assignee.
    for actor, action, status in (
        (member, "watch", 200),
        (member, "join", 200),
        (author, f"assignees/{member.user_id}/add", 200),
        (member, "unwatch", 409),
        (author, f"watchers/{member.user_id}/remove", 404),
        (author, f"assignees/{author.user_id}/remove", 404),
    ):
        result = post(client, task, actor, action)
        assert result.status_code == status, action
        assert snapshot() == before, action


def test_legacy_public_revisions_on_removal_and_return(client, work):
    task, author, member = work["task"], work["master"], work["member"]
    task_id = task["task_id"]
    assignment_id = task["assignments"][0]["assignment_id"]
    with db._session() as session:
        meta = session.query(TaskTrackerORM).filter_by(task_id=task_id).one()
        meta.public_revisions_json = "{}"
        session.commit()

    before = private_snapshot()
    for actor, action, revision, status in (
        (author, f"assignees/{member.user_id}/remove", 2, "closed"),
        (member, "join", 3, task["status"]),
        (member, "take", 4, "in_progress"),
    ):
        result = post(client, task, actor, action)
        assert result.status_code == 200, action
        task = result.json()
        with db._session() as session:
            meta = session.query(TaskTrackerORM).filter_by(task_id=task_id).one()
            assert json.loads(meta.public_revisions_json) == {assignment_id: revision}
            assert json.loads(meta.public_statuses_json) == {assignment_id: status}
        assert private_snapshot() == before


def test_guest_assignment_rolls_back_access_and_approval_when_notification_fails(
    client, work, monkeypatch
):
    task, author, guest = work["task"], work["master"], work["outside"]
    task_id = task["task_id"]
    before = snapshot()

    def fail_after_grant(session, recipients, kind, payload, event_key, actor):
        assert kind == "task_roster_changed"
        assert guest.user_id in recipients
        assert payload["task_details"]["previous_role"] == "left"
        assert payload["task_details"]["role"] == "assignee"
        assert session.get(TaskAccessGrantORM, (task_id, guest.user_id)).active
        raise InvalidInput("Synthetic failure after access approval", "grant_test_failure")

    monkeypatch.setattr(notifications, "emit", fail_after_grant)
    result = post(client, task, author, f"assignees/{guest.user_id}/add")
    assert result.status_code == 422
    assert result.json()["detail"]["code"] == "grant_test_failure"
    assert snapshot() == before
    with db._session() as session:
        assert session.get(TaskAccessGrantORM, (task_id, guest.user_id)) is None
        assert not session.query(TaskMentionRequestORM).filter_by(task_id=task_id).first()
    assert client.get(f"/api/tasks/{task_id}", headers=guest.headers).status_code == 404
