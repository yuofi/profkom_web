"""Closing an event freezes both levels without closing any of their tasks."""
import pytest
import service_account
from test_event_workspace import setup_event, ok  # noqa: F401
from test_service_account import configured, service  # noqa: F401
from test_kkr_iteration import batch, payload
from test_hr_tracker_edit import hr_roles  # noqa: F401
from test_queue_binding import queue, team
from test_v13_tracker import close_by_author


def close(client, w, chair):
    path = "/api/events/" + w["event"]["event_id"]
    revision = ok(client.get(path, headers=chair.headers))["revision"]
    return ok(client.post(path + "/close", headers=chair.headers, json={"expected_revision": revision}))


def test_freeze_hierarchy_and_reopen(client, setup_event, superuser, configured):
    w = setup_event
    service_account.sync()
    _, root = service(client)
    head, lead = w["head"].headers, w["lead"].headers
    chair = superuser.headers
    event = "/api/events/" + w["event"]["event_id"]
    sub = "/api/subevents/" + w["child"]["subevent_id"]
    task = "/api/tasks/" + w["task"]["task_id"]
    comment = ok(client.post(task + "/comments", headers=head, json={"content": "До закрытия"}))
    closed = close(client, w, superuser)
    assert "reopen_event" in closed["capabilities"]
    assert not set(closed["capabilities"]) & {"edit_event", "create_task", "manage_leaders", "create_subevent",
                                            "create_head_merit", "manage_chat", "edit_meeting"}
    card = ok(client.get(sub, headers=chair))
    assert "view_event_kkr" in card["capabilities"]
    assert not set(card["capabilities"]) & {"create_task", "edit_subevent", "manage_leaders",
                                           "manage_organizers", "assign_subevent_hr", "edit_meeting"}
    assert client.post(event + "/subevents", headers=head, json={"title": "Другое"}).status_code == 403
    assert client.put(event + "/leaders", headers=chair, json={
        "user_ids": [], "expected_revision": closed["revision"]}).status_code == 403
    assert client.put(sub + "/organizers", headers=head, json={
        "user_ids": [], "expected_revision": card["revision"]}).status_code == 403
    assert client.put(sub + "/hr", headers=chair, json={
        "user_id": w["curator"].user_id, "expected_revision": card["revision"]}).status_code == 403
    for actor in (chair, lead, head, w["organizer"].headers):
        ticket = ok(client.get(task, headers=actor))
        assert not ticket["allowed_statuses"]
        assert not set(ticket["capabilities"]) - {"toggle_task_favorite", "view_assessment_inputs", "event_read_only"}
        assert client.post(task + "/status", headers=actor, json={
            "status": "closed", "expected_revision": ticket["revision"]}).status_code == 403
        assert client.patch(task, headers=actor, json={
            "title": "Правка", "expected_revision": ticket["revision"]}).status_code == 403
        assert client.post(task + "/comments", headers=actor, json={"content": "Правка"}).status_code == 403
    assert client.delete("/api/comments/" + comment["comment_id"], headers=head).status_code == 403
    for kind, key in [("event", "event_id"), ("subevent", "subevent_id")]:
        data = dict(season_id=w["season"]["season_id"], title="Задача", description="Описание",
                    scope=dict(kind=kind, id=w["event" if kind == "event" else "child"][key]),
                    criteria={}, assignees=[])
        assert client.post("/api/tasks", headers=chair, json=data).status_code == 403
        ok(client.post("/api/tasks", headers=root, json=data))
    assert "edit_event" in ok(client.get(event, headers=root))["capabilities"]
    assert "manage_organizers" in ok(client.get(sub, headers=root))["capabilities"]
    ok(client.post(task + "/comments", headers=root, json={"content": "Проверка"}))
    now = ok(client.get(task, headers=head))
    assert now["status"] == w["task"]["status"]
    assert client.post(event + "/reopen", headers=head, json={"expected_revision": closed["revision"]}).status_code == 403
    ok(client.post(event + "/reopen", headers=chair, json={"expected_revision": closed["revision"]}))
    ok(client.post(task + "/comments", headers=head, json={"content": "После открытия"}))
    close_by_author(client, w["task"]["task_id"], w["head"])


