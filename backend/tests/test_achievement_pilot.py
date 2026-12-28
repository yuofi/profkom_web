"""Run with ACHIEVEMENT_PILOT=1. The ordinary suite checks the off switch."""
import uuid
import pytest
import service_account
from database import db, AssignmentORM, ACHIEVEMENT_PILOT
from domain_models import MaterialORM
from registration import now
from test_block_kkr import assess, ok
from test_v13_tracker import work  # noqa: F401
from test_service_account import configured  # noqa: F401

url = "/api/profile/me/collection"
pilot = pytest.mark.skipif(not ACHIEVEMENT_PILOT, reason="opt-in test site")


def act(c, actor, kind="visit", value="UTC"):
    return c.post(url, headers=actor.headers, json=dict(kind=kind, value=value))


@pytest.mark.skipif(ACHIEVEMENT_PILOT, reason="test site enabled")
def test_disabled(client, make_user):
    assert act(client, make_user()).status_code == 404


@pilot
def test_clock_and_finds(client, make_user):
    from achievement_pilot import night, SITES
    assert night("2026-01-03T23:00:00Z", "Europe/Moscow")
    assert not night("2026-01-04T03:00:00Z", "Europe/Moscow")
    assert not night(now(), "../invalid")
    user, visitor = make_user(), make_user()
    assert client.post(url, json=dict(kind="tour")).status_code in (401, 403)
    assert act(client, user, "find", "/bad").status_code == 422
    assert act(client, user, "show", "hunter").status_code == 422
    first = ok(act(client, user, "find", SITES[0]))["earned"]
    assert list(first) == ["duck"]
    assert ok(act(client, user, "find", SITES[0]))["earned"] == first
    for site in SITES[1:]:
        data = ok(act(client, user, "find", site))
    assert "hunter" in data["earned"]
    assert ok(act(client, user, "pin", "duck"))["visible"][0] == "duck"
    ok(act(client, user, "hide", "duck"))
    public = ok(client.get(f"/api/profiles/{user.user_id}/collection", headers=visitor.headers))
    assert set(public) == {"earned", "visible"} and public["visible"] == ["hunter"]
    assert "duck" not in public["earned"]
    assert "duck" in ok(act(client, user, "show", "duck"))["visible"]


@pilot
def test_former_collection_survives_cleanup_without_hidden_badges_or_progress(client, make_user, superuser):
    from account_cleanup import purge
    from achievement_pilot import SITES
    from database import AchievementPilotORM
    from domain_models import FormerContactORM
    from test_retention_release_criteria import archive

    person, reader = make_user(), make_user()
    uid = person.user_id
    view = f"/api/profiles/{uid}/collection"
    ok(act(client, person, "tour"))
    for site in SITES:
        ok(act(client, person, "find", site))
    ok(act(client, person, "hide", "duck"))
    ok(act(client, person, "pin", "start"))
    public = ok(client.get(view, headers=reader.headers))
    assert set(public) == {"earned", "visible"}
    assert public["visible"] == ["start", "hunter"]
    assert set(public["earned"]) == {"start", "hunter"}
    archive(client, superuser, person)

    def check():
        assert client.get(view).status_code == 401
        assert act(client, person, "show", "duck").status_code in (401, 403)
        assert ok(client.get(view, headers=reader.headers)) == public
        assert ok(client.get(view, headers=superuser.headers)) == public

    check()
    end = "2023-01-01T00:00:00+00:00"
    assert purge(end, False)["purged_count"] == 1
    assert purge(end, False)["purged_count"] == 0
    check()
    with db._session() as s:
        data = s.get(AchievementPilotORM, uid).data
        assert set(data) == {"earned", "order", "hidden"}
        assert data["hidden"] == ["duck"]
        s.query(FormerContactORM).filter_by(source_user_id=uid).delete()
        s.commit()
    assert client.get(view, headers=reader.headers).status_code == 404


@pilot
def test_reorder_only_own_visible_awards(client, make_user, monkeypatch):
    from achievement_pilot import SITES

    # A visit between 02:00 and 06:00 UTC would grant an additional badge.
    monkeypatch.setattr("achievement_pilot.now", lambda: "2026-01-03T06:00:00Z")
    user, visitor = make_user(), make_user()
    view = f"/api/profiles/{user.user_id}/collection"
    ok(act(client, user, "tour"))
    for site in SITES:
        before = ok(act(client, user, "find", site))
    payload = dict(kind="reorder", order=["duck", "start", "hunter"])
    assert client.post(url, json=payload).status_code in (401, 403)
    assert client.post(url, headers=visitor.headers, json=payload).status_code == 422
    result = ok(client.post(url, headers=user.headers, json=payload))
    assert result["earned"] == before["earned"]
    assert result["visible"] == payload["order"]
    assert ok(act(client, user))["visible"] == payload["order"]
    assert ok(client.get(view, headers=visitor.headers))["visible"] == payload["order"]
    ok(act(client, user, "hide", "start"))
    for invalid in [[], ["duck"], ["duck", "duck"], ["duck", "machine"],
                    ["duck", "start"], ["hunter", "duck", "start"]]:
        assert client.post(url, headers=user.headers,
                           json=dict(kind="reorder", order=invalid)).status_code == 422
    assert ok(client.get(view, headers=visitor.headers))["visible"] == ["duck", "hunter"]
    updated = ok(client.post(url, headers=user.headers,
                             json=dict(kind="reorder", order=["hunter", "duck"])))
    assert updated["visible"] == ["hunter", "duck"]
    assert ok(act(client, user, "show", "start"))["visible"] == ["start", "hunter", "duck"]


