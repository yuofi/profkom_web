"""Real HTTP: isolated feedback tickets and bounded private diagnostics."""
from datetime import datetime, timedelta, timezone
import json
import uuid

import pytest
from sqlalchemy import create_engine, text

from database import db, TaskORM, ContributionORM, AssignmentORM, CommentORM, NotificationORM, SeasonORM, UserORM
from models import Block
from support_models import FeedbackORM, SupportNoteORM, upgrade_tasks
from test_block_lifecycle import group  # noqa: F401
from test_v13_tracker import work  # noqa: F401


def ok(response):
    assert response.status_code == 200, (response.status_code, response.json())
    return response.json()


def req(client, actor, method, path, data=None):
    return getattr(client, method)("/api" + path, headers=actor.headers if actor else {}, **({"json": data} if data is not None else {}))


def setup_support(client, chair, make_user):
    master = make_user()
    db.create_block(Block(name="Technical support fixture", master=""))
    db.set_block_leader("Technical support fixture", master.user_id)
    block = ok(req(client, chair, "get", "/blocks/Technical support fixture"))
    settings = ok(req(client, chair, "put", "/support/settings", {"expected_revision": 1, "block_id": block["block_id"]}))
    return master, settings


def report(client, actor=None, **values):
    payload = dict(kind="bug", title="Синтетический дефект", body="Воспроизведение\nОжидание\nРезультат", idempotency_key=str(uuid.uuid4()), **values)
    return req(client, actor, "post", "/feedback", payload), payload


@pytest.mark.parametrize("key", ["WEBSUPPORT", "ACHIEVEMENTS"])
def test_staff_cannot_create_ordinary_tasks_in_feedback_queues(client, work, superuser, make_user, key):
    import support
    from database import TaskQueueORM, TaskTrackerORM

    master, _ = setup_support(client, superuser, make_user)
    if key == "ACHIEVEMENTS":
        service = make_user()
        with db._session() as session:
            session.get(UserORM, service.user_id).is_service = True
            session.commit()
        support.provision_ideas_queue(service.user_id)
    queue = ok(req(client, master, "get", f"/task-queues/{key}"))
    assert {"create_task", "assign_task_others"}.isdisjoint(queue["capabilities"])
    assert "assignable_users" not in queue
    qid = queue["queue_id"]
    for fields in ({}, {"task_type": "backlog"}, {"parent_task_id": work["task"]["task_id"]}):
        response = req(client, master, "post", "/tasks", dict(queue_id=qid, title="Задача", **fields))
        assert response.status_code == 403
    with db._session() as session:
        assert session.get(TaskQueueORM, qid).next_task_number == 1
        assert not session.query(TaskTrackerORM).filter_by(queue_id=qid).count()
    if key == "WEBSUPPORT":
        receipt = ok(report(client, work["outside"])[0])
    else:
        data = support.FeedbackIn(kind="feature", title="Идея", body="Предложение", idempotency_key=str(uuid.uuid4()))
        receipt = support.create_feedback(work["outside"].user_id, data, "localhost", achievement_idea=True)
    assert receipt["task_key"] == f"{key}-1"


def test_anonymous_intake_survives_absent_config_and_later_creates_seasonless_ticket(client, superuser, make_user):
    response, payload = report(client)
    first = ok(response)
    assert first["state"] == "pending" and first["task_id"] is None
    assert ok(req(client, None, "post", "/feedback", payload))["report_id"] == first["report_id"]
    master, settings = setup_support(client, superuser, make_user)
    with db._session() as session:
        row = session.get(FeedbackORM, first["report_id"])
        assert row.state == "linked" and row.task_id
        task = session.get(TaskORM, row.task_id)
        assert task.season_id is None and task.deadline_at is None and task.scope_kind == "queue"
        assert session.query(ContributionORM).count() == session.query(AssignmentORM).count() == 0
        task_id = task.task_id
    assert req(client, None, "get", "/tasks/" + task_id).status_code == 401
    saved = ok(req(client, master, "get", "/tasks/" + task_id))
    assert saved["task_key"] == "WEBSUPPORT-1" and saved["season_id"] is None and saved["deadline_at"] is None


def test_reporter_is_full_reader_of_one_ticket_without_queue_or_other_report_access(client, superuser, make_user):
    master, settings = setup_support(client, superuser, make_user)
    author, other = make_user(), make_user()
    first = ok(report(client, author)[0])
    second = ok(report(client, other)[0])
    task_id = first["task_id"]
    assert task_id and second["task_id"]
    task = ok(req(client, author, "get", "/tasks/" + task_id))
    assert "change_task_status" in task["capabilities"] and "join_task" in task["capabilities"]
    assert req(client, author, "get", "/task-queues/" + settings["queue_id"]).status_code == 403
    assert req(client, author, "get", "/tasks/" + second["task_id"]).status_code == 404
    for status in ["closed", "in_progress"]:
        task = ok(req(client, author, "post", f"/tasks/{task_id}/status", {"expected_revision": task["revision"], "status": status}))
        assert task["status"] == status
    task = ok(req(client, author, "post", f"/tasks/{task_id}/join", {"expected_revision": task["revision"]}))
    assert author.user_id in [user["user_id"] for user in task["assignees"]]
    assert not {"edit_task","edit_task_description","change_task_type","change_task_priority","assign_task_participants"}&set(task["capabilities"])
    assert req(client,author,"patch",f"/tasks/{task_id}",{"expected_revision":task["revision"],"priority":"urgent","task_type":"epic"}).status_code==403
    assert req(client,master,"post",f"/tasks/{task_id}/assignees/{other.user_id}/add",{"expected_revision":task["revision"]}).status_code==403
    assert req(client,author,"post",f"/tasks/{task_id}/comments",{"content":"Скрытый призыв","mentioned_user_ids":[other.user_id]}).status_code==403
    assert req(client,other,"get",f"/tasks/{task_id}").status_code==404
    with db._session() as session:
        assert session.query(ContributionORM).count() == 0


