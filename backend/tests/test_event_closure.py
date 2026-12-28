"""Closing a team stops new work. Closing its season freezes the status."""
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Barrier

from database import AuditLogORM, EventORM, SubeventORM, TaskQueueORM, db
from errors import Conflict
from event_workspace_models import EventWorkspaceMetaORM
from test_event_workspace import setup_event  # noqa: F401
from test_v13_reports import _advance, _call, _publish, series  # noqa: F401


def _status(client, chair, path, command):
    event = _call(client, "GET", chair, path)
    return _call(client, "POST", chair, f"{path}/{command}", expected_revision=event["revision"])


def test_subevent_series_unique_within_parent_including_copy(client, superuser, series):
    x = series
    eid = x["event"]["event_id"]
    path = f"/events/{eid}/subevents"

    def counts():
        with db._session() as session:
            return tuple(session.query(model).count() for model in (EventORM, SubeventORM, TaskQueueORM))

    before = counts()
    result = _call(client, "POST", x["head"], path, 409, title="Концерт", report_series_id=x["sub_series"])
    assert result["detail"]["code"] == "subevent_series_used"
    assert counts() == before
    # The next event already uses the same series. A new series here is fine too.
    copied = _call(client, "GET", superuser, f"/events/{x['copy']['event_id']}/subevents")["items"]
    assert [sub["report_series_id"] for sub in copied] == [x["sub_series"]]
    new = _call(client, "POST", x["head"], path, title="Концерт")
    assert new["report_series_id"] != x["sub_series"]
    with db._session() as session:
        # A legacy collision should never be copied into a new event.
        session.get(SubeventORM, new["subevent_id"]).report_series_id = x["sub_series"]
        session.commit()
    before = counts()
    result = _call(client, "POST", superuser, f"/events/{eid}/copy", 409, season_id=x["next"], title="Копия")
    assert result["detail"]["code"] == "subevent_series_used"
    assert counts() == before


def test_concurrent_requests_can_continue_a_subevent_series_only_once(client, superuser, series):
    event = _call(client, "POST", superuser, "/events", title="Новый фестиваль",
                  season_id=series["next"], report_series_id=series["ev_series"])
    path = f"/events/{event['event_id']}/subevents"
    ready = Barrier(2)

    def create(title):
        ready.wait(timeout=10)
        return client.post("/api" + path, headers=superuser.headers,
                           json={"title": title, "report_series_id": series["sub_series"]})

    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(create, ("Лекции", "Вторая попытка")))
    success, conflict = sorted(responses, key=lambda response: response.status_code)
    assert (success.status_code, conflict.status_code) == (200, 409)
    assert conflict.json()["detail"]["code"] == "subevent_series_used"
    children = _call(client, "GET", superuser, path)["items"]
    assert [child["subevent_id"] for child in children] == [success.json()["subevent_id"]]


