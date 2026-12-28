import json
from database import db, UserORM
from domain_models import FormerContactORM, MigrationORM, ProfileMetadataORM
from directory_seed import migrate_avatars
from directory import avatar_url
from test_v13_tracker import work  # noqa: F401


def test_block_filters_include_the_master_without_ordinary_membership(client, work, superuser):
    headers = superuser.headers
    expected = [work["master"], work["member"]]
    wanted = {p.user_id for p in expected}
    for block in (work["block"]["block_id"], "IT"):
        query = {"blocks": block}
        listed = client.get("/api/contacts", headers=headers, params=query)
        filtered = client.post("/api/contacts/filter", headers=headers, json=query)
        emails = client.get("/api/contacts/emails", headers=headers, params=query)
        assert {p["user_id"] for p in listed.json()} == wanted
        assert {p["user_id"] for p in filtered.json()} == wanted
        assert set(emails.json()["emails"]) == {p.email for p in expected}
    body = {"user_ids": list(wanted), "fields": ["blocks"], "format": "copy"}
    assert client.post("/api/contacts/export", headers=headers, json=body).json()["values"] == ["IT", "IT"]


def test_directory_filters_and_emails_hide_unapproved(client, user, make_user):
    active = make_user(surname="Искомый", group_number="301", in_profcom=True)
    pending = make_user(surname="Искомый")
    db.update_user(pending.user_id, account_state="pending")
    r = client.get(
        "/api/contacts",
        headers=user.headers,
        params=dict(q="искомый", group_number="301"),
    )
    assert r.status_code == 200, r.text
    assert [c["user_id"] for c in r.json()] == [active.user_id]
    emails = client.get(
        "/api/contacts/emails", headers=user.headers, params=dict(q="искомый")
    ).json()["emails"]
    assert emails == [active.email]
    assert (
        client.post(
            "/api/contacts/filter", headers=user.headers, json=dict(group_number="301")
        ).status_code
        == 200
    )
    assert client.get("/api/contacts", headers=pending.headers).status_code == 403


def test_contacts_search_telegram_handle_and_vk_profile(client, user, make_user):
    person = make_user(tg="@synthetic_handle", vk="https://vk.com/synthetic_profile")
    for query in ("@Synthetic_Handle", "synthetic_handle", "@synthetic_profile"):
        response = client.get("/api/contacts", headers=user.headers, params={"q": query})
        assert response.status_code == 200
        assert [record["user_id"] for record in response.json()] == [person.user_id]


def test_former_contact_is_separate_and_periods_validate(client, user, superuser):
    fields = dict(
        surname="Бывший",
        name="Участник",
        phone="",
        email="",
        tg="",
        vk="",
        participation_periods=[dict(from_year=2020, to_year=2022)],
    )
    assert (
        client.post(
            "/api/contacts/archive", headers=user.headers, json=fields
        ).status_code
        == 403
    )
    made = client.post("/api/contacts/archive", headers=superuser.headers, json=fields)
    assert made.status_code == 200, made.text
    cid = made.json()["contact_id"]
    assert "user_id" not in made.json()
    assert (
        client.get("/api/contacts/archive", headers=user.headers).json()["items"][0][
            "contact_id"
        ]
        == cid
    )
    fields["phone"] = "+79990000000"
    assert (
        client.patch(
            "/api/contacts/archive/" + cid, headers=superuser.headers, json={**fields, "expected_revision": made.json()["revision"]}
        ).json()["phone"]
        == fields["phone"]
    )
    fields["participation_periods"] = [dict(from_year=2022, to_year=2020)]
    assert (
        client.post(
            "/api/contacts/archive", headers=superuser.headers, json=fields
        ).status_code
        == 422
    )
    own = client.patch(
        f"/api/profile/{user.user_id}",
        headers=user.headers,
        json=dict(participation_periods=[dict(from_year=2023, to_year=2026)]),
    )
    assert own.status_code == 200, own.text
    assert client.get("/api/profile/me", headers=user.headers).json()[
        "participation_periods"
    ] == [dict(from_year=2023, to_year=2026)]


def test_avatars_presets_and_owned_completed_file(client, user, make_user, mock_s3):
    other = make_user()
    presets = client.get("/api/avatars", headers=user.headers).json()
    assert len(presets["items"]) >= 6 and presets["default_preset_id"] == "default"
    for payload in (
        {},
        {"file_id": "x", "preset_id": "leaf"},
        {"preset_id": "unknown"},
    ):
        assert (
            client.put(
                "/api/profile/me/avatar", headers=user.headers, json=payload
            ).status_code
            == 422
        )
    assert (
        client.put(
            "/api/profile/me/avatar", headers=user.headers, json=dict(preset_id="leaf")
        ).json()["photo_url"]
        == "/avatars/leaf.svg"
    )
    content = b"\x89PNG\r\n\x1a\nsynthetic"
    intent = client.post(
        "/api/files/upload-intents",
        headers=user.headers,
        json=dict(
            owner_kind="avatar",
            purpose="avatar",
            name="a.png",
            mime_type="image/png",
            size_bytes=len(content),
        ),
    ).json()
    fid = intent["file_id"]
    assert (
        client.put(
            "/api/profile/me/avatar", headers=user.headers, json=dict(file_id=fid)
        ).status_code
        == 422
    )
    mock_s3["objects"]["private/" + fid] = (content, "image/png")
    assert (
        client.post(
            "/api/files/" + fid + "/complete", headers=user.headers, json={}
        ).status_code
        == 200
    )
    assert (
        client.put(
            "/api/profile/me/avatar", headers=other.headers, json=dict(file_id=fid)
        ).status_code
        == 422
    )
    assert (
        client.put(
            "/api/profile/me/avatar", headers=user.headers, json=dict(file_id=fid)
        ).json()["photo_url"]
        == f"/api/files/{fid}/content"
    )
    assert (
        client.get("/api/files/" + fid + "/download", headers=other.headers).status_code
        == 200
    )
    assert client.get(f"/api/files/{fid}/content", headers=other.headers).content == content
    client.put(
        "/api/profile/me/avatar", headers=user.headers, json=dict(preset_id="default")
    )
    # The same address stops at once for a replaced avatar (decision 23).
    for path in ("download", "content"):
        assert (
            client.get(f"/api/files/{fid}/{path}", headers=other.headers).status_code
            == 404
        )