def test_ticket_author_keeps_executor_actions_without_the_sharing_right(client, superuser, make_user, work):
    """GL-22 (owner 2026-10-31): the author keeps join/take/submit; sharing a support ticket is
    support staff's, so a non-staff author gets no manage_task_access (its uses were refused)."""
    master, settings = setup_support(client, superuser, make_user)
    author, staff = make_user(), make_user()
    ok(req(client, master, "put", "/support/staff", {"expected_revision": settings["revision"], "user_ids": [staff.user_id]}))
    task_id = ok(report(client, author)[0])["task_id"]
    task = ok(req(client, author, "get", "/tasks/" + task_id))
    assert "manage_task_access" not in task["capabilities"]
    assert {"join_task", "take_task", "submit_task_result", "change_task_status"} <= set(task["capabilities"])
    assert ok(req(client, author, "get", f"/tasks/{task_id}/mentions")) == {"items": [], "next_cursor": None}
    # The author is refused as a support ticket's author, not as someone who wrote no task.
    for path, data in [(f"/tasks/{task_id}/mentions/none/approve", {"expected_revision": 1}),
                       (f"/tasks/{task_id}/mentions/none/reject", {"expected_revision": 1}),
                       (f"/tasks/{task_id}/access/{staff.user_id}/revoke", None)]:
        refused = req(client, author, "post", path, data)
        assert refused.status_code == 403, refused.text
        assert refused.json()["detail"]["message"] == "Support ticket sharing is managed by support staff", refused.text
    # The queue owner, support staff writing a ticket and an ordinary task's author keep the right;
    # a staff member reading someone else's ticket never had it.
    assert "manage_task_access" in ok(req(client, work["master"], "get", "/tasks/" + task_id))["capabilities"]
    assert "manage_task_access" not in ok(req(client, master, "get", "/tasks/" + task_id))["capabilities"]
    assert "manage_task_access" not in ok(req(client, staff, "get", "/tasks/" + task_id))["capabilities"]
    own = ok(report(client, staff)[0])["task_id"]
    assert "manage_task_access" in ok(req(client, staff, "get", "/tasks/" + own))["capabilities"]
    ordinary = ok(req(client, work["master"], "get", "/tasks/" + work["task"]["task_id"]))
    assert "manage_task_access" in ordinary["capabilities"]


def test_restored_submitter_keeps_only_their_own_ticket(client, superuser, make_user, work):
    from types import SimpleNamespace
    import auth

    setup_support(client, superuser, make_user)
    author = make_user()
    own = ok(report(client, author)[0])["task_id"]
    other = ok(report(client, make_user())[0])["task_id"]
    account = f"/accounts/{author.user_id}"
    ok(req(client, superuser, "post", account + "/archive", {"reason": "Synthetic"}))
    ok(req(client, superuser, "post", account + "/restore", {}))
    renewed = SimpleNamespace(headers={"Authorization": "Bearer " + auth.create_access_token(author.user_id)})
    ticket = ok(req(client, renewed, "get", "/tasks/" + own))
    assert "manage_task_access" not in ticket["capabilities"]
    assert req(client, renewed, "get", "/tasks/" + other).status_code == 404
    assert [item["task_id"] for item in ok(req(client, renewed, "get", "/feedback/mine"))["items"]] == [own]
    from tracker import current_author
    with db._session() as session:
        assert current_author(session, session.get(TaskORM, own)) == author.user_id


def test_support_has_no_manual_reminders(client, superuser, make_user):
    master, settings = setup_support(client, superuser, make_user)
    author, assignee, staff, outsider = (make_user() for _ in range(4))
    ok(req(client, master, "put", "/support/staff", {
        "expected_revision": settings["revision"], "user_ids": [assignee.user_id, staff.user_id],
    }))
    task_id = ok(report(client, author)[0])["task_id"]
    path = f"/tasks/{task_id}"
    task = ok(req(client, master, "get", path))
    ok(req(client, superuser, "post", f"{path}/assignees/{assignee.user_id}/add", {
        "expected_revision": task["revision"],
    }))

    def send(actor):
        return req(client, actor, "post", path + "/reminders", {"idempotency_key": str(uuid.uuid4())})

    for actor in (author, master, staff):
        assert "remind_task_assignees" not in ok(req(client, actor, "get", path))["capabilities"]
        assert send(actor).status_code == 404
    assert send(outsider).status_code == 404



def test_support_staff_assignment_revocation_and_private_notes(client, superuser, make_user):
    master, settings = setup_support(client, superuser, make_user)
    author, staff, outsider = make_user(), make_user(), make_user()
    before = ok(req(client, staff, "get", "/session"))["access_revision"]
    settings = ok(req(client, master, "put", "/support/staff", {"expected_revision": settings["revision"], "user_ids": [staff.user_id]}))
    assert ok(req(client, staff, "get", "/session"))["access_revision"] != before
    receipt = ok(report(client, author, diagnostics={"route": "/tasks/:id", "events": [{"kind": "error", "at": 1, "code": "network_error"}]})[0])
    task_id = receipt["task_id"]
    ok(req(client, staff, "post", f"/support/tasks/{task_id}/notes", {"body": "Внутренняя техническая запись"}))
    assert len(ok(req(client, staff, "get", f"/support/tasks/{task_id}"))["notes"]) == 1
    own = ok(req(client, author, "get", f"/support/tasks/{task_id}"))
    assert own["notes"] == [] and own["diagnostics"] is None
    assert req(client, outsider, "get", f"/support/tasks/{task_id}").status_code == 404
    settings = ok(req(client, master, "put", "/support/staff", {"expected_revision": settings["revision"], "user_ids": []}))
    assert req(client, staff, "get", f"/support/tasks/{task_id}").status_code == 404


