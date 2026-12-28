"""Scope leads may invite an assignee to one existing task, without sharing its queue."""
import pytest

from conftest import admit_to_block
from database import db, RoleAssignmentORM, SeasonORM
from tracker_collaboration_models import TaskAccessGrantORM, TaskMentionRequestORM
from test_be04_reports_dashboard_calendar import test_event_hierarchy, test_season  # noqa: F401
from test_tracker_queues import make_queue, create_in, request_grant
from test_v13_tracker import work  # noqa: F401


def set_deputies(leader, deputies):
    with db._session() as session:
        role = session.query(RoleAssignmentORM).filter_by(user_id=leader.user_id).one()
        key, revision = role.role_assignment_id, role.revision
        if role.scope_kind == "block":
            from membership import block_id_for
            admit_to_block(block_id_for(role.scope_id), *(u.user_id for u in deputies))
    db.set_deputies(key, [person.user_id for person in deputies], revision)


def offered(client, path, actor, target):
    response = client.get(path + "/mention-candidates", headers=actor.headers)
    assert response.status_code == 200
    return next(row["can_assign"] for row in response.json()["items"] if row["user_id"] == target.user_id)


def assign(client, path, actor, target, revision):
    return client.post(f"{path}/assignees/{target.user_id}/add", headers=actor.headers,
                       json={"expected_revision": revision})


def check_invitation(client, task, sibling, actor, guest):
    path = "/api/tasks/" + task["task_id"]
    before = client.get(path, headers=actor.headers).json()
    assert "assign_task_participants" in before["capabilities"]
    assert ("manage_task_access" in before["capabilities"]) == ("manage_queue" in client.get(
        "/api/task-queues/" + task["queue"]["queue_id"], headers=actor.headers).json()["capabilities"])
    assert offered(client, path, actor, guest)
    assert client.get(path, headers=guest.headers).status_code == 404
    added = assign(client, path, actor, guest, before["revision"])
    assert added.status_code == 200, added.text
    view = client.get(path, headers=guest.headers).json()
    assert guest.user_id in {person["user_id"] for person in view["assignees"]}
    assert "assign_task_participants" in view["capabilities"]
    assert "manage_task_access" not in view["capabilities"]
    assert not view["queue"]["readable"]
    assert client.get("/api/tasks/" + sibling["task_id"], headers=guest.headers).status_code == 404
    assert client.get("/api/task-queues/" + task["queue"]["queue_id"], headers=guest.headers).status_code == 403
    with db._session() as session:
        grant = session.get(TaskAccessGrantORM, (task["task_id"], guest.user_id))
        assert grant.active and grant.source == "assignment" and grant.granted_by_user_id == actor.user_id
        decision = session.query(TaskMentionRequestORM).filter_by(task_id=task["task_id"], target_user_id=guest.user_id).one()
        assert decision.status == "approved" and decision.decided_by_user_id == actor.user_id


@pytest.mark.parametrize("deputy", [False, True])
def test_subevent_guest_assignment(client, test_event_hierarchy, superuser, make_user, deputy):
    team = test_event_hierarchy
    leader, guest = team["sub_lead"], team["outsider"]
    actor = make_user() if deputy else leader
    if deputy:
        set_deputies(leader, [actor])
    # Reproduce a deputy already assigned to the task. For the lead case the
    # chair creates the task so that authorship cannot mask the rule.
    creator = leader if deputy else superuser
    context = {"master": creator, "payload": {
        "scope": {"kind": "subevent", "id": team["subevent_id"]},
        "season_id": team["season_id"], "title": "Собрать команду", "description": "",
    }}
    queue = make_queue(client, context)
    task = create_in(client, context, queue, assignees=[{"user_id": actor.user_id, "hours": 0}])
    sibling = create_in(client, context, queue, title="Другая задача")
    path = "/api/tasks/" + task["task_id"]
    assert not offered(client, path, team["head_org"], guest)
    assert assign(client, path, team["head_org"], guest, task["revision"]).status_code == 403
    check_invitation(client, task, sibling, actor, guest)


@pytest.mark.parametrize("deputy", [False, True])
def test_block_lead_can_invite_only_with_access_to_private_queue(client, work, superuser, deputy):
    actor = work["member"] if deputy else work["master"]
    if deputy:
        set_deputies(work["master"], [actor])
    queue = make_queue(client, work, owner=superuser, private=True)
    author = {**work, "master": superuser}
    task = create_in(client, author, queue, assignees=[])
    sibling = create_in(client, author, queue, assignees=[], title="Другая задача")
    if deputy:
        assert client.get("/api/tasks/" + task["task_id"], headers=actor.headers).status_code == 404
        request_grant(client, queue, actor, work["master"])
    else:
        assert queue["owner"]["user_id"] == actor.user_id
    check_invitation(client, task, sibling, actor, work["outside"])


def test_deputy_role_rechecked_on_assign_and_closed_season_stays_protected(client, work):
    actor, guest, task = work["member"], work["outside"], work["task"]
    path = "/api/tasks/" + task["task_id"]
    set_deputies(work["master"], [actor])
    assert offered(client, path, actor, guest)
    set_deputies(work["master"], [])
    assert not offered(client, path, actor, guest)
    denied = assign(client, path, actor, guest, task["revision"])
    assert denied.status_code == 403 and denied.json()["detail"]["code"] == "task_access_approval_required"
    set_deputies(work["master"], [actor])
    with db._session() as session:
        session.get(SeasonORM, task["season_id"]).state = "closed"
        session.commit()
    assert not offered(client, path, actor, guest)
    assert assign(client, path, actor, guest, task["revision"]).status_code == 403
    assert client.get(path, headers=guest.headers).status_code == 404
