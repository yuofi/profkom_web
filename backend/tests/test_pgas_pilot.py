import json
from io import BytesIO
from urllib.parse import quote
from docx import Document
import pytest
import service_account
from database import db, EventORM, NotificationORM, PgasEntryORM, UserORM
from test_service_account import configured, service
from test_event_workspace import setup_event, ok
from test_v13_tracker import work
from test_block_lifecycle import group, scheduled, lifecycle, date
from test_v13_season_integrity import close
from test_block_kkr import assess, assess_guest
from test_block_hr_access import volunteer
from pgas_collection import rank, limit
from pgas_forms import fill
from pgas_pilot_models import PilotDocument

URL = "/api/pgas-pilot"


@pytest.fixture
def root(client, configured):
    service_account.sync()
    return service(client)


def start(client, admin, season):
    registry = ok(client.get(URL, headers=admin.headers, params={"season": season}))
    assert registry["options"]
    result = ok(
        client.post(
            URL,
            headers=admin.headers,
            json={"confirm_live": True, "season": season, "keys": [o["key"] for o in registry["options"] if o["kind"] != "combined"]},
        )
    )
    return {
        d["kind"]: URL + "/" + d["id"]
        for d in ok(client.get(URL, headers=admin.headers))["documents"]
        if d["batch"] == result["batch"]
    }


def test_review_without_deadline(client, setup_event, pgas_admin, root):
    w = setup_event
    admin, reviewer = pgas_admin.headers, w["lead"].headers
    path = start(client, pgas_admin, w["season"]["season_id"])["sub"]
    doc_id = path.rsplit("/", 1)[1]

    def read():
        return ok(client.get(path, headers=reviewer))

    assert read()["due"] is None
    with db._session() as s:
        row = s.get(PilotDocument, doc_id)
        row.data = json.dumps({**json.loads(row.data), "due": "2020-01-01T00:00:00Z"})
        s.commit()

    pending = read()
    assert pending["status"] == "review" and pending["due"] is None
    for url, headers, key in [(URL, admin, "documents"), (URL + "/personal", reviewer, "reviews")]:
        docs = ok(client.get(url, headers=headers))[key]
        item = next(d for d in docs if d["id"] == doc_id)
        assert item["status"] == "review" and item["due"] is None
    ok(client.post(path, headers=reviewer, json=dict(action="approve", revision=pending["revision"])))
    ok(client.post(path, headers=admin, json=dict(action="review", revision=read()["revision"])))
    assert read()["status"] == "review" and read()["due"] is None
    with db._session() as s:
        assert json.loads(s.get(PilotDocument, doc_id).data)["due"] is None


