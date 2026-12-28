import json

import pytest

from conftest import admit_to_block
from database import db, RoleAssignmentORM, UserORM
from domain_models import AccountArchiveORM, FormerContactORM, ScopeTenureORM
from models import Block
from test_hr_tracker_edit import hr_roles  # noqa: F401
from test_v13_tracker import work


def ok(response):
    assert response.status_code == 200, response.text
    return response.json()


def test_restore_removes_legacy_live_roles_and_preserves_personal_history(client, work, superuser):
    import auth
    from sqlalchemy import text
    from database import engine
    from registration import now
    from test_tracker_queues import legacy_queue

    person = work["master"]
    uid = person.user_id
    headers = superuser.headers
    queue = legacy_queue(client, person, private=True)
    award = ok(client.post("/api/achievements", headers=headers, json={"title": "Synthetic", "scope_kind": "global"}))
    grant = ok(client.post(f"/api/achievements/{award['achievement_id']}/grant", headers=headers,
                           json={"expected_revision": award["revision"], "user_id": uid}))
    # A legacy archive may have disabled only sign-in, leaving working role rows.
    db.create_block(Block(name="Another", master="", arr_of_human=[uid]))
    with db._session() as session:
        person_row = session.get(UserORM, uid)
        person_row.account_state = "archived"
        person_row.pgas_admin = person_row.admin = person_row.super_user = True
        session.add(AccountArchiveORM(user_id=uid, archived_at=now(), reason="Legacy",
                                      snapshot_json=json.dumps({"in_profcom": True})))
        session.commit()
    with engine.begin() as connection:
        connection.execute(text("UPDATE task_queues SET owner_user_id=:uid WHERE queue_id=:qid"),
                           {"uid": uid, "qid": queue["queue_id"]})
    ok(client.post(f"/api/accounts/{uid}/restore", headers=headers, json={}))
    renewed = {"Authorization": "Bearer " + auth.create_access_token(uid)}
    info = ok(client.get("/api/session", headers=renewed))
    assert not info["assignments"]
    assert not db.is_block_master(uid, "IT")
    assert not db.is_block_member(uid, "Another")
    assert client.get("/api/task-queues/" + queue["queue_id"], headers=renewed).status_code == 403
    restored = db.get_user(uid)
    assert not restored.admin and not restored.super_user and not restored.pgas_admin
    assert restored.category == "activist"
    assert ok(client.get("/api/profile/me", headers=renewed))["email"] == person.email
    awards = ok(client.get(f"/api/profiles/{uid}/achievements", headers=renewed))
    assert [row["grant_id"] for row in awards["items"]] == [grant["grant_id"]]


def leader_context(client, chair, work, kind):
    sid = work["season"]["season_id"]
    if kind == "block":
        path, field = f"/api/blocks/{work['block']['block_id']}", "master"
    else:
        event = ok(client.post("/api/events", headers=chair.headers,
            json={"season_id": sid, "title": "Restore event", "description": ""}))
        event = ok(client.put(f"/api/events/{event['event_id']}/leaders", headers=chair.headers,
            json={"expected_revision": event["revision"], "user_ids": [work["master"].user_id]}))
        if kind == "event":
            path = f"/api/events/{event['event_id']}"
        else:
            sub = ok(client.post(f"/api/events/{event['event_id']}/subevents", headers=chair.headers,
                json={"title": "Restore team", "description": ""}))
            ok(client.put(f"/api/subevents/{sub['subevent_id']}/leaders", headers=chair.headers,
                json={"expected_revision": sub["revision"], "user_ids": [work["master"].user_id]}))
            path = f"/api/subevents/{sub['subevent_id']}"
        field = "leaders"
    def current():
        data = ok(client.get(path, headers=chair.headers))
        return data[field] if field == "master" else next(iter(data[field]), None)
    return current


