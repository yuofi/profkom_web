"""Public deadlines and private completion dates follow different clocks."""

from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import create_engine, text

import database
from database import AssignmentORM, TaskORM, db
from domain_models import MigrationORM
from task_completion import migrate_calendar_accounting
from test_event_head_descendant_access import require
from test_kkr_iteration import batch, payload
from test_v13_tracker import work  # noqa: F401


def transition(client, work, task, status):
    return require(
        client.post(
            f"/api/tasks/{task['task_id']}/status",
            headers=work["master"].headers,
            json={"expected_revision": task["revision"], "status": status},
        )
    )


def test_overdue_ends_on_completion_and_resumes_when_returned_to_work(client, work):
    task = work["task"]
    tid = task["task_id"]
    headers = work["member"].headers
    with db._session() as session:
        session.get(TaskORM, tid).deadline_at = (
            datetime.now(timezone.utc) - timedelta(hours=1)
        ).isoformat()
        session.commit()

    def visible(**filters):
        page = require(client.get("/api/tasks", headers=headers, params=filters))
        return tid in {item["task_id"] for item in page["items"]}

    for status in ("open", "completed", "in_progress", "completed", "closed"):
        if task["status"] != status:
            task = transition(client, work, task, status)
        overdue = status in {"open", "in_progress"}
        assert visible(overdue=True) is overdue
        assert visible(unfinished=True) is (status != "closed")
        home = require(client.get("/api/workspace/home", headers=headers))
        assert home["overdue_count"] == int(overdue)
        assert [row["task_id"] for row in home["overdue_tasks"]] == ([tid] if overdue else [])


@pytest.mark.parametrize("manual", [False, True])
def test_reclosure_updates_only_automatic_dates_even_when_correction_coincides(
    client, work, monkeypatch, manual
):
    actor = work["master"]
    task = work["task"]
    path = f"/api/tasks/{task['task_id']}/accounting-batch"
    first = datetime.now(timezone.utc) + timedelta(days=1)
    second = first + timedelta(days=4)

    def at(task, status, stamp):
        monkeypatch.setattr("tracker.now", lambda: stamp.isoformat())
        return transition(client, work, task, status)

    task = at(task, "completed", first)
    task = at(task, "closed", first + timedelta(hours=1))
    inputs = batch(client, task, actor)
    command = payload(inputs)
    if manual:
        command["reason"] = "Зафиксирован день сдачи этого исполнителя"
        command["assignments"][0]["effective_completed_at"] = first.isoformat()
    saved = require(client.put(path, headers=actor.headers, json=command))
    (row,) = saved["assignments"]
    assert row["completion_overridden"] is manual
    assert datetime.fromisoformat(row["effective_completed_at"]) == first
    task = at(task, "in_progress", first + timedelta(days=1))
    task = at(task, "completed", second)
    task = at(task, "closed", second + timedelta(hours=1))
    latest = batch(client, task, actor)
    assert datetime.fromisoformat(latest["completion_at"]) == second
    assert datetime.fromisoformat(latest["assignments"][0]["effective_completed_at"]) == (
        first if manual else second
    )
    rescore = payload(latest)
    rescore["assignments"][0]["hours"] = 3
    again = require(client.put(path, headers=actor.headers, json=rescore))
    assert (
        again["assignments"][0]["effective_completed_at"]
        == latest["assignments"][0]["effective_completed_at"]
    )


