"""Event accounting contracts at the HTTP boundary."""
from datetime import timedelta

import pytest

from database import AssignmentORM, ContributionORM, SeasonORM, TaskTrackerORM, db
from test_block_kkr import assess, ok
from test_event_workspace import setup_event  # noqa: F401


def paths(w):
    return f"/api/events/{w['event']['event_id']}", f"/api/subevents/{w['child']['subevent_id']}"


def people(client, path, actor):
    result = ok(client.get(path + "/kkr", headers=actor.headers))
    rows = result["people"]
    assert [r["total_score"] for r in rows] == sorted((r["total_score"] for r in rows), reverse=True)
    by_user = {row["user"]["user_id"]: row for row in rows}
    assert len(by_user) == len(rows)
    return by_user


def test_access_and_current_team_including_zeroes(client, setup_event, superuser, make_user):
    w = setup_event
    parent, sub = paths(w)
    head, lead = w["head"], w["lead"]
    head_dep, lead_dep = make_user(), make_user()
    for path, deputy, actor in [(parent, head_dep, superuser), (sub, lead_dep, head)]:
        leader = ok(client.get(path, headers=actor.headers))["leaders"][0]
        ok(client.put(f"/api/role-assignments/{leader['role_assignment_id']}/deputies", headers=actor.headers,
                      json={"expected_revision": leader["revision"], "user_ids": [deputy.user_id]}))
    hr = w["curator"]
    card = ok(client.get(sub, headers=superuser.headers))
    assigned = ok(client.put(sub + "/hr", headers=superuser.headers,
                             json={"expected_revision": card["revision"], "user_id": hr.user_id}))
    chair_deputy = make_user()
    leadership = ok(client.get("/api/leadership", headers=superuser.headers))
    leadership = ok(client.put("/api/leadership/deputies", headers=superuser.headers, json={
        "user_ids": [chair_deputy.user_id], "expected_revision": leadership["revision"],
    }))
    parent_readers = (superuser, chair_deputy, head, head_dep)
    sub_readers = (*parent_readers, lead, lead_dep, hr)
    for actor in (*sub_readers, w["organizer"], w["outsider"]):
        for path, permitted in [(parent, actor in parent_readers), (sub, actor in sub_readers)]:
            card = ok(client.get(path, headers=actor.headers))
            assert ("view_event_kkr" in card["capabilities"]) == permitted
            assert client.get(path + "/kkr", headers=actor.headers).status_code == (200 if permitted else 403)
    ok(client.put("/api/leadership/deputies", headers=superuser.headers, json={
        "user_ids": [], "expected_revision": leadership["revision"],
    }))
    for path in (parent, sub):
        assert "view_event_kkr" not in ok(client.get(path, headers=chair_deputy.headers))["capabilities"]
        assert client.get(path + "/kkr", headers=chair_deputy.headers).status_code == 403
    rows = people(client, parent, head_dep)
    assert rows[head.user_id]["roles"] == ["event_leader"]
    assert rows[head_dep.user_id]["roles"] == ["event_deputy"]
    assert rows[lead.user_id]["roles"] == ["subevent_leader"]
    assert rows[lead_dep.user_id]["roles"] == ["subevent_deputy"]
    assert rows[w["organizer"].user_id]["roles"] == ["organizer"]
    assert rows[hr.user_id]["roles"] == ["subevent_hr"]
    assert all(row["total_score"] == row["task_count"] == 0 for row in rows.values())
    assert head.user_id not in people(client, sub, lead)
    ok(client.put(sub + "/hr", headers=superuser.headers,
                  json={"expected_revision": assigned["revision"], "user_id": None}))
    assert client.get(sub + "/kkr", headers=hr.headers).status_code == 403