@pytest.mark.parametrize("kind", ["block", "event", "subevent"])
def test_archive_invalidates_deputy_form_restore_keeps_the_current_roster(client, work, superuser, make_user, kind):
    deputy, other = make_user(password=None), make_user(password=None)
    if kind == "block":
        admit_to_block(work["block"]["block_id"], deputy.user_id, other.user_id)
    current = leader_context(client, superuser, work, kind)
    principal = current()
    ok(client.put(f"/api/role-assignments/{principal['role_assignment_id']}/deputies", headers=superuser.headers,
        json={"expected_revision": principal["revision"], "user_ids": [deputy.user_id, other.user_id]}))
    before_archive = current()["revision"]
    ok(client.post(f"/api/accounts/{deputy.user_id}/archive", headers=superuser.headers, json={"reason": "Synthetic leave"}))
    archived_revision = current()["revision"]
    assert archived_revision > before_archive
    ok(client.post(f"/api/accounts/{deputy.user_id}/restore", headers=superuser.headers, json={"master_conflicts": []}))
    assert current()["revision"] == archived_revision
    stale = client.put(f"/api/role-assignments/{principal['role_assignment_id']}/deputies", headers=superuser.headers,
        json={"expected_revision": before_archive, "user_ids": [other.user_id]})
    assert stale.status_code == 409, stale.text
    assert current()["deputy_user_ids"] == [other.user_id]


@pytest.mark.parametrize("kind", ["block", "event", "subevent"])
def test_restoring_principal_never_reinstates_deputies(client, work, superuser, make_user, kind):
    deputy, other = make_user(password=None), make_user(password=None)
    if kind == "block":
        admit_to_block(work["block"]["block_id"], deputy.user_id, other.user_id)
    current = leader_context(client, superuser, work, kind)
    principal = current()
    ok(client.put(f"/api/role-assignments/{principal['role_assignment_id']}/deputies", headers=superuser.headers,
        json={"expected_revision": principal["revision"], "user_ids": [deputy.user_id, other.user_id]}))
    for actor in (work["master"], deputy):
        ok(client.post(f"/api/accounts/{actor.user_id}/archive", headers=superuser.headers, json={"reason": "Synthetic leave"}))
    ok(client.post(f"/api/accounts/{work['master'].user_id}/restore", headers=superuser.headers, json={"master_conflicts": []}))
    assert current() is None
    ok(client.post(f"/api/accounts/{deputy.user_id}/restore", headers=superuser.headers, json={}))
    assert current() is None
    with db._session() as session:
        for actor in (work["master"], deputy, other):
            assert session.query(RoleAssignmentORM).filter_by(user_id=actor.user_id).count() == 0


def test_old_master_gets_neither_renamed_nor_reused_block(client, work, superuser, make_user):
    uid, bid = work["master"].user_id, work["block"]["block_id"]
    ok(client.post(f"/api/accounts/{uid}/archive", headers=superuser.headers, json={"reason": "Synthetic leave"}))
    card = ok(client.get(f"/api/blocks/{bid}", headers=superuser.headers))
    card = ok(client.patch(f"/api/blocks/{bid}", headers=superuser.headers,
        json={"expected_revision": card["revision"], "name": "Renamed source"}))
    db.create_block(Block(name="IT", master=""))
    replacement = make_user(password=None)
    ok(client.put(f"/api/blocks/{bid}/leader", headers=superuser.headers,
        json={"expected_revision": card["revision"], "user_id": replacement.user_id}))
    ok(client.post(f"/api/accounts/{uid}/restore", headers=superuser.headers, json={}))
    assert ok(client.get(f"/api/blocks/{bid}", headers=superuser.headers))["master"]["user"]["user_id"] == replacement.user_id
    reused = ok(client.get("/api/blocks/IT", headers=superuser.headers))
    assert reused["master"] is None and reused["block_id"] != bid


@pytest.mark.parametrize("occupied", [False, True])
def test_restore_without_profcom_membership_skips_legacy_master_and_deputies(
    client, work, superuser, make_user, occupied
):
    former = work["master"]
    path = "/api/blocks/" + work["block"]["block_id"]
    chair = superuser.headers
    leader = ok(client.get(path, headers=chair))["master"]
    deputy = make_user(in_profcom=False)
    admit_to_block(work["block"]["block_id"], deputy.user_id)
    ok(client.put(f"/api/role-assignments/{leader['role_assignment_id']}/deputies",
                  headers=former.headers, json={"user_ids": [deputy.user_id], "expected_revision": leader["revision"]}))
    account = f"/api/accounts/{former.user_id}"
    ok(client.post(account + "/archive", headers=chair, json={"reason": "Synthetic archive"}))
    with db._session() as session:
        archive = session.get(AccountArchiveORM, former.user_id)
        snapshot = json.loads(archive.snapshot_json)
        snapshot["in_profcom"] = False
        ids = {role["role_assignment_id"] for role in snapshot["roles"] if role["scope_kind"] == "block"}
        assert len(ids) == 2
        archive.snapshot_json = json.dumps(snapshot)
        session.commit()
    if occupied:
        card = ok(client.get(path, headers=chair))
        ok(client.put(path + "/leader", headers=chair, json={
            "user_id": make_user(in_profcom=True).user_id, "expected_revision": card["revision"],
        }))
    before = ok(client.get(path, headers=chair))["master"]
    archived = ok(client.get("/api/accounts/archive", headers=chair))["items"]
    assert next(item for item in archived if item["user_id"] == former.user_id)["master_conflicts"] == []
    restored = ok(client.post(account + "/restore", headers=chair, json={"master_conflicts": []}))
    assert restored["account_state"] == "active"
    assert set(restored["skipped_assignment_ids"]) == ids
    assert not db.get_contact(former.user_id).in_profcom
    assert ok(client.get(path, headers=chair))["master"] == before
    assert not db.is_block_master_deputy(deputy.user_id, "IT")


