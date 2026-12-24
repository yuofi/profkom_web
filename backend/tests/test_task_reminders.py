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


def schedule(work):
    with db._session() as session:
        row=session.get(TaskReminderScheduleORM,work["task"]["task_id"])
        return dict(due_at=row.due_at, revision=row.revision, sent_at=row.sent_at, days_before=row.days_before)


def recipient_ids():
    with db._session() as session:
        return [uid for uid, in session.query(NotificationORM.user_id).filter_by(kind="task_reminder")]


def test_moscow_calendar_and_restart(work):
    assert reminders.due_time('2026-12-23T21:15:00Z') == dt('2026-12-22T09:00:00Z')
    saved = schedule(work)
    assert saved['days_before'] == 2
    assert dt(saved['due_at']) == reminders.due_time(work['task']['deadline_at'])
    reminders.seed()
    assert schedule(work) == saved
    assert not recipient_ids()


def test_deadline_change_reschedules_and_sends_only_once(client, work, superuser):
    member = work['member']
    task = work["task"]
    saved = schedule(work)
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
    saved = schedule(work)
    due_at = dt(saved["due_at"])
    assert due_at == old_due - timedelta(days=3)
    assert saved["revision"] == 2

    assert reminders.process_due(due_at - timedelta(seconds=1)) == 0
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(reminders.process_due, (due_at, due_at))) == [0, 1]
    assert reminders.process_due(due_at + timedelta(seconds=30)) == 0
    assert recipient_ids() == [member.user_id]
    final = schedule(work)
    assert final["due_at"] is None and dt(final["sent_at"]) == due_at
    assert final["revision"] == 3


def test_no_delivery_after_completion(client,work):
    task=work['task']
    due=dt(schedule(work)['due_at'])
    result=client.post(f"/api/tasks/{task['task_id']}/status",headers=work['master'].headers,
                       json={"status":"completed","expected_revision":task['revision']})
    assert result.status_code==200,result.text
    assert schedule(work)['due_at'] is None
    assert reminders.process_due(due)==0
    assert not recipient_ids()


def test_no_late_backfill_or_backlog(client, work):
    from test_tracker_stage2 import second
    task=second(client,work,task_type='backlog',assignees=[],deadline_at=None)
    with db._session() as session:
        assert session.get(TaskReminderScheduleORM,task['task_id']) is None
        row=session.get(TaskORM,work['task']['task_id'])
        row.deadline_at=(reminders.now()+timedelta(days=1)).isoformat()
        session.commit()
    reminders.seed()
    assert schedule(work)['due_at'] is None


def test_reconcile_replaces_manual_schedule(work):
    original=schedule(work)
    with db._session() as session:
        row=session.get(TaskReminderScheduleORM,work['task']['task_id'])
        row.actor_user_id=work['master'].user_id
        row.days_before=4
        row.due_at=(dt(original['due_at'])-timedelta(days=2)).isoformat()
        session.commit()
    reminders.seed()
    assert schedule(work)['due_at']==original['due_at']
    assert schedule(work)['days_before']==2


def test_recheck_assignees_when_due(client, work, make_user):
    task=work['task']
    due=dt(schedule(work)['due_at'])
    new=make_user()
    path=f"/api/tasks/{task['task_id']}/assignees/"
    change=client.post(path+str(new.user_id)+'/add',headers=work['master'].headers,
                       json={'expected_revision':task['revision']})
    assert change.status_code==200,change.text
    change=client.post(path+str(work['member'].user_id)+'/remove',headers=work['master'].headers,
                       json={'expected_revision':change.json()['revision']})
    assert change.status_code==200,change.text
    assert reminders.process_due(due)==1
    assert recipient_ids()==[new.user_id]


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
