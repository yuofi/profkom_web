from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import timedelta
import os
import sqlite3
import subprocess
import sys
from database import NotificationORM, TaskORM, TaskReminderScheduleORM, db, engine
from participation import dt
import task_reminders as reminders
from test_v13_tracker import work  # noqa: F401


def schedule_path(work):
    return f"/api/tasks/{work['task']['task_id']}/reminder-schedule"


def put(client, work, actor, days_before, revision=1):
    return client.put(schedule_path(work), headers=actor.headers,
                      json={"days_before": days_before, "expected_revision": revision})


def recipient_ids():
    with db._session() as session:
        return [uid for uid, in session.query(NotificationORM.user_id).filter_by(kind="task_reminder")]


def test_schedule_permissions_dates_and_revision(client, work, superuser):
    master, member, outsider = (work[name] for name in ("master", "member", "outside"))
    path = schedule_path(work)
    deadline = dt(work["task"]["deadline_at"])
    assert put(client, work, outsider, 2).status_code == 404
    assert client.get(path, headers=member.headers).status_code == 403
    assert put(client, work, member, 2).status_code == 403

    empty = client.get(path, headers=master.headers)
    assert empty.json() == {"revision": 1, "days_before": None, "due_at": None, "sent_at": None}
    for invalid in [0, 91, True, 1.5]:
        assert put(client, work, master, invalid).status_code == 422
    assert put(client, work, master, 90).json()["detail"]["code"] == "task_reminder_in_past"

    saved = put(client, work, master, 2)
    assert saved.status_code == 200, saved.text
    due_at = dt(saved.json()["due_at"])
    assert due_at.astimezone(reminders.MOSCOW).hour == 12
    assert due_at.astimezone(reminders.MOSCOW).date() == deadline.astimezone(reminders.MOSCOW).date() - timedelta(days=2)
    assert put(client, work, superuser, None).status_code == 409
    updated = put(client, work, superuser, None, saved.json()["revision"])
    assert updated.json() == {"revision": 3, "days_before": None, "due_at": None, "sent_at": None}
    assert reminders.process_due(due_at) == 0
    assert not recipient_ids()


def test_deadline_change_reschedules_and_sends_only_once(client, work, superuser):
    master, member = work["master"], work["member"]
    task = work["task"]
    saved = put(client, work, master, 2).json()
    old_due = dt(saved["due_at"])
    new_deadline = dt(task["deadline_at"]) - timedelta(days=3)
    path = f"/api/tasks/{task['task_id']}/assessment-inputs"
    inputs = client.get(path, headers=superuser.headers)
    assert inputs.status_code == 200, inputs.text
    response = client.patch(path, headers=superuser.headers, json={
        "expected_revision": inputs.json()["revision"], "deadline_at": new_deadline.isoformat(),
        "reason": "Сдвиг срока в синтетической задаче",
    })
    assert response.status_code == 200, response.text
    saved = client.get(schedule_path(work), headers=master.headers).json()
    due_at = dt(saved["due_at"])
    assert due_at == old_due - timedelta(days=3)
    assert saved["revision"] == 3

    assert reminders.process_due(due_at - timedelta(seconds=1)) == 0
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(reminders.process_due, (due_at, due_at))) == [0, 1]
    assert reminders.process_due(due_at + timedelta(seconds=30)) == 0
    assert recipient_ids() == [member.user_id]
    final = client.get(schedule_path(work), headers=master.headers).json()
    assert final["due_at"] is None and dt(final["sent_at"]) == due_at
    assert final["revision"] == 4


def test_completion_clears_the_reminder_even_if_reopened(client, work):
    task, master = work["task"], work["master"]
    saved = put(client, work, master, 2).json()
    for status in ("completed", "open"):
        response = client.post(f"/api/tasks/{task['task_id']}/status", headers=master.headers,
                               json={"expected_revision": task["revision"], "status": status})
        assert response.status_code == 200, response.text
        task = response.json()
    assert client.get(schedule_path(work), headers=master.headers).json()["due_at"] is None
    assert reminders.process_due(dt(saved["due_at"])) == 0
    assert not recipient_ids()


def test_due_reminder_checks_recipient_and_scheduler_rights(client, work, superuser):
    task, master, member = work["task"], work["master"], work["member"]
    saved = put(client, work, superuser, 2).json()
    due = dt(saved["due_at"])
    db.update_user(superuser.user_id, banned=True)
    assert reminders.process_due(due) == 0
    state = client.get(schedule_path(work), headers=master.headers).json()
    assert state["due_at"] is None
    saved = put(client, work, master, 2, state["revision"]).json()
    db.update_user(member.user_id, banned=True)
    assert reminders.process_due(dt(saved["due_at"])) == 0
    assert not recipient_ids()
    with db._session() as session:
        assert session.get(TaskReminderScheduleORM, task["task_id"]).due_at is None


def test_no_deadline(client, work):
    with db._session() as session:
        session.get(TaskORM, work["task"]["task_id"]).deadline_at = None
        session.commit()
    response = put(client, work, work["master"], 2)
    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == "task_reminder_deadline_required"


def test_old_database_adds_reminder_schedule_on_startup_twice(work, tmp_path):
    path = tmp_path / "synthetic-reminder-startup.db"
    tables = ("tasks", "task_tracker", "assignments", "notifications")
    with closing(sqlite3.connect(engine.url.database)) as source, closing(sqlite3.connect(path)) as copy:
        source.backup(copy)
        copy.execute("DROP TABLE task_reminder_schedules")
        copy.commit()
        preserved = {name: copy.execute(f"SELECT * FROM {name} ORDER BY rowid").fetchall() for name in tables}
    env = {**os.environ, "DATABASE_PATH": str(path), "APP_ENV": "integration-test",
           "ADMIN_NAME": "", "ADMIN_PASSWORD": "", "AWS_EC2_METADATA_DISABLED": "true"}
    for _ in range(2):
        result = subprocess.run([sys.executable, "-c", "import main"], env=env,
                                capture_output=True, text=True, timeout=30)
        assert result.returncode == 0, result.stderr
        with closing(sqlite3.connect(path)) as copy:
            assert copy.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert copy.execute("PRAGMA foreign_key_check").fetchall() == []
            assert copy.execute("SELECT COUNT(*) FROM task_reminder_schedules").fetchone() == (0,)
            assert {name: copy.execute(f"SELECT * FROM {name} ORDER BY rowid").fetchall() for name in tables} == preserved
