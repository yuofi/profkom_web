"""A block summary uses the exact scope and today's task-read ACL."""

import json

import pytest

from conftest import admit_to_block
from database import AssignmentORM, ContributionORM, MasterBonusORM, SeasonORM, TaskORM, TaskTrackerORM, UserORM, db
from domain_models import MembershipORM, SeasonCoefficientORM, SeasonFormulaORM, SummaryVersionORM
from membership import set_membership
from models import Block
from test_block_hr_access import volunteer
from test_kkr_iteration import batch, payload
from test_task_guest_assignment import assign
from test_v13_tracker import close_by_author, work  # noqa:F401


def ok(response):
    assert response.status_code == 200, response.text
    return response.json()


def block_summary(client, work, actor, block_id=None):
    return client.get(f"/api/blocks/{block_id or work['block']['block_id']}/kkr", headers=actor.headers,
                      params={"season_id": work["season"]["season_id"]})


def assess(client, task, actor, *, evaluation=1, hours=2):
    close_by_author(client, task["task_id"], actor)
    command = payload(batch(client, task, actor))
    command["assignments"][0]["evaluation"] = evaluation
    command["assignments"][0]["hours"] = hours
    return ok(client.put(f"/api/tasks/{task['task_id']}/accounting-batch", headers=actor.headers, json=command))


def assess_guest(client, work, guest, evaluation=1):
    master = work["master"]
    body = {**work["payload"], "title": f"Помощь {guest.user_id}", "assignees": []}
    task = ok(client.post("/api/tasks", headers=master.headers, json=body))
    ok(assign(client, f"/api/tasks/{task['task_id']}", master, guest, task["revision"]))
    result = assess(client, task, master, evaluation=evaluation, hours=0.25)
    return result["assignments"][0]["score"]


def test_same_task_is_classified_per_assignee_without_changing_the_bonus(client, work):
    task, master, guest = work["task"], work["master"], work["outside"]
    ok(assign(client, f"/api/tasks/{task['task_id']}", master, guest, task["revision"]))
    saved = assess(client, task, master, hours=0.25)
    scores = {a["assignee"]["user_id"]: a["score"] for a in saved["assignments"]}
    member_score, guest_score = scores[work["member"].user_id], scores[guest.user_id]
    assert member_score > 0 and guest_score > 0
    result = ok(block_summary(client, work, master))
    people = {row["user"]["user_id"]: row for row in result["people"]}
    member, helper = people[work["member"].user_id], people[guest.user_id]
    assert member["task_score"] == pytest.approx(member_score) and member["volunteer_score"] == 0
    assert helper["volunteer_score"] == pytest.approx(guest_score) and helper["task_score"] == 0
    assert people[master.user_id]["master_bonus_score"] == pytest.approx((member_score + guest_score) / 2)
    detail, = result["tasks"]
    assert len(detail["assignments"]) == 2
    assert detail["total_score"] == pytest.approx(member_score + guest_score)


