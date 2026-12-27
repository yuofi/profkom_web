"""Role aggregation and calendar visibility at overlapping boundaries."""

import json
from datetime import timedelta
from unittest.mock import patch

import workspace
from database import (
    EventORM,
    MeetingORM,
    RoleAssignmentORM,
    SeasonORM,
    SubeventORM,
    TaskORM,
    TaskTrackerORM,
    db,
)
from domain_models import BlockMetaORM
from event_workspace_models import EventWorkspaceMetaORM
from models import Block
from task_reads import TaskIndex
from test_be04_reports_dashboard_calendar import test_season  # noqa: F401
from test_block_task_seasons import create
from test_event_workspace import ok, setup_event  # noqa: F401
from test_v13_tracker import work  # noqa: F401


def test_block_roles_merge_once_and_hr_stays_private(client, make_user, superuser):
    actor = make_user()
    uid = actor.user_id
    for name in ("Lead", "Hidden", "Curator", "Both"):
        members = [] if name == "Curator" else [uid]
        db.create_block(Block(name=name, master="", arr_of_human=members))
    db.set_block_leader("Lead", uid)
    with db.atomic(), db._session() as session:
        for meta in session.query(BlockMetaORM):
            meta.hr_user_id = uid
            if meta.legacy_name == "Hidden":
                meta.archived_at = "2026-01-01T00:00:00+00:00"

    own = ok(client.get("/api/participation", headers=actor.headers))
    assert [(row["name"], row["roles"]) for row in own["blocks"]] == [
        ("Both", ["member", "block_hr"]),
        ("Curator", ["block_hr"]),
        ("Lead", ["master", "block_hr"]),
    ]
    public = ok(client.get(f"/api/participants/{uid}/participation", headers=superuser.headers))
    assert [(row["name"], row["roles"]) for row in public["blocks"]] == [
        ("Both", ["member"]),
        ("Lead", ["master"]),
    ]
    assert "shortcuts" not in public


def test_event_roles_follow_child_title_order_without_duplicate_or_inherited_roles(
    client, test_season, make_user
):
    actor = make_user()
    uid = actor.user_id
    sid = test_season["season_id"]
    with db.atomic(), db._session() as session:
        for key, title in (("b", "alpha"), ("a", "Alpha"), ("z", "Bravo")):
            session.add(EventORM(event_id=key, season_id=sid, title=title, report_series_id=key))
            session.add(
                RoleAssignmentORM(
                    role_assignment_id=key,
                    role="event_leader",
                    scope_kind="event",
                    scope_id=key,
                    user_id=uid,
                )
            )
        session.flush()
        # The lead is also listed as organizer in legacy data. Only a separate child
        # can contribute the organizer role. The head has no local role in "other".
        for key in ("other", "team", "Crew", "alpha"):
            people = [] if key == "other" else [uid]
            session.add(
                SubeventORM(
                    subevent_id=key,
                    event_id="z",
                    title=key,
                    report_series_id=key,
                    organizer_user_ids_json=json.dumps(people),
                )
            )
        session.add(
            RoleAssignmentORM(
                role_assignment_id="child-lead",
                role="subevent_leader",
                scope_kind="subevent",
                scope_id="alpha",
                user_id=uid,
            )
        )
        session.add(EventWorkspaceMetaORM(owner_kind="subevent", owner_id="alpha", hr_user_id=uid))

    teams = ok(client.get("/api/participation", headers=actor.headers))
    assert [row["event_id"] for row in teams["events"]] == ["a", "b", "z"]
    assert teams["events"][-1]["roles"] == [
        "event_leader",
        "subevent_leader",
        "subevent_hr",
        "organizer",
    ]
    assert [row.get("subevent_id") or row["team_id"] for row in teams["shortcuts"]] == [
        "a",
        "b",
        "z",
        "alpha",
        "Crew",
        "team",
    ]
    with db.atomic(), db._session() as session:
        session.get(SeasonORM, sid).state = "closed"
    assert ok(client.get("/api/participation", headers=actor.headers)) == {
        "blocks": [],
        "events": [],
    }