@pytest.mark.parametrize("publish", [False, True])
def test_live_collection(client, setup_event, pgas_admin, root, publish):
    w = setup_event
    with db._session() as s:
        s.get(EventORM, w["event"]["event_id"]).title = "День математика 2026"
        s.commit()
    uid, rh = w["lead"].user_id, w["lead"].headers
    ah = pgas_admin.headers
    paths = start(client, pgas_admin, w["season"]["season_id"])
    assert set(paths) == {"sub", "main"}
    path = paths["sub"]
    for other in (w["head"], w["organizer"], w["outsider"]):
        assert client.get(path, headers=other.headers).status_code == 403
        assert client.get(URL, headers=other.headers).status_code == 403
        assert client.get(path + "/file", headers=other.headers).status_code == 403
    with db._session() as s:
        assert [
            n.user_id
            for n in s.query(NotificationORM).filter_by(kind="pgas_pilot.review")
        ] == [uid]
    notes = ok(client.get("/api/notifications", headers=rh))["items"]
    assert any(
        n["target"] == dict(kind="pgas_review", id=path.split("/")[-1]) for n in notes
    )

    def doc():
        return ok(client.get(path, headers=ah))

    def run(action, h=ah, **kwargs):
        if action == "discard":
            kwargs["documents"] = {
                row["id"]: row["revision"]
                for row in ok(client.get(URL, headers=ah))["documents"]
            }
        return client.post(
            path,
            headers=h,
            json=dict(action=action, revision=doc()["revision"], **kwargs),
        )

    assert run("approve").status_code == 403
    assert run("approve", root[1]).status_code == 403
    for action in ("details", "sign", "publish", "discard", "review"):
        assert run(action, rh).status_code == 403
    assert client.get(paths["main"], headers=rh).status_code == 403
    assert run("sign").status_code == 409
    for p in doc()["people"]:
        ok(run("role", rh, person=p["id"], role=0))
    ok(run("approve", rh))
    assert any(
        n["kind"] == "pgas_pilot.approved"
        for n in ok(client.get("/api/notifications", headers=ah))["items"]
    )
    ok(run("details", details=dict(title="Лекции", day="2026-12-06", attendance=500)))
    ok(run("sign"))
    assert run("add", uid=w["outsider"].user_id).status_code == 409
    word = client.get(path + "/docx", headers=ah)
    assert word.status_code == 200, word.text
    text = " ".join(p.text for p in Document(BytesIO(word.content)).paragraphs)
    assert "Лекции" in text and "500" in text and "ККР" not in text
    ok(run("return"))
    ok(
        client.post(
            URL + "/sign",
            headers=ah,
            json=dict(documents={doc()["id"]: doc()["revision"]}),
        )
    )
    payload = b"opaque test bytes"
    params = dict(revision=doc()["revision"], publish=publish)
    headers = {**ah, "X-File-Name": quote("копия.tiff")}
    if publish:
        assert (
            client.put(
                path + "/file", params=params, headers=headers, content=b""
            ).status_code
            == 422
        )
        assert doc()["status"] == "signing" and not doc()["file"]
        assert (
            client.put(
                path + "/file",
                params={**params, "revision": params["revision"] - 1},
                headers=headers,
                content=payload,
            ).status_code
            == 409
        )
        assert (
            client.put(
                path + "/file",
                params=params,
                headers={**w["lead"].headers, "X-File-Name": "test"},
                content=payload,
            ).status_code
            == 403
        )
    ok(
        client.put(
            path + "/file",
            params=params,
            content=payload,
            headers=headers,
        )
    )
    if not publish:
        assert doc()["status"] == "signing"
        ok(run("publish"))
    assert doc()["status"] == "published" and doc()["title"] == "Лекции"
    assert (
        client.put(
            path + "/file",
            params={**params, "revision": doc()["revision"]},
            headers=headers,
            content=b"replacement",
        ).status_code
        == 409
    )

    def personal(user):
        return ok(
            client.get(URL + "/personal", headers=user.headers)
        )["documents"]

    assert personal(w["organizer"])[0]["file"] == "копия.tiff"
    assert not personal(w["outsider"])
    assert not ok(client.get(URL + "/personal", params=dict(uid=w["organizer"].user_id),
                             headers=w["outsider"].headers))["documents"]
    assert client.get(path + "/file", headers=w["organizer"].headers).content == payload
    assert client.get(path + "/file", headers=w["outsider"].headers).status_code == 403
    response = client.get(path + "/file", headers=ah)
    assert (
        response.content == payload
        and "attachment" in response.headers["content-disposition"]
    )
    assert run("return").status_code == 409
    original = doc()
    other = ok(client.get(paths["main"], headers=ah))
    assert run("unpublish", w["lead"].headers).status_code == 403
    assert (
        client.post(
            path,
            headers=ah,
            json=dict(action="unpublish", revision=original["revision"] - 1),
        ).status_code
        == 409
    )
    assert client.get(path + "/file", headers=ah).content == payload
    ok(run("unpublish"))
    restored = doc()
    assert restored["status"] == "signing" and restored["file"] is None
    assert restored["revision"] > original["revision"]
    assert "Снято с публикации" in restored["history"][-1]["text"]
    for field in (
        "id",
        "batch",
        "title",
        "people",
        "signers",
        "day",
        "attendance",
        "meta",
    ):
        assert restored[field] == original[field]
    assert not personal(w["organizer"])
    assert client.get(path + "/file", headers=w["organizer"].headers).status_code == 403
    assert client.get(path + "/file", headers=ah).status_code == 404
    assert client.get(path + "/docx", headers=ah).status_code == 200
    assert ok(client.get(paths["main"], headers=ah)) == other
    assert run("unpublish").status_code == 409
    assert run("publish").status_code == 409
    if publish:
        ok(
            client.put(
                path + "/file",
                params=dict(revision=restored["revision"], publish=True),
                headers={**ah, "X-File-Name": "correct.pdf"},
                content=b"correct file",
            )
        )
        assert personal(w["organizer"])[0]["file"] == "correct.pdf"
        assert client.get(path + "/file", headers=ah).content == b"correct file"
    else:
        ok(run("return"))
        assert doc()["status"] == "approved"
    with db._session() as s:
        assert not s.query(PgasEntryORM).count()
    path = paths["main"]
    ok(run("approve"))
    if publish:
        assert run("discard").status_code == 409
        path = paths["sub"]
        ok(run("unpublish"))
    ok(run("discard"))
    assert not ok(client.get(URL, headers=ah))["documents"]
    assert client.get(paths["sub"] + "/file", headers=ah).status_code == 404


def test_discard_requires_confirmation_of_every_document(client, setup_event, pgas_admin, root):
    headers = pgas_admin.headers
    paths = start(client, pgas_admin, setup_event["season"]["season_id"])
    docs = {kind: ok(client.get(path, headers=headers)) for kind, path in paths.items()}
    snapshot = {d["id"]: d["revision"] for d in docs.values()}
    main, sub = docs["main"], docs["sub"]

    def discard(**params):
        return client.post(
            paths["main"], headers=headers,
            json=dict(action="discard", revision=main["revision"], **params),
        )

    assert discard().status_code == 409
    assert discard(documents={main["id"]: main["revision"]}).status_code == 409
    assert discard(documents={**snapshot, "other": 1}).status_code == 409
    ok(client.post(paths["sub"], headers=setup_event["lead"].headers,
                   json=dict(action="approve", revision=sub["revision"])))
    assert discard(documents=snapshot).status_code == 409
    assert ok(client.get(paths["main"], headers=headers)) == main
    approved = ok(client.get(paths["sub"], headers=headers))
    assert approved["status"] == "approved"
    # An administrator may override the approved roster without a second review.
    ok(client.post(paths["sub"], headers=headers,
                   json=dict(action="add", revision=approved["revision"],
                             uid=setup_event["outsider"].user_id)))
    updated = ok(client.get(paths["sub"], headers=headers))
    assert updated["status"] == "approved"
    assert updated["revision"] > approved["revision"]
    snapshot[sub["id"]] = approved["revision"]
    assert discard(documents=snapshot).status_code == 409
    snapshot[sub["id"]] = updated["revision"]
    ok(discard(documents=snapshot))
    assert not ok(client.get(URL, headers=headers))["documents"]