@pilot
@pytest.mark.parametrize("hour, nighttime", [("02", True), ("06", False)])
def test_reorder_does_not_grant_new_awards_before_visit(
    client, make_user, monkeypatch, hour, nighttime
):
    from database import UserORM

    stamp = f"2026-01-03T{hour}:00:00Z"
    monkeypatch.setattr("achievement_pilot.now", lambda: stamp)
    user = make_user()
    ok(act(client, user, "tour"))
    before = ok(act(client, user, "find", "/"))
    assert before["visible"] == ["duck", "start"]

    # Linking the bot makes a goal eligible between opening the shelf and saving.
    with db._session() as session:
        session.get(UserORM, user.user_id).bot_link_state = "ok"
        session.commit()
    order = ["start", "duck"]
    result = ok(client.post(url, headers=user.headers, json={"kind": "reorder", "order": order}))
    assert result["earned"] == before["earned"]
    assert result["visible"] == order

    visited = ok(act(client, user))
    expected = {**before["earned"], "online": stamp}
    if nighttime:
        expected["night"] = stamp
    assert visited["earned"] == expected
    assert visited["visible"][:2] == order
    assert set(visited["visible"]) == set(expected)


@pilot
def test_guides(client, make_user, work):
    u = make_user()
    assert act(client, u, "read", "unknown").status_code == 404
    assert "start" in ok(act(client, u, "tour"))["earned"]
    with db._session() as s:
        site = "dd268682-8837-4b24-a072-d053cab7fadb"
        tracker = "6d7192f2-74cb-4967-9e35-3938e8a0b15c"
        kkr = "897ffde7-b9cc-486f-bc99-042401ecaf97"
        for mid in [site, tracker, kkr, "other"]:
            s.add(MaterialORM(material_id=mid, kind="guide", title="Гайд по ККР", created_at=now(),
                              owner_block_id=work["block"]["block_id"], catalog_section="general",
                              audience="block" if mid == kkr else "everyone", published_body="Текст"))
        s.commit()
    assert act(client, u, "read", "other").status_code == 404
    assert act(client, u, "read", kkr).status_code == 404
    u = work["member"]
    assert ok(act(client, u, "read", site))["scores"]["excellent"] == 1
    assert "kkr" in ok(act(client, u, "read", kkr))["earned"]
    assert "excellent" in ok(act(client, u, "read", tracker))["earned"]


@pilot
def test_work(client, work):
    assert "first" not in ok(act(client, work["member"]))["earned"]
    assess(client, work["task"], work["master"])
    assert "first" in ok(act(client, work["member"]))["earned"]
    assert {"master", "delegate"} <= set(ok(act(client, work["master"]))["earned"])


@pilot
def test_pending_idea_enforces_its_own_limits_and_keeps_revision_on_rejection(client, make_user):
    author = make_user()
    data = dict(title="И" * 100, body="А" * 2000, token=str(uuid.uuid4()))
    receipt = ok(client.post(url + "/ideas", headers=author.headers, json=data))
    assert receipt["state"] == "pending"
    path = "/api/feedback/" + receipt["report_id"]
    update = dict(expected_revision=receipt["revision"], title="Т" * 100, body="Б" * 2000)
    for key in ("title", "body"):
        too_long = {**update, key: update[key] + "!"}
        assert client.patch(path, headers=author.headers, json=too_long).status_code == 422
    result = ok(client.patch(path, headers=author.headers, json=update))
    assert result["revision"] == receipt["revision"] + 1
    stored, = ok(client.get("/api/feedback/mine", headers=author.headers))["items"]
    assert stored["title"] == update["title"] and stored["body"] == update["body"]