def test_support_staff_can_invite_a_watcher_without_sharing_the_queue_or_diagnostics(client, superuser, make_user):
    master, settings = setup_support(client, superuser, make_user)
    author, assignee, reader, outsider = (make_user() for _ in range(4))
    ok(req(client, master, "put", "/support/staff", {
        "expected_revision": settings["revision"], "user_ids": [assignee.user_id, reader.user_id],
    }))
    task_id = ok(report(client, author, diagnostics={"route": "/tasks/:id"})[0])["task_id"]
    other_task = ok(report(client, author)[0])["task_id"]
    path = f"/tasks/{task_id}"
    task = ok(req(client, master, "get", path))
    ok(req(client, superuser, "post", f"{path}/assignees/{assignee.user_id}/add", {"expected_revision": task["revision"]}))
    task = ok(req(client, assignee, "get", path))
    assert "add_task_watcher" in task["capabilities"]
    assert {"remove_task_watcher", "assign_task_participants"} <= set(task["capabilities"])
    assert "add_task_watcher" in ok(req(client, reader, "get", path))["capabilities"]
    assert "add_task_watcher" not in ok(req(client, author, "get", path))["capabilities"]
    candidates = ok(req(client, assignee, "get", path + "/mention-candidates?readers_only=true"))["items"]
    assert reader.user_id in {person["user_id"] for person in candidates if person["can_assign"]}
    assert outsider.user_id in {person["user_id"] for person in candidates if person["can_assign"]}
    command = {"expected_revision": task["revision"]}
    assert req(client, author, "post", f"{path}/watchers/{outsider.user_id}/add", command).status_code == 403
    assert req(client, outsider, "get", path).status_code == 404
    added = ok(req(client, reader, "post", f"{path}/watchers/{outsider.user_id}/add", command))
    assert [person["user_id"] for person in added["watchers"]] == [outsider.user_id]
    guest_task = ok(req(client, outsider, "get", path))
    assert guest_task["queue"]["readable"] is False
    assert "add_task_watcher" not in guest_task["capabilities"]
    assert req(client, outsider, "get", f"/tasks/{other_task}").status_code == 404
    assert req(client, outsider, "get", f"/task-queues/{settings['queue_id']}").status_code == 403
    assert req(client, outsider, "get", f"/tasks?queue_id={settings['queue_id']}").status_code == 403
    assert req(client, outsider, "get", f"/support/tasks/{task_id}").status_code == 404
    assert req(client, outsider, "get", f"/support/tasks/{task_id}/screenshot").status_code in (403, 404)
    bell = ok(req(client, outsider, "get", "/notifications"))
    assert any(notice["kind"] == "task_roster_changed" for notice in bell["items"])
    ok(req(client, master, "post", f"{path}/comments", {"content": "Уточнение наблюдателю"}))
    assert ok(req(client, outsider, "get", path + "/comments"))["items"]
    removed = ok(req(client, assignee, "post", f"{path}/watchers/{outsider.user_id}/remove", {
        "expected_revision": added["revision"],
    }))
    assert removed["watchers"] == []
    assert req(client, outsider, "get", path).status_code == 404


def test_support_assignee_can_link_readable_work_across_seasons(client, superuser, make_user, work):
    master, settings = setup_support(client, superuser, make_user)
    author, reader = make_user(), make_user()
    assignee = work["member"]
    ok(req(client, master, "put", "/support/staff", {
        "expected_revision": settings["revision"], "user_ids": [assignee.user_id, reader.user_id],
    }))
    task_path = f"/tasks/{ok(report(client, author)[0])['task_id']}"
    task = ok(req(client, master, "get", task_path))
    task = ok(req(client, work["master"], "post", f"{task_path}/assignees/{assignee.user_id}/add", {"expected_revision": task["revision"]}))
    target_path = f"/tasks/{work['task']['task_id']}"
    target = ok(req(client, assignee, "get", target_path))
    assert task["season_id"] is None and target["season_id"]
    assert "add_task_links" in ok(req(client, assignee, "get", task_path))["capabilities"]
    for who in (author, reader):
        assert "add_task_links" not in ok(req(client, who, "get", task_path))["capabilities"]
    payload = {"expected_revision": task["revision"], "target_task_id": target["task_id"], "kind": "related"}
    assert req(client, author, "post", task_path + "/links", payload).status_code == 403
    assert req(client, reader, "post", task_path + "/links", payload).status_code == 403
    assert req(client, assignee, "post", task_path + "/links", {**payload, "kind": "blocks"}).status_code == 422

    from test_tracker_queues import make_queue, create_in
    hidden = create_in(client, work, make_queue(client, work, 'HIDDENSUPPORT', private=True), assignees=[])
    assert req(client, assignee, "post", task_path + "/links", {**payload, "target_task_id": hidden["task_id"]}).status_code == 404
    linked = ok(req(client, assignee, "post", task_path + "/links", payload))
    assert linked["season_id"] is None and linked["links"][0]["task"]["task_id"] == target["task_id"]
    updated_target = ok(req(client, assignee, "get", target_path))
    assert updated_target["season_id"] == target["season_id"]
    assert updated_target["links"][0]["task"]["task_id"] == linked["task_id"]
    assert ok(req(client, author, "get", task_path))["links"] == []
    assert req(client, author, "get", target_path).status_code == 404

    unplaced = create_in(client, work, work["task"]["queue"], season_id=None, assignees=[])
    ok(req(client, assignee, "post", task_path + "/links", {
        **payload, "expected_revision": linked["revision"], "target_task_id": unplaced["task_id"],
    }))
    unplaced_path = f"/tasks/{unplaced['task_id']}"
    unplaced = ok(req(client, work["master"], "get", unplaced_path))
    placed = ok(req(client, work["master"], "patch", unplaced_path, {
        "expected_revision": unplaced["revision"], "season_id": target["season_id"],
    }))
    assert placed["season_id"] == target["season_id"] and placed["links"][0]["task"]["task_id"] == linked["task_id"]
    from test_tracker_queues import request_grant
    request_grant(client, work["task"]["queue"], work["outside"], work["master"])
    assert ok(req(client, work["outside"], "get", unplaced_path))["links"] == []
    assert ok(req(client, assignee, "get", unplaced_path))["links"][0]["task"]["task_id"] == linked["task_id"]

    archived_target = create_in(client, work, work["task"]["queue"], assignees=[])
    with db.atomic(), db._session() as session:
        session.get(SeasonORM, archived_target["season_id"]).state = "closed"
    latest = ok(req(client, assignee, "get", task_path))
    assert req(client, assignee, "post", task_path + "/links", {
        **payload, "expected_revision": latest["revision"], "target_task_id": archived_target["task_id"],
    }).status_code == 403