def test_deputy_can_reopen_but_cannot_change_meetings_until_then(client, setup_event, superuser, make_user):
    w, deputy = setup_event, make_user()
    leadership = ok(client.get("/api/leadership", headers=superuser.headers))
    ok(client.put("/api/leadership/deputies", headers=superuser.headers, json={
        "expected_revision": leadership["revision"], "user_ids": [deputy.user_id]}))
    event = "/api/events/" + w["event"]["event_id"]
    child = "/api/subevents/" + w["child"]["subevent_id"]
    meeting = dict(title="Созвон", starts_at=w["child"]["starts_at"], join_url="https://example.com/call")
    ok(client.put(child + "/meeting", headers=w["lead"].headers, json=meeting))
    closed = close(client, w, superuser)
    for actor in (superuser, deputy, w["head"], w["lead"]):
        existing = ok(client.get(child + "/meeting", headers=actor.headers))
        assert existing["title"] == meeting["title"]
        assert client.put(child + "/meeting", headers=actor.headers, json=meeting).status_code == 403
    assert client.put(event + "/meeting", headers=deputy.headers, json=meeting).status_code == 403
    ok(client.post(event + "/reopen", headers=deputy.headers, json={"expected_revision": closed["revision"]}))
    ok(client.put(event + "/meeting", headers=deputy.headers, json=meeting))


def test_closed_queue_cannot_receive_tasks_from_tracker(client, setup_event, superuser):
    w, headers = setup_event, superuser.headers
    sid = w["season"]["season_id"]
    target = queue(client, superuser, {"kind": "subevent", "id": w["child"]["subevent_id"]}, "LOCKED")
    qid = target["queue_id"]
    _, other = team(client, superuser, sid)
    close(client, w, superuser)
    info = ok(client.get("/api/task-queues/" + qid, headers=headers))
    assert "create_task" not in info["capabilities"] and info["task_creation"] is None
    data = dict(season_id=sid, title="Проверка", description="", criteria={}, assignees=[])
    assert client.post("/api/tasks", headers=headers, json=dict(data, queue_id=qid)).status_code == 403
    source = dict(kind="subevent", id=other["subevent_id"])
    ticket = ok(client.post("/api/tasks", headers=headers, json=dict(data, scope=source)))
    path = "/api/tasks/" + ticket["task_id"]
    targets = ok(client.get(path + "/move-targets", headers=headers))
    assert qid not in {row["queue_id"] for row in targets}
    assert client.post(path + "/move", headers=headers, json={
        "queue_id": qid, "expected_revision": ticket["revision"]}).status_code == 403
    assert ok(client.get(path, headers=headers))["scope"]["id"] == source["id"]


def test_kkr_read_only_except_service(client, setup_event, superuser, configured):
    w = setup_event
    service_account.sync()
    _, root = service(client)
    ok(client.put("/api/subevents/" + w["child"]["subevent_id"] + "/hr", headers=superuser.headers,
                  json=dict(expected_revision=w["child"]["revision"], user_id=w["curator"].user_id)))
    path = "/api/tasks/" + w["task"]["task_id"] + "/accounting-batch"
    close_by_author(client, w["task"]["task_id"], w["head"])
    command = payload(batch(client, w["task"], superuser))
    close(client, w, superuser)
    for actor in (w["head"], w["lead"], w["curator"], superuser):
        assert not batch(client, w["task"], actor)["capabilities"]
        assert client.put(path, headers=actor.headers, json=command).status_code == 403
    ok(client.put(path, headers=root, json=command))