@pilot
def test_idea(client, work, superuser, configured, monkeypatch):
    import support
    from test_service_account import service_id

    service_account.sync()
    master, staff, author = work["master"], work["member"], work["outside"]
    config = ok(client.put("/api/support/settings", headers=superuser.headers,
                           json=dict(block_id=work["block"]["block_id"], expected_revision=1)))
    ok(client.put("/api/support/staff", headers=master.headers,
                  json=dict(expected_revision=config["revision"], user_ids=[staff.user_id])))
    monkeypatch.setattr(support.settings, "SUPPORT_DEFAULT_ASSIGNEE_USER_ID", master.user_id)
    monkeypatch.setattr(support.settings, "ACHIEVEMENT_IDEAS_ASSIGNEE_USER_ID", staff.user_id)
    support.provision_ideas_queue(service_id())
    data = dict(title="Звезда", body="Предложение", token=str(uuid.uuid4()))
    receipt = ok(client.post(url + "/ideas", headers=author.headers, json=data))
    assert receipt["task_key"] == "ACHIEVEMENTS-1" and receipt["kind"] == "achievement"
    assert ok(client.post(url + "/ideas", headers=author.headers, json=data)) == receipt
    with db._session() as s:
        assert s.query(AssignmentORM).filter_by(task_id=receipt["task_id"]).one().assignee_user_id == staff.user_id

    # A user-entered prefix cannot divert an ordinary support request, even with the same body.
    payload = dict(title="[Ачивка] Звезда", body=data["body"], kind="feature", idempotency_key=data["token"])
    assert client.post("/api/feedback", headers=author.headers, json=payload).status_code == 409
    payload["idempotency_key"] = str(uuid.uuid4())
    ordinary = ok(client.post("/api/feedback", headers=author.headers, json=payload))
    assert ordinary["task_key"] == "WEBSUPPORT-1"
    with db._session() as s:
        assert s.query(AssignmentORM).filter_by(task_id=ordinary["task_id"]).one().assignee_user_id == master.user_id
    reports = ok(client.get("/api/support/reports", headers=staff.headers))
    assert [row["task_key"] for row in reports["items"]] == ["WEBSUPPORT-1"]
    mine = ok(client.get("/api/feedback/mine", headers=author.headers))
    assert {row["task_key"] for row in mine["items"]} == {"WEBSUPPORT-1", "ACHIEVEMENTS-1"}


@pilot
def test_distinct_seasons(client, make_user):
    from database import SeasonORM
    from domain_models import ParticipationORM
    u = make_user()
    with db._session() as s:
        s.query(ParticipationORM).filter_by(user_id=u.user_id).delete()
        s.add(ParticipationORM(interval_id="a", user_id=u.user_id, participant_id="a",
                               started_at="2000-01-02T00:00:00Z", ended_at="2020-01-01T00:00:00Z"))
        for i in range(10):
            s.add(SeasonORM(season_id=str(i), sequence_number=i+1, title=str(i), state="closed" if i < 9 else "planned",
                            starts_at=f"{2000+i}-01-01T00:00:00Z", ends_at=f"{2000+i}-07-01T00:00:00Z"))
        s.commit()
    data = ok(act(client, u))
    assert "veteran" in data["earned"] and "pension" not in data["earned"]
    with db._session() as s:
        s.query(SeasonORM).update({"state":"closed"})
        for i in (10, 11):
            s.add(SeasonORM(season_id=str(i), sequence_number=i+1, title=str(i), state="closed",
                            starts_at=f"{2000+i}-01-01T00:00:00Z", ends_at=f"{2000+i}-07-01T00:00:00Z"))
        s.commit()
    assert "pension" in ok(act(client, u))["earned"]


@pilot
def test_count_only_closed_bugs(client, work, superuser):
    from database import TaskTrackerORM
    u = work["outside"]
    ok(client.put("/api/support/settings", headers=superuser.headers,
                  json=dict(block_id=work["block"]["block_id"], expected_revision=1)))
    data = dict(kind="bug", title="Тест", body="Ошибка", idempotency_key=str(uuid.uuid4()))
    receipt = ok(client.post("/api/feedback", headers=u.headers, json=data))
    assert "bug" not in ok(act(client, u))["earned"]
    path = "/api/tasks/" + receipt["task_id"]
    task = ok(client.get(path, headers=u.headers))
    ok(client.post(path + "/status", headers=u.headers,
                   json=dict(status="cancelled", expected_revision=task["revision"])))
    assert "bug" not in ok(act(client, u))["earned"]
    task = ok(client.get(path, headers=u.headers))
    task = ok(client.post(path + "/status", headers=u.headers,
                          json=dict(status="open", expected_revision=task["revision"])))
    ok(client.post(path + "/status", headers=u.headers,
                   json=dict(status="closed", expected_revision=task["revision"])))
    assert "bug" in ok(act(client, u))["earned"]
    assert "sanitary" not in ok(act(client, u))["earned"]
    for _ in range(9):
        data["idempotency_key"] = str(uuid.uuid4())
        receipt = ok(client.post("/api/feedback", headers=u.headers, json=data))
        with db._session() as s:
            s.query(TaskTrackerORM).filter_by(task_id=receipt["task_id"]).one().status = "closed"
            s.commit()
    assert "sanitary" in ok(act(client, u))["earned"]