@pytest.mark.parametrize("evaluation", [1, -1])
def test_external_work_keeps_task_details_and_uses_membership_at_work(client, work, superuser, evaluation):
    from test_v13_season_integrity import close

    master, guest = work["master"], work["outside"]
    block_id = work["block"]["block_id"]
    own_score = assess(client, work["task"], master)["assignments"][0]["score"]
    external = assess_guest(client, work, guest, evaluation=evaluation)
    assert own_score > 0 and external * evaluation > 0

    def summary():
        result = ok(block_summary(client, work, master))
        people = {row["user"]["user_id"]: row for row in result["people"]}
        assert people[work["member"].user_id]["task_score"] == pytest.approx(own_score)
        assert people[work["member"].user_id]["volunteer_score"] == 0
        return people[guest.user_id], result["tasks"]

    person, tasks = summary()
    assert person["task_count"] == 1 and person["hours"] == 0.25
    assert person["task_score"] == 0
    assert person["volunteer_score"] == person["total_score"] == pytest.approx(external)
    task = next(t for t in tasks if t["task_id"] != work["task"]["task_id"])
    assert task["total_score"] == pytest.approx(external)
    assert task["assignments"][0]["assignee"]["user_id"] == guest.user_id

    # Both tasks have a future deadline. Joining and leaving between now and
    # then must not reassign the points for work already completed.
    with db._session() as session:
        assert set_membership(session, guest.user_id, block_id, True, None, "Вступление")
        session.commit()
    body = {**work["payload"], "title": "После вступления", "assignees": [{"user_id": guest.user_id}]}
    internal_task = ok(client.post("/api/tasks", headers=master.headers, json=body))
    internal = assess(client, internal_task, master)["assignments"][0]["score"]
    assert internal > 0
    with db._session() as session:
        assert set_membership(session, guest.user_id, block_id, False, None, "Выход")
        session.commit()

    person, _ = summary()
    assert person["task_count"] == 2 and person["hours"] == 2.25
    assert person["task_score"] == pytest.approx(internal)
    assert person["volunteer_score"] == pytest.approx(external)
    assert person["total_score"] == pytest.approx(internal + external)
    close(client, work, superuser)
    # Corrections to the roster cannot alter an approved assessment.
    with db._session() as session:
        session.query(MembershipORM).filter_by(block_id=block_id, user_id=guest.user_id).delete()
        session.commit()
    assert summary()[0] == person


def test_legacy_task_split_needs_a_frozen_date_and_never_uses_live_dates(client, work, superuser):
    from test_v13_season_integrity import close

    guest = work["outside"]
    assess(client, work["task"], work["master"])
    score = assess_guest(client, work, guest)
    close(client, work, superuser)

    def legacy_result(with_dates):
        with db._session() as session:
            snapshot = session.query(SummaryVersionORM).filter_by(season_id=work["season"]["season_id"]).one()
            stored = json.loads(snapshot.summary_json)
            if with_dates:
                for assessment in stored["analytics_facts"]["block_assessments"].values():
                    assessment.pop("external_task")
            else:
                stored.pop("analytics_facts")
            snapshot.summary_json = json.dumps(stored)
            session.commit()
        people = ok(block_summary(client, work, work["master"]))["people"]
        return next(row for row in people if row["user"]["user_id"] == guest.user_id)

    dated = legacy_result(with_dates=True)
    assert dated["task_score"] == 0 and dated["volunteer_score"] == pytest.approx(score)
    undated = legacy_result(with_dates=False)
    assert undated["task_score"] == pytest.approx(score) and undated["volunteer_score"] == 0
    assert undated["total_score"] == dated["total_score"]


def test_deputy_keeps_task_points_after_leaving_role(client, work):
    master, deputy = work["master"], work["outside"]
    block_id = work["block"]["block_id"]

    def deputies(ids):
        lead = ok(client.get(f"/api/blocks/{block_id}", headers=master.headers))["master"]
        ok(client.put(f"/api/role-assignments/{lead['role_assignment_id']}/deputies", headers=master.headers,
                      json={"user_ids": ids, "expected_revision": lead["revision"]}))

    admit_to_block(block_id, deputy.user_id)
    deputies([deputy.user_id])
    score = assess_guest(client, work, deputy)
    deputies([])
    rows = ok(block_summary(client, work, master))["people"]
    person = next(row for row in rows if row["user"]["user_id"] == deputy.user_id)
    assert person["task_score"] == pytest.approx(score)
    assert person["volunteer_score"] == 0


