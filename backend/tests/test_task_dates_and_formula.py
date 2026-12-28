from datetime import datetime, timedelta, timezone
from math import sqrt
from zoneinfo import ZoneInfo

import pytest

from database import ContributionORM, SeasonORM, calculate_kkr_score, db
from settings import settings
from test_event_head_descendant_access import hierarchy, payload, require
from test_kkr_iteration import batch, payload as batch_payload
from test_v13_tracker import close_by_author


def test_kkr_uses_inclusive_moscow_calendar_days():
    assert calculate_kkr_score("2026-11-27T21:10:00Z", "2026-11-28T19:00:00Z", {}, 2, 1,
                               "2026-11-28T23:59:00+03:00") == pytest.approx(4)
    two_days = calculate_kkr_score("2026-11-27T20:59:00Z", "2026-11-28T00:01:00+03:00", {}, 2, 1,
                                   "2026-11-28T00:02:00+03:00")
    assert two_days == pytest.approx(2 * (1 + 1 / 2 ** 0.5))


def test_late_zero_depends_on_the_season_and_moscow_days():
    from database import kkr_day, kkr_lateness
    deadline = "2026-11-14T20:59:00Z"
    completed = "2026-11-16T21:00:00Z"
    for limit, factor in ((3, 0), (6, 0.5)):
        rules = {"late_days": limit}
        assert kkr_lateness(kkr_day(deadline), completed, rules) == (3, factor)
        assert calculate_kkr_score(deadline, deadline, {}, 1, 1, completed, rules=rules) == 2 * factor


@pytest.mark.parametrize("late", [False, True])
def test_closure_uses_last_completed_even_before_deadline(client, hierarchy, monkeypatch, late):
    h = hierarchy
    actor, organizer = h["responsible_a"], h["organizer_a"]
    task = require(client.post("/api/tasks", headers=actor.headers,
                               json=payload(h, h["subs"][0], organizer)))
    deadline = datetime.fromisoformat(task["deadline_at"])
    completed = deadline + timedelta(days=1 if late else -1)
    path = f"/api/tasks/{task['task_id']}/status"
    for status, user, stamp in (
        ("completed", organizer, completed - timedelta(hours=2)),
        ("in_progress", organizer, completed - timedelta(hours=1)),
        ("completed", organizer, completed),
        ("closed", actor, completed + timedelta(days=2)),
    ):
        monkeypatch.setattr("tracker.now", lambda stamp=stamp: stamp.isoformat())
        task = require(client.post(path, headers=user.headers, json={
            "status": status, "expected_revision": task["revision"],
        }))
    inputs = batch(client, task, actor)
    assert datetime.fromisoformat(inputs["completion_at"]) == completed
    saved = require(client.put(path.replace("/status", "/accounting-batch"), headers=actor.headers,
                               json=batch_payload(inputs)))
    assert saved["assignments"][0]["effective_completed_at"] == inputs["completion_at"]


def test_all_day_dates_round_trip_and_switch_back(client, hierarchy, superuser):
    w = hierarchy
    actor = w["responsible_a"]
    base = payload(w, w["subs"][0], w["organizer_a"])
    day = (datetime.now(ZoneInfo("Europe/Moscow")) + timedelta(days=1)).date()
    date = f"{day}T12:00:00+03:00"
    task = require(client.post("/api/tasks", headers=actor.headers, json={
        **base, "starts_at": date, "deadline_at": date, "starts_all_day": True, "deadline_all_day": True,
    }))
    assert task["starts_all_day"] and task["deadline_all_day"]
    assert datetime.fromisoformat(task["starts_at"]) == datetime.fromisoformat(f"{day}T00:00:00+03:00")
    assert datetime.fromisoformat(task["deadline_at"]) == datetime.fromisoformat(f"{day}T23:59:59+03:00")
    calendar = require(client.get("/api/calendar", headers=actor.headers, params={
        "kind": "task_deadline", "mine": False, "from": str(day), "to": str(day + timedelta(days=1)),
    }))
    event = next(item for item in calendar["items"] if item["target"]["id"] == task["task_id"])
    assert event["all_day"] and datetime.fromisoformat(event["starts_at"]) == datetime.fromisoformat(task["starts_at"])
    path = f"/api/tasks/{task['task_id']}"
    updated = require(client.patch(path, headers=actor.headers, json={"expected_revision": task["revision"], "starts_at": date}))
    assert not updated["starts_all_day"] and updated["deadline_all_day"]
    inputs = require(client.get(path + "/assessment-inputs", headers=superuser.headers))
    require(client.patch(path + "/assessment-inputs", headers=superuser.headers, json={
        "expected_revision": inputs["revision"], "deadline_at": f"{day}T17:00:00+03:00", "deadline_all_day": False,
        "reason": "Указали точное время",
    }))
    task = require(client.get(path, headers=actor.headers))
    assert not task["deadline_all_day"]
    assert datetime.fromisoformat(task["deadline_at"]) == datetime.fromisoformat(f"{day}T17:00:00+03:00")


