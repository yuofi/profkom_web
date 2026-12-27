"""Overlapping notification fields must never expose a less restrictive target."""

import json
from unittest.mock import patch

from sqlalchemy import event

from database import MeetingORM, NotificationORM, PgasEntryORM, TaskQueueORM, db
from pgas_pilot_models import PilotDocument
from test_be04_reports_dashboard_calendar import test_event_hierarchy, test_season  # noqa: F401
from test_v13_tracker import work  # noqa: F401
from workspace import notification_views


def notice(kind, **payload):
    return NotificationORM(
        notification_id="notice",
        kind=kind,
        payload_json=json.dumps(payload),
        created_at="2026-10-01T10:00:00+00:00",
        is_read=True,
        read_at="2026-10-01T12:00:00+00:00",
    )


def assert_revoked(view):
    # The envelope survives. No title, link, sign-in or bot details may survive.
    assert view == {
        "id": "notice",
        "kind": "access_revoked",
        "text": "Доступ к объекту завершён",
        "created_at": "2026-10-01T10:00:00+00:00",
        "read_at": "2026-10-01T12:00:00+00:00",
        "target": None,
        "details": None,
    }


def test_specific_kinds_win_over_generic_object_ids(work):
    uid = work["member"].user_id
    task_id = work["task"]["task_id"]
    rows = [
        notice("task_kkr_summon", season_id=work["season"]["season_id"], teams=[], task_id=task_id),
        notice("broadcast", broadcast_id="news", report_id="gone", title="News"),
        notice("broadcast", broadcast_id=42, task_id=task_id),
        notice("task_assignment", task_id=task_id, queue_id="gone"),
        notice("leadership_changed"),
    ]
    with db._session() as session:
        summon, broadcast, legacy, task, plain = notification_views(session, uid, iter(rows))

    assert_revoked(summon)
    assert broadcast["target"] == {"kind": "broadcast", "id": "news"}
    assert legacy["target"] == task["target"] == {"kind": "task", "id": task_id}
    assert plain["kind"] == "leadership_changed" and plain["target"] is None


def test_pgas_pilot_and_registry_have_separate_permissions(pgas_admin):
    with db.atomic(), db._session() as session:
        session.add(PilotDocument(id="doc", batch="batch", owner=pgas_admin.user_id, data="{}"))
        session.add(PgasEntryORM(entry_id=17, title="Public", file_url="test.pdf"))
        session.flush()
        mixed = dict(pilot_id="doc", entry_id=17, report_id="gone")
        rows = [
            notice(kind, **mixed)
            for kind in (
                "pgas_pilot.review",
                "pgas_pilot.approved",
                "pgas_document.created",
                "report_published",
            )
        ]
        review, approved, registry, report = notification_views(session, pgas_admin.user_id, rows)

    assert_revoked(review)
    assert approved["target"] == {"kind": "pgas_pilot", "id": "doc"}
    assert registry["target"] == {"kind": "pgas", "id": "17"}
    assert_revoked(report)


def test_draft_report_masks_accessible_meeting_and_is_checked_once_per_reader(test_event_hierarchy):
    event = test_event_hierarchy
    lead, organizer = event["sub_lead"].user_id, event["sub_org"].user_id
    scope = event["subevent_id"]
    report = db.create_report("subevent", scope, "regular", "Draft", "Body", [], lead)
    with db.atomic(), db._session() as session:
        session.add(
            MeetingORM(
                meeting_id="meet",
                owner_kind="subevent",
                owner_id=scope,
                title="Meeting",
                starts_at="2026-10-01T10:00:00+00:00",
                join_url="https://example.invalid/meet",
            )
        )
        session.flush()
        meeting = notice("meeting_changed", meeting_id="meet", task_id="gone")
        mixed = notice("report_published", report_id=report.report_id, meeting_id="meet")
        with patch.object(db, "can_read_report", wraps=db.can_read_report) as check:
            private, duplicate, visible = notification_views(
                session, organizer, [mixed, mixed, meeting]
            )
            assert check.call_count == 1
            (authorized,) = notification_views(session, lead, [mixed])
            assert check.call_count == 2

    assert_revoked(private)
    assert_revoked(duplicate)
    assert visible["target"] == {"kind": "meeting_subevent", "id": scope}
    assert authorized["target"] == {"kind": "report", "id": report.report_id}


def test_missing_request_and_restricted_registration_never_fall_back_to_scope(work):
    uid = work["member"].user_id
    block = dict(scope_kind="block", scope_id="IT")
    rows = [
        notice("block_request_pending_hr", request_id="gone", **block),
        notice("block_request_pending_hr", **block),
        notice("registration_submitted", registration_user_id=work["outside"].user_id, **block),
        notice("leadership_changed", **block),
    ]
    with db._session() as session:
        missing, personal, registration, scope = notification_views(session, uid, rows)

    assert_revoked(missing)
    assert personal["target"] == {"kind": "block_requests", "id": "mine"}
    assert personal["text"] == "Заявка в блок «IT» ждёт решения HR"
    assert_revoked(registration)
    assert scope["target"] == {"kind": "block", "id": work["block"]["block_id"]}


def test_revoke_removes_participant_and_deadline_even_with_discoverable_queue(work):
    uid = work["member"].user_id
    queue_id = work["task"]["queue"]["queue_id"]
    update = notice(
        "task_roster_changed",
        task_id=work["task"]["task_id"],
        queue_id=queue_id,
        title="Private",
        task_details=dict(
            participant_id=uid,
            previous_role="left",
            role="assignee",
            status="assigned",
            deadline_at="2026-10-01T22:00:00+00:00",
        ),
    )
    queue = notice("task_queue_access_request", queue_id=queue_id, subevent_id="gone")
    with db.atomic(), db._session() as session:
        (bell,) = notification_views(session, uid, [update])
        (delivery,) = notification_views(session, uid, [update], for_delivery=True)
        assert bell["text"] == "Вам назначена задача: Private"
        assert "telegram_details" not in bell and "vk_details" not in bell
        assert delivery["telegram_details"][0].startswith("Участник: ")
        assert delivery["telegram_details"][1:] == [
            "Роль: Не участвует → Исполнитель",
            "Статус: Открыта",
            "Дедлайн: 02.10.2026 в 01:00 МСК",
        ]
        assert delivery["vk_details"] == ["Дедлайн: 02.10.2026 в 01:00 МСК"]

        session.get(TaskQueueORM, queue_id).is_private = True
        session.flush()
        revoked, discoverable = notification_views(session, uid, [update, queue], for_delivery=True)

    assert_revoked(revoked)
    assert discoverable["target"] == {"kind": "task_queue", "id": queue_id}


def test_repeated_queue_targets_load_once_even_outside_a_read_scope(work):
    queue_id = work["task"]["queue"]["queue_id"]
    rows = [notice("task_queue_access_request", queue_id=queue_id) for _ in range(5)]
    loaded_ids = []

    with db._session() as session:

        @event.listens_for(session, "loaded_as_persistent")
        def loaded(_session, row):
            if isinstance(row, TaskQueueORM):
                loaded_ids.append(row.queue_id)

        views = notification_views(session, work["member"].user_id, rows)

    assert [view["target"] for view in views] == [{"kind": "task_queue", "id": queue_id}] * 5
    assert loaded_ids == [queue_id]