def test_all_block_kkr_follows_current_hr_master(client, work, superuser, make_hr, make_user):
    previous, _ = make_hr(block_name="HR")
    successor = make_user()
    assess(client, work["task"], work["master"])
    expected = ok(block_summary(client, work, work["master"]))
    assert expected["tasks"] and expected["people"]
    assert ok(block_summary(client, work, previous)) == expected
    assert block_summary(client, work, successor).status_code == 403

    hr = ok(client.get("/api/blocks/HR", headers=superuser.headers))
    ok(client.put(f"/api/blocks/{hr['block_id']}/leader", headers=superuser.headers,
                  json={"user_id": successor.user_id, "expected_revision": hr["revision"]}))
    assert ok(block_summary(client, work, successor)) == expected
    assert block_summary(client, work, previous).status_code == 403


def test_block_kkr_reads_filled_rows_only_and_keeps_scope_and_queue_privacy(client, work, superuser, make_user):
    actor, task, member = work["master"], work["task"], work["member"]
    block_id = work["block"]["block_id"]
    deputy = make_user()
    admit_to_block(block_id, deputy.user_id)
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
    hidden_score = assess(client, hidden, actor)["assignments"][0]["score"]
    assert hidden_score > 0
    # The current master always owns team queues. Legacy independent queues
    # can still hide a task from both the block master and their deputy.
    from test_tracker_queues import legacy_queue
    private_queue = legacy_queue(client, superuser, key="BLOCKKKRPRIVATE", private=True)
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
    assert result["tasks"][0]["assignments"] == [dict(
        assignee=task["assignments"][0]["assignee"], hours=2, evaluation=0, score=0,
        effective_completed_at=saved["effective_completed_at"],
    )]
    people = {row["user"]["user_id"]: row for row in result["people"]}
    assert set(people) == {actor.user_id, member.user_id, work["outside"].user_id, deputy.user_id}
    assert people[deputy.user_id]["deputy_bonus_score"] == pytest.approx(hidden_score / 2)
    assert people[deputy.user_id]["total_score"] == pytest.approx(hidden_score / 2)
    assert people[member.user_id]["task_count"] == 1
    assert people[member.user_id]["hours"] == 2
    assert people[member.user_id]["category"] == "activist"
    assert people[member.user_id]["total_score"] == 0
    assert people[work["outside"].user_id]["volunteer_score"] == score
    assert people[actor.user_id]["task_count"] == 0
    assert people[actor.user_id]["master_bonus_score"] == pytest.approx(hidden_score)