def test_published_document_outlives_member_and_uploader(client, setup_event, pgas_admin, root, superuser):
    from account_cleanup import purge
    from pgas_pilot_models import PilotDocument
    from profile_features_models import NotificationDeliveryEventORM
    from test_retention_release_criteria import archive

    w, (_, rh) = setup_event, root
    ah = pgas_admin.headers
    with db._session() as s:
        s.get(EventORM, w["event"]["event_id"]).title = "День математика 2026"
        s.commit()
    path = start(client, pgas_admin, w["season"]["season_id"])["sub"]

    def doc():
        return ok(client.get(path, headers=rh))

    def change(action, headers, **values):
        ok(client.post(path, headers=headers,
                       json=dict(action=action, revision=doc()["revision"], **values)))

    for p in doc()["people"]:
        change("role", rh, person=p["id"], role=0)
    change("approve", w["lead"].headers)
    change("details", ah, details=dict(title="Лекции", day="2026-12-06", attendance=500))
    change("sign", ah)
    data = b"synthetic signed copy"
    ok(client.put(path + "/file", params=dict(revision=doc()["revision"], publish=True),
                  headers={**ah, "X-File-Name": "copy.pdf"}, content=data))
    original = doc()
    assert original["status"] == "published"
    assert any(p.get("uid") == w["organizer"].user_id for p in original["people"])
    with db._session() as s:
        stored = s.get(PilotDocument, original["id"]).data
        keys = s.query(NotificationORM.event_key).filter(NotificationORM.event_key.like("pilot:%"))
        assert keys.count() > 0
        assert not s.query(NotificationDeliveryEventORM).filter(NotificationDeliveryEventORM.event_key.in_(keys)).count()

    for person in (w["organizer"], pgas_admin):
        archive(client, superuser, person)
    assert purge("2023-01-01T00:00:00+00:00", False)["purged_count"] == 2
    with db._session() as s:
        assert s.get(PilotDocument, original["id"]).data == stored
    assert client.get(path + "/file", headers=rh).content == data
    assert client.get(path + "/file", headers=w["outsider"].headers).status_code == 403
    assert client.get(path + "/file", headers=ah).status_code in (401, 403)


def add_event(work):
    with db._session() as s:
        s.add(EventORM(event_id="festival", title="Фестиваль", report_series_id="series",
                       season_id=work["season"]["season_id"]))
        s.commit()


def test_directory_only_while_account_selection_is_allowed(client, work, pgas_admin, root, make_user):
    outside = make_user(in_profcom=False)
    add_event(work)
    path = start(client, pgas_admin, work["season"]["season_id"])["project2"]
    lead, admin = work["master"].headers, pgas_admin.headers

    def read(headers):
        return ok(client.get(path, headers=headers))

    pending = read(lead)
    assert outside.user_id in {p["uid"] for p in pending["directory"]}
    ok(client.post(path, headers=lead, json=dict(action="approve", revision=pending["revision"])))
    approved = read(lead)
    assert approved["status"] == "approved" and approved["directory"] == []
    add = dict(action="add", revision=approved["revision"], uid=outside.user_id)
    assert client.post(path, headers=lead, json=add).status_code == 403
    assert read(admin)["directory"] == pending["directory"]
    ok(client.post(path, headers=admin, json=add))
    changed = read(admin)
    assert changed["status"] == "approved"
    assert outside.user_id in {p["uid"] for p in changed["people"]}
    ok(client.post(path, headers=admin, json=dict(action="review", revision=changed["revision"])))
    assert read(lead)["directory"] == pending["directory"]


def test_admin_can_finish_valid_lists_after_block_archival(client, work, pgas_admin, root, group):
    add_event(work)
    admin = pgas_admin.headers
    paths = start(client, pgas_admin, work["season"]["season_id"])
    path = paths["project2"]
    lead = work["master"].headers
    before = ok(client.get(path, headers=lead))
    scheduled_block = scheduled(client, group, work["block"])
    assert lifecycle.process_due(date(scheduled_block["deletion_request"]["delete_after"]))["executed"] == 1
    assert client.get(path, headers=lead).status_code == 403
    payload = dict(batch=before["batch"], documents={before["id"]: before["revision"]})
    assert ok(client.post(URL + "/finish-reviews", headers=admin, json=payload)) == {"count": 1}
    after = ok(client.get(path, headers=admin))
    assert after["status"] == "approved" and after["people"] == before["people"]
    assert after["history"][-1]["uid"] == pgas_admin.user_id
    assert client.post(URL + "/finish-reviews", headers=admin, json=payload).status_code == 409