def test_avatar_migration_never_downloads_vk_and_preserves_own(make_user, mock_s3):
    vk = make_user(photo_url="https://sun1.userapi.com/test.jpg")
    own = make_user(photo_url="https://own.example.com/photo.jpg")
    with db._session() as s:
        s.query(MigrationORM).filter_by(version="v13-avatars").delete()
        s.commit()
    migrate_avatars()
    migrate_avatars()
    assert db.get_user(vk.user_id).photo_url is None
    assert avatar_url(vk.user_id) == "/avatars/default.svg"
    assert db.get_user(own.user_id).photo_url == "https://own.example.com/photo.jpg"
    assert avatar_url(own.user_id) == db.get_user(own.user_id).photo_url
    assert mock_s3["upload"] == []


def test_former_contact_email_is_empty_or_valid_and_old_cards_still_read(client, superuser):
    """PE-06: a new or edited card refuses a malformed address; stored ones are still listed."""
    fields = dict(surname="Почтов", name="Иван", email="not-an-email", participation_periods=[dict(from_year=2020, to_year=2021)])
    refused = client.post("/api/contacts/archive", headers=superuser.headers, json=fields)
    assert refused.status_code == 422, refused.text
    assert refused.json()["detail"]["fields"]["errors"][0]["loc"][-1] == "email"
    for display_form in ("Ivan <ivan@example.com>", "<ivan@example.com>"):
        named = client.post("/api/contacts/archive", headers=superuser.headers, json={**fields, "email": display_form})
        assert named.status_code == 422, named.text
        assert named.json()["detail"]["fields"]["errors"][0]["loc"][-1] == "email"
    mixed = client.post("/api/contacts/archive", headers=superuser.headers, json={**fields, "email": "Former@Example.COM"})
    assert mixed.status_code == 200 and mixed.json()["email"] == "Former@Example.COM"
    made = client.post("/api/contacts/archive", headers=superuser.headers, json={**fields, "email": " former@example.com "})
    assert made.status_code == 200 and made.json()["email"] == "former@example.com"
    assert client.post("/api/contacts/archive", headers=superuser.headers, json={**fields, "email": ""}).status_code == 200
    with db._session() as s:
        row = s.get(FormerContactORM, made.json()["contact_id"])
        row.fields_json = json.dumps({**json.loads(row.fields_json), "email": "legacy-bad"}, ensure_ascii=False)
        s.commit()
    listed = client.get("/api/contacts/archive", headers=superuser.headers)
    assert listed.status_code == 200 and "legacy-bad" in {c["email"] for c in listed.json()["items"]}


def test_restored_account_leaves_the_former_list_but_keeps_its_card(client, superuser, make_user):
    """PE-11: the snapshot card is hidden while its account is active again, never deleted."""
    person = make_user(password=None)
    def listed():
        return [c for c in client.get("/api/contacts/archive", headers=superuser.headers).json()["items"]]
    assert client.post(f"/api/accounts/{person.user_id}/archive", headers=superuser.headers, json={"reason": "Synthetic"}).status_code == 200
    card = listed()
    assert len(card) == 1
    assert client.post(f"/api/accounts/{person.user_id}/restore", headers=superuser.headers, json={"master_conflicts": []}).status_code == 200
    assert listed() == []
    assert client.post(f"/api/accounts/{person.user_id}/archive", headers=superuser.headers, json={"reason": "Synthetic again"}).status_code == 200
    assert [c["contact_id"] for c in listed()] == [card[0]["contact_id"]]


def test_nonmember_contacts_are_hidden_from_all_directory_views(client, user, make_user, superuser):
    outsider = make_user(in_profcom=False)
    uid = outsider.user_id
    for actor in (user, superuser):
        for params in ({"user_id": uid}, {"user_id": uid, "in_profcom": False}, {"q": outsider.email}):
            assert client.get("/api/contacts", headers=actor.headers, params=params).json() == []
        assert client.post("/api/contacts/filter", headers=actor.headers, json={"q": outsider.email}).json() == []
        assert outsider.email not in client.get("/api/contacts/emails", headers=actor.headers).json()["emails"]
        assert client.get(f"/api/profile/{uid}", headers=actor.headers).status_code == 404
        assert client.post("/api/contacts/export", headers=actor.headers, json={
            "user_ids": [uid], "fields": ["email"], "format": "copy"
        }).status_code == 409
    assert client.get("/api/profile/me", headers=outsider.headers).status_code == 200
    assert uid not in {row["user_id"] for row in client.get("/api/accounts/candidates", headers=user.headers).json()}
    candidates = client.get("/api/accounts/candidates", headers=superuser.headers).json()
    assert set(next(row for row in candidates if row["user_id"] == uid)) == {"user_id", "surname", "name", "photo_url"}
    db.update_user(uid, banned=True)
    assert uid not in {row["user_id"] for row in client.get("/api/accounts/candidates", headers=superuser.headers).json()}