def test_task_details_use_the_accounting_dates_and_selected_season_factors(client, work):
    from season_formula import DEFAULT_RULES

    actor, task = work["master"], work["task"]
    factors = dict(DEFAULT_RULES["criteria_factors"], creative=1.75, unique=0)
    with db._session() as session:
        session.add(SeasonFormulaORM(season_id=task["season_id"], revision=1,
            rules_json=json.dumps(dict(DEFAULT_RULES, criteria_factors=factors))))
        session.commit()
    close_by_author(client, task["task_id"], actor)
    command = payload(batch(client, task, actor))
    command["criteria"].update(creative=True, unique=True)
    command["dates"] = dict(starts_at="2026-12-01T22:00:00Z", deadline_at="2026-12-06T09:00:00Z")
    command["reason"] = "Уточнённые сроки"
    saved = ok(client.put(f"/api/tasks/{task['task_id']}/accounting-batch", headers=actor.headers, json=command))
    item, = ok(block_summary(client, work, actor))["tasks"]
    assert item["description"] == "Текст"
    assert item["scope_kind"] == "block"
    assert item["terms"] == dict(starts_at=saved["starts_at"], deadline_at=saved["deadline_at"],
                                closed_at=saved["closed_at"], scope_factor=1,
                                criteria_factors={"unique": 0, "creative": 1.75})
    assert item["assignments"][0]["effective_completed_at"] == saved["assignments"][0]["effective_completed_at"]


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
    assert live["tasks"][0]["terms"]["scope_factor"] == 2
    master_live = next(person for person in live["people"] if person["user"]["user_id"] == actor.user_id)
    assert master_live["master_bonus_score"] == pytest.approx(live["tasks"][0]["total_score"])
    begun = ok(client.post(f"/api/seasons/{sid}/begin-summary", headers=superuser.headers, json={"expected_revision": revision}))
    ok(client.post(f"/api/seasons/{sid}/close", headers=superuser.headers, json={"expected_revision": begun["revision"]}))

    with db._session() as session:
        session.get(AssignmentORM, aid).hours = 99
        session.get(AssignmentORM, aid).effective_completed_at = None
        session.get(TaskORM, task["task_id"]).deadline_at = None
        session.get(TaskORM, task["task_id"]).criteria_json = '{"creative": true}'
        session.query(ContributionORM).filter_by(assignment_id=aid).one().score = None
        session.query(MasterBonusORM).filter_by(season_id=sid, recipient_user_id=actor.user_id).one().amount = 999
        session.query(SeasonCoefficientORM).filter_by(season_id=sid, source_kind="block").one().value = 7
        session.commit()
    assert live["tasks"][0]["can_edit"]
    live["tasks"][0]["can_edit"] = False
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
        ledger.append(dict(contribution_id="previous-block-bonus", participant_id=f"participant-{work['outside'].user_id}",
                           source_kind="master_bonus", source_id="IT", score=888))
        snapshot.contributions_json = json.dumps(ledger)
        session.commit()
    legacy = ok(block_summary(client, work, actor))
    assert legacy["tasks"][0]["total_score"] == live["tasks"][0]["total_score"]
    assert legacy["tasks"][0]["terms"] is None
    assert legacy["tasks"][0]["assignments"][0]["effective_completed_at"] is None
    assert legacy["tasks"][0]["assignments"][0]["hours"] is None
    assert legacy["tasks"][0]["assignments"][0]["evaluation"] is None
    people = {row["user"]["user_id"]: row for row in legacy["people"]}
    assert set(people) == {actor.user_id, work["member"].user_id}
    assert people[work["member"].user_id]["hours"] is None
    assert people[actor.user_id] == master_live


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
    expected = {activist.user_id, work["master"].user_id}
    if closed:
        expected.add(work["member"].user_id)
    assert set(people) == expected
    no_credits = people[activist.user_id]
    assert no_credits["category"] == "activist"
    assert all(no_credits[key] == 0 for key in ("task_count", "hours", "task_score", "volunteer_score", "master_bonus_score", "total_score"))
    assert [row["task_id"] for row in result["tasks"]] == ([work["task"]["task_id"]] if closed else [])
    if closed:
        assert people[work["member"].user_id]["category"] == "junior"
        assert people[work["member"].user_id]["task_count"] == 1


