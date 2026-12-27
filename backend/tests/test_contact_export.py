from io import BytesIO
from xml.etree import ElementTree
from zipfile import ZipFile

from database import db
from test_auth_register import body


def test_directory_export_is_explicit_and_limited_to_active_rows(client, user, make_user):
    a = make_user(in_profcom=True, tg="synthetic", vk="https://vk.com/id123")
    b = make_user(in_profcom=True, tg="https://t.me/second", vk="123456")
    missing = make_user(in_profcom=False)
    request = dict(user_ids=[b.user_id, a.user_id], fields=["tg"], format="copy")
    url = "/api/contacts/export"
    assert client.post(url, json=request).status_code == 401
    def export(**patch):
        return client.post(url, headers=user.headers, json={**request, **patch})
    result = export()
    assert result.status_code == 200 and result.json() == {"values": ["@second", "@synthetic"]}
    assert "no-store" in result.headers["cache-control"]
    assert export(fields=["vk"]).json()["values"] == ["@id123456", "@id123"]
    for fields in ([], ["gender"], ["phone"], ["tg", "email"], ["email", "email"]):
        assert export(fields=fields).status_code == 422
    for ids in ([], [a.user_id, a.user_id], [True]):
        assert export(user_ids=ids).status_code == 422
    assert export(user_ids=[missing.user_id]).status_code == 409
    db.update_user(a.user_id, banned=True)
    assert export().status_code == 409


def test_xlsx_text_and_order(client, user, make_user):
    a = make_user(in_profcom=True, surname="=1+1", name="А&Б", group_number="001",
                  tg="https://t.me/person_one", vk="https://m.vk.ru/one.person/")
    response = client.post("/api/contacts/export", headers=user.headers,
                           json=dict(user_ids=[a.user_id], fields=["group_number", "name", "blocks", "tg", "vk"], format="xlsx"))
    assert response.status_code == 200
    with ZipFile(BytesIO(response.content)) as archive:
        sheet = ElementTree.fromstring(archive.read("xl/worksheets/sheet1.xml"))
    assert all(c.attrib["t"] == "inlineStr" for c in sheet.findall(".//{*}c"))
    assert not sheet.findall(".//{*}f")
    values = [item.text for item in sheet.findall(".//{*}t")]
    assert values[:6] == ["Группа", "ФИО", "Блоки", "Telegram", "VK", "001"]
    assert values[6].startswith("=1+1 А&Б")
    assert values[-2:] == ["@person_one", "@one.person"]


def test_legacy_gender_can_be_set_and_corrected_but_not_cleared(client, user, make_user):
    person = make_user(in_profcom=True)
    def matches(gender):
        result = client.post("/api/contacts/filter", headers=user.headers, json={"in_profcom": True, "gender": gender})
        assert result.status_code == 200
        assert all("gender" not in row for row in result.json())
        return any(row["user_id"] == person.user_id for row in result.json())
    assert matches("unspecified") and not matches("female")
    url = f"/api/profile/{person.user_id}"
    assert client.patch(url, headers=user.headers, json={"gender": "female"}).status_code == 403
    assert client.patch(url, headers=person.headers, json={"gender": "other"}).status_code == 422
    editor = client.get("/api/profile/me/editor", headers=person.headers).json()
    saved = client.patch("/api/profile/me/editor", headers=person.headers, json=dict(
        expected_revision=editor["revision"], expected_fingerprint=editor["fingerprint"], profile={"gender": "female"}))
    assert saved.json()["contact"]["gender"] == "female"
    assert matches("female") and not matches("unspecified")
    for invalid in ("unspecified", "", None):
        assert client.patch(url, headers=person.headers, json={"gender": invalid}).status_code == 422
    assert matches("female")
    assert client.patch(url, headers=person.headers, json={"gender": "male"}).status_code == 200
    assert matches("male") and not matches("female")


def test_registration_gender_persists_on_approval(client, superuser):
    for invalid in (..., "unspecified", "", None):
        assert client.post("/api/auth/register", json=body(gender=invalid)).status_code == 422
    result = client.post("/api/auth/register", json=body(gender="male"))
    assert result.status_code == 201
    headers = {"Authorization": "Bearer " + result.json()["access_token"]}
    application = client.get("/api/registrations/me", headers=headers).json()
    assert application["fields"]["gender"] == "male"
    for fields in ({"gender": "unspecified"}, {"gender": None}, {}):
        payload = {key: value for key, value in application["fields"].items() if key != "gender"}
        invalid = client.patch("/api/registrations/me", headers=headers, json={
            "fields": {**payload, **fields}, "expected_revision": application["revision"]})
        assert invalid.status_code == 422
    change = client.patch("/api/registrations/me", headers=headers, json={
        "fields": {**application["fields"], "gender": "female"}, "expected_revision": application["revision"]})
    assert change.status_code == 200
    approved = client.post(f"/api/registrations/{application['user_id']}/approve", headers=superuser.headers,
                           json={"expected_revision": change.json()["revision"]})
    assert approved.status_code == 200
    assert client.get("/api/profile/me", headers=headers).json()["gender"] == "female"