def test_legacy_archive_restores_without_mapping_or_any_role(client, work, superuser):
    uid, bid = work["master"].user_id, work["block"]["block_id"]
    ok(client.post(f"/api/accounts/{uid}/archive", headers=superuser.headers, json={"reason": "Synthetic leave"}))
    with db._session() as session:
        archive = session.get(AccountArchiveORM, uid)
        value = json.loads(archive.snapshot_json)
        role = next(role for role in value["roles"] if role["role"] == "master")
        role.pop("scope_block_id");role["scope_id"] = "Unproved legacy label"
        identity = role["role_assignment_id"]
        archive.snapshot_json = json.dumps(value);session.commit()
    for obsolete in (
        {"block_scope_mappings": [{"role_assignment_id": identity, "block_id": bid}]},
        {"master_conflicts": [{"block_id": bid, "keep_user_id": uid}]},
    ):
        rejected = client.post(f"/api/accounts/{uid}/restore", headers=superuser.headers, json=obsolete)
        assert rejected.status_code == 422
        assert db.get_user(uid).account_state == "archived"
    restored = ok(client.post(f"/api/accounts/{uid}/restore", headers=superuser.headers, json={}))
    assert identity in restored["skipped_assignment_ids"]
    assert ok(client.get(f"/api/blocks/{bid}", headers=superuser.headers))["master"] is None


def test_automatic_former_card_is_unique_and_revisioned_without_overwriting_editor(client, superuser, make_user):
    actor = make_user(password=None)
    ok(client.post(f"/api/accounts/{actor.user_id}/archive", headers=superuser.headers, json={"reason": "Synthetic leave"}))
    cards = ok(client.get("/api/contacts/archive", headers=superuser.headers))["items"]
    assert len(cards) == 1 and cards[0]["revision"] == 1
    old = cards[0]
    fields = {key: old[key] for key in ("surname", "name", "patronymic", "vk", "tg")}
    url = f"/api/contacts/archive/{old['contact_id']}"
    assert client.patch(url, headers=superuser.headers, json=fields).status_code == 422
    assert client.patch(url, headers=superuser.headers,
        json={**fields, "phone": "hidden", "expected_revision": old["revision"]}).status_code == 422
    edited = ok(client.patch(url, headers=superuser.headers,
        json={**fields, "tg": "@edited_contact", "expected_revision": old["revision"]}))
    assert edited["revision"] == 2
    assert client.patch(url, headers=superuser.headers, json={**fields, "expected_revision": 1}).status_code == 409
    ok(client.post(f"/api/accounts/{actor.user_id}/restore", headers=superuser.headers, json={"master_conflicts": []}))
    ok(client.post(f"/api/accounts/{actor.user_id}/archive", headers=superuser.headers, json={"reason": "Synthetic second leave"}))
    cards = ok(client.get("/api/contacts/archive", headers=superuser.headers))["items"]
    assert len(cards) == 1 and cards[0]["tg"] == edited["tg"] == "@edited_contact" and cards[0]["revision"] == 2