@pytest.mark.parametrize("closed", (False, True))
def test_block_kkr_master_bonus_follows_draft_or_approved_recipient(client, work, superuser, make_user, closed):
    former, successor = work["master"], make_user()
    block_id = work["block"]["block_id"]
    sid = work["season"]["season_id"]
    member_score = assess(client, work["task"], former)["assignments"][0]["score"]
    own_task = ok(client.post("/api/tasks", headers=superuser.headers, json={
        **work["payload"], "title": "Собственная работа мастера", "assignees": [{"user_id": former.user_id}],
    }))
    own_score = assess(client, own_task, superuser, hours=5)["assignments"][0]["score"]
    assert own_score > member_score > 0
    penalized = make_user(blocks=work["block"]["name"])
    penalized_task = ok(client.post("/api/tasks", headers=superuser.headers, json={
        **work["payload"], "title": "Задача с отрицательным ККР", "assignees": [{"user_id": penalized.user_id}],
    }))
    negative_score = assess(client, penalized_task, superuser, evaluation=-1)["assignments"][0]["score"]
    assert negative_score < 0

    def people(actor):
        response = ok(block_summary(client, work, actor))
        assert len(response["tasks"]) == 3
        return {row["user"]["user_id"]: row for row in response["people"]}

    before = people(former)[former.user_id]
    assert before["task_count"] == 1 and before["hours"] == 5
    assert before["task_score"] == pytest.approx(own_score)
    assert before["master_bonus_score"] == pytest.approx(member_score)
    assert before["volunteer_score"] == 0
    assert before["total_score"] == pytest.approx(own_score + member_score)

    if closed:
        with db._session() as session:
            revision = session.get(SeasonORM, sid).revision
        begun = ok(client.post(f"/api/seasons/{sid}/begin-summary", headers=superuser.headers, json={"expected_revision": revision}))
        ok(client.post(f"/api/seasons/{sid}/close", headers=superuser.headers, json={"expected_revision": begun["revision"]}))

    card = ok(client.get(f"/api/blocks/{block_id}", headers=former.headers))
    ok(client.put(f"/api/blocks/{block_id}/leader", headers=superuser.headers,
                  json={"user_id": successor.user_id, "expected_revision": card["revision"]}))
    after = people(successor)
    assert after[successor.user_id]["task_count"] == 0
    expected_bonus = 0 if closed else (own_score + member_score) / 2
    assert after[successor.user_id]["master_bonus_score"] == pytest.approx(expected_bonus)
    assert after[successor.user_id]["total_score"] == pytest.approx(expected_bonus)
    assert after[former.user_id]["task_score"] == pytest.approx(own_score)
    assert after[former.user_id]["master_bonus_score"] == pytest.approx(member_score if closed else 0)
    assert after[former.user_id]["total_score"] == pytest.approx(own_score + (member_score if closed else 0))


def test_block_kkr_lists_master_without_membership_and_retains_former_activist(client, work, superuser, make_user):
    former, successor = work["master"], make_user()
    block_id = work["block"]["block_id"]
    with db._session() as session:
        membership = session.query(MembershipORM).filter_by(block_id=block_id, user_id=former.user_id, left_at=None).one_or_none()
        if membership is None:
            session.add(MembershipORM(membership_id="former-master-member", user_id=former.user_id,
                                      participant_id=f"participant-{former.user_id}", block_id=block_id, category="member"))
        else:
            membership.category = "member"
        session.commit()

    card = ok(client.get(f"/api/blocks/{block_id}", headers=former.headers))
    ok(client.put(f"/api/blocks/{block_id}/leader", headers=superuser.headers,
                  json={"user_id": successor.user_id, "expected_revision": card["revision"]}))
    with db._session() as session:
        # Some legacy blocks have leadership but no corresponding ordinary membership.
        session.query(MembershipORM).filter_by(block_id=block_id, user_id=successor.user_id).delete()
        session.commit()

    people = {row["user"]["user_id"]: row for row in ok(block_summary(client, work, successor))["people"]}
    assert people[former.user_id]["category"] == "activist"
    assert people[successor.user_id]["category"] is None
    for actor in (former, successor):
        assert people[actor.user_id]["total_score"] == people[actor.user_id]["master_bonus_score"] == 0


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


def test_each_deputy_keeps_personal_work_and_half_the_same_average(client, work, superuser):
    master, member, outside = work["master"], work["member"], work["outside"]
    block_id, sid = work["block"]["block_id"], work["season"]["season_id"]
    admit_to_block(block_id, outside.user_id)
    lead = ok(client.get(f"/api/blocks/{block_id}", headers=master.headers))["master"]
    ok(client.put(f"/api/role-assignments/{lead['role_assignment_id']}/deputies", headers=superuser.headers,
                  json={"user_ids": [member.user_id, outside.user_id], "expected_revision": lead["revision"]}))
    score = assess(client, work["task"], master)["assignments"][0]["score"]
    assert score > 0

    def verify(expected):
        rows = ok(block_summary(client, work, master))["people"]
        people = {row["user"]["user_id"]: row for row in rows}
        assert people[master.user_id]["total_score"] == pytest.approx(expected)
        assert people[member.user_id]["total_score"] == pytest.approx(1.5 * expected)
        assert people[outside.user_id]["total_score"] == pytest.approx(expected / 2)
        summary = ok(client.get(f"/api/seasons/{sid}/summary", headers=superuser.headers))
        for row in summary["rows"]:
            uid = row["user"]["user_id"]
            if uid in people:
                assert row["total_score"] == pytest.approx(people[uid]["total_score"])

    verify(score)
    with db._session() as session:
        revision = session.get(SeasonORM, sid).revision
    begun = ok(client.post(f"/api/seasons/{sid}/begin-summary", headers=superuser.headers,
                           json={"expected_revision": revision}))
    ok(client.post(f"/api/seasons/{sid}/close", headers=superuser.headers, json={"expected_revision": begun["revision"]}))
    verify(score)
    from season_summaries import refresh
    with db._session() as session:
        session.query(ContributionORM).filter_by(season_id=sid, source_kind="block_task").one().score = 8
        refresh(session, sid, superuser.user_id, "Correct task score")
        session.commit()
    verify(8)