def test_block(client, work, pgas_admin, root):
    add_event(work)
    uid, rh = root
    ah = pgas_admin.headers
    assess(client, work["task"], work["master"])
    path = start(client, pgas_admin, work["season"]["season_id"])["project2"]
    d = ok(client.get(path, headers=rh))
    assert any(p["score"] > 0 for p in d["people"])
    assert any(
        p["uid"] == work["master"].user_id and p["role"] == 0 for p in d["people"]
    )
    assert client.get(path, headers=work["master"].headers).status_code == 200
    assert client.get(path, headers=work["member"].headers).status_code == 403
    payload = dict(
        revision=d["revision"],
        action="role",
        person=str(work["master"].user_id),
        role=2,
    )
    ok(client.post(path, headers=work["master"].headers, json=payload))
    assert client.post(path, headers=ah, json=payload).status_code == 409
    ok(
        client.put(
            URL + "/signers",
            headers=ah,
            json=dict(signers=[["Должность", "Подписант"]], revision=0),
        )
    )
    assert ok(client.get(path, headers=rh))["signers"] == [["Должность", "Подписант"]]


@pytest.mark.parametrize("closed", [False, True])
def test_block_roster_includes_positive_task_guests_once(
    client, work, make_user, superuser, pgas_admin, root, closed
):
    guest, mixed, zero, negative = work["outside"], make_user(), make_user(), make_user()
    sid = work["season"]["season_id"]
    assess(client, work["task"], work["master"], evaluation=0)
    task_score = assess_guest(client, work, guest)
    mixed_task_score = assess_guest(client, work, mixed)
    assert task_score > 0 and mixed_task_score > 0
    assert assess_guest(client, work, zero, evaluation=0) == 0
    assert assess_guest(client, work, negative, evaluation=-1) < 0
    chair = superuser.headers
    merit = ok(client.post("/api/merits", headers=chair, json=volunteer(work, mixed)))
    ledger = ok(client.get("/api/assessments", headers=chair, params={"season_id": sid}))
    extra = next(r["score"] for r in ledger["items"] if r["merit_id"] == merit["merit_id"])
    assert extra > 0

    if closed:
        close(client, work, superuser)

    add_event(work)
    path = start(client, pgas_admin, sid)["project2"]
    people = ok(client.get(path, headers=root[1]))["people"]
    rows = {p["uid"]: p for p in people}
    assert len(people) == len(rows)
    assert rows[work["member"].user_id]["source"] == "Участник блока"
    assert zero.user_id not in rows
    assert negative.user_id not in rows
    assert guest.user_id in rows
    assert rows[guest.user_id]["source"] == "Волонтёр с ККР"
    assert rows[guest.user_id]["score"] == pytest.approx(task_score)
    assert rows[mixed.user_id]["source"] == "Волонтёр с ККР"
    assert rows[mixed.user_id]["score"] == pytest.approx(mixed_task_score + extra)


def test_no_root(client, work, pgas_admin):
    add_event(work)
    sid = work["season"]["season_id"]
    reg = ok(client.get(URL, headers=pgas_admin.headers, params={"season": sid}))
    assert (
        client.post(
            URL,
            headers=pgas_admin.headers,
            json=dict(confirm_live=True, season=sid, keys=[reg["options"][0]["key"]]),
        ).status_code
        == 409
    )


def test_quotas():
    assert limit(8) == 4
    rows = rank(
        [
            dict(id=i, tier=t, score=v, name=str(i))
            for i, (t, v) in enumerate([(0, 0), (1, 3), (1, 4), (1, 2), (2, 9), (2, 0)])
        ],
        "sub",
    )
    assert [(p["id"], p["role"]) for p in rows] == [
        (2, 0),
        (1, 0),
        (0, 0),
        (4, 1),
        (3, 1),
        (5, 1),
    ]


@pytest.mark.parametrize(
    "kind", ["sub", "main", "support", "project1", "project2", "reps"]
)
def test_forms(kind):
    data = dict(
        kind=kind,
        title="Тема",
        day="2026-12-06",
        attendance=23,
        meta=dict(
            event="ДМ",
            start="2026-11-02",
            end="2026-12-06",
            annual=5,
            term=2,
            semester="autumn",
            year=2026,
        ),
        people=[
            dict(role=0, name="Участник", group="101"),
            dict(role=2, name="Фамилия", group="122", course=1),
        ],
        signers=[["Должность", "Подписант"]],
    )
    doc = fill(data)
    assert "Участник" in str(doc.tables[0]._tbl.xml)
    assert "Подписант" in " ".join(p.text for p in doc.paragraphs)