def test_support_staff_detaches_seasonless_child_in_another_queue(client, superuser, make_user, work):
    master, settings = setup_support(client, superuser, make_user)
    reporter = work["member"]
    ok(req(client, master, "put", "/support/staff", {
        "expected_revision": settings["revision"], "user_ids": [work["master"].user_id],
    }))
    parent = ok(req(client, work["master"], "get", f"/tasks/{ok(report(client, reporter)[0])['task_id']}"))
    child = ok(req(client, work["master"], "post", "/tasks", {
        "queue_id": work["task"]["queue"]["queue_id"], "title": "Подзадача из другой очереди",
        "parent_task_id": parent["task_id"],
    }))
    path = f"/tasks/{parent['task_id']}"
    view = ok(req(client, work["master"], "get", path))
    assert view["children"][0]["can_manage_relation"] is True
    reader_view = ok(req(client, reporter, "get", path))
    assert reader_view["children"][0]["can_manage_relation"] is False
    # The reporter edits the ordinary child, but cannot bypass the support
    # relation policy by detaching it via PATCH from the other side.
    child_path = f"/tasks/{child['task_id']}"
    assert "edit_task" in ok(req(client, reporter, "get", child_path))["capabilities"]
    assert req(client, reporter, "patch", child_path, {
        "expected_revision": child["revision"], "parent_task_id": None,
    }).status_code == 403
    data = {"expected_revision": view["revision"], "target_task_id": child["task_id"], "relation": "child", "kind": None}
    assert req(client, reporter, "patch", path + "/relations", data).status_code == 403
    assert req(client, work["master"], "patch", path + "/relations", {**data, "expected_revision": data["expected_revision"] + 1}).status_code == 409
    refused = req(client, work["master"], "patch", path + "/relations", {**data, "kind": "epic"})
    assert refused.status_code == 422, refused.text
    assert ok(req(client, work["master"], "get", path)) == view
    result = ok(req(client, work["master"], "patch", path + "/relations", {**data, "kind": "related"}))
    assert not result["children"] and result["links"][0]["task"]["task_id"] == child["task_id"]
    refreshed = ok(req(client, work["master"], "get", f"/tasks/{child['task_id']}"))
    assert refreshed["parent_task_id"] is None and refreshed["queue"] == child["queue"]
    link = result["links"][0]
    assert refreshed["links"][0]["task"]["can_manage_relation"] is True
    child_view = ok(req(client, reporter, "get", child_path))
    assert child_view["links"][0]["task"]["can_manage_relation"] is False
    assert client.request("DELETE", f"/api{child_path}/links/{link['link_id']}", headers=reporter.headers,
                          json={"expected_revision": child_view["revision"]}).status_code == 403
    removed = ok(req(client, work["master"], "patch", f"/tasks/{child['task_id']}/relations", {
        **data, "expected_revision": refreshed["revision"], "target_task_id": parent["task_id"],
        "relation": "link", "link_id": link["link_id"],
    }))
    assert not removed["links"] and not removed["children"]
    new_child = ok(req(client, work["master"], "post", "/tasks", {
        "queue_id": child["queue"]["queue_id"], "title": "Подзадача для отвязки", "parent_task_id": parent["task_id"],
    }))
    before = ok(req(client, work["master"], "get", path))
    detached = ok(req(client, work["master"], "patch", path + "/relations", {
        **data, "expected_revision": before["revision"], "target_task_id": new_child["task_id"],
    }))
    assert detached["children"] == []
    assert ok(req(client, work["master"], "get", f"/tasks/{new_child['task_id']}"))["parent_task_id"] is None


def test_diagnostics_expire_at_ninety_days_and_deadline_is_explicit_versioned_staff_action(client, superuser, make_user):
    master, settings = setup_support(client, superuser, make_user)
    author = make_user()
    receipt = ok(report(client, author, diagnostics={"route": "/calendar", "events": []})[0])
    task_id = receipt["task_id"]
    task = ok(req(client, author, "get", "/tasks/" + task_id))
    data = {"expected_revision": task["revision"], "deadline_at": (datetime.now(timezone.utc) + timedelta(days=3)).isoformat()}
    assert req(client, author, "put", f"/support/tasks/{task_id}/deadline", data).status_code == 403
    changed = ok(req(client, master, "put", f"/support/tasks/{task_id}/deadline", data))
    assert changed["revision"] == task["revision"] + 1
    assert req(client, master, "put", f"/support/tasks/{task_id}/deadline", data).status_code == 409
    with db._session() as session:
        row = session.get(FeedbackORM, receipt["report_id"])
        assert 89 < (datetime.fromisoformat(row.diagnostics_expires_at) - datetime.fromisoformat(row.created_at)).total_seconds() / 86400 < 91
        row.diagnostics_expires_at = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
        session.commit()
    projection = ok(req(client, master, "get", f"/support/tasks/{task_id}"))
    assert projection["diagnostics_expired"] and projection["diagnostics"] is None
    from support import retry_pending
    retry_pending()
    with db._session() as session:
        assert session.get(FeedbackORM, receipt["report_id"]).diagnostics_json is None
        assert session.get(TaskORM, task_id) is not None


def test_diagnostics_schema_refuses_raw_headers_urls_and_screenshot_payloads(client):
    for diagnostics in [{"headers": {"Authorization": "do-not-copy"}}, {"route": "/auth?secret=value"}, {"events": [{"kind": "error", "at": 1, "message": "private"}]}]:
        assert report(client, diagnostics=diagnostics)[0].status_code == 422
    assert report(client, screenshot="data:image/svg+xml,<svg />")[0].status_code == 422


def test_transient_link_failure_keeps_report_and_retry_links_exactly_one_task(client, superuser, make_user, monkeypatch):
    import support
    master, settings = setup_support(client, superuser, make_user)
    service = make_user()
    with db._session() as session:
        session.get(UserORM, service.user_id).is_service = True
        session.commit()
    monkeypatch.setattr(support.settings, 'SUPPORT_DEFAULT_ASSIGNEE_USER_ID', master.user_id)
    actual = support._task_for_report
    def fail_after_insert(session, row):
        actual(session, row)
        raise RuntimeError('Synthetic failure after task insert')
    monkeypatch.setattr(support, '_task_for_report', fail_after_insert)
    response, payload = report(client, master)
    receipt = ok(response)
    assert receipt['state'] == 'pending' and receipt['task_id'] is None
    with db._session() as session:
        assert session.query(TaskORM).count() == 0 and session.query(FeedbackORM).count() == 1
        assert session.query(AssignmentORM).count() == session.query(CommentORM).count() == 0
        assert session.query(NotificationORM).filter_by(kind='task_mention').count() == 0
    monkeypatch.setattr(support, '_task_for_report', actual)
    support.retry_pending()
    support.retry_pending()
    receipt = ok(req(client, master, 'post', '/feedback', payload))
    assert receipt['task_key'] == 'WEBSUPPORT-1'
    with db._session() as session:
        assert session.query(TaskORM).count() == session.query(FeedbackORM).count() == 1
        assignment = session.query(AssignmentORM).one()
        assert assignment.assignee_user_id == master.user_id
        assert session.query(CommentORM).one().author_user_id == service.user_id
        notification = session.query(NotificationORM).filter_by(kind='task_mention').one()
        assert notification.user_id == master.user_id
        assert session.query(ContributionORM).count() == 0


