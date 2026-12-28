"""Existing roles prevent new applications. A master's appointment resolves a pending one."""

import json
from datetime import datetime, timedelta

import pytest

from database import AuditLogORM, NotificationORM, db
from domain_models import BlockApplicationORM, MembershipORM, ScopeTenureORM
from errors import Conflict
from models import Block
import membership
from test_block_request_approvals import approve, visible


@pytest.fixture
def organization(client, superuser, make_user):
    for name, is_hr in (("HR", True), ("IT", False)):
        db.create_block(Block(name=name, master="", is_hr=is_hr))
    cards = {row["name"]: row for row in client.get("/api/blocks", headers=superuser.headers).json()}
    masters, deputies = {}, {}
    for name, card in cards.items():
        masters[name], deputies[name] = make_user(password=None), make_user(password=None)
        response = client.put(
            f"/api/blocks/{card['block_id']}/leader",
            headers=superuser.headers,
            json={"user_id": masters[name].user_id, "expected_revision": card["revision"]},
        )
        assert response.status_code == 200, response.text
        join_as_member(deputies[name], card["block_id"], "member", superuser)
        leader = response.json()["master"]
        response = client.put(
            f"/api/role-assignments/{leader['role_assignment_id']}/deputies",
            headers=masters[name].headers,
            json={"user_ids": [deputies[name].user_id], "expected_revision": leader["revision"]},
        )
        assert response.status_code == 200, response.text
    return {"cards": cards, "masters": masters, "deputies": deputies}


def request_join(client, actor, block):
    return client.post("/api/block-requests", headers=actor.headers, json={"block_id": block})


def test_hr_can_review_own_application_to_another_block(client, organization):
    actor = organization["masters"]["HR"]
    row = request_join(client, actor, "IT").json()
    assert "hr_review_request" in row["capabilities"]
    row = approve(client, row, "hr-approve", actor)
    assert row["state"] == "pending_block"
    assert "block_review_request" not in row["capabilities"]


def test_chair_can_substitute_on_own_application_after_each_wait(client, superuser, organization, monkeypatch):
    row = request_join(client, superuser, "IT").json()
    start = datetime.fromisoformat(row["stage_entered_at"])
    assert "hr_review_request" not in row["capabilities"]
    monkeypatch.setattr(membership, "now_dt", lambda: start + timedelta(hours=72))
    row = approve(client, row, "hr-approve", superuser)
    assert "block_review_request" not in row["capabilities"]
    monkeypatch.setattr(membership, "now_dt", lambda: start + timedelta(hours=144))
    row = approve(client, row, "block-approve", superuser)
    assert row["state"] == "approved"
    assert all(item["substitute"] for item in row["approvals"])


def side_effects():
    with db._session() as session:
        return {
            model.__tablename__: [
                tuple(getattr(row, column.name) for column in model.__table__.columns)
                for row in session.query(model).order_by(*model.__table__.primary_key.columns)
            ]
            for model in (BlockApplicationORM, NotificationORM, AuditLogORM, MembershipORM)
        }


def join_as_member(actor, block_id, category, chair):
    with db._session() as session:
        membership.set_membership(session, actor.user_id, block_id, True, chair.user_id, "Synthetic membership")
        session.flush()
        row = session.query(MembershipORM).filter_by(user_id=actor.user_id, block_id=block_id, left_at=None).one()
        row.category = category
        session.commit()


def assert_already_affiliated(response):
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "already_member"


@pytest.mark.parametrize("block_name", ["IT", "HR"])
@pytest.mark.parametrize("identifier", ["canonical", "legacy"])
@pytest.mark.parametrize("affiliation", ["master", "deputy", "junior", "member"])
def test_current_affiliation_rejects_without_side_effects(
    client, organization, superuser, make_user, block_name, identifier, affiliation
):
    block_id = organization["cards"][block_name]["block_id"]
    if affiliation in ("master", "deputy"):
        actor = organization["masters" if affiliation == "master" else "deputies"][block_name]
        with db._session() as session:
            count = session.query(MembershipORM).filter_by(user_id=actor.user_id, block_id=block_id).count()
            assert count == int(affiliation == "deputy")
    else:
        actor = make_user(password=None)
        join_as_member(actor, block_id, affiliation, superuser)
    before = side_effects()
    assert_already_affiliated(request_join(client, actor, block_id if identifier == "canonical" else block_name))
    assert side_effects() == before