def test_rename_never_binds_an_unproved_legacy_snapshot_by_name(client, work, superuser):
    uid, bid = work["master"].user_id, work["block"]["block_id"]
    ok(client.post(f"/api/accounts/{uid}/archive", headers=superuser.headers, json={"reason": "Synthetic legacy"}))
    with db._session() as session:
        row = session.get(AccountArchiveORM, uid)
        value = json.loads(row.snapshot_json)
        for role in value["roles"]:
            role.pop("scope_block_id", None)
        row.snapshot_json = json.dumps(value)
        tenures_before = [(row.tenure_id, row.scope_id, row.started_at, row.ended_at) for row in session.query(ScopeTenureORM)]
        session.commit()
    card = ok(client.get(f"/api/blocks/{bid}", headers=superuser.headers))
    ok(client.patch(f"/api/blocks/{bid}", headers=superuser.headers,
        json={"expected_revision": card["revision"], "name": "Renamed without guessed provenance"}))
    with db._session() as session:
        roles = json.loads(session.get(AccountArchiveORM, uid).snapshot_json)["roles"]
        assert all(role["scope_id"] == "IT" and "scope_block_id" not in role for role in roles)
        assert [(row.tenure_id, row.scope_id, row.started_at, row.ended_at) for row in session.query(ScopeTenureORM)] == tenures_before
    ok(client.post(f"/api/accounts/{uid}/restore", headers=superuser.headers, json={}))
    assert not db.is_block_master(uid, "Renamed without guessed provenance")


def test_only_chair_archives_a_sitting_deputy_both_can_restore_an_activist(client, superuser, make_user):
    """PE-01: deputies share account archive/restore, but never change who the deputies are."""
    first, second, member = (make_user(in_profcom=True) for _ in range(3))
    lead = ok(client.get("/api/leadership", headers=superuser.headers))
    ok(client.put("/api/leadership/deputies", headers=superuser.headers,
        json={"user_ids": [first.user_id, second.user_id], "expected_revision": lead["revision"]}))
    deputies = lambda: [p["user_id"] for p in ok(client.get("/api/leadership", headers=superuser.headers))["deputies"]]
    for target in (second, first):
        denied = client.post(f"/api/accounts/{target.user_id}/archive", headers=first.headers, json={"reason": "probe"})
        assert denied.status_code == 403 and denied.json()["detail"]["code"] == "leadership_change_forbidden", denied.text
    assert sorted(deputies()) == sorted([first.user_id, second.user_id])
    assert client.get("/api/session", headers=second.headers).status_code == 200
    # Ordinary accounts stay within the deputies' archive rights.
    ok(client.post(f"/api/accounts/{member.user_id}/archive", headers=first.headers, json={"reason": "Synthetic leave"}))
    ok(client.post(f"/api/accounts/{member.user_id}/restore", headers=first.headers, json={"master_conflicts": []}))
    ok(client.post(f"/api/accounts/{second.user_id}/archive", headers=superuser.headers, json={"reason": "Synthetic leave"}))
    assert deputies() == [first.user_id]
    ok(client.post(f"/api/accounts/{second.user_id}/restore", headers=first.headers, json={}))
    assert deputies() == [first.user_id]
    assert db.get_user(second.user_id).category == "activist"


def test_category_reads_name_the_archive_right_per_target(client, superuser, make_user):
    """PE-01: the directory hides archiving where the server refuses it, in both read shapes."""
    deputy, member = make_user(in_profcom=True), make_user(in_profcom=True)
    lead = ok(client.get("/api/leadership", headers=superuser.headers))
    ok(client.put("/api/leadership/deputies", headers=superuser.headers,
        json={"user_ids": [deputy.user_id], "expected_revision": lead["revision"]}))
    people = [superuser.user_id, deputy.user_id, member.user_id]
    def archivable(viewer):
        items = ok(client.get("/api/participants/categories", headers=viewer.headers,
            params={"user_ids": ",".join(map(str, people))}))["items"]
        for item in items:
            assert ok(client.get(f"/api/participants/{item['user_id']}/category", headers=viewer.headers)) == item
        return {item["user_id"] for item in items if "archive_account" in item["capabilities"]}
    assert archivable(superuser) == {deputy.user_id, member.user_id}
    assert archivable(deputy) == {member.user_id}
    assert archivable(member) == set()


PE01_ROLES = ["chair", "chair_deputy", "hr_master", "hr_deputy", "block_master", "member", "outsider"]


def deputy_ids(client, chair):
    return sorted(p["user_id"] for p in ok(client.get("/api/leadership", headers=chair.headers))["deputies"])


def make_deputies(client, chair, users):
    lead = ok(client.get("/api/leadership", headers=chair.headers))
    ok(client.put("/api/leadership/deputies", headers=chair.headers,
        json={"user_ids": [u.user_id for u in users], "expected_revision": lead["revision"]}))


def account_state(uid):
    with db._session() as session:
        return session.get(UserORM, uid).account_state