def test_auto_assignment_is_limited_to_current_support_staff(client, superuser, make_user, monkeypatch):
    import support
    master, settings = setup_support(client, superuser, make_user)
    staff, service = make_user(), make_user()
    with db._session() as session:
        session.get(UserORM, service.user_id).is_service = True
        session.commit()
    monkeypatch.setattr(support.settings, 'SUPPORT_DEFAULT_ASSIGNEE_USER_ID', staff.user_id)
    initial = ok(report(client)[0])
    assert initial['task_id']
    assert req(client, staff, 'get', '/task-queues/WEBSUPPORT').status_code == 403
    assert not ok(req(client, master, 'get', f"/tasks/{initial['task_id']}"))['assignees']

    settings = ok(req(client, master, 'put', '/support/staff',
                      {'expected_revision':settings['revision'], 'user_ids':[staff.user_id]}))
    assigned = ok(report(client)[0])
    url = f"/tasks/{assigned['task_id']}"
    assert [row['user_id'] for row in ok(req(client, staff, 'get', url))['assignees']] == [staff.user_id]
    comment, = ok(req(client, staff, 'get', url + '/comments'))['items']
    assert comment['author']['display_name'] == 'Сервисный аккаунт'
    assert f'(/contacts/{staff.user_id})' in comment['content']['body']
    assert 'создан новый запрос в поддержку, обрати внимание' in comment['content']['body']
    assert [row['user_id'] for row in comment['mentioned_users']] == [staff.user_id]

    ok(req(client, master, 'put', '/support/staff',
           {'expected_revision':settings['revision'], 'user_ids':[]}))
    last = ok(report(client)[0])
    assert last['task_id'] and not ok(req(client, master, 'get', f"/tasks/{last['task_id']}"))['assignees']
    assert req(client, staff, 'get', url).status_code == 404


def test_rate_limit_idempotency_and_service_queue_cannot_be_opened_by_generic_commands(client, superuser, make_user):
    master, settings = setup_support(client, superuser, make_user)
    outsider = make_user()
    for index in range(10):
        assert report(client)[0].status_code == 200
    assert report(client)[0].status_code == 429
    response, payload = report(client, outsider)
    receipt = ok(response)
    assert ok(req(client, outsider, 'post', '/feedback', payload))['report_id'] == receipt['report_id']
    assert req(client, outsider, 'post', '/feedback', {**payload, 'body': 'Changed'}).status_code == 409
    qid = settings['queue_id']
    assert req(client, outsider, 'post', f'/task-queues/{qid}/access-requests', {'message': ''}).status_code == 403
    queue = ok(req(client, master, 'get', f'/task-queues/{qid}'))
    assert 'create_task' not in queue['capabilities'] and 'manage_queue' not in queue['capabilities']
    assert req(client, master, 'patch', f'/task-queues/{qid}', {'expected_revision': queue['revision'], 'is_private': False}).status_code == 403


def test_global_hr_reader_cannot_bypass_support_privacy(client, superuser, make_user):
    master, settings = setup_support(client, superuser, make_user)
    hr, author = make_user(), make_user()
    db.create_block(Block(name='HR private support fixture', master='', is_hr=True))
    db.set_block_leader('HR private support fixture', hr.user_id)
    receipt = ok(report(client, author)[0])
    assert req(client, hr, 'get', '/tasks/' + receipt['task_id']).status_code == 404
    assert req(client, hr, 'get', '/task-queues/' + settings['queue_id']).status_code == 403
    assert req(client, author, 'get', '/tasks/' + receipt['task_id']).status_code == 200


def test_png_requires_complete_verified_chunks_and_authenticated_staff_reader(client, superuser, make_user, monkeypatch):
    import base64, struct, zlib
    master, settings = setup_support(client, superuser, make_user)
    author = make_user()
    def chunk(kind, body):
        return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body) & 0xffffffff)
    image = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 1, 1, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(b'\x00\x00\x00\x00\xff')) + chunk(b'IEND', b'')
    assert report(client, screenshot=base64.b64encode(image[:24]).decode())[0].status_code == 422
    receipt = ok(report(client, author, screenshot=base64.b64encode(image).decode())[0])
    path = f"/support/tasks/{receipt['task_id']}/screenshot"
    response = req(client, master, 'get', path)
    assert response.status_code == 200 and response.content == image
    assert response.headers['content-type'] == 'image/png' and response.headers['cache-control'] == 'no-store'
    assert req(client, author, 'get', path).status_code == 403
    assert req(client, None, 'get', path).status_code == 401
    metadata = f"/support/tasks/{receipt['task_id']}"
    assert ok(req(client, master, 'get', metadata))['screenshot_count'] == 1
    assert req(client, master, 'get', path + '?index=1').status_code == 404

    from test_browser_sessions import ORIGIN, SECURE, sign_in
    monkeypatch.setenv('BROWSER_AUTH_ORIGIN', ORIGIN)
    _, context = sign_in(client, master)
    try:
        address = SECURE + '/api' + path
        native = client.get(address)
        assert native.status_code == 409 and native.json()['detail']['code'] == 'session_changed'
        loaded = client.get(address, headers={'X-Session-Context': context})
        assert loaded.status_code == 200 and loaded.content == image
    finally:
        client.cookies.clear()

    second = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 1, 1, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(b'\x00\xff\x00\x00\xff')) + chunk(b'IEND', b'')
    images = [base64.b64encode(value).decode() for value in (image, second)]
    response, payload = report(client, author, screenshots=images)
    receipt = ok(response)
    assert ok(req(client, author, 'post', '/feedback', payload))['task_id'] == receipt['task_id']
    metadata = f"/support/tasks/{receipt['task_id']}"
    assert ok(req(client, master, 'get', metadata))['screenshot_count'] == 2
    assert ok(req(client, author, 'get', metadata))['screenshot_count'] == 0
    assert req(client, master, 'get', metadata + '/screenshot').content == image
    assert req(client, master, 'get', metadata + '/screenshot?index=1').content == second
    assert req(client, author, 'get', metadata + '/screenshot?index=1').status_code == 403

    from support import retry_pending
    from support_models import FeedbackImageORM
    with db._session() as session:
        row = session.get(FeedbackORM, receipt['report_id'])
        row.diagnostics_expires_at = '2000-01-01T00:00:00+00:00'
        session.commit()
    retry_pending()
    assert ok(req(client, master, 'get', metadata))['screenshot_count'] == 0
    assert req(client, master, 'get', metadata + '/screenshot?index=1').status_code == 404
    with db._session() as session:
        assert not session.query(FeedbackImageORM).filter_by(report_id=receipt['report_id']).count()