def appoint_master(client, chair, card, actor):
    return client.put(
        f"/api/blocks/{card['block_id']}/leader",
        headers=chair.headers,
        json={"user_id": actor.user_id, "expected_revision": card["revision"]},
    )


@pytest.mark.parametrize(
    "block, stage", [("IT", "pending_hr"), ("IT", "pending_block"), ("HR", "pending_hr")]
)
def test_master_appointment_approves_only_the_matching_request_once(
    client, organization, superuser, make_user, block, stage
):
    actor = make_user(password=None, in_profcom=True)
    bid = organization["cards"][block]["block_id"]
    request = request_join(client, actor, bid).json()
    if stage == "pending_block":
        request = approve(client, request, "hr-approve", organization["masters"]["HR"])
    assert request["state"] == stage
    other_block = request_join(client, actor, "IT" if block == "HR" else "HR").json()
    other_person = request_join(client, make_user(password=None), bid).json()

    card = client.get(f"/api/blocks/{bid}", headers=superuser.headers).json()
    assigned = appoint_master(client, superuser, card, actor)
    assert assigned.status_code == 200, assigned.text
    assert assigned.json()["master"]["user"]["user_id"] == actor.user_id
    result = visible(client, actor, request["request_id"])
    assert result["state"] == "approved" and result["revision"] == request["revision"] + 1
    assert result["capabilities"] == [] and result["substitute_available_at"] is None
    assert result["decided_at"]
    assert result["approvals"][:-1] == request["approvals"]
    last = result["approvals"][-1]
    assert last["stage"] == "master_assignment" and not last["substitute"]
    assert last["actor"]["user_id"] == superuser.user_id and last["at"] == result["decided_at"]
    for untouched in (other_block, other_person):
        current = visible(client, superuser, untouched["request_id"])
        assert current["state"] == "pending_hr" and current["revision"] == untouched["revision"]

    # Neither a late reviewer nor a second appointment may decide this request again.
    late = client.post(
        f"/api/block-requests/{request['request_id']}/block-approve", headers=actor.headers,
        json={"expected_revision": result["revision"]},
    )
    assert late.status_code == 409
    assert appoint_master(client, superuser, assigned.json(), actor).status_code == 200
    assert visible(client, actor, request["request_id"]) == result
    assert_already_affiliated(request_join(client, actor, bid))
    with db._session() as session:
        assert not session.query(MembershipORM).filter_by(user_id=actor.user_id, block_id=bid).count()
        notice = session.query(NotificationORM).filter_by(
            user_id=actor.user_id, kind="block_request_approved"
        ).one()
        assert json.loads(notice.payload_json)["request_id"] == request["request_id"]


@pytest.mark.parametrize("command", [None, "withdraw", "reject"])
def test_appointment_without_a_pending_request_preserves_request_history(
    client, organization, superuser, make_user, command
):
    actor = make_user(password=None)
    bid = organization["cards"]["IT"]["block_id"]
    if command:
        pending = request_join(client, actor, bid).json()
        reviewer = actor if command == "withdraw" else organization["masters"]["HR"]
        approve(client, pending, command, reviewer)
    card = client.get(f"/api/blocks/{bid}", headers=superuser.headers).json()
    before = side_effects()[BlockApplicationORM.__tablename__]
    assert appoint_master(client, superuser, card, actor).status_code == 200
    assert side_effects()[BlockApplicationORM.__tablename__] == before
    with db._session() as session:
        assert not session.query(NotificationORM).filter_by(
            user_id=actor.user_id, kind="block_request_approved"
        ).count()