def test_reps_and_removal(client, work, pgas_admin, root):
    from models import Block

    db.create_block(
        Block(name="Профорги", master="", master_user_id=work["master"].user_id)
    )
    rh = work["master"].headers
    ah = pgas_admin.headers
    paths = start(client, pgas_admin, work["season"]["season_id"])
    path = paths["reps"]

    def doc():
        return ok(client.get(path, headers=rh))

    def run(action, h=rh, **fields):
        return client.post(
            path,
            headers=h,
            json=dict(revision=doc()["revision"], action=action, **fields),
        )

    assert len(doc()["people"]) == 1
    assert doc()["directory"] == ok(client.get(path, headers=ah))["directory"] == []
    assert run("approve").status_code == 422
    batch = doc()["batch"]
    pending = {d["id"]: d["revision"] for d in ok(client.get(URL, headers=ah))["documents"]
               if d["batch"] == batch and d["kind"] != "main" and d["status"] == "review"}
    assert client.post(URL + "/finish-reviews", headers=ah,
                       json=dict(batch=batch, documents=pending)).status_code == 422
    assert doc()["status"] == "review"
    values = dict(name="Тестовый Профорг", course=2, group="207")
    assert run("rep", ah, **values).status_code == 403
    assert run("rep", name="Неполные данные").status_code == 422
    ok(run("rep", **values))
    added = next(p for p in doc()["people"] if p.get("course"))
    assert run("remove", ah, person=added["id"]).status_code == 403
    ok(run("remove", person=added["id"]))
    ok(run("restore", person=added["id"]))
    ok(run("approve"))
    assert run("rep", **values).status_code == 403
    path = paths["project1"]
    assert doc()["status"] == "review"
    assert not any(p.get("course") for p in doc()["people"])


def test_quota_on_removal():
    from pgas_pilot import Action, roster

    d = dict(
        kind="project2",
        people=[
            dict(role=r, id=str(i), name=str(i), score=i)
            for i, r in enumerate([0, 2, 1, 1, 1, 2])
        ],
        removed=[],
    )
    roster(d, Action(action="remove", revision=1, person="5"), None, None)
    assert [p["id"] for p in d["people"] if p["role"] == 1] == ["3", "4"]
    assert d["people"][2]["role"] == 2


def test_registry_recognizes_block_aliases(client, setup_event, pgas_admin):
    from models import Block

    expected = {
        "Zachёt": ("project1", "Zachёt"),
        "Мат Помощь": ("project1", "Материальная помощь"),
        "Видеолаба": ("project2", "Видео"),
        "КГ": ("project2", "Креативная группа"),
        "IT": ("project2", "ИТ"),
        "P2B": ("project2", "Спонсоры"),
        "Инстаграм": ("support", "Ведения социальных сетей"),
        "Instagram": ("support", "Ведения социальных сетей"),
        "ИнфоБлок": ("support", "ИнфоБлок"),
    }
    for name in expected:
        db.create_block(Block(name=name, master=""))
    registry = ok(client.get(URL, headers=pgas_admin.headers))
    actual = {o["name"]: (o["kind"], o["title"]) for o in registry["options"]}
    assert expected.items() <= actual.items()


def test_block_print_title_is_frozen_at_collection(client, setup_event, pgas_admin, root, monkeypatch):
    from models import Block
    from pgas_collection import BLOCK_DOCUMENT_TITLES

    w = setup_event
    db.create_block(Block(name="IT", master="", master_user_id=w["head"].user_id))
    season = w["season"]["season_id"]
    with monkeypatch.context() as old:
        old.delitem(BLOCK_DOCUMENT_TITLES, "it")
        previous = start(client, pgas_admin, season)["project2"]
    current = start(client, pgas_admin, season)["project2"]
    for path, title in ((previous, "IT"), (current, "ИТ")):
        doc = ok(client.get(path, headers=w["head"].headers))
        assert doc["name"] == "IT" and doc["title"] == title
        assert f"в блоке «{title}»" in doc["description"]
        assert any(f"в блоке «{title}»" in p.text for p in fill(doc).paragraphs)


def test_instagram_post_count_in_preview_and_docx(client, setup_event, pgas_admin, root):
    from models import Block
    from pgas_forms import wording

    w = setup_event
    db.create_block(Block(name="Инстаграм", master="", master_user_id=w["head"].user_id))
    path = start(client, pgas_admin, w["season"]["season_id"])["support"]
    admin = pgas_admin.headers

    def read():
        return ok(client.get(path, headers=admin))

    def change(action, headers=admin, **fields):
        return client.post(path, headers=headers,
                           json=dict(action=action, revision=read()["revision"], **fields))

    doc = read()
    assert doc["meta"]["team"] == "pk.cmc.msu" and doc["meta"]["posts"] == 40
    assert "осеннего семестра" in doc["description"]
    old = dict(doc, title="Инстаграм", meta=dict(semester="spring", year=2025, team=""))
    assert "в блоке «Инстаграм»" in wording(old) and "постов" not in wording(old)
    fields = dict(title=doc["title"], semester="spring", year=2025, team="pk.cmc.msu")
    assert change("details", details=dict(fields, posts=-1)).status_code == 422
    ok(change("details", details=dict(fields, posts=40)))
    expected = (
        "Студенческая комиссия профкома факультета ВМК подтверждает, что данные студенты "
        "действительно работали в блоке Ведения социальных сетей в рамках группы «pk.cmc.msu» "
        "в течение весеннего семестра 2025-2026 года. Было опубликовано 40 постов"
    )
    assert read()["description"] == expected
    assert expected in [p.text for p in fill(read()).paragraphs]
    master = w["head"].headers
    assert ok(client.get(path, headers=master))["can_edit_social"]
    assert not read()["can_edit_social"]
    social = dict(team="  pk.test  ", posts=0)
    assert change("social", w["lead"].headers, social=social).status_code == 403
    assert change("details", master, details=dict(fields, posts=1)).status_code == 403
    for bad in (dict(team=" "), dict(posts=-1), dict(posts=1.5), dict(year=2027)):
        assert change("social", master, social={**social, **bad}).status_code == 422
    before = read()
    ok(change("social", master, social=social))
    after = read()
    assert after["meta"] == dict(before["meta"], team="pk.test", posts=0)
    assert after["title"] == before["title"] and after["people"] == before["people"]
    assert after["history"][-1]["actor"] == "Мастер блока"
    edited = expected.replace("40 постов", "0 постов").replace("pk.cmc.msu", "pk.test")
    assert after["description"] == edited
    assert edited in [p.text for p in fill(after).paragraphs]
    assert client.post(path, headers=master, json=dict(
        action="social", revision=before["revision"], social=social)).status_code == 409
    ok(change("approve", w["head"].headers))
    assert not ok(client.get(path, headers=master))["can_edit_social"]
    assert change("social", master, social=social).status_code == 403
    ok(change("details", details=dict(fields, posts=42)))
    ok(change("sign"))
    result = client.get(path + "/docx", headers=admin)
    assert result.status_code == 200
    word = Document(BytesIO(result.content))
    assert expected.replace("40 постов", "42 поста") in [p.text for p in word.paragraphs]