def test_startup_adds_extra_image_table_and_preserves_a_legacy_report(tmp_path):
    from contextlib import closing
    import os
    from pathlib import Path
    import sqlite3
    import subprocess
    import sys
    from database import engine

    snapshot = tmp_path / "legacy-feedback.sqlite"
    with closing(sqlite3.connect(engine.url.database)) as source, closing(sqlite3.connect(snapshot)) as target:
        source.backup(target)
        target.execute("DROP TABLE feedback_images")
        target.execute("""INSERT INTO feedback_reports
            (report_id,kind,title,body,screenshot,idempotency_key,request_hash,created_at,
             diagnostics_expires_at,state,revision,attempts)
            VALUES ('legacy','bug','Старый отчёт','Описание','legacy-png','key','hash',
                    '2026-01-01','2026-02-01','pending',1,0)""")
        target.commit()

    for _ in range(2):
        run = subprocess.run([sys.executable, "-c", "import database"],
            cwd=Path(__file__).resolve().parents[1], env={**os.environ, "DATABASE_PATH": str(snapshot)},
            capture_output=True, text=True, timeout=30)
        assert run.returncode == 0, run.stderr
        with closing(sqlite3.connect(snapshot)) as db_copy:
            assert db_copy.execute("SELECT screenshot, request_hash FROM feedback_reports").fetchall() == [("legacy-png", "hash")]
            assert db_copy.execute("SELECT count(*) FROM feedback_images").fetchone() == (0,)
            assert db_copy.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert not db_copy.execute("PRAGMA foreign_key_check").fetchall()


def test_failed_old_pending_reports_yield_to_a_healthy_later_report(client, superuser, make_user, monkeypatch):
    import support
    from support_models import FeedbackORM
    from datetime import datetime, timezone, timedelta
    stamp = datetime.now(timezone.utc)
    with db._session() as session:
        for index in range(26):
            session.add(FeedbackORM(report_id=f'pending-{index:02}', user_id=None, title='Synthetic', body='Synthetic', kind='bug', idempotency_key=str(uuid.uuid4()), request_hash='synthetic', created_at=(stamp + timedelta(seconds=index)).isoformat(), diagnostics_expires_at=(stamp + timedelta(days=90)).isoformat(), state='pending', revision=1, attempts=0))
        session.commit()
    actual = support._task_for_report
    def conditional(session, row):
        if row.report_id != 'pending-25': raise RuntimeError('Synthetic permanent failure')
        actual(session, row)
    monkeypatch.setattr(support, '_task_for_report', conditional)
    master, settings = setup_support(client, superuser, make_user)
    support.retry_pending();support.retry_pending()
    with db._session() as session:
        assert session.get(FeedbackORM, 'pending-25').task_id is not None
        assert all(row.attempts > 0 for row in session.query(FeedbackORM))


def test_own_pending_report_can_be_amended_and_withdrawn_without_opening_anonymous_access(client, superuser, make_user):
    author, other = make_user(), make_user()
    receipt = ok(report(client, author)[0])
    rid = receipt['report_id']
    assert req(client, None, 'get', '/feedback/mine').status_code == 401
    assert ok(req(client, other, 'get', '/feedback/mine'))['items'] == []
    assert req(client, other, 'patch', '/feedback/' + rid, dict(expected_revision=1, withdraw=True)).status_code == 404
    changed = ok(req(client, author, 'patch', '/feedback/' + rid, dict(expected_revision=1, body='Дополненные шаги')))
    assert changed['revision'] == 2
    assert req(client, author, 'patch', '/feedback/' + rid, dict(expected_revision=1, withdraw=True)).status_code == 409
    withdrawn = ok(req(client, author, 'patch', '/feedback/' + rid, dict(expected_revision=2, withdraw=True)))
    assert withdrawn['state'] == 'withdrawn'
    setup_support(client, superuser, make_user)
    from support import retry_pending
    retry_pending()
    with db._session() as session:
        report_row = session.get(FeedbackORM, rid)
        assert report_row.task_id is None and report_row.body == 'Дополненные шаги'
        assert session.query(TaskORM).count() == 0


