"""Shrinking and transferring a season must preserve saved schedules."""

from datetime import datetime, timedelta, timezone

import pytest

from database import SeasonCorrectionORM, db
from test_block_task_seasons import create
from test_event_workspace import setup_event  # noqa: F401
from test_v13_reports import _call
from test_v13_tracker import work  # noqa: F401


def check_shortening(client, chair, season_id, limit, title):
    path = f"/seasons/{season_id}"
    before = _call(client, "GET", chair, path)
    patch = dict(
        expected_revision=before["revision"], title="Updated title", reason="Adjust period"
    )
    refused = _call(
        client,
        "PATCH",
        chair,
        path,
        422,
        **patch,
        ends_at=(limit - timedelta(seconds=1)).isoformat(),
    )
    assert refused["detail"]["code"] == "season_shorter_than_tasks"
    assert refused["detail"]["fields"]["subject"] == title
    assert _call(client, "GET", chair, path) == before

    updated = _call(client, "PATCH", chair, path, **patch, ends_at=limit.isoformat())
    assert updated["revision"] == before["revision"] + 1
    assert updated["title"] == patch["title"]
    assert datetime.fromisoformat(updated["ends_at"]) == limit


def test_shortening_checks_planned_start_without_deadline(client, superuser, work):
    season = work["season"]
    start = datetime.fromisoformat(season["ends_at"]) - timedelta(hours=1)
    task = create(
        client,
        work,
        title="Scheduled without deadline",
        season_id=season["season_id"],
        starts_at=start.isoformat(),
        deadline_at=None,
    )
    # A later unassigned task must not prevent the change.
    create(client, work, starts_at=season["ends_at"], deadline_at=None)
    check_shortening(client, superuser, season["season_id"], start, task["title"])


@pytest.mark.parametrize("field", ["starts_at", "ends_at"])
def test_shortening_and_move_check_each_subevent_date(client, superuser, setup_event, field):
    w = setup_event
    event_id = w["event"]["event_id"]
    # The first child, its task and the parent all fit. Only the second child is late.
    limit = (w["now"] + timedelta(days=10)).astimezone(timezone(timedelta(hours=3)))
    child = _call(
        client,
        "POST",
        w["head"],
        f"/events/{event_id}/subevents",
        title="Later child",
        description="",
        **{field: limit.isoformat()},
    )
    check_shortening(client, superuser, w["season"]["season_id"], limit, child["title"])

    # A start before the target season is allowed, but a date after its end is not.
    target = _call(
        client,
        "POST",
        superuser,
        "/seasons",
        title="Target",
        type="summer_autumn",
        starts_at=(w["now"] + timedelta(days=2)).isoformat(),
        ends_at=(limit - timedelta(seconds=1)).isoformat(),
    )
    event_path = f"/events/{event_id}"
    task_path = "/tasks/" + w["task"]["task_id"]
    event = _call(client, "GET", superuser, event_path)
    task = _call(client, "GET", superuser, task_path)
    move = dict(
        object_kind="event",
        object_id=event_id,
        expected_revision=event["revision"],
        target_season_id=target["season_id"],
        reason="Adjust season",
    )
    refused = _call(client, "POST", superuser, "/season-corrections", 422, **move)
    assert refused["detail"]["code"] == "subevent_season_dates"
    assert refused["detail"]["fields"]["subject"] == child["title"]
    assert _call(client, "GET", superuser, event_path) == event
    assert _call(client, "GET", superuser, task_path) == task
    with db._session() as session:
        assert session.query(SeasonCorrectionORM).count() == 0

    _call(
        client,
        "PATCH",
        superuser,
        "/seasons/" + target["season_id"],
        expected_revision=target["revision"],
        ends_at=limit.isoformat(),
        reason="Include child",
    )
    _call(client, "POST", superuser, "/season-corrections", **move)
    assert _call(client, "GET", superuser, event_path)["season_id"] == target["season_id"]
    assert _call(client, "GET", superuser, task_path)["season_id"] == target["season_id"]


def _last_day(w):
    return (w["now"] + timedelta(days=10)).astimezone(timezone(timedelta(hours=3))).replace(
        hour=0, minute=0, second=0, microsecond=0,
    )


@pytest.mark.parametrize("kind", ["event", "subevent"])
@pytest.mark.parametrize("boundary", ["starts_at", "ends_at"])
def test_all_day_dates_include_last_second_on_create_shorten_and_move(
    client, superuser, setup_event, kind, boundary
):
    w = setup_event
    day = _last_day(w)
    noon = day.replace(hour=12).isoformat()
    last_minute = day.replace(hour=23, minute=59).isoformat()
    season_path = "/seasons/" + w["season"]["season_id"]
    source = _call(client, "GET", superuser, season_path)

    def set_end(season, end, status=200):
        return _call(
            client, "PATCH", superuser, "/seasons/" + season["season_id"], status,
            expected_revision=season["revision"], ends_at=end, reason="Adjust period",
        )

    source = set_end(source, noon)
    parent = w["event"]["event_id"]
    path = "/events" if kind == "event" else f"/events/{parent}/subevents"
    options = dict(title="Entire final day", all_day=True, **{boundary: day.isoformat()})
    if kind == "event":
        options["season_id"] = source["season_id"]
    _call(client, "POST", superuser, path, 422, **options)
    source = set_end(source, last_minute)
    created = _call(client, "POST", superuser, path, **options)
    assert created["all_day"] and datetime.fromisoformat(created[boundary]) == day
    failed = set_end(source, noon, 422)
    assert failed["detail"]["code"] == "season_shorter_than_tasks"
    assert failed["detail"]["fields"]["subject"] == options["title"]
    assert _call(client, "GET", superuser, season_path) == source

    target = _call(
        client, "POST", superuser, "/seasons", title="Destination", type="summer_autumn",
        starts_at=w["now"].isoformat(), ends_at=noon,
    )
    event = _call(client, "GET", superuser, "/events/" + created["event_id"])
    move = dict(
        object_kind="event", object_id=event["event_id"], expected_revision=event["revision"],
        target_season_id=target["season_id"], reason="Transfer",
    )
    _call(client, "POST", superuser, "/season-corrections", 422, **move)
    assert _call(client, "GET", superuser, "/events/" + event["event_id"]) == event
    set_end(target, last_minute)
    _call(client, "POST", superuser, "/season-corrections", **move)


def test_all_day_task_fits_final_minute_but_not_an_earlier_one(client, superuser, setup_event):
    w = setup_event
    day = _last_day(w)
    season = w["season"]
    path = "/seasons/" + season["season_id"]
    last_minute = day.replace(hour=23, minute=59).isoformat()
    patched = _call(
        client, "PATCH", superuser, path, expected_revision=season["revision"],
        ends_at=last_minute, reason="Final minute",
    )
    task = dict(
        season_id=season["season_id"], scope={"kind": "subevent", "id": w["child"]["subevent_id"]},
        title="All day", deadline_all_day=True, deadline_at=day.isoformat(),
    )
    saved = _call(client, "POST", w["head"], "/tasks", **task)
    assert datetime.fromisoformat(saved["deadline_at"]) == day.replace(hour=23, minute=59, second=59)
    early = _call(
        client, "PATCH", superuser, path, 422, expected_revision=patched["revision"],
        ends_at=day.replace(hour=23, minute=58).isoformat(), reason="One minute short",
    )
    assert early["detail"]["code"] == "season_shorter_than_tasks"
    task["deadline_at"] = (day + timedelta(days=1)).isoformat()
    late = _call(client, "POST", w["head"], "/tasks", 422, **task)
    assert late["detail"]["code"] == "deadline_out_of_range"
