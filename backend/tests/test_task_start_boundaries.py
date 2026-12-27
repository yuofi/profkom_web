"""A planned start must fit the chosen season even without a deadline."""

from datetime import datetime, timedelta

import pytest

from test_block_task_seasons import assign, close, create, error, ok, successor, transfer
from test_tracker_queues import legacy_queue
from test_v13_tracker import work  # noqa: F401


def after_end(work):
    end = datetime.fromisoformat(work["season"]["ends_at"])
    return (end + timedelta(seconds=1)).isoformat()


def test_create_without_deadline_checks_season_end(client, work):
    response = client.post(
        "/api/tasks",
        headers=work["master"].headers,
        json={**work["payload"], "starts_at": after_end(work), "deadline_at": None},
    )
    error(response, 422, "task_season_dates")


def test_public_planning_edit_enforces_same_limit_as_author_command(client, work):
    task = create(
        client,
        work,
        season_id=work["season"]["season_id"],
        starts_at=work["season"]["ends_at"],
        deadline_at=None,
    )
    path = "/api/tasks/" + task["task_id"]
    headers = work["master"].headers
    before = ok(client.get(path, headers=headers))
    command = {
        "expected_revision": task["revision"],
        "starts_at": after_end(work),
        "starts_all_day": False,
    }
    for suffix, extra in (("/start-date", {"reason": "Уточнение"}), ("", {"title": "Сдвиг"})):
        response = client.patch(path + suffix, headers=headers, json={**command, **extra})
        error(response, 422, "task_season_dates")
        assert ok(client.get(path, headers=headers)) == before


@pytest.mark.parametrize("operation", ["assign", "close", "move"])
def test_seasonless_planned_start_is_checked_before_placement(client, work, operation):
    task = create(client, work, starts_at=after_end(work), deadline_at=None)
    path = "/api/tasks/" + task["task_id"]
    headers = work["master"].headers
    before = ok(client.get(path, headers=headers))
    if operation == "assign":
        response = assign(client, work, task, title="Сдвиг")
    elif operation == "close":
        response = close(client, work, task, season_id=work["season"]["season_id"])
    else:
        queue = legacy_queue(client, work["master"])
        targets = ok(client.get(path + "/move-targets", headers=headers))
        response = client.post(
            path + "/move",
            headers=headers,
            json={"queue_id": queue["queue_id"], "expected_revision": task["revision"]},
        )
    error(response, 422, "task_season_dates")
    if operation == "move":
        assert queue["queue_id"] not in {item["queue_id"] for item in targets}
    assert ok(client.get(path, headers=headers)) == before


def test_placement_allows_correcting_start_in_same_command(client, work):
    task = create(client, work, starts_at=after_end(work), deadline_at=None)
    bound = work["season"]["ends_at"]
    result = ok(assign(client, work, task, starts_at=bound))
    assert result["season_id"] == work["season"]["season_id"]
    assert datetime.fromisoformat(result["starts_at"]) == datetime.fromisoformat(bound)


def test_season_correction_checks_task_without_deadline(client, work, superuser):
    later = successor(client, superuser)
    task = create(client, work, starts_at=after_end(work), deadline_at=None, season_id=later)
    response = transfer(client, superuser, task, work["season"]["season_id"])
    error(response, 422, "task_season_dates")
    current = ok(client.get("/api/tasks/" + task["task_id"], headers=work["master"].headers))
    assert current["season_id"] == later
    assert current["revision"] == task["revision"]
