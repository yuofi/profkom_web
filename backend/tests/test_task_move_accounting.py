"""A queue transfer preserves the public task but invalidates the old assessment."""

import pytest

from database import AssignmentORM, ContributionORM, SeasonCorrectionORM, db
from errors import Conflict
from test_block_kkr import assess
from test_block_task_seasons import create, error, successor
from test_kkr_iteration import batch, payload
from test_queue_binding import ok, queue, team
from test_tracker_queues import make_queue, request_grant
from test_v13_tracker import close_by_author, work  # noqa: F401


def event_queue(client, work, chair, *, planned=False):
    season_id = successor(client, chair, planned=planned)
    event, _ = team(client, chair, season_id)
    target = queue(client, chair, {"kind": "event", "id": event["event_id"]}, "FEST")
    request_grant(client, target, work["master"], chair)
    return target["queue_id"], season_id


def targets(client, task, actor):
    path = f"/api/tasks/{task['task_id']}/move-targets"
    return {row["queue_id"]: row for row in ok(client.get(path, headers=actor.headers))}


def move(client, task, actor, target, **overrides):
    return client.post(
        f"/api/tasks/{task['task_id']}/move",
        headers=actor.headers,
        json={"queue_id": target, "expected_revision": task["revision"], **overrides},
    )


def test_same_team_move_clears_inputs_and_credit_but_keeps_work_and_old_link(client, work):
    actor = work["master"]
    target = make_queue(client, work)["queue_id"]
    task = close_by_author(client, work["task"]["task_id"], actor)
    path = f"/api/tasks/{task['task_id']}/accounting-batch"
    initial = batch(client, task, actor)
    command = payload(initial)
    command["assignments"][0]["effective_completed_at"] = initial["closed_at"]
    command["reason"] = "Зафиксирован день сдачи"
    command["criteria"] = dict.fromkeys(command["criteria"], True)
    command["assignments"][0]["comment"] = "Оценка до переноса"
    before = ok(client.put(path, headers=actor.headers, json=command))
    previous = before["assignments"][0]
    assert previous["completion_overridden"]
    assert previous["score"] > 0 and previous["effective_completed_at"]
    assert targets(client, task, actor)[target]["requires_reason"] is False
    error(move(client, task, actor, target, expected_revision=999), 409, "revision_conflict")
    ok(move(client, task, actor, task["queue"]["queue_id"]))
    assert batch(client, task, actor) == before

    moved = ok(move(client, task, actor, target))
    assert moved["status"] == "closed" and moved["season_id"] == task["season_id"]
    assert moved["revision"] == task["revision"] + 1 and moved["task_key"] != task["task_key"]
    assert moved["assignments"] == task["assignments"]
    assert (
        ok(client.get("/api/tasks/" + task["task_key"], headers=actor.headers))["task_id"]
        == task["task_id"]
    )
    cleared = batch(client, moved, actor)
    assert cleared["revision"] == before["revision"] + 1
    assert (
        cleared["closed_at"] == before["closed_at"]
        and cleared["deadline_at"] == before["deadline_at"]
    )
    assert not any(cleared["criteria"].values())
    row = cleared["assignments"][0]
    assert not row["completion_overridden"]
    assert row["is_current"] and row["assignment_id"] == previous["assignment_id"]
    assert row["revision"] == previous["revision"] + 1
    assert all(
        row[field] is None
        for field in ("evaluation", "hours", "effective_completed_at", "comment", "score")
    )
    with db._session() as session:
        assert session.get(AssignmentORM, row["assignment_id"]).status == "assigned"
        assert (
            not session.query(ContributionORM).filter_by(assignment_id=row["assignment_id"]).first()
        )
    error(client.put(path, headers=actor.headers, json=payload(before)), 409, "revision_conflict")
    assert (
        ok(client.put(path, headers=actor.headers, json=payload(cleared)))["assignments"][0][
            "score"
        ]
        > 0
    )


