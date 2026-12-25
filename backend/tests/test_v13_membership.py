from datetime import datetime, timezone, timedelta
import pytest
from database import db, BlockORM
from models import Block
from domain_models import BlockApplicationORM, BlockRequestIntakeORM, MembershipORM
import membership


@pytest.fixture
def team(client, superuser, make_user):
    hr = make_user()
    master = make_user()
    u = make_user()
    db.create_block(Block(name="HR", master="", is_hr=True))
    db.create_block(Block(name="IT", master=""))
    cards = client.get("/api/blocks", headers=superuser.headers).json()
    ids = {b["name"]: b["block_id"] for b in cards}
    for bid, actor in [(ids["HR"], hr), (ids["IT"], master)]:
        r = client.put(
            f"/api/blocks/{bid}/leader",
            headers=superuser.headers,
            json={"user_id": actor.user_id, "expected_revision": 1},
        )
        assert r.status_code == 200, r.text
        assert r.json()["members"] == []
    return dict(hr=hr, master=master, user=u, ids=ids)


def join(client, u, bid):
    r = client.post("/api/block-requests", headers=u.headers, json={"block_id": bid})
    assert r.status_code == 200, r.text
    return r.json()


def command(client, r, cmd, u):
    return client.post(
        f"/api/block-requests/{r['request_id']}/{cmd}",
        headers=u.headers,
        json={"expected_revision": r["revision"]},
    )


def test_block_master_changes_only_local_category_in_both_directions(client, team):
    t = team
    bid = t["ids"]["IT"]
    req = join(client, t["user"], bid)
    hr = command(client, req, "hr-approve", t["hr"]).json()
    assert command(client, hr, "block-approve", t["master"]).status_code == 200
    master, member = t["master"], t["user"]
    card = client.get(f"/api/blocks/{bid}", headers=master.headers).json()
    path = f"/api/blocks/{bid}/members/{member.user_id}/category"
    data = {"expected_revision": card["revision"], "category": "member"}
    assert client.patch(path, headers=member.headers, json=data).status_code == 403
    assert client.patch(path, headers=t["hr"].headers, json=data).status_code == 403
    promoted = client.patch(path, headers=master.headers, json=data)
    assert promoted.status_code == 200, promoted.text
    assert promoted.json()["category"] == "member"
    assert client.patch(path, headers=master.headers, json=data).status_code == 409
    demoted = client.patch(path, headers=master.headers,
                           json={"expected_revision": promoted.json()["revision"], "category": "junior"})
    assert demoted.status_code == 200 and demoted.json()["category"] == "junior"
    assert db.get_user(member.user_id).category == "junior"


def test_master_appointment_exchanges_composition_with_the_former_master(client, team, superuser, make_user):
    t = team
    bid = t["ids"]["IT"]
    path = f"/api/blocks/{bid}"
    incoming, ordinary_deputy = t["user"], make_user()
    former_master = t["master"]
    for participant in (incoming, ordinary_deputy):
        application = join(client, participant, bid)
        application = command(client, application, "hr-approve", t["hr"]).json()
        assert command(client, application, "block-approve", former_master).status_code == 200

    before = client.get(path, headers=superuser.headers).json()
    assert {row["user"]["user_id"]: row["block_category"] for row in before["members"]} == {
        incoming.user_id: "junior", ordinary_deputy.user_id: "junior",
    }
    body = {"expected_revision": before["revision"], "user_id": incoming.user_id}
    promoted = client.put(path + "/leader", headers=superuser.headers, json=body)
    assert promoted.status_code == 200, promoted.text
    leader = promoted.json()["master"]
    assert leader["user"]["user_id"] == incoming.user_id
    assert client.put(path + "/leader", headers=superuser.headers, json=body).status_code == 409

    deputy = client.put(f"/api/role-assignments/{leader['role_assignment_id']}/deputies", headers=incoming.headers,
                        json={"expected_revision": leader["revision"], "user_ids": [ordinary_deputy.user_id]})
    assert deputy.status_code == 200, deputy.text
    direct = client.get(path, headers=superuser.headers).json()
    cards = client.get("/api/blocks", headers=superuser.headers).json()
    listed = next(row for row in cards if row["block_id"] == bid)
    for card in (promoted.json(), direct, listed):
        assert {row["user"]["user_id"]: row["block_category"] for row in card["members"]} == {
            former_master.user_id: "member", ordinary_deputy.user_id: "junior",
        }
    assert direct["master"]["deputy_user_ids"] == [ordinary_deputy.user_id]

    for person, expected in ((incoming, ["master"]), (former_master, ["member"]),
                             (ordinary_deputy, ["deputy_master", "member"])):
        response = client.get(f"/api/participants/{person.user_id}/participation", headers=superuser.headers)
        assert response.status_code == 200, response.text
        assert next(row for row in response.json()["blocks"] if row["block_id"] == bid)["roles"] == expected
    assert not db.is_block_member(incoming.user_id, "IT")
    assert db.is_block_member(former_master.user_id, "IT")
    with db._session() as session:
        old = session.query(MembershipORM).filter_by(user_id=incoming.user_id, block_id=bid).one()
        assert old.category == "junior" and old.left_at is not None
        assert session.query(MembershipORM).filter_by(user_id=former_master.user_id, block_id=bid, left_at=None).one().category == "member"

    replacement = client.put(path + "/leader", headers=superuser.headers,
                             json={"expected_revision": direct["revision"], "user_id": former_master.user_id})
    assert replacement.status_code == 200, replacement.text
    assert replacement.json()["master"]["deputy_user_ids"] == []
    assert {row["user"]["user_id"]: row["block_category"] for row in replacement.json()["members"]} == {
        incoming.user_id: "member", ordinary_deputy.user_id: "junior",
    }