def test_deputy_outside_membership_retains_personal_points_but_does_not_raise_average(client, work, superuser):
    master, outside = work["master"], work["outside"]
    block_id, sid = work["block"]["block_id"], work["season"]["season_id"]
    lead = ok(client.get(f"/api/blocks/{block_id}", headers=master.headers))["master"]
    # Old installations permitted a deputy without membership. Model that
    # historical relationship directly as new appointments require membership.
    from database import RoleAssignmentORM
    with db._session() as session:
        session.add(RoleAssignmentORM(role_assignment_id="legacy-deputy", user_id=outside.user_id,
                    scope_kind="block", scope_id=work["block"]["name"], role="deputy_master",
                    principal_assignment_id=lead["role_assignment_id"], revision=1))
        session.commit()
    score = assess(client, work["task"], master)["assignments"][0]["score"]
    with db._session() as session:
        session.add(ContributionORM(contribution_id="deputy-own", season_id=sid, user_id=outside.user_id,
                                    participant_id=f"participant-{outside.user_id}", source_kind="block_task",
                                    source_id=work["block"]["name"], source_title="Прежняя работа",
                                    score=100, created_at=work["task"]["deadline_at"]))
        session.commit()
    summary = ok(client.get(f"/api/seasons/{sid}/summary", headers=superuser.headers))
    totals = {r["user"]["user_id"]: r["total_score"] for r in summary["rows"]}
    assert totals[master.user_id] == pytest.approx(score)
    assert totals[outside.user_id] == pytest.approx(100 + score / 2)


def test_old_closed_season_correction_does_not_add_todays_deputy(client, work, superuser):
    from season_summaries import refresh
    from test_v13_season_integrity import close

    master, outside = work["master"], work["outside"]
    block_id, sid = work["block"]["block_id"], work["season"]["season_id"]
    assess(client, work["task"], master)
    close(client, work, superuser)
    with db._session() as session:
        snapshot = session.query(SummaryVersionORM).filter_by(season_id=sid).one()
        saved = json.loads(snapshot.summary_json)
        saved["analytics_facts"].pop("bonus_organizers")
        snapshot.summary_json = json.dumps(saved)
        session.commit()
    admit_to_block(block_id, outside.user_id)
    lead = ok(client.get(f"/api/blocks/{block_id}", headers=master.headers))["master"]
    ok(client.put(f"/api/role-assignments/{lead['role_assignment_id']}/deputies", headers=master.headers,
                  json={"user_ids": [outside.user_id], "expected_revision": lead["revision"]}))
    with db._session() as session:
        session.query(ContributionORM).filter_by(season_id=sid, source_kind="block_task").one().score = 8
        refresh(session, sid, superuser.user_id, "Correct legacy season")
        session.commit()
    result = ok(block_summary(client, work, master))
    people = {row["user"]["user_id"]: row for row in result["people"]}
    assert people[master.user_id]["master_bonus_score"] == 8
    assert outside.user_id not in people