def test_parent_rollup_scoped_scores_siblings_and_merit_visibility(client, setup_event, superuser):
    w = setup_event
    parent, sub = paths(w)
    head, lead, org, volunteer = w["head"], w["lead"], w["organizer"], w["outsider"]
    season_id, event_id = w["season"]["season_id"], w["event"]["event_id"]
    other = ok(client.post(parent + "/subevents", headers=head.headers,
                           json={"title": "Соседнее", "description": "Ещё одна команда"}))
    sibling = "/api/subevents/" + other["subevent_id"]
    ok(client.put(sibling + "/organizers", headers=head.headers,
                  json={"expected_revision": other["revision"], "user_ids": [org.user_id]}))
    assert client.get(sibling + "/kkr", headers=lead.headers).status_code == 403
    first = assess(client, w["task"], head, hours=2)["assignments"][0]["score"]
    deadline = (w["now"] + timedelta(days=4)).isoformat()
    from test_kkr_iteration import batch, payload
    scores = []
    other_tasks = []
    for kind, identifier, hours in [("event", event_id, 3), ("subevent", other["subevent_id"], 4)]:
        task = ok(client.post("/api/tasks", headers=head.headers, json={
            "season_id": season_id, "scope": {"kind": kind, "id": identifier}, "title": "Общая работа",
            "description": "Текст", "deadline_at": deadline, "criteria": {}, "assignees": [{"user_id": org.user_id}],
        }))
        scores.append(assess(client, task, head, hours=hours)["assignments"][0]["score"])
        other_tasks.append(task)

    for kind, target, recipient in [
        ("head_merit", {"event_id": event_id}, org),
        ("subevent_volunteer", {"scope": {"kind": "subevent", "id": w["child"]["subevent_id"]}}, volunteer),
    ]:
        ok(client.post("/api/merits", headers=head.headers, json={
            **target, "source_kind": kind, "season_id": season_id, "title": "Помощь", "description": "Работа",
            "assigned_at": w["now"].isoformat(), "deadline_at": deadline, "criteria": {}, "reason": "Участие",
            "recipients": [{"user_id": recipient.user_id, "hours": 1, "evaluation": 1,
                            "completed_at": (w["now"] + timedelta(hours=2)).isoformat()}],
        }))
    stats = ok(client.get(f"/api/seasons/{season_id}/statistics", headers=superuser.headers))["items"]
    children = [row for row in stats if row["source_kind"] in ("subevent", "head_merit")]
    assert len(children) == 3 and all(row["parent_id"] == event_id for row in children)
    all_rows = people(client, parent, head)
    row = all_rows[org.user_id]
    assert row["task_count"] == 3 and row["hours"] == 9
    assert row["task_score"] == pytest.approx(first + sum(scores))
    assert row["head_merit_score"] > 0
    assert row["total_score"] == pytest.approx(row["task_score"] + row["head_merit_score"])
    assert all_rows[volunteer.user_id]["volunteer_score"] > 0
    child = people(client, sub, head)
    assert all_rows[lead.user_id]["leadership_bonus_score"] == pytest.approx(first)
    assert child[lead.user_id]["leadership_bonus_score"] == pytest.approx(first)
    assert child[org.user_id]["total_score"] == first
    assert child[org.user_id]["head_merit_score"] is None
    assert child[volunteer.user_id]["total_score"] == all_rows[volunteer.user_id]["volunteer_score"]
    hr = w["curator"]
    ok(client.put(sub + "/hr", headers=superuser.headers,
                  json={"expected_revision": w["child"]["revision"], "user_id": hr.user_id}))
    assert people(client, sub, hr)[volunteer.user_id] == child[volunteer.user_id]
    assert client.get(sibling + "/kkr", headers=hr.headers).status_code == 403
    own_task, = ok(client.get(sub + "/kkr", headers=hr.headers))["tasks"]
    assert own_task["task_id"] == w["task"]["task_id"] and own_task["can_edit"]
    assert own_task["scope_kind"] == "subevent"
    assert own_task["description"] == "Private details"
    assert own_task["terms"]["deadline_at"] == w["task"]["deadline_at"]
    assert own_task["terms"]["criteria_factors"] == {}
    assert own_task["assignments"][0]["effective_completed_at"]
    for task in other_tasks:
        correction = payload(batch(client, task, head))
        correction["assignments"][0]["effective_completed_at"] = w["now"].isoformat()
        correction["reason"] = "Изменение вне своей команды"
        path = f"/api/tasks/{task['task_id']}/accounting-batch"
        assert client.put(path, headers=hr.headers, json=correction).status_code in (403, 404)
    limited = people(client, sub, lead)
    assert volunteer.user_id not in limited and limited[org.user_id]["volunteer_score"] is None
    assert limited[org.user_id]["total_score"] == first
    assert people(client, sibling, head)[org.user_id]["total_score"] == scores[1]

    # Even if the same person leads two events, neither roster nor credits cross over.
    other_event = ok(client.post("/api/events", headers=superuser.headers,
                                 json={"title": "Другое мероприятие", "season_id": season_id}))
    path = "/api/events/" + other_event["event_id"]
    assert client.get(path + "/kkr", headers=head.headers).status_code == 403
    ok(client.put(path + "/leaders", headers=superuser.headers,
                  json={"expected_revision": other_event["revision"], "user_ids": [head.user_id]}))
    other_rows = people(client, path, head)
    assert list(other_rows) == [head.user_id] and other_rows[head.user_id]["total_score"] == 0