def test_calendar_mixed_targets_share_start_but_keep_their_own_access(client, setup_event):
    team = setup_event
    parent = team["event"]["event_id"]
    child = team["child"]["subevent_id"]
    task = team["task"]
    start = team["now"].isoformat()
    end = (team["now"] + timedelta(hours=1)).isoformat()
    with db.atomic(), db._session() as session:
        session.get(EventWorkspaceMetaORM, ("subevent", child)).starts_at = start
        session.get(TaskORM, task["task_id"]).deadline_at = start
        for key, kind, owner, at in (
            ("open", "subevent", child, start),
            ("private", "event", parent, start),
            ("next", "subevent", child, end),
        ):
            session.add(
                MeetingORM(
                    meeting_id=key,
                    owner_kind=kind,
                    owner_id=owner,
                    starts_at=at,
                    title=key,
                    join_url="https://example.invalid/meet",
                )
            )

    def ids(who, **filters):
        params = {"from": start, "to": end, "event_id": parent, **filters}
        rows = ok(client.get("/api/calendar", headers=team[who].headers, params=params))["items"]
        return [row["id"] for row in rows]

    event = "event-" + parent
    subevent = "subevent-" + child
    deadline = "task-" + task["task_id"]
    assert ids("organizer") == [event, "meeting-open", subevent, deadline]
    assert ids("organizer", queue_id=task["queue"]["queue_id"]) == [deadline]
    assert ids("organizer", q="  " + task["task_key"].lower() + "  ") == [deadline]
    assert ids("organizer", event_id="other") == []
    assert ids("outsider") == []
    assert ids("outsider", mine=False) == [event, subevent]
    assert ids("outsider", mine=False, queue_id=task["queue"]["queue_id"]) == []
    assert ids("head", kind="meeting") == ["meeting-open", "meeting-private"]
    assert ids("organizer", **{"from": end, "to": team["child"]["ends_at"]}, kind="meeting") == [
        "meeting-next"
    ]


def test_calendar_deadline_uses_moscow_day_and_season_filter_can_include_closed(client, work):
    actor = work["member"]
    task = work["task"]
    timeless = create(client, work, title="Year-round")
    season = work["season"]["season_id"]
    # Two deadlines at the same instant, belonging to different calendar days in UTC and Moscow.
    with db.atomic(), db._session() as session:
        for key in (task["task_id"], timeless["task_id"]):
            session.get(TaskORM, key).deadline_at = "2026-09-10T23:45:00+00:00"
        meta = session.query(TaskTrackerORM).filter_by(task_id=task["task_id"]).one()
        meta.deadline_all_day = True

    def items(day, **filters):
        params = {"from": day, "to": day, "block_id": work["block"]["block_id"], **filters}
        return ok(client.get("/api/calendar", headers=actor.headers, params=params))["items"]

    assert items("2026-09-10") == []
    all_day, point = items("2026-09-11", status="assigned")
    assert all_day["starts_at"] == "2026-09-10T21:00:00+00:00" and all_day["all_day"]
    assert point["starts_at"] == "2026-09-10T23:45:00+00:00" and point["season_id"] is None
    assert items("2026-09-12") == []
    with db.atomic(), db._session() as session:
        session.get(SeasonORM, season).state = "closed"
    assert items("2026-09-11") == [point]
    assert items("2026-09-11", season_id=season) == [all_day]


def test_calendar_reuses_home_entries_and_watching_is_an_opt_in(client, setup_event):
    task = setup_event["task"]
    watcher = setup_event["lead"]
    ok(
        client.post(
            f"/api/tasks/{task['task_id']}/watch",
            headers=watcher.headers,
            json={"expected_revision": task["revision"]},
        )
    )
    uid = watcher.user_id
    start = setup_event["now"]
    end = start + timedelta(days=10)
    filters = dict(kind="task_deadline", queue_id=task["queue"]["queue_id"])
    with db.atomic(write=False), db._session() as session:
        assert workspace.calendar(uid, start, end, **filters) == []
        expected = workspace.calendar(uid, start, end, watching=True, **filters)
        assert [row["target"]["id"] for row in expected] == [task["task_id"]]
        entries = TaskIndex(session, uid).readable()
        with patch("task_reads.TaskIndex", side_effect=AssertionError("second task index")):
            assert (
                workspace.calendar(uid, start, end, _task_entries=[], watching=True, **filters)
                == []
            )
            result = workspace.calendar(
                uid, start, end, _task_entries=entries, watching=True, **filters
            )
            assert result == expected