def test_closed_structure_and_roster_require_reopening(client, superuser, setup_event, make_hr, make_user):
    w = setup_event
    parent = "/events/" + w["event"]["event_id"]
    child = "/subevents/" + w["child"]["subevent_id"]
    hr, _ = make_hr(block_name="HR")
    deputy = make_user()
    leadership = _call(client, "GET", superuser, "/leadership")
    _call(client, "PUT", superuser, "/leadership/deputies", expected_revision=leadership["revision"],
          user_ids=[deputy.user_id])
    assert "assign_subevent_hr" in _call(client, "GET", hr, child)["capabilities"]
    # Neither pending work nor missing final reports prevents explicit closure.
    closed = _status(client, deputy, parent, "close")
    assert "edit_event" not in closed["capabilities"] and "create_subevent" not in closed["capabilities"]
    for who in (superuser, deputy, w["head"]):
        _call(client, "POST", who, parent + "/subevents", 403, title="Ещё команда")
    head = _call(client, "GET", w["head"], parent)
    assert not {"edit_event", "create_task", "create_subevent", "manage_organizers"} & set(head["capabilities"])
    assert "edit_meeting" not in head["capabilities"]
    assert {"create_report", "view_tasks"} <= set(head["capabilities"])
    _call(client, "PATCH", w["head"], parent, 403, expected_revision=head["revision"], title="Нет")
    _call(client, "PATCH", deputy, parent, 403, expected_revision=head["revision"], title="Уточнение")
    for who in (w["head"], w["lead"], hr):
        sub = _call(client, "GET", who, child)
        assert sub["event_closed"]
        assert not {"edit_subevent", "manage_leaders", "manage_deputies", "manage_organizers",
                    "create_task", "assign_subevent_hr"} & set(sub["capabilities"])
        assert "manage_deputies" not in sub["leaders"][0]["capabilities"]
        _call(client, "PATCH", who, child, 403, expected_revision=sub["revision"], announcement="Нет")
    rev = sub["revision"]
    leader = sub["leaders"][0]
    dep_path = f"/role-assignments/{leader['role_assignment_id']}/deputies"
    _call(client, "PUT", w["head"], dep_path, 403, expected_revision=leader["revision"], user_ids=[])
    _call(client, "PUT", hr, child + "/hr", 403, expected_revision=rev, user_id=w["curator"].user_id)
    for action in ("leaders", "organizers"):
        _call(client, "PUT", w["head"], f"{child}/{action}", 403, expected_revision=rev, user_ids=[])
    _call(client, "PUT", deputy, child + "/hr", 403, expected_revision=rev, user_id=w["curator"].user_id)
    _call(client, "PUT", deputy, dep_path, 403, expected_revision=leader["revision"], user_ids=[])
    _status(client, superuser, parent, "reopen")
    sub = _call(client, "PUT", deputy, child + "/hr", expected_revision=rev, user_id=w["curator"].user_id)
    assert "manage_deputies" in sub["leaders"][0]["capabilities"]
    sub = _call(client, "PATCH", superuser, child, expected_revision=sub["revision"], announcement="Да")
    assert sub["announcement"]["body"] == "Да"
    _call(client, "PUT", deputy, dep_path, expected_revision=leader["revision"], user_ids=[w["outsider"].user_id])
    sub = _call(client, "GET", deputy, child)
    _call(client, "PUT", deputy, child + "/organizers", expected_revision=sub["revision"], user_ids=[])
    reopened = _call(client, "GET", w["head"], child)
    assert not reopened["event_closed"] and "manage_organizers" in reopened["capabilities"]
    assert "assign_subevent_hr" in _call(client, "GET", hr, child)["capabilities"]
    _call(client, "POST", w["head"], parent + "/subevents", title="Ещё команда")


def test_closed_event_allows_reports_and_awards_but_freezes_meetings_and_team_kkr(client, superuser, setup_event):
    w = setup_event
    eid, sid = w["event"]["event_id"], w["child"]["subevent_id"]
    _status(client, superuser, "/events/" + eid, "close")
    for owner, identifier, actor in (("event", eid, w["head"]), ("subevent", sid, w["lead"])):
        _call(client, "PUT", actor, f"/{owner}s/{identifier}/meeting", 403, title="Итоги",
              starts_at=(w["now"] + timedelta(days=4)).isoformat(), join_url="https://telemost.yandex.ru/1")
        assert _publish(client, actor, owner, identifier, "Итоги", "final")["state"] == "published"
    award = _call(client, "POST", w["head"], "/achievements", title="Вклад", scope_kind="event", scope_id=eid)
    _call(client, "POST", w["head"], f"/achievements/{award['achievement_id']}/grant",
          expected_revision=award["revision"], user_id=w["organizer"].user_id)
    path = f"/assignments/{w['task']['assignments'][0]['assignment_id']}/assessment-inputs"
    inputs = _call(client, "GET", w["lead"], path)
    _call(client, "PATCH", w["lead"], path, 403, expected_revision=inputs["revision"], hours=3, reason="Итоги")
    assert _call(client, "GET", w["lead"], path) == inputs