def test_task_nullable_migration_preserves_legacy_rows_indexes_and_foreign_keys(tmp_path):
    engine = create_engine("sqlite:///" + str(tmp_path / "legacy.db"))
    with engine.begin() as connection:
        connection.exec_driver_sql("CREATE TABLE seasons (season_id TEXT PRIMARY KEY)")
        connection.exec_driver_sql("INSERT INTO seasons VALUES ('old-season')")
        connection.exec_driver_sql("CREATE TABLE tasks (task_id TEXT PRIMARY KEY, season_id TEXT NOT NULL REFERENCES seasons(season_id), deadline_at TEXT NOT NULL, title TEXT NOT NULL)")
        connection.exec_driver_sql("CREATE INDEX original_task_index ON tasks(season_id)")
        connection.exec_driver_sql("INSERT INTO tasks VALUES ('old-task','old-season','2026-10-30','Сохранённый текст')")
        connection.exec_driver_sql("CREATE TABLE children (id INTEGER PRIMARY KEY, task_id TEXT REFERENCES tasks(task_id))")
        connection.exec_driver_sql("INSERT INTO children VALUES (1,'old-task')")
        connection.exec_driver_sql("CREATE TABLE task_creation_log (task_id TEXT)")
        connection.exec_driver_sql("CREATE TRIGGER original_task_trigger AFTER INSERT ON tasks BEGIN INSERT INTO task_creation_log VALUES (NEW.task_id); END")
    for _ in range(2):
        upgrade_tasks(engine)
    with engine.begin() as connection:
        assert connection.execute(text("SELECT * FROM tasks")).fetchall() == [("old-task", "old-season", "2026-10-30", "Сохранённый текст")]
        assert connection.execute(text("PRAGMA foreign_key_check")).fetchall() == []
        assert "original_task_index" in [row[1] for row in connection.execute(text("PRAGMA index_list(tasks)"))]
        connection.execute(text("INSERT INTO tasks VALUES ('service',NULL,NULL,'WEBSUPPORT')"))
        assert connection.execute(text("SELECT task_id FROM children")).scalar() == "old-task"
        assert connection.execute(text("SELECT task_id FROM task_creation_log")).scalar() == "service"


def test_anonymous_tickets_are_signed_as_such_and_the_startup_names_older_ones(client, superuser, make_user):
    """«Обращение без входа», not «Участник 89» (GL-30); the account still never signs in."""
    from database import ContactInfoORM, UserORM
    from support_models import SupportConfigORM
    from scripts.preset_db import preset_support

    master, settings = setup_support(client, superuser, make_user)
    first = ok(report(client)[0])
    with db._session() as session:
        uid = session.query(SupportConfigORM).one().system_user_id
        user = session.get(UserORM, uid)
        assert user.banned and user.account_state == "archived"
        task_id = session.get(FeedbackORM, first["report_id"]).task_id
    names = json.dumps(ok(req(client, master, "get", "/tasks/" + task_id)), ensure_ascii=False)
    assert "Обращение без входа" in names and f"Участник {uid}" not in names
    with db.atomic():
        with db._session() as session:
            session.query(ContactInfoORM).filter_by(user_id=uid).delete()
            session.commit()
    preset_support()
    preset_support()
    with db._session() as session:
        assert session.get(ContactInfoORM, uid).kkr_name == "Обращение без входа"
    contacts = ok(req(client, master, "get", "/contacts"))
    contacts = contacts["items"] if isinstance(contacts, dict) else contacts
    assert all(person.get("user_id") != uid for person in contacts)


def test_ideas_queue_is_explicit_private_and_independent_of_support_retries(client, superuser, make_user, work, monkeypatch):
    import support
    from errors import Forbidden
    from task_queues import readable_tasks

    author, master = work["outside"], work["master"]
    reviewer, other, service = make_user(), make_user(), make_user()
    with db._session() as session:
        session.get(UserORM, service.user_id).is_service = True
        session.commit()
    with pytest.raises(Forbidden):
        support.provision_ideas_queue(master.user_id)
    config = ok(req(client, superuser, "put", "/support/settings",
                    dict(block_id=work["block"]["block_id"], expected_revision=1)))
    staff = ok(req(client, master, "put", "/support/staff",
                   dict(expected_revision=config["revision"], user_ids=[reviewer.user_id])))
    monkeypatch.setattr(support.settings, "SUPPORT_DEFAULT_ASSIGNEE_USER_ID", master.user_id)
    monkeypatch.setattr(support.settings, "ACHIEVEMENT_IDEAS_ASSIGNEE_USER_ID", reviewer.user_id)

    def idea():
        payload = support.FeedbackIn(kind="feature", title="[Ачивка] Идея", body="Текст", idempotency_key=str(uuid.uuid4()))
        return support.create_feedback(author.user_id, payload, "localhost", achievement_idea=True)

    pending = idea()
    assert pending["state"] == "pending" and pending["task_key"] is None
    ok(req(client, author, "patch", "/feedback/" + pending["report_id"],
           dict(title="Без префикса", expected_revision=pending["revision"])))
    support.retry_pending()
    assert not ok(req(client, master, "get", "/support/reports"))["items"]
    assert ok(report(client, other)[0])["task_key"] == "WEBSUPPORT-1"
    qid = support.provision_ideas_queue(service.user_id)
    assert support.provision_ideas_queue(service.user_id) == qid != config["queue_id"]
    assert ok(req(client, reviewer, "get", "/support/context"))["ideas_queue_id"] == qid
    assert ok(req(client, author, "get", "/support/context"))["ideas_queue_id"] is None
    support.retry_pending()
    support.retry_pending()
    item, = ok(req(client, author, "get", "/feedback/mine"))["items"]
    assert item["task_key"] == "ACHIEVEMENTS-1"
    task_path = "/tasks/" + item["task_key"]
    task = ok(req(client, author, "get", task_path))
    assert task["title"] == "Без префикса" and not task["queue"]["readable"]
    assert {"move_task", "manage_task_access", "assign_task_participants"}.isdisjoint(task["capabilities"])
    assert [row["user_id"] for row in task["assignees"]] == [reviewer.user_id]
    assert req(client, other, "get", task_path).status_code == 404
    assert req(client, author, "get", "/task-queues/ACHIEVEMENTS").status_code == 403
    queue = ok(req(client, reviewer, "get", "/task-queues/ACHIEVEMENTS"))
    assert queue["name"] == "Предложения ачивок" and queue["is_private"]
    assert "create_task" not in queue["capabilities"]
    with db._session() as session:
        row = session.get(TaskORM, item["task_id"])
        assert readable_tasks(session, [row], other.user_id) == []
        assert readable_tasks(session, [row], author.user_id) == [row]
        assert readable_tasks(session, [row], reviewer.user_id) == [row]
        comment = session.query(CommentORM).filter_by(task_id=item["task_id"]).one()
        assert comment.author_user_id == service.user_id
        body = json.loads(comment.content_json)["body"]
        assert f"/contacts/{reviewer.user_id}" in body and "предложение ачивки" in body
        assert session.query(NotificationORM).filter_by(kind="task_mention", user_id=reviewer.user_id).count() == 1

    ok(req(client, master, "put", "/support/staff", dict(expected_revision=staff["revision"], user_ids=[])))
    assert req(client, reviewer, "get", task_path).status_code == 404
    second = idea()
    assert second["task_key"] == "ACHIEVEMENTS-2"
    assert not ok(req(client, master, "get", "/tasks/" + second["task_id"]))["assignees"]
    assert ok(report(client, other)[0])["task_key"] == "WEBSUPPORT-2"