@pytest.mark.parametrize(
    "error", ["revision_conflict", "profcom_membership_required", "delivery_test_failure"]
)
def test_failed_master_appointment_leaves_the_application_pending(
    client, organization, superuser, make_user, monkeypatch, error
):
    actor = make_user(password=None, in_profcom=error != "profcom_membership_required")
    bid = organization["cards"]["IT"]["block_id"]
    pending = request_join(client, actor, bid).json()
    card = client.get(f"/api/blocks/{bid}", headers=superuser.headers).json()
    before = side_effects()

    def fail_after_approval(session, recipient, kind, payload, event_key):
        assert kind == "block_request_approved" and recipient == actor.user_id
        assert session.get(BlockApplicationORM, pending["request_id"]).state == "approved"
        raise Conflict("Synthetic failure after approving the application", "delivery_test_failure")

    if error == "delivery_test_failure":
        monkeypatch.setattr("profile_features.collect_delivery_event", fail_after_approval)

    sent = {**card, "revision": card["revision"] + 1} if error == "revision_conflict" else card
    denied = appoint_master(client, superuser, sent, actor)
    assert denied.status_code == 409 and denied.json()["detail"]["code"] == error
    assert side_effects() == before
    assert visible(client, actor, pending["request_id"]) == pending
    assert client.get(f"/api/blocks/{bid}", headers=superuser.headers).json() == card


def test_deputy_appointment_keeps_the_regular_approval_workflow(
    client, organization, superuser, make_user
):
    actor = make_user(password=None)
    block_id = organization["cards"]["IT"]["block_id"]
    application = request_join(client, actor, block_id)
    assert application.status_code == 200, application.text
    card = client.get(f"/api/blocks/{block_id}", headers=superuser.headers).json()
    leader = card["master"]
    changed = client.put(
        f"/api/role-assignments/{leader['role_assignment_id']}/deputies",
        headers=organization["masters"]["IT"].headers,
        json={"user_ids": [actor.user_id], "expected_revision": leader["revision"]},
    )
    assert changed.status_code == 409
    assert changed.json()["detail"]["code"] == "block_membership_required"
    assert not db.is_block_master_deputy(actor.user_id, "IT")
    request = approve(client, application.json(), "hr-approve", organization["masters"]["HR"])
    denied = client.put(
        f"/api/role-assignments/{leader['role_assignment_id']}/deputies",
        headers=superuser.headers,
        json={"user_ids": [actor.user_id], "expected_revision": leader["revision"]},
    )
    assert denied.status_code == 409
    request = approve(client, request, "block-approve", organization["masters"]["IT"])
    assert request["state"] == "approved"
    assert [entry["stage"] for entry in request["approvals"]] == ["hr", "block"]
    assigned = client.put(
        f"/api/role-assignments/{leader['role_assignment_id']}/deputies",
        headers=organization["masters"]["IT"].headers,
        json={"user_ids": [actor.user_id], "expected_revision": leader["revision"]},
    )
    assert assigned.status_code == 200
    assert db.is_block_master_deputy(actor.user_id, "IT")
    with db._session() as session:
        row = session.query(MembershipORM).filter_by(user_id=actor.user_id, block_id=block_id).one()
        assert row.left_at is None and row.category == "junior"


@pytest.mark.parametrize("state", ["pending_hr", "pending_block"])
def test_outsider_pending_application_remains_idempotent(client, organization, make_user, state):
    actor = make_user(password=None)
    application = request_join(client, actor, organization["cards"]["IT"]["block_id"])
    assert application.status_code == 200, application.text
    if state == "pending_block":
        application = client.post(
            f"/api/block-requests/{application.json()['request_id']}/hr-approve",
            headers=organization["masters"]["HR"].headers,
            json={"expected_revision": application.json()["revision"]},
        )
        assert application.status_code == 200, application.text
        application = client.get("/api/block-requests", headers=actor.headers)
        assert application.status_code == 200, application.text
        expected = application.json()["items"][0]
    else:
        expected = application.json()
    before = side_effects()
    repeated = request_join(client, actor, "IT")
    assert repeated.status_code == 200, repeated.text
    assert repeated.json() == expected
    assert side_effects() == before


