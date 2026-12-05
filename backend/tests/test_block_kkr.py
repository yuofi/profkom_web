"""A block summary uses the exact scope and today's task-read ACL."""

import json

import pytest

from database import AssignmentORM, ContributionORM, SeasonORM, TaskTrackerORM, UserORM, db
from domain_models import MembershipORM, SeasonCoefficientORM, SummaryVersionORM
from models import Block
from test_block_hr_access import volunteer
from test_kkr_iteration import batch, payload
from test_v13_tracker import close_by_author, work  # noqa:F401


def ok(response):
    assert response.status_code == 200, response.text
    return response.json()


def block_summary(client, work, actor, block_id=None):
    return client.get(f"/api/blocks/{block_id or work['block']['block_id']}/kkr", headers=actor.headers,
                      params={"season_id": work["season"]["season_id"]})


def assess(client, task, actor, *, evaluation=1):
    close_by_author(client, task["task_id"], actor)
    command = payload(batch(client, task, actor))
    command["assignments"][0]["evaluation"] = evaluation
    return ok(client.put(f"/api/tasks/{task['task_id']}/accounting-batch", headers=actor.headers, json=command))


def test_block_kkr_reads_filled_rows_only_and_keeps_scope_and_queue_privacy(client, work, superuser, make_user):
    actor, task, member = work["master"], work["task"], work["member"]
    block_id = work["block"]["block_id"]
    deputy = make_user()
    card = ok(client.get(f"/api/blocks/{block_id}", headers=actor.headers))
    lead = card["master"]
    ok(client.put(f"/api/role-assignments/{lead['role_assignment_id']}/deputies", headers=superuser.headers,
                  json={"user_ids": [deputy.user_id], "expected_revision": lead["revision"]}))
    assert "view_block_kkr" in card["capabilities"]
    assert "view_block_kkr" in ok(client.get(f"/api/blocks/{block_id}", headers=deputy.headers))["capabilities"]
    assert "view_block_kkr" not in ok(client.get(f"/api/blocks/{block_id}", headers=member.headers))["capabilities"]
    assert block_summary(client, work, member).status_code == 403
    assert block_summary(client, work, superuser).status_code == 403
    assert ok(block_summary(client, work, actor))["tasks"] == []

    saved = assess(client, task, actor, evaluation=0)["assignments"][0]
    assert saved["score"] == 0
    pending = ok(client.post("/api/tasks", headers=actor.headers, json={**work["payload"], "title": "Без ККР"}))
    close_by_author(client, pending["task_id"], actor)
    hidden = ok(client.post("/api/tasks", headers=actor.headers, json={**work["payload"], "title": "Скрытая работа"}))
    assert assess(client, hidden, actor)["assignments"][0]["score"] > 0
    private_queue = ok(client.post("/api/task-queues", headers=superuser.headers, json={
        "name": "Приватная очередь", "key": "BLOCKKKRPRIVATE", "scope": work["payload"]["scope"], "is_private": True,
    }))
    with db._session() as session:
        placement = session.query(TaskTrackerORM).filter_by(task_id=hidden["task_id"]).one()
        placement.queue_id = private_queue["queue_id"]
        placement.queue_number = 1
        session.query(MembershipORM).filter_by(block_id=block_id, user_id=member.user_id).one().category = "member"
        session.commit()
    assert client.get(f"/api/tasks/{hidden['task_id']}", headers=actor.headers).status_code == 404

    volunteer_body = volunteer(work, work["outside"])
    merit = ok(client.post("/api/merits", headers=superuser.headers, json=volunteer_body))
    with db._session() as session:
        score = session.query(ContributionORM).filter_by(merit_id=merit["merit_id"]).one().score
    db.create_block(Block(name="Другой блок ККР", master="", arr_of_human=[member.user_id]))
    other = next(row for row in ok(client.get("/api/blocks", headers=superuser.headers)) if row["name"] == "Другой блок ККР")
    elsewhere = ok(client.post("/api/tasks", headers=superuser.headers, json={
        **work["payload"], "title": "Начисление другого блока", "scope": {"kind": "block", "id": other["block_id"]},
    }))
    assess(client, elsewhere, superuser)
    assert block_summary(client, work, actor, other["block_id"]).status_code == 403
    result = ok(block_summary(client, work, actor))
    assert result == ok(block_summary(client, work, deputy))
    assert result["block_id"] == block_id and result["season_id"] == work["season"]["season_id"]
    assert [row["task_id"] for row in result["tasks"]] == [task["task_id"]]
    assert result["tasks"][0]["task_key"] == task["task_key"]
    assert result["tasks"][0]["assignments"] == [dict(assignee=task["assignments"][0]["assignee"], hours=2, evaluation=0, score=0)]
    people = {row["user"]["user_id"]: row for row in result["people"]}
    assert set(people) == {member.user_id, work["outside"].user_id}
    assert people[member.user_id]["task_count"] == 1
    assert people[member.user_id]["hours"] == 2
    assert people[member.user_id]["category"] == "activist"
    assert people[member.user_id]["total_score"] == 0
    assert people[work["outside"].user_id]["volunteer_score"] == score