def test_two_stage_join_and_idempotent_authorized_removal(client, team):
    t = team
    u = t["user"]
    bid = t["ids"]["IT"]
    r = join(client, u, bid)
    assert r["created_at"] == r["stage_entered_at"]
    assert command(client, r, "block-approve", t["master"]).status_code == 403
    r = command(client, r, "hr-approve", t["hr"]).json()
    assert r["state"] == "pending_block"
    r = command(client, r, "block-approve", t["master"]).json()
    assert r["state"] == "approved"
    card = client.get("/api/blocks/" + bid, headers=u.headers).json()
    assert card["members"][0]["user"]["user_id"] == u.user_id
    assert "view_tasks" in card["capabilities"]
    assert "leave_block" not in card["capabilities"]
    assert (
        client.post(
            "/api/blocks/" + bid + "/leave", headers=u.headers, json={}
        ).status_code
        == 403
    )
    assert (
        client.delete(
            "/api/blocks/" + bid + f"/members/{u.user_id}", headers=t["hr"].headers,
        ).status_code
        == 200
    )
    assert client.delete("/api/blocks/" + bid + f"/members/{u.user_id}", headers=t["hr"].headers).status_code == 200
    assert client.get("/api/blocks/" + bid, headers=u.headers).json()["members"] == []
    with db._session() as s:
        from database import NotificationORM

        assert (
            s.query(NotificationORM)
            .filter_by(user_id=t["master"].user_id, kind="block_left")
            .count()
            == 1
        )
        assert (
            s.query(MembershipORM)
            .filter_by(user_id=u.user_id, block_id=bid, left_at=None)
            .count()
            == 0
        )


def test_hr_reviewer_who_also_leads_the_block_receives_the_next_stage_notification(client, team, superuser):
    from database import NotificationORM

    block_id = team["ids"]["IT"]
    hr = team["hr"]
    card = client.get(f"/api/blocks/{block_id}", headers=superuser.headers).json()
    assert client.put(f"/api/blocks/{block_id}/leader", headers=superuser.headers,
                      json={"user_id": hr.user_id, "expected_revision": card["revision"]}).status_code == 200
    request = join(client, team["user"], block_id)
    reviewed = command(client, request, "hr-approve", hr)
    assert reviewed.status_code == 200
    assert reviewed.json()["state"] == "pending_block"
    assert "block_review_request" in reviewed.json()["capabilities"]
    assert not db.is_block_member(team["user"].user_id, "IT")
    with db._session() as s:
        assert s.query(NotificationORM).filter_by(user_id=hr.user_id, kind="block_request_pending_block").count() == 1
    assert command(client, reviewed.json(), "block-approve", hr).status_code == 200
    assert db.is_block_member(team["user"].user_id, "IT")


def test_hr_single_stage_and_hr_deputy_has_no_global_authority(
    client, team, make_user, superuser
):
    t = team
    r = join(client, t["user"], t["ids"]["HR"])
    result = command(client, r, "hr-approve", t["hr"])
    assert result.status_code == 200, result.text
    assert result.json()["state"] == "approved"
    assert command(client, result.json(), "block-approve", t["hr"]).status_code == 409
    # An independent HR-master assignment did not create ordinary HR membership.
    assert not db.is_block_member(t["hr"].user_id, "HR")


def test_hr_master_can_pause_and_reopen_only_new_block_applications(client, team, superuser):
    hr = team["hr"]
    user = team["user"]
    hr_block, it_block = team["ids"]["HR"], team["ids"]["IT"]
    path = "/api/block-request-intake"
    assert client.get(path, headers=user.headers).json() == {"paused": False, "revision": 1, "can_manage": False}
    assert client.get(path, headers=hr.headers).json()["can_manage"] is True
    with db._session() as s:
        assert s.get(BlockRequestIntakeORM, membership.INTAKE_ID) is None

    pending = join(client, user, it_block)
    pause = {"paused": True, "expected_revision": 1}
    for actor in (user, team["master"], superuser):
        assert client.put(path, headers=actor.headers, json=pause).status_code == 403
    stopped = client.put(path, headers=hr.headers, json=pause)
    assert stopped.json() == {"paused": True, "revision": 2, "can_manage": True}
    assert client.get(path, headers=user.headers).json()["paused"] is True
    refused = client.post("/api/block-requests", headers=user.headers, json={"block_id": hr_block})
    assert refused.status_code == 409 and refused.json()["detail"]["code"] == "block_requests_paused"
    assert join(client, user, it_block)["request_id"] == pending["request_id"]
    assert command(client, pending, "hr-approve", hr).json()["state"] == "pending_block"

    assert client.put(path, headers=hr.headers, json={"paused": False, "expected_revision": 1}).status_code == 409
    opened = client.put(path, headers=hr.headers, json={"paused": False, "expected_revision": 2})
    assert opened.json() == {"paused": False, "revision": 3, "can_manage": True}
    assert join(client, user, hr_block)["state"] == "pending_hr"