def test_infoblock_master_cannot_set_instagram_fields(client, setup_event, pgas_admin, root):
    from models import Block

    w = setup_event
    master = w["head"]
    db.create_block(Block(name="Инфоблок", master="", master_user_id=master.user_id))
    path = start(client, pgas_admin, w["season"]["season_id"])["support"]
    doc = ok(client.get(path, headers=master.headers))
    assert not doc["can_edit_social"]
    response = client.post(path, headers=master.headers, json=dict(
        action="social", revision=doc["revision"], social=dict(team="pk.test", posts=12)))
    assert response.status_code == 403


@pytest.mark.parametrize("kind", ["project1", "project2", "sub"])
def test_fill_organizers_by_score(kind):
    people = [
        dict(id=i, tier=0 if i == 0 else 2, score=v, name=str(i))
        for i, v in enumerate([20, 6, 3, 0, -3, 0, -1, 0])
    ]
    rows = rank(people, kind)
    orgs = [p["id"] for p in rows if p["role"] == 1]
    assert orgs == ([3, 5, 7, 6] if kind == "sub" else [1, 2, 3, 5])
    assert all(p["initial"] == p["role"] for p in rows)


def test_quota_respects_available_places_and_template():
    def people():
        return [
            dict(id=i, tier=0 if not i else 2, score=0, name=str(i)) for i in range(4)
        ]

    assert [p["role"] for p in rank(people(), "sub")] == [0, 0, 0, 1]
    assert [p["role"] for p in rank(people(), "support")] == [0, 2, 2, 2]


def test_combined_and_split_are_exclusive(client, setup_event, pgas_admin, root):
    from models import Block

    db.create_block(Block(name="Видеолаба", master="", master_user_id=setup_event["organizer"].user_id))
    sid = setup_event["season"]["season_id"]
    ah = pgas_admin.headers
    uid, rh = root
    options = ok(client.get(URL, headers=ah, params={"season": sid}))["options"]
    single = next(o for o in options if o["kind"] == "combined")
    split = [o["key"] for o in options if o["kind"] != "combined"]
    assert {o["kind"] for o in options} == {"combined", "main", "sub", "project2"}

    def submit(keys):
        return client.post(URL, headers=ah, json={"confirm_live": True, "season": sid, "keys": keys})

    assert submit(split + [single["key"]]).status_code == 409
    assert submit(split[:-1]).status_code == 409
    ok(submit([single["key"]]))
    docs = ok(client.get(URL, headers=ah))["documents"]
    assert [d["kind"] for d in docs] == ["combined"]
    path = URL + "/" + docs[0]["id"]
    d = ok(client.get(path, headers=rh))
    members = [p["uid"] for p in d["people"]]
    assert len(members) == len(set(members))
    for role in ("head", "lead", "organizer"):
        assert setup_event[role].user_id in members
        assert client.get(path, headers=setup_event[role].headers).status_code == (200 if role == "head" else 403)
    with db._session() as s:
        assert [n.user_id for n in s.query(NotificationORM).filter_by(kind="pgas_pilot.review")] == [setup_event["head"].user_id]
    details = dict(title="Фестиваль", start="2026-03-08", end="2026-03-09",
                   attendance=100, days={d["people"][0]["id"]: 2})
    ok(client.post(path, headers=ah, json=dict(action="details", details=details, revision=d["revision"])))
    edited = ok(client.get(path, headers=rh))
    assert edited["people"][0]["days"] == 2
    assert "08.03.2026" in edited["description"]
    ok(submit(split))
    docs = ok(client.get(URL, headers=ah))["documents"]
    block = next(d for d in docs if d["kind"] == "project2")
    assert ok(client.get(URL + "/" + block["id"], headers=rh))["meta"]["event"] == single["title"]


