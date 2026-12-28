"""Closing team tickets must not also delegate cancellation or reopening."""
import pytest
from database import db, SeasonORM, TaskActivityORM
from test_be04_reports_dashboard_calendar import test_event_hierarchy, test_season  # noqa: F401
from test_task_guest_assignment import set_deputies
from test_tracker_queues import make_queue, create_in
from test_v13_tracker import work  # noqa: F401


def transition(client, task, actor, status, expected=200, **extra):
    path = "/api/tasks/" + task["task_id"]
    detail = client.get(path, headers=actor.headers).json()
    assert (status in detail["allowed_statuses"]) == (expected != 403)
    result = client.post(path + "/status", headers=actor.headers, json={
        "expected_revision": detail["revision"], "status": status, **extra})
    assert result.status_code == expected, result.text
    return result.json()


@pytest.mark.parametrize("by_deputy", [False, True])
def test_subevent_close(client, test_event_hierarchy, make_user, by_deputy):
    team = test_event_hierarchy
    lead, deputy = team["sub_lead"], make_user()
    set_deputies(lead, [deputy])
    author, actor = (lead, deputy) if by_deputy else (deputy, lead)
    ctx = {"master": author, "payload": {"scope": {"kind": "subevent", "id": team["subevent_id"]},
           "season_id": team["season_id"], "title": "Собрать команду", "description": ""}}
    queue = make_queue(client, ctx, owner=lead)
    task = create_in(client, ctx, queue, assignees=[{"user_id": actor.user_id, "hours": 0}])
    transition(client, task, actor, "completed")
    transition(client, task, team["head_org"], "closed", 403)
    transition(client, task, actor, "cancelled", 403)
    transition(client, task, actor, "closed")
    with db._session() as session:
        event = session.query(TaskActivityORM).filter_by(
            task_id=task["task_id"], kind="status_changed", to_status="closed").one()
        assert event.actor_user_id == actor.user_id
        assert event.description == "Задача закрыта руководителем команды"
    transition(client, task, actor, "open", 403)
    transition(client, task, author, "open")
    transition(client, task, author, "cancelled")
    transition(client, task, actor, "closed", 403)


@pytest.mark.parametrize("by_deputy", [False, True])
def test_block_close_bounds(client, work, superuser, by_deputy):
    actor = work["member"] if by_deputy else work["master"]
    queue = make_queue(client, work, owner=superuser)
    ctx = {**work, "master": superuser}
    task = create_in(client, ctx, queue, season_id=None)
    transition(client, task, work["member"], "closed", 403)
    if by_deputy:
        set_deputies(work["master"], [actor])
    assert transition(client, task, actor, "closed", 409)["detail"]["code"] == "task_season_required"
    transition(client, task, actor, "closed", season_id=work["task"]["season_id"])
    other = create_in(client, ctx, queue)
    with db._session() as session:
        session.get(SeasonORM, other["season_id"]).state = "closed"
        session.commit()
    transition(client, other, actor, "closed", 403)


def test_task_grant_is_not_private_queue_access(client, work, superuser):
    from tracker_collaboration_models import TaskAccessGrantORM
    from tracker import now

    set_deputies(work["master"], [work["member"]])
    queue = make_queue(client, work, owner=superuser, private=True)
    task = create_in(client, {**work, "master": superuser}, queue, assignees=[])
    with db._session() as session:
        session.add(TaskAccessGrantORM(task_id=task["task_id"], user_id=work["member"].user_id,
                                       granted_at=now(), source="mention", active=True))
        session.commit()
    transition(client, task, work["member"], "closed", 403)
