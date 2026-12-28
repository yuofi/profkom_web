"""A main event and its child queues stop taking new work together."""

from uuid import uuid4

import pytest

from database import ContributionORM, TaskORM, TaskQueueORM, db
from errors import Conflict, Forbidden
from queue_rebinding import apply_bindings
from test_block_task_seasons import error
from test_event_workspace import ok, setup_event  # noqa: F401
from test_queue_binding import queue, set_state
from test_tracker_queues import legacy_queue, request_grant
from test_hr_tracker_edit import hr_roles  # noqa: F401


def change_event(client, chair, w, command):
    path = "/api/events/" + w["event"]["event_id"]
    before = ok(client.get(path, headers=chair.headers))
    ok(
        client.post(
            path + "/" + command,
            headers=chair.headers,
            json={"expected_revision": before["revision"]},
        )
    )


def team(w, kind):
    if kind == "event":
        return w["head"], {"kind": kind, "id": w["event"]["event_id"]}
    return w["lead"], {"kind": kind, "id": w["child"]["subevent_id"]}


@pytest.mark.parametrize("kind", ["event", "subevent"])
def test_closed_event_stops_new_tasks_and_queues_but_preserves_reads_and_retries(
    client, setup_event, superuser, kind
):
    w = setup_event
    lead, scope = team(w, kind)
    target = queue(client, lead, scope, "EXTRA", private=True)
    request_grant(client, target, w["outsider"], lead)
    payload = {
        "season_id": w["season"]["season_id"],
        "title": "Work",
        "queue_id": target["queue_id"],
    }
    original = {**payload, "idempotency_key": str(uuid4())}
    task = ok(client.post("/api/tasks", headers=lead.headers, json=original))
    assert "create_subtask" in task["capabilities"]
    change_event(client, superuser, w, "close")
    with db._session() as session:
        counts = session.query(TaskQueueORM).count(), session.query(TaskORM).count()

    new_queue = {"scope": scope, "name": "Another team queue", "key": "EXTRA2"}
    for who in (lead, superuser):
        catalog = ok(client.get("/api/task-queues", headers=who.headers))
        assert scope["id"] not in {s["id"] for s in catalog["create_scopes"]}
        assert client.post("/api/task-queues", headers=who.headers, json=new_queue).status_code == 403
        # A request without a queue cannot create a missing default queue as a side effect.
        direct = {**payload, "queue_id": None, "scope": scope}
        assert client.post("/api/tasks", headers=who.headers, json=direct).status_code == 403
        first = client.get(
            "/api/task-queues/first-task",
            headers=who.headers,
            params={"scope_kind": kind, "scope_id": scope["id"]},
        )
        assert first.status_code == 403
    for who in (lead, superuser, w["outsider"]):
        current = ok(client.get("/api/task-queues/" + target["queue_id"], headers=who.headers))
        assert current["task_creation"] is None
        assert client.post("/api/tasks", headers=who.headers, json=payload).status_code == 403
        subtask = {**payload, "parent_task_id": task["task_id"]}
        assert client.post("/api/tasks", headers=who.headers, json=subtask).status_code == 403
        page = ok(
            client.get("/api/tasks", headers=who.headers, params={"queue_id": target["queue_id"]})
        )
        assert [row["task_id"] for row in page["items"]] == [task["task_id"]]
        assert "create_subtask" not in page["items"][0]["capabilities"]
    assert (
        client.post("/api/tasks", headers=w["organizer"].headers, json=payload).status_code == 403
    )
    replay = ok(client.post("/api/tasks", headers=lead.headers, json=original))
    assert replay["task_id"] == task["task_id"] and "create_subtask" not in replay["capabilities"]
    with db._session() as session:
        assert counts == (session.query(TaskQueueORM).count(), session.query(TaskORM).count())

    change_event(client, superuser, w, "reopen")
    ok(client.post("/api/task-queues", headers=lead.headers, json=new_queue))
    child = ok(client.post("/api/tasks", headers=lead.headers, json=subtask))
    assert child["parent_task_id"] == task["task_id"] and "create_subtask" in child["capabilities"]