def test_substitution_boundary_and_new_stage_clock(
    client, team, superuser, monkeypatch
):
    t = team
    r = join(client, t["user"], t["ids"]["IT"])
    start = datetime.fromisoformat(r["stage_entered_at"])
    monkeypatch.setattr(
        membership, "now_dt", lambda: start + timedelta(hours=72, microseconds=-1)
    )
    assert command(client, r, "hr-approve", superuser).status_code == 403
    monkeypatch.setattr(membership, "now_dt", lambda: start + timedelta(hours=72))
    result = command(client, r, "hr-approve", superuser)
    assert result.status_code == 200, result.text
    r = result.json()
    assert datetime.fromisoformat(r["stage_entered_at"]) == start + timedelta(hours=72)
    assert command(client, r, "block-approve", superuser).status_code == 403
    monkeypatch.setattr(membership, "now_dt", lambda: start + timedelta(hours=144))
    assert command(client, r, "block-approve", superuser).json()["state"] == "approved"


def test_block_settings_revision_and_leader_without_membership(client, team, superuser):
    t = team
    bid = t["ids"]["IT"]
    r = client.patch(
        "/api/blocks/" + bid,
        headers=t["master"].headers,
        json={
            "expected_revision": 2,
            "description": {"format": "markdown", "body": "Description"},
        },
    )
    assert r.status_code == 200, r.text
    assert r.json()["revision"] == 3
    assert (
        client.patch(
            "/api/blocks/" + bid,
            headers=t["master"].headers,
            json={"expected_revision": 2, "community_url": "https://example.com"},
        ).status_code
        == 409
    )
    r = client.get("/api/blocks/" + bid, headers=t["master"].headers).json()
    assert r["master"]["user"]["user_id"] == t["master"].user_id and r["members"] == []
    assert "view_tasks" in r["capabilities"]


def visible_request(client, actor, request_id):
    items = client.get("/api/block-requests", headers=actor.headers).json()["items"]
    return next((r for r in items if r["request_id"] == request_id), None)


def test_rejection_reason_reaches_everyone_who_sees_the_request(client, team, make_user, superuser):
    """Decision 16: the applicant, the chair, the whole HR team and the block's leads read
    when and why a request was rejected; nobody else sees the request."""
    t = team
    hr_member, stranger = make_user(), make_user()
    joined = command(client, join(client, hr_member, t["ids"]["HR"]), "hr-approve", t["hr"])
    assert joined.json()["state"] == "approved"
    r = join(client, t["user"], t["ids"]["IT"])
    opened = visible_request(client, t["user"], r["request_id"])
    assert opened["decided_at"] is None and opened["decision_reason"] is None
    rejected = client.post(
        f"/api/block-requests/{r['request_id']}/reject",
        headers=t["hr"].headers,
        json={"expected_revision": r["revision"], "reason": "Набор в блок закрыт"},
    )
    assert rejected.status_code == 200, rejected.text
    for reader in (t["user"], superuser, t["hr"], hr_member, t["master"]):
        seen = visible_request(client, reader, r["request_id"])
        assert seen is not None, reader.user_id
        assert seen["decision_reason"] == "Набор в блок закрыт"
        assert seen["decided_at"] is not None
    assert visible_request(client, stranger, r["request_id"]) is None


def test_approval_has_a_date_but_no_reason(client, team):
    t = team
    r = command(client, join(client, t["user"], t["ids"]["HR"]), "hr-approve", t["hr"]).json()
    seen = visible_request(client, t["user"], r["request_id"])
    assert seen["state"] == "approved" and seen["decided_at"] and seen["decision_reason"] is None


def test_unchanged_category_is_not_a_new_revision(client, superuser, make_user):
    """A-ROL-12: saving the same category neither moves the revision nor writes the audit."""
    from database import AuditLogORM

    u = make_user()
    current = client.get(f"/api/participants/{u.user_id}/category", headers=superuser.headers).json()
    with db._session() as s:
        before = s.query(AuditLogORM).count()
    same = client.patch(
        f"/api/participants/{u.user_id}/category",
        headers=superuser.headers,
        json={"category": current["category"], "reason": "Проверка", "expected_revision": current["revision"]},
    )
    assert same.status_code == 200, same.text
    assert same.json()["revision"] == current["revision"]
    with db._session() as s:
        assert s.query(AuditLogORM).count() == before
    other = "activist" if current["category"] == "junior" else "junior"
    changed = client.patch(
        f"/api/participants/{u.user_id}/category",
        headers=superuser.headers,
        json={"category": other, "reason": "Проверка", "expected_revision": current["revision"]},
    )
    assert changed.status_code == 200 and changed.json()["revision"] == current["revision"] + 1