def test_season_change_checks_both_actors_and_audits_reason_before_reset(client, work, superuser):
    actor = work["master"]
    destination, season_id = event_queue(client, work, superuser)
    task = close_by_author(client, work["task"]["task_id"], actor)
    assessed = assess(client, task, actor)
    assert destination not in targets(client, task, actor)
    assert targets(client, task, superuser)[destination]["requires_reason"] is True
    error(move(client, task, actor, destination, reason="Перенос"), 403, "task_season_forbidden")
    for reason in (None, "  "):
        error(
            move(client, task, superuser, destination, reason=reason),
            422,
            "task_move_reason_required",
        )
    assert batch(client, task, actor) == assessed
    moved = ok(move(client, task, superuser, destination, reason="  Смена команды  "))
    assert moved["season_id"] == season_id and moved["task_key"] == "FEST-1"
    assert moved["status"] == "closed"
    cleared = batch(client, moved, superuser)
    assert cleared["assignments"][0]["evaluation"] is None
    with db._session() as session:
        entry = session.query(SeasonCorrectionORM).filter_by(object_id=task["task_id"]).one()
        assert entry.changed_by_user_id == superuser.user_id and entry.reason == "Смена команды"
        assert (entry.source_season_id, entry.target_season_id) == (task["season_id"], season_id)
        assert (
            not session.query(ContributionORM)
            .filter_by(assignment_id=assessed["assignments"][0]["assignment_id"])
            .first()
        )


def test_failed_summary_refresh_rolls_back_both_seasons_and_all_rows(
    client, work, superuser, monkeypatch
):
    import season_summaries

    actor = work["master"]
    destination, _ = event_queue(client, work, superuser)
    task = work["task"]
    path = "/api/tasks/" + task["task_id"]
    ok(
        client.post(
            path + "/join", headers=actor.headers, json={"expected_revision": task["revision"]}
        )
    )
    task = close_by_author(client, task["task_id"], actor)
    before = assess(client, task, actor)
    assert len(before["assignments"]) == 2 and all(row["score"] for row in before["assignments"])
    refresh = season_summaries.refresh
    refreshed = set()

    def fail_second(session, season_id, uid, reason):
        refresh(session, season_id, uid, reason)
        refreshed.add(season_id)
        if len(refreshed) == 2:
            raise Conflict("Synthetic summary conflict")

    with monkeypatch.context() as patch:
        patch.setattr(season_summaries, "refresh", fail_second)
        error(move(client, task, superuser, destination, reason="Смена команды"), 409, "conflict")
    assert len(refreshed) == 2
    assert ok(client.get(path, headers=actor.headers)) == task
    assert batch(client, task, actor) == before
    with db._session() as session:
        assert not session.query(SeasonCorrectionORM).filter_by(object_id=task["task_id"]).first()
    moved = ok(move(client, task, superuser, destination, reason="Смена команды"))
    assert moved["task_key"] == "FEST-1"
    assert all(row["score"] is None for row in batch(client, moved, superuser)["assignments"])


def test_excluded_former_assignee_stays_excluded_after_move(client, work):
    actor = work["master"]
    target = make_queue(client, work)["queue_id"]
    task = work["task"]
    path = "/api/tasks/" + task["task_id"]
    member_id = work["member"].user_id
    ok(
        client.post(
            f"{path}/assignees/{member_id}/remove",
            headers=actor.headers,
            json={"expected_revision": task["revision"]},
        )
    )
    task = close_by_author(client, task["task_id"], actor)
    command = payload(batch(client, task, actor))
    command["assignments"][0].update(hours=None, evaluation=None, excluded=True)
    ok(client.put(path + "/accounting-batch", headers=actor.headers, json=command))
    moved = ok(move(client, task, actor, target))
    (row,) = batch(client, moved, actor)["assignments"]
    assert row["excluded"] and not row["is_current"]
    assert moved["assignees"] == [] and moved["watchers"] == task["watchers"]


@pytest.mark.parametrize("planned", [False, True])
def test_move_distinguishes_first_placement_from_limited_carry_forward(
    client, work, superuser, planned
):
    actor = work["master"]
    destination, season_id = event_queue(client, work, superuser, planned=planned)
    task = work["task"]
    if planned:
        assert destination not in targets(client, task, superuser)
        error(
            move(client, task, superuser, destination, reason="Перенос"),
            409,
            "task_season_unavailable",
        )
    else:
        assert targets(client, task, actor)[destination]["requires_reason"] is True
        error(move(client, task, actor, destination), 422, "task_move_reason_required")
        moved = ok(move(client, task, actor, destination, reason="Продолжаем работу"))
        assert moved["season_id"] == season_id and moved["status"] == "open"

    without_season = create(client, work)
    assert targets(client, without_season, actor)[destination]["requires_reason"] is False
    assert ok(move(client, without_season, actor, destination))["season_id"] == season_id
    with db._session() as session:
        assert (
            not session.query(SeasonCorrectionORM)
            .filter_by(object_id=without_season["task_id"])
            .first()
        )