def test_common_start_correction_uses_both_revisions_and_audits_reason(client, hierarchy, superuser):
    actor = hierarchy["responsible_a"]
    organizer = hierarchy["organizer_a"]
    day = (datetime.now(ZoneInfo("Europe/Moscow")) + timedelta(days=1)).date()
    deadline_day = day + timedelta(days=1)
    initial_start = f"{deadline_day}T11:00:00+03:00"
    edited_start = f"{day}T12:00:00+03:00"
    task = require(client.post("/api/tasks", headers=actor.headers, json={
        **payload(hierarchy, hierarchy["subs"][0], organizer),
        "starts_at": initial_start,
        "deadline_at": f"{deadline_day}T18:00:00+03:00",
    }))
    url = f"/api/tasks/{task['task_id']}"
    accounting_url = url + "/accounting-batch"
    close_by_author(client, task["task_id"], actor)
    assessment = batch_payload(batch(client, task, actor))
    preview = require(client.post(accounting_url + "/preview", headers=actor.headers, json=assessment))
    initial_score = 4
    assert preview["assignments"][0]["score"] == pytest.approx(initial_score)
    saved_assessment = require(client.put(accounting_url, headers=actor.headers, json=assessment))
    assert saved_assessment["assignments"][0]["score"] == pytest.approx(initial_score)
    summary_url = f"/api/seasons/{task['season_id']}/summary"
    initial_summary_version = require(client.get(summary_url, headers=superuser.headers))["version"]
    inputs = require(client.get(url + "/assessment-inputs", headers=superuser.headers))
    window = {"date_from": f"{day}T00:00:00+03:00", "date_to": f"{day}T06:00:00+03:00",
              "sort": "starts", "q": task["task_key"]}
    assert not require(client.get("/api/tasks", params=window, headers=organizer.headers))["items"]
    command = {
        "expected_revision": inputs["revision"],
        "expected_public_revision": inputs["public_revision"],
        "starts_at": edited_start,
        "reason": "Уточнили общее начало работ",
    }

    def correct(user, **values):
        return client.patch(url + "/assessment-inputs", headers=user.headers, json={**command, **values})

    assert correct(actor).status_code == 403
    assert correct(superuser, reason=" ").status_code == 422
    late = correct(superuser, starts_at=f"{deadline_day}T19:00:00+03:00")
    assert (late.status_code, late.json()["detail"]["code"]) == (422, "task_start_after_deadline")
    assert correct(superuser, expected_public_revision=inputs["public_revision"] - 1).status_code == 409
    assert require(client.get(url + "/assessment-inputs", headers=superuser.headers)) == inputs

    edited = require(correct(superuser, starts_all_day=True))
    new_start = f"{day}T00:00:00+03:00"
    assert datetime.fromisoformat(edited["starts_at"]) == datetime.fromisoformat(new_start)
    assert edited["starts_all_day"] is True
    assert edited["assigned_at"] == inputs["assigned_at"]
    assert edited["deadline_at"] == inputs["deadline_at"]
    assert edited["revision"] == inputs["revision"] + 1
    visible = require(client.get(url, headers=organizer.headers))
    assert datetime.fromisoformat(visible["starts_at"]) == datetime.fromisoformat(new_start)
    assert visible["revision"] == edited["public_revision"] == inputs["public_revision"] + 1
    in_range = require(client.get("/api/tasks", params=window, headers=organizer.headers))["items"]
    assert [item["task_id"] for item in in_range] == [task["task_id"]]
    saved_batch = batch(client, task, actor)
    changed_score = 2 * (1 + 1 / sqrt(2))
    assert saved_batch["assignments"][0]["score"] == pytest.approx(changed_score)
    preview = require(client.post(accounting_url + "/preview", headers=actor.headers, json=batch_payload(saved_batch)))
    assert preview["assignments"][0]["score"] == pytest.approx(changed_score)
    assert require(client.get(summary_url, headers=superuser.headers))["version"] > initial_summary_version

    query = {"target_kind": "task", "target_id": task["task_id"]}
    history = require(client.get("/api/history", params=query, headers=superuser.headers))
    correction = next(entry for entry in history["items"] if entry["reason"] == command["reason"])
    changed = next(item for item in correction["changes"] if item["field"] == "starts_at")
    assert datetime.fromisoformat(changed["before"]) == datetime.fromisoformat(initial_start)
    assert datetime.fromisoformat(changed["after"]) == datetime.fromisoformat(new_start)
    reader_history = require(client.get("/api/history", params=query, headers=organizer.headers))
    assert all(entry["reason"] != command["reason"] for entry in reader_history["items"])

    cleared = require(correct(superuser, starts_at=None, expected_revision=edited["revision"],
                              expected_public_revision=edited["public_revision"]))
    assert cleared["starts_at"] is None and not cleared["starts_all_day"]
    created_day = datetime.fromisoformat(task["created_at"]).astimezone(ZoneInfo("Europe/Moscow")).date()
    available_days = (deadline_day - created_day).days + 1
    assert batch(client, task, actor)["assignments"][0]["score"] == pytest.approx(2 * (1 + 1 / sqrt(available_days)))


