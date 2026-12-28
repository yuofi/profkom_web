"""Dashboard links preserve personal filters without granting access to tasks."""
from datetime import datetime, timedelta, timezone

from database import db, SeasonORM, TaskORM
from test_v13_tracker import work  # noqa: F401


def test_overdue_and_calendar_include_watched_tasks_once_and_skip_closed_seasons(client, work):
    headers = work["master"].headers
    task = work["task"]
    tid = task["task_id"]
    path = "/api/tasks/" + tid
    deadline = datetime.now(timezone.utc) - timedelta(hours=1)
    with db._session() as session:
        session.get(TaskORM, tid).deadline_at = deadline.isoformat()
        session.commit()
    assert client.post(path + "/watch", headers=headers, json={"expected_revision": task["revision"]}).status_code == 200

    def get(url, **filters):
        response = client.get("/api/" + url, headers=headers, params=filters)
        assert response.status_code == 200
        return response.json()

    personal = dict(mine=True, unfinished=True, live_only=True)
    assert not get("workspace/home")["overdue_count"]
    assert not get("tasks", **personal)["items"]
    assert not get("calendar", mine=True, kind="task_deadline")["items"]
    home = get("workspace/home", watching=True)
    overdue = get("tasks", **personal, watching=True, overdue=True)["items"]
    assert home["overdue_count"] == len(overdue) == 1
    assert home["overdue_tasks"][0]["task_id"] == overdue[0]["task_id"] == tid
    calendar = get("calendar", mine=True, watching=True, kind="task_deadline")
    assert [row["target"]["id"] for row in calendar["items"]] == [tid]
    extra = client.post("/api/tasks", headers=headers, json={**work["payload"], "title": "Вторая задача",
                        "assignees": [{"user_id": work["master"].user_id, "hours": 1}]})
    assert extra.status_code == 200
    second = extra.json()
    assert client.post("/api/tasks/" + second["task_id"] + "/watch", headers=headers,
                       json={"expected_revision": second["revision"]}).status_code == 200
    assert len(get("tasks", **personal, watching=True)["items"]) == 2
    cursor = get("tasks", **personal, watching=True, limit=1)["next_cursor"]
    assert cursor
    for changed in ({"watching": False}, {"live_only": False}):
        response = client.get("/api/tasks", headers=headers, params={**personal, "watching": True,
                              "cursor": cursor, "limit": 1, **changed})
        assert response.status_code == 422
    with db._session() as session:
        session.get(SeasonORM, task["season_id"]).state = "closed"
        session.commit()
    assert not get("tasks", **personal, watching=True)["items"]
    assert not get("workspace/home", watching=True)["overdue_count"]
    assert not get("calendar", mine=True, watching=True, kind="task_deadline")["items"]
    assert len(get("tasks", mine=True, watching=True)["items"]) == 2


def test_completed_task_immediately_leaves_upcoming_but_stays_unfinished(client, work, monkeypatch):
    task = work["task"]
    tid = task["task_id"]
    deadline = datetime.fromisoformat(task["deadline_at"])
    headers = work["member"].headers

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return instant.astimezone(tz)

    monkeypatch.setattr("workspace.datetime", Clock)
    instant = deadline - timedelta(hours=1)
    def check(*, upcoming, unfinished):
        home = client.get("/api/workspace/home", headers=headers).json()
        assert (tid in {row["task_id"] for row in home["tasks"]}) == upcoming
        assert not home["overdue_count"]
        items = client.get("/api/tasks?mine=true&unfinished=true", headers=headers).json()["items"]
        assert (tid in {row["task_id"] for row in items}) == unfinished
        agenda = client.get("/api/calendar?mine=true&kind=task_deadline", headers=headers).json()["items"]
        assert (tid in {row["target"]["id"] for row in agenda}) == unfinished

    check(upcoming=True, unfinished=True)
    for status in ("completed", "in_progress", "completed", "closed"):
        result = client.post(f"/api/tasks/{tid}/status", headers=work["master"].headers,
                             json={"status": status, "expected_revision": task["revision"]})
        assert result.status_code == 200
        task = result.json()
        check(upcoming=status == "in_progress", unfinished=status != "closed")
        if status == "completed":
            instant = deadline + timedelta(seconds=1)
            check(upcoming=False, unfinished=True)
            instant = deadline - timedelta(hours=1)