@pytest.mark.parametrize("kind", ["event", "subevent"])
def test_hr_master_can_close_and_assess_only(client, setup_event, superuser, hr_roles, kind):
    w, hr, deputy = setup_event, hr_roles["master"], hr_roles["deputy"]
    ticket = w["task"]
    if kind == "event":
        ticket = ok(client.post("/api/tasks", headers=w["head"].headers, json=dict(
            season_id=w["season"]["season_id"], title="Подготовка", description="",
            scope=dict(kind="event", id=w["event"]["event_id"]), criteria={},
            assignees=[dict(user_id=w["organizer"].user_id, hours=1)])))
    close(client, w, superuser)
    path = "/api/tasks/" + ticket["task_id"]
    card = ok(client.get(path, headers=hr.headers))
    assert card["allowed_statuses"] == ["closed"]
    assert "change_task_status" in card["capabilities"]
    cmd = dict(expected_revision=card["revision"], status="closed")
    assert client.post(path + "/status", headers=deputy.headers, json=cmd).status_code == 403
    for fields in (dict(status="cancelled"), dict(status="in_progress"), dict(message="Комментарий"),
                   dict(text="Результат")):
        assert client.post(path + "/status", headers=hr.headers, json={**cmd, **fields}).status_code == 403
    assert client.patch(path, headers=hr.headers, json=dict(
        title="Правка", expected_revision=card["revision"])).status_code == 403
    closed = ok(client.post(path + "/status", headers=hr.headers, json=cmd))
    assert closed["status"] == "closed" and not closed["allowed_statuses"]
    assert "edit_assessment_inputs" in closed["capabilities"]
    assert client.post(path + "/status", headers=hr.headers, json=dict(
        status="open", expected_revision=closed["revision"])).status_code == 403
    initial = batch(client, ticket, hr)
    assert {"edit_assessment_inputs", "edit_assessment_dates", "edit_assessment_completion"} <= set(initial["capabilities"])
    assert client.put(path + "/accounting-batch", headers=deputy.headers, json=payload(initial)).status_code == 403
    ok(client.put(path + "/accounting-batch", headers=hr.headers, json=payload(initial)))
    update = payload(batch(client, ticket, hr))
    update["assignments"][0]["hours"] = 3
    ok(client.put(path + "/accounting-batch", headers=hr.headers, json=update))
    assert batch(client, ticket, hr)["assignments"][0]["hours"] == 3


@pytest.mark.parametrize("kind,key,role", [("event", "event_id", "head"), ("subevent", "subevent_id", "lead")])
def test_edit_regular_and_create_final_with_files(client, setup_event, superuser, mock_s3, kind, key, role):
    w = setup_event
    headers = w[role].headers
    params = dict(owner_kind=kind, owner_id=w["event" if kind == "event" else "child"][key],
                  title="Итоги", content="Текст", kind="regular")
    regular = ok(client.post("/api/reports", headers=headers, json=params))
    regular = ok(client.post("/api/reports/" + regular["report_id"] + "/publish", headers=headers,
                             json={"expected_revision": regular["revision"]}))
    close(client, w, superuser)
    assert client.post("/api/reports", headers=headers, json=params).status_code == 403
    path = "/api/reports/" + regular["report_id"]
    assert "edit_report" in ok(client.get(path, headers=headers))["capabilities"]
    content = b"%PDF-1.4\nSynthetic"
    def upload(report):
        return client.post("/api/files/upload-intents", headers=headers, json=dict(
            owner_kind="report", owner_id=report["report_id"], purpose="report",
            name="report.pdf", mime_type="application/pdf", size_bytes=len(content)))
    assert client.patch(path, headers=w["organizer"].headers, json=dict(
        title="Правка", expected_revision=regular["revision"])).status_code in (403, 404)
    assert client.post("/api/reports", headers=w["organizer"].headers,
                       json=dict(params, kind="final")).status_code == 403
    final = ok(client.post("/api/reports", headers=headers, json=dict(params, kind="final")))
    for report in (regular, final):
        fid = ok(upload(report))["file_id"]
        mock_s3["objects"]["private/" + fid] = (content, "application/pdf")
        ok(client.post(f"/api/files/{fid}/complete", headers=headers, json={}))
        path = "/api/reports/" + report["report_id"]
        edited = ok(client.patch(path, headers=headers, json=dict(
            expected_revision=report["revision"], title="Дополнение", file_ids=[fid])))
        published = ok(client.post(path + "/publish", headers=headers, json={"expected_revision": edited["revision"]}))
        assert published["state"] == "published" and published["files"][0]["file_id"] == fid
        assert published["title"] == "Дополнение"