@pytest.mark.parametrize("category", ["junior", "member"])
def test_left_member_can_rejoin_without_losing_established_category(
    client, organization, superuser, make_user, category
):
    actor = make_user(password=None)
    block_id = organization["cards"]["IT"]["block_id"]
    join_as_member(actor, block_id, category, superuser)
    left = client.delete(f"/api/blocks/{block_id}/members/{actor.user_id}", headers=superuser.headers)
    assert left.status_code == 200, left.text
    with db._session() as session:
        previous = session.query(MembershipORM).filter_by(user_id=actor.user_id, block_id=block_id).one()
        previous_id, left_at = previous.membership_id, previous.left_at
        assert left_at is not None
    application = request_join(client, actor, block_id)
    assert application.status_code == 200, application.text
    for command, reviewer in (("hr-approve", organization["masters"]["HR"]),
                              ("block-approve", organization["masters"]["IT"])):
        application = client.post(
            f"/api/block-requests/{application.json()['request_id']}/{command}",
            headers=reviewer.headers, json={"expected_revision": application.json()["revision"]},
        )
        assert application.status_code == 200, application.text
    assert application.json()["state"] == "approved"
    with db._session() as session:
        current = session.query(MembershipORM).filter_by(user_id=actor.user_id, block_id=block_id, left_at=None).one()
        assert current.category == category and current.membership_id != previous_id
        assert session.get(MembershipORM, previous_id).left_at == left_at


@pytest.mark.parametrize("former_role", ["master", "deputy"])
def test_former_master_and_deputy_keep_membership(
    client, organization, superuser, make_user, former_role
):
    actor = organization["masters" if former_role == "master" else "deputies"]["IT"]
    block_id = organization["cards"]["IT"]["block_id"]
    card = client.get(f"/api/blocks/{block_id}", headers=superuser.headers).json()
    if former_role == "master":
        replacement = make_user(password=None)
        changed = client.put(
            f"/api/blocks/{block_id}/leader", headers=superuser.headers,
            json={"user_id": replacement.user_id, "expected_revision": card["revision"]},
        )
    else:
        leader = card["master"]
        changed = client.put(
            f"/api/role-assignments/{leader['role_assignment_id']}/deputies",
            headers=organization["masters"]["IT"].headers,
            json={"user_ids": [], "expected_revision": leader["revision"]},
        )
    assert changed.status_code == 200, changed.text
    with db._session() as session:
        history = session.query(ScopeTenureORM).filter_by(user_id=actor.user_id, scope_kind="block", scope_id="IT").all()
        assert history and all(row.ended_at is not None for row in history)
    application = request_join(client, actor, block_id)
    assert_already_affiliated(application)
    with db._session() as session:
        assert session.query(MembershipORM).filter_by(user_id=actor.user_id, block_id=block_id, left_at=None).one().category == "member"


@pytest.mark.parametrize("actor_kind", ["chair", "other_block_master", "other_block_deputy"])
def test_global_rights_and_other_block_roles_do_not_imply_affiliation(
    client, organization, superuser, actor_kind
):
    actor = superuser if actor_kind == "chair" else organization[
        "masters" if actor_kind == "other_block_master" else "deputies"
    ]["IT"]
    application = request_join(client, actor, organization["cards"]["HR"]["block_id"])
    assert application.status_code == 200, application.text
    assert application.json()["state"] == "pending_hr"