@pytest.mark.parametrize("evaluation", [1, 0, -1])
def test_frozen_event_uses_approved_scores_hours_and_current_task_acl(client, setup_event, superuser, evaluation):
    w = setup_event
    parent, sub = paths(w)
    head, org = w["head"], w["organizer"]
    task, sid = w["task"], w["season"]["season_id"]
    aid = task["assignments"][0]["assignment_id"]
    score = assess(client, task, head, hours=2, evaluation=evaluation)["assignments"][0]["score"]
    coefficients = ok(client.get(f"/api/seasons/{sid}/coefficients", headers=superuser.headers))
    row = next(item for item in coefficients["items"] if item["source_kind"] == "subevent")
    ok(client.put(f"/api/seasons/{sid}/coefficients", headers=superuser.headers,
                  json=dict(source_kind="subevent", source_id=row["source_id"], value=2, expected_revision=row["revision"])))
    private = ok(client.post("/api/task-queues", headers=superuser.headers, json={
        "name": "Закрытая очередь", "key": "KKRPRIVATE", "scope": {"kind": "subevent", "id": row["source_id"]},
        "is_private": True,
    }))
    before = {path: people(client, path, head)[org.user_id] for path in (parent, sub)}
    assert all(row["task_score"] == pytest.approx(score * 2) for row in before.values())
    lead_id = w["lead"].user_id
    expected_bonus = max(0, score * 2)
    assert people(client, sub, head)[lead_id]["leadership_bonus_score"] == pytest.approx(expected_bonus)
    for kind, identifier in (("event", w["event"]["event_id"]), ("subevent", w["child"]["subevent_id"])):
        author = head if kind == "event" else w["lead"]
        report = ok(client.post("/api/reports", headers=author.headers, json={
            "owner_kind": kind, "owner_id": identifier, "kind": "final", "title": "Итог",
            "content": "Мероприятие состоялось", "file_ids": [],
        }))
        ok(client.post(f"/api/reports/{report['report_id']}/publish", headers=author.headers,
                       json={"expected_revision": report["revision"]}))
    with db._session() as session:
        revision = session.get(SeasonORM, sid).revision
    begun = ok(client.post(f"/api/seasons/{sid}/begin-summary", headers=superuser.headers, json={"expected_revision": revision}))
    ok(client.post(f"/api/seasons/{sid}/close", headers=superuser.headers, json={"expected_revision": begun["revision"]}))
    with db._session() as session:
        session.get(AssignmentORM, aid).hours = 99
        session.query(ContributionORM).filter_by(assignment_id=aid).one().score = 999
        session.commit()
    for path in (parent, sub):
        assert "view_event_kkr" in ok(client.get(path, headers=head.headers))["capabilities"]
        assert people(client, path, head)[org.user_id] == before[path]
        assert people(client, path, head)[lead_id]["leadership_bonus_score"] == pytest.approx(expected_bonus)
    assert "tasks" not in ok(client.get(parent + "/kkr", headers=head.headers))
    frozen_task, = ok(client.get(sub + "/kkr", headers=head.headers))["tasks"]
    assert not frozen_task["can_edit"] and frozen_task["assignments"][0]["hours"] == 2
    with db._session() as session:
        meta = session.query(TaskTrackerORM).filter_by(task_id=task["task_id"]).one()
        meta.queue_id, meta.queue_number = private["queue_id"], 1
        session.commit()
    for path in (parent, sub):
        hidden = people(client, path, head)[org.user_id]
        assert hidden["total_score"] == hidden["task_count"] == 0

    assert not ok(client.get(sub + "/kkr", headers=head.headers))["tasks"]
    from database import SubeventORM
    from season_summaries import refresh
    with db._session() as session:
        session.get(SubeventORM, w["child"]["subevent_id"]).organizer_user_ids_json = "[]"
        session.query(ContributionORM).filter_by(assignment_id=aid).one().score = 4
        refresh(session, sid, superuser.user_id, "Correct task score")
        session.commit()
    assert people(client, sub, head)[lead_id]["leadership_bonus_score"] == pytest.approx(8)