@pytest.mark.parametrize("role", PE01_ROLES)
def test_only_chair_archives_a_deputy_restore_does_not_change_leadership(client, work, superuser, make_user, hr_roles, role):
    """Restore always returns an ordinary activist, so a deputy can now perform it."""
    deputy, target, ordinary = (make_user(in_profcom=True) for _ in range(3))
    make_deputies(client, superuser, [deputy, target])
    people = {"chair": superuser, "chair_deputy": deputy, "hr_master": hr_roles["master"], "hr_deputy": hr_roles["deputy"],
              "block_master": work["master"], "member": work["member"], "outsider": work["outside"]}
    actor, chair = people[role], role == "chair"
    both = sorted([deputy.user_id, target.user_id])

    # Self: the chair transfers the post first; a deputy and everyone else are refused.
    self_archive = client.post(f"/api/accounts/{actor.user_id}/archive", headers=actor.headers, json={"reason": "probe"})
    if chair:
        assert self_archive.status_code == 409 and self_archive.json()["detail"]["code"] == "chair_transfer_required"
    else:
        assert self_archive.status_code == 403, self_archive.text
        if role == "chair_deputy":
            assert self_archive.json()["detail"]["code"] == "leadership_change_forbidden"
    assert account_state(actor.user_id) == "active" and deputy_ids(client, superuser) == both

    # A temporary password for a deputy is refused to everyone (the deputy changes their own).
    reset = client.post(f"/api/accounts/{target.user_id}/temporary-password", headers=actor.headers)
    assert reset.status_code == 403, reset.text

    archived = client.post(f"/api/accounts/{target.user_id}/archive", headers=actor.headers, json={"reason": "Synthetic leave"})
    if chair:
        ok(archived)
    else:
        assert archived.status_code == 403, archived.text
        if role == "chair_deputy":
            assert archived.json()["detail"]["code"] == "leadership_change_forbidden"
        assert account_state(target.user_id) == "active" and deputy_ids(client, superuser) == both
        assert client.get("/api/session", headers=target.headers).status_code == 200
        ok(client.post(f"/api/accounts/{target.user_id}/archive", headers=superuser.headers, json={"reason": "Synthetic leave"}))
    assert deputy_ids(client, superuser) == [deputy.user_id]
    ok(client.post(f"/api/accounts/{ordinary.user_id}/archive", headers=superuser.headers, json={"reason": "Synthetic leave"}))

    # The archive listing names the restore right per account.
    listing = client.get("/api/accounts/archive", headers=actor.headers)
    if role in ("chair", "chair_deputy"):
        caps = {i["user_id"]: i["capabilities"] for i in ok(listing)["items"]}
        assert "restore_account" in caps[target.user_id]
        assert caps[ordinary.user_id] == ["restore_account"]
    else:
        assert listing.status_code == 403, listing.text

    restored = client.post(f"/api/accounts/{target.user_id}/restore", headers=actor.headers, json={"master_conflicts": []})
    if role in ("chair", "chair_deputy"):
        ok(restored)
        assert account_state(target.user_id) == "active"
    else:
        assert restored.status_code == 403
        assert account_state(target.user_id) == "archived"
    assert deputy_ids(client, superuser) == [deputy.user_id]


def test_restore_no_longer_offers_master_or_chair_deputy_seats(client, work, superuser, make_user):

    deputy, master, bid = make_user(in_profcom=True), work["master"], work["block"]["block_id"]
    make_deputies(client, superuser, [deputy, master])
    ok(client.post(f"/api/accounts/{master.user_id}/archive", headers=superuser.headers, json={"reason": "Synthetic leave"}))
    card = ok(client.get(f"/api/blocks/{bid}", headers=superuser.headers))
    replacement = make_user(in_profcom=True)
    ok(client.put(f"/api/blocks/{bid}/leader", headers=superuser.headers,
        json={"expected_revision": card["revision"], "user_id": replacement.user_id}))
    item = next(i for i in ok(client.get("/api/accounts/archive", headers=deputy.headers))["items"] if i["user_id"] == master.user_id)
    assert item["master_conflicts"] == [] and item["capabilities"] == ["restore_account"]
    ok(client.post(f"/api/accounts/{master.user_id}/restore", headers=deputy.headers, json={}))
    assert deputy_ids(client, superuser) == [deputy.user_id]
    assert ok(client.get(f"/api/blocks/{bid}", headers=superuser.headers))["master"]["user"]["user_id"] == replacement.user_id
