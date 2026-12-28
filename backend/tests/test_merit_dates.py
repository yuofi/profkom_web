"""Dates apply to every recipient, including partial edits and a change of season."""

from datetime import datetime, timedelta, timezone

import pytest

from test_merit_create_without_reason import (
    accounting_snapshot,
    close_season,
    merit_context,  # noqa: F401
    payload_for,
    request,
)


def rejected(client, actor, method, path, body, code):
    response = client.request(method, "/api" + path, headers=actor.headers, json=body)
    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == code
    return response.json()["detail"].get("fields", {})


@pytest.mark.parametrize("kind", ["chair_merit", "head_merit", "block_volunteer", "subevent_volunteer"])
def test_merit_dates_include_both_boundaries_and_allow_lateness(client, merit_context, make_user, kind):
    w = merit_context
    actor = w["head"] if kind in {"head_merit", "subevent_volunteer"} else w["chair"]
    body = payload_for(w, kind)
    start = datetime.fromisoformat(w["season"]["starts_at"])
    end = datetime.fromisoformat(w["season"]["ends_at"])
    assigned = start.astimezone(timezone(timedelta(hours=3))).isoformat()
    body["assigned_at"] = assigned
    body["recipients"][0]["completed_at"] = start.isoformat()
    other = dict(user_id=make_user(password=None).user_id, hours=1, evaluation=0)
    body["recipients"].append(other)

    before = accounting_snapshot()
    for field, stamp, code in (
        ("assigned_at", start - timedelta(seconds=1), "merit_before_season"),
        ("deadline_at", end + timedelta(minutes=1), "deadline_out_of_range"),
    ):
        rejected(client, actor, "POST", "/merits", {**body, field: stamp.isoformat()}, code)
    for stamp in (start - timedelta(seconds=1), end + timedelta(minutes=1)):
        other["completed_at"] = stamp.isoformat()
        fields = rejected(client, actor, "POST", "/merits", body, "merit_completion_out_of_range")
        assert fields["completed_at"] == "out_of_range"
    assert accounting_snapshot() == before

    # The second recipient submitted after the deadline, exactly at the season boundary.
    other.update(evaluation=1, completed_at=end.isoformat())
    saved = request(client, actor, "POST", "/merits", body)
    assert [datetime.fromisoformat(r["completed_at"]) for r in saved["recipients"]] == [start, end]


def test_edit_checks_saved_recipients_and_closed_correction_rolls_back(client, merit_context):
    w = merit_context
    actor, sid = w["chair"], w["season"]["season_id"]
    body = payload_for(w, "chair_merit")
    body["recipients"][0]["completed_at"] = body["assigned_at"]
    saved = request(client, actor, "POST", "/merits", body)
    path = "/merits/" + saved["merit_id"]
    patch = dict(expected_revision=saved["revision"], reason="Change issued date")
    before = accounting_snapshot()
    rejected(client, actor, "PATCH", path, {**patch, "assigned_at": body["deadline_at"]},
             "merit_completion_out_of_range")
    for field in ("assigned_at", "deadline_at"):
        rejected(client, actor, "PATCH", path, {**patch, field: None}, "invalid_input")
    assert accounting_snapshot() == before

    another = request(client, actor, "POST", "/merits", body)
    frozen = close_season(client, w)
    late = datetime.fromisoformat(w["season"]["ends_at"]) + timedelta(minutes=1)
    before = accounting_snapshot()
    rejected(client, actor, "POST", f"/seasons/{sid}/summary/correct", {
        "expected_version": frozen["version"], "reason": "Correct records",
        "changes": [
            dict(kind="merit", id=saved["merit_id"], expected_revision=saved["revision"],
                 values={"title": "Must not persist"}),
            dict(kind="merit", id=another["merit_id"], expected_revision=another["revision"],
                 values={"recipients": [dict(body["recipients"][0], completed_at=late.isoformat())]}),
        ],
    }, "merit_completion_out_of_range")
    assert accounting_snapshot() == before


def test_season_boundaries_check_late_recipient_and_include_final_minute(client, merit_context):
    w = merit_context
    actor = w["chair"]
    path = "/seasons/" + w["season"]["season_id"]
    season = request(client, actor, "GET", path)
    body = payload_for(w, "block_volunteer")
    last_minute = datetime.fromisoformat(season["ends_at"]).replace(second=0) - timedelta(days=1)
    body["recipients"][0]["completed_at"] = last_minute.replace(second=59).isoformat()
    saved = request(client, actor, "POST", "/merits", body)
    patch = dict(expected_revision=season["revision"], title="Updated season", reason="Narrow window")
    for bounds in (
        {"starts_at": body["deadline_at"]},
        {"ends_at": last_minute.replace(second=58).isoformat()},
    ):
        fields = rejected(client, actor, "PATCH", path, {**patch, **bounds}, "merit_season_dates")
        assert fields["subject"] == saved["title"]
        assert request(client, actor, "GET", path) == season
    request(client, actor, "PATCH", path, {
        **patch, "starts_at": body["assigned_at"], "ends_at": last_minute.isoformat(),
    })
    request(client, actor, "POST", "/merits", body)
    body["recipients"][0]["completed_at"] = (last_minute + timedelta(minutes=1)).isoformat()
    rejected(client, actor, "POST", "/merits", body, "merit_completion_out_of_range")


@pytest.mark.parametrize("kind", ["chair_merit", "subevent_volunteer"])
def test_transfer_validates_whole_merit_before_moving_any_record(client, merit_context, kind):
    w = merit_context
    actor, season = w["chair"], w["season"]
    body = payload_for(w, kind)
    body["recipients"][0]["completed_at"] = season["ends_at"]
    saved = request(client, actor, "POST", "/merits", body)
    request(client, actor, "POST", f"/seasons/{season['season_id']}/begin-summary",
            {"expected_revision": season["revision"]})
    target = request(client, actor, "POST", "/seasons", {
        "title": "Target season", "type": season["type"],
        "starts_at": body["deadline_at"], "ends_at": season["ends_at"],
    })
    target_path = "/seasons/" + target["season_id"]
    target = request(client, actor, "POST", target_path + "/open", {"expected_revision": target["revision"]})
    event_path = "/events/" + w["event"]["event_id"]
    event = request(client, actor, "GET", event_path)
    what, obj = ("merit", saved) if kind == "chair_merit" else ("event", event)
    transfer = dict(object_kind=what, object_id=obj[f"{what}_id"], expected_revision=obj["revision"],
                    target_season_id=target["season_id"], reason="Move hierarchy")
    for end in (body["deadline_at"], season["ends_at"]):
        # First attempt excludes assignment, second attempt excludes only completion.
        before = accounting_snapshot()
        rejected(client, actor, "POST", "/season-corrections", transfer, "merit_season_dates")
        assert accounting_snapshot() == before
        assert request(client, actor, "GET", event_path) == event
        target = request(client, actor, "PATCH", target_path, {
            "expected_revision": target["revision"], "reason": "Adjust target",
            "starts_at": body["assigned_at"], "ends_at": end,
        })
    request(client, actor, "POST", "/season-corrections", transfer)
    moved = request(client, actor, "GET", "/merits/" + saved["merit_id"])
    assert moved["season_id"] == target["season_id"]
    assert moved["recipients"] == saved["recipients"]