@pytest.mark.parametrize("kind", ["event", "subevent"])
def test_closed_event_rejects_both_directions_of_moves(
    client, setup_event, superuser, kind
):
    w = setup_event
    lead, scope = team(w, kind)
    target = queue(client, lead, scope, "TARGET")
    source = queue(client, superuser, {"kind": "chair", "id": "chair"}, "SOURCE")
    payload = {
        "season_id": w["season"]["season_id"],
        "title": "Move",
        "queue_id": target["queue_id"],
    }
    task = ok(client.post("/api/tasks", headers=superuser.headers, json=payload))
    path = "/api/tasks/" + task["task_id"]
    change_event(client, superuser, w, "close")
    outbound = {"queue_id": source["queue_id"], "expected_revision": task["revision"]}
    assert client.post(path + "/move", headers=superuser.headers, json=outbound).status_code == 403
    assert ok(client.get(path, headers=superuser.headers))["queue"]["queue_id"] == target["queue_id"]
    moved = ok(client.post("/api/tasks", headers=superuser.headers,
                           json={**payload, "queue_id": source["queue_id"]}))
    path = "/api/tasks/" + moved["task_id"]
    options = ok(client.get(path + "/move-targets", headers=superuser.headers))
    assert target["queue_id"] not in {item["queue_id"] for item in options}
    back = {"queue_id": target["queue_id"], "expected_revision": moved["revision"]}
    assert client.post(path + "/move", headers=superuser.headers, json=back).status_code == 403
    assert ok(client.get(path, headers=superuser.headers)) == moved
    change_event(client, superuser, w, "reopen")
    returned = ok(client.post(path + "/move", headers=superuser.headers, json=back))
    assert returned["task_key"] == "TARGET-2"


def test_closed_event_hr_master_can_close_and_assess(client, setup_event, superuser, hr_roles):
    w = setup_event
    change_event(client, superuser, w, "close")
    hr = hr_roles["master"]
    task = ok(client.post("/api/tasks/" + w["task"]["task_id"] + "/status", headers=hr.headers,
                          json={"status": "closed", "expected_revision": w["task"]["revision"]}))
    assert task["status"] == "closed"
    path = "/api/tasks/" + task["task_id"] + "/accounting-batch"
    data = ok(client.get(path, headers=hr.headers))
    row = data["assignments"][0]
    ok(
        client.put(
            path,
            headers=hr.headers,
            json={
                "expected_public_revision": data["public_revision"],
                "expected_revision": data["revision"],
                "criteria": data["criteria"],
                "assignments": [
                    {
                        "assignment_id": row["assignment_id"],
                        "expected_revision": row["revision"],
                        "hours": 3,
                        "evaluation": 1,
                        "excluded": False,
                    }
                ],
            },
        )
    )
    with db._session() as session:
        credit = session.query(ContributionORM).filter_by(assignment_id=row["assignment_id"]).one()
        assert credit.score > 0 and credit.source_id == w["child"]["subevent_id"]


def test_only_the_closed_event_loses_subtasks_and_queue_creation(client, setup_event, superuser):
    w = setup_event
    change_event(client, superuser, w, "close")
    headers = superuser.headers
    sid = w["season"]["season_id"]
    other = ok(
        client.post(
            "/api/events", headers=headers, json={"season_id": sid, "title": "Another event"}
        )
    )
    scope = {"kind": "event", "id": other["event_id"]}
    task = ok(
        client.post(
            "/api/tasks", headers=headers, json={"season_id": sid, "scope": scope, "title": "Work"}
        )
    )
    page = ok(client.get("/api/tasks", headers=headers, params={"season_id": sid}))
    by_id = {row["task_id"]: row for row in page["items"]}
    assert "create_subtask" in by_id[task["task_id"]]["capabilities"]
    assert "create_subtask" not in by_id[w["task"]["task_id"]]["capabilities"]
    catalog = ok(client.get("/api/task-queues", headers=headers))
    assert {s["id"] for s in catalog["create_scopes"] if s["kind"] in ("event", "subevent")} == {
        scope["id"]
    }


def test_legacy_rebinding_and_archive_without_event_flag(client, setup_event, superuser):
    w = setup_event
    _, scope = team(w, "subevent")
    old = legacy_queue(client, superuser)
    binding = {
        "queue_id": old["queue_id"],
        "source_kind": scope["kind"],
        "source_id": scope["id"],
        "expected_revision": old["revision"],
    }
    change_event(client, superuser, w, "close")
    with pytest.raises(Forbidden):
        apply_bindings([binding], superuser.user_id)
    change_event(client, superuser, w, "reopen")
    set_state(w["season"]["season_id"], "closed")
    with pytest.raises(Conflict) as exc:
        apply_bindings([binding], superuser.user_id)
    assert exc.value.code == "season_closed"
    catalog = ok(client.get("/api/task-queues", headers=superuser.headers))
    assert not any(item["kind"] in ("event", "subevent") for item in catalog["create_scopes"])
    response = client.post(
        "/api/task-queues",
        headers=superuser.headers,
        json={"name": "Archived", "scope": scope, "key": "ARCHIVE"},
    )
    error(response, 409, "season_closed")
