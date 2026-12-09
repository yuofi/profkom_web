"""Session's access revision includes ordinary scopes, not only leadership."""
from database import db
from domain_models import MembershipORM
from test_v13_tracker import work


def test_removal_changes_access_revision_and_blocks_task_comments_files(client, work, mock_s3):
    w = work
    headers = w["member"].headers
    tid = w["task"]["task_id"]
    before = client.get("/api/session", headers=headers).json()
    content = b"%PDF-1.4\nSynthetic"
    intent = client.post("/api/files/upload-intents", headers=headers, json=dict(
        owner_kind="assignment", owner_id=w["task"]["assignments"][0]["assignment_id"], purpose="submission",
        name="result.pdf", mime_type="application/pdf", size_bytes=len(content))).json()
    mock_s3["objects"]["private/" + intent["file_id"]] = (content, "application/pdf")
    assert client.post(f"/api/files/{intent['file_id']}/complete", headers=headers, json={}).status_code == 200
    assert client.get(f"/api/tasks/{tid}", headers=headers).status_code == 200
    assert client.delete(f"/api/blocks/{w['block']['block_id']}/members/{w['member'].user_id}", headers=w["master"].headers).status_code == 200
    after = client.get("/api/session", headers=headers).json()
    assert before["access_revision"] != after["access_revision"]
    assert before["assignments"] == after["assignments"]
    assert before["capabilities"] == after["capabilities"]
    assert client.get(f"/api/tasks/{tid}", headers=headers).status_code == 404
    assert client.get(f"/api/tasks/{tid}/comments", headers=headers).status_code == 404
    assert client.get(f"/api/files/{intent['file_id']}/download", headers=headers).status_code == 404
    assert client.get("/api/session", headers=headers).json()["access_revision"] == after["access_revision"]


def test_legacy_master_membership_is_hidden_and_cannot_bypass_self_removal(client, work, superuser):
    w = work
    # Old data can contain both the independent appointment and ordinary membership.
    block_id = w["block"]["block_id"]
    from membership import set_membership
    with db._session() as session:
        set_membership(session, w["master"].user_id, block_id, True, w["master"].user_id, "Synthetic legacy overlap")
        session.commit()
    card = client.get(f"/api/blocks/{block_id}", headers=w["master"].headers).json()
    listed = next(row for row in client.get("/api/blocks", headers=w["master"].headers).json() if row["block_id"] == block_id)
    for projection in (card, listed):
        assert projection["master"]["user"]["user_id"] == w["master"].user_id
        assert [row["user"]["user_id"] for row in projection["members"]] == [w["member"].user_id]
    participation = client.get(f"/api/participants/{w['master'].user_id}/participation", headers=superuser.headers)
    assert participation.status_code == 200, participation.text
    assert next(row for row in participation.json()["blocks"] if row["block_id"] == block_id)["roles"] == ["master"]
    refused = client.patch(f"/api/blocks/{block_id}/members/{w['master'].user_id}/category", headers=w["master"].headers,
                           json={"expected_revision": card["revision"], "category": "member"})
    assert refused.status_code == 404
    before = client.get("/api/session", headers=w["master"].headers).json()
    assert client.post(f"/api/blocks/{block_id}/leave", headers=w["master"].headers, json={}).status_code == 403
    assert client.delete(f"/api/blocks/{block_id}/members/{w['master'].user_id}", headers=superuser.headers).status_code == 409
    after = client.get("/api/session", headers=w["master"].headers).json()
    assert after["access_revision"] == before["access_revision"]
    assert after["assignments"] == before["assignments"]
    assert db.is_block_member(w["master"].user_id, "IT")  # The reads and refused writes did not alter history.
    assert client.get(f"/api/tasks/{w['task']['task_id']}", headers=w["master"].headers).status_code == 200

    transfer = client.put(f"/api/blocks/{block_id}/leader", headers=superuser.headers,
                          json={"expected_revision": card["revision"], "user_id": w["outside"].user_id})
    assert transfer.status_code == 200, transfer.text
    former_master = next(member for member in transfer.json()["members"] if member["user"]["user_id"] == w["master"].user_id)
    assert former_master["block_category"] == "member"
    with db._session() as session:
        preserved = session.query(MembershipORM).filter_by(user_id=w["master"].user_id, block_id=block_id).one()
        assert preserved.left_at is None and preserved.category == "member"


def test_organizer_roster_changes_also_change_access_revision(client, work, superuser):
    w = work
    event = client.post("/api/events", headers=superuser.headers, json=dict(
        season_id=w["season"]["season_id"], title="Scoped event", description="")).json()
    sub = client.post(f"/api/events/{event['event_id']}/subevents", headers=superuser.headers, json=dict(title="Team", description="")).json()
    sid = sub["subevent_id"]
    response = client.put(f"/api/subevents/{sid}/organizers", headers=superuser.headers, json=dict(expected_revision=sub["revision"], user_ids=[w["member"].user_id]))
    assert response.status_code == 200, response.text
    before = client.get("/api/session", headers=w["member"].headers).json()
    assert db.can_view_scope(w["member"].user_id, "subevent", sid)
    assert client.put(f"/api/subevents/{sid}/organizers", headers=superuser.headers, json=dict(expected_revision=response.json()["revision"], user_ids=[])).status_code == 200
    after = client.get("/api/session", headers=w["member"].headers).json()
    assert before["access_revision"] != after["access_revision"]
    assert not db.can_view_scope(w["member"].user_id, "subevent", sid)


def test_block_rename_keeps_members_access_revision(client, work, superuser):
    w = work
    bid = w["block"]["block_id"]
    before = {u: client.get("/api/session", headers=w[u].headers).json()["access_revision"] for u in ("member", "master")}
    block = client.get(f"/api/blocks/{bid}", headers=superuser.headers).json()
    r = client.patch(f"/api/blocks/{bid}", headers=superuser.headers, json=dict(expected_revision=block["revision"], name="IT-отдел"))
    assert r.status_code == 200, r.text
    assert r.json()["name"] == "IT-отдел"
    assert {u: client.get("/api/session", headers=w[u].headers).json()["access_revision"] for u in ("member", "master")} == before
    assert client.get(f"/api/tasks/{w['task']['task_id']}", headers=w["member"].headers).status_code == 200