def test_each_lead_and_deputy_gets_their_own_bonus_per_subevent(client, setup_event, superuser, make_user):
    w = setup_event
    parent, sub = paths(w)
    head, lead, org = w["head"], w["lead"], w["organizer"]
    lead2, deputy, deputy2, negative, zero = [make_user() for _ in range(5)]
    sid = w["season"]["season_id"]
    child = ok(client.put(sub + "/leaders", headers=head.headers, json={
        "expected_revision": w["child"]["revision"], "user_ids": [lead.user_id, lead2.user_id]}))
    child = ok(client.put(sub + "/organizers", headers=head.headers, json={
        "expected_revision": child["revision"], "user_ids": [org.user_id, deputy.user_id, negative.user_id, zero.user_id]}))
    # The first deputy helps both leads but earns a single half-share here.
    for leader, assistants in zip(child["leaders"], [[deputy], [deputy, deputy2]], strict=True):
        ok(client.put(f"/api/role-assignments/{leader['role_assignment_id']}/deputies", headers=head.headers,
                      json={"expected_revision": leader["revision"], "user_ids": [a.user_id for a in assistants]}))

    def task_score(person, hours, evaluation=1):
        task = ok(client.post("/api/tasks", headers=head.headers, json={
            "season_id": sid, "scope": {"kind": "subevent", "id": child["subevent_id"]},
            "title": "Подготовка", "description": "Работа", "criteria": {},
            "deadline_at": (w["now"] + timedelta(days=4)).isoformat(), "assignees": [{"user_id": person.user_id}],
        }))
        return assess(client, task, head, hours=hours, evaluation=evaluation)["assignments"][0]["score"]

    first = assess(client, w["task"], head)["assignments"][0]["score"]
    personal = task_score(deputy, 4)
    other = task_score(org, 1)
    assert task_score(negative, 1) + task_score(negative, 6, -1) < 0
    mean = (first + other + personal) / 2
    assert mean > 0
    for path in (parent, sub):
        rows = people(client, path, head)
        for actor in (lead, lead2):
            assert rows[actor.user_id]["leadership_bonus_score"] == pytest.approx(mean)
            assert rows[actor.user_id]["total_score"] == pytest.approx(mean)
        for actor in (deputy, deputy2):
            assert rows[actor.user_id]["leadership_bonus_score"] == pytest.approx(mean / 2)
        assert rows[deputy.user_id]["total_score"] == pytest.approx(personal + mean / 2)
        assert rows[deputy2.user_id]["total_score"] == pytest.approx(mean / 2)
        assert rows[zero.user_id]["total_score"] == 0
    assert people(client, parent, head)[head.user_id]["total_score"] == 0
    draft = ok(client.get(f"/api/seasons/{sid}/summary", headers=superuser.headers))
    totals = {r["user"]["user_id"]: r["total_score"] for r in draft["rows"]}
    assert totals[lead.user_id] == pytest.approx(mean)
    assert totals[deputy.user_id] == pytest.approx(personal + mean / 2)
    analytics = f"/api/seasons/{sid}/analytics"
    result = ok(client.get(analytics, headers=superuser.headers))
    assert result["totals"]["kkr"] == pytest.approx(sum(totals.values()))
    for actor in (lead, lead2, deputy, deputy2):
        filtered = ok(client.get(analytics, headers=superuser.headers,
                                 params={"participant_id": f"participant-{actor.user_id}"}))
        assert filtered["totals"]["kkr"] == pytest.approx(totals[actor.user_id])
        assert filtered["unallocated"]["kkr"] == pytest.approx(mean if actor in (lead, lead2) else mean / 2)