def test_mixed_formats_create_exact_reviewed_documents(client, setup_event, pgas_admin, root):
    """One season, two identically named events and one semester list."""
    from models import Block

    w = setup_event
    season = w["season"]["season_id"]
    split_id = w["event"]["event_id"]
    event = db.create_event(season, w["event"]["title"], "")
    db.set_event_leaders(event.event_id, [w["head"].user_id], event.revision)
    for title in ("Квиз", "Ярмарка"):
        child = db.create_subevent(event.event_id, title, "")
        db.set_subevent_organizers(child.subevent_id, [w["organizer"].user_id], child.revision)
    for name in ("IT", "ИнфоБлок"):
        db.create_block(Block(name=name, master="", master_user_id=w["head"].user_id))

    admin = pgas_admin.headers
    root_id, reviewer = root
    registry = ok(client.get(URL, headers=admin, params={"season": season}))
    keys = [o["key"] for o in registry["options"]
            if not o.get("event_id") or
            (o["event_id"] == split_id and o["kind"] != "combined") or
            (o["event_id"] == event.event_id and o["kind"] == "combined")]
    assert len(keys) == 5
    ok(client.post(URL, headers=admin, json={"confirm_live": True, "season": season, "keys": keys}))
    docs = ok(client.get(URL, headers=admin))["documents"]
    assert sorted(d["key"] for d in docs) == sorted(keys)
    assert {d["kind"] for d in docs} == {"combined", "main", "sub", "project2", "support"}
    with db._session() as s:
        notices = s.query(NotificationORM).filter_by(kind="pgas_pilot.review").all()
        assert sorted(n.user_id for n in notices) == sorted([w["head"].user_id] * 3 + [w["lead"].user_id])
        assert all(n.user_id != root_id for n in notices)
    for d in docs:
        path = URL + "/" + d["id"]
        doc = ok(client.get(path, headers=admin))
        if d["kind"] == "combined":
            assert doc["subevents"] == ["Квиз", "Ярмарка"]
            assert [p["uid"] for p in doc["people"]].count(w["organizer"].user_id) == 1
        details = dict(title=doc["title"], day="2026-12-01", attendance=100, start="2026-12-01",
                       end="2026-12-05", event=event.title, semester="autumn", year=2026)
        ok(client.post(path, headers=admin, json=dict(action="details", details=details, revision=doc["revision"])))
        for action in ("approve", "sign"):
            revision = ok(client.get(path, headers=admin))["revision"]
            reviewer = w["lead" if d["kind"] == "sub" else "head"].headers
            headers = reviewer if action == "approve" and d["kind"] != "main" else admin
            ok(client.post(path, headers=headers, json=dict(action=action, revision=revision)))
        response = client.get(path + "/docx", headers=admin)
        assert response.status_code == 200
        word = Document(BytesIO(response.content))
        text = " ".join(p.text for p in word.paragraphs)
        assert "ККР" not in text
        assert "ТЕСТОВЫЙ" not in word.sections[0].footer.paragraphs[0].text
        assert ("Квиз, Ярмарка" in text) == (d["kind"] == "combined")

def test_live_combined_all_heads_only_and_transfer(client, setup_event, pgas_admin, root):
    w = setup_event
    admin = pgas_admin.headers
    event_id = w["event"]["event_id"]
    head, second, lead = w["head"], w["outsider"], w["lead"]
    db.set_event_leaders(event_id, [head.user_id, second.user_id], w["event"]["revision"])
    data = dict(season=w["season"]["season_id"], keys=["combined:" + event_id])
    assert client.post(URL, headers=admin, json=data).status_code == 422
    ok(client.post(URL, headers=admin, json=dict(**data, confirm_live=True)))
    row, = ok(client.get(URL, headers=admin))["documents"]
    path = URL + "/" + row["id"]

    def inbox(user):
        return ok(client.get(URL + "/personal", headers=user.headers))["reviews"]

    for user in [head, second]:
        assert [r["id"] for r in inbox(user)] == [row["id"]]
        notes = ok(client.get("/api/notifications", headers=user.headers))["items"]
        assert any(n["target"] == dict(kind="pgas_review", id=row["id"]) for n in notes)
    assert not inbox(lead)
    with db._session() as s:
        notes = s.query(NotificationORM).filter_by(kind="pgas_pilot.review").all()
        assert {n.user_id for n in notes} == {head.user_id, second.user_id}
        revision = s.get(EventORM, event_id).revision
    db.set_event_leaders(event_id, [second.user_id], revision)
    assert not inbox(head)
    assert client.get(path, headers=head.headers).status_code == 403
    for user in (lead, head, second):
        result = client.post(path, headers=user.headers, json=dict(action="approve", revision=row["revision"]))
        assert result.status_code == (200 if user is second else 403)
    latest = ok(client.get(path, headers=admin))
    ok(client.post(path, headers=admin, json=dict(action="review", revision=latest["revision"])))
    assert inbox(second)[0]["status"] == "review"
    with db._session() as s:
        notes = s.query(NotificationORM).filter_by(kind="pgas_pilot.review").all()
        assert sorted(n.user_id for n in notes) == sorted([head.user_id, second.user_id, second.user_id])


