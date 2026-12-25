"""Private archive vs. persistent public work. Disposable accounts and mock storage only."""
import json

from account_cleanup import purge
from database import db, AuditLogORM, ContactInfoORM, ExternalIdentityORM, UserORM
from domain_models import FormerContactORM, ObjectDeletionORM, ProfileMetadataORM
from profile_features_models import AchievementGrantORM
from test_comment_attachments import DATA, post, upload
from test_file_delivery import PNG, PDF, avatar, content, upload as upload_file
from test_pgas import payload as pgas_payload
from test_profile_features import definition, ok
from test_retention_release_criteria import archive
from test_v13_tracker import work  # noqa: F401


END = "2023-01-01T00:00:00+00:00"


def test_reduced_profile_and_work_survive_purge(client, work, superuser, mock_s3):
    person, reader = work["master"], work["member"]
    uid = person.user_id
    path = "/api/tasks/" + work["task"]["task_id"]
    profile = f"/api/profiles/{uid}/former"

    def read(url):
        return client.get(url, headers=reader.headers)

    assert read(profile).status_code == 404
    assert client.get(profile).status_code == 401
    with db._session() as s:
        contact = s.get(ContactInfoORM, uid)
        contact.tg, contact.vk = "@former", "https://vk.com/former"
        contact.phone, contact.location, contact.gender = "79001111111", "private-room", "female"
        s.add(ExternalIdentityORM(subject="synthetic-former", user_id=uid))
        s.commit()
    pic = avatar(client, person, mock_s3)
    draft = upload_file(client, person, mock_s3, "avatar", name="draft.png", data=PNG, mime="image/png")
    task = ok(read(path))
    tid = task["task_id"]
    attachment = upload(client, person, mock_s3, tid)
    comment = ok(post(client, person, tid, [attachment], body="Остаётся в задаче"))
    award = definition(client, superuser)
    grant_path = f"/api/achievements/{award['achievement_id']}/grant"
    grant_body = dict(expected_revision=award["revision"], user_id=uid, note="internal-only")
    grant, withdrawn = [ok(client.post(grant_path, headers=superuser.headers, json=grant_body)) for _ in range(2)]
    ok(client.post(f"/api/achievement-grants/{withdrawn['grant_id']}/revoke",
                   headers=superuser.headers, json={"expected_revision": 1, "reason": "internal-revocation"}))

    archive(client, superuser, person)
    assert client.get(path, headers=person.headers).status_code in (401, 403)
    assert client.post(grant_path, headers=superuser.headers, json=grant_body).status_code in (404, 409, 422)
    before = ok(read(profile))
    assert set(before) == {"user_id", "surname", "name", "patronymic", "tg", "vk", "avatar_url", "achievements"}
    assert before["user_id"] == uid and before["tg"] == "@former" and before["vk"] == "https://vk.com/former"
    assert before["avatar_url"] == content(pic)
    badge, = before["achievements"]
    assert set(badge) == {"title", "description", "icon", "issued_at"}
    assert badge["title"] == award["title"]
    assert ok(client.get(profile, headers=superuser.headers)) == before

    def check_reads():
        assert ok(read(profile)) == before
        assert ok(read(path))["created_by"] == task["created_by"]
        entry, = ok(read(path + "/comments"))["items"]
        for field in ("author", "comment_id", "content", "attachments"):
            assert entry[field] == comment[field]
        assert read(content(attachment)).content == DATA
        assert read(content(pic)).content == PNG
        assert read(content(draft)).status_code == 404
        assert read(f"/api/profile/{uid}").status_code == 404
        assert read(f"/api/profiles/{uid}/activity").status_code == 404
        assert read(f"/api/profiles/{uid}/achievements").status_code == 404
        assert ok(read(f"/api/contacts?user_id={uid}")) == []
        assert person.email not in ok(read("/api/contacts/emails"))["emails"]
        card, = ok(read("/api/contacts/archive"))["items"]
        assert card["profile_user_id"] == uid
        assert not {"email", "phone", "participation_periods"}.intersection(card)
        assert not ok(read("/api/contacts/archive?q=79001111111"))["items"]

    check_reads()
    assert purge(END, True)["eligible_user_ids"] == [uid]
    assert purge(END, False)["purged_count"] == 1
    assert purge(END, False)["purged_count"] == 0
    check_reads()
    with db._session() as s:
        u = s.get(UserORM, uid)
        assert not u.hashed_password and u.banned and u.account_state == "purged"
        assert not s.get(ContactInfoORM, uid) and not s.get(ExternalIdentityORM, "synthetic-former")
        assert not s.get(AchievementGrantORM, grant["grant_id"]).note
        assert not s.get(AchievementGrantORM, withdrawn["grant_id"]).revoke_reason
        revoked = s.query(AuditLogORM).filter_by(target_kind="achievement_grant", target_id=withdrawn["grant_id"]).all()
        assert revoked and all("internal-revocation" not in row.new_values_json for row in revoked)
        assert not s.query(AuditLogORM).filter_by(target_kind="account", target_id=str(uid), reason="Synthetic archive").count()
        assert s.get(ProfileMetadataORM, uid).avatar_file_id == pic
        assert all(pic not in row.object_key for row in s.query(ObjectDeletionORM))