def test_reclosure_keeps_manual_date_and_exclusion_independent_per_assignee(
    client, work, monkeypatch
):
    task = work["task"]
    actor = work["master"]
    path = f"/api/tasks/{task['task_id']}"
    task = require(
        client.post(
            path + "/join", headers=actor.headers, json={"expected_revision": task["revision"]}
        )
    )
    first = datetime.now(timezone.utc) + timedelta(days=1)
    monkeypatch.setattr("tracker.now", lambda: first.isoformat())
    task = transition(client, work, task, "completed")
    task = transition(client, work, task, "closed")

    def save(command):
        return require(client.put(path + "/accounting-batch", headers=actor.headers, json=command))

    manual = (first - timedelta(hours=12)).isoformat()
    initial = payload(batch(client, task, actor))
    initial["assignments"][0]["effective_completed_at"] = manual
    initial["reason"] = "Первый исполнитель закончил раньше"
    exclude = payload(save(initial))
    exclude["assignments"][1]["excluded"] = True
    save(exclude)
    second = first + timedelta(days=2)
    monkeypatch.setattr("tracker.now", lambda: second.isoformat())
    for status in ("in_progress", "completed", "closed"):
        task = transition(client, work, task, status)
    latest = batch(client, task, actor)
    corrected, excluded = latest["assignments"]
    assert corrected["completion_overridden"] and corrected["effective_completed_at"] == manual
    assert excluded["excluded"] and excluded["score"] is None and excluded["evaluation"] is None
    assert excluded["effective_completed_at"] == second.isoformat()
    restored = save(payload(latest))
    assert [row["effective_completed_at"] for row in restored["assignments"]] == [
        manual,
        second.isoformat(),
    ]


def test_draft_deadline_and_saved_deadline_never_replace_completion(
    client, work, superuser, monkeypatch
):
    stamp = datetime.now(timezone.utc) + timedelta(days=1)
    monkeypatch.setattr("tracker.now", lambda: stamp.isoformat())
    task = transition(client, work, work["task"], "completed")
    task = transition(client, work, task, "closed")
    path = f"/api/tasks/{task['task_id']}/accounting-batch"
    command = payload(batch(client, task, superuser))
    command["dates"] = {"deadline_at": (stamp + timedelta(days=3)).isoformat()}
    command["reason"] = "Изменение срока"
    draft = require(client.post(path + "/preview", headers=superuser.headers, json=command))
    saved = require(client.put(path, headers=superuser.headers, json=command))
    assert draft["completion_at"] == saved["completion_at"] == stamp.isoformat()
    assert saved["assignments"][0]["effective_completed_at"] == stamp.isoformat()
    assert saved["assignments"][0]["score"] == pytest.approx(draft["assignments"][0]["score"])


def test_upgrade_preserves_independent_legacy_date(client, work, monkeypatch):
    stamp = datetime.now(timezone.utc) + timedelta(days=2)
    monkeypatch.setattr("tracker.now", lambda: stamp.isoformat())
    task = transition(client, work, work["task"], "closed")
    actor = work["master"]
    path = f"/api/tasks/{task['task_id']}/accounting-batch"
    command = payload(batch(client, task, actor))
    command["reason"] = "Уточнение даты"
    command["assignments"][0]["effective_completed_at"] = (stamp - timedelta(days=1)).isoformat()
    (row,) = require(client.put(path, headers=actor.headers, json=command))["assignments"]
    with db._session() as session:
        session.get(AssignmentORM, row["assignment_id"]).completion_overridden = None
        session.query(MigrationORM).filter_by(version="kkr-last-completed-v2").delete()
        session.commit()
    migrate_calendar_accounting()
    (upgraded,) = batch(client, task, actor)["assignments"]
    assert upgraded["completion_overridden"]
    assert upgraded["effective_completed_at"] == row["effective_completed_at"]
    assert upgraded["score"] == row["score"]


def test_upgrade_of_old_assignment_schema_is_additive(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{tmp_path / 'old.sqlite'}")
    monkeypatch.setattr(database, "engine", engine)
    with engine.begin() as conn:
        conn.execute(text("CREATE TABLE assignments (effective_completed_at TEXT)"))
        conn.execute(text("INSERT INTO assignments VALUES ('2026-02-01T10:00:00Z')"))
    database._ensure_sqlite_assignment_columns()
    database._ensure_sqlite_assignment_columns()
    with engine.connect() as conn:
        row = conn.execute(
            text("SELECT effective_completed_at, completion_overridden FROM assignments")
        ).one()
        assert tuple(row) == ("2026-02-01T10:00:00Z", None)
    engine.dispose()