@pytest.mark.parametrize("season_closed", [False, True])
def test_ordinary_author_corrects_only_their_own_planned_start(client, hierarchy, superuser, season_closed):
    author = hierarchy["organizer_a"]
    lead = hierarchy["responsible_a"]
    outsider = hierarchy["outsider"]
    day = (datetime.now(ZoneInfo("Europe/Moscow")) + timedelta(days=1)).date()
    edited_day = day + timedelta(days=1)
    initial = f"{day}T11:00:00+03:00"
    deadline = f"{edited_day}T18:00:00+03:00"
    task = require(client.post("/api/tasks", headers=author.headers, json={
        **payload(hierarchy, hierarchy["subs"][0], author),
        "assignees": [{"user_id": author.user_id}], "starts_at": initial, "deadline_at": deadline,
    }))
    path = f"/api/tasks/{task['task_id']}"
    close_by_author(client, task["task_id"], author)
    inputs = batch_payload(batch(client, task, lead))
    saved = require(client.put(path + "/accounting-batch", headers=lead.headers, json=inputs))
    initial_score = 2 * (1 + 1 / sqrt(2))
    assert saved["assignments"][0]["score"] == pytest.approx(initial_score)
    if season_closed:
        with db._session() as session:
            session.get(SeasonORM, task["season_id"]).state = "closed"
            session.commit()
    author_view = require(client.get(path, headers=author.headers))
    lead_view = require(client.get(path, headers=lead.headers))
    assert "edit_own_task_start" in author_view["capabilities"]
    assert "edit_own_task_start" not in lead_view["capabilities"]
    assert client.get(path + "/assessment-inputs", headers=author.headers).status_code == 403
    inputs = require(client.get(path + "/assessment-inputs", headers=superuser.headers))
    command = {"expected_revision": author_view["revision"], "starts_at": f"{edited_day}T12:00:00+03:00",
               "starts_all_day": False, "reason": "Исправление времени начала автором"}

    def correct(actor, **values):
        return client.patch(path + "/start-date", headers=actor.headers, json={**command, **values})

    assert correct(lead).status_code == 403
    assert correct(outsider).status_code == 404
    assert correct(author, deadline_at=deadline).status_code == 422
    assert correct(author, reason=" ").status_code == 422
    assert correct(author, starts_at=None, starts_all_day=True).status_code == 422
    assert correct(author, starts_at=f"{edited_day}T19:00:00+03:00").status_code == 422
    assert correct(author, expected_revision=author_view["revision"] + 1).status_code == 409
    assert require(client.get(path + "/assessment-inputs", headers=superuser.headers)) == inputs

    updated = require(correct(author))
    assert updated["revision"] == author_view["revision"] + 1
    assert datetime.fromisoformat(updated["starts_at"]) == datetime.fromisoformat(command["starts_at"])
    assert updated["deadline_at"] == task["deadline_at"]
    assert not {"criteria", "assigned_at", "assessment_revision"} & set(updated)
    updated_inputs = require(client.get(path + "/assessment-inputs", headers=superuser.headers))
    assert updated_inputs["revision"] == inputs["revision"] + 1
    assert updated_inputs["assigned_at"] == inputs["assigned_at"]
    assert updated_inputs["criteria"] == inputs["criteria"]
    expected_score = initial_score if season_closed else 4
    assert batch(client, task, superuser)["assignments"][0]["score"] == pytest.approx(expected_score)
    assert correct(author).status_code == 409
    history = require(client.get("/api/history", params={"target_kind": "task", "target_id": task["task_id"]},
                                 headers=superuser.headers))
    assert any(event["reason"] == command["reason"] for event in history["items"])
    activity = require(client.get(path + "/history", headers=author.headers))
    assert any(change["field"] == "starts_at" and change["after"] == updated["starts_at"]
               for event in activity["items"] for change in event["changes"])
    cleared = require(correct(author, starts_at=None, expected_revision=updated["revision"]))
    assert cleared["starts_at"] is None and not cleared["starts_all_day"]