def test_legacy_linked_card_is_filtered_before_search_and_scrubbed_at_purge(client, user, superuser, make_user):
    person = make_user(password=None)
    uid = person.user_id
    archive(client, superuser, person)
    private = dict(email="hidden@example.test", phone="12345000", gender="female", funding="budget",
                   participation_periods=[dict(from_year=1998, to_year=2001)])
    with db._session() as s:
        row = s.query(FormerContactORM).filter_by(source_user_id=uid).one()
        cid = row.contact_id
        row.fields_json = json.dumps({**json.loads(row.fields_json), **private})
        s.add(AuditLogORM(target_kind="former_contact", target_id=cid, changed_by_user_id=uid,
                          reason="Synthetic", old_values_json=json.dumps(private),
                          new_values_json="{}", created_at="2020-01-01T00:00:00+00:00"))
        s.commit()
    for actor in (user, superuser):
        url = "/api/contacts/archive"
        item, = ok(client.get(url, headers=actor.headers))["items"]
        assert set(item).isdisjoint(private)
        for q in ["1998", "hidden@example.test", "12345000"]:
            assert not ok(client.get(url, headers=actor.headers, params={"q": q}))["items"]
    assert purge(END, False)["purged_count"] == 1
    with db._session() as s:
        assert set(json.loads(s.get(FormerContactORM, cid).fields_json)).isdisjoint(private)
        audit = s.query(AuditLogORM).filter_by(target_kind="former_contact", target_id=cid).one()
        assert all(value is None for value in json.loads(audit.old_values_json).values())


def test_archive_restore_and_rearchive_do_not_duplicate_profile(client, superuser, user, make_user):
    from domain_seed import ensure_application

    person = make_user(in_profcom=True, password=None)
    uid = person.user_id
    url = f"/api/profiles/{uid}/former"
    with db._session() as s:
        ensure_application(s, uid)
        s.commit()

    def applications():
        return [r for r in ok(client.get("/api/registrations?status=approved", headers=superuser.headers))["items"]
                if r["user_id"] == uid]

    application, = applications()
    archive(client, superuser, person)
    assert not applications()
    assert client.post(f"/api/registrations/{uid}/approve", headers=superuser.headers,
                       json={"expected_revision": application["revision"]}).status_code == 404
    assert ok(client.get(url, headers=user.headers))["user_id"] == uid
    card, = ok(client.get("/api/contacts/archive", headers=user.headers))["items"]
    ok(client.post(f"/api/accounts/{uid}/restore", headers=superuser.headers, json={"master_conflicts": []}))
    assert applications() == [application]
    assert client.patch(f"/api/contacts/archive/{card['contact_id']}", headers=superuser.headers,
                        json={"name": "Устаревшая", "surname": "Карточка", "expected_revision": card["revision"]}).status_code == 404
    assert client.get(url, headers=user.headers).status_code == 404
    assert not ok(client.get("/api/contacts/archive", headers=user.headers))["items"]
    assert client.get(f"/api/profile/{uid}", headers=user.headers).status_code == 200
    with db._session() as s:
        s.get(ContactInfoORM, uid).tg = "@updated"
        s.commit()
    archive(client, superuser, person)
    assert ok(client.get(url, headers=user.headers))["tg"] == "@updated"
    assert len(ok(client.get("/api/contacts/archive", headers=user.headers))["items"]) == 1


def test_registry_file_survives_uploader_cleanup(client, superuser, user, pgas_admin, mock_s3):
    fid = upload_file(client, pgas_admin, mock_s3, "pgas")
    entry = ok(client.post("/api/pgas", headers=pgas_admin.headers,
                           json=pgas_payload(file_url="file:" + fid, file_name="a.pdf")))
    archive(client, superuser, pgas_admin)
    assert purge(END, False)["purged_count"] == 1
    assert entry in ok(client.get("/api/pgas", headers=user.headers))
    assert client.get(entry["file_url"], headers=user.headers).content == PDF