def test_block_kkr_closed_season_uses_frozen_scores_and_facts(client, work, superuser):
    actor, task, sid = work["master"], work["task"], work["season"]["season_id"]
    aid = task["assignments"][0]["assignment_id"]
    assess(client, task, actor)
    coefficients = ok(client.get(f"/api/seasons/{sid}/coefficients", headers=superuser.headers))
    row = next(item for item in coefficients["items"] if item["source_kind"] == "block")
    ok(client.put(f"/api/seasons/{sid}/coefficients", headers=superuser.headers,
                  json=dict(source_kind="block", source_id=row["source_id"], value=2, expected_revision=row["revision"])))
    with db._session() as session:
        revision = session.get(SeasonORM, sid).revision
    live = ok(block_summary(client, work, actor))
    assert live["tasks"][0]["total_score"] > 0
    begun = ok(client.post(f"/api/seasons/{sid}/begin-summary", headers=superuser.headers, json={"expected_revision": revision}))
    ok(client.post(f"/api/seasons/{sid}/close", headers=superuser.headers, json={"expected_revision": begun["revision"]}))

    with db._session() as session:
        session.get(AssignmentORM, aid).hours = 99
        session.query(ContributionORM).filter_by(assignment_id=aid).one().score = None
        session.query(SeasonCoefficientORM).filter_by(season_id=sid, source_kind="block").one().value = 7
        session.commit()
    assert ok(block_summary(client, work, actor)) == live

    with db._session() as session:
        snapshot = session.query(SummaryVersionORM).filter_by(season_id=sid).one()
        frozen = json.loads(snapshot.summary_json)
        frozen.pop("analytics_facts")
        snapshot.summary_json = json.dumps(frozen)
        ledger = json.loads(snapshot.contributions_json)
        # Historical legacy names can now belong to a different block. Without a verified
        # matching live ledger row this source must never enter the selected block's totals.
        ledger.append(dict(contribution_id="previous-block-credit", participant_id=f"participant-{work['outside'].user_id}",
                           source_kind="block_volunteer", source_id="IT", score=777))
        snapshot.contributions_json = json.dumps(ledger)
        session.commit()
    legacy = ok(block_summary(client, work, actor))
    assert legacy["tasks"][0]["total_score"] == live["tasks"][0]["total_score"]
    assert legacy["tasks"][0]["assignments"][0]["hours"] is None
    assert legacy["tasks"][0]["assignments"][0]["evaluation"] is None
    assert len(legacy["people"]) == 1 and legacy["people"][0]["hours"] is None


def test_block_kkr_distinguishes_missing_closed_snapshot(client, work):
    with db._session() as session:
        session.get(SeasonORM, work["season"]["season_id"]).state = "closed"
        session.commit()
    response = block_summary(client, work, work["master"])
    assert response.status_code == 404
    assert response.json()["detail"]["code"] == "block_kkr_snapshot_missing"


@pytest.mark.parametrize("closed", (False, True))
def test_block_kkr_lists_current_activists_without_credits(client, work, superuser, make_user, closed):
    activist, junior, former, blocked = (make_user() for _ in range(4))
    block_id = work["block"]["block_id"]
    sid = work["season"]["season_id"]
    with db._session() as session:
        for person, category, left_at in (
            (activist, "member", None), (junior, "junior", None),
            (former, "member", "2026-01-01T00:00:00Z"), (blocked, "member", None),
        ):
            session.add(MembershipORM(membership_id=f"roster-{person.user_id}", user_id=person.user_id,
                                      participant_id=f"participant-{person.user_id}", block_id=block_id,
                                      category=category, left_at=left_at))
        session.get(UserORM, blocked.user_id).banned = True
        session.query(MembershipORM).filter_by(block_id=block_id, user_id=work["member"].user_id).one().category = "junior"
        session.commit()

    if closed:
        assess(client, work["task"], work["master"], evaluation=0)
        with db._session() as session:
            revision = session.get(SeasonORM, sid).revision
        begun = ok(client.post(f"/api/seasons/{sid}/begin-summary", headers=superuser.headers,
                               json={"expected_revision": revision}))
        ok(client.post(f"/api/seasons/{sid}/close", headers=superuser.headers,
                       json={"expected_revision": begun["revision"]}))

    result = ok(block_summary(client, work, work["master"]))
    people = {row["user"]["user_id"]: row for row in result["people"]}
    expected = {activist.user_id, work["member"].user_id} if closed else {activist.user_id}
    assert set(people) == expected
    no_credits = people[activist.user_id]
    assert no_credits["category"] == "activist"
    assert all(no_credits[key] == 0 for key in ("task_count", "hours", "task_score", "volunteer_score", "total_score"))
    assert [row["task_id"] for row in result["tasks"]] == ([work["task"]["task_id"]] if closed else [])
    if closed:
        assert people[work["member"].user_id]["category"] == "junior"
        assert people[work["member"].user_id]["task_count"] == 1


def test_block_kkr_policy_resolves_block_ids_before_authorizing_names(client, work, superuser, make_user):
    own_id = work["block"]["block_id"]
    other_master = make_user()
    db.create_block(Block(name=own_id, master=""))
    other = next(row for row in ok(client.get("/api/blocks", headers=superuser.headers)) if row["name"] == own_id)
    other_id = other["block_id"]
    assert own_id != other_id
    ok(client.put(f"/api/blocks/{other_id}/leader", headers=superuser.headers,
                  json={"user_id": other_master.user_id, "expected_revision": other["revision"]}))
    assert ok(block_summary(client, work, work["master"]))["block_id"] == own_id
    assert ok(block_summary(client, work, other_master, other_id))["block_id"] == other_id
    assert block_summary(client, work, work["master"], other_id).status_code == 403
    assert block_summary(client, work, other_master).status_code == 403