def test_past_task_uses_explicit_issue_and_completion_dates(client, hierarchy, monkeypatch):
    w = hierarchy
    actor = w["responsible_a"]
    now = datetime.now(timezone.utc)
    assigned = (now - timedelta(days=4)).isoformat()
    deadline = (now - timedelta(days=2)).isoformat()
    completed = (now - timedelta(days=3)).isoformat()
    command = {**payload(w, w["subs"][0], w["organizer_a"]), "starts_at": assigned, "deadline_at": deadline}
    assert client.post("/api/tasks", headers=actor.headers, json=command).json()["detail"]["code"] == "deadline_out_of_range"
    command["historical_entry"] = True
    monkeypatch.setattr(settings, "TASK_BACKDATING_UNTIL", now - timedelta(seconds=1))
    assert client.post("/api/tasks", headers=actor.headers, json=command).status_code == 403
    monkeypatch.setattr(settings, "TASK_BACKDATING_UNTIL", now + timedelta(days=2))
    organizer = w["organizer_a"]
    missing = client.post("/api/tasks", headers=actor.headers, json={**command, "starts_at": None})
    assert missing.status_code == 422 and missing.json()["detail"]["code"] == "invalid_historical_dates"
    assert client.post("/api/tasks", headers=organizer.headers, json={**command, "assignees": []}).status_code == 403
    task = require(client.post("/api/tasks", headers=actor.headers, json=command))
    assert datetime.fromisoformat(task["created_at"]) > datetime.fromisoformat(deadline)
    close_by_author(client, task["task_id"], actor)
    stored = batch(client, task, actor)
    assert stored["historical_entry"] and stored["assigned_at"] == assigned
    data = batch_payload(stored)
    path = f"/api/tasks/{task['task_id']}/accounting-batch"
    assert client.put(path, headers=actor.headers, json=data).status_code == 422
    assert require(client.post(path + '/preview', headers=actor.headers, json=data))['assignments'][0]['score'] is None
    data['assignments'][0]['effective_completed_at'] = 'invalid date'
    assert require(client.post(path + '/preview', headers=actor.headers, json=data))['assignments'][0]['score'] is None
    data["assignments"][0]["effective_completed_at"] = completed
    previewed = require(client.post(path + '/preview', headers=actor.headers, json=data))['assignments'][0]['score']
    result = require(client.put(path, headers=actor.headers, json=data))
    assert result["assignments"][0]["effective_completed_at"] == completed
    expected_score = 2 * (1 + 1 / sqrt(3))
    assert result['assignments'][0]['score'] == previewed == pytest.approx(expected_score)
    with db._session() as session:
        score = session.query(ContributionORM).filter_by(assignment_id=data["assignments"][0]["assignment_id"]).one().score
        assert score == pytest.approx(expected_score)


def test_season_formula_preview_publish_and_freeze(client, hierarchy, make_hr):
    w = hierarchy
    hr, _ = make_hr(block_name="HR")
    sid = w["season"]["season_id"]
    day = (datetime.now(ZoneInfo("Europe/Moscow")) + timedelta(days=1)).date()
    deadline_day = day + timedelta(days=2)
    task = require(client.post("/api/tasks", headers=w["responsible_a"].headers, json={
        **payload(w, w["subs"][0], w["organizer_a"]),
        "starts_at": f"{day}T10:00:00+03:00", "deadline_at": f"{deadline_day}T18:00:00+03:00",
    }))
    close_by_author(client, task["task_id"], w["responsible_a"])
    inputs = batch_payload(batch(client, task, hr))
    inputs["criteria"]["creative"] = True
    assignment_id = inputs["assignments"][0]["assignment_id"]
    accounting_path = f"/api/tasks/{task['task_id']}/accounting-batch"
    require(client.put(accounting_path, headers=hr.headers, json=inputs))

    def entry():
        with db._session() as session:
            row = session.query(ContributionORM).filter_by(assignment_id=assignment_id).one()
            return row.score, row.calculation_version

    before = entry()
    assert before[0] == pytest.approx(2 * 1.3 * (1 + 1 / sqrt(3)))
    path = f"/api/seasons/{sid}/kkr-formula"
    formula = require(client.get(path, headers=hr.headers))
    assert formula["can_edit"] and formula["revision"] == 1
    rules = formula["rules"]
    rules["criteria_factors"]["creative"] *= 2
    draft = {"rules": rules, "expected_revision": 1}
    assert client.post(path + "/preview", headers=w["responsible_a"].headers, json=draft).status_code == 403
    impact = require(client.post(path + "/preview", headers=hr.headers, json=draft))
    assert impact["changed"] == 1
    assert impact["before"] == pytest.approx(before[0])
    assert impact["after"] == pytest.approx(before[0] * 2)
    assert entry() == before
    change = {**draft, "expected_summary_version": impact["summary_version"], "reason": "Обновили вес критерия"}
    saved = require(client.put(path, headers=hr.headers, json=change))
    assert saved["revision"] == 2 and saved["rules"] == rules
    assert entry() == (pytest.approx(impact["after"]), "kkr_v1_season_2")
    assert client.put(path, headers=hr.headers, json=change).status_code == 409
    require(client.put(accounting_path, headers=hr.headers, json=batch_payload(batch(client, task, hr))))
    assert entry() == (pytest.approx(impact["after"]), "kkr_v1_season_2")
    with db._session() as session:
        session.get(SeasonORM, sid).state = "closed"
        session.commit()
    assert not require(client.get(path, headers=hr.headers))["can_edit"]
    assert client.put(path, headers=hr.headers, json={**change, "expected_revision": 2}).status_code == 409