def test_support_requires_it_master_or_chair_and_retries_when_one_returns(client, superuser, make_user):
    import support
    from database import TaskQueueORM
    from support_models import SupportConfigORM

    deputy, other = make_user(), make_user()
    leadership = ok(req(client, superuser, "get", "/leadership"))
    ok(req(client, superuser, "put", "/leadership/deputies",
           {"expected_revision": leadership["revision"], "user_ids": [deputy.user_id]}))
    db.create_block(Block(name="Help", master="", master_user_id=other.user_id))
    block = ok(req(client, superuser, "get", "/blocks/Help"))
    command = {"expected_revision": 1, "block_id": block["block_id"]}
    db.update_user(superuser.user_id, banned=True)
    rejected = req(client, deputy, "put", "/support/settings", command)
    assert rejected.status_code == 422 and rejected.json()["detail"]["code"] == "support_owner_required"
    with db._session() as session:
        assert not session.query(SupportConfigORM).count()
        assert not session.query(TaskQueueORM).filter_by(key="WEBSUPPORT").count()

    db.update_user(superuser.user_id, banned=False)
    settings = ok(req(client, deputy, "put", "/support/settings", command))
    assert req(client, deputy, "get", "/task-queues/WEBSUPPORT").status_code == 403
    assert ok(req(client, other, "get", "/task-queues/WEBSUPPORT"))["owner"]["user_id"] == superuser.user_id
    db.update_user(superuser.user_id, banned=True)
    pending = ok(report(client)[0])
    assert pending["state"] == "pending" and not pending["task_id"]
    db.update_user(superuser.user_id, banned=False)
    support.retry_pending()
    support.retry_pending()
    with db._session() as session:
        assert session.get(FeedbackORM, pending["report_id"]).task_id
        assert session.get(TaskQueueORM, settings["queue_id"]).next_task_number == 2


def test_both_support_queues_follow_it_then_chair_independently_of_staff(client, work, superuser, make_user):
    import support
    from task_queues import task_readers

    staff, settings = setup_support(client, superuser, make_user)
    service = make_user()
    with db._session() as session:
        session.get(UserORM, service.user_id).is_service = True
        session.commit()
    ideas = "/task-queues/" + support.provision_ideas_queue(service.user_id)
    path = "/task-queues/" + settings["queue_id"]
    first, second = work["master"], work["member"]
    for queue_path in (path, ideas):
        assert ok(req(client, first, "get", queue_path))["owner"]["user_id"] == first.user_id
        assert req(client, superuser, "get", queue_path).status_code == 403
        assert ok(req(client, staff, "get", queue_path))["owner"]["user_id"] == first.user_id
    assert not ok(req(client, first, "get", "/support/context"))["can_manage_staff"]
    receipt = ok(report(client)[0])
    db.update_user(first.user_id, banned=True)
    for queue_path in (path, ideas):
        queue = ok(req(client, superuser, "get", queue_path))
        assert queue["owner"]["user_id"] == superuser.user_id and not queue["owner_unavailable"]
    with db._session() as session:
        task = session.get(TaskORM, receipt["task_id"])
        assert task_readers(session, task, [first.user_id, superuser.user_id, staff.user_id]) == {staff.user_id, superuser.user_id}
    task_path = "/tasks/" + receipt["task_id"]
    fallback_path = "/tasks/" + ok(report(client)[0])["task_id"]
    fallback = ok(req(client, superuser, "get", fallback_path))
    assert ok(req(client, superuser, "post", fallback_path + "/status",
                  {"status": "closed", "expected_revision": fallback["revision"]}))["status"] == "closed"
    db.set_block_leader("IT", second.user_id)
    for queue_path in (path, ideas):
        assert req(client, superuser, "get", queue_path).status_code == 403
        assert ok(req(client, second, "get", queue_path))["owner"]["user_id"] == second.user_id
    task = ok(req(client, second, "get", task_path))
    result = ok(req(client, second, "post", task_path + "/status",
                    {"status": "closed", "expected_revision": task["revision"]}))
    assert result["status"] == "closed"


def test_archived_it_hands_existing_inboxes_to_chair_without_creating_work_in_archive(client, work, group, make_user):
    import support
    from test_block_lifecycle import date, lifecycle, scheduled

    chair, master = group["chair"], work["master"]
    settings = ok(req(client, chair, "put", "/support/settings",
                      {"expected_revision": 1, "block_id": work["block"]["block_id"]}))
    service = make_user()
    with db._session() as session:
        session.get(UserORM, service.user_id).is_service = True
        session.commit()
    ideas = support.provision_ideas_queue(service.user_id)
    ticket = "/tasks/" + ok(report(client)[0])["task_id"]
    decision = scheduled(client, group, work["block"])
    assert lifecycle.process_due(date(decision["deletion_request"]["delete_after"]))["executed"] == 1
    for qid in (settings["queue_id"], ideas):
        assert ok(req(client, chair, "get", "/task-queues/" + qid))["owner"]["user_id"] == chair.user_id
    assert not ok(req(client, master, "get", "/support/context"))["can_manage_staff"]
    before = ok(req(client, chair, "get", ticket))
    assert ok(req(client, chair, "post", ticket + "/status",
                  {"status": "closed", "expected_revision": before["revision"]}))["status"] == "closed"
    pending = ok(report(client)[0])
    assert pending["state"] == "pending" and not pending["task_id"]
    idea = support.FeedbackIn(kind="feature", title="Идея", body="Предложение", idempotency_key=str(uuid.uuid4()))
    suggestion = support.create_feedback(work["member"].user_id, idea, "localhost", achievement_idea=True)
    assert suggestion["state"] == "pending"
    ok(req(client, chair, "put", "/support/settings",
           {"expected_revision": settings["revision"], "block_id": group["block"]["block_id"]}))
    with db._session() as session:
        assert session.get(FeedbackORM, pending["report_id"]).task_id
        assert not session.get(FeedbackORM, suggestion["report_id"]).task_id