def test_closed_event_must_reopen_before_transfer(client, superuser, series):
    eid = series["event"]["event_id"]
    path = "/events/" + eid
    closed = _status(client, superuser, path, "close")
    preview = f"/season-corrections/event/{eid}/preview"
    _call(client, "GET", superuser, preview, 403)
    data = dict(object_kind="event", object_id=eid, target_season_id=series["next"], reason="Перенос")
    _call(client, "POST", superuser, "/season-corrections", 403, **data, expected_revision=closed["revision"])
    assert _call(client, "GET", superuser, path) == closed
    reopened = _status(client, superuser, path, "reopen")
    _call(client, "GET", superuser, preview)
    _call(client, "POST", superuser, "/season-corrections", **data, expected_revision=reopened["revision"])
    assert _call(client, "GET", superuser, path)["season_id"] == series["next"]


def test_failed_snapshot_rolls_back_event_closure(client, superuser, series, monkeypatch):
    path = "/events/" + series["event"]["event_id"]
    season_path = "/seasons/" + series["past"]
    _advance(client, superuser, series["past"], "begin-summary")
    season = _call(client, "GET", superuser, season_path)
    event = _call(client, "GET", superuser, path)

    def fail_snapshot(session, *args, **kwargs):
        assert session.get(EventWorkspaceMetaORM, ("event", event["event_id"])).is_closed
        raise Conflict("Snapshot failed", "snapshot_failed")

    monkeypatch.setattr("season_summaries.store_snapshot", fail_snapshot)
    result = _call(client, "POST", superuser, season_path + "/close", 409, expected_revision=season["revision"])
    assert result["detail"]["code"] == "snapshot_failed"
    assert _call(client, "GET", superuser, path) == event
    assert _call(client, "GET", superuser, season_path) == season


def test_season_closes_only_remaining_events_once_and_only_after_readiness(client, superuser, series):
    x = series
    first = "/events/" + x["event"]["event_id"]
    manual = _status(client, superuser, first, "close")
    event = _call(client, "POST", superuser, "/events", title="Открытое", season_id=x["past"])
    eid = event["event_id"]
    path = "/events/" + eid
    before = _call(client, "PUT", superuser, path + "/leaders", user_ids=[x["head"].user_id],
                   expected_revision=event["revision"])
    with db._session() as session:
        # Old events may have no workspace metadata.
        session.query(EventWorkspaceMetaORM).filter_by(owner_kind="event", owner_id=eid).delete()
        session.commit()
    _advance(client, superuser, x["past"], "begin-summary")
    season = _call(client, "GET", superuser, "/seasons/" + x["past"])
    close = "/seasons/" + x["past"] + "/close"
    refusal = _call(client, "POST", superuser, close, 409, expected_revision=season["revision"])
    assert refusal["detail"]["code"] == "season_not_ready"
    assert not _call(client, "GET", superuser, path)["is_closed"]
    _publish(client, x["head"], "event", eid, "Итоги", "final")
    _call(client, "POST", superuser, close, expected_revision=season["revision"])
    after = _call(client, "GET", superuser, path)
    assert after["is_closed"] and after["closed_at"] and after["revision"] == before["revision"] + 1
    saved = _call(client, "GET", superuser, first)
    assert (saved["closed_at"], saved["revision"]) == (manual["closed_at"], manual["revision"])
    assert not _call(client, "GET", superuser, "/events/" + x["copy"]["event_id"])["is_closed"]
    with db._session() as session:
        assert session.get(EventWorkspaceMetaORM, ("event", eid)).closed_by_user_id == superuser.user_id
        rows = session.query(AuditLogORM).filter_by(target_kind="event", target_id=eid,
                                                   reason="Закрытие мероприятия вместе с сезоном").all()
        assert len(rows) == 1 and rows[0].changed_by_user_id == superuser.user_id