@pytest.mark.parametrize("block_name", ["IT", "HR"])
def test_hr_deputy_reads_and_approves_hr_stage_after_joining(
    client, organization, make_user, block_name
):
    actor = organization["deputies"]["HR"]
    with db._session() as session:
        assert session.query(MembershipORM).filter_by(user_id=actor.user_id, left_at=None).count() == 1
    application = request_join(client, make_user(password=None), organization["cards"][block_name]["block_id"])
    assert application.status_code == 200, application.text
    application = application.json()
    visible = client.get("/api/block-requests", headers=actor.headers)
    assert visible.status_code == 200, visible.text
    visible = next(row for row in visible.json()["items"] if row["request_id"] == application["request_id"])
    assert "hr_review_request" in visible["capabilities"]
    assert "view_block_requests" in client.get("/api/session", headers=actor.headers).json()["capabilities"]
    approved = client.post(
        f"/api/block-requests/{application['request_id']}/hr-approve", headers=actor.headers,
        json={"expected_revision": application["revision"]},
    )
    assert approved.status_code == 200, approved.text
    assert approved.json()["state"] == ("approved" if block_name == "HR" else "pending_block")
    if block_name == "IT":
        before = side_effects()
        denied = client.post(
            f"/api/block-requests/{application['request_id']}/block-approve", headers=actor.headers,
            json={"expected_revision": approved.json()["revision"]},
        )
        assert denied.status_code == 403, denied.text
        assert side_effects() == before


@pytest.mark.parametrize(
    "role, expected",
    [("chair", True), ("chair_deputy", True), ("hr_master", True), ("hr_deputy", True),
     ("block_master", True), ("block_deputy", True), ("hr_member", False), ("outsider", False)],
)
def test_request_navigation_capability_follows_current_service_roles(
    client, organization, superuser, make_user, role, expected
):
    if role == "chair":
        actor = superuser
    elif role in ("hr_master", "block_master", "hr_deputy", "block_deputy"):
        actor = organization["masters" if role.endswith("master") else "deputies"][
            "HR" if role.startswith("hr_") else "IT"
        ]
    else:
        actor = make_user(password=None)
        if role == "chair_deputy":
            leadership = client.get("/api/leadership", headers=superuser.headers).json()
            assigned = client.put(
                "/api/leadership/deputies", headers=superuser.headers,
                json={"user_ids": [actor.user_id], "expected_revision": leadership["revision"]},
            )
            assert assigned.status_code == 200, assigned.text
        elif role == "hr_member":
            join_as_member(actor, organization["cards"]["HR"]["block_id"], "member", superuser)
    session = client.get("/api/session", headers=actor.headers)
    assert session.status_code == 200, session.text
    assert ("view_block_requests" in session.json()["capabilities"]) is expected


def test_ordinary_hr_membership_does_not_grant_hr_approval(
    client, organization, superuser, make_user
):
    actor = make_user(password=None)
    join_as_member(actor, organization["cards"]["HR"]["block_id"], "member", superuser)
    application = request_join(client, make_user(password=None), organization["cards"]["IT"]["block_id"])
    assert application.status_code == 200, application.text
    before = side_effects()
    denied = client.post(
        f"/api/block-requests/{application.json()['request_id']}/hr-approve", headers=actor.headers,
        json={"expected_revision": application.json()["revision"]},
    )
    assert denied.status_code == 403, denied.text
    assert side_effects() == before


def test_assigned_block_hr_can_apply_but_cannot_approve_the_application(
    client, organization, superuser, make_user
):
    actor = make_user(password=None)
    block_id = organization["cards"]["IT"]["block_id"]
    card = client.get(f"/api/blocks/{block_id}", headers=superuser.headers).json()
    assigned = client.put(
        f"/api/blocks/{block_id}/hr", headers=superuser.headers,
        json={"user_id": actor.user_id, "expected_revision": card["revision"]},
    )
    assert assigned.status_code == 200, assigned.text
    assert assigned.json()["hr"]["user_id"] == actor.user_id
    with db._session() as session:
        assert not session.query(MembershipORM).filter_by(user_id=actor.user_id, block_id=block_id).count()
    application = request_join(client, actor, block_id)
    assert application.status_code == 200, application.text
    before = side_effects()
    denied = client.post(
        f"/api/block-requests/{application.json()['request_id']}/hr-approve", headers=actor.headers,
        json={"expected_revision": application.json()["revision"]},
    )
    assert denied.status_code == 403, denied.text
    assert side_effects() == before