def test_assessor_moves_both_dates_in_batch_only(client, hierarchy, superuser):
    actor = hierarchy['responsible_a']
    member = hierarchy['organizer_a']
    task = require(client.post('/api/tasks', headers=actor.headers, json=payload(hierarchy, hierarchy['subs'][0], member)))
    close_by_author(client, task['task_id'], actor)
    url = f"/api/tasks/{task['task_id']}/accounting-batch"
    original = batch(client, task, actor)
    assert 'edit_assessment_inputs' in original['capabilities']
    assert 'edit_assessment_dates' not in original['capabilities']
    dates = dict(starts_at='2020-01-01T10:00:00+03:00', deadline_at='2020-01-03T11:00:00+03:00',
                 starts_all_day=True, deadline_all_day=True)
    draft = dict(batch_payload(original), dates=dates)
    preview = require(client.post(url + '/preview', headers=actor.headers, json=draft))
    assert client.put(url, headers=actor.headers, json=draft).status_code == 422
    command = dict(draft, reason='Работали до создания тикета')
    assert client.put(url, headers=member.headers, json=command).status_code == 403
    for deadline in ('2020-01-01T09:59:59+03:00', '2019-12-30T10:00:00+03:00'):
        invalid = dict(command, dates=dict(starts_at=dates['starts_at'], deadline_at=deadline))
        for response in (client.post(url + '/preview', headers=actor.headers, json=invalid),
                         client.put(url, headers=actor.headers, json=invalid)):
            assert response.status_code == 422 and response.json()['detail']['code'] == 'task_start_after_deadline'
    assert batch(client, task, actor) == original
    saved = require(client.put(url, headers=actor.headers, json=command))
    assert saved['starts_all_day'] and saved['deadline_all_day']
    assert saved['completion_min'] == saved['starts_at']
    assert saved['assigned_at'] == original['assigned_at'] and saved['created_at'] == original['created_at']
    assert saved['public_revision'] == original['public_revision'] + 1
    assert saved['revision'] == original['revision'] + 1
    assert saved['assignments'][0]['score'] == pytest.approx(preview['assignments'][0]['score'])
    assert client.put(url, headers=actor.headers, json=command).status_code == 409
    history = require(client.get('/api/history', params={'target_kind': 'task', 'target_id': task['task_id']},
                                 headers=superuser.headers))
    assert any(event['reason'] == command['reason'] for event in history['items'])
    # Both bounds may move past closure and the end of the season in one command.
    future = dict(batch_payload(saved), reason='Даты исправлены', dates=dict(
        starts_at='2036-07-01T12:00:00Z', deadline_at='2036-07-04T12:00:00Z'))
    result = require(client.put(url, headers=actor.headers, json=future))
    assert result['starts_at'].startswith('2036-07-01')
    assert result['deadline_at'].startswith('2036-07-04')
    assert result['assignments'][0]['score'] == pytest.approx(3)
    equal = dict(batch_payload(result), reason='Задачу выдали и выполнили сразу',
                 dates=dict(deadline_at=result['starts_at']))
    expected = require(client.post(url + '/preview', headers=actor.headers, json=equal))
    final = require(client.put(url, headers=actor.headers, json=equal))
    assert final['deadline_at'] == final['starts_at']
    assert expected['assignments'][0]['score'] == final['assignments'][0]['score'] == pytest.approx(4)