def test_missing_reviewer_aborts_entire_batch(client, setup_event, pgas_admin, root):
    from models import Block
    db.create_block(Block(name="Фото", master=""))
    ah = pgas_admin.headers
    season = setup_event["season"]["season_id"]
    reg = ok(client.get(URL, headers=ah, params=dict(season=season)))
    keys = [o["key"] for o in reg["options"] if o["kind"] != "combined"]
    assert client.post(URL, headers=ah, json=dict(confirm_live=True, season=season, keys=keys)).status_code == 409
    assert not ok(client.get(URL, headers=ah))["documents"]
    with db._session() as s:
        assert not s.query(NotificationORM).filter_by(kind="pgas_pilot.review").count()


def test_finish_all_team_reviews_requires_exact_batch(client, setup_event, pgas_admin, root):
    from models import Block

    w = setup_event
    admin, lead = pgas_admin.headers, w["lead"].headers
    db.create_block(Block(name="IT", master="", master_user_id=w["head"].user_id))
    paths = start(client, pgas_admin, w["season"]["season_id"])

    def read(kind):
        return ok(client.get(paths[kind], headers=admin))

    batch = read("sub")["batch"]
    another = start(client, pgas_admin, w["season"]["season_id"])
    assert another["sub"] != paths["sub"]

    def versions():
        return {d["id"]: d["revision"] for d in (read("sub"), read("project2"))}

    def finish(documents, headers=admin):
        return client.post(URL + "/finish-reviews", headers=headers,
                           json=dict(batch=batch, documents=documents))

    original = versions()
    assert finish(original, lead).status_code == 403
    assert finish(original, w["head"].headers).status_code == 403
    assert finish(dict([next(iter(original.items()))])).status_code == 409
    assert finish({**original, read("main")["id"]: 1}).status_code == 409
    ok(client.post(paths["sub"], headers=lead, json=dict(
        revision=read("sub")["revision"], action="guest", name="Иванов Пётр", group="313")))
    assert finish(original).status_code == 409
    # The third head is missing. Other documents must stay open too.
    assert finish(versions()).status_code == 422
    assert read("project2")["status"] == "review"
    sub = read("sub")
    guest = next(p for p in sub["people"] if not p.get("uid"))
    ok(client.post(paths["sub"], headers=lead, json=dict(
        revision=sub["revision"], action="role", person=guest["id"], role=0)))
    selected = versions()
    assert ok(finish(selected)) == {"count": 2}
    assert finish(selected).status_code == 409
    assert read("main")["status"] == "review"
    assert ok(client.get(another["sub"], headers=admin))["status"] == "review"
    for kind in ("sub", "project2"):
        d = read(kind)
        assert d["status"] == "approved"
        assert d["history"][-1]["uid"] == pgas_admin.user_id
        assert "без ответа команды" in d["history"][-1]["text"]
    action = dict(action="remove", person=guest["id"], revision=read("sub")["revision"])
    assert client.post(paths["sub"], headers=lead, json=action).status_code == 403
    ok(client.post(paths["sub"], headers=admin, json=dict(action="review", revision=action["revision"])))
    assert read("sub")["status"] == "review"


def test_guest_is_only_a_document_row(client, setup_event, pgas_admin, root):
    from models import Block

    w = setup_event
    admin, master = pgas_admin.headers, w["head"].headers
    db.create_block(Block(name="IT", master="", master_user_id=w["head"].user_id))
    path = start(client, pgas_admin, w["season"]["season_id"])["project2"]

    def read():
        return ok(client.get(path, headers=admin))

    def submit(headers=master, action="guest", **values):
        return client.post(path, headers=headers,
                           json=dict(revision=read()["revision"], action=action, **values))

    original = read()
    data = dict(name="Смирнова  Анна Олеговна", group="317")
    assert submit(w["lead"].headers, **data).status_code == 403
    assert submit(uid=w["outsider"].user_id, **data).status_code == 422
    assert submit(name="Анна", group="317").status_code == 422
    assert submit(name="Смирнова Анна").status_code == 422
    assert submit(person=original["people"][0]["id"], **data).status_code == 403
    ok(submit(**data))
    assert submit(name="смирнова анна олеговна", group="317").status_code == 422
    row = next(p for p in read()["people"] if not p.get("uid"))
    assert row["score"] is None and row["days"] == 1 and row["role"] == 2
    assert read()["directory"] == original["directory"]
    ok(submit(action="role", person=row["id"], role=1))
    ok(submit(admin, person=row["id"], name=data["name"], group="318"))
    ok(submit(action="remove", person=row["id"]))
    assert submit(name=data["name"], group="318").status_code == 422
    ok(submit(action="restore", person=row["id"]))
    ok(submit(action="approve"))
    assert submit(**data).status_code == 403
    ok(submit(admin, "details", details=dict(title="ИТ", event="Фестиваль",
        start="2026-03-08", end="2026-03-09", days={row["id"]: 2})))
    ok(submit(admin, "sign"))
    result = client.get(path + "/docx", headers=admin)
    assert result.status_code == 200
    word = Document(BytesIO(result.content))
    assert any([c.text for c in r.cells][1:] == ["Смирнова Анна Олеговна", "318", "2"]
               for r in word.tables[1].rows)
